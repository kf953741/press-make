import { lstat, realpath } from "node:fs/promises";
import path from "node:path";
import {
  CLOUD_LIMITS,
  CLOUD_PHASE1_SUPPORTED_ENGINES,
  CLOUD_PHASE1_SUPPORTED_SERVING_PROFILES,
  inferAllowedCloudContentType,
  validatePublishManifest,
  validateSafeRelativeArtifactPath,
  type CloudPublishManifestFile,
  type CloudSupportedEngineId,
  type CloudSupportedServingProfile,
} from "@pressmake/cloud-contract";
import { PromotionGateError, assertNoSymlinkPath } from "@pressmake/core";
import { META_DIR_NAME } from "../project-lifecycle.js";
import {
  PrepareSealedArtifactForCloudPublishRequestSchema,
  type PrepareSealedArtifactForCloudPublishRequest,
  type PrepareSealedArtifactForCloudPublishResult,
} from "../rpc.js";
import { hasVerifiedSharedShipEvidence } from "../verification/host-verification-bridge.js";
import type { StudioHostOpsContext } from "./types.js";

function isSupportedCloudEngine(engineId: string): engineId is CloudSupportedEngineId {
  return (CLOUD_PHASE1_SUPPORTED_ENGINES as readonly string[]).includes(engineId);
}

function isSupportedCloudServingProfile(
  profile: string,
): profile is CloudSupportedServingProfile {
  return (CLOUD_PHASE1_SUPPORTED_SERVING_PROFILES as readonly string[]).includes(profile);
}

export const CLOUD_COVER_CANDIDATE_FILENAMES = [
  "cloud-cover.webp",
  "cloud-cover.png",
  "cloud-cover.jpg",
  "cover.png",
] as const;

export async function resolveOptionalProjectCoverPath(
  canonicalWorkspaceDir: string,
): Promise<string | undefined> {
  const metaDir = path.join(canonicalWorkspaceDir, META_DIR_NAME);
  let canonicalMetaDir: string;
  try {
    const realWorkspaceDir = await realpath(canonicalWorkspaceDir);
    await assertNoSymlinkPath(metaDir, { leaf: "directory" });
    canonicalMetaDir = await realpath(metaDir);
    const relMeta = path.relative(realWorkspaceDir, canonicalMetaDir);
    if (!relMeta || relMeta.startsWith("..") || path.isAbsolute(relMeta)) {
      return undefined;
    }
  } catch {
    return undefined;
  }

  for (const filename of CLOUD_COVER_CANDIDATE_FILENAMES) {
    const coverPath = path.join(canonicalMetaDir, filename);
    try {
      await assertNoSymlinkPath(coverPath, { leaf: "file" });
      const st = await lstat(coverPath);
      if (!st.isFile() || st.size <= 0 || st.size > CLOUD_LIMITS.maxCoverBytes) {
        continue;
      }
      const canonicalCover = await realpath(coverPath);
      const rel = path.relative(canonicalMetaDir, canonicalCover);
      if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) {
        continue;
      }
      return canonicalCover;
    } catch {
      // Try next cover candidate
    }
  }
  return undefined;
}

/**
 * Verifies publish gates and sealed CAS integrity for PressMake Cloud Phase 1,
 * returning ONLY canonical directory/file metadata and optional cover path —
 * NEVER reading file bytes or base64-encoding payloads across IPC.
 */
export async function prepareSealedArtifactForCloudPublishOp(
  host: StudioHostOpsContext,
  rawReq: PrepareSealedArtifactForCloudPublishRequest,
): Promise<PrepareSealedArtifactForCloudPublishResult> {
  const req = PrepareSealedArtifactForCloudPublishRequestSchema.parse(rawReq);
  const ctx = host.requireProject();
  host.assertNotClosing(ctx);
  host.assertMatchingProjectId(ctx, req.projectId, req.projectSessionId);

  if (!isSupportedCloudEngine(ctx.project.engineId)) {
    throw new Error(
      `[UNSUPPORTED_ENGINE] PressMake Cloud Phase 1 does not support engine "${ctx.project.engineId}". Only ${CLOUD_PHASE1_SUPPORTED_ENGINES.join(", ")} are supported; export a ZIP or desktop build instead.`,
    );
  }

  return host.trackMaintenanceOp(ctx, async (ac) => {
    const lease = ctx.ledger.acquireMaintenanceLease(ctx.project.projectId);
    try {
      const rev = ctx.ledger.assertRevisionPublishable(ctx.project.projectId, req.revision, {
        allowPreviewPublish: req.publication === "preview",
      });
      if (
        !(await hasVerifiedSharedShipEvidence(ctx, rev, ctx.ledger.getEvidence(rev.evidenceId)))
      ) {
        throw new PromotionGateError(
          "The sealed revision requires signed shared browser verification before publishing",
        );
      }
      await host.loadVerifiedBuiltArtifact(ctx, rev, {
        alreadyHoldingMaintenanceLease: true,
        signal: ac.signal,
      });
      const verified = await ctx.store.verifySealedArtifact(rev.artifactDigestHex, ac.signal);

      if (verified.manifest.engineId !== ctx.project.engineId) {
        throw new Error(
          `[MANIFEST_INVALID] Sealed artifact engineId "${verified.manifest.engineId}" does not match project engine "${ctx.project.engineId}"`,
        );
      }
      if (!isSupportedCloudEngine(verified.manifest.engineId)) {
        throw new Error(
          `[UNSUPPORTED_ENGINE] PressMake Cloud Phase 1 does not support engine "${verified.manifest.engineId}"`,
        );
      }
      if (!isSupportedCloudServingProfile(verified.manifest.servingProfile)) {
        throw new Error(
          `[UNSUPPORTED_SERVING_PROFILE] PressMake Cloud Phase 1 does not support servingProfile "${verified.manifest.servingProfile}". Only ${CLOUD_PHASE1_SUPPORTED_SERVING_PROFILES.join(", ")} is supported.`,
        );
      }

      await assertNoSymlinkPath(verified.filesDir, { leaf: "directory" });
      const canonicalFilesDir = await realpath(verified.filesDir);

      const files: CloudPublishManifestFile[] = [];
      let totalBytes = 0;
      for (const file of verified.manifest.files) {
        ac.signal.throwIfAborted();
        const pathCheck = validateSafeRelativeArtifactPath(file.path);
        if (!pathCheck.ok) {
          throw new Error(`[${pathCheck.error.code}] ${pathCheck.error.message}`);
        }
        const mimeCheck = inferAllowedCloudContentType(pathCheck.value);
        if (!mimeCheck.ok) {
          throw new Error(`[${mimeCheck.error.code}] ${mimeCheck.error.message}`);
        }
        const absFilePath = path.join(canonicalFilesDir, pathCheck.value);
        await assertNoSymlinkPath(absFilePath, { leaf: "file" });
        const canonicalFile = await realpath(absFilePath);
        const relCheck = path.relative(canonicalFilesDir, canonicalFile);
        if (!relCheck || relCheck.startsWith("..") || path.isAbsolute(relCheck)) {
          throw new Error(
            `[PATH_UNSAFE] Sealed artifact file escapes canonical filesDir: ${pathCheck.value}`,
          );
        }
        const normalizedSha = file.sha256Hex.toLowerCase();
        totalBytes += file.bytes;
        files.push({
          path: pathCheck.value,
          bytes: file.bytes,
          sha256Hex: normalizedSha,
          contentType: mimeCheck.value.contentType,
        });
      }

      files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));

      const manifestCheck = validatePublishManifest({
        schemaVersion: 1,
        engineId: verified.manifest.engineId,
        servingProfile: verified.manifest.servingProfile,
        entry: verified.manifest.entry,
        artifactDigestHex: rev.artifactDigestHex.toLowerCase(),
        files,
        totalBytes,
      });
      if (!manifestCheck.ok) {
        throw new Error(`[${manifestCheck.error.code}] ${manifestCheck.error.message}`);
      }

      const coverImagePath = await resolveOptionalProjectCoverPath(ctx.canonicalWorkspaceDir);
      host.assertNotClosing(ctx);

      return {
        revision: rev.revision,
        projectId: ctx.project.projectId,
        projectName: ctx.project.name,
        workspaceDir: ctx.canonicalWorkspaceDir,
        engineId: manifestCheck.value.engineId,
        servingProfile: manifestCheck.value.servingProfile,
        sourceRev: rev.sourceRev,
        entry: manifestCheck.value.entry,
        artifactDigestHex: manifestCheck.value.artifactDigestHex,
        artifactDigestLabel: rev.artifactDigestLabel,
        filesDir: canonicalFilesDir,
        totalBytes: manifestCheck.value.totalBytes,
        files: manifestCheck.value.files,
        ...(coverImagePath ? { coverImagePath } : {}),
      };
    } finally {
      host.safeReleaseMaintenanceLease(ctx, lease.leaseId);
    }
  });
}
