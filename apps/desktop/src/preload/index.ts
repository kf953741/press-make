import { contextBridge, ipcRenderer } from "electron";
import {
  CLOUD_IPC_CHANNELS,
  IPC_CHANNELS,
  type CloudRemixImportProgressEvent,
  type CloudUploadProgressEvent,
  type PressMakeCloudDesktopBridgePhase2Complete,
} from "../shared/ipc-contract.js";

/**
 * Hardened sandboxed preload bridge for Press Make Workbench (`pressmake://workbench`).
 * Exposes ONLY narrow typed IPC methods — zero Node APIs, zero raw `ipcRenderer`.
 * Main process additionally enforces `event.senderFrame === mainWindow.webContents.mainFrame`
 * and exact `pressmake://workbench` origin on every single channel.
 */
const api = {
  getDesktopInfo: () => ipcRenderer.invoke(IPC_CHANNELS.getDesktopInfo),
  getHostStatus: () => ipcRenderer.invoke(IPC_CHANNELS.getHostStatus),
  getProjectState: () => ipcRenderer.invoke(IPC_CHANNELS.getProjectState),
  createManagedProject: (req?: unknown) =>
    ipcRenderer.invoke(IPC_CHANNELS.createManagedProject, req ?? {}),
  createProjectAtAuthorizedDir: (req: unknown) =>
    ipcRenderer.invoke(IPC_CHANNELS.createProjectAtAuthorizedDir, req),
  openProject: (req: unknown) => ipcRenderer.invoke(IPC_CHANNELS.openProject, req),
  closeProject: () => ipcRenderer.invoke(IPC_CHANNELS.closeProject),
  ensureV1Bootstrapped: (req: unknown) =>
    ipcRenderer.invoke(IPC_CHANNELS.ensureV1Bootstrapped, req),
  startPreview: (req: unknown) => ipcRenderer.invoke(IPC_CHANNELS.startPreview, req),
  stopPreview: () => ipcRenderer.invoke(IPC_CHANNELS.stopPreview),
  startDraftPreview: (req: unknown) => ipcRenderer.invoke(IPC_CHANNELS.startDraftPreview, req),
  settleDraftPreview: (req: unknown) => ipcRenderer.invoke(IPC_CHANNELS.settleDraftPreview, req),
  stopDraftPreview: (req: unknown) => ipcRenderer.invoke(IPC_CHANNELS.stopDraftPreview, req),
  startLanPreview: (req: unknown) => ipcRenderer.invoke(IPC_CHANNELS.startLanPreview, req),
  stopLanPreview: () => ipcRenderer.invoke(IPC_CHANNELS.stopLanPreview),
  getLanPreviewStatus: () => ipcRenderer.invoke(IPC_CHANNELS.getLanPreviewStatus),
  submitTuningSave: (req: unknown) => ipcRenderer.invoke(IPC_CHANNELS.submitTuningSave, req),
  getCreatorSessionState: (req: unknown) =>
    ipcRenderer.invoke(IPC_CHANNELS.getCreatorSessionState, req),
  dispatchEditCommand: (req: unknown) => ipcRenderer.invoke(IPC_CHANNELS.dispatchEditCommand, req),
  ackStageRevision: (req: unknown) => ipcRenderer.invoke(IPC_CHANNELS.ackStageRevision, req),
  undoEditCommand: (req: unknown) => ipcRenderer.invoke(IPC_CHANNELS.undoEditCommand, req),
  redoEditCommand: (req: unknown) => ipcRenderer.invoke(IPC_CHANNELS.redoEditCommand, req),
  createCreatorCheckpoint: (req: unknown) =>
    ipcRenderer.invoke(IPC_CHANNELS.createCreatorCheckpoint, req),
  resolveDeclaredNaturalLanguageEdit: (req: unknown) =>
    ipcRenderer.invoke(IPC_CHANNELS.resolveDeclaredNaturalLanguageEdit, req),
  planFastFirstPlayable: (req: unknown) =>
    ipcRenderer.invoke(IPC_CHANNELS.planFastFirstPlayable, req),
  listArtRecipes: () => ipcRenderer.invoke(IPC_CHANNELS.listArtRecipes),
  applyArtRecipe: (req: unknown) => ipcRenderer.invoke(IPC_CHANNELS.applyArtRecipe, req),
  runFeelABReplay: (req: unknown) => ipcRenderer.invoke(IPC_CHANNELS.runFeelABReplay, req),
  getQualificationReport: (req: unknown) =>
    ipcRenderer.invoke(IPC_CHANNELS.getQualificationReport, req),
  listExportTargetsGrouped: (req?: unknown) =>
    ipcRenderer.invoke(IPC_CHANNELS.listExportTargetsGrouped, req),
  createStatefulShareBundle: (req: unknown) =>
    ipcRenderer.invoke(IPC_CHANNELS.createStatefulShareBundle, req),
  importShareFeedback: (req: unknown) =>
    ipcRenderer.invoke(IPC_CHANNELS.importShareFeedback, req),
  submitRollback: (req: unknown) => ipcRenderer.invoke(IPC_CHANNELS.submitRollback, req),
  importAndAdoptLocalAsset: (req: unknown) =>
    ipcRenderer.invoke(IPC_CHANNELS.importAndAdoptLocalAsset, req),
  adoptVerifiedAssetToSession: (req: unknown) =>
    ipcRenderer.invoke(IPC_CHANNELS.adoptVerifiedAssetToSession, req),
  submitAgentTurn: (req: unknown) => ipcRenderer.invoke(IPC_CHANNELS.submitAgentTurn, req),
  submitPlanTurn: (req: unknown) => ipcRenderer.invoke(IPC_CHANNELS.submitPlanTurn, req),
  enhancePrompt: (req: unknown) => ipcRenderer.invoke(IPC_CHANNELS.enhancePrompt, req),
  cancelEnhancePrompt: (req?: unknown) => ipcRenderer.invoke(IPC_CHANNELS.cancelEnhancePrompt, req),
  resetChatSession: (req: unknown) => ipcRenderer.invoke(IPC_CHANNELS.resetChatSession, req),
  compactChatSession: (req: unknown) => ipcRenderer.invoke(IPC_CHANNELS.compactChatSession, req),
  getChatHistory: (req: unknown) => ipcRenderer.invoke(IPC_CHANNELS.getChatHistory, req),
  generateAndAdoptAsset: (req: unknown) =>
    ipcRenderer.invoke(IPC_CHANNELS.generateAndAdoptAsset, req),
  produceUiSkin: (req: unknown) =>
    ipcRenderer.invoke(IPC_CHANNELS.produceUiSkin, req),
  generateTtsAsset: (req: unknown) => ipcRenderer.invoke(IPC_CHANNELS.generateTtsAsset, req),
  processWorkspaceImage: (req: unknown) =>
    ipcRenderer.invoke(IPC_CHANNELS.processWorkspaceImage, req),
  checkWorkspacePixelArt: (req: unknown) =>
    ipcRenderer.invoke(IPC_CHANNELS.checkWorkspacePixelArt, req),
  synthesizeProceduralAudio: (req: unknown) =>
    ipcRenderer.invoke(IPC_CHANNELS.synthesizeProceduralAudio, req),
  generateProcedural3DProp: (req: unknown) =>
    ipcRenderer.invoke(IPC_CHANNELS.generateProcedural3DProp, req),
  generateSfxAsset: (req: unknown) => ipcRenderer.invoke(IPC_CHANNELS.generateSfxAsset, req),
  generateMusicAsset: (req: unknown) => ipcRenderer.invoke(IPC_CHANNELS.generateMusicAsset, req),
  generateModel3dAsset: (req: unknown) => ipcRenderer.invoke(IPC_CHANNELS.generateModel3dAsset, req),
  resumeMediaOperation: (req: unknown) => ipcRenderer.invoke(IPC_CHANNELS.resumeMediaOperation, req),
  probeBlenderStatus: () => ipcRenderer.invoke(IPC_CHANNELS.probeBlenderStatus),
  convertBlendToGlb: (req: unknown) => ipcRenderer.invoke(IPC_CHANNELS.convertBlendToGlb, req),
  searchAssetLibrary: (req: unknown) => ipcRenderer.invoke(IPC_CHANNELS.searchAssetLibrary, req),
  importAssetToUserLibrary: (req: unknown) =>
    ipcRenderer.invoke(IPC_CHANNELS.importAssetToUserLibrary, req),
  useAssetFromLibrary: (req: unknown) => ipcRenderer.invoke(IPC_CHANNELS.useAssetFromLibrary, req),
  adoptInlineGeneratedImage: (req: unknown) =>
    ipcRenderer.invoke(IPC_CHANNELS.adoptInlineGeneratedImage, req),
  updateLockedRules: (req: unknown) => ipcRenderer.invoke(IPC_CHANNELS.updateLockedRules, req),
  updateArtDirection: (req: unknown) => ipcRenderer.invoke(IPC_CHANNELS.updateArtDirection, req),
  listProjectSkills: (req: unknown) => ipcRenderer.invoke(IPC_CHANNELS.listProjectSkills, req),
  saveProjectSkill: (req: unknown) => ipcRenderer.invoke(IPC_CHANNELS.saveProjectSkill, req),
  deleteProjectSkill: (req: unknown) => ipcRenderer.invoke(IPC_CHANNELS.deleteProjectSkill, req),
  cancelActiveTurn: (req?: unknown) => ipcRenderer.invoke(IPC_CHANNELS.cancelActiveTurn, req),
  runFullShipVerification: (req: unknown) =>
    ipcRenderer.invoke(IPC_CHANNELS.runFullShipVerification, req),
  getShareSummary: (req: unknown) => ipcRenderer.invoke(IPC_CHANNELS.getShareSummary, req),
  getRevisionEvidence: (req: unknown) => ipcRenderer.invoke(IPC_CHANNELS.getRevisionEvidence, req),
  getRevisionSummary: (req: unknown) => ipcRenderer.invoke(IPC_CHANNELS.getRevisionSummary, req),
  exportRevisionZip: (req: unknown) => ipcRenderer.invoke(IPC_CHANNELS.exportRevisionZip, req),
  exportSingleFileHtml: (req: unknown) =>
    ipcRenderer.invoke(IPC_CHANNELS.exportSingleFileHtml, req),
  exportSourceZip: (req: unknown) => ipcRenderer.invoke(IPC_CHANNELS.exportSourceZip, req),
  listExportTargetProfiles: () => ipcRenderer.invoke(IPC_CHANNELS.listExportTargetProfiles),
  exportTargetPackage: (req: unknown) =>
    ipcRenderer.invoke(IPC_CHANNELS.exportTargetPackage, req),
  publishProjectToCloud: (req: unknown) =>
    ipcRenderer.invoke(IPC_CHANNELS.publishProjectToCloud, req),
  cloudGetAuthStatus: () => ipcRenderer.invoke(CLOUD_IPC_CHANNELS.getAuthStatus),
  cloudBeginBrowserLogin: (req: unknown) =>
    ipcRenderer.invoke(CLOUD_IPC_CHANNELS.beginBrowserLogin, req),
  cloudCompleteDesktopLogin: (req: unknown) =>
    ipcRenderer.invoke(CLOUD_IPC_CHANNELS.completeDesktopLogin, req),
  cloudLogout: () => ipcRenderer.invoke(CLOUD_IPC_CHANNELS.logout),
  cloudPublishRevision: (req: unknown) =>
    ipcRenderer.invoke(CLOUD_IPC_CHANNELS.publishRevision, req),
  cloudCancelPublish: (req: unknown) =>
    ipcRenderer.invoke(CLOUD_IPC_CHANNELS.cancelPublish, req),
  cloudListMyReleases: (req?: unknown) =>
    ipcRenderer.invoke(CLOUD_IPC_CHANNELS.listMyReleases, req),
  cloudListLocalReceipts: (req: unknown) =>
    ipcRenderer.invoke(CLOUD_IPC_CHANNELS.listLocalReceipts, req),
  cloudUpdateRelease: (req: unknown) =>
    ipcRenderer.invoke(CLOUD_IPC_CHANNELS.updateRelease, req),
  cloudUnpublishRelease: (req: unknown) =>
    ipcRenderer.invoke(CLOUD_IPC_CHANNELS.unpublishRelease, req),
  onCloudPublishProgress: (callback: (event: CloudUploadProgressEvent) => void) => {
    const handler = (_event: Electron.IpcRendererEvent, payload: unknown) =>
      callback(payload as CloudUploadProgressEvent);
    ipcRenderer.on(CLOUD_IPC_CHANNELS.publishProgressPush, handler);
    return () => {
      ipcRenderer.removeListener(CLOUD_IPC_CHANNELS.publishProgressPush, handler);
    };
  },
  cloudFetchFeed: (req?: unknown) => ipcRenderer.invoke(CLOUD_IPC_CHANNELS.fetchFeed, req),
  cloudToggleLike: (req: unknown) => ipcRenderer.invoke(CLOUD_IPC_CHANNELS.toggleLike, req),
  cloudRecordView: (req: unknown) => ipcRenderer.invoke(CLOUD_IPC_CHANNELS.recordView, req),
  cloudGetPortalOrigin: () => ipcRenderer.invoke(CLOUD_IPC_CHANNELS.getPortalOrigin),
  cloudResolveProject: (req: unknown) => ipcRenderer.invoke(CLOUD_IPC_CHANNELS.resolveProject, req),
  cloudSaveCloudCover: (req: unknown) => ipcRenderer.invoke(CLOUD_IPC_CHANNELS.saveCloudCover, req),
  cloudFetchRemixBundle: (req: unknown) =>
    ipcRenderer.invoke(CLOUD_IPC_CHANNELS.fetchRemixBundle, req),
  cloudImportRemixProject: (req: unknown) =>
    ipcRenderer.invoke(CLOUD_IPC_CHANNELS.importRemixProject, req),
  cloudCancelRemixImport: (req: unknown) =>
    ipcRenderer.invoke(CLOUD_IPC_CHANNELS.cancelRemixImport, req),
  onCloudRemixProgress: (callback: (event: CloudRemixImportProgressEvent) => void) => {
    const handler = (_event: Electron.IpcRendererEvent, payload: unknown) =>
      callback(payload as CloudRemixImportProgressEvent);
    ipcRenderer.on(CLOUD_IPC_CHANNELS.remixProgressPush, handler);
    return () => {
      ipcRenderer.removeListener(CLOUD_IPC_CHANNELS.remixProgressPush, handler);
    };
  },
  checkGodotDesktopTemplates: (req: unknown) =>
    ipcRenderer.invoke(IPC_CHANNELS.checkGodotDesktopTemplates, req),
  exportGodotDesktop: (req: unknown) =>
    ipcRenderer.invoke(IPC_CHANNELS.exportGodotDesktop, req),
  getGameServicesConfig: (req: unknown) =>
    ipcRenderer.invoke(IPC_CHANNELS.getGameServicesConfig, req),
  setGameServicesOptIn: (req: unknown) =>
    ipcRenderer.invoke(IPC_CHANNELS.setGameServicesOptIn, req),
  listInstalledPlugins: (req?: unknown) =>
    ipcRenderer.invoke(IPC_CHANNELS.listInstalledPlugins, req),
  checkForAppUpdates: (req?: unknown) =>
    ipcRenderer.invoke(IPC_CHANNELS.checkForAppUpdates, req),
  saveProjectCover: (req: unknown) => ipcRenderer.invoke(IPC_CHANNELS.saveProjectCover, req),
  saveStageClip: (req: unknown) => ipcRenderer.invoke(IPC_CHANNELS.saveStageClip, req),
  exportDiagnosticsZip: (req: unknown) =>
    ipcRenderer.invoke(IPC_CHANNELS.exportDiagnosticsZip, req),
  duplicateProject: (req: unknown) => ipcRenderer.invoke(IPC_CHANNELS.duplicateProject, req),
  listWorkspaceFiles: (req: unknown) => ipcRenderer.invoke(IPC_CHANNELS.listWorkspaceFiles, req),
  readWorkspaceFile: (req: unknown) => ipcRenderer.invoke(IPC_CHANNELS.readWorkspaceFile, req),
  readWorkspaceMediaAsset: (req: unknown) =>
    ipcRenderer.invoke(IPC_CHANNELS.readWorkspaceMediaAsset, req),
  submitManualFileEdit: (req: unknown) =>
    ipcRenderer.invoke(IPC_CHANNELS.submitManualFileEdit, req),
  resolveExternalWorkspaceChanges: (req: unknown) =>
    ipcRenderer.invoke(IPC_CHANNELS.resolveExternalWorkspaceChanges, req),
  listManagedProjects: (req?: unknown) =>
    req === undefined
      ? ipcRenderer.invoke(IPC_CHANNELS.listManagedProjects)
      : ipcRenderer.invoke(IPC_CHANNELS.listManagedProjects, req),
  renameProject: (req: unknown) => ipcRenderer.invoke(IPC_CHANNELS.renameProject, req),
  deleteProject: (req: unknown) => ipcRenderer.invoke(IPC_CHANNELS.deleteProject, req),
  revealProjectInFolder: (req: unknown) =>
    ipcRenderer.invoke(IPC_CHANNELS.revealProjectInFolder, req),
  getProjectStorageStats: (req: unknown) =>
    ipcRenderer.invoke(IPC_CHANNELS.getProjectStorageStats, req),
  pruneProjectCache: (req: unknown) => ipcRenderer.invoke(IPC_CHANNELS.pruneProjectCache, req),
  listEngineCatalog: () => ipcRenderer.invoke(IPC_CHANNELS.listEngineCatalog),
  getEnginePlugins: () => ipcRenderer.invoke(IPC_CHANNELS.getEnginePlugins),
  setEnginePluginEnabled: (req: unknown) =>
    ipcRenderer.invoke(IPC_CHANNELS.setEnginePluginEnabled, req),
  getOnboardingCapabilities: () => ipcRenderer.invoke(IPC_CHANNELS.getOnboardingCapabilities),
  probeGodotStatus: (req?: unknown) => ipcRenderer.invoke(IPC_CHANNELS.probeGodotStatus, req),
  saveGodotPath: (req: unknown) => ipcRenderer.invoke(IPC_CHANNELS.saveGodotPath, req),
  pickGodotExecutable: () => ipcRenderer.invoke(IPC_CHANNELS.pickGodotExecutable),
  installGodotWebTemplates: (req?: unknown) =>
    ipcRenderer.invoke(IPC_CHANNELS.installGodotWebTemplates, req),
  getGodotTemplateInstallStatus: () =>
    ipcRenderer.invoke(IPC_CHANNELS.getGodotTemplateInstallStatus),
  cancelGodotTemplateInstall: () => ipcRenderer.invoke(IPC_CHANNELS.cancelGodotTemplateInstall),
  openProjectInGodot: (req: unknown) => ipcRenderer.invoke(IPC_CHANNELS.openProjectInGodot, req),
  setWindowTheme: (req: unknown) => ipcRenderer.invoke(IPC_CHANNELS.setWindowTheme, req),
  captureStageFrame: (req: unknown) => ipcRenderer.invoke(IPC_CHANNELS.captureStageFrame, req),
  startStageFrameCapture: (req: unknown) =>
    ipcRenderer.invoke(IPC_CHANNELS.startStageFrameCapture, req),
  stopStageFrameCapture: (req: unknown) =>
    ipcRenderer.invoke(IPC_CHANNELS.stopStageFrameCapture, req),
  ackStageFrameCapture: (req: unknown) =>
    ipcRenderer.invoke(IPC_CHANNELS.ackStageFrameCapture, req),
  updateStageFrameCaptureRect: (req: unknown) =>
    ipcRenderer.invoke(IPC_CHANNELS.updateStageFrameCaptureRect, req),
  copyTextToClipboard: (text: string) => ipcRenderer.invoke(IPC_CHANNELS.copyTextToClipboard, text),
  openExternalUrl: (req: unknown) => ipcRenderer.invoke(IPC_CHANNELS.openExternalUrl, req),
  notifyTurnFinished: (req: unknown) => ipcRenderer.invoke(IPC_CHANNELS.notifyTurnFinished, req),
  listConfiguredProviders: () => ipcRenderer.invoke(IPC_CHANNELS.listConfiguredProviders),
  listDeploySecrets: () => ipcRenderer.invoke(IPC_CHANNELS.listDeploySecrets),
  setDeploySecret: (req: unknown) => ipcRenderer.invoke(IPC_CHANNELS.setDeploySecret, req),
  deleteDeploySecret: (req: unknown) => ipcRenderer.invoke(IPC_CHANNELS.deleteDeploySecret, req),
  setProviderSecret: (req: unknown) => ipcRenderer.invoke(IPC_CHANNELS.setProviderSecret, req),
  deleteProviderSecret: (req: unknown) => ipcRenderer.invoke(IPC_CHANNELS.deleteProviderSecret, req),
  getAiSettings: () => ipcRenderer.invoke(IPC_CHANNELS.getAiSettings),
  saveAiSettings: (req: unknown) => ipcRenderer.invoke(IPC_CHANNELS.saveAiSettings, req),
  getByokPresets: () => ipcRenderer.invoke(IPC_CHANNELS.getByokPresets),
  listByokModels: (req?: unknown) => ipcRenderer.invoke(IPC_CHANNELS.listByokModels, req),
  testByokConnection: (req?: unknown) => ipcRenderer.invoke(IPC_CHANNELS.testByokConnection, req),
  probeCodexStatus: (req?: unknown) => ipcRenderer.invoke(IPC_CHANNELS.probeCodexStatus, req),
  probeClaudeCodeStatus: (req?: unknown) =>
    ipcRenderer.invoke(IPC_CHANNELS.probeClaudeCodeStatus, req),
  probeAcpAgentStatus: (req?: unknown) =>
    ipcRenderer.invoke(IPC_CHANNELS.probeAcpAgentStatus, req),
  getMediaCapabilities: () => ipcRenderer.invoke(IPC_CHANNELS.getMediaCapabilities),
  pickProjectDirectory: () => ipcRenderer.invoke(IPC_CHANNELS.pickProjectDirectory),
  pickLocalImage: () => ipcRenderer.invoke(IPC_CHANNELS.pickLocalImage),
  pickLocalAssetFile: (kind?: "model3d") => ipcRenderer.invoke(IPC_CHANNELS.pickLocalAssetFile, kind),
  pickExportZipPath: (defaultFileName?: string) =>
    ipcRenderer.invoke(IPC_CHANNELS.pickExportZipPath, defaultFileName),
  pickExportHtmlPath: (defaultFileName?: string) =>
    ipcRenderer.invoke(IPC_CHANNELS.pickExportHtmlPath, defaultFileName),
  pickExportClipPath: (defaultFileName?: string) =>
    ipcRenderer.invoke(IPC_CHANNELS.pickExportClipPath, defaultFileName),
  pickExportDiagnosticsPath: (defaultFileName?: string) =>
    ipcRenderer.invoke(IPC_CHANNELS.pickExportDiagnosticsPath, defaultFileName),
  onStudioEvent: (callback: (ev: unknown) => void) => {
    const handler = (_event: Electron.IpcRendererEvent, payload: unknown) => callback(payload);
    ipcRenderer.on(IPC_CHANNELS.studioEventPush, handler);
    return () => {
      ipcRenderer.removeListener(IPC_CHANNELS.studioEventPush, handler);
    };
  },
  onStageFrame: (callback: (frame: unknown) => void) => {
    const handler = (_event: Electron.IpcRendererEvent, payload: unknown) => callback(payload);
    ipcRenderer.on(IPC_CHANNELS.stageFramePush, handler);
    return () => {
      ipcRenderer.removeListener(IPC_CHANNELS.stageFramePush, handler);
    };
  },
  onMediaJobReady: (callback: (notice: unknown) => void) => {
    const handler = (_event: Electron.IpcRendererEvent, payload: unknown) => callback(payload);
    ipcRenderer.on(IPC_CHANNELS.mediaJobReadyPush, handler);
    return () => {
      ipcRenderer.removeListener(IPC_CHANNELS.mediaJobReadyPush, handler);
    };
  },
};

const _cloudBridgeCheck: PressMakeCloudDesktopBridgePhase2Complete = api;
void _cloudBridgeCheck;

contextBridge.exposeInMainWorld("pressmakeDesktop", Object.freeze(api));
