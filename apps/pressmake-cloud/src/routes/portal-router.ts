/**
 * Portal HTML & static asset router (`https://play.bigsmart.cc`).
 * Serves `/`, `/g/{releaseId}`, `/auth/desktop`, `/cdn/feed/snapshot.json`,
 * `/cdn/covers/{releaseId}.{ext}`, and `/assets/portal-client.js`.
 */

import {
  CLOUD_API_ROUTES,
  CLOUD_LIMITS,
  buildGameIframeAttributes,
  buildPortalCoverUrl,
  buildPortalResponseHeaders,
  buildSandboxOrigin,
  isValidLoopbackCallbackPort,
  isValidPkceChallenge,
  isValidReleaseId,
  shouldNoIndexPortalRelease,
  validateFeedQuery,
  type CloudCoverExtension,
} from "@pressmake/cloud-contract";
import type { CloudRuntimeDeps, CloudWorkerEnv, ResolvedCloudConfig } from "../env.js";
import { handleFeedSnapshotEndpoint, queryCommunityFeed } from "../services/feed-service.js";
import { mapReleaseRowToPublished, type CloudD1Repo } from "../storage/d1-repo.js";
import type { CloudR2Store } from "../storage/r2-store.js";
import { PORTAL_CLIENT_JS } from "../web/portal-client.js";
import {
  renderCommunitySquareHtml,
  renderDesktopAuthHtml,
  renderPlayShellHtml,
  renderReleaseUnavailableHtml,
} from "../web/templates.js";

const COVER_ROUTE_RE = /^\/cdn\/covers\/([a-z0-9]{12,32})\.(png|jpg|webp)$/;
const PLAY_ROUTE_RE = /^\/g\/([a-z0-9]{12,32})$/;
const OPAQUE_STATE_RE = /^[A-Za-z0-9._~-]{16,256}$/;

const COVER_EXT_TO_MIME: Readonly<Record<CloudCoverExtension, string>> = {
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
      tag: sp.get("tag") ?? undefined,
      q: sp.get("q") ?? undefined,
      sort: sp.get("sort") ?? undefined,
    });
    const effectiveQuery = validated.ok
      ? validated.value
      : { limit: CLOUD_LIMITS.defaultFeedPageSize, sort: "newest" as const };

    const feedRes = await queryCommunityFeed({
      query: effectiveQuery,
      repo,
      r2,
      cache: deps.cache,
      origins: config.origins,
      now,
    });

    const items = feedRes.ok ? feedRes.data.items : [];
    const nextCursor = feedRes.ok ? feedRes.data.nextCursor : null;
    const source = feedRes.ok ? feedRes.data.source : "d1";

    const html = renderCommunitySquareHtml({
      items,
      nextCursor,
      query: effectiveQuery,
      source,
    });
    const headers = buildPortalResponseHeaders({
      cacheControl:
        source === "snapshot"
          ? `public, max-age=${CLOUD_LIMITS.feedSnapshotCacheMaxAgeSeconds}`
          : "no-store",
    });
    return new Response(method === "HEAD" ? null : html, { status: 200, headers });
  }

  // 5. Game Play Shell (`/g/{releaseId}`)
  const playMatch = PLAY_ROUTE_RE.exec(pathname);
  if (playMatch) {
    const releaseId = playMatch[1]!;
    return handlePlayShellPage({ method, releaseId, env, config, repo });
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
  readonly method: string;
  readonly releaseId: string;
  readonly env: CloudWorkerEnv;
  readonly config: ResolvedCloudConfig;
  readonly repo: CloudD1Repo;
}): Promise<Response> {
  const { method, releaseId, env, config, repo } = params;
  if (!isValidReleaseId(releaseId)) {
    const html = renderReleaseUnavailableHtml({ status: "not_found" });
    return new Response(method === "HEAD" ? null : html, {
      status: 404,
      headers: buildPortalResponseHeaders({ noindex: true, cacheControl: "no-store" }),
    });
  }

  const row = await repo.getReleaseWithAuthor(releaseId);
  if (!row || row.status === "unpublished_by_author") {
    const html = renderReleaseUnavailableHtml({ status: "not_found", releaseId });
    return new Response(method === "HEAD" ? null : html, {
      status: 404,
      headers: buildPortalResponseHeaders({ noindex: true, cacheControl: "no-store" }),
    });
  }
  if (row.status === "hidden_under_review") {
    const html = renderReleaseUnavailableHtml({ status: "hidden_under_review", releaseId });
    return new Response(method === "HEAD" ? null : html, {
      status: 423,
      headers: buildPortalResponseHeaders({ noindex: true, cacheControl: "no-store" }),
    });
  }
  if (row.status === "taken_down") {
    const html = renderReleaseUnavailableHtml({ status: "taken_down", releaseId });
    return new Response(method === "HEAD" ? null : html, {
      status: 451,
      headers: buildPortalResponseHeaders({ noindex: true, cacheControl: "no-store" }),
    });
  }

  const release = mapReleaseRowToPublished(row, config.origins);
  const noindex = shouldNoIndexPortalRelease(release.visibility);
  const sandboxOrigin = buildSandboxOrigin(release.releaseId, config.origins);
  const iframe = buildGameIframeAttributes({
    releaseId: release.releaseId,
    title: release.title,
    entryPath: release.entry,
    config: config.origins,
  });
  const turnstileSiteKey = env.TURNSTILE_SITE_KEY?.trim() || undefined;

  const html = renderPlayShellHtml({
    release,
    iframe,
    noindex,
    ...(turnstileSiteKey !== undefined ? { turnstileSiteKey } : {}),
  });
  const headers = buildPortalResponseHeaders({
    sandboxOrigin,
    allowTurnstile: true,
    noindex,
    cacheControl: release.visibility === "public" ? "public, max-age=30" : "no-store",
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

  if (deps.cache) {
    const cached = await deps.cache.match(cacheReq);
    if (cached) {
      return new Response(method === "HEAD" ? null : cached.body, {
        status: cached.status,
        headers: cached.headers,
      });
    }
  }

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

  const obj = await r2.getReleaseCover(releaseId, ext);
  if (!obj) {
    return new Response("Not Found", {
      status: 404,
      headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" },
    });
  }

  const bytes = new Uint8Array(await obj.arrayBuffer());
  const headers: Record<string, string> = {
    "content-type": COVER_EXT_TO_MIME[ext],
    "content-length": String(bytes.byteLength),
    "x-content-type-options": "nosniff",
    "cross-origin-resource-policy": "same-origin",
    "cache-control": `public, max-age=${CLOUD_LIMITS.immutableAssetCacheMaxAgeSeconds}, immutable`,
  };
  if (shouldNoIndexPortalRelease(release.visibility)) {
    headers["x-robots-tag"] = "noindex, nofollow";
  }

  if (deps.cache) {
    await deps.cache.put(cacheReq, new Response(bytes, { status: 200, headers }));
  }

  return new Response(method === "HEAD" ? null : bytes, { status: 200, headers });
}
