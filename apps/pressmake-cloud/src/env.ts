/**
 * Worker environment bindings, origin policy resolution, quota overrides, and pluggable runtime deps.
 */

import {
  CLOUD_DEFAULT_QUOTAS,
  CLOUD_ENV_VARS,
  resolveCloudOriginConfigFromEnv,
  type NormalizedCloudOriginConfig,
} from "@pressmake/cloud-contract";
import type { CfCache, CfCacheStorage, D1Database, R2Bucket } from "./cf-types.js";

export interface CloudWorkerEnv {
  readonly DB: D1Database;
  readonly GAMES_BUCKET: R2Bucket;

  // Origin / routing configuration
  readonly PORTAL_ORIGIN?: string;
  readonly SANDBOX_HOST_PATTERN?: string;
  readonly ALLOW_LOCALHOST_HTTP?: string;

  // Secrets (provisioned via `wrangler secret put`; never hardcoded)
  readonly GITHUB_CLIENT_ID?: string;
  readonly GITHUB_CLIENT_SECRET?: string;
  readonly GITHUB_AUTHORIZE_URL?: string;
  readonly GITHUB_TOKEN_URL?: string;
  readonly GITHUB_API_BASE_URL?: string;

  readonly RESEND_API_KEY?: string;
  readonly RESEND_API_URL?: string;
  readonly EMAIL_FROM?: string;

  readonly TURNSTILE_SITE_KEY?: string;
  readonly TURNSTILE_SECRET_KEY?: string;
  readonly TURNSTILE_VERIFY_URL?: string;

  readonly ADMIN_TOKEN?: string;
  readonly SECRET_HASH_PEPPER?: string;

  // Operational circuit-breaker & quota overrides
  readonly GLOBAL_PUBLISH_DISABLED?: string;
  readonly QUOTA_DAILY_PUBLISHES_PER_ACCOUNT?: string;
  readonly QUOTA_ACTIVE_RELEASES_PER_ACCOUNT?: string;
  readonly QUOTA_DAILY_UPLOAD_BYTES_PER_ACCOUNT?: string;
  readonly QUOTA_TOTAL_STORAGE_BYTES_PER_ACCOUNT?: string;
  readonly QUOTA_DAILY_PUBLISHES_PER_IP?: string;
  readonly QUOTA_GLOBAL_DAILY_PUBLISHES?: string;
  readonly QUOTA_GLOBAL_DAILY_UPLOAD_BYTES?: string;
  readonly QUOTA_OTP_PER_EMAIL_PER_HOUR?: string;
  readonly QUOTA_OTP_PER_IP_PER_HOUR?: string;
  readonly QUOTA_REPORTS_PER_IP_PER_HOUR?: string;
  readonly QUOTA_AUTO_HIDE_UNIQUE_REPORTS?: string;
  readonly QUOTA_HIGH_CONFIDENCE_AUTO_HIDE?: string;
  readonly QUOTA_LIKE_ACTIONS_PER_ACCOUNT_PER_HOUR?: string;
  readonly QUOTA_LIKE_ACTIONS_PER_IP_PER_HOUR?: string;
  readonly QUOTA_VIEW_RECORDS_PER_IP_PER_HOUR?: string;
  readonly QUOTA_VIEW_RECORDS_PER_ACCOUNT_PER_HOUR?: string;
  readonly QUOTA_REMIX_BUNDLES_PER_IP_PER_HOUR?: string;
  readonly QUOTA_REMIX_BUNDLES_PER_ACCOUNT_PER_HOUR?: string;
  readonly QUOTA_REMIX_FILES_PER_IP_PER_HOUR?: string;
  readonly QUOTA_REMIX_FILES_PER_ACCOUNT_PER_HOUR?: string;
}

export interface ResolvedCloudQuotas {
  readonly globalPublishDisabled: boolean;
  readonly dailyPublishesPerAccount: number;
  readonly activeReleasesPerAccount: number;
  readonly dailyUploadBytesPerAccount: number;
  readonly totalStorageBytesPerAccount: number;
  readonly dailyPublishesPerIp: number;
  readonly globalDailyPublishes: number;
  readonly globalDailyUploadBytes: number;
  readonly otpRequestsPerEmailPerHour: number;
  readonly otpRequestsPerIpPerHour: number;
  readonly reportsPerIpPerHour: number;
  readonly autoHideUniqueReportThreshold: number;
  readonly highConfidenceAutoHideThreshold: number;
  readonly likeActionsPerAccountPerHour: number;
  readonly likeActionsPerIpPerHour: number;
  readonly viewRecordsPerIpPerHour: number;
  readonly viewRecordsPerAccountPerHour: number;
  readonly remixBundlesPerIpPerHour: number;
  readonly remixBundlesPerAccountPerHour: number;
  readonly remixFilesPerIpPerHour: number;
  readonly remixFilesPerAccountPerHour: number;
}

export interface CloudTurnstileVerifyInput {
  readonly token: string;
  readonly remoteIp: string;
  readonly secretKey: string;
  readonly verifyUrl: string;
}

export interface CloudTurnstileVerifyResult {
  readonly success: boolean;
  readonly errorCodes?: readonly string[];
}

export interface CloudEmailSendInput {
  readonly to: string;
  readonly from: string;
  readonly subject: string;
  readonly text: string;
  readonly html: string;
  readonly apiKey: string;
  readonly apiUrl: string;
}

export interface CloudGitHubProfile {
  readonly id: string;
  readonly login: string;
  readonly name?: string;
  readonly avatarUrl?: string;
  readonly email?: string;
}

export interface CloudRuntimeDeps {
  readonly cache: CfCache | null;
  readonly fetchImpl: typeof fetch;
  readonly now: () => Date;
  readonly verifyTurnstile?: (input: CloudTurnstileVerifyInput) => Promise<CloudTurnstileVerifyResult>;
  readonly sendEmail?: (input: CloudEmailSendInput) => Promise<void>;
  readonly exchangeGitHubCode?: (input: {
    readonly code: string;
    readonly redirectUri: string;
    readonly clientId: string;
    readonly clientSecret: string;
    readonly tokenUrl: string;
    readonly apiBaseUrl: string;
  }) => Promise<CloudGitHubProfile>;
}

export interface ResolvedCloudConfig {
  readonly origins: NormalizedCloudOriginConfig;
  readonly quotas: ResolvedCloudQuotas;
  readonly hashPepper: string;
  readonly githubConfigured: boolean;
  readonly emailOtpConfigured: boolean;
  readonly turnstileConfigured: boolean;
}

function parseBoolEnv(raw: string | undefined): boolean {
  if (!raw) return false;
  const norm = raw.trim().toLowerCase();
  return norm === "1" || norm === "true" || norm === "yes";
}

function parsePositiveIntEnv(raw: string | undefined, fallback: number): number {
  if (!raw) return fallback;
  const parsed = Number(raw.trim());
  if (!Number.isSafeInteger(parsed) || parsed <= 0) return fallback;
  return parsed;
}

export function resolveCloudConfig(env: CloudWorkerEnv): ResolvedCloudConfig {
  const allowLocalhostHttp = parseBoolEnv(env.ALLOW_LOCALHOST_HTTP);
  const origins = resolveCloudOriginConfigFromEnv(
    {
      [CLOUD_ENV_VARS.portalOrigin]: env.PORTAL_ORIGIN,
      [CLOUD_ENV_VARS.sandboxHostPattern]: env.SANDBOX_HOST_PATTERN,
    },
    { allowLocalhostHttp },
  );

  const quotas: ResolvedCloudQuotas = {
    globalPublishDisabled: parseBoolEnv(env.GLOBAL_PUBLISH_DISABLED),
    dailyPublishesPerAccount: parsePositiveIntEnv(
      env.QUOTA_DAILY_PUBLISHES_PER_ACCOUNT,
      CLOUD_DEFAULT_QUOTAS.dailyPublishesPerAccount,
    ),
    activeReleasesPerAccount: parsePositiveIntEnv(
      env.QUOTA_ACTIVE_RELEASES_PER_ACCOUNT,
      CLOUD_DEFAULT_QUOTAS.activeReleasesPerAccount,
    ),
    dailyUploadBytesPerAccount: parsePositiveIntEnv(
      env.QUOTA_DAILY_UPLOAD_BYTES_PER_ACCOUNT,
      CLOUD_DEFAULT_QUOTAS.dailyUploadBytesPerAccount,
    ),
    totalStorageBytesPerAccount: parsePositiveIntEnv(
      env.QUOTA_TOTAL_STORAGE_BYTES_PER_ACCOUNT,
      CLOUD_DEFAULT_QUOTAS.totalStorageBytesPerAccount,
    ),
    dailyPublishesPerIp: parsePositiveIntEnv(
      env.QUOTA_DAILY_PUBLISHES_PER_IP,
      CLOUD_DEFAULT_QUOTAS.dailyPublishesPerIp,
    ),
    globalDailyPublishes: parsePositiveIntEnv(
      env.QUOTA_GLOBAL_DAILY_PUBLISHES,
      CLOUD_DEFAULT_QUOTAS.globalDailyPublishes,
    ),
    globalDailyUploadBytes: parsePositiveIntEnv(
      env.QUOTA_GLOBAL_DAILY_UPLOAD_BYTES,
      CLOUD_DEFAULT_QUOTAS.globalDailyUploadBytes,
    ),
    otpRequestsPerEmailPerHour: parsePositiveIntEnv(
      env.QUOTA_OTP_PER_EMAIL_PER_HOUR,
      CLOUD_DEFAULT_QUOTAS.otpRequestsPerEmailPerHour,
    ),
    otpRequestsPerIpPerHour: parsePositiveIntEnv(
      env.QUOTA_OTP_PER_IP_PER_HOUR,
      CLOUD_DEFAULT_QUOTAS.otpRequestsPerIpPerHour,
    ),
    reportsPerIpPerHour: parsePositiveIntEnv(
      env.QUOTA_REPORTS_PER_IP_PER_HOUR,
      CLOUD_DEFAULT_QUOTAS.reportsPerIpPerHour,
    ),
    autoHideUniqueReportThreshold: parsePositiveIntEnv(
      env.QUOTA_AUTO_HIDE_UNIQUE_REPORTS,
      CLOUD_DEFAULT_QUOTAS.autoHideUniqueReportThreshold,
    ),
    highConfidenceAutoHideThreshold: parsePositiveIntEnv(
      env.QUOTA_HIGH_CONFIDENCE_AUTO_HIDE,
      CLOUD_DEFAULT_QUOTAS.highConfidenceAutoHideThreshold,
    ),
    likeActionsPerAccountPerHour: parsePositiveIntEnv(
      env.QUOTA_LIKE_ACTIONS_PER_ACCOUNT_PER_HOUR,
      CLOUD_DEFAULT_QUOTAS.likeActionsPerAccountPerHour,
    ),
    likeActionsPerIpPerHour: parsePositiveIntEnv(
      env.QUOTA_LIKE_ACTIONS_PER_IP_PER_HOUR,
      CLOUD_DEFAULT_QUOTAS.likeActionsPerIpPerHour,
    ),
    viewRecordsPerIpPerHour: parsePositiveIntEnv(
      env.QUOTA_VIEW_RECORDS_PER_IP_PER_HOUR,
      CLOUD_DEFAULT_QUOTAS.viewRecordsPerIpPerHour,
    ),
    viewRecordsPerAccountPerHour: parsePositiveIntEnv(
      env.QUOTA_VIEW_RECORDS_PER_ACCOUNT_PER_HOUR,
      CLOUD_DEFAULT_QUOTAS.viewRecordsPerAccountPerHour,
    ),
    remixBundlesPerIpPerHour: parsePositiveIntEnv(
      env.QUOTA_REMIX_BUNDLES_PER_IP_PER_HOUR,
      CLOUD_DEFAULT_QUOTAS.remixBundlesPerIpPerHour,
    ),
    remixBundlesPerAccountPerHour: parsePositiveIntEnv(
      env.QUOTA_REMIX_BUNDLES_PER_ACCOUNT_PER_HOUR,
      CLOUD_DEFAULT_QUOTAS.remixBundlesPerAccountPerHour,
    ),
    remixFilesPerIpPerHour: parsePositiveIntEnv(
      env.QUOTA_REMIX_FILES_PER_IP_PER_HOUR,
      CLOUD_DEFAULT_QUOTAS.remixFilesPerIpPerHour,
    ),
    remixFilesPerAccountPerHour: parsePositiveIntEnv(
      env.QUOTA_REMIX_FILES_PER_ACCOUNT_PER_HOUR,
      CLOUD_DEFAULT_QUOTAS.remixFilesPerAccountPerHour,
    ),
  };

  const hashPepper = env.SECRET_HASH_PEPPER?.trim();
  if (!hashPepper && !origins.portalOrigin.startsWith("http://")) {
    throw new Error("SECRET_HASH_PEPPER is required for a production portal");
  }

  return {
    origins,
    quotas,
    hashPepper: hashPepper || "pressmake-cloud-dev-pepper-v1",
    githubConfigured: Boolean(env.GITHUB_CLIENT_ID?.trim() && env.GITHUB_CLIENT_SECRET?.trim()),
    emailOtpConfigured: Boolean(env.RESEND_API_KEY?.trim() && env.EMAIL_FROM?.trim()),
    turnstileConfigured: Boolean(env.TURNSTILE_SECRET_KEY?.trim()),
  };
}

export function resolveDefaultRuntimeDeps(overrides?: Partial<CloudRuntimeDeps>): CloudRuntimeDeps {
  const globalCaches = (globalThis as unknown as { caches?: CfCacheStorage }).caches;
  const defaultCache = globalCaches?.default ?? null;
  return {
    cache: overrides?.cache !== undefined ? overrides.cache : defaultCache,
    fetchImpl: overrides?.fetchImpl ?? globalThis.fetch.bind(globalThis),
    now: overrides?.now ?? (() => new Date()),
    ...(overrides?.verifyTurnstile ? { verifyTurnstile: overrides.verifyTurnstile } : {}),
    ...(overrides?.sendEmail ? { sendEmail: overrides.sendEmail } : {}),
    ...(overrides?.exchangeGitHubCode ? { exchangeGitHubCode: overrides.exchangeGitHubCode } : {}),
  };
}

export function extractClientIp(request: Request): string {
  const cfIp = request.headers.get("cf-connecting-ip")?.trim();
  if (cfIp) return cfIp;
  return "127.0.0.1";
}

export function utcDayKey(date: Date): string {
  return date.toISOString().slice(0, 10);
}

export function utcHourKey(date: Date): string {
  return date.toISOString().slice(0, 13);
}
