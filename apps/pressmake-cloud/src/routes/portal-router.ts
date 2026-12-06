/**
 * Portal HTML & static asset router (`https://play.bigsmart.cc`).
 * Serves `/`, `/g/{releaseId}`, `/auth/desktop`, `/cdn/feed/snapshot.json`,
 * `/cdn/covers/{releaseId}.{ext}`, and `/assets/portal-client.js`.
 */

import {
  CLOUD_API_ROUTES,
  CLOUD_LIMITS,
  buildGameIframeAttributes,
  buildPortalCoverResponseHeaders,
  buildPortalCoverUrl,
  buildPortalPlayUrl,
  buildPortalProjectUrl,
  buildPortalResponseHeaders,
  buildSandboxOrigin,
  isValidLoopbackCallbackPort,
  isValidPkceChallenge,
  isValidReleaseId,
  isPortalEmbedQuery,
  resolveStableProjectAccess,
  shouldNoIndexPortalRelease,
  validateFeedQuery,
  validateProjectSlugParam,
  type CloudCoverExtension,
} from "@pressmake/cloud-contract";
import { authenticateRequest } from "../auth/session.js";
import type { CloudRuntimeDeps, CloudWorkerEnv, ResolvedCloudConfig } from "../env.js";
import { handleFeedSnapshotEndpoint, queryCommunityFeed } from "../services/feed-service.js";
import {
  mapProjectRowToPointer,
  mapReleaseRowToPublished,
  type CloudD1Repo,
} from "../storage/d1-repo.js";
import type { CloudR2Store } from "../storage/r2-store.js";
import { PORTAL_CLIENT_JS } from "../web/portal-client.js";
import {
  renderCommunitySquareHtml,
  renderDesktopAuthHtml,
  renderPlayEmbedHtml,
  renderPlayShellHtml,
  renderReleaseUnavailableHtml,
} from "../web/templates.js";

const COVER_ROUTE_RE = /^\/cdn\/covers\/([a-z0-9]{12,32})\.(png|jpg|webp)$/;
const PLAY_ROUTE_RE = /^\/g\/([a-z0-9]{12,32})$/;
const OPAQUE_STATE_RE = /^[A-Za-z0-9._~-]{16,256}$/;

const COVER_EXT_TO_MIME: Readonly<Record<CloudCoverExtension, "image/png" | "image/jpeg" | "image/webp">> = {
  png: "image/png",
  jpg: "image/jpeg",
  webp: "image/webp",
};

export async function handlePortalRequest(params: {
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

  if (method !== "GET" && method !== "HEAD") {
    return new Response("Method Not Allowed", {
      status: 405,
      headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" },
    });
  }

  // 1. External portal client JS
  if (pathname === "/assets/portal-client.js") {
    return new Response(method === "HEAD" ? null : PORTAL_CLIENT_JS, {
      status: 200,
      headers: {
        "content-type": "text/javascript; charset=utf-8",
        "x-content-type-options": "nosniff",
        "cache-control": "public, max-age=300",
      },
    });
  }

  // 2. Public static feed snapshot endpoint
  if (pathname === CLOUD_API_ROUTES.feedSnapshot) {
    const resp = await handleFeedSnapshotEndpoint({
      repo,
      r2,
      cache: deps.cache,
      origins: config.origins,
      now,
    });
    if (method === "HEAD") {
      return new Response(null, { status: resp.status, headers: resp.headers });
    }
    return resp;
  }

  // 3. Cover image proxy (`/cdn/covers/{releaseId}.{png|jpg|webp}`)
  const coverMatch = COVER_ROUTE_RE.exec(pathname);
  if (coverMatch) {
    const releaseId = coverMatch[1]!;
    const ext = coverMatch[2]! as CloudCoverExtension;
    return handleCoverProxy({ method, releaseId, ext, config, deps, repo, r2 });
  }

  // 4. Community Square Home (`/`)
  if (pathname === CLOUD_API_ROUTES.portalHome) {
    const sp = url.searchParams;
    const validated = validateFeedQuery({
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
    });
    const effectiveQuery = validated.ok
      ? validated.value
      : { limit: CLOUD_LIMITS.defaultFeedPageSize, sort: "latest" as const, range: "all" as const };

    const auth = await authenticateRequest(request, repo, now.toISOString());
    const viewer = auth.kind === "authenticated" ? auth.session.user : null;
    const githubAvailable = config.githubConfigured || Boolean(deps.exchangeGitHubCode);

    if (effectiveQuery.mine && !viewer) {
      const html = renderCommunitySquareHtml({
        items: [],
        nextCursor: null,
        query: effectiveQuery,
        source: "d1",
        viewer: null,
        origins: config.origins,
        githubAvailable,
        mineRequiresAuth: true,
      });
      const headers = buildPortalResponseHeaders({ allowGithubAvatars: true });
      return new Response(method === "HEAD" ? null : html, { status: 200, headers });
    }

    const feedRes = await queryCommunityFeed({
      query: effectiveQuery,
      repo,
      r2,
      cache: deps.cache,
      origins: config.origins,
      now,
      ...(viewer ? { viewerUserId: viewer.id } : {}),
    });

    const items = feedRes.ok ? feedRes.data.items : [];
    const nextCursor = feedRes.ok ? feedRes.data.nextCursor : null;
    const source = feedRes.ok ? feedRes.data.source : "d1";

    const html = renderCommunitySquareHtml({
      items,
      nextCursor,
      query: effectiveQuery,
      source,
      viewer,
      origins: config.origins,
      githubAvailable,
    });
    const headers = buildPortalResponseHeaders({ allowGithubAvatars: true });
    return new Response(method === "HEAD" ? null : html, { status: 200, headers });
  }

  // 5. Game Play Shell (`/g/{releaseId}` and `/g/{releaseId}?embed=1`)
  const playMatch = PLAY_ROUTE_RE.exec(pathname);
  if (playMatch) {
    const releaseId = playMatch[1]!;
    const isEmbed = isPortalEmbedQuery(url.search);
    return handlePlayShellPage({ request, method, releaseId, isEmbed, env, config, deps, repo, now });
  }

  // 5b. Stable Project Play Shell (`/p/{slug}` and `/p/{slug}?embed=1`)
  if (pathname.startsWith("/p/")) {
    const rawSlug = pathname.slice("/p/".length);
    const isEmbed = isPortalEmbedQuery(url.search);
    return handleProjectPlayShellPage({
      request,
      method,
      rawSlug,
      isEmbed,
      env,
      config,
      deps,
      repo,
      now,
    });
  }

  // 6. Desktop PKCE Sign-In Landing Page (`/auth/desktop`)
  if (pathname === CLOUD_API_ROUTES.portalDesktopAuth) {
    const sp = url.searchParams;
    const desktopState = (sp.get("state") ?? sp.get("desktopState") ?? "").trim();
    const codeChallenge = (sp.get("code_challenge") ?? sp.get("codeChallenge") ?? "").trim();
    const methodParam = sp.get("code_challenge_method");
    const rawPort = sp.get("callback_port") ?? sp.get("desktopCallbackPort");

    let valid = true;
    let errorMessage: string | undefined;
    let callbackPort: number | undefined;

    if (!OPAQUE_STATE_RE.test(desktopState)) {
      valid = false;
      errorMessage = "Missing or invalid desktop login state parameter.";
    } else if (methodParam && methodParam !== "S256") {
      valid = false;
      errorMessage = "Only PKCE S256 is supported.";
    } else if (!isValidPkceChallenge(codeChallenge)) {
      valid = false;
      errorMessage = "Missing or invalid PKCE S256 code_challenge parameter.";
    } else if (rawPort !== null && rawPort.trim() !== "") {
      const parsed = Number(rawPort.trim());
      if (!isValidLoopbackCallbackPort(parsed)) {
        valid = false;
        errorMessage = "Invalid desktop loopback callback port.";
      } else {
        callbackPort = parsed;
      }
    }

    const turnstileSiteKey = env.TURNSTILE_SITE_KEY?.trim() || undefined;
    const html = renderDesktopAuthHtml({
      valid,
      ...(errorMessage !== undefined ? { errorMessage } : {}),
      ...(desktopState ? { desktopState } : {}),
      ...(codeChallenge ? { codeChallenge } : {}),
      ...(callbackPort !== undefined ? { callbackPort } : {}),
      githubAvailable: config.githubConfigured || Boolean(deps.exchangeGitHubCode),
      emailAvailable: config.emailOtpConfigured || Boolean(deps.sendEmail),
      ...(turnstileSiteKey !== undefined ? { turnstileSiteKey } : {}),
    });

    const headers = buildPortalResponseHeaders({
      allowTurnstile: true,
      noindex: true,
      cacheControl: "no-store",
    });
    return new Response(method === "HEAD" ? null : html, {
      status: valid ? 200 : 400,
      headers,
    });
  }

  // Fallback 404 HTML
  const notFoundHtml = renderReleaseUnavailableHtml({ status: "not_found" });
  const headers = buildPortalResponseHeaders({ noindex: true, cacheControl: "no-store" });
  return new Response(method === "HEAD" ? null : notFoundHtml, { status: 404, headers });
}

async function handlePlayShellPage(params: {
  readonly request: Request;
  readonly method: string;
  readonly releaseId: string;
  readonly isEmbed: boolean;
  readonly env: CloudWorkerEnv;
  readonly config: ResolvedCloudConfig;
  readonly deps: CloudRuntimeDeps;
  readonly repo: CloudD1Repo;
  readonly now: Date;
}): Promise<Response> {
  const { request, method, releaseId, isEmbed, env, config, deps, repo, now } = params;
  if (!isValidReleaseId(releaseId)) {
    const html = renderReleaseUnavailableHtml({ status: "not_found", embed: isEmbed });
    return new Response(method === "HEAD" ? null : html, {
      status: 404,
      headers: buildPortalResponseHeaders({
        allowDesktopEmbed: isEmbed,
        noindex: true,
        cacheControl: "no-store",
      }),
    });
  }

  const row = await repo.getReleaseWithAuthor(releaseId);
  if (!row || row.status === "unpublished_by_author") {
    const html = renderReleaseUnavailableHtml({ status: "not_found", releaseId, embed: isEmbed });
    return new Response(method === "HEAD" ? null : html, {
      status: 404,
      headers: buildPortalResponseHeaders({
        allowDesktopEmbed: isEmbed,
        noindex: true,
        cacheControl: "no-store",
      }),
    });
  }
  if (row.status === "hidden_under_review") {
    const html = renderReleaseUnavailableHtml({
      status: "hidden_under_review",
      releaseId,
      embed: isEmbed,
    });
    return new Response(method === "HEAD" ? null : html, {
      status: 423,
      headers: buildPortalResponseHeaders({
        allowDesktopEmbed: isEmbed,
        noindex: true,
        cacheControl: "no-store",
      }),
    });
  }
  if (row.status === "taken_down") {
    const html = renderReleaseUnavailableHtml({ status: "taken_down", releaseId, embed: isEmbed });
    return new Response(method === "HEAD" ? null : html, {
      status: 451,
      headers: buildPortalResponseHeaders({
        allowDesktopEmbed: isEmbed,
        noindex: true,
        cacheControl: "no-store",
      }),
    });
  }

  const sandboxOrigin = buildSandboxOrigin(row.release_id, config.origins);
  const iframe = buildGameIframeAttributes({
    releaseId: row.release_id,
    title: row.title,
    entryPath: row.entry,
    config: config.origins,
  });

  if (isEmbed) {
    const release = mapReleaseRowToPublished(row, config.origins);
    const html = renderPlayEmbedHtml({ release, iframe });
    const headers = buildPortalResponseHeaders({
      sandboxOrigin,
      allowDesktopEmbed: true,
      allowTurnstile: false,
      noindex: true,
    });
    return new Response(method === "HEAD" ? null : html, { status: 200, headers });
  }

  const auth = await authenticateRequest(request, repo, now.toISOString());
  const viewer = auth.kind === "authenticated" ? auth.session.user : null;
  let viewerHasLiked: boolean | undefined;
  if (viewer) {
    const likedIds = await repo.getViewerLikedReleaseIds(viewer.id, [row.release_id]);
    viewerHasLiked = likedIds.has(row.release_id);
  }

  const release = mapReleaseRowToPublished(
    row,
    config.origins,
    viewerHasLiked !== undefined ? { viewerHasLiked } : undefined,
  );
  const noindex = shouldNoIndexPortalRelease(release.visibility);
  const turnstileSiteKey = env.TURNSTILE_SITE_KEY?.trim() || undefined;
  const githubAvailable = config.githubConfigured || Boolean(deps.exchangeGitHubCode);

  const html = renderPlayShellHtml({
    release,
    canonicalUrl: buildPortalPlayUrl(release.releaseId, config.origins),
    iframe,
    noindex,
    viewer,
    origins: config.origins,
    githubAvailable,
    ...(turnstileSiteKey !== undefined ? { turnstileSiteKey } : {}),
  });
  const headers = buildPortalResponseHeaders({
    sandboxOrigin,
    allowTurnstile: Boolean(turnstileSiteKey),
    allowGithubAvatars: true,
    noindex,
  });
  return new Response(method === "HEAD" ? null : html, { status: 200, headers });
}

async function handleProjectPlayShellPage(params: {
  readonly request: Request;
  readonly method: string;
  readonly rawSlug: string;
  readonly isEmbed: boolean;
  readonly env: CloudWorkerEnv;
  readonly config: ResolvedCloudConfig;
  readonly deps: CloudRuntimeDeps;
  readonly repo: CloudD1Repo;
  readonly now: Date;
}): Promise<Response> {
  const { request, method, rawSlug, isEmbed, env, config, deps, repo, now } = params;
  if (!rawSlug || rawSlug.includes("/")) {
    const html = renderReleaseUnavailableHtml({ status: "not_found", embed: isEmbed });
    return new Response(method === "HEAD" ? null : html, {
      status: 404,
      headers: buildPortalResponseHeaders({
        allowDesktopEmbed: isEmbed,
        noindex: true,
        cacheControl: "no-store",
      }),
    });
  }

  const slugCheck = validateProjectSlugParam(rawSlug);
  if (!slugCheck.ok) {
    const html = renderReleaseUnavailableHtml({ status: "not_found", embed: isEmbed });
    return new Response(method === "HEAD" ? null : html, {
      status: 404,
      headers: buildPortalResponseHeaders({
        allowDesktopEmbed: isEmbed,
        noindex: true,
        cacheControl: "no-store",
      }),
    });
  }

  const project = await repo.getProjectBySlug(slugCheck.value);
  if (!project) {
    const html = renderReleaseUnavailableHtml({ status: "not_found", embed: isEmbed });
    return new Response(method === "HEAD" ? null : html, {
      status: 404,
      headers: buildPortalResponseHeaders({
        allowDesktopEmbed: isEmbed,
        noindex: true,
        cacheControl: "no-store",
      }),
    });
  }

  const row = await repo.getReleaseWithAuthor(project.latest_release_id);
  if (!row) {
    const html = renderReleaseUnavailableHtml({ status: "not_found", embed: isEmbed });
    return new Response(method === "HEAD" ? null : html, {
      status: 404,
      headers: buildPortalResponseHeaders({
        allowDesktopEmbed: isEmbed,
        noindex: true,
        cacheControl: "no-store",
      }),
    });
  }

  const access = resolveStableProjectAccess({
    projectStatus: project.status,
    latestReleaseStatus: row.status,
    latestReleaseVisibility: row.visibility,
  });

  if (!access.available) {
    // Fail-closed: NEVER roll back to an older version and NEVER leak title/cover/OG.
    const unavailableStatus =
      access.status === "unpublished_by_author" ? "not_found" : access.status;
    const html = renderReleaseUnavailableHtml({
      status: unavailableStatus,
      embed: isEmbed,
    });
    return new Response(method === "HEAD" ? null : html, {
      status: access.httpStatus,
      headers: buildPortalResponseHeaders({
        allowDesktopEmbed: isEmbed,
        noindex: true,
        cacheControl: "no-store",
      }),
    });
  }

  const sandboxOrigin = buildSandboxOrigin(row.release_id, config.origins);
  const iframe = buildGameIframeAttributes({
    releaseId: row.release_id,
    title: row.title,
    entryPath: row.entry,
    config: config.origins,
  });

  if (isEmbed) {
    const release = mapReleaseRowToPublished(row, config.origins);
    const html = renderPlayEmbedHtml({ release, iframe });
    const headers = buildPortalResponseHeaders({
      sandboxOrigin,
      allowDesktopEmbed: true,
      allowTurnstile: false,
      noindex: true,
    });
    return new Response(method === "HEAD" ? null : html, { status: 200, headers });
  }

  const auth = await authenticateRequest(request, repo, now.toISOString());
  const viewer = auth.kind === "authenticated" ? auth.session.user : null;
  let viewerHasLiked: boolean | undefined;
  if (viewer) {
    const likedIds = await repo.getViewerLikedReleaseIds(viewer.id, [row.release_id]);
    viewerHasLiked = likedIds.has(row.release_id);
  }

  const release = mapReleaseRowToPublished(
    row,
    config.origins,
    viewerHasLiked !== undefined ? { viewerHasLiked } : undefined,
  );
  const projectPointer = mapProjectRowToPointer(project, row, config.origins);
  const turnstileSiteKey = env.TURNSTILE_SITE_KEY?.trim() || undefined;
  const githubAvailable = config.githubConfigured || Boolean(deps.exchangeGitHubCode);

  const html = renderPlayShellHtml({
    release,
    project: projectPointer,
    canonicalUrl: buildPortalProjectUrl(project.slug, config.origins),
    iframe,
    noindex: access.noindex,
    viewer,
    origins: config.origins,
    githubAvailable,
    ...(turnstileSiteKey !== undefined ? { turnstileSiteKey } : {}),
  });
  const headers = buildPortalResponseHeaders({
    sandboxOrigin,
    allowTurnstile: Boolean(turnstileSiteKey),
    allowGithubAvatars: true,
    noindex: access.noindex,
  });
  return new Response(method === "HEAD" ? null : html, { status: 200, headers });
}

async function handleCoverProxy(params: {
  readonly method: string;
  readonly releaseId: string;
  readonly ext: CloudCoverExtension;
  readonly config: ResolvedCloudConfig;
  readonly deps: CloudRuntimeDeps;
  readonly repo: CloudD1Repo;
  readonly r2: CloudR2Store;
}): Promise<Response> {
  const { method, releaseId, ext, config, deps, repo, r2 } = params;
  const cacheUrl = buildPortalCoverUrl(releaseId, ext, config.origins);
  const cacheReq = new Request(cacheUrl, { method: "GET" });

  const release = await repo.getReleaseWithAuthor(releaseId);
  if (!release || release.status === "unpublished_by_author" || release.cover_extension !== ext) {
    return new Response("Not Found", {
      status: 404,
      headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" },
    });
  }
  if (release.status === "hidden_under_review") {
    return new Response("Hidden Under Review", {
      status: 423,
      headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" },
    });
  }
  if (release.status === "taken_down") {
    return new Response("Removed", {
      status: 451,
      headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" },
    });
  }

  const noindex = shouldNoIndexPortalRelease(release.visibility);
  const cached = await deps.cache?.match(cacheReq);
  if (cached) {
    const headers = new Headers(cached.headers);
    headers.set("cross-origin-resource-policy", "cross-origin");
    headers.set("x-content-type-options", "nosniff");
    headers.set("cache-control", "no-store");
    if (noindex) {
      headers.set("x-robots-tag", "noindex, nofollow");
    } else {
      headers.delete("x-robots-tag");
    }
    return new Response(method === "HEAD" ? null : cached.body, { status: cached.status, headers });
  }

  const obj = await r2.getReleaseCover(releaseId, ext);
  if (!obj) {
    return new Response("Not Found", {
      status: 404,
      headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" },
    });
  }

  const bytes = new Uint8Array(await obj.arrayBuffer());
  const cacheHeaders = buildPortalCoverResponseHeaders({
    contentType: COVER_EXT_TO_MIME[ext],
    contentLength: bytes.byteLength,
    noindex,
  });
  if (deps.cache) {
    await deps.cache.put(cacheReq, new Response(bytes, { status: 200, headers: cacheHeaders }));
  }

  const responseHeaders = buildPortalCoverResponseHeaders({
    contentType: COVER_EXT_TO_MIME[ext],
    contentLength: bytes.byteLength,
    noindex,
    cacheControl: "no-store",
  });

  return new Response(method === "HEAD" ? null : bytes, { status: 200, headers: responseHeaders });
}
