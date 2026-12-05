import { readFile } from "node:fs/promises";
import path from "node:path";
import {
  AssetsManifestSchema,
  ImageGenerationRequestSchema,
  type AssetCandidate,
  type AssetProvenance,
  type AssetsManifest,
  type ImageGenerationRequest,
  type MediaProvider,
} from "@pressmake/protocol";
import { computeCanonicalFingerprint, sha256Hex } from "@pressmake/protocol/node";
import { probeImageBytes } from "./image-probe.js";
import type { LocalLedger } from "./ledger.js";
import type { LocalCasStore } from "./store.js";
import { createRestrictedWorkspaceOps } from "./sandbox.js";

export class AssetAdoptionError extends Error {
  readonly code = "ASSET_ADOPTION_REJECTED" as const;
  constructor(message: string) {
    super(message);
    this.name = "AssetAdoptionError";
  }
}

export interface AdoptAssetResult {
  slotId: string;
  adoptedPath: string;
  adoptedHash: string;
  manifest: AssetsManifest;
}

/**
 * Persists a remote-completed image payload after real binary probing, separating remote
 * billing completion from local disk durability so local I/O errors NEVER re-bill!
 */
async function persistCompletedRemoteBytes(params: {
  candidate: AssetCandidate;
  bytes: Uint8Array;
  provider?: string;
  model?: string;
  providerJobId?: string;
  costUsd?: number;
  ledger: LocalLedger;
  store: LocalCasStore;
}): Promise<AssetCandidate> {
  // Record remote completion durably while HOLDING exclusive `localState='fetching'` across probe & write
  // so no concurrent SQLite connection can double-download or stomp this candidate's version before write completes!
  const remoteCompleted = params.ledger.updateAssetCandidateVersioned(
    params.candidate.candidateId,
    params.candidate.version,
    {
      status: "pending",
      remoteStatus: "completed",
      localState: "fetching",
      ...(params.provider !== undefined && params.provider.trim() ? { provider: params.provider } : {}),
      ...(params.model !== undefined && params.model.trim() ? { model: params.model } : {}),
      ...(params.providerJobId !== undefined ? { providerJobId: params.providerJobId } : {}),
      ...(params.costUsd !== undefined ? { costUsd: params.costUsd } : {}),
      updatedAt: new Date().toISOString(),
    },
  );

  try {
    const probed = probeImageBytes(params.bytes);
    const stored = await params.store.writeCandidateAsset(
      remoteCompleted.candidateId,
      probed.extension,
      params.bytes,
    );
    return params.ledger.updateAssetCandidateVersioned(
      remoteCompleted.candidateId,
      remoteCompleted.version,
      {
        status: "ready",
        remoteStatus: "completed",
        localState: "persisted",
        contentHash: stored.contentHash,
        localPath: stored.localPath,
        width: probed.width,
        height: probed.height,
        updatedAt: new Date().toISOString(),
      },
    );
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    // NEVER downgrade a remote-completed paid job to ordinary 'failed'!
    return params.ledger.updateAssetCandidateVersioned(
      remoteCompleted.candidateId,
      remoteCompleted.version,
      {
        status: "unknown_outcome",
        remoteStatus: "completed",
        localState: "write_failed",
        errorMessage: `Remote image succeeded but local persist failed: ${msg}`,
        updatedAt: new Date().toISOString(),
      },
    );
  }
}

/**
 * Generates an immutable candidate asset without mutating the active game workspace.
 * - Verifies reference images via real binary decoding (`probeImageBytes`) & fingerprints decoded content + role + mediaType
 * - Atomically claims submission authority in SQLite (`claimAssetCandidateSubmission`)
 * - Recovers already-paid remote-completed jobs via `fetchJobArtifact` without double-charging
 * - Only re-submits when provider guarantees idempotency dedup OR explicitly confirms `confirmedNotExecuted=true`
 */
export async function generateCandidateAsset(params: {
  projectId: string;
  provider: MediaProvider;
  modelName: string;
  request: ImageGenerationRequest;
  ledger: LocalLedger;
  store: LocalCasStore;
  signal?: AbortSignal;
  /** Legacy jobs whose original input was not persisted may only be polled or fetched. */
  recoverOnlyFingerprint?: string;
}): Promise<AssetCandidate> {
  const req = ImageGenerationRequestSchema.parse(params.request);

  // Validate reference images via real binary decoder and hash decoded bytes + role + mediaType
  const referenceDigests: Array<{ sha256Hex: string; role: string; mediaType: string }> = [];
  for (const ref of req.references) {
    const decoded = Buffer.from(ref.bytesBase64, "base64");
    const probed = probeImageBytes(decoded);
    if (probed.mediaType !== ref.mediaType) {
      throw new AssetAdoptionError(
        `Reference image declared mediaType="${ref.mediaType}" does not match decoded format "${probed.mediaType}"`,
      );
    }
    referenceDigests.push({
      sha256Hex: sha256Hex(decoded),
      role: ref.role,
      mediaType: ref.mediaType,
    });
  }

  const requestFingerprint = params.recoverOnlyFingerprint ?? computeCanonicalFingerprint({
    projectId: params.projectId,
    provider: params.provider.id,
    model: params.modelName,
    providerAccountId: req.providerAccountId,
    slotId: req.slotId,
    prompt: req.prompt,
    aspectRatio: req.aspectRatio,
    transparentBackground: req.transparentBackground,
    references: referenceDigests,
  });

  let claimed = params.ledger.claimAssetCandidateSubmission({
    projectId: params.projectId,
    slotId: req.slotId,
    providerAccountId: req.providerAccountId,
    idempotencyKey: req.idempotencyKey,
    requestFingerprint,
    provider: params.provider.id,
    model: params.modelName,
    allowResubmit: params.recoverOnlyFingerprint === undefined && params.provider.guaranteesIdempotencyKeyDedup,
    recoverOnly: params.recoverOnlyFingerprint !== undefined,
  });

  if (claimed.action === "reuse_ready" || claimed.action === "in_progress") {
    return claimed.candidate;
  }

  // Case 1: Exclusive fetch lease acquired for remote-completed artifact -> fetch paid artifact without re-billing!
  if (claimed.action === "fetch_remote") {
    if (!params.provider.fetchJobArtifact) {
      return params.ledger.updateAssetCandidateVersioned(
        claimed.candidate.candidateId,
        claimed.candidate.version,
        {
          status: "unknown_outcome",
          remoteStatus: "completed",
          localState: "none",
          updatedAt: new Date().toISOString(),
        },
      );
    }
    try {
      const fetched = await params.provider.fetchJobArtifact(
        {
          providerAccountId: req.providerAccountId,
          ...(claimed.candidate.providerJobId
            ? { providerJobId: claimed.candidate.providerJobId }
            : {}),
          idempotencyKey: req.idempotencyKey,
        },
        params.signal,
      );
      return await persistCompletedRemoteBytes({
        candidate: claimed.candidate,
        bytes: fetched.bytes,
        ...(fetched.provider ? { provider: fetched.provider } : {}),
        ...(fetched.model ? { model: fetched.model } : {}),
        ...(fetched.providerJobId !== undefined ? { providerJobId: fetched.providerJobId } : {}),
        ...(fetched.costUsd !== undefined ? { costUsd: fetched.costUsd } : {}),
        ledger: params.ledger,
        store: params.store,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      try {
        return params.ledger.updateAssetCandidateVersioned(
          claimed.candidate.candidateId,
          claimed.candidate.version,
          {
            status: "unknown_outcome",
            remoteStatus: "completed",
            localState: "write_failed",
            errorMessage: `fetchJobArtifact failed: ${msg}`,
            updatedAt: new Date().toISOString(),
          },
        );
      } catch {
        return (
          params.ledger.getAssetCandidate(claimed.candidate.candidateId) ?? claimed.candidate
        );
      }
    }
  }

  // Case 2: Prior remote submission pending or unknown_outcome -> poll before deciding!
  if (claimed.action === "poll_remote") {
    if (!params.provider.checkJobStatus) {
      return claimed.candidate;
    }
    const polled = await params.provider.checkJobStatus(
      {
        providerAccountId: req.providerAccountId,
        ...(claimed.candidate.providerJobId
          ? { providerJobId: claimed.candidate.providerJobId }
          : {}),
        idempotencyKey: req.idempotencyKey,
      },
      params.signal,
    );

    if (polled.status === "pending" || polled.status === "unknown_outcome") {
      return claimed.candidate;
    }

    if (polled.status === "completed") {
      // P1-2: Atomically claim exclusive `localState='fetching'` BEFORE downloading so concurrent
      // callers on another SQLite connection see 'in_progress' and NEVER double-download or stomp versions!
      const markedFetching = params.ledger.updateAssetCandidateVersioned(
        claimed.candidate.candidateId,
        claimed.candidate.version,
        {
          status: "unknown_outcome",
          remoteStatus: "completed",
          localState: params.provider.fetchJobArtifact ? "fetching" : "none",
          ...(polled.providerJobId !== undefined ? { providerJobId: polled.providerJobId } : {}),
          ...(polled.costUsd !== undefined ? { costUsd: polled.costUsd } : {}),
          updatedAt: new Date().toISOString(),
        },
      );
      if (!params.provider.fetchJobArtifact) {
        return markedFetching;
      }
      try {
        const fetched = await params.provider.fetchJobArtifact(
          {
            providerAccountId: req.providerAccountId,
            ...(markedFetching.providerJobId ? { providerJobId: markedFetching.providerJobId } : {}),
            idempotencyKey: req.idempotencyKey,
          },
          params.signal,
        );
        return await persistCompletedRemoteBytes({
          candidate: markedFetching,
          bytes: fetched.bytes,
          ...(fetched.provider ? { provider: fetched.provider } : {}),
          ...(fetched.model ? { model: fetched.model } : {}),
          ...(fetched.providerJobId !== undefined ? { providerJobId: fetched.providerJobId } : {}),
          ...(fetched.costUsd !== undefined ? { costUsd: fetched.costUsd } : {}),
          ledger: params.ledger,
          store: params.store,
        });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        try {
          return params.ledger.updateAssetCandidateVersioned(
            markedFetching.candidateId,
            markedFetching.version,
            {
              status: "unknown_outcome",
              remoteStatus: "completed",
              localState: "write_failed",
              errorMessage: `fetchJobArtifact failed after poll completion: ${msg}`,
              updatedAt: new Date().toISOString(),
            },
          );
        } catch {
          return params.ledger.getAssetCandidate(markedFetching.candidateId) ?? markedFetching;
        }
      }
    }

    // polled.status === "failed": ONLY re-submit if provider explicitly confirmed NOT executed or guarantees dedup!
    const safeToRetry = params.recoverOnlyFingerprint === undefined &&
      (polled.confirmedNotExecuted === true || params.provider.guaranteesIdempotencyKeyDedup);
    const markedFailed = params.ledger.updateAssetCandidateVersioned(
      claimed.candidate.candidateId,
      claimed.candidate.version,
      {
        status: "failed",
        remoteStatus: "failed",
        ...(polled.providerJobId !== undefined ? { providerJobId: polled.providerJobId } : {}),
        errorMessage: polled.errorMessage ?? "Remote job failed",
        updatedAt: new Date().toISOString(),
      },
    );
    if (!safeToRetry) {
      return markedFailed;
    }
    claimed = params.ledger.claimAssetCandidateSubmission({
      projectId: params.projectId,
      slotId: req.slotId,
      providerAccountId: req.providerAccountId,
      idempotencyKey: req.idempotencyKey,
      requestFingerprint,
      provider: params.provider.id,
      model: params.modelName,
      allowResubmit: true,
    });
    if (claimed.action !== "submit") {
      return claimed.candidate;
    }
  }

  // Case 3: We hold the exclusive atomic submission claim!
  const tracked = claimed.candidate;
  try {
    const outcome = await params.provider.generateImage(req, params.signal);
    if (outcome.outcome === "completed") {
      return await persistCompletedRemoteBytes({
        candidate: tracked,
        bytes: outcome.bytes,
        ...(outcome.provider ? { provider: outcome.provider } : {}),
        ...(outcome.model ? { model: outcome.model } : {}),
        ...(outcome.providerJobId !== undefined ? { providerJobId: outcome.providerJobId } : {}),
        ...(outcome.costUsd !== undefined ? { costUsd: outcome.costUsd } : {}),
        ledger: params.ledger,
        store: params.store,
      });
    }

    if (outcome.outcome === "pending") {
      return params.ledger.updateAssetCandidateVersioned(tracked.candidateId, tracked.version, {
        status: "pending",
        remoteStatus: "pending",
        ...(outcome.provider ? { provider: outcome.provider } : {}),
        ...(outcome.model ? { model: outcome.model } : {}),
        providerJobId: outcome.providerJobId,
        updatedAt: new Date().toISOString(),
      });
    }

    if (outcome.outcome === "unknown_outcome") {
      return params.ledger.updateAssetCandidateVersioned(tracked.candidateId, tracked.version, {
        status: "unknown_outcome",
        remoteStatus: "unknown_outcome",
        ...(outcome.provider ? { provider: outcome.provider } : {}),
        ...(outcome.model ? { model: outcome.model } : {}),
        errorMessage: outcome.errorMessage,
        ...(outcome.providerJobId !== undefined ? { providerJobId: outcome.providerJobId } : {}),
        updatedAt: new Date().toISOString(),
      });
    }

    return params.ledger.updateAssetCandidateVersioned(tracked.candidateId, tracked.version, {
      status: "failed",
      remoteStatus: "failed",
      ...(outcome.provider ? { provider: outcome.provider } : {}),
      ...(outcome.model ? { model: outcome.model } : {}),
      errorMessage: outcome.errorMessage,
      ...(outcome.providerJobId !== undefined ? { providerJobId: outcome.providerJobId } : {}),
      updatedAt: new Date().toISOString(),
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    const isAmbiguous = /timeout|network|ECONNRESET|socket|aborted|502|503|504/i.test(msg);
    return params.ledger.updateAssetCandidateVersioned(tracked.candidateId, tracked.version, {
      status: isAmbiguous ? "unknown_outcome" : "failed",
      remoteStatus: isAmbiguous ? "unknown_outcome" : "failed",
      errorMessage: msg,
      updatedAt: new Date().toISOString(),
    });
  }
}

/**
 * Imports a user-supplied local image file as a ready candidate asset without external API calls.
 * Validates real binary image structure, dimensions & byte limits via `probeImageBytes`, persists
 * into CAS, and records `provider: "local-import"` so explicit adoption writes `source: "user-upload"`.
 */
export async function importLocalCandidateAsset(params: {
  projectId: string;
  slotId: string;
  bytes: Uint8Array;
  idempotencyKey?: string;
  provenanceSource?: {
    providerAccountId?: string;
    provider: string;
    model: string;
  };
  ledger: LocalLedger;
  store: LocalCasStore;
}): Promise<AssetCandidate> {
  const probed = probeImageBytes(params.bytes);
  const contentHash = sha256Hex(params.bytes);
  const provider = params.provenanceSource?.provider ?? "local-import";
  const model = params.provenanceSource?.model ?? "user-upload";
  const providerAccountId = params.provenanceSource?.providerAccountId ?? "local-user";
  const idempotencyKey =
    params.idempotencyKey ?? `${provider}:${params.slotId}:${contentHash.slice(0, 16)}`;
  const requestFingerprint = computeCanonicalFingerprint({
    projectId: params.projectId,
    slotId: params.slotId,
    kind: provider === "local-import" ? "local-import" : "inline-generated",
    provider,
    model,
    contentHash,
    mediaType: probed.mediaType,
    width: probed.width,
    height: probed.height,
  });

  const claimed = params.ledger.claimAssetCandidateSubmission({
    projectId: params.projectId,
    slotId: params.slotId,
    providerAccountId,
    idempotencyKey,
    requestFingerprint,
    provider,
    model,
    allowResubmit: true,
  });

  if (claimed.action === "reuse_ready") {
    return claimed.candidate;
  }

  const stored = await params.store.writeCandidateAsset(
    claimed.candidate.candidateId,
    probed.extension,
    params.bytes,
  );
  return params.ledger.updateAssetCandidateVersioned(
    claimed.candidate.candidateId,
    claimed.candidate.version,
    {
      status: "ready",
      remoteStatus: "completed",
      localState: "persisted",
      contentHash: stored.contentHash,
      localPath: stored.localPath,
      width: probed.width,
      height: probed.height,
      costUsd: 0,
      updatedAt: new Date().toISOString(),
    },
  );
}

/**
 * Explicitly adopts a ready candidate into a game's `src/assets.manifest.json` slot.
 * - Verifies ownership & SHA-256 content hash
 * - Probes real binary format & dimensions (NEVER trusts provider width/height or file extension)
 * - Enforces slot aspect ratio bounds against REAL decoded dimensions
 * - Records accurate provenance (`user-upload` for local imports, `generated` for AI providers)
 *   without inheriting stale license metadata from the previous slot occupant!
 */
export async function adoptCandidateIntoSlot(params: {
  projectId: string;
  workspaceDir: string;
  slotId: string;
  candidate: AssetCandidate;
  manifestRelPath?: string;
  provenanceOverride?: Partial<AssetProvenance>;
  /** A new director-planned raster slot with an optional, stable runtime URL. */
  directorSlot?: { label: string; targetPath: string };
  signal?: AbortSignal;
}): Promise<AdoptAssetResult> {
  if (params.candidate.projectId !== params.projectId) {
    throw new AssetAdoptionError(
      `Candidate ${params.candidate.candidateId} belongs to another project`,
    );
  }
  if (params.candidate.slotId !== params.slotId) {
    throw new AssetAdoptionError(
      `Candidate ${params.candidate.candidateId} targets slot "${params.candidate.slotId}", not "${params.slotId}"`,
    );
  }
  if (
    params.candidate.status !== "ready" ||
    !params.candidate.localPath ||
    !params.candidate.contentHash
  ) {
    throw new AssetAdoptionError(
      `Candidate ${params.candidate.candidateId} is not ready (status=${params.candidate.status})`,
    );
  }

  const candidateBytes = await readFile(params.candidate.localPath, { signal: params.signal });
  const actualHash = sha256Hex(candidateBytes);
  if (actualHash !== params.candidate.contentHash) {
    throw new AssetAdoptionError(
      `Candidate file hash mismatch on disk: expected ${params.candidate.contentHash}, got ${actualHash}`,
    );
  }

  // Decode actual image format & pixel dimensions from raw bytes!
  const probed = probeImageBytes(candidateBytes);

  const manifestRel = params.manifestRelPath ?? "src/assets.manifest.json";
  const ops = createRestrictedWorkspaceOps(params.workspaceDir, {
    maxFileBytes: 16 * 1024 * 1024,
  });
  if (params.directorSlot) {
    const { label, targetPath } = params.directorSlot;
    if (!/^assets\/(?:[a-z0-9_-]+\/)*[a-z0-9_-]+\.png$/.test(targetPath) || probed.mediaType !== "image/png") {
      throw new AssetAdoptionError("Director artwork requires a safe PNG path and PNG content");
    }
    let existingManifest: AssetsManifest | undefined;
    const updatedManifest = await ops.updateJsonFile(manifestRel, async (raw) => {
      const manifest = AssetsManifestSchema.parse(raw);
      const existing = manifest.slots.find((slot) => slot.slotId === params.slotId);
      if (existing?.adoptedHash === actualHash && existing.adoptedPath === targetPath) {
        existingManifest = manifest;
        return undefined;
      }
      if (existing || manifest.slots.some(item => item.adoptedPath.toLowerCase() === targetPath)) {
        throw new AssetAdoptionError("Director artwork would replace an existing asset");
      }
      const nextManifest = AssetsManifestSchema.parse({
        ...manifest,
        slots: [...manifest.slots, {
          slotId: params.slotId, kind: "background", label,
          adoptedHash: actualHash, adoptedPath: targetPath,
          expectedWidth: probed.width, expectedHeight: probed.height,
          provenance: { source: "generated", license: "ai-generated", provider: params.candidate.provider, model: params.candidate.model },
        }],
      });
      await ops.writeBytes(targetPath, candidateBytes, {
        maxFileBytes: 16 * 1024 * 1024, expectedBaseHash: null,
        ...(params.signal ? { signal: params.signal } : {}),
      });
      return nextManifest;
    });
    return { slotId: params.slotId, adoptedPath: targetPath, adoptedHash: actualHash, manifest: (updatedManifest ?? existingManifest)! };
  }
  const raw = await ops.readText(manifestRel);
  const manifest = AssetsManifestSchema.parse(JSON.parse(raw));
  const slotIdx = manifest.slots.findIndex((s) => s.slotId === params.slotId);
  if (slotIdx < 0) {
    throw new AssetAdoptionError(`Unknown asset slot "${params.slotId}" in ${manifestRel}`);
  }
  const slot = manifest.slots[slotIdx]!;
  if (slot.kind === "model3d") {
    throw new AssetAdoptionError(
      `Cannot adopt raster image candidate into 3D model slot "${slot.slotId}"; use the GLB model replacement flow`,
    );
  }

  const isFullBleedArtwork = slot.kind === "poster";
  if (slot.expectedWidth && slot.expectedHeight) {
    const expectedRatio = slot.expectedWidth / slot.expectedHeight;
    const actualRatio = probed.width / probed.height;
    const delta = Math.abs(actualRatio - expectedRatio) / expectedRatio;
    if (isFullBleedArtwork) {
      // Posters and full-bleed backgrounds render via cover-fit, so accept standard landscape/portrait ratios
      // (e.g. 16:9 artwork into a 4:3 poster slot) while still rejecting extreme strip distortions.
      if (actualRatio < 0.4 || actualRatio > 2.6) {
        throw new AssetAdoptionError(
          `Decoded candidate aspect ratio (${probed.width}x${probed.height}=${actualRatio.toFixed(3)}) is too extreme for ${slot.kind} slot "${slot.slotId}"`,
        );
      }
    } else if (delta > slot.maxAspectDelta) {
      throw new AssetAdoptionError(
        `Decoded candidate aspect ratio (${probed.width}x${probed.height}=${actualRatio.toFixed(3)}) deviates from slot "${slot.slotId}" (${expectedRatio.toFixed(3)}) by ${(delta * 100).toFixed(1)}% > ${(slot.maxAspectDelta * 100).toFixed(1)}%`,
      );
    }
  }

  // Extension strictly derived from decoded binary format!
  const prevAdoptedPath = slot.adoptedPath.replace(/^\.?\//, "");
  const destDir = path.posix.dirname(prevAdoptedPath);
  const nextAdoptedPath =
    destDir === "."
      ? `${slot.slotId}-${actualHash.slice(0, 10)}${probed.extension}`
      : `${destDir}/${slot.slotId}-${actualHash.slice(0, 10)}${probed.extension}`;

  await ops.writeBytes(nextAdoptedPath, candidateBytes);

  const isLocalUpload =
    params.provenanceOverride?.source === "user-upload" ||
    params.candidate.provider === "local-import";

  const nextProvenance: AssetProvenance = isLocalUpload
    ? {
        source: "user-upload",
        license: params.provenanceOverride?.license ?? "user-supplied",
      }
    : {
        source: params.provenanceOverride?.source ?? "generated",
        license: params.provenanceOverride?.license ?? "ai-generated",
        provider: params.provenanceOverride?.provider ?? params.candidate.provider,
        model: params.provenanceOverride?.model ?? params.candidate.model,
        ...(params.provenanceOverride?.prompt ? { prompt: params.provenanceOverride.prompt } : {}),
        ...(params.provenanceOverride?.referenceHash
          ? { referenceHash: params.provenanceOverride.referenceHash }
          : {}),
      };

  const updatedSlots = [...manifest.slots];
  updatedSlots[slotIdx] = {
    ...slot,
    ...(isFullBleedArtwork ? { expectedWidth: probed.width, expectedHeight: probed.height } : {}),
    adoptedHash: actualHash,
    adoptedPath: nextAdoptedPath,
    provenance: nextProvenance,
  };
  const updatedManifest: AssetsManifest = AssetsManifestSchema.parse({
    schemaVersion: 1,
    slots: updatedSlots,
  });
  await ops.writeText(manifestRel, `${JSON.stringify(updatedManifest, null, 2)}\n`);

  // Keep games that hardcode the previous slot path (e.g. `<img src="./assets/title-backdrop.png">`)
  // pointing at the newly adopted hash-suffixed asset path so replacements always take effect live.
  if (prevAdoptedPath && prevAdoptedPath !== nextAdoptedPath) {
    const files = await ops.listFiles();
    const manifestNorm = manifestRel.replace(/^\.?\//, "");
    for (const relPath of files) {
      if (relPath === manifestNorm) continue;
      if (relPath !== "index.html" && !relPath.startsWith("src/")) continue;
      if (!/\.(?:html|css|js|mjs|ts|tsx|jsx|json)$/i.test(relPath)) continue;
      const st = await ops.statFile(relPath).catch(() => null);
      if (!st || st.bytes <= 0 || st.bytes > 2 * 1024 * 1024) continue;
      const content = await ops.readText(relPath);
      if (!content.includes(prevAdoptedPath)) continue;
      await ops.writeText(relPath, content.replaceAll(prevAdoptedPath, nextAdoptedPath));
    }
  }

  return {
    slotId: slot.slotId,
    adoptedPath: nextAdoptedPath,
    adoptedHash: actualHash,
    manifest: updatedManifest,
  };
}
