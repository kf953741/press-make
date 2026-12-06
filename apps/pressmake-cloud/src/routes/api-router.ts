/**
 * Strict portal-only JSON API router (`/api/v1/*`).
 * Never reachable from game sandbox hosts (`g-{releaseId}.*`) or unknown hosts.
 */

import {
  CLOUD_API_ROUTES,
  CLOUD_CONTRACT_VERSION,
  CLOUD_COOKIE_NAMES,
  CLOUD_LIMITS,
  buildGameIframeAttributes,
  isValidReleaseId,
  shouldNoIndexPortalRelease,
  validateFeedQuery,
  type CloudHealthResponse,
  type CloudReleasePlayResponse,
} from "@pressmake/cloud-contract";
import { handleEmailRequestOtp, handleEmailVerifyOtp } from "../auth/email-otp.js";
import { handleGitHubOAuthCallback, handleGitHubOAuthStart } from "../auth/github-oauth.js";
import { extractBearerToken, handleAuthLogout, handleAuthMe, handleDesktopExchange } from "../auth/session.js";
import { parseCookieHeader } from "../auth/pkce.js";
import type { CloudRuntimeDeps, CloudWorkerEnv, ResolvedCloudConfig } from "../env.js";
import { jsonFail, jsonFailFromPayload, jsonOk } from "../http-utils.js";
import { queryCommunityFeed } from "../services/feed-service.js";
import {
  handleAdminListAuditLogs,
  handleAdminListReports,
  handleAdminRestoreRelease,
  handleAdminTakedownRelease,
  handleSubmitReleaseReport,
} from "../services/moderation-service.js";
import {
  handleAbortPublishSession,
  handleCommitPublishSession,
  handleCreatePublishSession,
  handleListMyReleases,
  handleUnpublishAuthorRelease,
  handleUpdateAuthorRelease,
  handleUploadSessionCover,
  handleUploadSessionFile,
} from "../services/publish-service.js";
import { mapReleaseRowToPublished, type CloudD1Repo } from "../storage/d1-repo.js";
import type { CloudR2Store } from "../storage/r2-store.js";

function decodePathSegment(raw: string): string | null {
  try {
    const decoded = decodeURIComponent(raw);
    if (!decoded || decoded.includes("/") || decoded.includes("\\") || decoded.includes("\0")) {
      return null;
    }
    return decoded;
  } catch {
    return null;
  }
}

export async function handleApiRequest(params: {
  readonly request: Request;
  readonly url: URL;
  readonly env: CloudWorkerEnv;
  readonly config: ResolvedCloudConfig;
  readonly deps: CloudRuntimeDeps;
  readonly repo: CloudD1Repo;
  readonly r2: CloudR2Store;
}): Promise<Response> {
  const { request, url, env, config, deps, repo, r2 } = params;
  const method = request.method.toUpperCase();
  const pathname = url.pathname;
  const now = deps.now();

  if (["POST", "PUT", "PATCH", "DELETE"].includes(method)) {
    const origin = request.headers.get("origin");
    const usesCookie = !extractBearerToken(request) &&
      parseCookieHeader(request.headers.get("cookie")).has(CLOUD_COOKIE_NAMES.session);
    if ((origin !== null || usesCookie) && origin !== config.origins.portalOrigin) {
      return jsonFail("FORBIDDEN", "Request origin does not match the portal");
    }
  }

  // 1. Health & contract discovery
  if (pathname === CLOUD_API_ROUTES.health && method === "GET") {
    const payload: CloudHealthResponse = {
      contractVersion: CLOUD_CONTRACT_VERSION,
      portalOrigin: config.origins.portalOrigin,
      sandboxHostPattern: config.origins.sandboxHostPattern,
      features: {
        githubOAuth: config.githubConfigured || Boolean(deps.exchangeGitHubCode),
        emailOtp: config.emailOtpConfigured || Boolean(deps.sendEmail),
        turnstileRequired: true,
      },
      limits: {
        maxTotalBytes: CLOUD_LIMITS.maxTotalBytes,
        maxSingleFileBytes: CLOUD_LIMITS.maxSingleFileBytes,
        maxFilesPerRelease: CLOUD_LIMITS.maxFilesPerRelease,
        maxCoverBytes: CLOUD_LIMITS.maxCoverBytes,
      },
    };
    return jsonOk(payload, { headers: { "cache-control": "public, max-age=30" } });
  }

  // 2. Auth & Sessions
  if (pathname === CLOUD_API_ROUTES.authMe && method === "GET") {
    return handleAuthMe(request, config, repo, now);
  }
  if (pathname === CLOUD_API_ROUTES.authLogout && method === "POST") {
    return handleAuthLogout(request, repo, now);
  }
  if (pathname === CLOUD_API_ROUTES.authGithubStart && method === "GET") {
    return handleGitHubOAuthStart(request, env, config, deps, repo);
  }
  if (pathname === CLOUD_API_ROUTES.authGithubCallback && method === "GET") {
    return handleGitHubOAuthCallback(request, env, config, deps, repo);
  }
  if (pathname === CLOUD_API_ROUTES.authEmailRequestOtp && method === "POST") {
    return handleEmailRequestOtp(request, env, config, deps, repo);
  }
  if (pathname === CLOUD_API_ROUTES.authEmailVerifyOtp && method === "POST") {
    return handleEmailVerifyOtp(request, config, deps, repo);
  }
  if (pathname === CLOUD_API_ROUTES.authDesktopExchange && method === "POST") {
    return handleDesktopExchange(request, config, repo, now);
  }

  // 3. Publish Staging & Commit Pipeline
  if (pathname === CLOUD_API_ROUTES.publishSessions && method === "POST") {
    return handleCreatePublishSession({ request, config, deps, repo });
  }

  const sessionsPrefix = `${CLOUD_API_ROUTES.publishSessions}/`;
  if (pathname.startsWith(sessionsPrefix)) {
    const rest = pathname.slice(sessionsPrefix.length);
    const firstSlash = rest.indexOf("/");
    if (firstSlash < 0) {
      const sessionId = decodePathSegment(rest);
      if (sessionId && method === "DELETE") {
        return handleAbortPublishSession({ request, sessionId, deps, repo, r2 });
      }
    } else {
      const sessionId = decodePathSegment(rest.slice(0, firstSlash));
      const subPath = rest.slice(firstSlash + 1);
      if (sessionId) {
        if (subPath === "cover" && method === "PUT") {
          return handleUploadSessionCover({ request, sessionId, config, deps, repo, r2 });
        }
        if (subPath === "commit" && method === "POST") {
          return handleCommitPublishSession({ request, sessionId, config, deps, repo, r2 });
        }
        if (subPath.startsWith("files/") && method === "PUT") {
          // Intentionally keep rawRelPath un-decoded so `%2e%2e` / `%2f` fail path validation.
          const rawRelPath = subPath.slice("files/".length);
          return handleUploadSessionFile({ request, sessionId, rawRelPath, config, deps, repo, r2 });
        }
      }
    }
  }

  // 4. Community Feed & Creator Library
  if (pathname === CLOUD_API_ROUTES.feed && method === "GET") {
    const sp = url.searchParams;
    const rawQuery: Record<string, string | undefined> = {
      cursor: sp.get("cursor") ?? undefined,
      limit: sp.get("limit") ?? undefined,
      engine: sp.get("engine") ?? undefined,
      tag: sp.get("tag") ?? undefined,
      q: sp.get("q") ?? undefined,
      sort: sp.get("sort") ?? undefined,
    };
    const validated = validateFeedQuery(rawQuery);
    if (!validated.ok) return jsonFailFromPayload(validated.error);

    const feedRes = await queryCommunityFeed({
      query: validated.value,
      repo,
      r2,
      cache: deps.cache,
      origins: config.origins,
      now,
    });
    if (!feedRes.ok) {
      return jsonFail("INVALID_REQUEST", feedRes.message);
    }
    return jsonOk(feedRes.data);
  }

  if (pathname === CLOUD_API_ROUTES.myReleases && method === "GET") {
    return handleListMyReleases({ request, config, deps, repo });
  }

  // 5. Releases (Detail, Author Update/Unpublish, Reports)
  const releasesPrefix = "/api/v1/releases/";
  if (pathname.startsWith(releasesPrefix)) {
    const rest = pathname.slice(releasesPrefix.length);
    const slashIdx = rest.indexOf("/");
    if (slashIdx < 0) {
      const releaseId = decodePathSegment(rest);
      if (releaseId) {
        if (method === "GET") {
          return handleGetReleasePlay({ releaseId, config, repo });
        }
        if (method === "PATCH") {
          return handleUpdateAuthorRelease({ request, releaseId, config, deps, repo, r2 });
        }
        if (method === "DELETE") {
          return handleUnpublishAuthorRelease({ request, releaseId, config, deps, repo, r2 });
        }
      }
    } else {
      const releaseId = decodePathSegment(rest.slice(0, slashIdx));
      const action = rest.slice(slashIdx + 1);
      if (releaseId && action === "reports" && method === "POST") {
        return handleSubmitReleaseReport({ request, releaseId, env, config, deps, repo, r2 });
      }
    }
  }

  // 6. Admin Moderation
  if (pathname === CLOUD_API_ROUTES.adminReports && method === "GET") {
    return handleAdminListReports({ request, env, deps, repo });
  }
  if (pathname === CLOUD_API_ROUTES.adminAuditLogs && method === "GET") {
    return handleAdminListAuditLogs({ request, env, deps, repo });
  }

  const adminReleasesPrefix = "/api/v1/admin/releases/";
  if (pathname.startsWith(adminReleasesPrefix)) {
    const rest = pathname.slice(adminReleasesPrefix.length);
    const slashIdx = rest.indexOf("/");
    if (slashIdx > 0) {
      const releaseId = decodePathSegment(rest.slice(0, slashIdx));
      const action = rest.slice(slashIdx + 1);
      if (releaseId && action === "takedown" && method === "POST") {
        return handleAdminTakedownRelease({ request, releaseId, env, config, deps, repo, r2 });
      }
      if (releaseId && action === "restore" && method === "POST") {
        return handleAdminRestoreRelease({ request, releaseId, env, config, deps, repo, r2 });
      }
    }
  }

  return new Response(
    JSON.stringify({
      ok: false,
      error: {
        code: "INVALID_REQUEST",
        message: `Unknown API route: ${method} ${pathname}`,
        retryable: false,
      },
    }),
    {
      status: 404,
      headers: {
        "content-type": "application/json; charset=utf-8",
        "x-content-type-options": "nosniff",
        "cache-control": "no-store",
      },
    },
  );
}

async function handleGetReleasePlay(params: {
  readonly releaseId: string;
  readonly config: ResolvedCloudConfig;
  readonly repo: CloudD1Repo;
}): Promise<Response> {
  const { releaseId, config, repo } = params;
  if (!isValidReleaseId(releaseId)) {
    return jsonFail("RELEASE_NOT_FOUND", "Release not found");
  }
  const row = await repo.getReleaseWithAuthor(releaseId);
  if (!row) {
    return jsonFail("RELEASE_NOT_FOUND", "Release not found");
  }

  if (row.status !== "active") {
    const message =
      row.status === "hidden_under_review"
        ? "This game is temporarily hidden pending safety review."
        : row.status === "taken_down"
          ? "This game has been removed for violating PressMake Cloud safety policies."
          : "This game has been unpublished by its creator.";

    const payload: CloudReleasePlayResponse = {
      available: false,
      releaseId: row.release_id,
      status: row.status,
      message,
    };
    return jsonOk(payload, {
      headers: {
        "cache-control": "no-store",
        "x-robots-tag": "noindex, nofollow",
      },
    });
  }

  const release = mapReleaseRowToPublished(row, config.origins);
  const noindex = shouldNoIndexPortalRelease(release.visibility);
  const iframe = buildGameIframeAttributes({
    releaseId: release.releaseId,
    title: release.title,
    entryPath: release.entry,
    config: config.origins,
  });

  const payload: CloudReleasePlayResponse = {
    available: true,
    release,
    iframe,
    noindex,
    reportEndpoint: CLOUD_API_ROUTES.releaseReport(release.releaseId),
  };

  return jsonOk(payload, {
    headers: {
      ...(noindex ? { "x-robots-tag": "noindex, nofollow" } : {}),
    },
  });
}
