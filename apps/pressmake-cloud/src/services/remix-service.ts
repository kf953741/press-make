/**
 * Phase 2 Opt-In Whitelist Read-Only Remix Service:
 *   - `GET /api/v1/releases/:id/remix-bundle` (filtered whitelist manifest + omittedPaths + rate limits)
 *   - `GET /api/v1/releases/:id/remix-bundle/files/<rawRelPath>` (un-decoded path validation + R2 streaming
 *     with attachment, nosniff, noindex, no-store, x-pm-sha256 + rate limits)
 */

import {
  CLOUD_API_ROUTES,
  CLOUD_REMIX_LIMITS,
  CLOUD_UPLOAD_HEADERS,
  buildPortalCoverUrl,
  buildPortalPlayUrl,
  buildPortalProjectUrl,
  canReleaseBeRemixed,
  inferAllowedRemixContentType,
  isSafeCloudAvatarUrl,
  isValidReleaseId,
  validateRemixBundleManifest,
  validateRemixFileRoutePath,
  validateSafeRemixRelativePath,
  type CloudRemixBundleFile,
  type CloudRemixBundleManifest,
} from "@pressmake/cloud-contract";
import { hashWithPepper } from "../auth/pkce.js";
import { authenticateRequest } from "../auth/session.js";
import {
  extractClientIp,
  utcHourKey,
  type CloudRuntimeDeps,
  type ResolvedCloudConfig,
} from "../env.js";
import { jsonFail, jsonFailFromPayload, jsonOk } from "../http-utils.js";
import type { CloudD1Repo } from "../storage/d1-repo.js";
import type { CloudR2Store } from "../storage/r2-store.js";

function parseTagsJson(raw: string): string[] {
  try {
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === "string") : [];
  } catch {
    return [];
  }
}

export async function handleGetRemixBundle(params: {
  readonly request: Request;
  readonly releaseId: string;
  readonly config: ResolvedCloudConfig;
  readonly deps: CloudRuntimeDeps;
  readonly repo: CloudD1Repo;
}): Promise<Response> {
  const { request, releaseId, config, deps, repo } = params;
  const now = deps.now();
  const nowIso = now.toISOString();

  if (!isValidReleaseId(releaseId)) {
    return jsonFail("RELEASE_NOT_FOUND", "Release not found");
  }

  const row = await repo.getReleaseWithAuthor(releaseId);
  if (!row) {
    return jsonFail("RELEASE_NOT_FOUND", "Release not found");
  }

  const remixCheck = canReleaseBeRemixed({
    status: row.status,
    visibility: row.visibility,
    allowRemix: row.allow_remix === 1,
  });
  if (!remixCheck.ok) {
    return jsonFailFromPayload(remixCheck.error, {
      headers: { "x-robots-tag": "noindex, nofollow" },
    });
  }

  if (row.assets_purged === 1) {
    return jsonFail("RELEASE_NOT_FOUND", "Release assets are no longer available");
  }

  const auth = await authenticateRequest(request, repo, nowIso);
  const viewerUserId = auth.kind === "authenticated" ? auth.session.user.id : undefined;

  const clientIp = extractClientIp(request);
  const ipHash = await hashWithPepper(config.hashPepper, "ip", clientIp);
  const hourKey = utcHourKey(now);

  const allowed = await repo.consumeHourlyRateLimit({
    checks: [
      {
        scopeKey: `remix_ip:${ipHash}`,
        metric: "remix_bundles",
        limit: config.quotas.remixBundlesPerIpPerHour,
      },
      ...(viewerUserId
        ? [
            {
              scopeKey: `remix_user:${viewerUserId}`,
              metric: "remix_bundles",
              limit: config.quotas.remixBundlesPerAccountPerHour,
            },
          ]
        : []),
    ],
    windowKey: hourKey,
    nowIso,
  });
  if (!allowed) {
    return jsonFail(
      "REMIX_RATE_LIMITED",
      "Too many Remix bundle requests; please wait a bit before trying again",
    );
  }

  const allFiles = await repo.listReleaseFiles(releaseId);
  const allowedFiles: CloudRemixBundleFile[] = [];
  const omittedPaths: string[] = [];
  let totalBytes = 0;

  for (const file of allFiles) {
    const pathCheck = validateSafeRemixRelativePath(file.rel_path);
    if (!pathCheck.ok) {
      if (omittedPaths.length < CLOUD_REMIX_LIMITS.maxOmittedPathsListed) {
        omittedPaths.push(file.rel_path);
      }
      continue;
    }
    const extCheck = inferAllowedRemixContentType(pathCheck.value);
    if (!extCheck.ok) {
      if (omittedPaths.length < CLOUD_REMIX_LIMITS.maxOmittedPathsListed) {
        omittedPaths.push(file.rel_path);
      }
      continue;
    }
    totalBytes += file.bytes;
    allowedFiles.push({
      path: pathCheck.value,
      bytes: file.bytes,
      sha256Hex: file.sha256_hex,
      contentType: extCheck.value.contentType,
      downloadUrl: CLOUD_API_ROUTES.releaseRemixFile(row.release_id, pathCheck.value),
    });
  }

  const safeAvatarUrl =
    row.author_avatar_url && isSafeCloudAvatarUrl(row.author_avatar_url, config.origins)
      ? row.author_avatar_url
      : undefined;

  const rawManifest: CloudRemixBundleManifest = {
    schemaVersion: 1,
    sourceReleaseId: row.release_id,
    sourceTitle: row.title,
    sourceDescription: row.description,
    sourceTags: parseTagsJson(row.tags_json),
    sourceEngineId: row.engine_id,
    sourceServingProfile: row.serving_profile,
    sourceAuthor: {
      id: row.author_id,
      handle: row.author_handle,
      displayName: row.author_display_name,
      ...(safeAvatarUrl !== undefined ? { avatarUrl: safeAvatarUrl } : {}),
    },
    sourcePlayUrl: buildPortalPlayUrl(row.release_id, config.origins),
    ...(row.project_slug !== null
      ? {
          sourceProjectSlug: row.project_slug,
          sourceProjectUrl: buildPortalProjectUrl(row.project_slug, config.origins),
        }
      : {}),
    ...(row.cover_extension !== null
      ? { sourceCoverUrl: buildPortalCoverUrl(row.release_id, row.cover_extension, config.origins) }
      : {}),
    sourcePublishedAt: row.published_at,
    entry: row.entry,
    artifactDigestHex: row.artifact_digest_hex,
    fileCount: allowedFiles.length,
    totalBytes,
    files: allowedFiles,
    ...(omittedPaths.length > 0 ? { omittedPaths } : {}),
  };

  const validated = validateRemixBundleManifest(rawManifest, { originConfig: config.origins });
  if (!validated.ok) {
    return jsonFailFromPayload(validated.error);
  }

  return jsonOk(validated.value, {
    headers: {
      "cache-control": "no-store",
      "x-robots-tag": "noindex, nofollow",
    },
  });
}

export async function handleGetRemixFile(params: {
  readonly request: Request;
  readonly method: string;
  readonly releaseId: string;
  readonly rawRelPath: string;
  readonly config: ResolvedCloudConfig;
  readonly deps: CloudRuntimeDeps;
  readonly repo: CloudD1Repo;
  readonly r2: CloudR2Store;
}): Promise<Response> {
  const { request, method, releaseId, rawRelPath, config, deps, repo, r2 } = params;
  const now = deps.now();
  const nowIso = now.toISOString();

  if (!isValidReleaseId(releaseId)) {
    return jsonFail("RELEASE_NOT_FOUND", "Release not found");
  }

  // Intentionally validate rawRelPath un-decoded so `%2e%2e` / `%2f` traversal attempts fail closed.
  const pathCheck = validateRemixFileRoutePath(rawRelPath);
  if (!pathCheck.ok) {
    return jsonFailFromPayload(pathCheck.error, {
      headers: { "x-robots-tag": "noindex, nofollow" },
    });
  }
  const relPath = pathCheck.value;

  const row = await repo.getReleaseWithAuthor(releaseId);
  if (!row) {
    return jsonFail("RELEASE_NOT_FOUND", "Release not found");
  }

  const remixCheck = canReleaseBeRemixed({
    status: row.status,
    visibility: row.visibility,
    allowRemix: row.allow_remix === 1,
  });
  if (!remixCheck.ok) {
    return jsonFailFromPayload(remixCheck.error, {
      headers: { "x-robots-tag": "noindex, nofollow" },
    });
  }

  if (row.assets_purged === 1) {
    return jsonFail("RELEASE_NOT_FOUND", "Release assets are no longer available");
  }

  const auth = await authenticateRequest(request, repo, nowIso);
  const viewerUserId = auth.kind === "authenticated" ? auth.session.user.id : undefined;

  const clientIp = extractClientIp(request);
  const ipHash = await hashWithPepper(config.hashPepper, "ip", clientIp);
  const hourKey = utcHourKey(now);

  const allowed = await repo.consumeHourlyRateLimit({
    checks: [
      {
        scopeKey: `remix_ip:${ipHash}`,
        metric: "remix_files",
        limit: config.quotas.remixFilesPerIpPerHour,
      },
      ...(viewerUserId
        ? [
            {
              scopeKey: `remix_user:${viewerUserId}`,
              metric: "remix_files",
              limit: config.quotas.remixFilesPerAccountPerHour,
            },
          ]
        : []),
    ],
    windowKey: hourKey,
    nowIso,
  });
  if (!allowed) {
    return jsonFail(
      "REMIX_RATE_LIMITED",
      "Too many Remix file download requests; please wait a bit before trying again",
    );
  }

  const fileRow = await repo.getReleaseFile(releaseId, relPath);
  if (!fileRow) {
    return jsonFail("RELEASE_NOT_FOUND", `Remix file "${relPath}" not found`);
  }

  const extCheck = inferAllowedRemixContentType(relPath);
  if (!extCheck.ok) {
    return jsonFailFromPayload(extCheck.error);
  }

  const r2Obj = await r2.getReleaseFile(releaseId, relPath);
  if (!r2Obj) {
    return jsonFail("RELEASE_NOT_FOUND", "Remix file unavailable in storage");
  }

  if (method === "HEAD") {
    await r2Obj.body.cancel().catch(() => {});
  }

  const basename = relPath.slice(relPath.lastIndexOf("/") + 1);
  const headers = new Headers({
    "content-type": extCheck.value.contentType,
    "content-length": String(r2Obj.size),
    "content-disposition": `attachment; filename="${basename}"`,
    "x-content-type-options": "nosniff",
    "x-robots-tag": "noindex, nofollow",
    "cache-control": "no-store",
    "referrer-policy": "no-referrer",
    "cross-origin-resource-policy": "same-origin",
    [CLOUD_UPLOAD_HEADERS.sha256]: fileRow.sha256_hex,
  });

  return new Response(method === "HEAD" ? null : r2Obj.body, {
    status: 200,
    headers,
  });
}
