/**
 * Unified error codes, HTTP status mapping, and response envelopes for PressMake Cloud Phase 1.
 */

export const CLOUD_ERROR_CODES = [
  // Auth & Session
  "UNAUTHORIZED",
  "SESSION_EXPIRED",
  "FORBIDDEN",
  "ADMIN_REQUIRED",
  "ACCOUNT_SUSPENDED",
  "TURNSTILE_REQUIRED",
  "TURNSTILE_FAILED",
  "OAUTH_STATE_INVALID",
  "OAUTH_PROVIDER_ERROR",
  "OTP_INVALID",
  "OTP_EXPIRED",
  "OTP_TOO_MANY_ATTEMPTS",
  "OTP_COOLDOWN",
  "AUTH_CODE_INVALID",
  "AUTH_CODE_EXPIRED",
  "AUTH_CODE_CONSUMED",
  "EMAIL_DELIVERY_FAILED",

  // Request, Manifest & Security Validation
  "INVALID_REQUEST",
  "UNSUPPORTED_ENGINE",
  "UNSUPPORTED_SERVING_PROFILE",
  "MANIFEST_INVALID",
  "PATH_UNSAFE",
  "SECRET_FILE_BLOCKED",
  "SECRET_CONTENT_BLOCKED",
  "MIME_NOT_ALLOWED",
  "EXTENSION_NOT_ALLOWED",
  "FILE_TOO_LARGE",
  "BUNDLE_TOO_LARGE",
  "TOO_MANY_FILES",
  "MISSING_ENTRY_FILE",
  "COVER_INVALID",
  "SHA256_MISMATCH",
  "SIZE_MISMATCH",
  "STAGING_NOT_FOUND",
  "STAGING_EXPIRED",
  "STAGING_INCOMPLETE",
  "PUBLISH_COMMIT_IN_PROGRESS",
  "RELEASE_IMMUTABLE",

  // Quotas & Abuse Protection
  "RATE_LIMITED",
  "LIKE_RATE_LIMITED",
  "VIEW_RATE_LIMITED",
  "REMIX_RATE_LIMITED",
  "ACCOUNT_QUOTA_EXCEEDED",
  "IP_QUOTA_EXCEEDED",
  "GLOBAL_CIRCUIT_OPEN",

  // Resources, Stable Projects, Remix, Reports & Moderation
  "RELEASE_NOT_FOUND",
  "RELEASE_HIDDEN",
  "RELEASE_TAKEN_DOWN",
  "PROJECT_NOT_FOUND",
  "PROJECT_SLUG_INVALID",
  "PROJECT_SLUG_CONFLICT",
  "REVISION_CONFLICT",
  "REMIX_NOT_ALLOWED",
  "REMIX_BUNDLE_INVALID",
  "REPORT_DUPLICATE",
  "CONFLICT",

  // Platform
  "INTERNAL_ERROR",
  "SERVICE_UNAVAILABLE",
] as const;

export type CloudErrorCode = (typeof CLOUD_ERROR_CODES)[number];

const CLOUD_ERROR_CODE_SET = new Set<string>(CLOUD_ERROR_CODES);

export const CLOUD_ERROR_HTTP_STATUS: Readonly<Record<CloudErrorCode, number>> = {
  UNAUTHORIZED: 401,
  SESSION_EXPIRED: 401,
  FORBIDDEN: 403,
  ADMIN_REQUIRED: 403,
  ACCOUNT_SUSPENDED: 403,
  TURNSTILE_REQUIRED: 400,
  TURNSTILE_FAILED: 403,
  OAUTH_STATE_INVALID: 400,
  OAUTH_PROVIDER_ERROR: 502,
  OTP_INVALID: 400,
  OTP_EXPIRED: 410,
  OTP_TOO_MANY_ATTEMPTS: 429,
  OTP_COOLDOWN: 429,
  AUTH_CODE_INVALID: 400,
  AUTH_CODE_EXPIRED: 410,
  AUTH_CODE_CONSUMED: 409,
  EMAIL_DELIVERY_FAILED: 502,

  INVALID_REQUEST: 400,
  UNSUPPORTED_ENGINE: 400,
  UNSUPPORTED_SERVING_PROFILE: 400,
  MANIFEST_INVALID: 400,
  PATH_UNSAFE: 400,
  SECRET_FILE_BLOCKED: 400,
  SECRET_CONTENT_BLOCKED: 400,
  MIME_NOT_ALLOWED: 400,
  EXTENSION_NOT_ALLOWED: 400,
  FILE_TOO_LARGE: 413,
  BUNDLE_TOO_LARGE: 413,
  TOO_MANY_FILES: 413,
  MISSING_ENTRY_FILE: 400,
  COVER_INVALID: 400,
  SHA256_MISMATCH: 400,
  SIZE_MISMATCH: 400,
  STAGING_NOT_FOUND: 404,
  STAGING_EXPIRED: 410,
  STAGING_INCOMPLETE: 400,
  PUBLISH_COMMIT_IN_PROGRESS: 409,
  RELEASE_IMMUTABLE: 409,

  RATE_LIMITED: 429,
  LIKE_RATE_LIMITED: 429,
  VIEW_RATE_LIMITED: 429,
  REMIX_RATE_LIMITED: 429,
  ACCOUNT_QUOTA_EXCEEDED: 429,
  IP_QUOTA_EXCEEDED: 429,
  GLOBAL_CIRCUIT_OPEN: 503,

  RELEASE_NOT_FOUND: 404,
  RELEASE_HIDDEN: 423,
  RELEASE_TAKEN_DOWN: 451,
  PROJECT_NOT_FOUND: 404,
  PROJECT_SLUG_INVALID: 400,
  PROJECT_SLUG_CONFLICT: 409,
  REVISION_CONFLICT: 409,
  REMIX_NOT_ALLOWED: 403,
  REMIX_BUNDLE_INVALID: 400,
  REPORT_DUPLICATE: 409,
  CONFLICT: 409,

  INTERNAL_ERROR: 500,
  SERVICE_UNAVAILABLE: 503,
};

const RETRYABLE_ERROR_CODES = new Set<CloudErrorCode>([
  "RATE_LIMITED",
  "LIKE_RATE_LIMITED",
  "VIEW_RATE_LIMITED",
  "REMIX_RATE_LIMITED",
  "REVISION_CONFLICT",
  "PUBLISH_COMMIT_IN_PROGRESS",
  "OTP_COOLDOWN",
  "OAUTH_PROVIDER_ERROR",
  "EMAIL_DELIVERY_FAILED",
  "GLOBAL_CIRCUIT_OPEN",
  "SERVICE_UNAVAILABLE",
  "INTERNAL_ERROR",
]);

export interface CloudErrorPayload {
  readonly code: CloudErrorCode;
  readonly message: string;
  readonly retryable: boolean;
  readonly details?: Readonly<Record<string, unknown>>;
}

export interface CloudApiSuccess<T> {
  readonly ok: true;
  readonly data: T;
}

export interface CloudApiFailure {
  readonly ok: false;
  readonly error: CloudErrorPayload;
}

export type CloudApiResponse<T> = CloudApiSuccess<T> | CloudApiFailure;

export type ValidationResult<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly error: CloudErrorPayload };

export function isCloudErrorCode(value: unknown): value is CloudErrorCode {
  return typeof value === "string" && CLOUD_ERROR_CODE_SET.has(value);
}

export function getHttpStatusForCloudError(code: CloudErrorCode): number {
  return CLOUD_ERROR_HTTP_STATUS[code];
}

export function isRetryableCloudError(code: CloudErrorCode): boolean {
  return RETRYABLE_ERROR_CODES.has(code);
}

export function createCloudError(
  code: CloudErrorCode,
  message: string,
  details?: Readonly<Record<string, unknown>>,
): CloudErrorPayload {
  return {
    code,
    message,
    retryable: isRetryableCloudError(code),
    ...(details !== undefined ? { details } : {}),
  };
}

export function cloudOk<T>(data: T): CloudApiSuccess<T> {
  return { ok: true, data };
}

export function cloudFail(
  code: CloudErrorCode,
  message: string,
  details?: Readonly<Record<string, unknown>>,
): CloudApiFailure {
  return { ok: false, error: createCloudError(code, message, details) };
}

export function validationOk<T>(value: T): ValidationResult<T> {
  return { ok: true, value };
}

export function validationFail<T = never>(
  code: CloudErrorCode,
  message: string,
  details?: Readonly<Record<string, unknown>>,
): ValidationResult<T> {
  return { ok: false, error: createCloudError(code, message, details) };
}

export function isCloudErrorPayload(value: unknown): value is CloudErrorPayload {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const rec = value as Record<string, unknown>;
  if (!isCloudErrorCode(rec.code)) return false;
  if (typeof rec.message !== "string" || rec.message.length === 0) return false;
  if (typeof rec.retryable !== "boolean") return false;
  if (rec.details !== undefined && (!rec.details || typeof rec.details !== "object" || Array.isArray(rec.details))) {
    return false;
  }
  return true;
}
