/**
 * PressMake Cloud Phase 1 shared constants, quotas, security defaults, and enums.
 * Strictly zero runtime dependencies and zero `node:*` imports so this package runs
 * identically in Cloudflare Workers, Node.js 22 (Desktop/Host), and Browser (Workbench).
 */

export const CLOUD_CONTRACT_VERSION = 1 as const;
export const CLOUD_CONTRACT_PHASE = "phase-2" as const;

export const CLOUD_PROJECT_UNAVAILABLE_POLICY = "fail_closed_no_rollback" as const;

/**
 * Reserved lowercase slugs blocked from `/p/:slug` so stable project links can never
 * shadow portal routes, API namespaces, or well-known web endpoints.
 */
export const CLOUD_RESERVED_PROJECT_SLUGS = [
  "api",
  "cdn",
  "auth",
  "admin",
  "assets",
  "health",
  "feed",
  "new",
  "edit",
  "login",
  "logout",
  "me",
  "play",
  "p",
  "g",
  "remix",
  "report",
  "reports",
  "settings",
  "static",
  "robots",
  "sitemap",
  "favicon",
  "well-known",
] as const;

/**
 * Strict declarative/web-game file extension allowlist for Phase 2 opt-in Remix bundles.
 * Explicitly excludes executable binaries, shell scripts, native libraries, archives,
 * WASM blobs, source maps, and secret/config files.
 */
export const CLOUD_REMIX_ALLOWED_EXTENSIONS = [
  ".html",
  ".js",
  ".mjs",
  ".css",
  ".json",
  ".svg",
  ".png",
  ".jpg",
  ".jpeg",
  ".webp",
  ".wav",
  ".ogg",
  ".mp3",
  ".flac",
  ".m4a",
  ".glb",
  ".gltf",
  ".txt",
  ".md",
] as const;
export type CloudRemixAllowedExtension = (typeof CLOUD_REMIX_ALLOWED_EXTENSIONS)[number];

export const CLOUD_PHASE1_SUPPORTED_ENGINES = ["phaser-2d", "three-3d"] as const;
export type CloudSupportedEngineId = (typeof CLOUD_PHASE1_SUPPORTED_ENGINES)[number];

export const CLOUD_PHASE1_SUPPORTED_SERVING_PROFILES = ["standard-static"] as const;
export type CloudSupportedServingProfile = (typeof CLOUD_PHASE1_SUPPORTED_SERVING_PROFILES)[number];

export const CLOUD_VISIBILITY_VALUES = ["unlisted", "public"] as const;
export type CloudVisibility = (typeof CLOUD_VISIBILITY_VALUES)[number];

export const CLOUD_RELEASE_STATUS_VALUES = [
  "active",
  "hidden_under_review",
  "unpublished_by_author",
  "taken_down",
] as const;
export type CloudReleaseStatus = (typeof CLOUD_RELEASE_STATUS_VALUES)[number];

export const CLOUD_AUTH_PROVIDERS = ["github", "email"] as const;
export type CloudAuthProvider = (typeof CLOUD_AUTH_PROVIDERS)[number];

export const CLOUD_REPORT_REASONS = [
  "malware_or_phishing",
  "copyright_or_dmca",
  "nsfw_or_violence",
  "harassment_or_hate",
  "spam_or_broken",
  "privacy_or_secrets",
  "illegal_or_csam",
  "other",
] as const;
export type CloudReportReason = (typeof CLOUD_REPORT_REASONS)[number];

/**
 * Severe/high-confidence abuse categories that trigger immediate auto-hide pending review
 * (threshold = `CLOUD_DEFAULT_QUOTAS.highConfidenceAutoHideThreshold`).
 */
export const CLOUD_HIGH_CONFIDENCE_AUTO_HIDE_REASONS: readonly CloudReportReason[] = [
  "illegal_or_csam",
  "malware_or_phishing",
  "privacy_or_secrets",
] as const;

export const CLOUD_MODERATION_ACTIONS = [
  "auto_hide",
  "admin_takedown",
  "admin_restore",
  "author_unpublish",
  "author_update_metadata",
  "account_suspend",
  "account_unsuspend",
] as const;
export type CloudModerationAction = (typeof CLOUD_MODERATION_ACTIONS)[number];

/** Canonical Phase 1.5 community gallery sort modes. */
export const CLOUD_FEED_PRIMARY_SORT_VALUES = ["latest", "views", "likes"] as const;
export type CloudFeedPrimarySort = (typeof CLOUD_FEED_PRIMARY_SORT_VALUES)[number];

/**
 * Supported community feed sort values:
 * - Phase 1.5 canonical values: `"latest" | "views" | "likes"`
 * - Phase 1 legacy values preserved for strict backward compatibility:
 *   `"newest"` (alias of `"latest"`) and `"featured"`
 */
export const CLOUD_FEED_SORT_VALUES = [
  "latest",
  "views",
  "likes",
  "newest",
  "featured",
] as const;
export type CloudFeedSort = (typeof CLOUD_FEED_SORT_VALUES)[number];

export const CLOUD_FEED_TIME_RANGE_VALUES = ["all", "week", "month"] as const;
export type CloudFeedTimeRange = (typeof CLOUD_FEED_TIME_RANGE_VALUES)[number];

export const CLOUD_VIEW_SOURCES = ["portal", "desktop_embed", "desktop_gallery"] as const;
export type CloudViewSource = (typeof CLOUD_VIEW_SOURCES)[number];

export const DEFAULT_PORTAL_ORIGIN = "https://play.bigsmart.cc" as const;

/**
 * Must remain a 1st-level subdomain pattern (`<prefix>{releaseId}<suffix>.<apex-domain>`)
 * so Cloudflare free Universal SSL (`*.bigsmart.cc`) and Worker Route (`g-*.bigsmart.cc/*`)
 * work out of the box without ACM / multi-level wildcards.
 */
export const DEFAULT_SANDBOX_HOST_PATTERN = "g-{releaseId}.bigsmart.cc" as const;

export const CLOUD_ENV_VARS = {
  portalOrigin: "PORTAL_ORIGIN",
  sandboxHostPattern: "SANDBOX_HOST_PATTERN",
  desktopPortalOriginOverride: "PRESSMAKE_CLOUD_PORTAL_ORIGIN",
} as const;

/**
 * Strictly `__Host-` prefixed cookies (Path=/, Secure, HttpOnly, NO Domain attribute)
 * to eliminate subdomain Cookie Tossing between `g-{releaseId}.bigsmart.cc` and `play.bigsmart.cc`.
 */
export const CLOUD_COOKIE_NAMES = {
  session: "__Host-pm_session",
  oauthState: "__Host-pm_oauth_state",
} as const;

export const CLOUD_UPLOAD_HEADERS = {
  sha256: "x-pm-sha256",
  contentLength: "x-pm-content-length",
} as const;

const MIB = 1024 * 1024;
const GIB = 1024 * MIB;

export const CLOUD_LIMITS = {
  maxTotalBytes: 30 * MIB,
  maxSingleFileBytes: 15 * MIB,
  maxFilesPerRelease: 64,
  maxCoverBytes: 2 * MIB,
  minCoverWidth: 160,
  minCoverHeight: 90,
  maxCoverWidth: 2560,
  maxCoverHeight: 2560,
  minTitleLength: 1,
  maxTitleLength: 80,
  maxDescriptionLength: 500,
  maxTagsPerRelease: 6,
  minTagLength: 1,
  maxTagLength: 24,
  maxReportDetailsLength: 1000,
  maxModerationReasonLength: 500,
  maxPathLength: 240,
  maxPathDepth: 8,
  minReleaseIdLength: 12,
  maxReleaseIdLength: 32,
  defaultFeedPageSize: 24,
  maxFeedPageSize: 48,
  maxSearchQueryLength: 80,
  maxDisplayNameLength: 48,
  emailOtpLength: 6,
  emailOtpTtlSeconds: 600,
  emailOtpMaxAttempts: 5,
  emailOtpResendCooldownSeconds: 60,
  desktopAuthCodeTtlSeconds: 120,
  webSessionTtlSeconds: 60 * 60 * 24 * 14,
  desktopSessionTtlSeconds: 60 * 60 * 24 * 30,
  stagingUploadTtlSeconds: 1800,
  immutableAssetCacheMaxAgeSeconds: 31_536_000,
  feedSnapshotCacheMaxAgeSeconds: 60,
  feedWeekWindowDays: 7,
  feedMonthWindowDays: 30,
  viewDedupeWindowSeconds: 1800,
  minViewSessionNonceLength: 8,
  maxViewSessionNonceLength: 64,
  // Phase 2: stable project slugs, idempotency, Open Graph & Remix bounds
  minProjectSlugLength: 3,
  maxProjectSlugLength: 64,
  maxProjectKeyLength: 128,
  minIdempotencyKeyLength: 16,
  maxIdempotencyKeyLength: 128,
  maxOgTitleLength: 120,
  maxOgDescriptionLength: 200,
} as const;

/**
 * Recommended HD 16:9 cover specification for clean HUD-less stage capture and
 * Open Graph / Twitter `summary_large_image` social previews.
 * Compatible with existing `CLOUD_LIMITS` & `validateCoverImageBytes`.
 */
export const CLOUD_COVER_CAPTURE_SPEC = {
  targetWidth: 1280,
  targetHeight: 720,
  recommendedMinWidth: 640,
  recommendedMinHeight: 360,
  ogIdealWidth: 1200,
  ogIdealHeight: 630,
  aspectRatio: 16 / 9,
  aspectRatioTolerance: 0.08,
  preferredFormats: ["image/webp", "image/png"] as const,
  maxBytes: 2 * MIB,
  cleanCaptureEventName: "pressmake:capture-clean-cover" as const,
  cleanCaptureReadyEventName: "pressmake:capture-clean-cover:ready" as const,
  cleanCaptureRestoreEventName: "pressmake:capture-clean-cover:restore" as const,
  cleanCaptureAckTimeoutMs: 350,
} as const;

/**
 * Hard resource caps enforced on both server Remix bundle responses and local
 * Desktop static import to prevent disk-fill or zip-bomb style abuse.
 */
export const CLOUD_REMIX_LIMITS = {
  maxFilesPerRemix: 64,
  maxSingleFileBytes: 15 * MIB,
  maxTotalBytes: 30 * MIB,
  maxPathLength: 240,
  maxPathDepth: 8,
  maxOmittedPathsListed: 64,
} as const;

export const CLOUD_DEFAULT_QUOTAS = {
  dailyPublishesPerAccount: 10,
  activeReleasesPerAccount: 50,
  dailyUploadBytesPerAccount: 150 * MIB,
  totalStorageBytesPerAccount: 500 * MIB,
  dailyPublishesPerIp: 20,
  globalDailyPublishes: 500,
  globalDailyUploadBytes: 5 * GIB,
  otpRequestsPerEmailPerHour: 5,
  otpRequestsPerIpPerHour: 15,
  reportsPerIpPerHour: 10,
  autoHideUniqueReportThreshold: 3,
  highConfidenceAutoHideThreshold: 1,
  likeActionsPerAccountPerHour: 120,
  likeActionsPerIpPerHour: 180,
  viewRecordsPerIpPerHour: 120,
  viewRecordsPerAccountPerHour: 240,
  // Phase 2: opt-in Remix manifest & file download rate limits
  remixBundlesPerIpPerHour: 30,
  remixBundlesPerAccountPerHour: 60,
  remixFilesPerIpPerHour: 600,
  remixFilesPerAccountPerHour: 1200,
} as const;
