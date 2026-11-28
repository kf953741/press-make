import { lstat, mkdir, readFile, realpath } from "node:fs/promises";
import path from "node:path";
import { app, dialog, ipcMain, type BrowserWindow, type IpcMainInvokeEvent } from "electron";
import { z } from "zod";
import {
  CreateProjectRequestSchema,
  DeleteProviderSecretRequestSchema,
  EnsureV1BootstrappedRequestSchema,
  ExportRevisionZipRequestSchema,
  GetRevisionEvidenceRequestSchema,
  ImportLocalAssetRequestSchema,
  OpenProjectRequestSchema,
  SetProviderSecretRequestSchema,
  SubmitRollbackRequestSchema,
  SubmitTuningSaveRequestSchema,
  type PreviewSessionInfo,
  type SecretStore,
  type StudioProjectSnapshot,
} from "@pressmake/studio-host/main";
import {
  CreateManagedProjectRequestSchema,
  IPC_CHANNELS,
  StartDesktopPreviewRequestSchema,
  WORKBENCH_ORIGIN,
  isTrustedWorkbenchUrl,
  type DesktopInfo,
} from "../shared/ipc-contract.js";
import type { StudioWorkerBridge } from "./worker-bridge.js";

const OptionalFileNameSchema = z.string().trim().min(1).max(120).optional();

export interface DesktopIpcController {
  getActivePreviewOrigin(): string | null;
  authorizeProjectDir(dirPath: string): Promise<void>;
  authorizeImportFile(filePath: string): Promise<void>;
  authorizeExportPath(filePath: string): Promise<void>;
  dispose(): void;
}

function normalizePathKey(p: string): string {
  const resolved = path.resolve(p);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

/**
 * Resolves a path to its canonical realpath (or canonical nearest existing ancestor + remaining
 * segments for not-yet-created targets) so `/var/...` and `/private/var/...` on macOS (or Windows
 * drive casing differences) ALWAYS match consistently across Main authorization & Worker realpath!
 */
async function canonicalizePathForAuth(targetPath: string): Promise<string> {
  const abs = path.resolve(targetPath);
  try {
    return normalizePathKey(await realpath(abs));
  } catch {
    const tail: string[] = [];
    let cur = abs;
    while (true) {
      const parent = path.dirname(cur);
      if (parent === cur) {
        return normalizePathKey(abs);
      }
      tail.unshift(path.basename(cur));
      cur = parent;
      try {
        const realAncestor = await realpath(cur);
        return normalizePathKey(path.join(realAncestor, ...tail));
      } catch {
        // Keep walking up
      }
    }
  }
}

function isInsideCanonicalDir(canonicalParent: string, canonicalCandidate: string): boolean {
  if (canonicalParent === canonicalCandidate) return false;
  const rel = path.relative(canonicalParent, canonicalCandidate);
  return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel);
}

function sanitizeSlug(name: string): string {
  const slug = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40);
  return slug || "sunlit-cove";
}

async function assertSafeRegularFileInsideRoot(
  filePath: string,
  rootDir: string,
): Promise<string> {
  const canonicalRoot = await realpath(rootDir);
  const absTarget = path.resolve(filePath);
  const rel = path.relative(canonicalRoot, absTarget);
  if (rel === "" || rel.startsWith("..") || path.isAbsolute(rel)) {
    throw new Error(`Evidence file escapes project evidence directory: ${filePath}`);
  }
  let cur = canonicalRoot;
  for (const seg of rel.split(path.sep).filter(Boolean)) {
    cur = path.join(cur, seg);
    const segStat = await lstat(cur);
    if (segStat.isSymbolicLink()) {
      throw new Error(`Evidence file path traverses symlink/junction: ${cur}`);
    }
  }
  const st = await lstat(absTarget);
  if (st.isSymbolicLink() || !st.isFile()) {
    throw new Error(`Evidence target is not a regular file: ${filePath}`);
  }
  const canonicalTarget = await realpath(absTarget);
  const realRel = path.relative(canonicalRoot, canonicalTarget);
  if (realRel === "" || realRel.startsWith("..") || path.isAbsolute(realRel)) {
    throw new Error(`Evidence canonical target escapes evidence directory: ${filePath}`);
  }
  return canonicalTarget;
}

export function registerDesktopIpc(params: {
  mainWindow: BrowserWindow;
  worker: StudioWorkerBridge;
  secretStore: SecretStore;
  managedProjectsRoot: string;
  isPackaged: boolean;
  onPreviewOriginChanged?: (origin: string | null) => void;
}): DesktopIpcController {
  const authorizedProjectDirs = new Set<string>();
  const authorizedImportFiles = new Set<string>();
  const authorizedExportPaths = new Set<string>();
  let activePreviewOrigin: string | null = null;
  let activeWorkspaceDir: string | null = null;

  const getCanonicalManagedRoot = async (): Promise<string> => {
    await mkdir(params.managedProjectsRoot, { recursive: true });
    return canonicalizePathForAuth(params.managedProjectsRoot);
  };

  const setPreviewOrigin = (origin: string | null) => {
    activePreviewOrigin = origin;
    params.onPreviewOriginChanged?.(origin);
  };

  /**
   * Authoritative IPC boundary guard:
   * - Rejects EVERY call not originating from our main BrowserWindow's top-level mainFrame
   * - Rejects ALL cross-origin / game iframe / subframe calls!
   * - Enforces exact `pressmake://workbench` origin!
   */
  const assertTrustedTopLevelSender = (event: IpcMainInvokeEvent): void => {
    if (params.mainWindow.isDestroyed()) {
      throw new Error("Main window is unavailable");
    }
    if (event.sender !== params.mainWindow.webContents) {
      throw new Error("Rejected IPC call from unauthorized WebContents");
    }
    if (!event.senderFrame || event.senderFrame !== params.mainWindow.webContents.mainFrame) {
      throw new Error("Rejected IPC call from non-main subframe");
    }
    if (!isTrustedWorkbenchUrl(event.senderFrame.url)) {
      throw new Error(`Rejected IPC call from untrusted sender URL: ${event.senderFrame.url}`);
    }
  };

  const registeredChannels: string[] = [];
  const handle = (
    channel: string,
    fn: (event: IpcMainInvokeEvent, ...args: unknown[]) => Promise<unknown> | unknown,
  ) => {
    registeredChannels.push(channel);
    ipcMain.handle(channel, async (event, ...args) => {
      assertTrustedTopLevelSender(event);
      return fn(event, ...args);
    });
  };

  handle(IPC_CHANNELS.getDesktopInfo, async (): Promise<DesktopInfo> => ({
    appVersion: app.getVersion(),
    electronVersion: process.versions.electron || "unknown",
    chromiumVersion: process.versions.chrome || "unknown",
    nodeVersion: process.versions.node,
    platform: process.platform,
    arch: process.arch,
    isPackaged: params.isPackaged,
    workbenchOrigin: WORKBENCH_ORIGIN,
    managedProjectsRoot: params.managedProjectsRoot,
    encryptionAvailable: await params.secretStore.isEncryptionAvailable(),
  }));

  handle(IPC_CHANNELS.getHostStatus, async () => {
    const workerStatus = await params.worker.call<Record<string, unknown>>("getHostStatus");
    return {
      ...workerStatus,
      encryptionAvailable: await params.secretStore.isEncryptionAvailable(),
      configuredProviders: await params.secretStore.listConfiguredProviders(),
    };
  });

  handle(IPC_CHANNELS.getProjectState, () =>
    params.worker.call<StudioProjectSnapshot>("getProjectState"),
  );

  handle(IPC_CHANNELS.createManagedProject, async (_ev, rawReq) => {
    const req = CreateManagedProjectRequestSchema.parse(rawReq ?? {});
    const canonicalManagedRoot = await getCanonicalManagedRoot();
    const stamp = Date.now().toString(36);
    const targetDir = path.join(canonicalManagedRoot, `${sanitizeSlug(req.name)}-${stamp}`);
    authorizedProjectDirs.add(await canonicalizePathForAuth(targetDir));
    setPreviewOrigin(null);
    const snap = await params.worker.call<StudioProjectSnapshot>("createProject", {
      targetDir,
      name: req.name,
      skeletonId: req.skeletonId,
      autoBootstrapV1: req.autoBootstrapV1,
    });
    authorizedProjectDirs.add(await canonicalizePathForAuth(snap.workspaceDir));
    activeWorkspaceDir = snap.workspaceDir;
    return snap;
  });

  handle(IPC_CHANNELS.createProjectAtAuthorizedDir, async (_ev, rawReq) => {
    const req = CreateProjectRequestSchema.parse(rawReq);
    const canonicalTarget = await canonicalizePathForAuth(req.targetDir);
    const canonicalManagedRoot = await getCanonicalManagedRoot();
    if (
      !authorizedProjectDirs.has(canonicalTarget) &&
      !isInsideCanonicalDir(canonicalManagedRoot, canonicalTarget)
    ) {
      throw new Error("Target directory was not authorized via native picker");
    }
    setPreviewOrigin(null);
    const snap = await params.worker.call<StudioProjectSnapshot>("createProject", req);
    authorizedProjectDirs.add(await canonicalizePathForAuth(snap.workspaceDir));
    activeWorkspaceDir = snap.workspaceDir;
    return snap;
  });

  handle(IPC_CHANNELS.openProject, async (_ev, rawReq) => {
    const req = OpenProjectRequestSchema.parse(rawReq);
    const canonicalTarget = await canonicalizePathForAuth(req.projectDir);
    const canonicalManagedRoot = await getCanonicalManagedRoot();
    if (
      !authorizedProjectDirs.has(canonicalTarget) &&
      !isInsideCanonicalDir(canonicalManagedRoot, canonicalTarget)
    ) {
      throw new Error("Project directory was not authorized via native picker");
    }
    setPreviewOrigin(null);
    const snap = await params.worker.call<StudioProjectSnapshot>("openProject", req);
    authorizedProjectDirs.add(await canonicalizePathForAuth(snap.workspaceDir));
    activeWorkspaceDir = snap.workspaceDir;
    return snap;
  });

  handle(IPC_CHANNELS.closeProject, async () => {
    setPreviewOrigin(null);
    activeWorkspaceDir = null;
    return params.worker.call("closeProject");
  });

  handle(IPC_CHANNELS.ensureV1Bootstrapped, (_ev, rawReq) => {
    const req = EnsureV1BootstrappedRequestSchema.parse(rawReq);
    return params.worker.call("ensureV1Bootstrapped", req);
  });

  handle(IPC_CHANNELS.startPreview, async (_ev, rawReq) => {
    const req = StartDesktopPreviewRequestSchema.parse(rawReq);
    const info = await params.worker.call<PreviewSessionInfo>("startPreview", {
      ...req,
      frameAncestorsOrigin: WORKBENCH_ORIGIN,
    });
    setPreviewOrigin(info.origin);
    return info;
  });

  handle(IPC_CHANNELS.stopPreview, async () => {
    setPreviewOrigin(null);
    return params.worker.call("stopPreview");
  });

  handle(IPC_CHANNELS.submitTuningSave, (_ev, rawReq) => {
    const req = SubmitTuningSaveRequestSchema.parse(rawReq);
    return params.worker.call("submitTuningSave", req);
  });

  handle(IPC_CHANNELS.submitRollback, (_ev, rawReq) => {
    const req = SubmitRollbackRequestSchema.parse(rawReq);
    return params.worker.call("submitRollback", req);
  });

  handle(IPC_CHANNELS.importAndAdoptLocalAsset, async (_ev, rawReq) => {
    const req = ImportLocalAssetRequestSchema.parse(rawReq);
    const canonicalFile = await canonicalizePathForAuth(req.sourceFilePath);
    if (!authorizedImportFiles.has(canonicalFile)) {
      throw new Error("Asset file path was not authorized via native file picker");
    }
    return params.worker.call("importAndAdoptLocalAsset", req);
  });

  handle(IPC_CHANNELS.cancelActiveTurn, () => params.worker.call("cancelActiveTurn"));

  handle(IPC_CHANNELS.getRevisionEvidence, async (_ev, rawReq) => {
    const req = GetRevisionEvidenceRequestSchema.parse(rawReq);
    const res = await params.worker.call<{
      revision: unknown;
      evidence: unknown;
      resolvedFramePaths: string[];
    }>("getRevisionEvidence", req);

    const workspaceDir =
      activeWorkspaceDir ??
      ((await params.worker.call<{ activeWorkspaceDir: string | null }>("getHostStatus"))
        .activeWorkspaceDir);
    const evidenceRoot = workspaceDir
      ? path.join(workspaceDir, ".pressmake", "cas", "evidence")
      : null;

    // Convert verified regular non-symlink frame PNGs into bounded data URLs in Main
    // so Renderer never reads `file://` and Main never follows symlinks outside evidenceRoot!
    const frames: Array<{ name: string; dataUrl: string }> = [];
    for (const framePath of res.resolvedFramePaths.slice(0, 12)) {
      if (!evidenceRoot) break;
      try {
        const safePath = await assertSafeRegularFileInsideRoot(framePath, evidenceRoot);
        const st = await lstat(safePath);
        if (!st.isFile() || st.size > 4 * 1024 * 1024) continue;
        const buf = await readFile(safePath);
        frames.push({
          name: path.basename(safePath),
          dataUrl: `data:image/png;base64,${buf.toString("base64")}`,
        });
      } catch {
        // skip unreadable or non-conforming frame
      }
    }
    return {
      revision: res.revision,
      evidence: res.evidence,
      frames,
    };
  });

  handle(IPC_CHANNELS.exportRevisionZip, async (_ev, rawReq) => {
    const req = ExportRevisionZipRequestSchema.parse(rawReq);
    const canonicalOut = await canonicalizePathForAuth(req.outZipPath);
    if (!authorizedExportPaths.has(canonicalOut)) {
      throw new Error("Export ZIP path was not authorized via native save picker");
    }
    return params.worker.call("exportRevisionZip", req);
  });

  handle(IPC_CHANNELS.listConfiguredProviders, () => params.secretStore.listConfiguredProviders());

  handle(IPC_CHANNELS.setProviderSecret, async (_ev, rawReq) => {
    const req = SetProviderSecretRequestSchema.parse(rawReq);
    await params.secretStore.setSecret(req.providerId, req.secret);
    return { configuredProviders: await params.secretStore.listConfiguredProviders() };
  });

  handle(IPC_CHANNELS.deleteProviderSecret, async (_ev, rawReq) => {
    const req = DeleteProviderSecretRequestSchema.parse(rawReq);
    await params.secretStore.deleteSecret(req.providerId);
    return { configuredProviders: await params.secretStore.listConfiguredProviders() };
  });

  handle(IPC_CHANNELS.pickProjectDirectory, async () => {
    const result = await dialog.showOpenDialog(params.mainWindow, {
      title: "Select Press Make Project Folder",
      properties: ["openDirectory", "createDirectory"],
    });
    if (result.canceled || result.filePaths.length === 0) {
      return { canceled: true as const };
    }
    const chosen = path.resolve(result.filePaths[0]!);
    authorizedProjectDirs.add(await canonicalizePathForAuth(chosen));
    return { canceled: false as const, path: chosen };
  });

  handle(IPC_CHANNELS.pickLocalImage, async () => {
    const result = await dialog.showOpenDialog(params.mainWindow, {
      title: "Import Local Artwork Image",
      properties: ["openFile"],
      filters: [{ name: "Images", extensions: ["png", "jpg", "jpeg", "webp"] }],
    });
    if (result.canceled || result.filePaths.length === 0) {
      return { canceled: true as const };
    }
    const chosen = path.resolve(result.filePaths[0]!);
    authorizedImportFiles.add(await canonicalizePathForAuth(chosen));
    return { canceled: false as const, path: chosen };
  });

  handle(IPC_CHANNELS.pickExportZipPath, async (_ev, rawDefaultName) => {
    const defaultName = OptionalFileNameSchema.parse(rawDefaultName) ?? "pressmake-game.zip";
    const result = await dialog.showSaveDialog(params.mainWindow, {
      title: "Export HTML5 ZIP (itch.io ready)",
      defaultPath: defaultName.endsWith(".zip") ? defaultName : `${defaultName}.zip`,
      filters: [{ name: "HTML5 ZIP Archive", extensions: ["zip"] }],
    });
    if (result.canceled || !result.filePath) {
      return { canceled: true as const };
    }
    const chosen = path.resolve(result.filePath);
    authorizedExportPaths.add(await canonicalizePathForAuth(chosen));
    return { canceled: false as const, path: chosen };
  });

  const unsubscribeEvents = params.worker.onEvent((ev) => {
    if (!params.mainWindow.isDestroyed()) {
      params.mainWindow.webContents.send(IPC_CHANNELS.studioEventPush, ev);
    }
  });

  return {
    getActivePreviewOrigin: () => activePreviewOrigin,
    authorizeProjectDir: async (dirPath) => {
      authorizedProjectDirs.add(await canonicalizePathForAuth(dirPath));
    },
    authorizeImportFile: async (filePath) => {
      authorizedImportFiles.add(await canonicalizePathForAuth(filePath));
    },
    authorizeExportPath: async (filePath) => {
      authorizedExportPaths.add(await canonicalizePathForAuth(filePath));
    },
    dispose: () => {
      unsubscribeEvents();
      for (const ch of registeredChannels) {
        ipcMain.removeHandler(ch);
      }
    },
  };
}
