/**
 * Community engagement service:
 *   - `POST /api/v1/releases/:id/like` & `DELETE /api/v1/releases/:id/like` (authenticated, idempotent, atomic, rate-limited)
 *   - `POST /api/v1/releases/:id/view` (anonymous or authenticated, salted viewer-hash 30-min dedupe, atomic, rate-limited)
 */

import {
  CLOUD_LIMITS,
  validateRecordViewRequest,
  validateReleaseIdParam,
  validateReleaseLikeBody,
  type CloudRecordViewResponse,
  type CloudReleaseStatus,
  type CloudToggleLikeResponse,
} from "@pressmake/cloud-contract";
import { hashWithPepper } from "../auth/pkce.js";
import { authenticateRequest, requireAuthenticatedUser } from "../auth/session.js";
import {
  extractClientIp,
  utcHourKey,
  type CloudRuntimeDeps,
  type ResolvedCloudConfig,
} from "../env.js";
import { jsonFail, jsonFailFromPayload, jsonOk, readJsonBody } from "../http-utils.js";
import type { CloudD1Repo } from "../storage/d1-repo.js";

function inactiveReleaseResponse(status?: CloudReleaseStatus): Response {
  if (status === "hidden_under_review") {
    return jsonFail("RELEASE_HIDDEN", "This game is temporarily hidden pending safety review");
  }
  if (status === "taken_down") {
    return jsonFail("RELEASE_TAKEN_DOWN", "This game has been removed");
  }
  return jsonFail("RELEASE_NOT_FOUND", "Release not found");
}

async function handleToggleLike(params: {
  readonly request: Request;
  readonly releaseId: string;
  readonly mode: "like" | "unlike";
  readonly config: ResolvedCloudConfig;
  readonly deps: CloudRuntimeDeps;
  readonly repo: CloudD1Repo;
}): Promise<Response> {
  const { request, releaseId, mode, config, deps, repo } = params;
  const now = deps.now();
  const nowIso = now.toISOString();

  const auth = await requireAuthenticatedUser(request, repo, nowIso);
  if (!auth.ok) return auth.response;

  const idCheck = validateReleaseIdParam(releaseId);
  if (!idCheck.ok) return jsonFailFromPayload(idCheck.error);
  const validReleaseId = idCheck.value;

  const body = await readJsonBody(request, { allowEmpty: true });
  if (!body.ok) return body.response;
  const bodyCheck = validateReleaseLikeBody(body.value);
  if (!bodyCheck.ok) return jsonFailFromPayload(bodyCheck.error);

  const release = await repo.getReleaseWithAuthor(validReleaseId);
  if (!release || release.status !== "active") {
    return inactiveReleaseResponse(release?.status);
  }

  const clientIp = extractClientIp(request);
  const ipHash = await hashWithPepper(config.hashPepper, "ip", clientIp);
  const hourKey = utcHourKey(now);

  const allowed = await repo.consumeHourlyRateLimit({
    checks: [
      {
        scopeKey: `like_user:${auth.session.user.id}`,
        metric: "like_actions",
        limit: config.quotas.likeActionsPerAccountPerHour,
      },
      {
        scopeKey: `like_ip:${ipHash}`,
        metric: "like_actions",
        limit: config.quotas.likeActionsPerIpPerHour,
      },
    ],
    windowKey: hourKey,
    nowIso,
  });
  if (!allowed) {
    return jsonFail(
      "LIKE_RATE_LIMITED",
      "Too many like actions; please wait a bit before trying again",
    );
  }

  const result =
    mode === "like"
      ? await repo.addReleaseLike({
          releaseId: validReleaseId,
          userId: auth.session.user.id,
          nowIso,
        })
      : await repo.removeReleaseLike({
          releaseId: validReleaseId,
          userId: auth.session.user.id,
        });

  if (!result.active) {
    const current = await repo.getReleaseWithAuthor(validReleaseId);
    return inactiveReleaseResponse(current?.status);
  }

  const liked = mode === "like";
  const payload: CloudToggleLikeResponse = {
    releaseId: validReleaseId,
    liked,
    viewerHasLiked: liked,
    likeCount: result.likeCount,
    changed: result.changed,
  };
  return jsonOk(payload);
}

export async function handleLikeRelease(params: {
  readonly request: Request;
  readonly releaseId: string;
  readonly config: ResolvedCloudConfig;
  readonly deps: CloudRuntimeDeps;
  readonly repo: CloudD1Repo;
}): Promise<Response> {
  return handleToggleLike({ ...params, mode: "like" });
}

export async function handleUnlikeRelease(params: {
  readonly request: Request;
  readonly releaseId: string;
  readonly config: ResolvedCloudConfig;
  readonly deps: CloudRuntimeDeps;
  readonly repo: CloudD1Repo;
}): Promise<Response> {
  return handleToggleLike({ ...params, mode: "unlike" });
}

export async function handleRecordReleaseView(params: {
  readonly request: Request;
  readonly releaseId: string;
  readonly config: ResolvedCloudConfig;
  readonly deps: CloudRuntimeDeps;
  readonly repo: CloudD1Repo;
}): Promise<Response> {
  const { request, releaseId, config, deps, repo } = params;
  const now = deps.now();
  const nowIso = now.toISOString();

  const idCheck = validateReleaseIdParam(releaseId);
  if (!idCheck.ok) return jsonFailFromPayload(idCheck.error);
  const validReleaseId = idCheck.value;

  const body = await readJsonBody(request, { allowEmpty: true });
  if (!body.ok) return body.response;
  const validated = validateRecordViewRequest(body.value);
  if (!validated.ok) return jsonFailFromPayload(validated.error);

  const release = await repo.getReleaseWithAuthor(validReleaseId);
  if (!release || release.status !== "active") {
    return inactiveReleaseResponse(release?.status);
  }

  const auth = await authenticateRequest(request, repo, nowIso);
  const viewerUserId = auth.kind === "authenticated" ? auth.session.user.id : undefined;

  const clientIp = extractClientIp(request);
  const ipHash = await hashWithPepper(config.hashPepper, "ip", clientIp);
  const hourKey = utcHourKey(now);

  const rateChecks = [
    {
      scopeKey: `view_ip:${ipHash}`,
      metric: "view_records",
      limit: config.quotas.viewRecordsPerIpPerHour,
    },
    ...(viewerUserId
      ? [
          {
            scopeKey: `view_user:${viewerUserId}`,
            metric: "view_records",
            limit: config.quotas.viewRecordsPerAccountPerHour,
          },
        ]
      : []),
  ];

  const allowed = await repo.consumeHourlyRateLimit({
    checks: rateChecks,
    windowKey: hourKey,
    nowIso,
  });
  if (!allowed) {
    return jsonFail(
      "VIEW_RATE_LIMITED",
      "Too many view requests; please try again later",
    );
  }

  const viewerHash = viewerUserId
    ? await hashWithPepper(config.hashPepper, "view_user", viewerUserId)
    : await hashWithPepper(config.hashPepper, "view_ip", clientIp);

  const windowBucket = Math.floor(
    now.getTime() / (CLOUD_LIMITS.viewDedupeWindowSeconds * 1000),
  );

  const result = await repo.recordReleaseViewIfFresh({
    releaseId: validReleaseId,
    viewerHash,
    windowBucket,
    nowIso,
  });
  if (!result.active) {
    const current = await repo.getReleaseWithAuthor(validReleaseId);
    return inactiveReleaseResponse(current?.status);
  }

  const payload: CloudRecordViewResponse = {
    releaseId: validReleaseId,
    counted: result.counted,
    viewCount: result.viewCount,
    dedupeWindowSeconds: CLOUD_LIMITS.viewDedupeWindowSeconds,
  };
  return jsonOk(payload);
}
