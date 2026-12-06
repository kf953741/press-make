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
  CloudReleaseStatus,
  CloudVisibility,
} from "./constants.js";
import type {
  CloudAccountQuotaSnapshot,
  CloudMyReleasesResponse,
  CloudPublishedRelease,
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

/**
 * Typed preload bridge subset exposed on `window.pressmakeDesktop` for PressMake Cloud Phase 1.
 * Worker 2B implements these methods in `apps/desktop/src/preload/index.ts` and `main/ipc.ts`;
 * Worker 2C consumes them cleanly in `apps/workbench/src/cloud-publish/*`.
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
}
