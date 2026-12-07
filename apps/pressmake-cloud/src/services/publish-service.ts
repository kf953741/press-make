/**
 * Streaming publish pipeline, immutable R2 promotion, author release management,
 * and expired staging cron cleanup.
 */

import {
  CLOUD_API_ROUTES,
  CLOUD_LIMITS,
  CLOUD_UPLOAD_HEADERS,
  canReleaseBeRemixed,
  formatProjectSlugCandidate,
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
  type CloudCoverDeclaration,
  type CloudCreatePublishSessionResponse,
  type CloudErrorCode,
  type CloudMyReleasesResponse,
  type CloudPublishedRelease,
  type CloudSecretFinding,
  type CloudUnpublishReleaseResponse,
  type CloudUploadCoverReceipt,
  type CloudUploadFileReceipt,
} from "@pressmake/cloud-contract";
import { sha256 } from "@noble/hashes/sha256";
import { bytesToHex, generateOpaqueId, hashWithPepper } from "../auth/pkce.js";
import { requireAuthenticatedUser } from "../auth/session.js";
import {
  extractClientIp,
  utcDayKey,
  type CloudRuntimeDeps,
  type ResolvedCloudConfig,
} from "../env.js";
import { jsonFail, jsonFailFromPayload, jsonOk, readJsonBody } from "../http-utils.js";
import {
  PublishCommitConflictError,
  decodeReleaseFeedCursor,
  mapReleaseRowToPublished,
  type CloudD1Repo,
  type DbPublishSessionRow,
} from "../storage/d1-repo.js";
import {
  purgeProjectEdgeCaches,
  purgeReleaseEdgeCaches,
  type CloudR2Store,
} from "../storage/r2-store.js";
import { rebuildCommunityFeedSnapshot } from "./feed-service.js";
import { explainPublishQuota } from "./quota-guard.js";

const STALE_COMMIT_MS = 5 * 60 * 1000;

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
 * Bounds request bytes and hashes them incrementally. Text and covers are buffered once
 * for inspection, while binary objects can stream into a conditional R2 put.
 */
async function readBoundedStreamAndVerify(params: {
  readonly request: Request;
  readonly expectedBytes: number;
  readonly maxAllowedBytes: number;
  readonly relPath?: string;
  readonly scanSecrets: boolean;
  readonly expectedSha256: string;
  readonly sink?: (chunk: Uint8Array) => Promise<void>;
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

  const reader = request.body?.getReader();
  const chunks = params.sink ? new Uint8Array(0) : new Uint8Array(expectedBytes);
  const DigestStream = (crypto as typeof crypto & {
    DigestStream?: new (algorithm: string) => WritableStream<Uint8Array> & { digest: Promise<ArrayBuffer> };
  }).DigestStream;
  const nativeDigest = DigestStream ? new DigestStream("SHA-256") : undefined;
  const hashWriter = nativeDigest?.getWriter();
  const portableDigest = nativeDigest ? undefined : sha256.create();
  void nativeDigest?.digest.catch(() => {});
  let totalRead = 0;
  let lastByte = 0;

  try {
    if (reader) {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value.byteLength) continue;
        const nextSize = totalRead + value.byteLength;
        if (nextSize > expectedBytes) {
          await reader.cancel().catch(() => {});
          return {
            ok: false,
            code: nextSize > maxAllowedBytes ? "FILE_TOO_LARGE" : "SIZE_MISMATCH",
            message: "Uploaded stream exceeds its allowed byte length",
          };
        }

        if (hashWriter) await hashWriter.write(value);
        else portableDigest!.update(value);
        if (params.sink) {
          // Hold the final byte until the input reaches EOF and the digest is verified.
          const chunk = nextSize === expectedBytes ? value.subarray(0, -1) : value;
          lastByte = value[value.byteLength - 1]!;
          if (chunk.byteLength) await params.sink(chunk);
        } else {
          chunks.set(value, totalRead);
        }
        totalRead = nextSize;
      }
    }
    await hashWriter?.close();
  } finally {
    await hashWriter?.abort().catch(() => {});
    hashWriter?.releaseLock();
    if (reader) {
      await reader.cancel().catch(() => {});
      reader.releaseLock();
    }
  }

  if (totalRead !== expectedBytes) {
    return {
      ok: false,
      code: "SIZE_MISMATCH",
      message: `Uploaded byte length (${totalRead}) does not match declared size (${expectedBytes})`,
    };
  }

  const actualSha256 = bytesToHex(nativeDigest ? new Uint8Array(await nativeDigest.digest) : portableDigest!.digest());
  if (actualSha256 !== params.expectedSha256) {
    return { ok: false, code: "SHA256_MISMATCH", message: "Upload does not match its declared SHA-256" };
  }

  if (scanSecrets) {
    // Scan the complete bounded text so rules with whitespace or variable-length tokens
    // work independently of network chunk boundaries.
    let text: string;
    try {
      text = new TextDecoder("utf-8", { fatal: true }).decode(chunks);
    } catch {
      return { ok: false, code: "MANIFEST_INVALID", message: "Text artifacts must use UTF-8" };
    }
    if (text.includes("\0")) {
      return { ok: false, code: "MANIFEST_INVALID", message: "Text artifacts cannot contain NUL bytes" };
    }
    const findings = scanTextForSecrets(text, relPath);
    if (findings.length > 0) {
      return {
        ok: false,
        code: "SECRET_CONTENT_BLOCKED",
        message: `Sensitive secret or private key detected in "${relPath ?? "upload"}"; remove credentials before publishing`,
        details: { path: relPath, findings },
      };
    }
  }

  if (params.sink && expectedBytes > 0) await params.sink(Uint8Array.of(lastByte));
  return { ok: true, bytes: chunks, sha256Hex: actualSha256 };
}

function buildCreatePublishSessionPayload(params: {
  readonly origin: string;
  readonly sessionId: string;
  readonly releaseId: string;
  readonly expiresAt: string;
  readonly files: readonly {
    readonly path: string;
    readonly bytes: number;
    readonly sha256Hex: string;
    readonly contentType: string;
  }[];
  readonly cover?: CloudCoverDeclaration;
}): CloudCreatePublishSessionResponse {
  return {
    sessionId: params.sessionId,
    releaseId: params.releaseId,
    expiresAt: params.expiresAt,
    uploadFiles: params.files.map((file) => ({
      path: file.path,
      bytes: file.bytes,
      sha256Hex: file.sha256Hex,
      contentType: file.contentType,
      method: "PUT",
      uploadUrl: `${params.origin}${CLOUD_API_ROUTES.publishSessionFile(params.sessionId, file.path)}`,
    })),
    ...(params.cover
      ? {
          coverUpload: {
            bytes: params.cover.bytes,
            sha256Hex: params.cover.sha256Hex,
            contentType: params.cover.contentType,
            method: "PUT" as const,
            uploadUrl: `${params.origin}${CLOUD_API_ROUTES.publishSessionCover(params.sessionId)}`,
          },
        }
      : {}),
    commitUrl: `${params.origin}${CLOUD_API_ROUTES.publishSessionCommit(params.sessionId)}`,
    abortUrl: `${params.origin}${CLOUD_API_ROUTES.publishSessionAbort(params.sessionId)}`,
  };
}

function extractExpectedProjectAbsent(rawBody: unknown): boolean | "invalid" {
  if (!rawBody || typeof rawBody !== "object" || Array.isArray(rawBody)) return false;
  const top = rawBody as Record<string, unknown>;
  const meta =
    top.metadata && typeof top.metadata === "object" && !Array.isArray(top.metadata)
      ? (top.metadata as Record<string, unknown>)
      : null;
  const raw =
    top.expectedProjectAbsent !== undefined
      ? top.expectedProjectAbsent
      : meta?.expectedProjectAbsent;
  if (raw === undefined) return false;
  if (typeof raw !== "boolean") return "invalid";
  return raw;
}

async function resolveIdempotentPublishSessionResponse(params: {
  readonly existing: DbPublishSessionRow;
  readonly payloadHash: string;
  readonly config: ResolvedCloudConfig;
  readonly repo: CloudD1Repo;
  readonly nowIso: string;
}): Promise<Response> {
  const { existing, payloadHash, config, repo, nowIso } = params;
  if (existing.idempotency_payload_hash !== payloadHash) {
    return jsonFail("CONFLICT", "idempotencyKey was already used for a different publish payload");
  }
  if (existing.status === "committed") {
    const committed = await repo.getReleaseWithAuthor(existing.release_id);
    if (
      committed &&
      committed.author_id === existing.user_id &&
      committed.artifact_digest_hex === existing.artifact_digest_hex
    ) {
      const published: CloudPublishedRelease = mapReleaseRowToPublished(committed, config.origins);
      const payload = buildCreatePublishSessionPayload({
        origin: config.origins.portalOrigin,
        sessionId: existing.session_id,
        releaseId: existing.release_id,
        expiresAt: existing.expires_at,
        files: [],
      });
      return jsonOk(
        {
          ...payload,
          alreadyCommitted: true,
          release: published,
        },
        { status: 200 },
      );
    }
    return jsonFail(
      "RELEASE_IMMUTABLE",
      "Publish session with this idempotencyKey has already been committed",
      {
        details: {
          sessionId: existing.session_id,
          releaseId: existing.release_id,
        },
      },
    );
  }
  if (existing.status === "aborted") {
    return jsonFail(
      "CONFLICT",
      "Publish session for this idempotencyKey was aborted; start a new publish operation",
    );
  }
  if (existing.status === "expired" || existing.expires_at <= nowIso) {
    return jsonFail(
      "STAGING_EXPIRED",
      "Publish session for this idempotencyKey has expired; start a new publish operation",
    );
  }
  const existingFiles = await repo.listPublishSessionFiles(existing.session_id);
  const existingCover: CloudCoverDeclaration | undefined =
    existing.cover_required === 1 &&
    existing.cover_expected_bytes !== null &&
    existing.cover_expected_sha256 !== null &&
    existing.cover_expected_mime !== null
      ? {
          bytes: existing.cover_expected_bytes,
          sha256Hex: existing.cover_expected_sha256,
          contentType: existing.cover_expected_mime as CloudCoverDeclaration["contentType"],
        }
      : undefined;

  const payload = buildCreatePublishSessionPayload({
    origin: config.origins.portalOrigin,
    sessionId: existing.session_id,
    releaseId: existing.release_id,
    expiresAt: existing.expires_at,
    files: existingFiles.map((f) => ({
      path: f.rel_path,
      bytes: f.bytes,
      sha256Hex: f.sha256_hex,
      contentType: f.content_type,
    })),
    ...(existingCover !== undefined ? { cover: existingCover } : {}),
  });
  return jsonOk(payload, { status: 200 });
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

  const expectedProjectAbsentCheck = extractExpectedProjectAbsent(body.value);
  if (expectedProjectAbsentCheck === "invalid") {
    return jsonFail("INVALID_REQUEST", "expectedProjectAbsent must be a boolean");
  }
  const expectedProjectAbsent = expectedProjectAbsentCheck;

  const { manifest, metadata, cover } = validated.value;

  if (metadata.projectSlug !== undefined && metadata.projectKey === undefined) {
    return jsonFail("INVALID_REQUEST", "projectKey is required when specifying projectSlug");
  }
  if (metadata.expectedLatestReleaseId !== undefined && metadata.projectKey === undefined) {
    return jsonFail(
      "INVALID_REQUEST",
      "projectKey is required when specifying expectedLatestReleaseId",
    );
  }
  if (expectedProjectAbsent && metadata.projectKey === undefined) {
    return jsonFail(
      "INVALID_REQUEST",
      "projectKey is required when specifying expectedProjectAbsent",
    );
  }
  if (expectedProjectAbsent && metadata.expectedLatestReleaseId !== undefined) {
    return jsonFail(
      "INVALID_REQUEST",
      "Cannot specify both expectedProjectAbsent and expectedLatestReleaseId",
    );
  }

  const idempotencyPayload = expectedProjectAbsent
    ? { ...validated.value, expectedProjectAbsent: true }
    : validated.value;
  const idempotency = metadata.idempotencyKey === undefined ? null : {
    key: metadata.idempotencyKey,
    payloadHash: bytesToHex(sha256(new TextEncoder().encode(JSON.stringify(idempotencyPayload)))),
  };
  if (idempotency) {
    const existingByIdem = await repo.getPublishSessionByIdempotencyKey(
      auth.session.user.id,
      idempotency.key,
    );
    if (existingByIdem) {
      return resolveIdempotentPublishSessionResponse({
        existing: existingByIdem,
        payloadHash: idempotency.payloadHash,
        config,
        repo,
        nowIso,
      });
    }
  }

  if (metadata.parentReleaseId) {
    const parent = await repo.getReleaseWithAuthor(metadata.parentReleaseId);
    if (!parent) {
      return jsonFail("RELEASE_NOT_FOUND", `Parent release "${metadata.parentReleaseId}" not found`);
    }
    if (parent.author_id !== auth.session.user.id) {
      return jsonFail("FORBIDDEN", "Cannot publish a child version of another creator's release");
    }
  }

  let remixedFromTitle: string | undefined;
  let remixedFromAuthorHandle: string | undefined;
  if (metadata.remixedFromReleaseId) {
    const sourceRelease = await repo.getReleaseWithAuthor(metadata.remixedFromReleaseId);
    if (!sourceRelease) {
      return jsonFail(
        "RELEASE_NOT_FOUND",
        `Source release "${metadata.remixedFromReleaseId}" not found`,
      );
    }
    const remixAllowed = canReleaseBeRemixed({
      status: sourceRelease.status,
      visibility: sourceRelease.visibility,
      allowRemix: sourceRelease.allow_remix === 1,
    });
    if (!remixAllowed.ok) {
      return jsonFailFromPayload(remixAllowed.error);
    }
    if (sourceRelease.assets_purged === 1) {
      return jsonFail("RELEASE_NOT_FOUND", "Source release assets are no longer available");
    }
    // Authoritatively copy attribution from D1 source release (ignore any client forgery).
    remixedFromTitle = sourceRelease.title;
    remixedFromAuthorHandle = sourceRelease.author_handle;
  }

  const clientIp = extractClientIp(request);
  const clientIpHash = await hashWithPepper(config.hashPepper, "ip", clientIp);
  const bundleBytes = manifest.totalBytes + (cover?.bytes ?? 0);

  if (config.quotas.globalPublishDisabled) {
    return jsonFail("GLOBAL_CIRCUIT_OPEN", "Publishing is temporarily paused by global circuit breaker");
  }

  const sessionId = generateOpaqueId("pub");
  const releaseRandom = new Uint8Array(10);
  crypto.getRandomValues(releaseRandom);
  const releaseId = formatReleaseIdFromBytes(releaseRandom);
  const expiresAt = new Date(
    now.getTime() + CLOUD_LIMITS.stagingUploadTtlSeconds * 1000,
  ).toISOString();

  let resolvedProjectSlug: string | undefined;
  if (metadata.projectKey !== undefined) {
    const existingProject = await repo.getProjectByAuthorAndKey(
      auth.session.user.id,
      metadata.projectKey,
    );
    if (existingProject) {
      if (expectedProjectAbsent) {
        return jsonFail(
          "REVISION_CONFLICT",
          "Project already has a published release; refresh latest state before publishing",
          {
            details: {
              expectedProjectAbsent: true,
              actualLatestReleaseId: existingProject.latest_release_id,
              latestRevisionNumber: existingProject.latest_revision_number,
            },
          },
        );
      }
      if (
        metadata.expectedLatestReleaseId !== undefined &&
        existingProject.latest_release_id !== metadata.expectedLatestReleaseId
      ) {
        return jsonFail(
          "REVISION_CONFLICT",
          "Project latest release changed concurrently; refresh latest revision and retry",
          {
            details: {
              expectedLatestReleaseId: metadata.expectedLatestReleaseId,
              actualLatestReleaseId: existingProject.latest_release_id,
              latestRevisionNumber: existingProject.latest_revision_number,
            },
          },
        );
      }
      if (metadata.projectSlug !== undefined && metadata.projectSlug !== existingProject.slug) {
        return jsonFail(
          "PROJECT_SLUG_CONFLICT",
          `Project "${metadata.projectKey}" is permanently bound to slug "${existingProject.slug}"`,
          {
            details: {
              boundSlug: existingProject.slug,
              requestedSlug: metadata.projectSlug,
            },
          },
        );
      }
      resolvedProjectSlug = existingProject.slug;
    } else {
      if (expectedProjectAbsent || metadata.expectedLatestReleaseId !== undefined) {
        const legacy = await repo.listAuthorReleases({
          authorId: auth.session.user.id,
          projectKey: metadata.projectKey,
          limit: 1,
          cursor: null,
        });
        const legacyLatest = legacy.rows[0];
        if (expectedProjectAbsent && legacyLatest) {
          return jsonFail(
            "REVISION_CONFLICT",
            "Project already has a published release; refresh latest state before publishing",
            {
              details: {
                expectedProjectAbsent: true,
                actualLatestReleaseId: legacyLatest.release_id,
              },
            },
          );
        }
        if (
          metadata.expectedLatestReleaseId !== undefined &&
          legacyLatest?.release_id !== metadata.expectedLatestReleaseId
        ) {
          return jsonFail(
            "REVISION_CONFLICT",
            "Project latest release does not match expectedLatestReleaseId",
            {
              details: {
                expectedLatestReleaseId: metadata.expectedLatestReleaseId,
                actualLatestReleaseId: legacyLatest?.release_id ?? null,
              },
            },
          );
        }
      }
      if (metadata.projectSlug !== undefined) {
        const slugTaken = await repo.getProjectBySlug(metadata.projectSlug);
        if (slugTaken) {
          return jsonFail(
            "PROJECT_SLUG_CONFLICT",
            `Project slug "${metadata.projectSlug}" is already taken`,
            { details: { slug: metadata.projectSlug } },
          );
        }
        resolvedProjectSlug = metadata.projectSlug;
      } else {
        let candidate = formatProjectSlugCandidate(metadata.title, releaseId.slice(0, 6));
        if (await repo.getProjectBySlug(candidate)) {
          candidate = formatProjectSlugCandidate(metadata.title, releaseId.slice(0, 10));
        }
        resolvedProjectSlug = candidate;
      }
    }
  }

  const reservation = await repo.createPublishSession({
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
    ...(resolvedProjectSlug !== undefined ? { projectSlug: resolvedProjectSlug } : {}),
    ...(metadata.expectedLatestReleaseId !== undefined
      ? { expectedLatestReleaseId: metadata.expectedLatestReleaseId }
      : {}),
    ...(idempotency
      ? { idempotencyKey: idempotency.key, idempotencyPayloadHash: idempotency.payloadHash }
      : {}),
    allowRemix: metadata.allowRemix === true,
    ...(metadata.remixedFromReleaseId !== undefined
      ? { remixedFromReleaseId: metadata.remixedFromReleaseId }
      : {}),
    ...(remixedFromTitle !== undefined ? { remixedFromTitle } : {}),
    ...(remixedFromAuthorHandle !== undefined ? { remixedFromAuthorHandle } : {}),
    ...(cover !== undefined ? { cover } : {}),
    clientIpHash,
    quotaWindowDay: utcDayKey(now),
    quotas: config.quotas,
    expiresAt,
    nowIso,
  });

  if (reservation === "idempotency_conflict" && idempotency) {
    const existing = await repo.getPublishSessionByIdempotencyKey(
      auth.session.user.id,
      idempotency.key,
    );
    if (existing) {
      return resolveIdempotentPublishSessionResponse({
        existing,
        payloadHash: idempotency.payloadHash,
        config,
        repo,
        nowIso,
      });
    }
    return jsonFail("CONFLICT", "Publish session idempotency key raced concurrently; please retry");
  }

  if (reservation !== "created") {
    const quota = await explainPublishQuota({ repo, config, userId: auth.session.user.id, clientIpHash, bundleBytes, now });
    if (quota.ok) return jsonFail("CONFLICT", "Publish reservation changed concurrently; please retry");
    return jsonFail(quota.code, quota.message, quota.details ? { details: quota.details } : {});
  }

  const payload = buildCreatePublishSessionPayload({
    origin: config.origins.portalOrigin,
    sessionId,
    releaseId,
    expiresAt,
    files: manifest.files,
    ...(cover !== undefined ? { cover } : {}),
  });

  return jsonOk(payload, { status: 201 });
}

export async function handleUploadSessionFile(params: {
  readonly request: Request;
  readonly sessionId: string;
  readonly rawRelPath: string;
  readonly config: ResolvedCloudConfig;
  readonly deps: CloudRuntimeDeps;
  readonly repo: CloudD1Repo;
  readonly r2: CloudR2Store;
}): Promise<Response> {
  const { request, sessionId, rawRelPath, config, deps, repo, r2 } = params;
  const now = deps.now();
  const nowIso = now.toISOString();

  const auth = await requireAuthenticatedUser(request, repo, nowIso);
  if (!auth.ok) return auth.response;
  if (config.quotas.globalPublishDisabled) {
    return jsonFail("GLOBAL_CIRCUIT_OPEN", "Publishing is temporarily paused by global circuit breaker");
  }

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
  if (session.status !== "open" || session.commit_started_at !== null) {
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

  const readParams = {
    request,
    expectedBytes: fileRow.bytes,
    expectedSha256: fileRow.sha256_hex,
    maxAllowedBytes: CLOUD_LIMITS.maxSingleFileBytes,
    relPath,
    scanSecrets: isScannableTextPath(relPath),
  };
  const put = (body: Uint8Array | ReadableStream<Uint8Array>) => r2.putStagingFile({
    sessionId,
    relPath,
    body,
    sha256Hex: fileRow.sha256_hex,
    contentType: fileRow.content_type,
  });

  const needsWrite = fileRow.uploaded !== 1;
  if (needsWrite && !await repo.beginStagingUpload(sessionId, relPath, deps.now().toISOString())) {
    return jsonFail("CONFLICT", "File upload is already in progress or publish session has closed");
  }
  try {
    const streamed = needsWrite && !readParams.scanSecrets && fileRow.bytes > 0;
    const readRes = streamed
      ? await streamStagingFile(readParams, put)
      : await readBoundedStreamAndVerify(readParams);
    if (!readRes.ok) return jsonFail(readRes.code, readRes.message, readRes.details ? { details: readRes.details } : {});
    if (needsWrite && !streamed) await put(readRes.bytes);

    const counts = await repo.markPublishSessionFileUploaded(sessionId, relPath, deps.now().toISOString());
    if (!counts) {
      if (needsWrite) await r2.deleteStagingFile(sessionId, relPath);
      return jsonFail("CONFLICT", "Publish session no longer accepts uploads");
    }
    const receipt: CloudUploadFileReceipt = {
      path: relPath,
      bytes: fileRow.bytes,
      sha256Hex: fileRow.sha256_hex,
      uploaded: true,
      uploadedCount: counts.uploadedCount,
      totalCount: counts.totalCount,
    };
    return jsonOk(receipt);
  } finally {
    if (needsWrite) await repo.endStagingUpload(sessionId, relPath);
  }
}

async function streamStagingFile(
  params: Parameters<typeof readBoundedStreamAndVerify>[0],
  put: (body: ReadableStream<Uint8Array>) => Promise<void>,
): Promise<BoundedStreamOutcome> {
  const FixedLengthStream = (globalThis as {
    FixedLengthStream?: new (length: number) => TransformStream<Uint8Array, Uint8Array>;
  }).FixedLengthStream;
  const stream = FixedLengthStream ? new FixedLengthStream(params.expectedBytes) : new TransformStream<Uint8Array, Uint8Array>();
  const writer = stream.writable.getWriter();
  let complete = false;
  const result = put(stream.readable).then(() => { complete = true; });
  void result.catch(() => {});
  try {
    const checked = await readBoundedStreamAndVerify({
      ...params,
      sink: async (chunk) => {
        if (!complete) await Promise.race([writer.write(chunk), result]);
      },
    });
    if (checked.ok) {
      if (!complete) await Promise.race([writer.close(), result]);
      await result;
    }
    return checked;
  } finally {
    await writer.abort().catch(() => {});
    await result.catch(() => {});
    writer.releaseLock();
  }
}

export async function handleUploadSessionCover(params: {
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
  if (session.status !== "open" || session.commit_started_at !== null) {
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
    expectedSha256: session.cover_expected_sha256,
    maxAllowedBytes: CLOUD_LIMITS.maxCoverBytes,
    scanSecrets: false,
  });
  if (!readRes.ok) {
    return jsonFail(readRes.code, readRes.message, {
      ...(readRes.details !== undefined ? { details: readRes.details } : {}),
    });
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

  if (session.cover_uploaded !== 1) {
    if (!await repo.beginStagingUpload(sessionId, null, deps.now().toISOString())) {
      return jsonFail("CONFLICT", "Cover upload is already in progress or publish session has closed");
    }
    try {
      await r2.putStagingCover({
        sessionId,
        extension: coverCheck.value.extension,
        body: readRes.bytes,
        sha256Hex: readRes.sha256Hex,
        contentType: coverCheck.value.mimeType,
      });
      const marked = await repo.markPublishSessionCoverUploaded({
        sessionId,
        extension: coverCheck.value.extension,
        width: coverCheck.value.width,
        height: coverCheck.value.height,
        nowIso: deps.now().toISOString(),
      });
      if (!marked) {
        await r2.deleteStagingCover(sessionId, coverCheck.value.extension);
        return jsonFail("CONFLICT", "Publish session no longer accepts uploads");
      }
    } finally {
      await repo.endStagingUpload(sessionId, null);
    }
  }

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
  const expectedProjectAbsentCheck = extractExpectedProjectAbsent(body.value);
  if (expectedProjectAbsentCheck === "invalid") {
    return jsonFail("INVALID_REQUEST", "expectedProjectAbsent must be a boolean");
  }
  const expectedProjectAbsent = expectedProjectAbsentCheck;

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
    const committed = await repo.getReleaseWithAuthor(session.release_id);
    if (
      committed &&
      committed.author_id === auth.session.user.id &&
      committed.artifact_digest_hex === session.artifact_digest_hex
    ) {
      return jsonOk(mapReleaseRowToPublished(committed, config.origins), { status: 200 });
    }
    return jsonFail("RELEASE_IMMUTABLE", "Publish session has already been committed");
  }
  if (session.status !== "open" || session.commit_started_at !== null) {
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

  const commitStartedAt = deps.now().toISOString();
  if (!await repo.claimPublishCommit(sessionId, commitStartedAt)) {
    return jsonFail("CONFLICT", "Publish session is already being committed or has closed");
  }

  let commitOutcome: {
    readonly previousVisibility: "unlisted" | "public" | null;
    readonly projectSlug: string | null;
  } = { previousVisibility: null, projectSlug: session.project_slug };

  try {
    if (expectedProjectAbsent && session.project_key !== null) {
      const existingProject = await repo.getProjectByAuthorAndKey(
        auth.session.user.id,
        session.project_key,
      );
      if (existingProject) {
        throw new PublishCommitConflictError(
          "REVISION_CONFLICT",
          "Project already has a published release; refresh latest state before publishing",
          {
            expectedProjectAbsent: true,
            actualLatestReleaseId: existingProject.latest_release_id,
            latestRevisionNumber: existingProject.latest_revision_number,
          },
        );
      }
      const legacy = await repo.listAuthorReleases({
        authorId: auth.session.user.id,
        projectKey: session.project_key,
        limit: 1,
        cursor: null,
      });
      if (legacy.rows.length > 0) {
        throw new PublishCommitConflictError(
          "REVISION_CONFLICT",
          "Project already has a published release; refresh latest state before publishing",
          {
            expectedProjectAbsent: true,
            actualLatestReleaseId: legacy.rows[0]!.release_id,
          },
        );
      }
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
      throw promoteRes.reason === "IMMUTABLE_EXISTS"
        ? new PublishCommitConflictError("RELEASE_IMMUTABLE", "Release storage keys already exist and cannot be overwritten")
        : new PublishCommitConflictError("STAGING_INCOMPLETE", "One or more staged objects are missing in R2");
    }
    commitOutcome = await repo.commitPublishSessionAtomic({
      session,
      files,
      commitStartedAt,
      nowIso: deps.now().toISOString(),
      newProjectId: generateOpaqueId("prj"),
    });
  } catch (err) {
    const current = await repo.getPublishSession(sessionId);
    if (current?.status !== "committed") {
      if (current?.commit_started_at === commitStartedAt) {
        // Keep the claim until rollback succeeds. An unresolved rollback remains eligible
        // for expired-session cleanup if R2 or the Worker becomes unavailable.
        try {
          await r2.deleteUncommittedReleaseObjects(session.release_id, sessionId);
        } catch (cleanupError) {
          await repo.retryExpiredPublishCleanup(sessionId, commitStartedAt);
          throw cleanupError;
        }
        if (current.status === "open") {
          await repo.releasePublishCommit(sessionId, commitStartedAt);
        }
      }
      if (err instanceof PublishCommitConflictError) {
        return jsonFail(err.code, err.message, {
          ...(err.details !== undefined ? { details: err.details } : {}),
        });
      }
      throw err;
    }
  }

  await cleanClosedStagingSession({ repo, r2, sessionId, nowIso }).catch(() => {});

  if (commitOutcome.projectSlug) {
    await purgeProjectEdgeCaches({
      cache: deps.cache,
      origins: config.origins,
      projectSlug: commitOutcome.projectSlug,
    }).catch(() => {});
  }

  if (session.visibility === "public" || commitOutcome.previousVisibility === "public") {
    await rebuildCommunityFeedSnapshot({
      repo,
      r2,
      cache: deps.cache,
      origins: config.origins,
      now,
    }).catch(() => {});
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
  const nowIso = deps.now().toISOString();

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

  if (session.status === "open" && !await repo.markPublishSessionStatus(session, "aborted", nowIso)) {
    return jsonFail("CONFLICT", "Publish session is already being committed or has closed");
  }
  await cleanClosedStagingSession({ repo, r2, sessionId, nowIso });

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
  const nextAllowRemix = patch.allowRemix ?? (release.allow_remix === 1);

  const updatedMetadata = await repo.updateReleaseMetadata({
    releaseId,
    title: nextTitle,
    description: nextDescription,
    tags: nextTags,
    visibility: nextVisibility,
    allowRemix: nextAllowRemix,
    nowIso,
    previous: release,
  });
  if (!updatedMetadata) return jsonFail("CONFLICT", "Release changed concurrently; refresh and retry");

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
      previousAllowRemix: release.allow_remix === 1,
      nextAllowRemix,
    },
    nowIso,
  });

  if (release.project_slug) {
    await purgeProjectEdgeCaches({
      cache: deps.cache,
      origins: config.origins,
      projectSlug: release.project_slug,
    });
  }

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
  const transitioned = await repo.setReleaseStatus({
    releaseId,
    status: "unpublished_by_author",
    assetsPurged: true,
    nowIso,
    from: ["active", "hidden_under_review", "unpublished_by_author"],
    audit: {
      auditLogId: generateOpaqueId("aud"),
      action: "author_unpublish",
      targetReleaseId: releaseId,
      targetUserId: release.author_id,
      actorId: auth.session.user.id,
      actorRole: "author",
      reason: "Author unpublished release",
      nowIso,
    },
  });
  if (!transitioned) return jsonFail("CONFLICT", "Release changed concurrently; refresh and retry");

  await r2.deleteReleaseObjects(releaseId);
  await repo.markReleasePurgeComplete(releaseId);
  const cachePurged = await purgeReleaseEdgeCaches({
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

  const staleCommitCutoff = new Date(now.getTime() - STALE_COMMIT_MS).toISOString();
  const expiredSessions = await repo.listExpiredOpenPublishSessions(nowIso, staleCommitCutoff);
  let expiredSessionsCleaned = 0;
  let stagingObjectsDeleted = 0;

  for (const session of expiredSessions) {
    const transitioned = await repo.markPublishSessionStatus(session, "expired", nowIso, staleCommitCutoff);
    if (transitioned) expiredSessionsCleaned += 1;
  }

  for (const session of await repo.listPublishSessionsNeedingCleanup()) {
    try {
      if (session.status === "expired" && session.commit_started_at !== null &&
          !await repo.getReleaseWithAuthor(session.release_id)) {
        await r2.deleteReleaseObjects(session.release_id);
      }
      stagingObjectsDeleted += await cleanClosedStagingSession({ repo, r2, sessionId: session.session_id, nowIso });
    } catch {
      // Keep the session eligible for the next cleanup run.
    }
  }

  for (const releaseId of await repo.listReleasesNeedingPurge()) {
    try {
      await r2.deleteReleaseObjects(releaseId);
      await repo.markReleasePurgeComplete(releaseId);
    } catch {
      // The durable purge marker lets a later run finish transient storage failures.
    }
  }

  // Purge auth tokens/OTPs expired for more than 24 hours
  const retentionCutoff = new Date(now.getTime() - 24 * 60 * 60 * 1000).toISOString();
  await repo.purgeExpiredEphemeralRecords(retentionCutoff);

  return { expiredSessionsCleaned, stagingObjectsDeleted };
}

async function cleanClosedStagingSession(params: {
  readonly repo: CloudD1Repo;
  readonly r2: CloudR2Store;
  readonly sessionId: string;
  readonly nowIso: string;
}): Promise<number> {
  const count = await params.r2.deleteStagingObjects(params.sessionId);
  await params.repo.markPublishCleanupComplete(params.sessionId, params.nowIso);
  return count;
}
