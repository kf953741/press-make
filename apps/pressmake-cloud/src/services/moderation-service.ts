/**
 * Content safety, abuse reporting (covers BOTH `public` and `unlisted` releases),
 * automatic hide-before-review thresholds, administrator takedown/restore,
 * and append-only immutable moderation audit logging.
 */

import {
  CLOUD_HIGH_CONFIDENCE_AUTO_HIDE_REASONS,
  CLOUD_LIMITS,
  isValidReleaseId,
  validateAdminRestoreRequest,
  validateAdminTakedownRequest,
  validateCreateReportRequest,
  type CloudAdminAuditLogsResponse,
  type CloudAdminReportsResponse,
  type CloudAdminRestoreResponse,
  type CloudAdminTakedownResponse,
  type CloudCreateReportResponse,
} from "@pressmake/cloud-contract";
import { generateOpaqueId, hashWithPepper } from "../auth/pkce.js";
import { authenticateAdminRequest, authenticateRequest } from "../auth/session.js";
import { verifyTurnstileServerSide } from "../auth/turnstile.js";
import {
  extractClientIp,
  utcHourKey,
  type CloudRuntimeDeps,
  type CloudWorkerEnv,
  type ResolvedCloudConfig,
} from "../env.js";
import { jsonFail, jsonFailFromPayload, jsonOk, readJsonBody } from "../http-utils.js";
import { decodeTimestampIdCursor, type CloudD1Repo } from "../storage/d1-repo.js";
import {
  purgeProjectEdgeCaches,
  purgeReleaseEdgeCaches,
  type CloudR2Store,
} from "../storage/r2-store.js";
import { rebuildCommunityFeedSnapshot } from "./feed-service.js";

const HIGH_CONFIDENCE_SET = new Set<string>(CLOUD_HIGH_CONFIDENCE_AUTO_HIDE_REASONS);

export async function handleSubmitReleaseReport(params: {
  readonly request: Request;
  readonly releaseId: string;
  readonly env: CloudWorkerEnv;
  readonly config: ResolvedCloudConfig;
  readonly deps: CloudRuntimeDeps;
  readonly repo: CloudD1Repo;
  readonly r2: CloudR2Store;
}): Promise<Response> {
  const { request, releaseId, env, config, deps, repo, r2 } = params;
  const now = deps.now();
  const nowIso = now.toISOString();

  if (!isValidReleaseId(releaseId)) {
    return jsonFail("RELEASE_NOT_FOUND", "Release not found");
  }

  const body = await readJsonBody(request);
  if (!body.ok) return body.response;
  const validated = validateCreateReportRequest(body.value);
  if (!validated.ok) return jsonFailFromPayload(validated.error);

  const clientIp = extractClientIp(request);
  const turnstile = await verifyTurnstileServerSide({
    portalOrigin: config.origins.portalOrigin,
    token: validated.value.turnstileToken,
    remoteIp: clientIp,
    env,
    deps,
  });
  if (!turnstile.ok) {
    return jsonFail(turnstile.code, turnstile.message);
  }

  const release = await repo.getReleaseWithAuthor(releaseId);
  if (!release || release.status === "unpublished_by_author") {
    return jsonFail("RELEASE_NOT_FOUND", "Release not found");
  }
  if (release.status === "taken_down") {
    return jsonFail("RELEASE_TAKEN_DOWN", "Release has already been taken down");
  }

  const ipHash = await hashWithPepper(config.hashPepper, "ip", clientIp);
  const hourKey = utcHourKey(now);
  const ipHourlyReports = await repo.getQuotaCounter(`report_ip:${ipHash}`, "reports", hourKey);
  if (ipHourlyReports >= config.quotas.reportsPerIpPerHour) {
    return jsonFail("RATE_LIMITED", "Too many abuse reports submitted from this IP address");
  }

  const auth = await authenticateRequest(request, repo, nowIso);
  const reporterType = auth.kind === "authenticated" ? "user" : "anonymous";
  const reporterHash =
    auth.kind === "authenticated"
      ? await hashWithPepper(config.hashPepper, "reporter_user", auth.session.user.id)
      : await hashWithPepper(config.hashPepper, "reporter_ip", clientIp);

  const duplicate = await repo.hasReporterReportedRelease(releaseId, reporterHash);
  if (duplicate) {
    return jsonFail("REPORT_DUPLICATE", "You have already submitted a report for this release");
  }

  const reportId = generateOpaqueId("rpt");
  const inserted = await repo.insertReport({
    reportId,
    releaseId,
    reason: validated.value.reason,
    details: validated.value.details,
    reporterType,
    reporterHash,
    reporterIpHash: ipHash,
    nowIso,
    hour: hourKey,
    hourlyLimit: config.quotas.reportsPerIpPerHour,
  });
  if (!inserted) {
    if (await repo.hasReporterReportedRelease(releaseId, reporterHash)) {
      return jsonFail("REPORT_DUPLICATE", "You have already submitted a report for this release");
    }
    const current = await repo.getReleaseWithAuthor(releaseId);
    if (current?.status === "taken_down") return jsonFail("RELEASE_TAKEN_DOWN", "Release has already been taken down");
    if (!current || current.status === "unpublished_by_author") return jsonFail("RELEASE_NOT_FOUND", "Release not found");
    return jsonFail("RATE_LIMITED", "Too many abuse reports submitted from this IP address");
  }

  const openReportCount = await repo.countOpenUniqueReports(releaseId);
  const isHighConfidence = HIGH_CONFIDENCE_SET.has(validated.value.reason);
  const minimumOpenReports = isHighConfidence
    ? Math.min(config.quotas.highConfidenceAutoHideThreshold, config.quotas.autoHideUniqueReportThreshold)
    : config.quotas.autoHideUniqueReportThreshold;

  let autoHidden = false;
  if (release.status === "active" && openReportCount >= minimumOpenReports) {
    autoHidden = await repo.setReleaseStatus({
      releaseId,
      status: "hidden_under_review",
      nowIso,
      from: ["active"],
      minimumOpenReports,
      audit: {
        auditLogId: generateOpaqueId("aud"),
        action: "auto_hide",
        targetReleaseId: releaseId,
        targetUserId: release.author_id,
        actorId: "system:auto-moderation",
        actorRole: "system",
        reason: isHighConfidence
          ? `High-confidence abuse report (${validated.value.reason})`
          : `Reached unique report auto-hide threshold (${openReportCount})`,
        metadata: { reportId, reasonCategory: validated.value.reason, openReportCount, visibility: release.visibility },
        nowIso,
      },
    });
  }

  if (autoHidden) {
    const files = await repo.listReleaseFiles(releaseId);
    await purgeReleaseEdgeCaches({
      cache: deps.cache,
      origins: config.origins,
      releaseId,
      filePaths: files.map((f) => f.rel_path),
      coverExtension: release.cover_extension,
      projectSlug: release.project_slug,
    });

    if (release.visibility === "public") {
      await rebuildCommunityFeedSnapshot({
        repo,
        r2,
        cache: deps.cache,
        origins: config.origins,
        now,
      });
    }
  }

  const payload: CloudCreateReportResponse = {
    reportId,
    releaseId,
    accepted: true,
    autoHidden,
  };
  return jsonOk(payload, { status: 201 });
}

export async function handleAdminListReports(params: {
  readonly request: Request;
  readonly env: CloudWorkerEnv;
  readonly deps: CloudRuntimeDeps;
  readonly repo: CloudD1Repo;
}): Promise<Response> {
  const { request, env, deps, repo } = params;
  const nowIso = deps.now().toISOString();

  const admin = await authenticateAdminRequest(request, env, repo, nowIso);
  if (!admin.ok) return jsonFail(admin.code, admin.message);

  const url = new URL(request.url);
  const sp = url.searchParams;
  const statusRaw = sp.get("status")?.trim();
  let status: "open" | "resolved" | "dismissed" | undefined;
  if (statusRaw) {
    if (statusRaw !== "open" && statusRaw !== "resolved" && statusRaw !== "dismissed") {
      return jsonFail("INVALID_REQUEST", 'status must be "open", "resolved", or "dismissed"');
    }
    status = statusRaw;
  }

  const releaseId = sp.get("releaseId")?.trim() || undefined;
  if (releaseId && !isValidReleaseId(releaseId)) {
    return jsonFail("INVALID_REQUEST", "Invalid releaseId filter");
  }

  let limit: number = CLOUD_LIMITS.defaultFeedPageSize;
  const rawLimit = sp.get("limit")?.trim();
  if (rawLimit) {
    const num = Number(rawLimit);
    if (!Number.isInteger(num) || num < 1 || num > CLOUD_LIMITS.maxFeedPageSize) {
      return jsonFail("INVALID_REQUEST", `limit must be 1..${CLOUD_LIMITS.maxFeedPageSize}`);
    }
    limit = num;
  }

  const rawCursor = sp.get("cursor")?.trim();
  const cursor = rawCursor ? decodeTimestampIdCursor(rawCursor) : null;
  if (rawCursor && !cursor) {
    return jsonFail("INVALID_REQUEST", "Invalid cursor");
  }

  const res = await repo.listReports({
    ...(status !== undefined ? { status } : {}),
    ...(releaseId !== undefined ? { releaseId } : {}),
    limit,
    cursor,
  });
  const payload: CloudAdminReportsResponse = {
    items: res.items,
    nextCursor: res.nextCursor,
  };
  return jsonOk(payload);
}

export async function handleAdminTakedownRelease(params: {
  readonly request: Request;
  readonly releaseId: string;
  readonly env: CloudWorkerEnv;
  readonly config: ResolvedCloudConfig;
  readonly deps: CloudRuntimeDeps;
  readonly repo: CloudD1Repo;
  readonly r2: CloudR2Store;
}): Promise<Response> {
  const { request, releaseId, env, config, deps, repo, r2 } = params;
  const now = deps.now();
  const nowIso = now.toISOString();

  const admin = await authenticateAdminRequest(request, env, repo, nowIso);
  if (!admin.ok) return jsonFail(admin.code, admin.message);

  if (!isValidReleaseId(releaseId)) {
    return jsonFail("RELEASE_NOT_FOUND", "Release not found");
  }

  const body = await readJsonBody(request);
  if (!body.ok) return body.response;
  const validated = validateAdminTakedownRequest(body.value);
  if (!validated.ok) return jsonFailFromPayload(validated.error);

  const release = await repo.getReleaseWithAuthor(releaseId);
  if (!release) {
    return jsonFail("RELEASE_NOT_FOUND", "Release not found");
  }

  const files = await repo.listReleaseFiles(releaseId);
  const req = validated.value;

  const auditLogId = generateOpaqueId("aud");
  const transitioned = await repo.setReleaseStatus({
    releaseId,
    status: "taken_down",
    assetsPurged: req.purgeAssets,
    nowIso,
    from: [release.status],
    resolveReports: "resolved",
    audit: {
      auditLogId,
      action: "admin_takedown",
      targetReleaseId: releaseId,
      targetUserId: release.author_id,
      actorId: admin.actorId,
      actorRole: "admin",
      reason: req.reason,
      metadata: { purgeAssets: req.purgeAssets, suspendAuthor: req.suspendAuthor, previousStatus: release.status },
      nowIso,
    },
  });
  if (!transitioned) return jsonFail("CONFLICT", "Release changed concurrently; refresh and retry");

  if (req.suspendAuthor) {
    await repo.suspendUserAndRevokeSessions(release.author_id, nowIso);
    await repo.appendAuditLog({
      auditLogId: generateOpaqueId("aud"),
      action: "account_suspend",
      targetReleaseId: releaseId,
      targetUserId: release.author_id,
      actorId: admin.actorId,
      actorRole: "admin",
      reason: req.reason,
      nowIso,
    });
  }

  if (req.purgeAssets) {
    await r2.deleteReleaseObjects(releaseId);
    await repo.markReleasePurgeComplete(releaseId);
  }

  const cachePurged = await purgeReleaseEdgeCaches({
    cache: deps.cache,
    origins: config.origins,
    releaseId,
    filePaths: files.map((f) => f.rel_path),
    coverExtension: release.cover_extension,
    projectSlug: release.project_slug,
  });

  await rebuildCommunityFeedSnapshot({
    repo,
    r2,
    cache: deps.cache,
    origins: config.origins,
    now,
  });

  const payload: CloudAdminTakedownResponse = {
    releaseId,
    status: "taken_down",
    assetsPurged: req.purgeAssets || release.assets_purged === 1,
    cachePurged,
    authorSuspended: req.suspendAuthor,
    auditLogId,
  };
  return jsonOk(payload);
}

export async function handleAdminRestoreRelease(params: {
  readonly request: Request;
  readonly releaseId: string;
  readonly env: CloudWorkerEnv;
  readonly config: ResolvedCloudConfig;
  readonly deps: CloudRuntimeDeps;
  readonly repo: CloudD1Repo;
  readonly r2: CloudR2Store;
}): Promise<Response> {
  const { request, releaseId, env, config, deps, repo, r2 } = params;
  const now = deps.now();
  const nowIso = now.toISOString();

  const admin = await authenticateAdminRequest(request, env, repo, nowIso);
  if (!admin.ok) return jsonFail(admin.code, admin.message);

  if (!isValidReleaseId(releaseId)) {
    return jsonFail("RELEASE_NOT_FOUND", "Release not found");
  }

  const body = await readJsonBody(request);
  if (!body.ok) return body.response;
  const validated = validateAdminRestoreRequest(body.value);
  if (!validated.ok) return jsonFailFromPayload(validated.error);

  const release = await repo.getReleaseWithAuthor(releaseId);
  if (!release) {
    return jsonFail("RELEASE_NOT_FOUND", "Release not found");
  }
  if (release.assets_purged === 1 || !(await r2.hasReleaseFile(releaseId, release.entry))) {
    return jsonFail(
      "CONFLICT",
      "Release assets have been purged from storage and cannot be restored",
    );
  }

  const auditLogId = generateOpaqueId("aud");
  const transitioned = await repo.setReleaseStatus({
    releaseId,
    status: "active",
    nowIso,
    from: [release.status],
    resolveReports: "dismissed",
    audit: {
      auditLogId,
      action: "admin_restore",
      targetReleaseId: releaseId,
      targetUserId: release.author_id,
      actorId: admin.actorId,
      actorRole: "admin",
      reason: validated.value.reason,
      metadata: { previousStatus: release.status },
      nowIso,
    },
  });
  if (!transitioned) return jsonFail("CONFLICT", "Release changed concurrently; refresh and retry");

  if (release.project_slug) {
    await purgeProjectEdgeCaches({
      cache: deps.cache,
      origins: config.origins,
      projectSlug: release.project_slug,
    });
  }

  if (release.visibility === "public") {
    await rebuildCommunityFeedSnapshot({
      repo,
      r2,
      cache: deps.cache,
      origins: config.origins,
      now,
    });
  }

  const payload: CloudAdminRestoreResponse = {
    releaseId,
    status: "active",
    auditLogId,
  };
  return jsonOk(payload);
}

export async function handleAdminListAuditLogs(params: {
  readonly request: Request;
  readonly env: CloudWorkerEnv;
  readonly deps: CloudRuntimeDeps;
  readonly repo: CloudD1Repo;
}): Promise<Response> {
  const { request, env, deps, repo } = params;
  const nowIso = deps.now().toISOString();

  const admin = await authenticateAdminRequest(request, env, repo, nowIso);
  if (!admin.ok) return jsonFail(admin.code, admin.message);

  const url = new URL(request.url);
  const sp = url.searchParams;
  const releaseId = sp.get("releaseId")?.trim() || undefined;
  if (releaseId && !isValidReleaseId(releaseId)) {
    return jsonFail("INVALID_REQUEST", "Invalid releaseId filter");
  }

  let limit: number = CLOUD_LIMITS.defaultFeedPageSize;
  const rawLimit = sp.get("limit")?.trim();
  if (rawLimit) {
    const num = Number(rawLimit);
    if (!Number.isInteger(num) || num < 1 || num > CLOUD_LIMITS.maxFeedPageSize) {
      return jsonFail("INVALID_REQUEST", `limit must be 1..${CLOUD_LIMITS.maxFeedPageSize}`);
    }
    limit = num;
  }

  const rawCursor = sp.get("cursor")?.trim();
  const cursor = rawCursor ? decodeTimestampIdCursor(rawCursor) : null;
  if (rawCursor && !cursor) {
    return jsonFail("INVALID_REQUEST", "Invalid cursor");
  }

  const res = await repo.listAuditLogs({
    ...(releaseId !== undefined ? { releaseId } : {}),
    limit,
    cursor,
  });

  const payload: CloudAdminAuditLogsResponse = {
    items: res.items,
    nextCursor: res.nextCursor,
  };
  return jsonOk(payload);
}
