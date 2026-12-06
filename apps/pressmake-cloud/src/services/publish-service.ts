/**
 * Streaming publish pipeline, immutable R2 promotion, author release management,
 * and expired staging cron cleanup.
 */

import {
  CLOUD_API_ROUTES,
  CLOUD_LIMITS,
  CLOUD_UPLOAD_HEADERS,
  formatReleaseIdFromBytes,
  isScannableTextPath,
  isValidReleaseId,
  manifestRequiresWasmEval,
  scanTextForSecrets,
  validateCommitPublishSessionRequest,
  validateCoverImageBytes,
  validateCreatePublishSessionRequest,
  validateStagingFileRoutePath,
  validateUpdateReleaseRequest,
  type CloudCreatePublishSessionResponse,
  type CloudErrorCode,
  type CloudMyReleasesResponse,
  type CloudPublishedRelease,
  type CloudSecretFinding,
  type CloudUnpublishReleaseResponse,
  type CloudUploadCoverReceipt,
  type CloudUploadFileReceipt,
} from "@pressmake/cloud-contract";
import { generateOpaqueId, hashWithPepper, sha256Hex } from "../auth/pkce.js";
import { requireAuthenticatedUser } from "../auth/session.js";
import {
  extractClientIp,
  type CloudRuntimeDeps,
  type ResolvedCloudConfig,
} from "../env.js";
import { jsonFail, jsonFailFromPayload, jsonOk, readJsonBody } from "../http-utils.js";
import {
  decodeReleaseFeedCursor,
  mapReleaseRowToPublished,
  type CloudD1Repo,
} from "../storage/d1-repo.js";
import { purgeReleaseEdgeCaches, type CloudR2Store } from "../storage/r2-store.js";
import { rebuildCommunityFeedSnapshot } from "./feed-service.js";
import { checkAndReservePublishQuota, releaseReservedPublishQuota } from "./quota-guard.js";

const SECRET_SCAN_OVERLAP_CHARS = 512;

type BoundedStreamOutcome =
  | {
      readonly ok: true;
      readonly bytes: Uint8Array;
      readonly sha256Hex: string;
    }
  | {
      readonly ok: false;
      readonly code: CloudErrorCode;
      readonly message: string;
      readonly details?: Readonly<Record<string, unknown>>;
    };

/**
 * Streams a request body chunk-by-chunk with strict byte caps and incremental UTF-8 secret scanning
 * (with sliding-window overlap across chunk boundaries). Rejects oversized, tampered, or secret-bearing
 * payloads BEFORE writing a single byte into R2.
 */
async function readBoundedStreamAndVerify(params: {
  readonly request: Request;
  readonly expectedBytes: number;
  readonly maxAllowedBytes: number;
  readonly relPath?: string;
  readonly scanSecrets: boolean;
}): Promise<BoundedStreamOutcome> {
  const { request, expectedBytes, maxAllowedBytes, relPath, scanSecrets } = params;

  if (expectedBytes > maxAllowedBytes) {
    return {
      ok: false,
      code: "FILE_TOO_LARGE",
      message: `Declared byte length (${expectedBytes}) exceeds limit (${maxAllowedBytes})`,
    };
  }

  for (const headerName of ["content-length", CLOUD_UPLOAD_HEADERS.contentLength]) {
    const rawLen = request.headers.get(headerName);
    if (rawLen !== null && rawLen.trim() !== "") {
      const parsed = Number(rawLen.trim());
      if (!Number.isSafeInteger(parsed) || parsed < 0) {
        return {
          ok: false,
          code: "SIZE_MISMATCH",
          message: `Invalid ${headerName} header`,
        };
      }
      if (parsed > maxAllowedBytes) {
        return {
          ok: false,
          code: "FILE_TOO_LARGE",
          message: `Payload size (${parsed} bytes) exceeds limit (${maxAllowedBytes} bytes)`,
        };
      }
      if (parsed !== expectedBytes) {
        return {
          ok: false,
          code: "SIZE_MISMATCH",
          message: `Header ${headerName} (${parsed}) does not match declared size (${expectedBytes})`,
        };
      }
    }
  }

  if (!request.body) {
    if (expectedBytes === 0) {
      const empty = new Uint8Array(0);
      return { ok: true, bytes: empty, sha256Hex: await sha256Hex(empty) };
    }
    return {
      ok: false,
      code: "SIZE_MISMATCH",
      message: `Missing request body (expected ${expectedBytes} bytes)`,
    };
  }

  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let totalRead = 0;
  const decoder = scanSecrets ? new TextDecoder("utf-8", { fatal: false }) : null;
  let scanTail = "";

  const scanWindow = (text: string): CloudSecretFinding[] => {
    if (!text) return [];
    const combined = scanTail + text;
    const findings = scanTextForSecrets(combined, relPath);
    scanTail =
      combined.length > SECRET_SCAN_OVERLAP_CHARS
        ? combined.slice(combined.length - SECRET_SCAN_OVERLAP_CHARS)
        : combined;
    return findings;
  };

  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;

      totalRead += value.byteLength;
      if (totalRead > maxAllowedBytes) {
        await reader.cancel();
        return {
          ok: false,
          code: "FILE_TOO_LARGE",
          message: `Uploaded stream exceeds maximum file size (${maxAllowedBytes} bytes)`,
        };
      }
      if (totalRead > expectedBytes) {
        await reader.cancel();
        return {
          ok: false,
          code: "SIZE_MISMATCH",
          message: `Uploaded stream exceeds declared manifest size (${expectedBytes} bytes)`,
        };
      }

      if (decoder) {
        const chunkText = decoder.decode(value, { stream: true });
        const findings = scanWindow(chunkText);
        if (findings.length > 0) {
          await reader.cancel();
          return {
            ok: false,
            code: "SECRET_CONTENT_BLOCKED",
            message: `Sensitive secret or private key detected in "${relPath ?? "upload"}"; remove credentials before publishing`,
            details: { path: relPath, findings },
          };
        }
      }

      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }

  if (decoder) {
    const flushed = decoder.decode();
    const findings = scanWindow(flushed);
    if (findings.length > 0) {
      return {
        ok: false,
        code: "SECRET_CONTENT_BLOCKED",
        message: `Sensitive secret or private key detected in "${relPath ?? "upload"}"; remove credentials before publishing`,
        details: { path: relPath, findings },
      };
    }
  }

  if (totalRead !== expectedBytes) {
    return {
      ok: false,
      code: "SIZE_MISMATCH",
      message: `Uploaded byte length (${totalRead}) does not match declared size (${expectedBytes})`,
      details: { actualBytes: totalRead, expectedBytes },
    };
  }

  const combined = new Uint8Array(totalRead);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }

  const actualSha256 = await sha256Hex(combined);
  return { ok: true, bytes: combined, sha256Hex: actualSha256 };
}

export async function handleCreatePublishSession(params: {
  readonly request: Request;
  readonly config: ResolvedCloudConfig;
  readonly deps: CloudRuntimeDeps;
  readonly repo: CloudD1Repo;
}): Promise<Response> {
  const { request, config, deps, repo } = params;
  const now = deps.now();
  const nowIso = now.toISOString();

  const auth = await requireAuthenticatedUser(request, repo, nowIso);
  if (!auth.ok) return auth.response;

  const body = await readJsonBody(request, { maxBytes: 512 * 1024 });
  if (!body.ok) return body.response;

  const validated = validateCreatePublishSessionRequest(body.value);
  if (!validated.ok) return jsonFailFromPayload(validated.error);

  const { manifest, metadata, cover } = validated.value;

  if (metadata.parentReleaseId) {
    const parent = await repo.getReleaseWithAuthor(metadata.parentReleaseId);
    if (!parent) {
      return jsonFail("RELEASE_NOT_FOUND", `Parent release "${metadata.parentReleaseId}" not found`);
    }
    if (parent.author_id !== auth.session.user.id) {
      return jsonFail("FORBIDDEN", "Cannot publish a child version of another creator's release");
    }
  }

  const clientIp = extractClientIp(request);
  const clientIpHash = await hashWithPepper(config.hashPepper, "ip", clientIp);
  const bundleBytes = manifest.totalBytes + (cover?.bytes ?? 0);

  const quota = await checkAndReservePublishQuota({
    repo,
    config,
    userId: auth.session.user.id,
    clientIpHash,
    bundleBytes,
    now,
  });
  if (!quota.ok) {
    return jsonFail(quota.code, quota.message, {
      ...(quota.details !== undefined ? { details: quota.details } : {}),
    });
  }

  const sessionId = generateOpaqueId("pub");
  const releaseRandom = new Uint8Array(10);
  crypto.getRandomValues(releaseRandom);
  const releaseId = formatReleaseIdFromBytes(releaseRandom);
  const expiresAt = new Date(
    now.getTime() + CLOUD_LIMITS.stagingUploadTtlSeconds * 1000,
  ).toISOString();

  try {
    await repo.createPublishSession({
      sessionId,
      releaseId,
      userId: auth.session.user.id,
      engineId: manifest.engineId,
      servingProfile: manifest.servingProfile,
      entry: manifest.entry,
      artifactDigestHex: manifest.artifactDigestHex,
      requiresWasmEval: manifestRequiresWasmEval(manifest),
      totalBytes: manifest.totalBytes,
      files: manifest.files,
      title: metadata.title,
      description: metadata.description,
      tags: metadata.tags,
      visibility: metadata.visibility,
      ...(metadata.parentReleaseId !== undefined
        ? { parentReleaseId: metadata.parentReleaseId }
        : {}),
      ...(metadata.projectKey !== undefined ? { projectKey: metadata.projectKey } : {}),
      ...(metadata.revisionNumber !== undefined
        ? { revisionNumber: metadata.revisionNumber }
        : {}),
      ...(cover !== undefined ? { cover } : {}),
      clientIpHash,
      quotaWindowDay: quota.windowDay,
      expiresAt,
      nowIso,
    });
  } catch (err) {
    await releaseReservedPublishQuota({
      repo,
      userId: auth.session.user.id,
      clientIpHash,
      bundleBytes,
      windowDay: quota.windowDay,
      now,
    });
    throw err;
  }

  const origin = config.origins.portalOrigin;
  const payload: CloudCreatePublishSessionResponse = {
    sessionId,
    releaseId,
    expiresAt,
    uploadFiles: manifest.files.map((file) => ({
      path: file.path,
      bytes: file.bytes,
      sha256Hex: file.sha256Hex,
      contentType: file.contentType,
      method: "PUT",
      uploadUrl: `${origin}${CLOUD_API_ROUTES.publishSessionFile(sessionId, file.path)}`,
    })),
    ...(cover
      ? {
          coverUpload: {
            bytes: cover.bytes,
            sha256Hex: cover.sha256Hex,
            contentType: cover.contentType,
            method: "PUT" as const,
            uploadUrl: `${origin}${CLOUD_API_ROUTES.publishSessionCover(sessionId)}`,
          },
        }
      : {}),
    commitUrl: `${origin}${CLOUD_API_ROUTES.publishSessionCommit(sessionId)}`,
    abortUrl: `${origin}${CLOUD_API_ROUTES.publishSessionAbort(sessionId)}`,
  };

  return jsonOk(payload, { status: 201 });
}

export async function handleUploadSessionFile(params: {
  readonly request: Request;
  readonly sessionId: string;
  readonly rawRelPath: string;
  readonly deps: CloudRuntimeDeps;
  readonly repo: CloudD1Repo;
  readonly r2: CloudR2Store;
}): Promise<Response> {
  const { request, sessionId, rawRelPath, deps, repo, r2 } = params;
  const now = deps.now();
  const nowIso = now.toISOString();

  const auth = await requireAuthenticatedUser(request, repo, nowIso);
  if (!auth.ok) return auth.response;

  const pathCheck = validateStagingFileRoutePath(rawRelPath);
  if (!pathCheck.ok) return jsonFailFromPayload(pathCheck.error);
  const relPath = pathCheck.value;

  const session = await repo.getPublishSession(sessionId);
  if (!session) {
    return jsonFail("STAGING_NOT_FOUND", "Publish session not found");
  }
  if (session.user_id !== auth.session.user.id) {
    return jsonFail("FORBIDDEN", "Publish session belongs to another account");
  }
  if (session.status !== "open") {
    return jsonFail("CONFLICT", `Publish session is already ${session.status}`);
  }
  if (session.expires_at <= nowIso) {
    return jsonFail("STAGING_EXPIRED", "Publish session has expired; create a new session");
  }

  const fileRow = await repo.getPublishSessionFile(sessionId, relPath);
  if (!fileRow) {
    return jsonFail("MANIFEST_INVALID", `File "${relPath}" was not declared in publish manifest`);
  }

  const declaredHeaderHash = request.headers.get(CLOUD_UPLOAD_HEADERS.sha256)?.trim().toLowerCase();
  if (declaredHeaderHash && declaredHeaderHash !== fileRow.sha256_hex) {
    return jsonFail(
      "SHA256_MISMATCH",
      `Header ${CLOUD_UPLOAD_HEADERS.sha256} does not match manifest SHA-256 for "${relPath}"`,
    );
  }

  const readRes = await readBoundedStreamAndVerify({
    request,
    expectedBytes: fileRow.bytes,
    maxAllowedBytes: CLOUD_LIMITS.maxSingleFileBytes,
    relPath,
    scanSecrets: isScannableTextPath(relPath),
  });
  if (!readRes.ok) {
    return jsonFail(readRes.code, readRes.message, {
      ...(readRes.details !== undefined ? { details: readRes.details } : {}),
    });
  }

  if (readRes.sha256Hex !== fileRow.sha256_hex) {
    return jsonFail(
      "SHA256_MISMATCH",
      `Uploaded file content SHA-256 mismatch for "${relPath}"`,
      {
        details: {
          path: relPath,
          expectedSha256: fileRow.sha256_hex,
          actualSha256: readRes.sha256Hex,
        },
      },
    );
  }

  await r2.putStagingFile({
    sessionId,
    relPath,
    body: readRes.bytes,
    sha256Hex: readRes.sha256Hex,
    contentType: fileRow.content_type,
  });

  const counts = await repo.markPublishSessionFileUploaded(sessionId, relPath, nowIso);
  const receipt: CloudUploadFileReceipt = {
    path: relPath,
    bytes: fileRow.bytes,
    sha256Hex: readRes.sha256Hex,
    uploaded: true,
    uploadedCount: counts.uploadedCount,
    totalCount: counts.totalCount,
  };
  return jsonOk(receipt);
}

export async function handleUploadSessionCover(params: {
  readonly request: Request;
  readonly sessionId: string;
  readonly deps: CloudRuntimeDeps;
  readonly repo: CloudD1Repo;
  readonly r2: CloudR2Store;
}): Promise<Response> {
  const { request, sessionId, deps, repo, r2 } = params;
  const now = deps.now();
  const nowIso = now.toISOString();

  const auth = await requireAuthenticatedUser(request, repo, nowIso);
  if (!auth.ok) return auth.response;

  const session = await repo.getPublishSession(sessionId);
  if (!session) {
    return jsonFail("STAGING_NOT_FOUND", "Publish session not found");
  }
  if (session.user_id !== auth.session.user.id) {
    return jsonFail("FORBIDDEN", "Publish session belongs to another account");
  }
  if (session.status !== "open") {
    return jsonFail("CONFLICT", `Publish session is already ${session.status}`);
  }
  if (session.expires_at <= nowIso) {
    return jsonFail("STAGING_EXPIRED", "Publish session has expired");
  }
  if (
    session.cover_required !== 1 ||
    session.cover_expected_bytes === null ||
    !session.cover_expected_sha256 ||
    !session.cover_expected_mime
  ) {
    return jsonFail("INVALID_REQUEST", "This publish session did not declare a cover image");
  }

  const declaredHeaderHash = request.headers.get(CLOUD_UPLOAD_HEADERS.sha256)?.trim().toLowerCase();
  if (declaredHeaderHash && declaredHeaderHash !== session.cover_expected_sha256) {
    return jsonFail("SHA256_MISMATCH", "Cover SHA-256 header does not match declared digest");
  }

  const readRes = await readBoundedStreamAndVerify({
    request,
    expectedBytes: session.cover_expected_bytes,
    maxAllowedBytes: CLOUD_LIMITS.maxCoverBytes,
    scanSecrets: false,
  });
  if (!readRes.ok) {
    return jsonFail(readRes.code, readRes.message, {
      ...(readRes.details !== undefined ? { details: readRes.details } : {}),
    });
  }

  if (readRes.sha256Hex !== session.cover_expected_sha256) {
    return jsonFail("SHA256_MISMATCH", "Uploaded cover image SHA-256 does not match declaration");
  }

  const coverCheck = validateCoverImageBytes(readRes.bytes);
  if (!coverCheck.ok) {
    return jsonFailFromPayload(coverCheck.error);
  }
  if (coverCheck.value.mimeType !== session.cover_expected_mime) {
    return jsonFail(
      "COVER_INVALID",
      `Detected cover format "${coverCheck.value.mimeType}" does not match declared "${session.cover_expected_mime}"`,
    );
  }

  await r2.putStagingCover({
    sessionId,
    extension: coverCheck.value.extension,
    body: readRes.bytes,
    sha256Hex: readRes.sha256Hex,
    contentType: coverCheck.value.mimeType,
  });

  await repo.markPublishSessionCoverUploaded({
    sessionId,
    extension: coverCheck.value.extension,
    width: coverCheck.value.width,
    height: coverCheck.value.height,
  });

  const receipt: CloudUploadCoverReceipt = {
    bytes: coverCheck.value.bytes,
    sha256Hex: readRes.sha256Hex,
    mimeType: coverCheck.value.mimeType,
    extension: coverCheck.value.extension,
    width: coverCheck.value.width,
    height: coverCheck.value.height,
    uploaded: true,
  };
  return jsonOk(receipt);
}

export async function handleCommitPublishSession(params: {
  readonly request: Request;
  readonly sessionId: string;
  readonly config: ResolvedCloudConfig;
  readonly deps: CloudRuntimeDeps;
  readonly repo: CloudD1Repo;
  readonly r2: CloudR2Store;
}): Promise<Response> {
  const { request, sessionId, config, deps, repo, r2 } = params;
  const now = deps.now();
  const nowIso = now.toISOString();

  const auth = await requireAuthenticatedUser(request, repo, nowIso);
  if (!auth.ok) return auth.response;

  const body = await readJsonBody(request, { allowEmpty: true });
  if (!body.ok) return body.response;
  const validatedBody = validateCommitPublishSessionRequest(body.value);
  if (!validatedBody.ok) return jsonFailFromPayload(validatedBody.error);

  if (config.quotas.globalPublishDisabled) {
    return jsonFail("GLOBAL_CIRCUIT_OPEN", "Publishing is temporarily paused by global circuit breaker");
  }

  const session = await repo.getPublishSession(sessionId);
  if (!session) {
    return jsonFail("STAGING_NOT_FOUND", "Publish session not found");
  }
  if (session.user_id !== auth.session.user.id) {
    return jsonFail("FORBIDDEN", "Publish session belongs to another account");
  }
  if (session.status === "committed") {
    return jsonFail("RELEASE_IMMUTABLE", "Publish session has already been committed");
  }
  if (session.status !== "open") {
    return jsonFail("CONFLICT", `Publish session is ${session.status} and cannot be committed`);
  }
  if (session.expires_at <= nowIso) {
    return jsonFail("STAGING_EXPIRED", "Publish session has expired");
  }

  const files = await repo.listPublishSessionFiles(sessionId);
  const missingFiles = files.filter((f) => f.uploaded !== 1).map((f) => f.rel_path);
  const missingCover = session.cover_required === 1 && session.cover_uploaded !== 1;
  if (missingFiles.length > 0 || missingCover) {
    return jsonFail("STAGING_INCOMPLETE", "Not all declared files or cover image have been uploaded", {
      details: { missingFiles, missingCover },
    });
  }

  const existingRelease = await repo.getReleaseWithAuthor(session.release_id);
  if (existingRelease) {
    return jsonFail("RELEASE_IMMUTABLE", "Target releaseId already exists and is immutable");
  }

  const promoteRes = await r2.promoteStagingToRelease({
    sessionId,
    releaseId: session.release_id,
    files: files.map((f) => ({
      relPath: f.rel_path,
      bytes: f.bytes,
      sha256Hex: f.sha256_hex,
      contentType: f.content_type,
    })),
    ...(session.cover_required === 1 &&
    session.cover_extension &&
    session.cover_expected_mime &&
    session.cover_expected_sha256
      ? {
          cover: {
            extension: session.cover_extension,
            contentType: session.cover_expected_mime,
            sha256Hex: session.cover_expected_sha256,
          },
        }
      : {}),
  });

  if (!promoteRes.ok) {
    if (promoteRes.reason === "IMMUTABLE_EXISTS") {
      return jsonFail("RELEASE_IMMUTABLE", "Release storage keys already exist and cannot be overwritten");
    }
    return jsonFail("STAGING_INCOMPLETE", "One or more staged objects are missing in R2");
  }

  try {
    await repo.commitPublishSessionAtomic({ session, files, nowIso });
  } catch (err) {
    await r2.deleteReleaseObjects(session.release_id);
    throw err;
  }

  // Clean up temporary staging objects after immutable commit
  await r2.deleteStagingObjects(sessionId);

  if (session.visibility === "public") {
    await rebuildCommunityFeedSnapshot({
      repo,
      r2,
      cache: deps.cache,
      origins: config.origins,
      now,
    });
  }

  const committed = await repo.getReleaseWithAuthor(session.release_id);
  if (!committed) {
    return jsonFail("INTERNAL_ERROR", "Release committed but failed to reload");
  }
  const published: CloudPublishedRelease = mapReleaseRowToPublished(committed, config.origins);
  return jsonOk(published, { status: 201 });
}

export async function handleAbortPublishSession(params: {
  readonly request: Request;
  readonly sessionId: string;
  readonly deps: CloudRuntimeDeps;
  readonly repo: CloudD1Repo;
  readonly r2: CloudR2Store;
}): Promise<Response> {
  const { request, sessionId, deps, repo, r2 } = params;
  const now = deps.now();
  const nowIso = now.toISOString();

  const auth = await requireAuthenticatedUser(request, repo, nowIso);
  if (!auth.ok) return auth.response;

  const session = await repo.getPublishSession(sessionId);
  if (!session) {
    return jsonFail("STAGING_NOT_FOUND", "Publish session not found");
  }
  if (session.user_id !== auth.session.user.id) {
    return jsonFail("FORBIDDEN", "Publish session belongs to another account");
  }
  if (session.status === "committed") {
    return jsonFail("CONFLICT", "Committed publish session cannot be aborted");
  }

  await r2.deleteStagingObjects(sessionId);
  const transitioned = await repo.markPublishSessionStatus(sessionId, "aborted");
  if (transitioned && session.quota_reserved === 1) {
    await releaseReservedPublishQuota({
      repo,
      userId: session.user_id,
      clientIpHash: session.client_ip_hash,
      bundleBytes: session.total_bytes + (session.cover_expected_bytes ?? 0),
      windowDay: session.quota_window_day,
      now,
    });
  }

  return jsonOk({ aborted: true, sessionId });
}

export async function handleListMyReleases(params: {
  readonly request: Request;
  readonly config: ResolvedCloudConfig;
  readonly deps: CloudRuntimeDeps;
  readonly repo: CloudD1Repo;
}): Promise<Response> {
  const { request, config, deps, repo } = params;
  const nowIso = deps.now().toISOString();

  const auth = await requireAuthenticatedUser(request, repo, nowIso);
  if (!auth.ok) return auth.response;

  const url = new URL(request.url);
  const sp = url.searchParams;

  let limit: number = CLOUD_LIMITS.defaultFeedPageSize;
  const rawLimit = sp.get("limit");
  if (rawLimit !== null && rawLimit.trim() !== "") {
    const parsed = Number(rawLimit.trim());
    if (!Number.isInteger(parsed) || parsed < 1 || parsed > CLOUD_LIMITS.maxFeedPageSize) {
      return jsonFail(
        "INVALID_REQUEST",
        `limit must be an integer between 1 and ${CLOUD_LIMITS.maxFeedPageSize}`,
      );
    }
    limit = parsed;
  }

  const rawCursor = sp.get("cursor")?.trim();
  const decodedCursor = rawCursor ? decodeReleaseFeedCursor(rawCursor) : null;
  if (rawCursor && !decodedCursor) {
    return jsonFail("INVALID_REQUEST", "Invalid pagination cursor");
  }

  const projectKey = (sp.get("projectKey") ?? sp.get("projectId") ?? "").trim() || undefined;
  const { rows, nextCursor } = await repo.listAuthorReleases({
    authorId: auth.session.user.id,
    ...(projectKey !== undefined ? { projectKey } : {}),
    limit,
    cursor: decodedCursor,
  });

  const payload: CloudMyReleasesResponse = {
    items: rows.map((row) => mapReleaseRowToPublished(row, config.origins)),
    nextCursor,
  };
  return jsonOk(payload);
}

export async function handleUpdateAuthorRelease(params: {
  readonly request: Request;
  readonly releaseId: string;
  readonly config: ResolvedCloudConfig;
  readonly deps: CloudRuntimeDeps;
  readonly repo: CloudD1Repo;
  readonly r2: CloudR2Store;
}): Promise<Response> {
  const { request, releaseId, config, deps, repo, r2 } = params;
  const now = deps.now();
  const nowIso = now.toISOString();

  const auth = await requireAuthenticatedUser(request, repo, nowIso);
  if (!auth.ok) return auth.response;

  if (!isValidReleaseId(releaseId)) {
    return jsonFail("RELEASE_NOT_FOUND", "Release not found");
  }

  const body = await readJsonBody(request);
  if (!body.ok) return body.response;
  const validated = validateUpdateReleaseRequest(body.value);
  if (!validated.ok) return jsonFailFromPayload(validated.error);

  const release = await repo.getReleaseWithAuthor(releaseId);
  if (!release) {
    return jsonFail("RELEASE_NOT_FOUND", "Release not found");
  }
  if (release.author_id !== auth.session.user.id) {
    return jsonFail("FORBIDDEN", "Only the author can edit this release");
  }
  if (release.status === "taken_down") {
    return jsonFail("RELEASE_TAKEN_DOWN", "Release has been taken down and cannot be edited");
  }
  if (release.status === "hidden_under_review") {
    return jsonFail("RELEASE_HIDDEN", "Release is hidden under moderation review and cannot be edited");
  }
  if (release.status === "unpublished_by_author") {
    return jsonFail("CONFLICT", "Unpublished release cannot be edited");
  }

  const patch = validated.value;
  const existingTags = JSON.parse(release.tags_json) as string[];
  const nextTitle = patch.title ?? release.title;
  const nextDescription = patch.description ?? release.description;
  const nextTags = patch.tags ?? existingTags;
  const nextVisibility = patch.visibility ?? release.visibility;

  await repo.updateReleaseMetadata({
    releaseId,
    title: nextTitle,
    description: nextDescription,
    tags: nextTags,
    visibility: nextVisibility,
    nowIso,
  });

  await repo.appendAuditLog({
    auditLogId: generateOpaqueId("aud"),
    action: "author_update_metadata",
    targetReleaseId: releaseId,
    targetUserId: release.author_id,
    actorId: auth.session.user.id,
    actorRole: "author",
    reason: "Author updated release metadata",
    metadata: {
      previousVisibility: release.visibility,
      nextVisibility,
    },
    nowIso,
  });

  if (release.visibility === "public" || nextVisibility === "public") {
    await rebuildCommunityFeedSnapshot({
      repo,
      r2,
      cache: deps.cache,
      origins: config.origins,
      now,
    });
  }

  const updated = await repo.getReleaseWithAuthor(releaseId);
  if (!updated) {
    return jsonFail("INTERNAL_ERROR", "Failed to reload updated release");
  }
  return jsonOk(mapReleaseRowToPublished(updated, config.origins));
}

export async function handleUnpublishAuthorRelease(params: {
  readonly request: Request;
  readonly releaseId: string;
  readonly config: ResolvedCloudConfig;
  readonly deps: CloudRuntimeDeps;
  readonly repo: CloudD1Repo;
  readonly r2: CloudR2Store;
}): Promise<Response> {
  const { request, releaseId, config, deps, repo, r2 } = params;
  const now = deps.now();
  const nowIso = now.toISOString();

  const auth = await requireAuthenticatedUser(request, repo, nowIso);
  if (!auth.ok) return auth.response;

  if (!isValidReleaseId(releaseId)) {
    return jsonFail("RELEASE_NOT_FOUND", "Release not found");
  }

  const release = await repo.getReleaseWithAuthor(releaseId);
  if (!release) {
    return jsonFail("RELEASE_NOT_FOUND", "Release not found");
  }
  if (release.author_id !== auth.session.user.id) {
    return jsonFail("FORBIDDEN", "Only the author can unpublish this release");
  }
  if (release.status === "taken_down") {
    return jsonFail("RELEASE_TAKEN_DOWN", "Release has already been taken down by moderation");
  }

  const files = await repo.listReleaseFiles(releaseId);
  await repo.setReleaseStatus({
    releaseId,
    status: "unpublished_by_author",
    assetsPurged: true,
    nowIso,
  });

  const deletedCount = await r2.deleteReleaseObjects(releaseId);
  const cachePurged = await purgeReleaseEdgeCaches({
    cache: deps.cache,
    origins: config.origins,
    releaseId,
    filePaths: files.map((f) => f.rel_path),
    coverExtension: release.cover_extension,
  });

  await repo.appendAuditLog({
    auditLogId: generateOpaqueId("aud"),
    action: "author_unpublish",
    targetReleaseId: releaseId,
    targetUserId: release.author_id,
    actorId: auth.session.user.id,
    actorRole: "author",
    reason: "Author unpublished release",
    metadata: { deletedObjectCount: deletedCount, cachePurged },
    nowIso,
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

  const payload: CloudUnpublishReleaseResponse = {
    releaseId,
    status: "unpublished_by_author",
    cachePurged,
  };
  return jsonOk(payload);
}

/**
 * Cron housekeeping: deletes expired R2 staging uploads, releases uncommitted quota reservations,
 * and cleans up stale ephemeral auth records.
 */
export async function runScheduledCleanup(params: {
  readonly repo: CloudD1Repo;
  readonly r2: CloudR2Store;
  readonly now: Date;
}): Promise<{ readonly expiredSessionsCleaned: number; readonly stagingObjectsDeleted: number }> {
  const { repo, r2, now } = params;
  const nowIso = now.toISOString();

  const expiredSessions = await repo.listExpiredOpenPublishSessions(nowIso, 50);
  let expiredSessionsCleaned = 0;
  let stagingObjectsDeleted = 0;

  for (const session of expiredSessions) {
    stagingObjectsDeleted += await r2.deleteStagingObjects(session.session_id);
    const transitioned = await repo.markPublishSessionStatus(session.session_id, "expired");
    if (transitioned) {
      expiredSessionsCleaned += 1;
      if (session.quota_reserved === 1) {
        await releaseReservedPublishQuota({
          repo,
          userId: session.user_id,
          clientIpHash: session.client_ip_hash,
          bundleBytes: session.total_bytes + (session.cover_expected_bytes ?? 0),
          windowDay: session.quota_window_day,
          now,
        });
      }
    }
  }

  // Purge auth tokens/OTPs expired for more than 24 hours
  const retentionCutoff = new Date(now.getTime() - 24 * 60 * 60 * 1000).toISOString();
  await repo.purgeExpiredEphemeralRecords(retentionCutoff);

  return { expiredSessionsCleaned, stagingObjectsDeleted };
}
