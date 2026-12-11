import { createHash, timingSafeEqual } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";
import type { BrowserWindow, IpcMainInvokeEvent } from "electron";
import { assertNoSymlinkPath } from "@pressmake/core";
import {
  CLOUD_ENV_VARS,
  CLOUD_IPC_CHANNELS,
  CLOUD_RELEASE_STATUS_VALUES,
  CLOUD_VISIBILITY_VALUES,
  isValidProjectSlug,
  isValidReleaseId,
  resolveDesktopCloudOriginConfigFromEnv,
  type CloudDesktopFetchFeedRequest,
  type CloudDesktopImportRemixProjectResult,
  type CloudDesktopPortalOriginInfo,
  type CloudDesktopPublishResult,
  type CloudDesktopSaveCoverResult,
  type CloudFeedResponse,
  type CloudLocalReleaseReceipt,
  type CloudMyReleasesResponse,
  type CloudProjectResolveResponse,
  type CloudPublishedRelease,
  type CloudRecordViewResponse,
  type CloudReleaseStatus,
  type CloudRemixBundleManifest,
  type CloudRemixImportProgressEvent,
  type CloudToggleLikeResponse,
  type CloudUnpublishDesktopReleaseResult,
  type CloudUploadProgressEvent,
  type CloudVisibility,
} from "@pressmake/cloud-contract";
import { canonicalizeCloudQrUrl } from "@pressmake/cloud-contract/share-qr";
import {
  PressMakeCloudApiError,
  fetchCloudCommunityFeed,
  fetchCloudRemixBundle,
  listMyReleases,
  publishArtifactToPressMakeCloud,
  recordCloudReleaseView,
  redactSecrets,
  renderCloudPlayQrSvg,
  resolveCloudProject,
  resolvePressMakeCloudPortalOrigin,
  toggleCloudReleaseLike,
  unpublishRelease,
  updateRelease,
  type PrepareSealedArtifactForCloudPublishResult,
  type SecretStore,
  type StudioProjectSnapshot,
} from "@pressmake/studio-host/main";
import {
  CloudBeginBrowserLoginRequestSchema,
  CloudCancelPublishRequestSchema,
  CloudCancelRemixImportRequestSchema,
  CloudCompleteDesktopLoginRequestSchema,
  CloudDesktopPublishRequestSchema,
  CloudFetchFeedRequestSchema,
  CloudFetchRemixBundleRequestSchema,
  CloudGetPortalOriginRequestSchema,
  CloudImportRemixProjectRequestSchema,
  CloudListLocalReceiptsRequestSchema,
  CloudListMyReleasesRequestSchema,
  CloudRecordViewRequestSchema,
  CloudResolveProjectRequestSchema,
  CloudSaveCloudCoverRequestSchema,
  CloudToggleLikeRequestSchema,
  CloudUnpublishDesktopReleaseRequestSchema,
  CloudUpdateDesktopReleaseRequestSchema,
} from "../shared/ipc-contract.js";
import { CloudAuthManager } from "./cloud-auth-manager.js";
import { saveProjectCloudCoverAtomic } from "./cloud-cover-ops.js";
import { importCloudRemixProject, readWorkspaceRemixAttribution } from "./cloud-remix-import.js";
import { writeFileAtomicBytes } from "./diagnostics.js";
import type { RecentProjectRecord } from "./recent-projects.js";
import type { StudioWorkerBridge } from "./worker-bridge.js";

export const CLOUD_RELEASES_RECEIPTS_FILENAME = "cloud-releases.json" as const;
const MAX_LOCAL_CLOUD_RECEIPTS = 64;

const VALID_VISIBILITY_SET = new Set<string>(CLOUD_VISIBILITY_VALUES);
const VALID_STATUS_SET = new Set<string>(CLOUD_RELEASE_STATUS_VALUES);
const SHA256_HEX_RE = /^[0-9a-f]{64}$/i;
const IDEMPOTENCY_KEY_RE = /^[A-Za-z0-9._:-]{16,128}$/;

function resolvePublishIdempotencyKey(publishOpId: string): string {
  const trimmed = publishOpId.trim();
  if (IDEMPOTENCY_KEY_RE.test(trimmed)) {
    return trimmed;
  }
  return `pm-pub-${createHash("sha256").update(trimmed).digest("hex").slice(0, 32)}`;
}

function formatSafeCloudIpcError(
  err: unknown,
  secrets: readonly (string | undefined)[],
): Error {
  const rawMessage = err instanceof Error ? err.message : String(err);
  const safeMessage = redactSecrets(rawMessage, secrets);
  if (err instanceof PressMakeCloudApiError && !safeMessage.startsWith(`[${err.code}]`)) {
    return new Error(`[${err.code}] ${safeMessage}`);
  }
  return new Error(safeMessage);
}

export interface ValidatedCloudQrBinding {
  readonly canonicalUrl: string;
  readonly qrSvg: string;
}

export interface CloudPublishQrFieldsResult {
  readonly playQr?: ValidatedCloudQrBinding;
  readonly projectQr?: ValidatedCloudQrBinding;
  readonly warnings: readonly string[];
}

/**
 * Generates strictly URL-bound `(canonicalUrl, qrSvg)` pairs for a cloud publish result.
 * NEVER falls back from `projectUrl` (`/p/<slug>`) to `playUrl` (`/g/<releaseId>`).
 */
export function buildValidatedCloudQrFields(params: {
  readonly playUrl: string;
  readonly projectUrl?: string;
  readonly secrets?: readonly (string | undefined)[];
  readonly renderQrSvg?: (url: string) => string;
}): CloudPublishQrFieldsResult {
  const render = params.renderQrSvg ?? renderCloudPlayQrSvg;
  const secrets = params.secrets ?? [];
  const warnings: string[] = [];

  let playQr: ValidatedCloudQrBinding | undefined;
  try {
    const canonicalPlayUrl = canonicalizeCloudQrUrl(params.playUrl);
    const svg = render(canonicalPlayUrl);
    if (typeof svg === "string" && svg.trim().startsWith("<svg")) {
      playQr = { canonicalUrl: canonicalPlayUrl, qrSvg: svg };
    } else {
      warnings.push("Release published, but QR code generation returned invalid SVG");
    }
  } catch (err) {
    warnings.push(
      `Release published, but QR code generation failed: ${redactSecrets(String(err), secrets)}`,
    );
  }

  let projectQr: ValidatedCloudQrBinding | undefined;
  if (params.projectUrl) {
    try {
      const canonicalProjectUrl = canonicalizeCloudQrUrl(params.projectUrl);
      const svg = render(canonicalProjectUrl);
      const isDistinctWhenUrlsDiffer =
        !playQr || canonicalProjectUrl === playQr.canonicalUrl || svg !== playQr.qrSvg;
      if (typeof svg === "string" && svg.trim().startsWith("<svg") && isDistinctWhenUrlsDiffer) {
        projectQr = { canonicalUrl: canonicalProjectUrl, qrSvg: svg };
      } else {
        warnings.push("Release published, but stable project QR code validation failed");
      }
    } catch (err) {
      warnings.push(
        `Release published, but stable project QR code generation failed: ${redactSecrets(String(err), secrets)}`,
      );
    }
  }

  return {
    ...(playQr ? { playQr } : {}),
    ...(projectQr ? { projectQr } : {}),
    warnings,
  };
}

function isValidIsoTimestamp(raw: unknown): raw is string {
  if (typeof raw !== "string" || !raw.trim()) return false;
  const ms = Date.parse(raw);
  return Number.isFinite(ms);
}

function normalizeStoredReceipt(raw: unknown): CloudLocalReleaseReceipt | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const rec = raw as Record<string, unknown>;
  if (
    rec.schemaVersion !== 1 ||
    typeof rec.releaseId !== "string" ||
    !isValidReleaseId(rec.releaseId) ||
    typeof rec.portalOrigin !== "string" ||
    !rec.portalOrigin.trim() ||
    typeof rec.playUrl !== "string" ||
    !rec.playUrl.trim() ||
    typeof rec.sandboxOrigin !== "string" ||
    !rec.sandboxOrigin.trim() ||
    typeof rec.visibility !== "string" ||
    !VALID_VISIBILITY_SET.has(rec.visibility) ||
    typeof rec.status !== "string" ||
    !VALID_STATUS_SET.has(rec.status) ||
    typeof rec.title !== "string" ||
    !rec.title.trim() ||
    typeof rec.description !== "string" ||
    !Array.isArray(rec.tags) ||
    !rec.tags.every((t) => typeof t === "string") ||
    typeof rec.revision !== "number" ||
    !Number.isInteger(rec.revision) ||
    rec.revision <= 0 ||
    typeof rec.artifactDigestHex !== "string" ||
    !SHA256_HEX_RE.test(rec.artifactDigestHex) ||
    typeof rec.fileCount !== "number" ||
    !Number.isInteger(rec.fileCount) ||
    rec.fileCount <= 0 ||
    typeof rec.totalBytes !== "number" ||
    !Number.isSafeInteger(rec.totalBytes) ||
    rec.totalBytes <= 0 ||
    !isValidIsoTimestamp(rec.publishedAt) ||
    !isValidIsoTimestamp(rec.updatedAt)
  ) {
    return null;
  }

  return {
    schemaVersion: 1,
    releaseId: rec.releaseId,
    portalOrigin: rec.portalOrigin,
    playUrl: rec.playUrl,
    sandboxOrigin: rec.sandboxOrigin,
    ...(typeof rec.coverUrl === "string" && rec.coverUrl.trim() ? { coverUrl: rec.coverUrl } : {}),
    visibility: rec.visibility as CloudVisibility,
    status: rec.status as CloudReleaseStatus,
    title: rec.title,
    description: rec.description,
    tags: [...rec.tags],
    revision: rec.revision,
    artifactDigestHex: rec.artifactDigestHex.toLowerCase(),
    fileCount: rec.fileCount,
    totalBytes: rec.totalBytes,
    publishedAt: rec.publishedAt,
    updatedAt: rec.updatedAt,
    ...(typeof rec.qrSvg === "string" && rec.qrSvg.trim() ? { qrSvg: rec.qrSvg } : {}),
    ...(typeof rec.projectSlug === "string" && isValidProjectSlug(rec.projectSlug)
      ? { projectSlug: rec.projectSlug }
      : {}),
    ...(typeof rec.projectUrl === "string" && rec.projectUrl.trim()
      ? { projectUrl: rec.projectUrl }
      : {}),
    ...(typeof rec.previousReleaseId === "string" && isValidReleaseId(rec.previousReleaseId)
      ? { previousReleaseId: rec.previousReleaseId }
      : {}),
    ...(typeof rec.allowRemix === "boolean" ? { allowRemix: rec.allowRemix } : {}),
    ...(typeof rec.remixedFromReleaseId === "string" && isValidReleaseId(rec.remixedFromReleaseId)
      ? { remixedFromReleaseId: rec.remixedFromReleaseId }
      : {}),
    ...(typeof rec.remixedFromTitle === "string" && rec.remixedFromTitle.trim()
      ? { remixedFromTitle: rec.remixedFromTitle }
      : {}),
    ...(typeof rec.remixedFromAuthorHandle === "string" && rec.remixedFromAuthorHandle.trim()
      ? { remixedFromAuthorHandle: rec.remixedFromAuthorHandle }
      : {}),
  };
}

function sortReceiptsNewestFirst(receipts: readonly CloudLocalReleaseReceipt[]): CloudLocalReleaseReceipt[] {
  return [...receipts].sort((a, b) => {
    const cmp = b.publishedAt.localeCompare(a.publishedAt);
    if (cmp !== 0) return cmp;
    return b.releaseId.localeCompare(a.releaseId);
  });
}

export async function readCloudLocalReleaseReceipts(
  workspaceDir: string,
): Promise<readonly CloudLocalReleaseReceipt[]> {
  const metaDir = path.join(workspaceDir, ".pressmake");
  const receiptsPath = path.join(metaDir, CLOUD_RELEASES_RECEIPTS_FILENAME);
  try {
    await assertNoSymlinkPath(metaDir, { leaf: "directory" });
    await assertNoSymlinkPath(receiptsPath, { leaf: "file" });
    const raw = await readFile(receiptsPath, "utf8");
    const parsed = JSON.parse(raw) as { schemaVersion?: unknown; receipts?: unknown } | null;
    if (parsed?.schemaVersion !== 1 || !Array.isArray(parsed.receipts)) {
      return [];
    }
    const normalized: CloudLocalReleaseReceipt[] = [];
    for (const item of parsed.receipts) {
      const valid = normalizeStoredReceipt(item);
      if (valid) normalized.push(valid);
    }
    return sortReceiptsNewestFirst(normalized);
  } catch {
    return [];
  }
}

export interface RegisterCloudPublishIpcParams {
  readonly mainWindow: BrowserWindow;
  readonly worker: StudioWorkerBridge;
  readonly cloudSecretStore: SecretStore;
  readonly handle: (
    channel: string,
    fn: (event: IpcMainInvokeEvent, ...args: unknown[]) => Promise<unknown> | unknown,
  ) => void;
  readonly getActiveProject: () => StudioProjectSnapshot | null;
  readonly setActiveProject: (snapshot: StudioProjectSnapshot) => void;
  readonly currentSessionFor: (req: {
    projectId: string;
    projectSessionId?: string | undefined;
  }) => string;
  readonly managedProjectsRoot?: string;
  readonly recentProjects?: { readonly record: (entry: RecentProjectRecord) => Promise<void> };
  readonly authorizeProjectDir?: (dirPath: string) => Promise<void>;
  readonly driveHelperPath?: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly fetchImpl?: typeof fetch;
  readonly openExternal?: (url: string) => Promise<void>;
  readonly authManager?: CloudAuthManager;
}

export interface CloudPublishIpcController {
  readonly authManager: CloudAuthManager;
  getActiveTokenForRedaction(): Promise<string | null>;
  dispose(): void;
}

export function registerCloudPublishIpc(
  params: RegisterCloudPublishIpcParams,
): CloudPublishIpcController {
  const authManager =
    params.authManager ??
    new CloudAuthManager({
      secretStore: params.cloudSecretStore,
      ...(params.env ? { env: params.env } : {}),
      ...(params.fetchImpl ? { fetchImpl: params.fetchImpl } : {}),
      ...(params.openExternal ? { openExternal: params.openExternal } : {}),
    });

  const activePublishes = new Map<string, AbortController>();
  const activeRemixImports = new Map<string, AbortController>();
  let receiptWriteChain: Promise<void> = Promise.resolve();

  const mutateLocalReceipts = async (
    workspaceDir: string,
    updater: (existing: readonly CloudLocalReleaseReceipt[]) => readonly CloudLocalReleaseReceipt[] | null,
  ): Promise<void> => {
    const task = receiptWriteChain.then(async () => {
      const metaDir = path.join(workspaceDir, ".pressmake");
      const receiptsPath = path.join(metaDir, CLOUD_RELEASES_RECEIPTS_FILENAME);
      await assertNoSymlinkPath(metaDir, { leaf: "directory", allowMissing: true });
      await assertNoSymlinkPath(receiptsPath, { leaf: "file", allowMissing: true });
      const existing = await readCloudLocalReleaseReceipts(workspaceDir);
      const next = updater(existing);
      if (!next) return;
      const bounded = sortReceiptsNewestFirst(next).slice(0, MAX_LOCAL_CLOUD_RECEIPTS);
      await writeFileAtomicBytes(
        receiptsPath,
        Buffer.from(`${JSON.stringify({ schemaVersion: 1, receipts: bounded }, null, 2)}\n`, "utf8"),
        {
          syncParentDir: true,
          ...(params.driveHelperPath ? { driveHelperPath: params.driveHelperPath } : {}),
        },
      );
    });
    receiptWriteChain = task.then(
      () => undefined,
      () => undefined,
    );
    await task;
  };

  const pushProgress = (event: CloudUploadProgressEvent): void => {
    if (!params.mainWindow.isDestroyed()) {
      params.mainWindow.webContents.send(CLOUD_IPC_CHANNELS.publishProgressPush, event);
    }
  };

  const pushRemixProgress = (event: CloudRemixImportProgressEvent): void => {
    if (!params.mainWindow.isDestroyed()) {
      params.mainWindow.webContents.send(CLOUD_IPC_CHANNELS.remixProgressPush, event);
    }
  };

  const resolveSyncWorkspaceDir = (req: {
    readonly projectId?: string;
    readonly projectSessionId?: string;
  }): string | null => {
    const active = params.getActiveProject();
    if (req.projectId && req.projectSessionId) {
      params.currentSessionFor({
        projectId: req.projectId,
        projectSessionId: req.projectSessionId,
      });
      return params.getActiveProject()?.workspaceDir ?? null;
    }
    if (req.projectId) {
      return active && active.project.projectId === req.projectId ? active.workspaceDir : null;
    }
    return active?.workspaceDir ?? null;
  };

  params.handle(CLOUD_IPC_CHANNELS.getAuthStatus, async () => authManager.getAuthStatus());

  params.handle(CLOUD_IPC_CHANNELS.beginBrowserLogin, async (_ev, rawReq) => {
    const req = CloudBeginBrowserLoginRequestSchema.parse(rawReq);
    if (req.portalOrigin !== undefined && authManager.getConfiguredPortalOrigin(req.portalOrigin) !== authManager.getConfiguredPortalOrigin()) {
      throw new Error("Cloud sign-in origin must match the configured portal");
    }
    return authManager.beginBrowserLogin({ provider: req.provider });
  });

  params.handle(CLOUD_IPC_CHANNELS.completeDesktopLogin, async (_ev, rawReq) => {
    const req = CloudCompleteDesktopLoginRequestSchema.parse(rawReq);
    return authManager.completeDesktopLogin(req);
  });

  params.handle(CLOUD_IPC_CHANNELS.logout, async () => authManager.logout());

  params.handle(
    CLOUD_IPC_CHANNELS.publishRevision,
    async (_ev, rawReq): Promise<CloudDesktopPublishResult> => {
      const req = CloudDesktopPublishRequestSchema.parse(rawReq);
      const projectSessionId = params.currentSessionFor(req);
      const activeProject = params.getActiveProject();
      if (!activeProject) {
        throw new Error("No active Press Make project");
      }
      const targetWorkspaceDir = activeProject.workspaceDir;

      if (activePublishes.has(req.publishOpId)) {
        throw new Error(`Publish operation "${req.publishOpId}" is already in progress`);
      }

      const ac = new AbortController();
      activePublishes.set(req.publishOpId, ac);
      const secrets: string[] = [];
      let delegatedToClient = false;

      try {
        const creds = await authManager.getActiveCredentials();
        ac.signal.throwIfAborted();
        params.currentSessionFor(req);
        if (!creds) {
          throw new Error("请先登录 PressMake Cloud 账号后再发布 (Sign in to PressMake Cloud first)");
        }
        secrets.push(creds.accessToken);
        if (req.expectedCloudAuthorId && creds.user.id !== req.expectedCloudAuthorId) {
          throw new Error("[UNAUTHORIZED] 登录账号已切换，请刷新后再发布");
        }
        pushProgress({
          publishOpId: req.publishOpId,
          projectId: req.projectId,
          revision: req.revision,
          stage: "preflight",
          completedFiles: 0,
          totalFiles: 0,
          uploadedBytes: 0,
          totalBytes: 0,
          message: "Verifying sealed artifact and publish gates",
        });

        const prepared = await params.worker.call<PrepareSealedArtifactForCloudPublishResult>(
          "prepareSealedArtifactForCloudPublish",
          {
            projectId: req.projectId,
            projectSessionId,
            revision: req.revision,
            publication: req.allowPreviewShare === true ? "preview" : "public",
          },
        );

        params.currentSessionFor({ projectId: req.projectId, projectSessionId });
        ac.signal.throwIfAborted();

        const preparedDigestHex =
          typeof prepared.artifactDigestHex === "string"
            ? prepared.artifactDigestHex.toLowerCase()
            : "";
        if (
          prepared.projectId !== req.projectId ||
          prepared.revision !== req.revision ||
          !SHA256_HEX_RE.test(preparedDigestHex)
        ) {
          throw new Error(
            `[ARTIFACT_DIGEST_MISMATCH] Host verified artifact metadata does not match requested target (project=${req.projectId}, revision=v${req.revision})`,
          );
        }
        if (req.expectedArtifactDigestHex !== undefined) {
          const expectedDigestHex = req.expectedArtifactDigestHex.toLowerCase();
          if (!timingSafeEqual(Buffer.from(expectedDigestHex, "hex"), Buffer.from(preparedDigestHex, "hex"))) {
            throw new Error(
              `[ARTIFACT_DIGEST_MISMATCH] Sealed artifact digest for v${req.revision} changed before upload (expected ${expectedDigestHex.slice(0, 12)}, host verified ${preparedDigestHex.slice(0, 12)})`,
            );
          }
        }

        const { allowLocalhostHttp } = resolvePressMakeCloudPortalOrigin({
          portalOrigin: creds.portalOrigin,
        });
        let remixedFromReleaseId = req.remixedFromReleaseId;
        if (!remixedFromReleaseId) {
          const attribution = await readWorkspaceRemixAttribution(targetWorkspaceDir, {
            portalOrigin: creds.portalOrigin,
            allowLocalhostHttp,
          });
          if (attribution) {
            remixedFromReleaseId = attribution.remixedFromReleaseId;
          }
        }

        const currentCreds = await authManager.getActiveCredentials();
        params.currentSessionFor(req);
        ac.signal.throwIfAborted();
        if (!currentCreds || currentCreds.user.id !== creds.user.id ||
            currentCreds.portalOrigin !== creds.portalOrigin || currentCreds.accessToken !== creds.accessToken) {
          throw new Error("[UNAUTHORIZED] 登录账号已切换，请刷新后再发布");
        }

        delegatedToClient = true;
        const published = await publishArtifactToPressMakeCloud({
          portalOrigin: creds.portalOrigin,
          accessToken: creds.accessToken,
          expectedAuthorId: creds.user.id,
          publishOpId: req.publishOpId,
          projectId: req.projectId,
          revision: req.revision,
          filesDir: prepared.filesDir,
          engineId: prepared.engineId,
          servingProfile: prepared.servingProfile,
          entry: prepared.entry,
          artifactDigestHex: preparedDigestHex,
          expectedFiles: prepared.files,
          metadata: {
            title: req.title,
            description: req.description ?? "",
            tags: req.tags ?? [],
            visibility: req.visibility,
            ...(req.parentReleaseId ? { parentReleaseId: req.parentReleaseId } : {}),
            projectKey: req.projectId,
            revisionNumber: req.revision,
            idempotencyKey: resolvePublishIdempotencyKey(req.publishOpId),
            ...(req.projectSlug !== undefined ? { projectSlug: req.projectSlug } : {}),
            ...(req.expectedLatestReleaseId !== undefined
              ? { expectedLatestReleaseId: req.expectedLatestReleaseId }
              : {}),
            ...(req.allowRemix !== undefined ? { allowRemix: req.allowRemix } : {}),
            ...(remixedFromReleaseId !== undefined ? { remixedFromReleaseId } : {}),
          },
          ...(req.includeCover !== false && prepared.coverImagePath
            ? { coverImagePath: prepared.coverImagePath }
            : {}),
          ...(req.expectedLatestReleaseId === undefined ? { expectProjectAbsent: true } : {}),
          signal: ac.signal,
          ...(params.fetchImpl ? { fetchImpl: params.fetchImpl } : {}),
          onProgress: pushProgress,
        });

        const projectUrl = published.release.projectUrl?.trim() || undefined;
        const qrFields = buildValidatedCloudQrFields({
          playUrl: published.release.playUrl,
          ...(projectUrl ? { projectUrl } : {}),
          secrets,
        });
        const warnings = [...published.warnings, ...qrFields.warnings];
        const qrSvg = qrFields.playQr?.qrSvg;
        const projectQrSvg = qrFields.projectQr?.qrSvg;

        const receipt: CloudLocalReleaseReceipt = {
          schemaVersion: 1,
          releaseId: published.release.releaseId,
          portalOrigin: creds.portalOrigin,
          playUrl: published.release.playUrl,
          sandboxOrigin: published.release.sandboxOrigin,
          ...(published.release.coverUrl ? { coverUrl: published.release.coverUrl } : {}),
          visibility: published.release.visibility,
          status: published.release.status,
          title: published.release.title,
          description: published.release.description,
          tags: [...published.release.tags],
          revision: req.revision,
          artifactDigestHex: preparedDigestHex,
          fileCount: published.release.fileCount,
          totalBytes: published.release.totalBytes,
          publishedAt: published.release.publishedAt,
          updatedAt: published.release.updatedAt,
          ...(qrSvg ? { qrSvg } : {}),
          ...(published.release.projectSlug ? { projectSlug: published.release.projectSlug } : {}),
          ...(projectUrl ? { projectUrl } : {}),
          ...(published.release.previousReleaseId
            ? { previousReleaseId: published.release.previousReleaseId }
            : {}),
          ...(published.release.allowRemix !== undefined
            ? { allowRemix: published.release.allowRemix }
            : {}),
          ...(published.release.remixedFromReleaseId
            ? { remixedFromReleaseId: published.release.remixedFromReleaseId }
            : {}),
          ...(published.release.remixedFromTitle
            ? { remixedFromTitle: published.release.remixedFromTitle }
            : {}),
          ...(published.release.remixedFromAuthorHandle
            ? { remixedFromAuthorHandle: published.release.remixedFromAuthorHandle }
            : {}),
        };

        try {
          await mutateLocalReceipts(targetWorkspaceDir, (existing) => [
            receipt,
            ...existing.filter((item) => item.releaseId !== receipt.releaseId),
          ]);
        } catch (err) {
          warnings.push(
            `Release published, but local cloud receipt could not be saved: ${redactSecrets(String(err), secrets)}`,
          );
        }

        if (
          !req.allowPreviewShare &&
          params.getActiveProject()?.projectSessionId === projectSessionId
        ) {
          try {
            const updatedSnapshot = await params.worker.call<StudioProjectSnapshot>(
              "markRevisionPublished",
              {
                projectId: req.projectId,
                projectSessionId,
                revision: req.revision,
                expectedDigestHex: preparedDigestHex,
              },
            );
            if (params.getActiveProject()?.projectSessionId === updatedSnapshot.projectSessionId) {
              params.setActiveProject(updatedSnapshot);
            }
          } catch (err) {
            warnings.push(
              `Release published, but local published revision status could not be updated: ${redactSecrets(String(err), secrets)}`,
            );
          }
        }

        authManager.invalidateAuthStatusCache();

        return {
          ok: true,
          release: published.release,
          receipt,
          ...(qrSvg ? { qrSvg } : {}),
          ...(projectUrl ? { projectUrl } : {}),
          ...(projectQrSvg ? { projectQrSvg } : {}),
          warnings,
        };
      } catch (err) {
        const safeErr = formatSafeCloudIpcError(err, secrets);
        if (!delegatedToClient) {
          pushProgress({
            publishOpId: req.publishOpId,
            projectId: req.projectId,
            revision: req.revision,
            stage: ac.signal.aborted ? "canceled" : "error",
            completedFiles: 0,
            totalFiles: 0,
            uploadedBytes: 0,
            totalBytes: 0,
            message: ac.signal.aborted ? "Publish canceled" : safeErr.message,
          });
        }
        throw safeErr;
      } finally {
        activePublishes.delete(req.publishOpId);
      }
    },
  );

  params.handle(CLOUD_IPC_CHANNELS.cancelPublish, (_ev, rawReq) => {
    const req = CloudCancelPublishRequestSchema.parse(rawReq);
    const controller = activePublishes.get(req.publishOpId);
    if (!controller) {
      return { canceled: false };
    }
    controller.abort(new Error("Publish canceled by user"));
    return { canceled: true };
  });

  params.handle(
    CLOUD_IPC_CHANNELS.listMyReleases,
    async (_ev, rawReq): Promise<CloudMyReleasesResponse> => {
      const req = CloudListMyReleasesRequestSchema.parse(rawReq);
      const creds = await authManager.getActiveCredentials();
      if (!creds) {
        throw new Error("请先登录 PressMake Cloud 账号 (Sign in to PressMake Cloud first)");
      }
      return listMyReleases({
        portalOrigin: creds.portalOrigin,
        accessToken: creds.accessToken,
        ...(req?.cursor ? { cursor: req.cursor } : {}),
        ...(req?.limit !== undefined ? { limit: req.limit } : {}),
        ...(req?.projectId ? { projectKey: req.projectId } : {}),
        ...(params.fetchImpl ? { fetchImpl: params.fetchImpl } : {}),
      });
    },
  );

  params.handle(
    CLOUD_IPC_CHANNELS.listLocalReceipts,
    async (_ev, rawReq): Promise<readonly CloudLocalReleaseReceipt[]> => {
      const req = CloudListLocalReceiptsRequestSchema.parse(rawReq);
      params.currentSessionFor(req);
      const active = params.getActiveProject();
      if (!active) return [];
      return readCloudLocalReleaseReceipts(active.workspaceDir);
    },
  );

  params.handle(
    CLOUD_IPC_CHANNELS.updateRelease,
    async (_ev, rawReq): Promise<CloudPublishedRelease> => {
      const req = CloudUpdateDesktopReleaseRequestSchema.parse(rawReq);
      const targetWorkspaceDir = resolveSyncWorkspaceDir({
        ...(req.projectId !== undefined ? { projectId: req.projectId } : {}),
        ...(req.projectSessionId !== undefined ? { projectSessionId: req.projectSessionId } : {}),
      });
      const creds = await authManager.getActiveCredentials();
      if (!creds) {
        throw new Error("请先登录 PressMake Cloud 账号 (Sign in to PressMake Cloud first)");
      }

      const patch = {
        ...(req.patch.visibility !== undefined ? { visibility: req.patch.visibility } : {}),
        ...(req.patch.title !== undefined ? { title: req.patch.title } : {}),
        ...(req.patch.description !== undefined ? { description: req.patch.description } : {}),
        ...(req.patch.tags !== undefined ? { tags: req.patch.tags } : {}),
        ...(req.patch.allowRemix !== undefined ? { allowRemix: req.patch.allowRemix } : {}),
      };

      const updated = await updateRelease({
        portalOrigin: creds.portalOrigin,
        accessToken: creds.accessToken,
        releaseId: req.releaseId,
        patch,
        ...(params.fetchImpl ? { fetchImpl: params.fetchImpl } : {}),
      });

      if (targetWorkspaceDir) {
        await mutateLocalReceipts(targetWorkspaceDir, (existing) => {
          const idx = existing.findIndex((item) => item.releaseId === updated.releaseId);
          if (idx < 0) return null;
          const prev = existing[idx]!;
          const nextReceipt: CloudLocalReleaseReceipt = {
            ...prev,
            visibility: updated.visibility,
            status: updated.status,
            title: updated.title,
            description: updated.description,
            tags: [...updated.tags],
            updatedAt: updated.updatedAt,
            ...(updated.coverUrl ? { coverUrl: updated.coverUrl } : {}),
            ...(updated.allowRemix !== undefined ? { allowRemix: updated.allowRemix } : {}),
          };
          return existing.map((item, i) => (i === idx ? nextReceipt : item));
        }).catch(() => {});
      }

      return updated;
    },
  );

  params.handle(
    CLOUD_IPC_CHANNELS.unpublishRelease,
    async (_ev, rawReq): Promise<CloudUnpublishDesktopReleaseResult> => {
      const req = CloudUnpublishDesktopReleaseRequestSchema.parse(rawReq);
      const targetWorkspaceDir = resolveSyncWorkspaceDir({
        ...(req.projectId !== undefined ? { projectId: req.projectId } : {}),
        ...(req.projectSessionId !== undefined ? { projectSessionId: req.projectSessionId } : {}),
      });
      const creds = await authManager.getActiveCredentials();
      if (!creds) {
        throw new Error("请先登录 PressMake Cloud 账号 (Sign in to PressMake Cloud first)");
      }

      const unpublished = await unpublishRelease({
        portalOrigin: creds.portalOrigin,
        accessToken: creds.accessToken,
        releaseId: req.releaseId,
        ...(params.fetchImpl ? { fetchImpl: params.fetchImpl } : {}),
      });

      if (targetWorkspaceDir) {
        const nowIso = new Date().toISOString();
        await mutateLocalReceipts(targetWorkspaceDir, (existing) => {
          const idx = existing.findIndex((item) => item.releaseId === req.releaseId);
          if (idx < 0) return null;
          const prev = existing[idx]!;
          const nextReceipt: CloudLocalReleaseReceipt = {
            ...prev,
            status: unpublished.status,
            updatedAt: nowIso,
          };
          return existing.map((item, i) => (i === idx ? nextReceipt : item));
        }).catch(() => {});
      }

      authManager.invalidateAuthStatusCache();

      return {
        ok: true,
        releaseId: unpublished.releaseId,
        cachePurged: unpublished.cachePurged,
      };
    },
  );

  params.handle(
    CLOUD_IPC_CHANNELS.fetchFeed,
    async (_ev, rawReq): Promise<CloudFeedResponse> => {
      const req = CloudFetchFeedRequestSchema.parse(rawReq);
      const portalOrigin = authManager.getConfiguredPortalOrigin();
      const creds = await authManager.getActiveCredentials();
      if (req?.mine && !creds) {
        throw new Error(
          "请先登录 PressMake Cloud 账号后再查看「我的游戏」 (Sign in to PressMake Cloud to view your games)",
        );
      }
      const secrets = [creds?.accessToken];
      const query: CloudDesktopFetchFeedRequest = {
        ...(req?.sort !== undefined ? { sort: req.sort } : {}),
        ...(req?.range !== undefined ? { range: req.range } : {}),
        ...(req?.q !== undefined && req.q.length > 0 ? { q: req.q } : {}),
        ...(req?.mine !== undefined ? { mine: req.mine } : {}),
        ...(req?.tag !== undefined && req.tag.length > 0 ? { tag: req.tag } : {}),
        ...(req?.engineId !== undefined ? { engineId: req.engineId } : {}),
        ...(req?.cursor !== undefined ? { cursor: req.cursor } : {}),
        ...(req?.limit !== undefined ? { limit: req.limit } : {}),
      };
      try {
        return await fetchCloudCommunityFeed({
          portalOrigin: creds?.portalOrigin ?? portalOrigin,
          ...(creds?.accessToken ? { accessToken: creds.accessToken } : {}),
          query,
          ...(params.fetchImpl ? { fetchImpl: params.fetchImpl } : {}),
        });
      } catch (err) {
        const safeMessage = redactSecrets(err instanceof Error ? err.message : String(err), secrets);
        throw new Error(safeMessage);
      }
    },
  );

  params.handle(
    CLOUD_IPC_CHANNELS.toggleLike,
    async (_ev, rawReq): Promise<CloudToggleLikeResponse> => {
      const req = CloudToggleLikeRequestSchema.parse(rawReq);
      const creds = await authManager.getActiveCredentials();
      if (!creds) {
        throw new Error(
          "请先登录 PressMake Cloud 账号后再点赞 (Sign in to PressMake Cloud to like games)",
        );
      }
      const secrets = [creds.accessToken];
      try {
        return await toggleCloudReleaseLike({
          portalOrigin: creds.portalOrigin,
          accessToken: creds.accessToken,
          releaseId: req.releaseId,
          liked: req.liked,
          ...(params.fetchImpl ? { fetchImpl: params.fetchImpl } : {}),
        });
      } catch (err) {
        const safeMessage = redactSecrets(err instanceof Error ? err.message : String(err), secrets);
        throw new Error(safeMessage);
      }
    },
  );

  params.handle(
    CLOUD_IPC_CHANNELS.recordView,
    async (_ev, rawReq): Promise<CloudRecordViewResponse> => {
      const req = CloudRecordViewRequestSchema.parse(rawReq);
      const portalOrigin = authManager.getConfiguredPortalOrigin();
      const creds = await authManager.getActiveCredentials();
      const secrets = [creds?.accessToken];
      try {
        return await recordCloudReleaseView({
          portalOrigin: creds?.portalOrigin ?? portalOrigin,
          ...(creds?.accessToken ? { accessToken: creds.accessToken } : {}),
          releaseId: req.releaseId,
          source: req.source ?? "desktop_embed",
          ...(req.sessionNonce !== undefined ? { sessionNonce: req.sessionNonce } : {}),
          ...(params.fetchImpl ? { fetchImpl: params.fetchImpl } : {}),
        });
      } catch (err) {
        const safeMessage = redactSecrets(err instanceof Error ? err.message : String(err), secrets);
        throw new Error(safeMessage);
      }
    },
  );

  let cachedPortalOriginCacheKey: string | null = null;
  let cachedPortalOriginInfo: CloudDesktopPortalOriginInfo | null = null;

  params.handle(
    CLOUD_IPC_CHANNELS.getPortalOrigin,
    async (_ev, rawReq): Promise<CloudDesktopPortalOriginInfo> => {
      CloudGetPortalOriginRequestSchema.parse(rawReq);
      const baseEnv = params.env ?? process.env;
      const configuredPortalOrigin = authManager.getConfiguredPortalOrigin();
      const cacheKey = `${configuredPortalOrigin}|${baseEnv[CLOUD_ENV_VARS.sandboxHostPattern] ?? ""}`;
      if (cachedPortalOriginInfo && cachedPortalOriginCacheKey === cacheKey) {
        return cachedPortalOriginInfo;
      }
      const resolved = resolveDesktopCloudOriginConfigFromEnv({
        ...baseEnv,
        [CLOUD_ENV_VARS.desktopPortalOriginOverride]: configuredPortalOrigin,
      });
      cachedPortalOriginCacheKey = cacheKey;
      cachedPortalOriginInfo = {
        portalOrigin: resolved.portalOrigin,
        sandboxHostPattern: resolved.sandboxHostPattern,
        allowLocalhostHttp: resolved.allowLocalhostHttp,
      };
      return cachedPortalOriginInfo;
    },
  );

  params.handle(
    CLOUD_IPC_CHANNELS.resolveProject,
    async (_ev, rawReq): Promise<CloudProjectResolveResponse> => {
      const req = CloudResolveProjectRequestSchema.parse(rawReq);
      const portalOrigin = authManager.getConfiguredPortalOrigin();
      const creds = await authManager.getActiveCredentials();
      const secrets = [creds?.accessToken];
      try {
        return await resolveCloudProject({
          portalOrigin: creds?.portalOrigin ?? portalOrigin,
          slug: req.slug,
          ...(creds?.accessToken ? { accessToken: creds.accessToken } : {}),
          ...(params.fetchImpl ? { fetchImpl: params.fetchImpl } : {}),
        });
      } catch (err) {
        throw formatSafeCloudIpcError(err, secrets);
      }
    },
  );

  params.handle(
    CLOUD_IPC_CHANNELS.saveCloudCover,
    async (_ev, rawReq): Promise<CloudDesktopSaveCoverResult> => {
      const req = CloudSaveCloudCoverRequestSchema.parse(rawReq);
      const projectSessionId = params.currentSessionFor(req);
      const targetProject = params.getActiveProject();
      if (!targetProject) {
        throw new Error("No active Press Make project");
      }
      try {
        return await saveProjectCloudCoverAtomic({
          workspaceDir: targetProject.workspaceDir,
          imageDataUrl: req.imageDataUrl,
          ...(req.captureMode !== undefined ? { captureMode: req.captureMode } : {}),
          ...(params.driveHelperPath ? { driveHelperPath: params.driveHelperPath } : {}),
          verifyActiveWorkspace: () => {
            params.currentSessionFor({ projectId: req.projectId, projectSessionId });
            if (params.getActiveProject()?.workspaceDir !== targetProject.workspaceDir) {
              throw new Error("Active project changed while saving cloud cover");
            }
          },
        });
      } catch (err) {
        throw formatSafeCloudIpcError(err, []);
      }
    },
  );

  params.handle(
    CLOUD_IPC_CHANNELS.fetchRemixBundle,
    async (_ev, rawReq): Promise<CloudRemixBundleManifest> => {
      const req = CloudFetchRemixBundleRequestSchema.parse(rawReq);
      const portalOrigin = authManager.getConfiguredPortalOrigin();
      const creds = await authManager.getActiveCredentials();
      const secrets = [creds?.accessToken];
      try {
        return await fetchCloudRemixBundle({
          portalOrigin: creds?.portalOrigin ?? portalOrigin,
          releaseId: req.releaseId,
          ...(creds?.accessToken ? { accessToken: creds.accessToken } : {}),
          ...(params.fetchImpl ? { fetchImpl: params.fetchImpl } : {}),
        });
      } catch (err) {
        throw formatSafeCloudIpcError(err, secrets);
      }
    },
  );

  params.handle(
    CLOUD_IPC_CHANNELS.importRemixProject,
    async (_ev, rawReq): Promise<CloudDesktopImportRemixProjectResult> => {
      const req = CloudImportRemixProjectRequestSchema.parse(rawReq);
      if (!params.managedProjectsRoot) {
        throw new Error("Managed projects root is not configured for Remix import");
      }
      if (activeRemixImports.has(req.remixOpId)) {
        throw new Error(`Remix import operation "${req.remixOpId}" is already in progress`);
      }
      const ac = new AbortController();
      activeRemixImports.set(req.remixOpId, ac);
      let accessToken: string | undefined;
      try {
        const portalOrigin = authManager.getConfiguredPortalOrigin();
        const creds = await authManager.getActiveCredentials();
        accessToken = creds?.accessToken;
        return await importCloudRemixProject({
          remixOpId: req.remixOpId,
          releaseId: req.releaseId,
          ...(req.projectName !== undefined ? { projectName: req.projectName } : {}),
          portalOrigin: creds?.portalOrigin ?? portalOrigin,
          ...(creds?.accessToken ? { accessToken: creds.accessToken } : {}),
          managedProjectsRoot: params.managedProjectsRoot,
          ...(params.driveHelperPath ? { driveHelperPath: params.driveHelperPath } : {}),
          ...(params.recentProjects ? { recentProjects: params.recentProjects } : {}),
          ...(params.authorizeProjectDir
            ? { authorizeProjectDir: params.authorizeProjectDir }
            : {}),
          ...(params.fetchImpl ? { fetchImpl: params.fetchImpl } : {}),
          signal: ac.signal,
          onProgress: pushRemixProgress,
        });
      } catch (err) {
        throw formatSafeCloudIpcError(err, [accessToken]);
      } finally {
        activeRemixImports.delete(req.remixOpId);
      }
    },
  );

  params.handle(CLOUD_IPC_CHANNELS.cancelRemixImport, (_ev, rawReq) => {
    const req = CloudCancelRemixImportRequestSchema.parse(rawReq);
    const controller = activeRemixImports.get(req.remixOpId);
    controller?.abort();
    return { canceled: controller !== undefined };
  });

  return {
    authManager,
    getActiveTokenForRedaction: () => authManager.getActiveTokenForRedaction(),
    dispose: () => {
      for (const controller of activePublishes.values()) {
        controller.abort(new Error("Desktop application shutting down"));
      }
      activePublishes.clear();
      for (const controller of activeRemixImports.values()) {
        controller.abort(new Error("Desktop application shutting down"));
      }
      activeRemixImports.clear();
      authManager.dispose();
    },
  };
}
