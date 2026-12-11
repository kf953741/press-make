/**
 * Lightweight Main-process subpath export for `@pressmake/studio-host`.
 * Strictly excludes `StudioHost`, `@pressmake/engine-phaser-2d`, `esbuild`, and `playwright-core`
 * so Electron's packaged `app.asar` Main bundle NEVER carries unbundled build-tool imports!
 */
export * from "./env-sandbox.js";
export * from "./zip-export.js";
export * from "./single-file-export.js";
export * from "./credentials.js";
export * from "./rpc.js";
export * from "./engine-catalog.js";
export * from "./deploy/index.js";
export {
  PressMakeCloudApiError,
  PressMakeCloudClient,
  downloadAndVerifyRemixFile,
  exchangeDesktopAuthCode,
  fetchCloudCommunityFeed,
  fetchCloudRemixBundle,
  inspectAndValidateCoverFile,
  listMyReleases,
  logoutCloudSession,
  prepareAndScanCloudPublishManifest,
  publishArtifactToPressMakeCloud,
  recordCloudReleaseView,
  renderCloudPlayQrSvg,
  resolveCloudProject,
  resolvePressMakeCloudPortalOrigin,
  toggleCloudReleaseLike,
  unpublishRelease,
  updateRelease,
  verifySession,
} from "./deploy/pressmake-cloud.js";
export type {
  DownloadAndVerifyRemixFileParams,
  DownloadedRemixFile,
  FetchCloudCommunityFeedParams,
  FetchCloudRemixBundleParams,
  RecordCloudReleaseViewParams,
  ResolveCloudProjectParams,
  ToggleCloudReleaseLikeParams,
} from "./deploy/pressmake-cloud.js";
export type {
  PrepareSealedArtifactForCloudPublishRequest,
  PrepareSealedArtifactForCloudPublishResult,
} from "./rpc.js";
export * from "./export-targets/profiles.js";
export type { DraftPreviewSessionInfo, BuildDraftPreviewResult } from "./dev-preview.js";
export type {
  PreviewSessionInfo,
  RevisionDiffSummary,
  SequencedStudioEvent,
  StudioAssetWriteResult,
  StudioImageProcessResult,
  StudioInflateImageTo3DResult,
  StudioProcedural3DPropResult,
  StudioProceduralAudioResult,
  StudioProjectSnapshot,
  StudioRollbackResult,
} from "./host.js";
export { normalizeDeployedUrl } from "./host/share-publisher.js";
export {
  VerificationEnvironmentProfileSchema,
  type VerificationEnvironmentProfile,
  type VerificationMilestoneObservation,
  type VerificationObservedEvent,
} from "./verification/verification-contract.js";
export type { BrowserActionBinding } from "./verification/browser-verification-adapter.js";
export type {
  SharedBrowserVerificationTransport,
  SharedBrowserVerificationTransportRequest,
} from "./verification/desktop-browser-transport.js";
