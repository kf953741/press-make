import { z } from "zod";
import type {
  BuiltArtifact,
  PlaytestEvidence,
  PlaytestProfile,
} from "@pressmake/protocol";
import type { SequencedStudioEvent } from "@pressmake/studio-host";

export const WORKBENCH_SCHEME = "pressmake" as const;
export const WORKBENCH_HOST = "workbench" as const;
export const WORKBENCH_ORIGIN = "pressmake://workbench" as const;

/**
 * Node's WHATWG `new URL("pressmake://workbench/...").origin` returns `"null"` for custom
 * schemes even when Chromium treats the scheme as `standard: true`. Always verify custom
 * workbench URLs by strict protocol + host + empty port/credentials!
 */
export function isTrustedWorkbenchUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    return (
      parsed.protocol === `${WORKBENCH_SCHEME}:` &&
      parsed.hostname === WORKBENCH_HOST &&
      parsed.port === "" &&
      parsed.username === "" &&
      parsed.password === ""
    );
  } catch {
    return false;
  }
}

export const IPC_CHANNELS = {
  getDesktopInfo: "pressmake:getDesktopInfo",
  getHostStatus: "pressmake:getHostStatus",
  getProjectState: "pressmake:getProjectState",
  createManagedProject: "pressmake:createManagedProject",
  createProjectAtAuthorizedDir: "pressmake:createProjectAtAuthorizedDir",
  openProject: "pressmake:openProject",
  closeProject: "pressmake:closeProject",
  ensureV1Bootstrapped: "pressmake:ensureV1Bootstrapped",
  startPreview: "pressmake:startPreview",
  stopPreview: "pressmake:stopPreview",
  submitTuningSave: "pressmake:submitTuningSave",
  submitRollback: "pressmake:submitRollback",
  importAndAdoptLocalAsset: "pressmake:importAndAdoptLocalAsset",
  cancelActiveTurn: "pressmake:cancelActiveTurn",
  getRevisionEvidence: "pressmake:getRevisionEvidence",
  exportRevisionZip: "pressmake:exportRevisionZip",
  listConfiguredProviders: "pressmake:listConfiguredProviders",
  setProviderSecret: "pressmake:setProviderSecret",
  deleteProviderSecret: "pressmake:deleteProviderSecret",
  pickProjectDirectory: "pressmake:dialog:pickProjectDirectory",
  pickLocalImage: "pressmake:dialog:pickLocalImage",
  pickExportZipPath: "pressmake:dialog:pickExportZipPath",
  studioEventPush: "pressmake:event",
} as const;

export const CreateManagedProjectRequestSchema = z
  .object({
    name: z.string().trim().min(1).max(80).default("Sunlit Cove"),
    skeletonId: z.string().trim().min(1).max(64).default("sunlit-cove"),
    autoBootstrapV1: z.boolean().default(true),
  })
  .strict();
export type CreateManagedProjectRequest = z.infer<typeof CreateManagedProjectRequestSchema>;

export const StartDesktopPreviewRequestSchema = z
  .object({
    projectId: z.string().min(1).max(128),
    projectSessionId: z.string().uuid().optional(),
    revision: z.number().int().positive().optional(),
    seed: z.number().int().optional(),
    sceneId: z.string().min(1).max(128).optional(),
  })
  .strict();
export type StartDesktopPreviewRequest = z.infer<typeof StartDesktopPreviewRequestSchema>;

export interface WorkerEnvAudit {
  hasLeakedVars: boolean;
  leakedKeys: string[];
  sqliteNativeWorking: boolean;
  sqliteDiskJournalMode: string | null;
  nodeVersion: string;
  platform: NodeJS.Platform;
  arch: string;
}

export interface DesktopInfo {
  appVersion: string;
  electronVersion: string;
  chromiumVersion: string;
  nodeVersion: string;
  platform: NodeJS.Platform;
  arch: string;
  isPackaged: boolean;
  workbenchOrigin: string;
  managedProjectsRoot: string;
  encryptionAvailable: boolean;
}

export interface MainToWorkerRpcRequest {
  type: "rpc_request";
  id: string;
  method:
    | "getHostStatus"
    | "createProject"
    | "openProject"
    | "closeProject"
    | "ensureV1Bootstrapped"
    | "getProjectState"
    | "startPreview"
    | "stopPreview"
    | "submitTuningSave"
    | "submitRollback"
    | "importAndAdoptLocalAsset"
    | "cancelActiveTurn"
    | "getRevisionEvidence"
    | "exportRevisionZip"
    | "auditEnvironment";
  params?: unknown;
}

export interface MainToWorkerPlaytestResult {
  type: "playtest_result";
  runId: string;
  ok: true;
  evidence: PlaytestEvidence;
}

export interface MainToWorkerPlaytestError {
  type: "playtest_error";
  runId: string;
  ok: false;
  name: string;
  message: string;
}

export type MainToWorkerMessage =
  | MainToWorkerRpcRequest
  | MainToWorkerPlaytestResult
  | MainToWorkerPlaytestError;

export interface WorkerToMainRpcResponse {
  type: "rpc_response";
  id: string;
  ok: boolean;
  result?: unknown;
  error?: { name: string; message: string; code?: string };
}

export interface WorkerToMainEventPush {
  type: "studio_event";
  payload: SequencedStudioEvent;
}

export interface WorkerToMainPlaytestRun {
  type: "run_playtest";
  runId: string;
  turnToken?: string;
  params: {
    artifact: BuiltArtifact;
    profile: PlaytestProfile;
    seed: number;
    startSceneId: string;
    evidenceOutputDir: string;
    evidenceBaseDir?: string;
  };
}

export interface WorkerToMainPlaytestCancel {
  type: "cancel_playtest";
  runId: string;
}

export interface WorkerToMainReady {
  type: "worker_ready";
  pid: number;
}

export type WorkerToMainMessage =
  | WorkerToMainReady
  | WorkerToMainRpcResponse
  | WorkerToMainEventPush
  | WorkerToMainPlaytestRun
  | WorkerToMainPlaytestCancel;
