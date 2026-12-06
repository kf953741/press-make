/**
 * Isolated per-release game sandbox router (`g-{releaseId}.bigsmart.cc`).
 *
 * Security guarantees:
 *   - Read-only `GET`/`HEAD` static asset serving ONLY; ignores Cookie & Authorization headers
 *   - Never exposes portal routes or `/api/v1/*`
 *   - Serves ONLY `status === "active"` releases; hidden (`423`), taken down (`451`), or
 *     unpublished/missing (`404`) return immediately with `Cache-Control: no-store`
 *   - Enforces `buildSandboxResponseHeaders()` (`default-src 'none'`, `worker-src 'none'`,
 *     conditional `'wasm-unsafe-eval'`, `frame-ancestors <PORTAL_ORIGIN>`, `X-Robots-Tag: noindex, nofollow, noarchive`)
 *   - Uses a canonical edge cache key after checking the current release status.
 */

import {
  buildSandboxAssetUrl,
  buildSandboxResponseHeaders,
  validateSafeRelativeArtifactPath,
} from "@pressmake/cloud-contract";
import type { CloudRuntimeDeps, ResolvedCloudConfig } from "../env.js";
import type { CloudD1Repo } from "../storage/d1-repo.js";
import type { CloudR2Store } from "../storage/r2-store.js";

function sandboxErrorResponse(status: number, message: string): Response {
  return new Response(message, {
    status,
    headers: {
      "content-type": "text/plain; charset=utf-8",
      "x-content-type-options": "nosniff",
      "referrer-policy": "no-referrer",
      "x-robots-tag": "noindex, nofollow, noarchive",
      "cache-control": "no-store",
    },
  });
}

export async function handleSandboxRequest(params: {
  readonly request: Request;
  readonly url: URL;
  readonly releaseId: string;
  readonly config: ResolvedCloudConfig;
  readonly deps: CloudRuntimeDeps;
  readonly repo: CloudD1Repo;
  readonly r2: CloudR2Store;
}): Promise<Response> {
  const { request, url, releaseId, config, deps, repo, r2 } = params;
  const method = request.method.toUpperCase();

  if (method !== "GET" && method !== "HEAD") {
    return sandboxErrorResponse(405, "Method Not Allowed");
  }

  if (url.pathname === "/api/v1" || url.pathname.startsWith("/api/v1/")) {
    return sandboxErrorResponse(404, "Not Found");
  }

  const isRoot = url.pathname === "/" || url.pathname === "";
  let requestedRelPath = "";
  if (!isRoot) {
    const rawRelPath = url.pathname.slice(1);
    const pathCheck = validateSafeRelativeArtifactPath(rawRelPath);
    if (!pathCheck.ok) {
      return sandboxErrorResponse(404, "Not Found");
    }
    requestedRelPath = pathCheck.value;
  }

  const cacheUrl = buildSandboxAssetUrl(releaseId, isRoot ? "" : requestedRelPath, config.origins);
  const cacheReq = new Request(cacheUrl, { method: "GET" });
  const ifNoneMatch = request.headers.get("if-none-match")?.trim();

  // Cache API deletion only affects the current data center.
  const release = await repo.getReleaseWithAuthor(releaseId);
  if (!release || release.status === "unpublished_by_author") {
    return sandboxErrorResponse(404, "Release not found");
  }
  if (release.status === "hidden_under_review") {
    return sandboxErrorResponse(423, "Release is hidden pending safety review");
  }
  if (release.status === "taken_down") {
    return sandboxErrorResponse(451, "Release has been removed");
  }

  if (deps.cache) {
    const cached = await deps.cache.match(cacheReq);
    if (cached) {
      // Cached bytes can outlive a worker deployment. Apply the current sandbox policy on every hit.
      const cachedLength = cached.headers.get("content-length");
      const cachedEtag = cached.headers.get("etag");
      const headers = new Headers(buildSandboxResponseHeaders({
        config: config.origins,
        contentType: cached.headers.get("content-type") ?? "application/octet-stream",
        allowWasmEval: release.requires_wasm_eval === 1,
        cacheMode: "no-store",
        ...(cachedLength !== null ? { contentLength: Number(cachedLength) } : {}),
        ...(cachedEtag !== null ? { etag: cachedEtag } : {}),
      }));
      headers.set("x-pm-cache", "HIT");
      if (ifNoneMatch && cachedEtag && ifNoneMatch === cachedEtag) {
        return new Response(null, { status: 304, headers });
      }
      return new Response(method === "HEAD" ? null : cached.body, {
        status: cached.status,
        headers,
      });
    }
  }

  const targetRelPath = isRoot ? release.entry : requestedRelPath;
  const fileRow = await repo.getReleaseFile(releaseId, targetRelPath);
  if (!fileRow) {
    return sandboxErrorResponse(404, "Asset not found");
  }

  const r2Obj = await r2.getReleaseFile(releaseId, targetRelPath);
  if (!r2Obj) {
    return sandboxErrorResponse(404, "Asset unavailable");
  }

  const etag = `"sha256-${fileRow.sha256_hex}"`;
  const securityHeaders = buildSandboxResponseHeaders({
    config: config.origins,
    contentType: fileRow.content_type,
    allowWasmEval: release.requires_wasm_eval === 1,
    cacheMode: "immutable",
    contentLength: r2Obj.size,
    etag,
  });

  const payloadBytes = new Uint8Array(await r2Obj.arrayBuffer());

  if (deps.cache) {
    const cacheable = new Response(payloadBytes, {
      status: 200,
      headers: securityHeaders,
    });
    await deps.cache.put(cacheReq, cacheable);
  }

  const responseHeaders = new Headers(securityHeaders);
  responseHeaders.set("cache-control", "no-store");
  responseHeaders.set("x-pm-cache", "MISS");

  if (ifNoneMatch && ifNoneMatch === etag) {
    return new Response(null, { status: 304, headers: responseHeaders });
  }

  return new Response(method === "HEAD" ? null : payloadBytes, {
    status: 200,
    headers: responseHeaders,
  });
}
