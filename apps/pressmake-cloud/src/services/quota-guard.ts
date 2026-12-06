/**
 * Multi-tier publish quota guard & global circuit breaker.
 * Protects Cloudflare Workers/R2/D1 against runaway upload costs across:
 *   1. Global emergency kill switch + global daily publish/byte circuit breaker (`GLOBAL_CIRCUIT_OPEN`)
 *   2. Per-account daily publish/byte & active release/storage quotas (`ACCOUNT_QUOTA_EXCEEDED`)
 *   3. Per-IP daily publish quotas (`IP_QUOTA_EXCEEDED`)
 */

import type { CloudErrorCode } from "@pressmake/cloud-contract";
import { utcDayKey, type ResolvedCloudConfig } from "../env.js";
import type { CloudD1Repo } from "../storage/d1-repo.js";

export type QuotaReservationResult =
  | { readonly ok: true; readonly windowDay: string }
  | {
      readonly ok: false;
      readonly code: CloudErrorCode;
      readonly message: string;
      readonly details?: Readonly<Record<string, unknown>>;
    };

export async function checkAndReservePublishQuota(params: {
  readonly repo: CloudD1Repo;
  readonly config: ResolvedCloudConfig;
  readonly userId: string;
  readonly clientIpHash: string;
  readonly bundleBytes: number;
  readonly now: Date;
}): Promise<QuotaReservationResult> {
  const { repo, config, userId, clientIpHash, bundleBytes, now } = params;
  const q = config.quotas;

  if (q.globalPublishDisabled) {
    return {
      ok: false,
      code: "GLOBAL_CIRCUIT_OPEN",
      message: "Publishing is temporarily paused by global circuit breaker",
    };
  }

  const day = utcDayKey(now);
  const nowIso = now.toISOString();
  const userScope = `user:${userId}`;
  const ipScope = `ip:${clientIpHash}`;

  const [
    globalPublishes,
    globalBytes,
    accountPublishes,
    accountBytes,
    ipPublishes,
    storage,
  ] = await Promise.all([
    repo.getQuotaCounter("global", "publishes", day),
    repo.getQuotaCounter("global", "upload_bytes", day),
    repo.getQuotaCounter(userScope, "publishes", day),
    repo.getQuotaCounter(userScope, "upload_bytes", day),
    repo.getQuotaCounter(ipScope, "publishes", day),
    repo.getAccountStorageUsage(userId, nowIso),
  ]);

  if (globalPublishes + 1 > q.globalDailyPublishes) {
    return {
      ok: false,
      code: "GLOBAL_CIRCUIT_OPEN",
      message: "Global daily publish circuit breaker has been reached; please try again later",
      details: { limit: q.globalDailyPublishes },
    };
  }
  if (globalBytes + bundleBytes > q.globalDailyUploadBytes) {
    return {
      ok: false,
      code: "GLOBAL_CIRCUIT_OPEN",
      message: "Global daily upload bandwidth circuit breaker has been reached; please try again later",
      details: { limitBytes: q.globalDailyUploadBytes },
    };
  }

  if (accountPublishes + 1 > q.dailyPublishesPerAccount) {
    return {
      ok: false,
      code: "ACCOUNT_QUOTA_EXCEEDED",
      message: `Daily publish limit (${q.dailyPublishesPerAccount}) exceeded for this account`,
      details: { used: accountPublishes, limit: q.dailyPublishesPerAccount },
    };
  }
  if (accountBytes + bundleBytes > q.dailyUploadBytesPerAccount) {
    return {
      ok: false,
      code: "ACCOUNT_QUOTA_EXCEEDED",
      message: `Daily upload byte limit (${q.dailyUploadBytesPerAccount} bytes) exceeded for this account`,
      details: { used: accountBytes, requested: bundleBytes, limit: q.dailyUploadBytesPerAccount },
    };
  }
  if (storage.activeReleasesCount + 1 > q.activeReleasesPerAccount) {
    return {
      ok: false,
      code: "ACCOUNT_QUOTA_EXCEEDED",
      message: `Maximum active releases per account (${q.activeReleasesPerAccount}) reached`,
      details: { used: storage.activeReleasesCount, limit: q.activeReleasesPerAccount },
    };
  }
  if (storage.totalStorageBytes + bundleBytes > q.totalStorageBytesPerAccount) {
    return {
      ok: false,
      code: "ACCOUNT_QUOTA_EXCEEDED",
      message: `Total storage quota (${q.totalStorageBytesPerAccount} bytes) exceeded for this account`,
      details: {
        used: storage.totalStorageBytes,
        requested: bundleBytes,
        limit: q.totalStorageBytesPerAccount,
      },
    };
  }

  if (ipPublishes + 1 > q.dailyPublishesPerIp) {
    return {
      ok: false,
      code: "IP_QUOTA_EXCEEDED",
      message: `Daily publish limit (${q.dailyPublishesPerIp}) exceeded for this network address`,
      details: { used: ipPublishes, limit: q.dailyPublishesPerIp },
    };
  }

  await Promise.all([
    repo.incrementQuotaCounter("global", "publishes", day, 1, nowIso),
    repo.incrementQuotaCounter("global", "upload_bytes", day, bundleBytes, nowIso),
    repo.incrementQuotaCounter(userScope, "publishes", day, 1, nowIso),
    repo.incrementQuotaCounter(userScope, "upload_bytes", day, bundleBytes, nowIso),
    repo.incrementQuotaCounter(ipScope, "publishes", day, 1, nowIso),
  ]);

  return { ok: true, windowDay: day };
}

export async function releaseReservedPublishQuota(params: {
  readonly repo: CloudD1Repo;
  readonly userId: string;
  readonly clientIpHash: string;
  readonly bundleBytes: number;
  readonly windowDay: string;
  readonly now: Date;
}): Promise<void> {
  const { repo, userId, clientIpHash, bundleBytes, windowDay, now } = params;
  const nowIso = now.toISOString();
  const userScope = `user:${userId}`;
  const ipScope = `ip:${clientIpHash}`;

  await Promise.all([
    repo.decrementQuotaCounter("global", "publishes", windowDay, 1, nowIso),
    repo.decrementQuotaCounter("global", "upload_bytes", windowDay, bundleBytes, nowIso),
    repo.decrementQuotaCounter(userScope, "publishes", windowDay, 1, nowIso),
    repo.decrementQuotaCounter(userScope, "upload_bytes", windowDay, bundleBytes, nowIso),
    repo.decrementQuotaCounter(ipScope, "publishes", windowDay, 1, nowIso),
  ]);
}
