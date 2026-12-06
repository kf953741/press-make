/**
 * Shared Desktop <-> Workbench IPC & Preload contract for PressMake Cloud Phase 1.
 *
 * Locking this interface inside `@pressmake/cloud-contract` enables Stage 2 zero-overlap
 * parallel work:
 * - Worker 2B implements the Electron Main/Preload/StudioHost side
 * - Worker 2C builds the Workbench UI modules against this exact typed bridge
 */

import type {
  CloudAuthProvider,
  CloudFeedSort,
  CloudFeedTimeRange,
  CloudReleaseStatus,
  CloudSupportedEngineId,
  CloudViewSource,
  CloudVisibility,
} from "./constants.js";
import type {
  CloudAccountQuotaSnapshot,
  CloudFeedResponse,
  CloudMyReleasesResponse,
  CloudPublishedRelease,
  CloudRecordViewResponse,
  CloudToggleLikeResponse,
  CloudUpdateReleaseRequest,
  CloudUserProfile,
} from "./api-contract.js";

export const CLOUD_IPC_CHANNELS = {
  getAuthStatus: "pressmake:cloud:getAuthStatus",
  beginBrowserLogin: "pressmake:cloud:beginBrowserLogin",
  completeDesktopLogin: "pressmake:cloud:completeDesktopLogin",
  logout: "pressmake:cloud:logout",
  publishRevision: "pressmake:cloud:publishRevision",
  cancelPublish: "pressmake:cloud:cancelPublish",
  listMyReleases: "pressmake:cloud:listMyReleases",
  listLocalReceipts: "pressmake:cloud:listLocalReceipts",
  updateRelease: "pressmake:cloud:updateRelease",
  unpublishRelease: "pressmake:cloud:unpublishRelease",
  publishProgressPush: "pressmake:cloud:publishProgress",
  // Phase 1.5 community gallery & engagement channels
  fetchFeed: "pressmake:cloud:fetchFeed",
  toggleLike: "pressmake:cloud:toggleLike",
  recordView: "pressmake:cloud:recordView",
  getPortalOrigin: "pressmake:cloud:getPortalOrigin",
} as const;

export type CloudUploadStage =
  | "preflight"
  | "scanning_secrets"
  | "creating_session"
  | "uploading_cover"
  | "uploading_files"
  | "committing"
  | "verifying"
  | "done"
  | "error"
  | "canceled";

export interface CloudUploadProgressEvent {
  readonly publishOpId: string;
  readonly projectId: string;
  readonly revision: number;
  readonly stage: CloudUploadStage;
  readonly completedFiles: number;
  readonly totalFiles: number;
  readonly uploadedBytes: number;
  readonly totalBytes: number;
  readonly currentFilePath?: string;
  readonly message?: string;
}

export interface CloudDesktopAuthStatus {
  readonly signedIn: boolean;
  readonly portalOrigin: string;
  readonly user: CloudUserProfile | null;
  readonly quotas: CloudAccountQuotaSnapshot | null;
  readonly expiresAt: string | null;
}

export interface CloudBeginBrowserLoginRequest {
  readonly provider: CloudAuthProvider;
  readonly portalOrigin?: string;
}

export interface CloudBeginBrowserLoginResult {
  readonly state: string;
  readonly authorizeUrl: string;
  /** True when Electron bound an ephemeral loopback callback listener (`127.0.0.1:<port>`). */
  readonly loopbackListening: boolean;
  readonly expiresAt: string;
}

export interface CloudCompleteDesktopLoginRequest {
  readonly code: string;
  readonly state: string;
}

export interface CloudDesktopPublishRequest {
  readonly publishOpId: string;
  readonly projectId: string;
  readonly projectSessionId?: string;
  readonly revision: number;
  readonly title: string;
  readonly description?: string;
  readonly tags?: readonly string[];
  readonly visibility: CloudVisibility;
  readonly includeCover?: boolean;
  readonly parentReleaseId?: string;
  readonly allowPreviewShare?: boolean;
}

export interface CloudLocalReleaseReceipt {
  readonly schemaVersion: 1;
  readonly releaseId: string;
  readonly portalOrigin: string;
  readonly playUrl: string;
  readonly sandboxOrigin: string;
  readonly coverUrl?: string;
  readonly visibility: CloudVisibility;
  readonly status: CloudReleaseStatus;
  readonly title: string;
  readonly description: string;
  readonly tags: readonly string[];
  readonly revision: number;
  readonly artifactDigestHex: string;
  readonly fileCount: number;
  readonly totalBytes: number;
  readonly publishedAt: string;
  readonly updatedAt: string;
  readonly qrSvg?: string;
}

export interface CloudDesktopPublishResult {
  readonly ok: true;
  readonly release: CloudPublishedRelease;
  readonly receipt: CloudLocalReleaseReceipt;
  readonly qrSvg?: string;
  readonly warnings: readonly string[];
}

export interface CloudListMyReleasesRequest {
  readonly cursor?: string;
  readonly limit?: number;
  readonly projectId?: string;
}

export interface CloudListLocalReceiptsRequest {
  readonly projectId: string;
  readonly projectSessionId?: string;
}

export interface CloudUpdateDesktopReleaseRequest {
  readonly releaseId: string;
  readonly patch: CloudUpdateReleaseRequest;
  readonly projectId?: string;
  readonly projectSessionId?: string;
}

export interface CloudUnpublishDesktopReleaseRequest {
  readonly releaseId: string;
  readonly projectId?: string;
  readonly projectSessionId?: string;
}

export interface CloudUnpublishDesktopReleaseResult {
  readonly ok: true;
  readonly releaseId: string;
  readonly cachePurged: boolean;
}

export interface CloudDesktopFetchFeedRequest {
  readonly sort?: CloudFeedSort;
  readonly range?: CloudFeedTimeRange;
  readonly q?: string;
  readonly mine?: boolean;
  readonly tag?: string;
  readonly engineId?: CloudSupportedEngineId;
  readonly cursor?: string;
  readonly limit?: number;
}

export interface CloudDesktopToggleLikeRequest {
  readonly releaseId: string;
  /** Desired like state (`true` -> `POST /api/v1/releases/:id/like`, `false` -> `DELETE`). */
  readonly liked: boolean;
}

export interface CloudDesktopRecordViewRequest {
  readonly releaseId: string;
  readonly source?: CloudViewSource;
  readonly sessionNonce?: string;
}

export interface CloudDesktopPortalOriginInfo {
  readonly portalOrigin: string;
  readonly sandboxHostPattern: string;
  readonly allowLocalhostHttp: boolean;
}

/**
 * Typed preload bridge subset exposed on `window.pressmakeDesktop` for PressMake Cloud
 * (Phase 1 + Phase 1.5 community gallery & engagement).
 * Phase 1.5 methods remain optional on this interface for strict Phase 1 backward compatibility;
 * use `PressMakeCloudDesktopBridgeComplete` where full Phase 1.5 implementation is enforced.
 */
export interface PressMakeCloudDesktopBridge {
  cloudGetAuthStatus(): Promise<CloudDesktopAuthStatus>;
  cloudBeginBrowserLogin(req: CloudBeginBrowserLoginRequest): Promise<CloudBeginBrowserLoginResult>;
  cloudCompleteDesktopLogin(req: CloudCompleteDesktopLoginRequest): Promise<CloudDesktopAuthStatus>;
  cloudLogout(): Promise<{ readonly ok: true }>;
  cloudPublishRevision(req: CloudDesktopPublishRequest): Promise<CloudDesktopPublishResult>;
  cloudCancelPublish(req: { readonly publishOpId: string }): Promise<{ readonly canceled: boolean }>;
  cloudListMyReleases(req?: CloudListMyReleasesRequest): Promise<CloudMyReleasesResponse>;
  cloudListLocalReceipts(
    req: CloudListLocalReceiptsRequest,
  ): Promise<readonly CloudLocalReleaseReceipt[]>;
  cloudUpdateRelease(req: CloudUpdateDesktopReleaseRequest): Promise<CloudPublishedRelease>;
  cloudUnpublishRelease(
    req: CloudUnpublishDesktopReleaseRequest,
  ): Promise<CloudUnpublishDesktopReleaseResult>;
  onCloudPublishProgress(callback: (event: CloudUploadProgressEvent) => void): () => void;

  // Phase 1.5 community gallery & engagement methods
  cloudFetchFeed?(req?: CloudDesktopFetchFeedRequest): Promise<CloudFeedResponse>;
  cloudToggleLike?(req: CloudDesktopToggleLikeRequest): Promise<CloudToggleLikeResponse>;
  cloudRecordView?(req: CloudDesktopRecordViewRequest): Promise<CloudRecordViewResponse>;
  cloudGetPortalOrigin?(): Promise<CloudDesktopPortalOriginInfo>;
}

/** Strict Phase 1.5 bridge contract requiring every Phase 1 + Phase 1.5 method. */
export type PressMakeCloudDesktopBridgeComplete = Required<PressMakeCloudDesktopBridge>;
