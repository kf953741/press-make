export type DeployProviderId = "cloudflare-pages" | "byo-zip" | "s3-r2" | "github-pages";

export const PUBLISH_RELEASE_MARKER_PATH = ".pressmake-release.json" as const;

export interface PublishAuditedFile {
  /** Normalized relative POSIX path (e.g. `index.html`, `assets/main.js`). */
  path: string;
  bytes: number;
  sha256Hex: string;
  contentType: string;
}

export interface PublishFolderBreakdown {
  /** Top-level directory name, or `.` for files at archive root. */
  folder: string;
  fileCount: number;
  totalBytes: number;
}

export interface PublishContentsAudit {
  totalBytes: number;
  fileCount: number;
  /** Up to 8 largest files, sorted descending by byte size then ascending by path. */
  largestFiles: PublishAuditedFile[];
  /** Top-level folder breakdown sorted descending by totalBytes then ascending by folder. */
  folders: PublishFolderBreakdown[];
  /** Deterministic SHA-256 hex digest over sorted `(path, bytes, sha256Hex)` entries. */
  contentFingerprint: string;
  warnings: string[];
  /** Complete sorted list of audited regular files. */
  files: PublishAuditedFile[];
}

export interface PublishReleaseMarker {
  schemaVersion: 1;
  provider: DeployProviderId;
  releaseId: string;
  artifactDigestHex: string;
  sourceDigestHex?: string;
  contentFingerprint: string;
  entry: string;
  publishedAt: string;
  fileCount: number;
  totalBytes: number;
}

export interface DeployTargetInput {
  /** Sealed artifact directory on disk (must contain entry HTML; symlinks/dotfiles/.env* forbidden). */
  artifactDir: string;
  /** Optional precomputed sealed artifact manifest SHA-256 digest (defaults to contentFingerprint). */
  artifactDigestHex?: string;
  /** Optional tracked source revision SHA-256 digest. */
  sourceDigestHex?: string;
  /** Human-readable game/project title (used for optional launcher README/scripts). */
  projectTitle?: string;
  /** Entry HTML relative POSIX path (defaults to `index.html`). */
  entry?: string;
  /** Additional critical relative asset paths to verify live after deployment. */
  criticalPaths?: readonly string[];
  /** Explicitly skip the post-upload check and return an unverified receipt. */
  verifyLive?: boolean;
  /** Optional release identifier (defaults to a deterministic prefix + timestamp/nonce). */
  releaseId?: string;
  /** Optional abort signal for cancellation. */
  signal?: AbortSignal;
  /** Optional fetch implementation for testing/DI. */
  fetchImpl?: typeof fetch;
}

export interface LiveVerificationResult {
  verifiedLive: boolean;
  liveUrl: string;
  markerUrl: string;
  entryStatus: number;
  markerStatus: number;
  checkedPaths: string[];
  failureReason?: string;
}

export interface DeployReceipt {
  provider: DeployProviderId;
  deploymentId: string;
  sourceDigestHex?: string;
  artifactDigestHex: string;
  contentFingerprint: string;
  releaseMarker: PublishReleaseMarker;
  verifiedLive: boolean;
  liveUrl: string;
  qrSvg?: string;
  localOutputPath?: string;
  uploadedFileCount: number;
  skippedFileCount: number;
  totalBytes: number;
  publishedAt: string;
  warnings: string[];
  verification?: LiveVerificationResult;
}

export interface DeployProviderAdapter<TConfig> {
  readonly id: DeployProviderId;
  readonly label: string;
  validateConfig(config: TConfig): void;
  deploy(input: DeployTargetInput, config: TConfig): Promise<DeployReceipt>;
}
