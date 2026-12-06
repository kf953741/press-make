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
  canReleaseBeRemixed,
  isValidReleaseId,
  resolveStableProjectAccess,
  shouldNoIndexPortalRelease,
  validateFeedQuery,
  validateProjectSlugParam,
  type CloudHealthResponse,
  type CloudProjectResolveResponse,
  type CloudReleasePlayResponse,
} from "@pressmake/cloud-contract";
import { handleEmailRequestOtp, handleEmailVerifyOtp } from "../auth/email-otp.js";
import { handleGitHubOAuthCallback, handleGitHubOAuthStart } from "../auth/github-oauth.js";
import {
  authenticateRequest,
  extractBearerToken,
  handleAuthLogout,
  handleAuthMe,
  handleDesktopExchange,
} from "../auth/session.js";
import { parseCookieHeader } from "../auth/pkce.js";
import type { CloudRuntimeDeps, CloudWorkerEnv, ResolvedCloudConfig } from "../env.js";
import { jsonFail, jsonFailFromPayload, jsonOk } from "../http-utils.js";
import {
  handleLikeRelease,
  handleRecordReleaseView,
  handleUnlikeRelease,
} from "../services/engagement-service.js";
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
import {
  handleGetRemixBundle,
  handleGetRemixFile,
} from "../services/remix-service.js";
import {
  mapProjectRowToPointer,
  mapReleaseRowToPublished,
  mapReleaseRowToRevisionSummary,
  type CloudD1Repo,
} from "../storage/d1-repo.js";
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
        stableProjectLinks: true,
        remixBundles: true,
        socialOpenGraph: true,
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
      engineId: sp.get("engineId") ?? undefined,
      tag: sp.get("tag") ?? undefined,
      q: sp.get("q") ?? undefined,
      sort: sp.get("sort") ?? undefined,
      range: sp.get("range") ?? undefined,
      mine: sp.get("mine") ?? undefined,
      dedupeProjects: sp.get("dedupeProjects") ?? undefined,
    };
    const validated = validateFeedQuery(rawQuery);
    if (!validated.ok) return jsonFailFromPayload(validated.error);

    const auth = await authenticateRequest(request, repo, now.toISOString());
    if (validated.value.mine) {
      if (auth.kind === "suspended") {
        return jsonFail("ACCOUNT_SUSPENDED", "This account has been suspended");
      }
      if (auth.kind !== "authenticated") {
        return jsonFail(
          auth.hadBearer || auth.hadCookie ? "SESSION_EXPIRED" : "UNAUTHORIZED",
          auth.hadBearer || auth.hadCookie
            ? "Session is invalid or expired; please sign in again"
            : "Authentication required to view your games",
        );
      }
    }
    const viewerUserId = auth.kind === "authenticated" ? auth.session.user.id : undefined;

    const feedRes = await queryCommunityFeed({
      query: validated.value,
      repo,
      r2,
      cache: deps.cache,
      origins: config.origins,
      now,
      ...(viewerUserId !== undefined ? { viewerUserId } : {}),
    });
    if (!feedRes.ok) {
      return jsonFail("INVALID_REQUEST", feedRes.message);
    }
    return jsonOk(feedRes.data);
  }

  if (pathname === CLOUD_API_ROUTES.myReleases && method === "GET") {
    return handleListMyReleases({ request, config, deps, repo });
  }

  // 5. Releases (Detail, Author Update/Unpublish, Engagement, Reports)
  const releasesPrefix = "/api/v1/releases/";
  if (pathname.startsWith(releasesPrefix)) {
    const rest = pathname.slice(releasesPrefix.length);
    const slashIdx = rest.indexOf("/");
    if (slashIdx < 0) {
      const releaseId = decodePathSegment(rest);
      if (releaseId) {
        if (method === "GET") {
          return handleGetReleasePlay({ request, releaseId, config, repo, now });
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
      if (releaseId && action === "like" && method === "POST") {
        return handleLikeRelease({ request, releaseId, config, deps, repo });
      }
      if (releaseId && action === "like" && method === "DELETE") {
        return handleUnlikeRelease({ request, releaseId, config, deps, repo });
      }
      if (releaseId && action === "view" && method === "POST") {
        return handleRecordReleaseView({ request, releaseId, config, deps, repo });
      }
      if (releaseId && action === "reports" && method === "POST") {
        return handleSubmitReleaseReport({ request, releaseId, env, config, deps, repo, r2 });
      }
      if (releaseId && action === "remix-bundle" && method === "GET") {
        return handleGetRemixBundle({ request, releaseId, config, deps, repo });
      }
      if (
        releaseId &&
        action.startsWith("remix-bundle/files/") &&
        (method === "GET" || method === "HEAD")
      ) {
        // Intentionally keep rawRelPath un-decoded so `%2e%2e` / `%2f` fail path validation.
        const rawRelPath = action.slice("remix-bundle/files/".length);
        return handleGetRemixFile({
          request,
          method,
          releaseId,
          rawRelPath,
          config,
          deps,
          repo,
          r2,
        });
      }
    }
  }

  // 5b. Stable Project Pointers (`/api/v1/projects/:slug`)
  const projectsPrefix = "/api/v1/projects/";
  if (pathname.startsWith(projectsPrefix) && method === "GET") {
    const rest = pathname.slice(projectsPrefix.length);
    if (!rest.includes("/")) {
      const rawSlug = decodePathSegment(rest);
      if (!rawSlug) {
        return jsonFail("PROJECT_SLUG_INVALID", "Project slug is invalid");
      }
      return handleGetProjectDetail({ request, rawSlug, config, repo, now });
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
  readonly request: Request;
  readonly releaseId: string;
  readonly config: ResolvedCloudConfig;
  readonly repo: CloudD1Repo;
  readonly now: Date;
}): Promise<Response> {
  const { request, releaseId, config, repo, now } = params;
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

  const auth = await authenticateRequest(request, repo, now.toISOString());
  let viewerHasLiked: boolean | undefined;
  if (auth.kind === "authenticated") {
    const likedIds = await repo.getViewerLikedReleaseIds(auth.session.user.id, [row.release_id]);
    viewerHasLiked = likedIds.has(row.release_id);
  }

  const release = mapReleaseRowToPublished(
    row,
    config.origins,
    viewerHasLiked !== undefined ? { viewerHasLiked } : undefined,
  );
  const noindex = shouldNoIndexPortalRelease(release.visibility);
  const iframe = buildGameIframeAttributes({
    releaseId: release.releaseId,
    title: release.title,
    entryPath: release.entry,
    config: config.origins,
  });

  const remixAllowed = canReleaseBeRemixed({
    status: release.status,
    visibility: release.visibility,
    allowRemix: release.allowRemix === true,
  });

  const payload: CloudReleasePlayResponse = {
    available: true,
    release,
    iframe,
    noindex,
    reportEndpoint: CLOUD_API_ROUTES.releaseReport(release.releaseId),
    ...(remixAllowed.ok
      ? { remixEndpoint: CLOUD_API_ROUTES.releaseRemixBundle(release.releaseId) }
      : {}),
  };

  return jsonOk(payload, {
    headers: {
      ...(noindex ? { "x-robots-tag": "noindex, nofollow" } : {}),
    },
  });
}

async function handleGetProjectDetail(params: {
  readonly request: Request;
  readonly rawSlug: string;
  readonly config: ResolvedCloudConfig;
  readonly repo: CloudD1Repo;
  readonly now: Date;
}): Promise<Response> {
  const { request, rawSlug, config, repo, now } = params;
  const slugCheck = validateProjectSlugParam(rawSlug);
  if (!slugCheck.ok) {
    return jsonFailFromPayload(slugCheck.error);
  }
  const slug = slugCheck.value;

  const project = await repo.getProjectBySlug(slug);
  if (!project) {
    return jsonFail("PROJECT_NOT_FOUND", `Project "${slug}" not found`, {
      headers: { "x-robots-tag": "noindex, nofollow" },
    });
  }

  const latestRow = await repo.getReleaseWithAuthor(project.latest_release_id);
  if (!latestRow) {
    return jsonFail("RELEASE_NOT_FOUND", "Project latest release not found", {
      headers: { "x-robots-tag": "noindex, nofollow" },
    });
  }

  const access = resolveStableProjectAccess({
    projectStatus: project.status,
    latestReleaseStatus: latestRow.status,
    latestReleaseVisibility: latestRow.visibility,
  });

  if (!access.available) {
    const message =
      access.status === "taken_down"
        ? "This project has been removed for violating PressMake Cloud safety policies."
        : access.status === "hidden_under_review"
          ? "This project is temporarily hidden pending safety review."
          : "This project is no longer available.";
    return jsonFail(access.errorCode, message, {
      headers: {
        "cache-control": "no-store",
        "x-robots-tag": "noindex, nofollow",
      },
    });
  }

  const auth = await authenticateRequest(request, repo, now.toISOString());
  const viewerUserId = auth.kind === "authenticated" ? auth.session.user.id : undefined;
  let viewerHasLiked: boolean | undefined;
  if (viewerUserId) {
    const likedIds = await repo.getViewerLikedReleaseIds(viewerUserId, [latestRow.release_id]);
    viewerHasLiked = likedIds.has(latestRow.release_id);
  }

  const release = mapReleaseRowToPublished(
    latestRow,
    config.origins,
    viewerHasLiked !== undefined ? { viewerHasLiked } : undefined,
  );
  const projectPointer = mapProjectRowToPointer(project, latestRow, config.origins);
  const iframe = buildGameIframeAttributes({
    releaseId: release.releaseId,
    title: release.title,
    entryPath: release.entry,
    config: config.origins,
  });

  const remixAllowed = canReleaseBeRemixed({
    status: release.status,
    visibility: release.visibility,
    allowRemix: release.allowRemix === true,
  });

  const revisionRows =
    viewerUserId === project.author_id
      ? await repo.listProjectRevisions({
          authorId: project.author_id,
          projectKey: project.project_key,
          limit: 10,
        })
      : latestRow.visibility === "public"
        ? await repo.listProjectRevisions({
            authorId: project.author_id,
            projectKey: project.project_key,
            publicOnly: true,
            limit: 10,
          })
        : [latestRow];

  const payload: CloudProjectResolveResponse = {
    available: true,
    project: projectPointer,
    release,
    iframe,
    noindex: access.noindex,
    reportEndpoint: CLOUD_API_ROUTES.releaseReport(release.releaseId),
    ...(remixAllowed.ok
      ? { remixEndpoint: CLOUD_API_ROUTES.releaseRemixBundle(release.releaseId) }
      : {}),
    recentRevisions: revisionRows.map((r) => mapReleaseRowToRevisionSummary(r, config.origins)),
  };

  return jsonOk(payload, {
    headers: {
      "cache-control": "no-store",
      ...(access.noindex ? { "x-robots-tag": "noindex, nofollow" } : {}),
    },
  });
}
