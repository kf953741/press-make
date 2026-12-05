import { lstat, mkdir, open, readFile, realpath, rm } from "node:fs/promises";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { assertSafeRelativePosixPath } from "@pressmake/protocol";
import {
  LedgerConflictError,
  PromotionGateError,
  assertLocalNonNetworkRootAsync,
  assertNoSymlinkPath,
  createRestrictedWorkspaceOps,
  renameWithWindowsRetry,
} from "@pressmake/core";
import { sha256Hex, verifyBuiltArtifactOnDisk } from "@pressmake/protocol/node";
import { META_DIR_NAME, readWorkspaceMetadataFiles } from "../project-lifecycle.js";
import {
  ExportRevisionZipRequestSchema,
  ExportSingleFileHtmlRequestSchema,
  ExportSourceZipRequestSchema,
  ExportTargetPackageRequestSchema,
  GetShareSummaryRequestSchema,
  MAX_SEALED_ARTIFACT_ENTRY_FILES,
  MAX_SEALED_ARTIFACT_ENTRY_TOTAL_BYTES,
  MarkRevisionPublishedRequestSchema,
  ReadSealedArtifactEntriesRequestSchema,
  type ExportRevisionZipRequest,
  type ExportSingleFileHtmlRequest,
  type ExportSourceZipRequest,
  type ExportTargetPackageRequest,
  type ExportTargetPackageResult,
  type GetShareSummaryRequest,
  type MarkRevisionPublishedRequest,
  type ReadSealedArtifactEntriesRequest,
  type ReadSealedArtifactEntriesResult,
  type SealedArtifactEntryPayload,
  type StudioShareSummaryResult,
} from "../rpc.js";
import type { DeployProviderId } from "../deploy/types.js";
import { buildShareOptionsSummary, normalizeDeployedUrl } from "./share-publisher.js";
import { hasVerifiedSharedShipEvidence } from "../verification/host-verification-bridge.js";
import {
  buildDeterministicZip,
  exportSealedArtifactToZip,
  type ExportArtifactZipResult,
} from "../zip-export.js";
import {
  exportSealedArtifactToSingleHtml,
  type ExportSingleFileHtmlResult,
} from "../single-file-export.js";
import { buildExportTargetPackage } from "../export-targets/index.js";
import {
  MAX_SOURCE_ZIP_TOTAL_BYTES,
  type ExportSourceZipResult,
  type StudioHostOpsContext,
  type StudioProjectSnapshot,
} from "./types.js";

export function stripMatchingAuthorizedExportRoot<T>(rawReq: T, authorizedRoot?: string): unknown {
  if (rawReq && typeof rawReq === "object" && !Array.isArray(rawReq)) {
    const rec = rawReq as Record<string, unknown>;
    if (Object.hasOwn(rec, "authorizedExportRoot") && rec.authorizedExportRoot === authorizedRoot) {
      const { authorizedExportRoot: _omit, ...rest } = rec;
      return rest;
    }
  }
  return rawReq;
}

export const DEPLOY_RECEIPTS_FILENAME = "deploy-receipts.json";

export interface PersistedDeploymentReceipt {
  revision: number;
  artifactDigestHex: string;
  provider: DeployProviderId;
  liveUrl: string;
  verifiedLive: boolean;
  publishedAt: string;
  deploymentId: string;
  qrSvg?: string;
}

const VALID_DEPLOY_PROVIDERS = new Set<DeployProviderId>([
  "cloudflare-pages",
  "s3-r2",
  "github-pages",
  "byo-zip",
]);

function inferDeployProviderFromUrl(rawUrl: string): DeployProviderId {
  try {
    const host = new URL(rawUrl).hostname.toLowerCase();
    if (host.endsWith(".github.io") || host === "github.io") return "github-pages";
    if (host.includes(".r2.dev") || host.includes("amazonaws.com")) return "s3-r2";
  } catch {
    // fall through to default
  }
  return "cloudflare-pages";
}

function isValidIsoTimestamp(raw: unknown): raw is string {
  if (typeof raw !== "string" || !raw.trim()) return false;
  const ms = Date.parse(raw);
  return Number.isFinite(ms) && new Date(ms).toISOString() === raw;
}

async function readPersistedDeploymentReceipts(
  canonicalWorkspaceDir: string,
): Promise<PersistedDeploymentReceipt[]> {
  const metaDir = path.join(canonicalWorkspaceDir, META_DIR_NAME);
  const receiptsPath = path.join(metaDir, DEPLOY_RECEIPTS_FILENAME);
  try {
    await assertNoSymlinkPath(metaDir, { leaf: "directory" });
    await assertNoSymlinkPath(receiptsPath, { leaf: "file" });
    const raw = await readFile(receiptsPath, "utf8");
    const parsed = JSON.parse(raw) as { schemaVersion?: number; receipts?: unknown } | null;
    if (parsed?.schemaVersion !== 1 || !Array.isArray(parsed.receipts)) return [];
    const out: PersistedDeploymentReceipt[] = [];
    for (const item of parsed.receipts) {
      if (!item || typeof item !== "object" || Array.isArray(item)) continue;
      const rec = item as Record<string, unknown>;
      if (
        typeof rec.revision !== "number" ||
        !Number.isInteger(rec.revision) ||
        rec.revision <= 0 ||
        typeof rec.artifactDigestHex !== "string" ||
        !/^[0-9a-f]{64}$/i.test(rec.artifactDigestHex) ||
        typeof rec.provider !== "string" ||
        !VALID_DEPLOY_PROVIDERS.has(rec.provider as DeployProviderId) ||
        typeof rec.liveUrl !== "string" ||
        !rec.liveUrl.trim() ||
        typeof rec.verifiedLive !== "boolean" ||
        !isValidIsoTimestamp(rec.publishedAt) ||
        typeof rec.deploymentId !== "string" ||
        !rec.deploymentId.trim()
      ) {
        continue;
      }
      let liveUrl: string;
      try {
        liveUrl = normalizeDeployedUrl(rec.liveUrl);
      } catch {
        continue;
      }
      out.push({
        revision: rec.revision,
        artifactDigestHex: rec.artifactDigestHex.toLowerCase(),
        provider: rec.provider as DeployProviderId,
        liveUrl,
        verifiedLive: rec.verifiedLive,
        publishedAt: rec.publishedAt,
        deploymentId: rec.deploymentId.trim(),
        ...(typeof rec.qrSvg === "string" && rec.qrSvg.trim() ? { qrSvg: rec.qrSvg } : {}),
      });
    }
    return out;
  } catch {
    return [];
  }
}

export async function getShareSummaryOp(
  host: StudioHostOpsContext,
  rawReq: GetShareSummaryRequest,
  opts?: { configuredDeployProviders?: readonly string[] },
): Promise<StudioShareSummaryResult> {
  const req = GetShareSummaryRequestSchema.parse(rawReq);
  const ctx = host.requireProject();
  host.assertNotClosing(ctx);
  host.assertMatchingProjectId(ctx, req.projectId, req.projectSessionId);
  const proj = ctx.ledger.getProject(ctx.project.projectId);
  if (!proj) {
    throw new Error(`Project "${ctx.project.projectId}" missing from ledger`);
  }
  const targetRevNum = req.revision ?? proj.pointers.previewRev;
  const rev =
    targetRevNum !== null && targetRevNum > 0
      ? ctx.ledger.getRevision(ctx.project.projectId, targetRevNum)
      : null;
  if (req.revision !== undefined && !rev) {
    throw new Error(`Revision v${req.revision} not found`);
  }
  const evidence = rev ? ctx.ledger.getEvidence(rev.evidenceId) : null;
  const activeLan = host.getActiveLanPreviewInfo();
  const matchingLan =
    activeLan && activeLan.projectSessionId === ctx.projectSessionId ? activeLan.info : null;

  // A later deployment can reuse a mutable Pages or bucket URL. Never offer an
  // earlier artifact's receipt for an address the local deployment log has replaced.
  const latestReceiptsByUrl = new Map<string, PersistedDeploymentReceipt>();
  if (rev) {
    for (const receipt of await readPersistedDeploymentReceipts(ctx.canonicalWorkspaceDir)) {
      const previous = latestReceiptsByUrl.get(receipt.liveUrl);
      if (!previous || previous.publishedAt <= receipt.publishedAt) {
        latestReceiptsByUrl.set(receipt.liveUrl, receipt);
      }
    }
  }
  const persistedReceipts = rev
    ? [...latestReceiptsByUrl.values()].filter(
        (r) =>
          r.revision === rev.revision &&
          r.artifactDigestHex === rev.artifactDigestHex.toLowerCase() &&
          r.verifiedLive === true,
      )
    : [];
  const latestPersisted = persistedReceipts.length > 0 ? persistedReceipts[persistedReceipts.length - 1]! : null;

  let latestReceipt:
    | {
        provider: DeployProviderId;
        liveUrl: string;
        verifiedLive: boolean;
        publishedAt?: string;
        deploymentId?: string;
        qrSvg?: string;
      }
    | null = null;

  if (req.deployedUrl) {
    let normalizedCallerUrl: string | null = null;
    try {
      normalizedCallerUrl = normalizeDeployedUrl(req.deployedUrl);
    } catch {
      normalizedCallerUrl = null;
    }
    const backedMatch = persistedReceipts.findLast((receipt) => receipt.liveUrl === normalizedCallerUrl);
    if (backedMatch) {
      latestReceipt = {
        provider: backedMatch.provider,
        liveUrl: backedMatch.liveUrl,
        verifiedLive: true,
        publishedAt: backedMatch.publishedAt,
        deploymentId: backedMatch.deploymentId,
        ...(backedMatch.qrSvg ? { qrSvg: backedMatch.qrSvg } : {}),
      };
    } else if (latestPersisted) {
      // Never let an unverified caller-supplied URL overwrite a verified persisted deployment receipt.
      latestReceipt = {
        provider: latestPersisted.provider,
        liveUrl: latestPersisted.liveUrl,
        verifiedLive: true,
        publishedAt: latestPersisted.publishedAt,
        deploymentId: latestPersisted.deploymentId,
        ...(latestPersisted.qrSvg ? { qrSvg: latestPersisted.qrSvg } : {}),
      };
    } else if (normalizedCallerUrl) {
      // Caller-supplied URL without a persisted receipt is strictly unverified with NO fabricated publishedAt.
      latestReceipt = {
        provider: inferDeployProviderFromUrl(req.deployedUrl),
        liveUrl: normalizedCallerUrl,
        verifiedLive: false,
      };
    }
  } else if (latestPersisted) {
    latestReceipt = {
      provider: latestPersisted.provider,
      liveUrl: latestPersisted.liveUrl,
      verifiedLive: true,
      publishedAt: latestPersisted.publishedAt,
      deploymentId: latestPersisted.deploymentId,
      ...(latestPersisted.qrSvg ? { qrSvg: latestPersisted.qrSvg } : {}),
    };
  }

  let latestShipVerificationFailed = Boolean(
    evidence?.verificationLevel === "failed" ||
      evidence?.promotable === false ||
      (rev?.verificationTrack === "full_gate" && rev?.needsFullShipCheck === true),
  );
  if (rev && evidence?.verificationLevel === "gameplay_verified" && !latestShipVerificationFailed) {
    try {
      ctx.ledger.assertRevisionPublishable(ctx.project.projectId, rev.revision);
    } catch (err) {
      if (!(err instanceof PromotionGateError)) throw err;
      latestShipVerificationFailed = true;
    }
  }
  const sharedShipMissing = rev ? !(await hasVerifiedSharedShipEvidence(ctx, rev, evidence)) : false;

  const summary = buildShareOptionsSummary({
    projectTitle: ctx.project.name,
    revision: rev?.revision ?? null,
    verificationLevel: sharedShipMissing && !latestShipVerificationFailed ? null : evidence?.verificationLevel ?? null,
    promotable: evidence?.promotable ?? null,
    verificationTrack: sharedShipMissing && !latestShipVerificationFailed ? null : rev?.verificationTrack ?? evidence?.verificationTrack ?? null,
    needsFullShipCheck: sharedShipMissing ? true : rev?.needsFullShipCheck ?? evidence?.needsFullShipCheck ?? null,
    latestShipVerificationFailed,
    hasSealedArtifact: Boolean(rev?.artifactDigestHex),
    isDraftOrSample: !rev,
    ...(opts?.configuredDeployProviders
      ? { configuredDeployProviders: opts.configuredDeployProviders }
      : {}),
    activeLanPreview: matchingLan,
    latestReceipt,
  });

  return {
    ...summary,
    readiness: {
      ...summary.readiness,
      status: summary.readiness.verificationStatus,
    },
    options: {
      configuredProviders: [...summary.configuredCloudProviders],
      oneClickCloudReady: summary.hasCloudHostingConfigured,
      primary: summary.primaryOptions.map((item) => ({
        ...item,
        labelZh: item.titleZh,
      })),
    },
  };
}

export async function exportRevisionZipOp(
  host: StudioHostOpsContext,
  rawReq: ExportRevisionZipRequest,
  authorizedRoot?: string,
): Promise<ExportArtifactZipResult> {
  const req = ExportRevisionZipRequestSchema.parse(rawReq);
  const ctx = host.requireProject();
  host.assertNotClosing(ctx);
  host.assertMatchingProjectId(ctx, req.projectId, req.projectSessionId);
  const rev = ctx.ledger.getRevision(ctx.project.projectId, req.revision);
  if (!rev) {
    throw new Error(`Revision v${req.revision} not found`);
  }
  // Track in `pendingWrites` so `closeProject()` ALWAYS waits for export & lease release before closing SQLite!
  return host.trackMaintenanceOp(ctx, async (ac) => {
    const lease = ctx.ledger.acquireMaintenanceLease(ctx.project.projectId);
    try {
      const artifact = await host.loadVerifiedBuiltArtifact(ctx, rev, {
        alreadyHoldingMaintenanceLease: true,
        signal: ac.signal,
      });
      host.assertNotClosing(ctx);
      return await exportSealedArtifactToZip(artifact, req.outZipPath, {
        ...(authorizedRoot ? { authorizedRoot } : {}),
        ...(host.driveHelperPath ? { driveHelperPath: host.driveHelperPath } : {}),
        signal: ac.signal,
      });
    } finally {
      host.safeReleaseMaintenanceLease(ctx, lease.leaseId);
    }
  });
}

export async function exportSingleFileHtmlOp(
  host: StudioHostOpsContext,
  rawReq: ExportSingleFileHtmlRequest,
  authorizedRoot?: string,
): Promise<ExportSingleFileHtmlResult> {
  const req = ExportSingleFileHtmlRequestSchema.parse(rawReq);
  const ctx = host.requireProject();
  host.assertNotClosing(ctx);
  host.assertMatchingProjectId(ctx, req.projectId, req.projectSessionId);
  const rev = ctx.ledger.getRevision(ctx.project.projectId, req.revision);
  if (!rev) {
    throw new Error(`Revision v${req.revision} not found`);
  }
  return host.trackMaintenanceOp(ctx, async (ac) => {
    const lease = ctx.ledger.acquireMaintenanceLease(ctx.project.projectId);
    try {
      const artifact = await host.loadVerifiedBuiltArtifact(ctx, rev, {
        alreadyHoldingMaintenanceLease: true,
        signal: ac.signal,
      });
      host.assertNotClosing(ctx);
      return await exportSealedArtifactToSingleHtml(artifact, req.outHtmlPath, {
        ...(authorizedRoot ? { authorizedRoot } : {}),
        ...(host.driveHelperPath ? { driveHelperPath: host.driveHelperPath } : {}),
        ...(req.playableAdMode ? { playableAdMode: req.playableAdMode } : {}),
        ...(req.ctaUrl !== undefined ? { ctaUrl: req.ctaUrl } : {}),
        signal: ac.signal,
      });
    } finally {
      host.safeReleaseMaintenanceLease(ctx, lease.leaseId);
    }
  });
}

export async function exportTargetPackageOp(
  host: StudioHostOpsContext,
  rawReq: ExportTargetPackageRequest,
  authorizedRoot?: string,
): Promise<ExportTargetPackageResult> {
  const req = ExportTargetPackageRequestSchema.parse(
    stripMatchingAuthorizedExportRoot(rawReq, authorizedRoot),
  );
  const ctx = host.requireProject();
  host.assertNotClosing(ctx);
  host.assertMatchingProjectId(ctx, req.projectId, req.projectSessionId);
  const rev = ctx.ledger.getRevision(ctx.project.projectId, req.revision);
  if (!rev) {
    throw new Error(`Revision v${req.revision} not found`);
  }
  return host.trackMaintenanceOp(ctx, async (ac) => {
    const lease = ctx.ledger.acquireMaintenanceLease(ctx.project.projectId);
    try {
      const artifact = await host.loadVerifiedBuiltArtifact(ctx, rev, {
        alreadyHoldingMaintenanceLease: true,
        signal: ac.signal,
      });
      host.assertNotClosing(ctx);
      const verified = await verifyBuiltArtifactOnDisk(artifact);
      const entries = new Map<string, Buffer>();
      const MAX_TARGET_EXPORT_RAW_BYTES = 512 * 1024 * 1024;
      let totalRaw = 0;
      for (const file of verified.canonicalManifest.files) {
        ac.signal.throwIfAborted();
        totalRaw += file.bytes;
        if (totalRaw > MAX_TARGET_EXPORT_RAW_BYTES) {
          throw new Error("Sealed artifact exceeds 512 MiB target export limit");
        }
        const absPath = path.join(verified.canonicalOutDir, file.path);
        await assertNoSymlinkPath(absPath, { leaf: "file" });
        const data = await readFile(absPath);
        if (data.byteLength !== file.bytes || sha256Hex(data) !== file.sha256Hex) {
          throw new Error(`Artifact byte verification failed while packaging ${file.path}`);
        }
        entries.set(file.path, data);
      }
      const built = await buildExportTargetPackage({
        targetId: req.targetId,
        entries,
        engineId: ctx.project.engineId,
        title: req.title?.trim() || ctx.project.name,
        ...(req.ctaUrl !== undefined ? { ctaUrl: req.ctaUrl } : {}),
        ...(req.orientation !== undefined ? { orientation: req.orientation } : {}),
        ...(req.languages !== undefined ? { languages: req.languages } : {}),
        ...(req.appId !== undefined ? { appId: req.appId } : {}),
        ...(req.portHint !== undefined ? { portHint: req.portHint } : {}),
        outPath: req.outPath,
        destinationOptions: {
          ...(authorizedRoot ? { authorizedRoot } : {}),
          ...(host.driveHelperPath ? { driveHelperPath: host.driveHelperPath } : {}),
          signal: ac.signal,
        },
      });
      return {
        targetId: built.targetId,
        format: built.format,
        outPath: built.outPath ?? req.outPath,
        bytes: built.bytes,
        gzipBytes: built.gzipBytes,
        sha256Hex: built.sha256Hex,
        files: built.files,
        checks: built.checks,
        compliant: built.compliant,
      };
    } finally {
      host.safeReleaseMaintenanceLease(ctx, lease.leaseId);
    }
  });
}

export async function readSealedArtifactEntriesOp(
  host: StudioHostOpsContext,
  rawReq: ReadSealedArtifactEntriesRequest,
): Promise<ReadSealedArtifactEntriesResult> {
  const req = ReadSealedArtifactEntriesRequestSchema.parse(rawReq);
  const ctx = host.requireProject();
  host.assertNotClosing(ctx);
  host.assertMatchingProjectId(ctx, req.projectId, req.projectSessionId);
  return host.trackMaintenanceOp(ctx, async (ac) => {
    const lease = ctx.ledger.acquireMaintenanceLease(ctx.project.projectId);
    try {
      const rev = req.publication
        ? ctx.ledger.assertRevisionPublishable(ctx.project.projectId, req.revision, {
            allowPreviewPublish: req.publication === "preview",
          })
        : ctx.ledger.getRevision(ctx.project.projectId, req.revision);
      if (!rev) throw new Error(`Revision v${req.revision} not found`);
      if (req.publication && !(await hasVerifiedSharedShipEvidence(ctx, rev, ctx.ledger.getEvidence(rev.evidenceId)))) {
        throw new PromotionGateError("The sealed revision requires signed shared browser verification before publishing");
      }
      await host.loadVerifiedBuiltArtifact(ctx, rev, {
        alreadyHoldingMaintenanceLease: true,
        signal: ac.signal,
      });
      const verified = await ctx.store.verifySealedArtifact(rev.artifactDigestHex);
      if (verified.manifest.files.length > MAX_SEALED_ARTIFACT_ENTRY_FILES) {
        throw new Error(
          `Sealed artifact file count (${verified.manifest.files.length}) exceeds limit (${MAX_SEALED_ARTIFACT_ENTRY_FILES})`,
        );
      }
      if (verified.manifest.totalBytes > MAX_SEALED_ARTIFACT_ENTRY_TOTAL_BYTES) {
        throw new Error(
          `Sealed artifact total size (${verified.manifest.totalBytes} bytes) exceeds limit (${MAX_SEALED_ARTIFACT_ENTRY_TOTAL_BYTES} bytes)`,
        );
      }
      const files: SealedArtifactEntryPayload[] = [];
      let totalBytes = 0;
      for (const file of verified.manifest.files) {
        ac.signal.throwIfAborted();
        const relPath = assertSafeRelativePosixPath(file.path);
        const absPath = path.join(verified.filesDir, relPath);
        await assertNoSymlinkPath(absPath, { leaf: "file" });
        const data = await readFile(absPath);
        totalBytes += data.byteLength;
        if (totalBytes > MAX_SEALED_ARTIFACT_ENTRY_TOTAL_BYTES) {
          throw new Error(
            `Sealed artifact bytes read exceeded limit (${MAX_SEALED_ARTIFACT_ENTRY_TOTAL_BYTES} bytes)`,
          );
        }
        if (data.byteLength !== file.bytes || sha256Hex(data) !== file.sha256Hex) {
          throw new Error(`Artifact byte verification failed while reading ${relPath}`);
        }
        files.push({ relPath, bytesBase64: data.toString("base64") });
      }
      host.assertNotClosing(ctx);
      return {
        revision: rev.revision,
        engineId: ctx.project.engineId,
        projectName: ctx.project.name,
        sourceRev: rev.sourceRev,
        entry: verified.manifest.entry,
        artifactDigestHex: rev.artifactDigestHex,
        artifactDigestLabel: rev.artifactDigestLabel,
        totalBytes,
        files,
      };
    } finally {
      host.safeReleaseMaintenanceLease(ctx, lease.leaseId);
    }
  });
}

export async function markRevisionPublishedOp(
  host: StudioHostOpsContext,
  rawReq: MarkRevisionPublishedRequest,
): Promise<StudioProjectSnapshot> {
  const req = MarkRevisionPublishedRequestSchema.parse(rawReq);
  const ctx = host.requireProject();
  host.assertNotClosing(ctx);
  host.assertMatchingProjectId(ctx, req.projectId, req.projectSessionId);
  const rev = ctx.ledger.getRevision(ctx.project.projectId, req.revision);
  if (!rev) {
    throw new Error(`Revision v${req.revision} not found`);
  }
  if (req.expectedDigestHex && rev.artifactDigestHex.toLowerCase() !== req.expectedDigestHex.toLowerCase()) {
    throw new Error(
      `Revision v${req.revision} digest mismatch: expected ${req.expectedDigestHex}, actual ${rev.artifactDigestHex}`,
    );
  }
  return host.trackMaintenanceOp(ctx, async (ac) => {
    const lease = ctx.ledger.acquireMaintenanceLease(ctx.project.projectId);
    try {
      ac.signal.throwIfAborted();
      await ctx.store.verifySealedArtifact(rev.artifactDigestHex);
      const currentRevision = ctx.ledger.getRevision(ctx.project.projectId, req.revision);
      if (!currentRevision || !(await hasVerifiedSharedShipEvidence(ctx, currentRevision,
        ctx.ledger.getEvidence(currentRevision.evidenceId)))) {
        throw new PromotionGateError("The sealed revision requires signed shared browser verification before publishing");
      }
      host.assertNotClosing(ctx);
      const meta = await readWorkspaceMetadataFiles(ctx.canonicalWorkspaceDir);
      host.assertNotClosing(ctx);
      ctx.ledger.publishVerifiedRevision(ctx.project.projectId, req.revision);
      const committed = host.buildProjectSnapshot(ctx, meta);
      return {
        ...committed,
        syncState: { ...committed.syncState, activeAttemptId: null, activeOwnerPid: null },
      };
    } finally {
      host.safeReleaseMaintenanceLease(ctx, lease.leaseId);
    }
  });
}

export async function exportSourceZipOp(
  host: StudioHostOpsContext,
  rawReq: ExportSourceZipRequest,
): Promise<ExportSourceZipResult> {
  const req = ExportSourceZipRequestSchema.parse(rawReq);
  const ctx = host.requireProject();
  host.assertNotClosing(ctx);
  host.assertMatchingProjectId(ctx, req.projectId, req.projectSessionId);

  return host.trackMaintenanceOp(ctx, async (ac) => {
    const lease = ctx.ledger.acquireMaintenanceLease(ctx.project.projectId);
    let stagingCleanup: (() => Promise<void>) | null = null;
    try {
      let targetRevNum: number | null = null;
      let sourceRev: string;
      if (req.revision !== undefined && req.revision > 0) {
        const rev = ctx.ledger.getRevision(ctx.project.projectId, req.revision);
        if (!rev) throw new Error(`Revision v${req.revision} not found`);
        targetRevNum = rev.revision;
        sourceRev = rev.sourceRev;
      } else {
        const resolved = host.resolveCurrentSourceRev(ctx);
        if (
          (req.revision === 0 && resolved.revision !== 0) ||
          (req.expectedCasVersion !== undefined &&
            ctx.ledger.getProjectSyncState(ctx.project.projectId)?.casVersion !== req.expectedCasVersion)
        ) {
          throw new LedgerConflictError("Project baseline changed before exporting source ZIP. Select the export target again.");
        }
        targetRevNum = resolved.revision > 0 ? resolved.revision : null;
        sourceRev = resolved.sourceRev;
      }
      ac.signal.throwIfAborted();
      const manifest = await ctx.store.verifySealedSource(sourceRev);
      const totalBytes = manifest.files.reduce((acc, f) => acc + f.bytes, 0);
      if (totalBytes > MAX_SOURCE_ZIP_TOTAL_BYTES) {
        throw new Error(
          `Source snapshot size (${(totalBytes / (1024 * 1024)).toFixed(1)} MiB) exceeds clean ZIP export limit (256 MiB)`,
        );
      }

      const staging = await ctx.store.createIsolatedStagingFromSourceRev(
        sourceRev,
        host.externalStagingBaseDir ? { externalBaseDir: host.externalStagingBaseDir } : undefined,
      );
      stagingCleanup = staging.cleanup;
      const zipEntries: Array<{ path: string; data: Buffer }> = [];
      const stagedFiles = createRestrictedWorkspaceOps(staging.stagingWorkspace);
      let archivedBytes = 0;
      for (const f of manifest.files) {
        const data = await stagedFiles.readBytes(f.path, {
          maxFileBytes: Math.min(f.bytes, MAX_SOURCE_ZIP_TOTAL_BYTES - archivedBytes),
          signal: ac.signal,
        });
        archivedBytes += data.byteLength;
        if (archivedBytes > MAX_SOURCE_ZIP_TOTAL_BYTES) {
          throw new Error("Source ZIP export exceeded 256 MiB while reading files");
        }
        if (data.byteLength !== f.bytes || sha256Hex(data) !== f.sha256Hex) {
          throw new Error(`Source file changed during ZIP export: ${f.path}`);
        }
        zipEntries.push({ path: f.path, data });
      }
      host.assertNotClosing(ctx);
      const zipBuf = buildDeterministicZip(zipEntries);
      const requestedOut = await assertLocalNonNetworkRootAsync(
        req.outZipPath,
        host.driveHelperPath ? { driveHelperPath: host.driveHelperPath } : undefined,
      );
      await assertNoSymlinkPath(requestedOut, { leaf: "file", allowMissing: true });
      await mkdir(path.dirname(requestedOut), { recursive: true });
      const outDir = await realpath(path.dirname(requestedOut));
      const absOut = path.join(outDir, path.basename(requestedOut));
      await assertNoSymlinkPath(requestedOut, { leaf: "file", allowMissing: true });
      await assertNoSymlinkPath(outDir, { leaf: "directory" });
      const dirIdentity = await lstat(outDir, { bigint: true });
      const tmpOut = path.join(outDir, `.pm-srczip-${randomUUID()}.zip`);
      let createdTemp = false;
      try {
        ac.signal.throwIfAborted();
        const fh = await open(tmpOut, "wx");
        createdTemp = true;
        try {
          await fh.writeFile(zipBuf);
          await fh.sync();
        } finally {
          await fh.close();
        }
        await assertNoSymlinkPath(outDir, { leaf: "directory" });
        await assertNoSymlinkPath(absOut, { leaf: "file", allowMissing: true });
        const currentDir = await lstat(outDir, { bigint: true });
        if (!currentDir.isDirectory() || currentDir.dev !== dirIdentity.dev || currentDir.ino !== dirIdentity.ino) {
          throw new Error("Source ZIP output directory changed during export");
        }
        await renameWithWindowsRetry(tmpOut, absOut, ac.signal);
      } catch (err) {
        if (createdTemp) await rm(tmpOut, { force: true }).catch(() => {});
        throw err;
      }
      return {
        outZipPath: absOut,
        fileCount: zipEntries.length,
        zipBytes: zipBuf.byteLength,
        sourceRev,
        revision: targetRevNum,
      };
    } finally {
      if (stagingCleanup) await stagingCleanup().catch(() => {});
      host.safeReleaseMaintenanceLease(ctx, lease.leaseId);
    }
  });
}
