import { randomUUID } from "node:crypto";
import { lstat, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import {
  ArtRecipeFamilyIdSchema,
  AssetsManifestSchema,
  assertSafeRelativePosixPath,
  canonicalJson,
  CreatorCheckpointResultSchema,
  CreatorSessionPostCommitHandoffSchema,
  CreatorSessionSnapshotSchema,
  EditCommandResultSchema,
  EditCommandSchema,
  EditableAssetSlotBindingSchema,
  EditableDocumentViewSchema,
  EditableEntityBindingSchema,
  GameConfigSchema,
  StagePatchAckSchema,
  UiSkinDescriptorBindingsSchema,
  UiSkinDescriptorPathSchema,
  UiSkinPngPathSchema,
  UiSkinSha256Schema,
  VerifiedAssetAdoptionCommandSchema,
  type AssetsManifest,
  type CreatorCheckpointResult,
  type CreatorSessionPostCommitHandoff,
  type CreatorSessionSnapshot,
  type DispatchEditCommandResponse,
  type EditCommand,
  type EditCommandApplyPolicy,
  type EditCommandInput,
  type EditCommandRejectionCode,
  type EditCommandResult,
  type EditCommandTarget,
  type EditImpactScope,
  type EditPatchRecord,
  type EditPatchValue,
  type EditableAssetSlotBinding,
  type EditableDocumentView,
  type EditableEntityBinding,
  type EditablePropSpec,
  type GameConfig,
  type StagePatchAck,
  type TuningParamSpec,
  type VerifiedAssetAdoptionCommandInput,
  type VerifiedAssetAdoptionSource,
} from "@pressmake/protocol";
import { assertNoSymlinkPath, readRegularFileBounded, type MediaJobJournal, type TurnExecutionResult } from "@pressmake/core";
import { computeTrackedSourceDigest, sha256Hex } from "@pressmake/protocol/node";

const SESSION_SUBDIR = path.join(".pressmake", "creator-session");
const JOURNAL_FILE = "journal.json";
const CONFIG_DRAFT_FILE = "config.draft.json";
const ENTITY_PATCHES_FILE = "entity-patches.json";
const CHECKPOINTS_FILE = "checkpoints.json";
const MAX_UNDO_ENTRIES = 200;
const HEX_COLOR_RE = /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{4}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/;

export interface CreatorSessionDraftStep {
  readonly forwardCommand: EditCommand;
  readonly inverseCommand: EditCommand;
  readonly coalesceKey?: string;
  readonly targetKey: string;
  readonly verifiedAssetAdoption?: boolean;
}

export interface CapturedCreatorDraftState {
  readonly projectId: string;
  readonly projectSessionEpoch: number;
  readonly oldBaseRev: string;
  readonly baseConfig: GameConfig;
  readonly baseDocument: EditableDocumentView;
  readonly documentView: EditableDocumentView;
  readonly documentRevision: number;
  readonly sealedDocumentRevision: number;
  readonly dirty: boolean;
  readonly undoStack: readonly CreatorSessionDraftStep[];
  readonly redoStack: readonly CreatorSessionDraftStep[];
  readonly entityPatchOverlay: Record<string, Record<string, EditPatchValue>>;
  readonly lastCheckpointId: string | null;
}

interface UndoStackEntry extends CreatorSessionDraftStep {
  readonly unmaterializedUiSkinSlots?: readonly string[];
  readonly skinUndoBaseline?: { readonly sourceRev: string; readonly dirty: boolean };
}

interface VerifiedUiSkinEdit {
  readonly operationId: string;
  readonly projectSessionEpoch: number;
  readonly expectedDocumentRevision: number;
  readonly emblem: Pick<VerifiedAssetAdoptionCheckInput, "slotId" | "assetId" | "adoptedPath" | "contentHash">;
  readonly frame: VerifiedUiSkinEdit["emblem"];
  readonly descriptorPath: string;
  readonly descriptorHash: string;
  readonly previousDescriptorHash: string | null;
  readonly unmaterializedSlots: readonly string[];
  readonly signal: AbortSignal;
}

export interface VerifiedAssetAdoptionCheckInput {
  readonly projectId: string;
  readonly slotId: string;
  readonly slotKind: EditableAssetSlotBinding["kind"];
  readonly assetId: string;
  readonly adoptedPath: string;
  readonly contentHash: string;
  readonly verificationSource: VerifiedAssetAdoptionSource;
}

export interface VerifiedAssetAdoptionCheckResult {
  readonly verified: boolean;
  readonly reason?: string;
}

export interface VerifiedAssetAdoptionVerifier {
  (input: VerifiedAssetAdoptionCheckInput): Promise<VerifiedAssetAdoptionCheckResult> | VerifiedAssetAdoptionCheckResult;
  verifyReference(adoptedPath: string, contentHash: string): Promise<VerifiedAssetAdoptionCheckResult>;
}

export interface VerifiedAssetIntakeRecord {
  readonly assetId: string;
  readonly projectId: string;
  readonly adoptedPath: string;
  readonly contentHash: string;
  readonly slotId?: string;
}

/**
 * Production asset adoption verifier backed by a project's `MediaJobJournal` and/or
 * verified asset-service intake registry, with byte-level SHA-256 verification on disk.
 */
export function createMediaJobAndIntakeAssetVerifier(options: {
  readonly projectId: string;
  readonly mediaJobJournal?: Pick<MediaJobJournal, "getJob">;
  readonly verifiedIntakeRegistry?: ReadonlyMap<string, VerifiedAssetIntakeRecord>;
  readonly assetRootDir: string;
  /** Optional content-addressed staging root (`.pressmake/staged-assets/<sha256>/<adoptedPath>`) for uncommitted CreatorSession adoptions. */
  readonly stagingAssetRootDir?: string;
  readonly maxAssetBytes?: number;
}): VerifiedAssetAdoptionVerifier {
  const maxAssetBytes = Math.max(1024, options.maxAssetBytes ?? 64 * 1024 * 1024);

  const checkFileHash = async (filePath: string, expectedHash: string): Promise<VerifiedAssetAdoptionCheckResult> => {
    try {
      await assertNoSymlinkPath(filePath, { leaf: "file" });
      const actualHash = sha256Hex(await readRegularFileBounded(filePath, maxAssetBytes));
      return actualHash === expectedHash ? { verified: true } : {
        verified: false, reason: `Adopted asset file SHA-256 mismatch on disk (expected ${expectedHash}, got ${actualHash})`,
      };
    } catch (err) {
      return { verified: false, reason: `Adopted asset file missing or unreadable: ${err instanceof Error ? err.message : String(err)}` };
    }
  };

  const verifyReference = async (adoptedPath: string, contentHash: string): Promise<VerifiedAssetAdoptionCheckResult> => {
    const hash = UiSkinSha256Schema.safeParse(contentHash);
    if (!hash.success) return { verified: false, reason: "Invalid asset SHA-256" };
    const normalizedHash = hash.data;
    let safeRelPath: string;
    try {
      safeRelPath = assertSafeRelativePosixPath(adoptedPath.replace(/^\.\//, ""));
    } catch (err) {
      return { verified: false, reason: `Invalid adoptedPath: ${err instanceof Error ? err.message : String(err)}` };
    }
    const workspaceCheck = await checkFileHash(path.join(options.assetRootDir, safeRelPath), normalizedHash);
    if (workspaceCheck.verified) return workspaceCheck;
    if (options.stagingAssetRootDir) {
      const stagedPath = path.join(options.stagingAssetRootDir, normalizedHash, safeRelPath);
      const stagedCheck = await checkFileHash(stagedPath, normalizedHash);
      if (stagedCheck.verified) return stagedCheck;
      return {
        verified: false,
        reason: `${workspaceCheck.reason ?? "Workspace file mismatch"}; staged asset check failed: ${stagedCheck.reason ?? "mismatch"}`,
      };
    }
    return workspaceCheck;
  };

  return Object.assign(async (input: VerifiedAssetAdoptionCheckInput): Promise<VerifiedAssetAdoptionCheckResult> => {
    if (input.projectId !== options.projectId) {
      return { verified: false, reason: `Cross-project asset adoption rejected ("${input.projectId}")` };
    }
    const normalizedHash = input.contentHash.toLowerCase();

    if (input.verificationSource === "media_job_journal") {
      if (!options.mediaJobJournal) {
        return { verified: false, reason: "MediaJobJournal is not configured for verified asset adoption" };
      }
      const job = options.mediaJobJournal.getJob(input.assetId);
      if (!job) {
        return { verified: false, reason: `Media job "${input.assetId}" was not found in MediaJobJournal` };
      }
      if (job.projectId !== options.projectId) {
        return { verified: false, reason: `Media job "${input.assetId}" belongs to a different project` };
      }
      if (job.status !== "completed") {
        return { verified: false, reason: `Media job "${input.assetId}" is not completed (status=${job.status})` };
      }
      if (!job.contentHash || job.contentHash.toLowerCase() !== normalizedHash) {
        return { verified: false, reason: `Media job "${input.assetId}" contentHash does not match requested hash` };
      }
      const expectedKind = input.slotKind === "model3d" ? "model3d" : input.slotKind === "audio" ? "audio" : "image";
      const jobKind = job.kind === "speech" || job.kind === "sfx" || job.kind === "music" ? "audio" : job.kind;
      if (jobKind !== expectedKind || (job.collectionOptions?.outputPath && job.collectionOptions.outputPath !== input.adoptedPath)) {
        return { verified: false, reason: "Media job kind or recorded destination does not match the target slot" };
      }
    } else if (input.verificationSource === "asset_service_intake") {
      const intake = options.verifiedIntakeRegistry?.get(input.assetId);
      if (!intake) {
        return { verified: false, reason: `Asset intake record "${input.assetId}" was not found` };
      }
      if (intake.projectId !== options.projectId) {
        return { verified: false, reason: `Asset intake record "${input.assetId}" belongs to a different project` };
      }
      if ((intake.slotId && intake.slotId !== input.slotId) || intake.adoptedPath !== input.adoptedPath || intake.contentHash.toLowerCase() !== normalizedHash) {
        return { verified: false, reason: `Asset intake record "${input.assetId}" path or contentHash mismatch` };
      }
    } else {
      return { verified: false, reason: `Unsupported verificationSource "${String(input.verificationSource)}"` };
    }

    return verifyReference(input.adoptedPath, normalizedHash);
  }, { verifyReference });
}

interface PersistedCreatorSessionJournal {
  readonly schemaVersion: 1;
  readonly projectId: string;
  readonly baseSourceRev?: string;
  readonly documentRevision: number;
  readonly sealedDocumentRevision?: number;
  readonly activeRuntimeRevision: number;
  readonly lastStageAckRevision: number;
  readonly dirty: boolean;
  readonly lastCheckpointId: string | null;
  readonly documentView: EditableDocumentView;
  readonly undoStack: UndoStackEntry[];
  readonly redoStack: UndoStackEntry[];
  readonly entityPatchOverlay: Record<string, Record<string, EditPatchValue>>;
  readonly postCommitHandoff?: CreatorSessionPostCommitHandoff;
  readonly processedOpFingerprints?: Array<[string, string]>;
  readonly processedOpResults?: Array<[string, EditCommandResult]>;
  readonly updatedAt: string;
}

export interface CreatorCheckpointRecord {
  readonly checkpointId: string;
  readonly projectId: string;
  readonly documentRevision: number;
  readonly sourceRev?: string;
  readonly committedRevision: number | null;
  readonly label?: string;
  readonly createdAt: string;
}

export interface RuntimeProjectedEntityInput {
  readonly objectId: string;
  readonly sceneId?: string | undefined;
  readonly label: string;
  readonly kind: string;
  readonly parentId?: string | undefined;
  readonly tuningKeys?: readonly string[] | undefined;
  readonly assetSlotId?: string | null | undefined;
  readonly editableProps?:
    | readonly {
        readonly key: string;
        readonly label?: string | undefined;
        readonly group?: "prop" | "camera" | "material" | "transform" | undefined;
        readonly type: "number" | "boolean" | "string" | "color";
        readonly min?: number | undefined;
        readonly max?: number | undefined;
        readonly step?: number | undefined;
        readonly unit?: string | undefined;
        readonly options?: readonly string[] | undefined;
        readonly defaultValue?: EditPatchValue | undefined;
        readonly applyPolicy?: EditCommandApplyPolicy | undefined;
        readonly aliases?: readonly string[] | undefined;
      }[]
    | undefined;
  readonly props?: Readonly<Record<string, EditPatchValue>> | undefined;
  readonly aliases?: readonly string[] | undefined;
}

export interface CreatorSessionOpenOptions {
  readonly acquireArchiveLease?: () => () => void;
  readonly startFromCommittedSource?: boolean;
  readonly expectedSourceRev?: string;
  readonly workspaceDir: string;
  readonly projectId: string;
  readonly projectSessionId?: string;
  readonly projectSessionEpoch: number;
  readonly engineId: string;
  readonly skeletonId?: string;
  /** Optional explicit initial entities when no `src/editable-document.json` exists yet. */
  readonly initialEntities?: readonly EditableEntityBinding[];
  /** Optional explicit initial ArtRecipe ID when no `src/editable-document.json` specifies one. */
  readonly initialArtRecipeId?: string;
  /** Optional explicit initial asset slots when no `src/assets.manifest.json` exists yet. */
  readonly initialAssetSlots?: readonly EditableAssetSlotBinding[];
  /** Authoritative verifier required for `dispatchVerifiedAssetAdoption` (MediaJobJournal / asset intake). */
  readonly assetAdoptionVerifier?: VerifiedAssetAdoptionVerifier;
  readonly cameraEntityId?: string;
  /** Keep false under StudioHost so sealed CAS workspace files remain untouched until checkpoint promotion. */
  readonly syncWorkspaceConfig?: boolean;
}

export interface AckStageRevisionInput {
  readonly projectSessionEpoch: number;
  readonly appliedRevision: number;
  readonly ok: boolean;
  readonly operationId?: string | undefined;
  readonly entityId?: string | undefined;
  readonly appliedProps?: Record<string, EditPatchValue> | undefined;
  readonly applyPolicy?: EditCommandApplyPolicy | undefined;
  readonly error?: string | undefined;
}

export interface AckStageRevisionResult {
  readonly accepted: boolean;
  readonly reason?: string;
  readonly ack: StagePatchAck;
  readonly snapshot: CreatorSessionSnapshot;
}

export interface CreateCheckpointOptions {
  readonly projectSessionEpoch?: number;
  readonly label?: string;
  readonly persistToCas?: (draft: {
    readonly configDraft: GameConfig;
    readonly entityPatchOverlay: Record<string, Record<string, EditPatchValue>>;
    readonly documentView: EditableDocumentView;
  }) => Promise<{ readonly sourceRev?: string; readonly committedRevision: number | null }>;
}

export function snapToGrid(value: number, min?: number, max?: number, step?: number): number {
  let clamped = value;
  if (typeof min === "number" && Number.isFinite(min)) clamped = Math.max(min, clamped);
  if (typeof max === "number" && Number.isFinite(max)) clamped = Math.min(max, clamped);
  if (typeof step === "number" && Number.isFinite(step) && step > 0) {
    const origin = typeof min === "number" && Number.isFinite(min) ? min : 0;
    clamped = Number((origin + Math.round((clamped - origin) / step) * step).toFixed(6));
    if (typeof min === "number" && Number.isFinite(min)) clamped = Math.max(min, clamped);
    if (typeof max === "number" && Number.isFinite(max)) clamped = Math.min(max, clamped);
  }
  return clamped;
}

function targetIdentityKey(target: EditCommandTarget): string {
  switch (target.kind) {
    case "param":
      return `param:${target.key ?? "*"}`;
    case "entity_prop":
      return `entity_prop:${target.entityId}`;
    case "asset_slot":
      return `asset_slot:${target.slotId}:${target.entityId ?? ""}`;
    case "ui_skin":
      return `ui_skin:${target.descriptorPath}`;
    case "camera":
      return `camera:${target.entityId ?? target.cameraId ?? "main-camera"}`;
    case "material":
      return `material:${target.entityId}:${target.materialSlot ?? ""}`;
    case "transform":
      return `transform:${target.entityId}`;
  }
}

function impactScopeForTarget(target: EditCommandTarget): EditImpactScope {
  switch (target.kind) {
    case "param":
      return "declared_param";
    case "asset_slot":
    case "ui_skin":
      return "asset_slot";
    case "entity_prop":
    case "camera":
    case "material":
    case "transform":
      return "object_prop";
  }
}

function sanitizePropAgainstSpec(
  spec: EditablePropSpec,
  raw: EditPatchValue,
): { ok: true; value: EditPatchValue } | { ok: false; reason: string } {
  if (spec.type === "boolean") {
    return typeof raw === "boolean"
      ? { ok: true, value: raw }
      : { ok: false, reason: `Property "${spec.key}" requires a boolean value` };
  }
  if (spec.type === "number") {
    if (typeof raw !== "number" || !Number.isFinite(raw)) {
      return { ok: false, reason: `Property "${spec.key}" requires a finite number` };
    }
    return { ok: true, value: snapToGrid(raw, spec.min, spec.max, spec.step) };
  }
  if (spec.type === "color") {
    if (typeof raw !== "string" || !HEX_COLOR_RE.test(raw.trim())) {
      return { ok: false, reason: `Property "${spec.key}" requires a valid hex color` };
    }
    return { ok: true, value: raw.trim().toLowerCase() };
  }
  if (spec.type === "string") {
    if (typeof raw !== "string") {
      return { ok: false, reason: `Property "${spec.key}" requires a string value` };
    }
    if (spec.options && spec.options.length > 0 && !spec.options.includes(raw)) {
      return {
        ok: false,
        reason: `Property "${spec.key}" must be one of: ${spec.options.join(", ")}`,
      };
    }
    return { ok: true, value: raw };
  }
  return { ok: false, reason: `Unsupported prop type for "${spec.key}"` };
}

function sanitizeParamAgainstSpec(
  spec: TuningParamSpec,
  raw: EditPatchValue,
): { ok: true; value: number | boolean } | { ok: false; reason: string } {
  if (spec.type === "boolean") {
    return typeof raw === "boolean"
      ? { ok: true, value: raw }
      : { ok: false, reason: `Parameter "${spec.key}" requires a boolean value` };
  }
  if (typeof raw !== "number" || !Number.isFinite(raw)) {
    return { ok: false, reason: `Parameter "${spec.key}" requires a finite number` };
  }
  return { ok: true, value: snapToGrid(raw, spec.min, spec.max, spec.step) };
}

async function atomicWriteJson(filePath: string, data: unknown): Promise<void> {
  await mkdir(path.dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.tmp-${process.pid}-${randomUUID()}`;
  const content = `${JSON.stringify(data, null, 2)}\n`;
  try {
    await writeFile(tmpPath, content, "utf8");
    await rename(tmpPath, filePath);
  } catch (err) {
    await rm(tmpPath, { force: true }).catch(() => {});
    throw err;
  }
}

export async function archiveCreatorDraftJournal(sessionDir: string, journal: unknown): Promise<string> {
  const file = `journal-before-source-change-${randomUUID()}.json`;
  await atomicWriteJson(path.join(sessionDir, file), journal);
  return file;
}

async function assertSessionDirUsable(workspaceDir: string): Promise<void> {
  // On Windows, readFile("<regular-file>/journal.json") yields ENOENT instead of POSIX ENOTDIR.
  // Explicitly stat each existing session directory segment so corrupt/non-directory storage
  // fails deterministically across Windows and POSIX before attempting reads or writes.
  const dirs = [
    path.join(workspaceDir, ".pressmake"),
    path.join(workspaceDir, SESSION_SUBDIR),
  ];
  for (const dirPath of dirs) {
    try {
      const info = await lstat(dirPath);
      if (!info.isDirectory()) {
        const err = new Error(
          `ENOTDIR: creator-session path is not a directory, stat '${dirPath}'`,
        ) as NodeJS.ErrnoException;
        err.code = "ENOTDIR";
        throw err;
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
      throw error;
    }
  }
}

async function tryReadJson<T>(filePath: string): Promise<T | null> {
  try {
    const raw = await readFile(filePath, "utf8");
    return JSON.parse(raw) as T;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

function toAssetSlotBindings(manifest: AssetsManifest | null): EditableAssetSlotBinding[] {
  if (!manifest) return [];
  return manifest.slots.map((slot) => ({
    slotId: slot.slotId,
    kind: slot.kind,
    label: slot.label,
    adoptedPath: slot.adoptedPath,
    adoptedHash: slot.adoptedHash,
  }));
}

function cloneDocumentView(doc: EditableDocumentView): EditableDocumentView {
  return structuredClone(doc);
}

/**
 * Single authoritative Phase 1 creator state machine.
 * Owns projectSessionEpoch, documentRevision, activeRuntimeRevision, lastStageAckRevision,
 * undo/redo stack (with slider coalescing), fast atomic draft journal persistence (<300ms),
 * and CAS/ledger-backed checkpointing.
 */
export class CreatorSession {
  private readonly workspaceDir: string;
  private readonly sessionDir: string;
  private readonly syncWorkspaceConfig: boolean;
  private readonly projectId: string;
  private readonly projectSessionId?: string;
  private readonly projectSessionEpoch: number;
  private readonly assetAdoptionVerifier?: VerifiedAssetAdoptionVerifier;

  private baseSourceRev: string;
  private baseConfig: GameConfig;
  private readonly baseDocument: EditableDocumentView;
  private documentView: EditableDocumentView;
  private documentRevision: number;
  private sealedDocumentRevision: number;
  private activeRuntimeRevision: number;
  private lastStageAckRevision: number;
  private dirty: boolean;
  private lastCheckpointId: string | null;
  private undoStack: UndoStackEntry[] = [];
  private redoStack: UndoStackEntry[] = [];
  private entityPatchOverlay: Record<string, Record<string, EditPatchValue>> = {};
  private postCommitHandoff: CreatorSessionPostCommitHandoff | null = null;
  private readonly archivedJournalFile: string | null = null;
  private readonly processedOpFingerprints = new Map<string, string>();
  private readonly processedOpResults = new Map<string, EditCommandResult>();
  private readonly listeners = new Set<(snapshot: CreatorSessionSnapshot) => void>();
  private persistChain: Promise<void> = Promise.resolve();
  private closed = false;
  private mutationChain: Promise<unknown> = Promise.resolve();

  private captureState() {
    return { documentView: structuredClone(this.documentView), documentRevision: this.documentRevision,
        activeRuntimeRevision: this.activeRuntimeRevision, lastStageAckRevision: this.lastStageAckRevision,
        dirty: this.dirty, lastCheckpointId: this.lastCheckpointId, baseSourceRev: this.baseSourceRev,
        sealedDocumentRevision: this.sealedDocumentRevision,
        baseConfig: structuredClone(this.baseConfig),
        undoStack: structuredClone(this.undoStack), redoStack: structuredClone(this.redoStack),
        entityPatchOverlay: structuredClone(this.entityPatchOverlay),
        postCommitHandoff: structuredClone(this.postCommitHandoff),
        processed: new Map(this.processedOpResults), fingerprints: new Map(this.processedOpFingerprints) };
  }

  private restoreState(saved: ReturnType<CreatorSession["captureState"]>): void {
    const { processed, fingerprints, ...state } = saved;
    Object.assign(this, state);
    this.processedOpFingerprints.clear();
    for (const [key, value] of fingerprints) this.processedOpFingerprints.set(key, value);
    this.processedOpResults.clear();
    for (const [key, value] of processed) this.processedOpResults.set(key, value);
  }

  private serialize<T>(task: () => Promise<T>): Promise<T> {
    const run = this.mutationChain.then(async () => {
      const saved = this.captureState();
      try { return await task(); } catch (error) {
        this.restoreState(saved);
        throw error;
      }
    });
    this.mutationChain = run.catch(() => {});
    return run;
  }

  private constructor(params: {
    workspaceDir: string;
    projectId: string;
    projectSessionId?: string;
    projectSessionEpoch: number;
    syncWorkspaceConfig: boolean;
    baseSourceRev: string;
    baseConfig: GameConfig;
    baseDocument: EditableDocumentView;
    documentView: EditableDocumentView;
    documentRevision: number;
    sealedDocumentRevision?: number;
    activeRuntimeRevision: number;
    lastStageAckRevision: number;
    dirty: boolean;
    lastCheckpointId: string | null;
    undoStack: UndoStackEntry[];
    redoStack: UndoStackEntry[];
    entityPatchOverlay: Record<string, Record<string, EditPatchValue>>;
    postCommitHandoff?: CreatorSessionPostCommitHandoff | null;
    archivedJournalFile?: string | null;
    processedOpResults?: Array<[string, EditCommandResult]>;
    processedOpFingerprints?: Array<[string, string]>;
    assetAdoptionVerifier?: VerifiedAssetAdoptionVerifier;
  }) {
    this.workspaceDir = params.workspaceDir;
    this.sessionDir = path.join(params.workspaceDir, SESSION_SUBDIR);
    this.syncWorkspaceConfig = params.syncWorkspaceConfig;
    this.projectId = params.projectId;
    if (params.projectSessionId) this.projectSessionId = params.projectSessionId;
    this.projectSessionEpoch = params.projectSessionEpoch;
    if (params.assetAdoptionVerifier) this.assetAdoptionVerifier = params.assetAdoptionVerifier;
    this.baseSourceRev = params.baseSourceRev;
    this.baseConfig = structuredClone(params.baseConfig);
    this.baseDocument = cloneDocumentView(params.baseDocument);
    this.documentView = cloneDocumentView(params.documentView);
    this.documentRevision = params.documentRevision;
    this.sealedDocumentRevision = params.sealedDocumentRevision ?? 0;
    this.activeRuntimeRevision = params.activeRuntimeRevision;
    this.lastStageAckRevision = params.lastStageAckRevision;
    this.dirty = params.dirty;
    this.lastCheckpointId = params.lastCheckpointId;
    this.undoStack = structuredClone(params.undoStack);
    this.redoStack = structuredClone(params.redoStack);
    this.entityPatchOverlay = structuredClone(params.entityPatchOverlay);
    this.postCommitHandoff = params.postCommitHandoff ? structuredClone(params.postCommitHandoff) : null;
    this.archivedJournalFile = params.archivedJournalFile ?? null;
    for (const [key, fingerprint] of params.processedOpFingerprints ?? []) this.processedOpFingerprints.set(key, fingerprint);
    for (const [key, result] of params.processedOpResults ?? []) {
      this.processedOpResults.set(key, EditCommandResultSchema.parse(result));
    }
  }

  static async open(options: CreatorSessionOpenOptions): Promise<CreatorSession> {
    const baseSourceRev = await computeTrackedSourceDigest(options.workspaceDir);
    if (options.expectedSourceRev && options.expectedSourceRev !== baseSourceRev) {
      throw new Error("Workspace source changed after the committed revision");
    }
    const rawConfig = await tryReadJson<unknown>(path.join(options.workspaceDir, "src", "config.json"));
    const parsedConfig = rawConfig
      ? GameConfigSchema.parse(rawConfig)
      : GameConfigSchema.parse({ schemaVersion: 1, specs: [], values: {} });

    const rawManifest = await tryReadJson<unknown>(
      path.join(options.workspaceDir, "src", "assets.manifest.json"),
    );
    let parsedManifest: AssetsManifest | null = null;
    if (rawManifest) {
      const res = AssetsManifestSchema.safeParse(rawManifest);
      if (res.success) parsedManifest = res.data;
    }

    const rawEditableDoc = await tryReadJson<Record<string, unknown>>(
      path.join(options.workspaceDir, "src", "editable-document.json"),
    );
    const declaredEntities: EditableEntityBinding[] = [];
    let cameraEntityId = options.cameraEntityId;
    let initialArtRecipeId = options.initialArtRecipeId;
    let persistedEditableSlots: EditableAssetSlotBinding[] = [];

    if (rawEditableDoc && typeof rawEditableDoc.artRecipeId === "string" && rawEditableDoc.artRecipeId.trim()) {
      initialArtRecipeId = rawEditableDoc.artRecipeId.trim();
    }
    if (rawEditableDoc && Array.isArray(rawEditableDoc.assetSlots)) {
      for (const rawSlot of rawEditableDoc.assetSlots) {
        const parsedSlot = EditableAssetSlotBindingSchema.safeParse(rawSlot);
        if (parsedSlot.success) persistedEditableSlots.push(parsedSlot.data);
      }
    }

    if (rawEditableDoc && Array.isArray(rawEditableDoc.entities)) {
      const persistedOverlay =
        rawEditableDoc.entityPatchOverlay &&
        typeof rawEditableDoc.entityPatchOverlay === "object" &&
        !Array.isArray(rawEditableDoc.entityPatchOverlay)
          ? (rawEditableDoc.entityPatchOverlay as Record<string, Record<string, unknown>>)
          : null;
      for (const rawEnt of rawEditableDoc.entities) {
        const parsed = EditableEntityBindingSchema.safeParse(rawEnt);
        if (parsed.success) {
          const entOverlay = persistedOverlay?.[parsed.data.entityId];
          if (entOverlay && typeof entOverlay === "object" && !Array.isArray(entOverlay)) {
            const mergedProps = { ...parsed.data.props };
            for (const [k, v] of Object.entries(entOverlay)) {
              if (
                v === null ||
                typeof v === "string" ||
                typeof v === "boolean" ||
                (typeof v === "number" && Number.isFinite(v))
              ) {
                mergedProps[k] = v;
              }
            }
            declaredEntities.push({ ...parsed.data, props: mergedProps });
          } else {
            declaredEntities.push(parsed.data);
          }
        }
      }
      if (!cameraEntityId && typeof rawEditableDoc.cameraEntityId === "string" && rawEditableDoc.cameraEntityId.trim()) {
        cameraEntityId = rawEditableDoc.cameraEntityId.trim();
      }
    } else if (options.initialEntities && options.initialEntities.length > 0) {
      for (const ent of options.initialEntities) {
        declaredEntities.push(EditableEntityBindingSchema.parse(ent));
      }
    }

    if (!cameraEntityId) {
      cameraEntityId = declaredEntities.find((e) => e.kind === "camera")?.entityId;
    }

    const manifestSlots = toAssetSlotBindings(parsedManifest);
    const persistedSlotsById = new Map(persistedEditableSlots.map((slot) => [slot.slotId, slot]));
    const defaultAssetSlots =
      manifestSlots.length > 0
        ? manifestSlots.map((slot) => {
            const saved = persistedSlotsById.get(slot.slotId);
            return saved?.kind === slot.kind ? saved : slot;
          })
        : persistedEditableSlots.length > 0
          ? persistedEditableSlots
          : (options.initialAssetSlots ?? []).map((slot) => EditableAssetSlotBindingSchema.parse(slot));

    const defaultDoc = EditableDocumentViewSchema.parse({
      schemaVersion: 1,
      projectId: options.projectId,
      engineId: options.engineId,
      ...(options.skeletonId ? { skeletonId: options.skeletonId } : {}),
      ...(initialArtRecipeId ? { artRecipeId: initialArtRecipeId } : {}),
      documentRevision: 0,
      specs: parsedConfig.specs,
      values: { ...parsedConfig.values },
      entities: declaredEntities,
      assetSlots: defaultAssetSlots,
      ...(rawEditableDoc?.uiSkinDescriptors !== undefined
        ? { uiSkinDescriptors: UiSkinDescriptorBindingsSchema.parse(rawEditableDoc.uiSkinDescriptors) }
        : {}),
      ...(cameraEntityId ? { cameraEntityId } : {}),
      updatedAt: new Date().toISOString(),
    });

    await assertSessionDirUsable(options.workspaceDir);
    const journalPath = path.join(options.workspaceDir, SESSION_SUBDIR, JOURNAL_FILE);
    const persisted = await tryReadJson<PersistedCreatorSessionJournal>(journalPath);
    if (
      !options.startFromCommittedSource && persisted &&
      persisted.schemaVersion === 1 &&
      persisted.projectId === options.projectId &&
      persisted.baseSourceRev === baseSourceRev
    ) {
      const parsedView = EditableDocumentViewSchema.safeParse(persisted.documentView);
      if (parsedView.success) {
        const handoff = CreatorSessionPostCommitHandoffSchema.safeParse(persisted.postCommitHandoff);
        let sealedDocumentRevision = persisted.sealedDocumentRevision ?? 0;
        if (persisted.sealedDocumentRevision === undefined) {
          try {
            const checkpoints = await tryReadJson<CreatorCheckpointRecord[]>(path.join(path.dirname(journalPath), CHECKPOINTS_FILE));
            sealedDocumentRevision = checkpoints?.findLast((record) => record.projectId === options.projectId &&
              record.sourceRev === baseSourceRev && record.committedRevision !== null)?.documentRevision ?? 0;
          } catch (error) {
            console.warn("[studio-host] failed to read legacy creator checkpoint history", { projectId: options.projectId, error });
            // Without the source frontier, do not treat legacy history as pending edits.
            sealedDocumentRevision = persisted.documentRevision;
          }
        }
        const restoredView = parsedView.data;
        // Ensure latest asset slots, declared entities, and art recipe stay coherent while preserving draft edits
        const restoredEntities =
          restoredView.entities.length > 0 ? restoredView.entities : defaultDoc.entities;
        const restoredCameraEntityId =
          restoredView.cameraEntityId ?? defaultDoc.cameraEntityId;
        const mergedView = EditableDocumentViewSchema.parse({
          ...restoredView,
          engineId: options.engineId,
          ...(options.skeletonId ? { skeletonId: options.skeletonId } : {}),
          ...(restoredView.artRecipeId
            ? { artRecipeId: restoredView.artRecipeId }
            : defaultDoc.artRecipeId
              ? { artRecipeId: defaultDoc.artRecipeId }
              : {}),
          entities: restoredEntities,
          ...(restoredCameraEntityId ? { cameraEntityId: restoredCameraEntityId } : {}),
          assetSlots:
            restoredView.assetSlots.length > 0 ? restoredView.assetSlots : defaultDoc.assetSlots,
        });
        return new CreatorSession({
          workspaceDir: options.workspaceDir,
          projectId: options.projectId,
          ...(options.projectSessionId ? { projectSessionId: options.projectSessionId } : {}),
          projectSessionEpoch: options.projectSessionEpoch,
          syncWorkspaceConfig: options.syncWorkspaceConfig === true,
          baseSourceRev,
          baseConfig: parsedConfig,
          baseDocument: defaultDoc,
          documentView: mergedView,
          documentRevision: Math.max(0, persisted.documentRevision),
          sealedDocumentRevision,
          // A new epoch has no attached runtime. Historical ACKs cannot certify a new stage instance.
          activeRuntimeRevision: 0,
          lastStageAckRevision: 0,
          dirty: Boolean(persisted.dirty),
          lastCheckpointId: persisted.lastCheckpointId ?? null,
          processedOpResults: persisted.processedOpResults ?? [],
          processedOpFingerprints: persisted.processedOpFingerprints ?? [],
          undoStack: Array.isArray(persisted.undoStack) ? persisted.undoStack : [],
          redoStack: Array.isArray(persisted.redoStack) ? persisted.redoStack : [],
          entityPatchOverlay:
            persisted.entityPatchOverlay && typeof persisted.entityPatchOverlay === "object"
              ? persisted.entityPatchOverlay
              : {},
          ...(handoff.success ? { postCommitHandoff: handoff.data } : {}),
          ...(options.assetAdoptionVerifier ? { assetAdoptionVerifier: options.assetAdoptionVerifier } : {}),
        });
      }
    }

    let archivedJournalFile: string | null = null;
    let initialHandoff: CreatorSessionPostCommitHandoff | null = null;
    if (persisted) {
      if (options.acquireArchiveLease) {
        // Re-read the source and journal under the lease before archiving the old draft.
        const { acquireArchiveLease, ...lockedOptions } = options;
        const release = acquireArchiveLease();
        try {
          return await CreatorSession.open(lockedOptions);
        } finally {
          release();
        }
      }
      // Keep the old journal in place until the new journal is durable. If close or
      // a failed write interrupts the handoff, startup can still discover the draft.
      archivedJournalFile = await archiveCreatorDraftJournal(path.dirname(journalPath), persisted);
      const hadPersistedDraft =
        Boolean(persisted.dirty) ||
        (persisted.sealedDocumentRevision !== undefined && persisted.documentRevision > persisted.sealedDocumentRevision) ||
        (persisted.entityPatchOverlay &&
          typeof persisted.entityPatchOverlay === "object" &&
          Object.values(persisted.entityPatchOverlay).some(
            (props) => props && typeof props === "object" && Object.keys(props).length > 0,
          ));
      if (hadPersistedDraft) {
        initialHandoff = CreatorSessionPostCommitHandoffSchema.parse({
          status: "archived_conflict",
          ...(typeof persisted.baseSourceRev === "string" && persisted.baseSourceRev.trim()
            ? { oldBaseRev: persisted.baseSourceRev.trim().slice(0, 128) }
            : {}),
          newBaseRev: baseSourceRev,
          replayedParamKeys: [],
          replayedStepCount: 0,
          conflicts: [],
          archivedJournalFile,
          reason: "Previous draft journal was archived when opening the committed workspace source",
          recordedAt: new Date().toISOString(),
        });
      }
    }
    const session = new CreatorSession({
      workspaceDir: options.workspaceDir,
      projectId: options.projectId,
      ...(options.projectSessionId ? { projectSessionId: options.projectSessionId } : {}),
      projectSessionEpoch: options.projectSessionEpoch,
      syncWorkspaceConfig: options.syncWorkspaceConfig === true,
      baseSourceRev,
      baseConfig: parsedConfig,
      baseDocument: defaultDoc,
      documentView: defaultDoc,
      documentRevision: 0,
      activeRuntimeRevision: 0,
      lastStageAckRevision: 0,
      dirty: false,
      lastCheckpointId: null,
      undoStack: [],
      redoStack: [],
      entityPatchOverlay: {},
      ...(initialHandoff ? { postCommitHandoff: initialHandoff } : {}),
      ...(archivedJournalFile ? { archivedJournalFile } : {}),
      ...(options.assetAdoptionVerifier ? { assetAdoptionVerifier: options.assetAdoptionVerifier } : {}),
    });
    if (archivedJournalFile && !options.startFromCommittedSource) {
      try {
        await session.persistAtomic();
      } catch (error) {
        console.warn("[studio-host] failed to persist creator journal after startup archive", { projectId: options.projectId, error });
        if (initialHandoff) {
          await session.setPostCommitHandoff({
            ...initialHandoff,
            status: "reopen_failed",
            reason: "Previous draft was archived, but the new session journal could not be saved",
          });
        }
      }
    }
    return session;
  }

  getEpoch(): number {
    return this.projectSessionEpoch;
  }

  getProjectId(): string {
    return this.projectId;
  }

  getDocumentRevision(): number {
    return this.documentRevision;
  }

  getBaseSourceRev(): string {
    return this.baseSourceRev;
  }

  getBaseConfig(): GameConfig {
    return structuredClone(this.baseConfig);
  }

  getBaseDocument(): EditableDocumentView {
    return cloneDocumentView(this.baseDocument);
  }

  getArchivedJournalFile(): string | null {
    return this.archivedJournalFile;
  }

  getSessionDir(): string {
    return this.sessionDir;
  }

  isClosed(): boolean {
    return this.closed;
  }

  async drain(): Promise<void> {
    await this.mutationChain;
  }

  close(): void {
    this.closed = true;
    this.listeners.clear();
  }

  /**
   * Atomically drains any in-flight edits, captures the settled pending draft state for
   * post-commit handoff, and closes this epoch so no late edits can race past capture.
   */
  capturePendingDraftAndClose(): Promise<CapturedCreatorDraftState> {
    return this.serialize(async () => {
      const captured: CapturedCreatorDraftState = {
        projectId: this.projectId,
        projectSessionEpoch: this.projectSessionEpoch,
        oldBaseRev: this.baseSourceRev,
        baseConfig: structuredClone(this.baseConfig),
        baseDocument: cloneDocumentView(this.baseDocument),
        documentView: cloneDocumentView(this.documentView),
        documentRevision: this.documentRevision,
        sealedDocumentRevision: this.sealedDocumentRevision,
        dirty: this.dirty,
        undoStack: structuredClone(this.undoStack),
        redoStack: structuredClone(this.redoStack),
        entityPatchOverlay: structuredClone(this.entityPatchOverlay),
        lastCheckpointId: this.lastCheckpointId,
      };
      this.closed = true;
      this.listeners.clear();
      return captured;
    });
  }

  setPostCommitHandoff(
    handoff: CreatorSessionPostCommitHandoff | null,
    opts?: { readonly persist?: boolean },
  ): Promise<CreatorSessionSnapshot> {
    return this.serialize(async () => {
      this.postCommitHandoff = handoff ? CreatorSessionPostCommitHandoffSchema.parse(handoff) : null;
      if (opts?.persist) {
        await this.persistAtomic();
      }
      this.emitSnapshot();
      return this.getSnapshot();
    });
  }

  subscribe(listener: (snapshot: CreatorSessionSnapshot) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private emitSnapshot(): void {
    if (this.closed || this.listeners.size === 0) return;
    const snap = this.getSnapshot();
    for (const listener of this.listeners) {
      try {
        listener(snap);
      } catch {
        // Listener errors never corrupt session state.
      }
    }
  }

  getSnapshot(): CreatorSessionSnapshot {
    const nonEmptyOverlay: Record<string, Record<string, EditPatchValue>> = {};
    for (const [entityId, props] of Object.entries(this.entityPatchOverlay)) {
      if (props && Object.keys(props).length > 0) {
        nonEmptyOverlay[entityId] = { ...props };
      }
    }
    return CreatorSessionSnapshotSchema.parse({
      projectId: this.projectId,
      ...(this.projectSessionId ? { projectSessionId: this.projectSessionId } : {}),
      projectSessionEpoch: this.projectSessionEpoch,
      documentRevision: this.documentRevision,
      activeRuntimeRevision: this.activeRuntimeRevision,
      lastStageAckRevision: this.lastStageAckRevision,
      dirty: this.dirty,
      canUndo: this.undoStack.length > 0,
      canRedo: this.redoStack.length > 0,
      undoCount: this.undoStack.length,
      redoCount: this.redoStack.length,
      lastCheckpointId: this.lastCheckpointId,
      documentView: cloneDocumentView(this.documentView),
      ...(Object.keys(nonEmptyOverlay).length > 0 ? { entityPatchOverlay: nonEmptyOverlay } : {}),
      ...(this.postCommitHandoff ? { postCommitHandoff: structuredClone(this.postCommitHandoff) } : {}),
    });
  }

  getBaseConfigValues(): Record<string, number | boolean> {
    return { ...this.baseConfig.values };
  }

  async getCheckpointRecord(checkpointId: string): Promise<CreatorCheckpointRecord | null> {
    await this.drain();
    const records = (await tryReadJson<CreatorCheckpointRecord[]>(path.join(this.sessionDir, CHECKPOINTS_FILE))) ?? [];
    return records.find((record) => record.checkpointId === checkpointId && record.projectId === this.projectId) ?? null;
  }

  async findCommittedCheckpointRecord(revision: number, sourceRev: string): Promise<CreatorCheckpointRecord | null> {
    await this.drain();
    const records = (await tryReadJson<CreatorCheckpointRecord[]>(path.join(this.sessionDir, CHECKPOINTS_FILE))) ?? [];
    return records.findLast((record) => record.projectId === this.projectId &&
      record.committedRevision === revision && record.sourceRev === sourceRev) ?? null;
  }

  /** Capture after earlier edits persist; start the host write before releasing the queue.
   * Return the turn promise inside an object so promotion never waits on its own drain. */
  captureForPromotion<T>(start: (draft: {
    snapshot: CreatorSessionSnapshot;
    configDraft: GameConfig;
    baseValues: Record<string, number | boolean>;
  }) => T): Promise<T> {
    return this.serialize(async () => {
      if (this.closed) throw new Error("CreatorSession is closed");
      return start({ snapshot: this.getSnapshot(), configDraft: this.getConfigDraft(), baseValues: this.getBaseConfigValues() });
    });
  }

  /** Carry this session's durable history across the sealed source it produced. */
  rebaseAfterPromotion(sourceRev: string, documentRevision: number): Promise<void> {
    return this.serialize(async () => {
      if (this.baseSourceRev === sourceRev && !this.dirty) return;
      const actualSourceRev = await computeTrackedSourceDigest(this.workspaceDir);
      if (actualSourceRev !== sourceRev) throw new Error("Promoted workspace does not match its sealed source");
      this.baseSourceRev = sourceRev;
      this.sealedDocumentRevision = documentRevision;
      this.dirty = this.documentRevision !== documentRevision;
      if (!this.dirty) this.entityPatchOverlay = {};
      await this.persistAtomic();
    });
  }

  async appendCheckpointRecord(record: CreatorCheckpointRecord): Promise<void> {
    const checkpointsPath = path.join(this.sessionDir, CHECKPOINTS_FILE);
    await this.serialize(async () => {
      const existing = (await tryReadJson<CreatorCheckpointRecord[]>(checkpointsPath)) ?? [];
      existing.push(record);
      await atomicWriteJson(checkpointsPath, existing);
      if (!this.closed) {
        this.lastCheckpointId = record.checkpointId;
        await this.persistAtomic();
      }
    });
  }

  getEntityPatchOverlay(): Record<string, Record<string, EditPatchValue>> {
    return structuredClone(this.entityPatchOverlay);
  }

  getConfigDraft(): GameConfig {
    return GameConfigSchema.parse({
      ...this.baseConfig,
      specs: this.documentView.specs,
      values: { ...this.documentView.values },
    });
  }

  /**
   * Merges runtime-projected entities (from `stage-bridge`) into the document view
   * while preserving persisted draft overrides on top.
   */
  syncRuntimeEntities(
    entities: readonly RuntimeProjectedEntityInput[],
    projectSessionEpoch = this.projectSessionEpoch,
    runWrite?: (task: () => Promise<CreatorSessionSnapshot>) => Promise<CreatorSessionSnapshot>,
  ): Promise<CreatorSessionSnapshot> {
    return this.serialize(async () => {
      if (this.closed || projectSessionEpoch !== this.projectSessionEpoch) return this.getSnapshot();
      const task = () => this.syncRuntimeEntitiesLocked(entities, projectSessionEpoch);
      return runWrite ? runWrite(task) : task();
    });
  }

  private async syncRuntimeEntitiesLocked(
    entities: readonly RuntimeProjectedEntityInput[],
    projectSessionEpoch = this.projectSessionEpoch,
  ): Promise<CreatorSessionSnapshot> {
    if (this.closed || projectSessionEpoch !== this.projectSessionEpoch) {
      return this.getSnapshot();
    }
    const existingById = new Map(this.documentView.entities.map((e) => [e.entityId, e]));
    let changed = false;

    for (const raw of entities) {
      const entityId = raw.objectId.trim();
      if (!entityId) continue;
      const existing = existingById.get(entityId);
      const overlay = this.entityPatchOverlay[entityId] ?? {};
      const incomingProps = raw.props ?? {};
      const mergedProps: Record<string, EditPatchValue> = {
        ...(existing?.props ?? {}),
        ...incomingProps,
        ...overlay,
      };
      const incomingEditableProps = raw.editableProps
        ? raw.editableProps.map((spec) => ({
            ...spec,
            group: spec.group ?? (raw.kind === "camera" ? "camera" : "prop"),
            applyPolicy: spec.applyPolicy ?? "live",
            ...(spec.options ? { options: [...spec.options] } : {}),
            ...(spec.aliases ? { aliases: [...spec.aliases] } : {}),
          }))
        : existing?.editableProps ?? [];

      const binding = EditableEntityBindingSchema.parse({
        entityId,
        sceneId: raw.sceneId ?? existing?.sceneId ?? "main",
        label: raw.label || existing?.label || entityId,
        kind: raw.kind || existing?.kind || "prop",
        ...(raw.parentId ?? existing?.parentId ? { parentId: raw.parentId ?? existing?.parentId } : {}),
        tuningKeys: raw.tuningKeys?.length ? [...raw.tuningKeys] : existing?.tuningKeys ?? [],
        assetSlotId: raw.assetSlotId !== undefined ? raw.assetSlotId : (existing?.assetSlotId ?? null),
        editableProps: incomingEditableProps,
        props: mergedProps,
        ...(raw.aliases?.length
          ? { aliases: [...raw.aliases] }
          : existing?.aliases?.length
            ? { aliases: [...existing.aliases] }
            : {}),
      });
      if (canonicalJson(existing ?? null) !== canonicalJson(binding)) {
        existingById.set(entityId, binding);
        changed = true;
      }
    }

    if (changed) {
      const mergedEntities = [...existingById.values()];
      const cameraEntityId =
        this.documentView.cameraEntityId ??
        mergedEntities.find((e) => e.kind === "camera")?.entityId;
      this.documentView = EditableDocumentViewSchema.parse({
        ...this.documentView,
        entities: mergedEntities,
        ...(cameraEntityId ? { cameraEntityId } : {}),
        updatedAt: new Date().toISOString(),
      });
      await this.persistAtomic();
      this.emitSnapshot();
    }
    return this.getSnapshot();
  }

  private reject(
    operationId: string,
    rejectionCode: EditCommandRejectionCode,
    reason: string,
    impactScope: EditImpactScope,
    applyPolicy: EditCommandApplyPolicy = "live",
  ): DispatchEditCommandResponse {
    const result = EditCommandResultSchema.parse({
      status: "rejected",
      operationId,
      rejectionCode,
      reason,
      impactScope,
      documentRevision: this.documentRevision,
      requiresBuild: false,
      applyPolicy,
    });
    return { result, snapshot: this.getSnapshot() };
  }

  dispatchEditCommand(rawCmd: EditCommandInput): Promise<DispatchEditCommandResponse> {
    return this.serialize(() => this.dispatchEditCommandLocked(rawCmd));
  }

  /**
   * Authenticated asset-slot adoption command path: verifies the target `assetId`/`contentHash`
   * against the project's `MediaJobJournal` or verified asset intake registry before updating
   * `documentView.assetSlots`, records a real reversible entry in `undoStack`, and persists atomically.
   * Raw unverified `dispatchEditCommand({ target: { kind: "asset_slot" } })` remains strictly rejected!
   */
  dispatchVerifiedAssetAdoption(
    rawCmd: VerifiedAssetAdoptionCommandInput,
  ): Promise<DispatchEditCommandResponse> {
    return this.serialize(() => this.dispatchVerifiedAssetAdoptionLocked(rawCmd));
  }

  /** Verify and update both slots and the descriptor in a single durable history entry. */
  dispatchVerifiedUiSkinAdoption(
    edit: VerifiedUiSkinEdit,
    startPromotion?: (snapshot: CreatorSessionSnapshot) => Promise<{ turn: Promise<TurnExecutionResult> }>,
  ): Promise<DispatchEditCommandResponse & { promotion?: Promise<TurnExecutionResult> }> {
    return this.serialize(async () => {
      const { operationId, projectSessionEpoch, expectedDocumentRevision, signal } = edit;
      const reject = (code: EditCommandRejectionCode, reason: string) => this.reject(operationId, code, reason, "asset_slot");
      if (this.closed) return reject("SESSION_CLOSED", "CreatorSession is closed");
      if (projectSessionEpoch !== this.projectSessionEpoch || expectedDocumentRevision !== this.documentRevision) {
        return reject("REVISION_CONFLICT", "The CreatorSession draft changed before UI skin adoption");
      }
      if (startPromotion && this.dirty) {
        return reject("REVISION_CONFLICT", "请先保存当前创作草稿，再采用 UI 皮肤到版本");
      }
      const descriptorPath = UiSkinDescriptorPathSchema.parse(edit.descriptorPath);
      const descriptorHash = UiSkinSha256Schema.parse(edit.descriptorHash);
      const verifier = this.assetAdoptionVerifier;
      if (!verifier || edit.emblem.slotId === edit.frame.slotId) {
        return reject("UNDECLARED_TARGET", "UI skin adoption requires two distinct verified slots");
      }
      for (const asset of [edit.emblem, edit.frame]) {
        const slot = this.documentView.assetSlots.find((entry) => entry.slotId === asset.slotId);
        if (!slot) return reject("UNDECLARED_TARGET", `Unknown asset slot "${asset.slotId}"`);
        const verified = await verifier({
          ...asset,
          adoptedPath: UiSkinPngPathSchema.parse(asset.adoptedPath),
          contentHash: UiSkinSha256Schema.parse(asset.contentHash),
          projectId: this.projectId,
          slotKind: slot.kind,
          verificationSource: "asset_service_intake",
        });
        if (!verified.verified) return reject("INVALID_PATCH_VALUE", verified.reason ?? "Skin asset verification failed");
      }
      const descriptor = await verifier.verifyReference(descriptorPath, descriptorHash);
      signal.throwIfAborted();
      if (this.closed) return reject("SESSION_CLOSED", "CreatorSession closed during UI skin verification");
      if (!descriptor.verified) return reject("INVALID_PATCH_VALUE", descriptor.reason ?? "Skin descriptor verification failed");

      const beforePromotion = startPromotion ? this.captureState() : undefined;
      const command = EditCommandSchema.parse({
        operationId,
        projectSessionEpoch,
        expectedDocumentRevision,
        target: { kind: "ui_skin", emblemSlotId: edit.emblem.slotId, frameSlotId: edit.frame.slotId, descriptorPath },
        patch: {
          emblemPath: edit.emblem.adoptedPath,
          emblemHash: edit.emblem.contentHash,
          framePath: edit.frame.adoptedPath,
          frameHash: edit.frame.contentHash,
          descriptorHash,
        },
        source: "inspector",
        label: "采用 2 资产 UI 皮肤",
      });
      const outcome = await this.applyValidatedCommand(command, {
        recordHistory: true,
        startMs: performance.now(),
        allowVerifiedAssetSlot: true,
        ...(startPromotion ? { deferPersistence: true } : {}),
        previousUiSkinDescriptorHash: edit.previousDescriptorHash,
        unmaterializedUiSkinSlots: edit.unmaterializedSlots,
      });
      if (!startPromotion || !beforePromotion || outcome.result.status !== "accepted") return outcome;

      const { turn } = await startPromotion(outcome.snapshot);
      const restoreIfUnchanged = () => this.serialize(async () => {
        // Host writes fence the draft during promotion. Never undo edits from a newer session.
        if (!this.closed && this.documentRevision === outcome.snapshot.documentRevision) {
          this.restoreState(beforePromotion);
        }
      });
      const promotion = turn.then(async (result) => {
        if (!result.committed) await restoreIfUnchanged();
        return result;
      }, async (error: unknown) => {
        await restoreIfUnchanged();
        throw error;
      });
      return { ...outcome, promotion };
    });
  }

  private async dispatchVerifiedAssetAdoptionLocked(
    rawCmd: VerifiedAssetAdoptionCommandInput,
  ): Promise<DispatchEditCommandResponse> {
    const startMs = performance.now();
    const parsed = VerifiedAssetAdoptionCommandSchema.safeParse(rawCmd);
    if (!parsed.success) {
      const fallbackOpId =
        rawCmd && typeof rawCmd === "object" && typeof (rawCmd as { operationId?: unknown }).operationId === "string"
          ? ((rawCmd as { operationId: string }).operationId.trim() || "invalid-adoption-op")
          : "invalid-adoption-op";
      return this.reject(
        fallbackOpId,
        "INVALID_PATCH_VALUE",
        parsed.error.issues.map((i) => i.message).join("; "),
        "asset_slot",
      );
    }
    const cmd = parsed.data;
    if (this.closed) {
      return this.reject(cmd.operationId, "SESSION_CLOSED", "CreatorSession is closed", "asset_slot", cmd.applyPolicy);
    }
    if (cmd.projectSessionEpoch !== this.projectSessionEpoch) {
      return this.reject(
        cmd.operationId,
        "STALE_EPOCH",
        `Stale projectSessionEpoch=${cmd.projectSessionEpoch}; active epoch is ${this.projectSessionEpoch}`,
        "asset_slot",
        cmd.applyPolicy,
      );
    }

    let safePath: string;
    try {
      safePath = assertSafeRelativePosixPath(cmd.adoptedPath);
      if (!safePath.startsWith("assets/")) throw new Error("Asset slot destinations must be under assets/");
    } catch (err) {
      return this.reject(
        cmd.operationId,
        "INVALID_PATCH_VALUE",
        err instanceof Error ? err.message : "Invalid adoptedPath",
        "asset_slot",
        cmd.applyPolicy,
      );
    }

    const normalizedHash = cmd.contentHash.toLowerCase();
    const syntheticCmd: EditCommand = EditCommandSchema.parse({
      operationId: cmd.operationId,
      projectSessionEpoch: cmd.projectSessionEpoch,
      expectedDocumentRevision: cmd.expectedDocumentRevision,
      target: {
        kind: "asset_slot",
        slotId: cmd.slotId,
        ...(cmd.entityId ? { entityId: cmd.entityId } : {}),
      },
      patch: {
        adoptedPath: safePath,
        adoptedHash: normalizedHash,
      },
      applyPolicy: cmd.applyPolicy,
      source: cmd.source,
      ...(cmd.label ? { label: cmd.label } : {}),
    });

    const existing = this.processedOpResults.get(cmd.operationId);
    if (existing) {
      if (this.processedOpFingerprints.get(cmd.operationId) !== this.commandFingerprint(syntheticCmd)) {
        return this.reject(
          cmd.operationId,
          "INVALID_PATCH_VALUE",
          "operationId was already used for a different command",
          "asset_slot",
          cmd.applyPolicy,
        );
      }
      return { result: existing, snapshot: this.getSnapshot() };
    }

    if (cmd.expectedDocumentRevision !== this.documentRevision) {
      return this.reject(
        cmd.operationId,
        "REVISION_CONFLICT",
        `Expected documentRevision=${cmd.expectedDocumentRevision}, actual=${this.documentRevision}`,
        "asset_slot",
        cmd.applyPolicy,
      );
    }

    const slot = this.documentView.assetSlots.find((s) => s.slotId === cmd.slotId);
    if (!slot) {
      return this.reject(
        cmd.operationId,
        "UNDECLARED_TARGET",
        `Unknown asset slot "${cmd.slotId}"`,
        "asset_slot",
        cmd.applyPolicy,
      );
    }
    if (cmd.entityId && !this.documentView.entities.some((entity) => entity.entityId === cmd.entityId && entity.assetSlotId === cmd.slotId)) {
      return this.reject(cmd.operationId, "UNDECLARED_TARGET", "Entity is not bound to the requested asset slot", "asset_slot", cmd.applyPolicy);
    }

    if (!this.assetAdoptionVerifier) {
      return this.reject(
        cmd.operationId,
        "UNDECLARED_TARGET",
        "Verified asset adoption requires a configured MediaJobJournal or asset intake verifier",
        "asset_slot",
        cmd.applyPolicy,
      );
    }

    const verification = await this.assetAdoptionVerifier({
      projectId: this.projectId,
      slotId: cmd.slotId,
      slotKind: slot.kind,
      assetId: cmd.assetId,
      adoptedPath: safePath,
      contentHash: normalizedHash,
      verificationSource: cmd.verificationSource,
    });
    if (this.closed) return this.reject(cmd.operationId, "SESSION_CLOSED", "CreatorSession closed during asset verification", "asset_slot", cmd.applyPolicy);
    if (!verification.verified) {
      return this.reject(
        cmd.operationId,
        "INVALID_PATCH_VALUE",
        verification.reason ?? "Asset adoption failed provenance/content verification",
        "asset_slot",
        cmd.applyPolicy,
      );
    }

    return this.applyValidatedCommand(syntheticCmd, {
      recordHistory: true,
      startMs,
      allowVerifiedAssetSlot: true,
    });
  }

  dispatchEditCommandsAtomically(
    commands: readonly EditCommandInput[],
    opts?: { readonly postCommitHandoff?: CreatorSessionPostCommitHandoff | null },
  ): Promise<void> {
    return this.serialize(async () => {
      for (const command of commands) {
        const expectedNext = this.documentRevision + 1;
        const { result } = await this.dispatchEditCommandLocked(command, true);
        if (result.status !== "accepted" || this.documentRevision !== expectedNext) {
          throw new Error(`Edit "${command.operationId}" rejected: ${result.reason ?? "command was already applied"}`);
        }
      }
      if (opts && "postCommitHandoff" in opts) {
        this.postCommitHandoff = opts.postCommitHandoff
          ? CreatorSessionPostCommitHandoffSchema.parse(opts.postCommitHandoff)
          : null;
      }
      await this.persistAtomic();
      this.emitSnapshot();
    });
  }

  private async dispatchEditCommandLocked(rawCmd: EditCommandInput, deferPersistence = false): Promise<DispatchEditCommandResponse> {
    const startMs = performance.now();
    const parsed = EditCommandSchema.safeParse(rawCmd);
    if (!parsed.success) {
      const fallbackOpId =
        rawCmd && typeof rawCmd === "object" && typeof (rawCmd as { operationId?: unknown }).operationId === "string"
          ? ((rawCmd as { operationId: string }).operationId.trim() || "invalid-op")
          : "invalid-op";
      return this.reject(
        fallbackOpId,
        "INVALID_PATCH_VALUE",
        parsed.error.issues.map((i) => i.message).join("; "),
        "unknown",
      );
    }

    const cmd = parsed.data;
    const scope = impactScopeForTarget(cmd.target);

    if (this.closed) {
      return this.reject(cmd.operationId, "SESSION_CLOSED", "CreatorSession is closed", scope, cmd.applyPolicy);
    }
    if (cmd.projectSessionEpoch !== this.projectSessionEpoch) {
      return this.reject(
        cmd.operationId,
        "STALE_EPOCH",
        `Stale projectSessionEpoch=${cmd.projectSessionEpoch}; active epoch is ${this.projectSessionEpoch}`,
        scope,
        cmd.applyPolicy,
      );
    }

    if (cmd.target.kind === "asset_slot" || cmd.target.kind === "ui_skin") {
      return this.reject(cmd.operationId, "UNDECLARED_TARGET",
        "Asset slots require verified asset adoption; raw path/hash patches are unsupported", scope, cmd.applyPolicy);
    }
    const existing = this.processedOpResults.get(cmd.operationId);
    if (existing) {
      if (this.processedOpFingerprints.get(cmd.operationId) !== this.commandFingerprint(cmd)) {
        return this.reject(cmd.operationId, "INVALID_PATCH_VALUE", "operationId was already used for a different command", scope, cmd.applyPolicy);
      }
      return { result: existing, snapshot: this.getSnapshot() };
    }

    if (cmd.expectedDocumentRevision !== this.documentRevision) {
      return this.reject(
        cmd.operationId,
        "REVISION_CONFLICT",
        `Expected documentRevision=${cmd.expectedDocumentRevision}, actual=${this.documentRevision}`,
        scope,
        cmd.applyPolicy,
      );
    }

    return this.applyValidatedCommand(cmd, { recordHistory: true, startMs, deferPersistence });
  }

  private commandFingerprint(cmd: EditCommand): string {
    return canonicalJson({ target: cmd.target, patch: cmd.patch, applyPolicy: cmd.applyPolicy });
  }

  private async applyValidatedCommand(
    cmd: EditCommand,
    opts: {
      recordHistory: boolean;
      startMs: number;
      deferPersistence?: boolean;
      allowVerifiedAssetSlot?: boolean;
      previousUiSkinDescriptorHash?: string | null;
      unmaterializedUiSkinSlots?: readonly string[];
    },
  ): Promise<DispatchEditCommandResponse> {
    const scope = impactScopeForTarget(cmd.target);
    const normalizedPatch: EditPatchRecord = {};
    const inversePatch: EditPatchRecord = {};
    let effectivePolicy: EditCommandApplyPolicy = cmd.applyPolicy;

    const nextValues = { ...this.documentView.values };
    const nextEntities = this.documentView.entities.map((e) => ({
      ...e,
      props: { ...e.props },
    }));
    const nextSlots = this.documentView.assetSlots.map((s) => ({ ...s }));
    let nextUiSkinDescriptors = this.documentView.uiSkinDescriptors;
    const nextOverlay = structuredClone(this.entityPatchOverlay);
    let nextArtRecipeId = this.documentView.artRecipeId;

    if (cmd.target.kind === "param") {
      const specByKey = new Map(this.documentView.specs.map((s) => [s.key, s]));
      for (const [key, rawVal] of Object.entries(cmd.patch)) {
        if (cmd.target.key && key !== cmd.target.key) {
          return this.reject(
            cmd.operationId,
            "UNDECLARED_PROP",
            `Patch key "${key}" does not match targeted parameter "${cmd.target.key}"`,
            "unknown",
            cmd.applyPolicy,
          );
        }
        if (key === "artRecipeId") {
          const parsedRecipe = ArtRecipeFamilyIdSchema.safeParse(rawVal);
          if (!parsedRecipe.success) {
            return this.reject(
              cmd.operationId,
              "INVALID_PATCH_VALUE",
              `Unknown ArtRecipe family "${String(rawVal)}"`,
              scope,
              cmd.applyPolicy,
            );
          }
          const prevRecipeId = nextArtRecipeId ?? "sunlit-craft-ceramic";
          normalizedPatch.artRecipeId = parsedRecipe.data;
          inversePatch.artRecipeId = prevRecipeId;
          nextArtRecipeId = parsedRecipe.data;
          continue;
        }
        const spec = specByKey.get(key);
        if (!spec) {
          return this.reject(
            cmd.operationId,
            "UNDECLARED_PROP",
            `Undeclared tuning parameter "${key}"`,
            "unknown",
            cmd.applyPolicy,
          );
        }
        const sanitized = sanitizeParamAgainstSpec(spec, rawVal);
        if (!sanitized.ok) {
          return this.reject(cmd.operationId, "INVALID_PATCH_VALUE", sanitized.reason, scope, cmd.applyPolicy);
        }
        const prevVal = nextValues[key] ?? spec.defaultValue;
        normalizedPatch[key] = sanitized.value;
        inversePatch[key] = prevVal;
        nextValues[key] = sanitized.value;

        // Keep any camera/entity mirrored prop synchronized when a tuning key changes.
        for (const ent of nextEntities) {
          if (ent.tuningKeys.includes(key) && ent.editableProps.some((p) => p.key === key)) {
            ent.props[key] = sanitized.value;
            nextOverlay[ent.entityId] = { ...(nextOverlay[ent.entityId] ?? {}), [key]: sanitized.value };
          }
        }
      }
    } else if (cmd.target.kind === "ui_skin") {
      const { descriptorPath, emblemSlotId, frameSlotId } = cmd.target;
      if (!opts.allowVerifiedAssetSlot || emblemSlotId === frameSlotId) {
        return this.reject(cmd.operationId, "UNDECLARED_TARGET", "UI skins require verified adoption", scope);
      }
      const descriptorHash = UiSkinSha256Schema.nullable().safeParse(cmd.patch.descriptorHash);
      if (!descriptorHash.success) {
        return this.reject(cmd.operationId, "INVALID_PATCH_VALUE", "Invalid UI skin descriptor hash", scope);
      }
      for (const [role, slotId] of [["emblem", emblemSlotId], ["frame", frameSlotId]] as const) {
        const pathKey = `${role}Path`;
        const hashKey = `${role}Hash`;
        const slot = nextSlots.find((entry) => entry.slotId === slotId);
        const rawPath = cmd.patch[pathKey];
        const rawHash = cmd.patch[hashKey];
        if (!slot || typeof rawPath !== "string" || typeof rawHash !== "string") {
          return this.reject(cmd.operationId, "INVALID_PATCH_VALUE", `Invalid UI skin ${role} binding`, scope);
        }
        const nextPath = assertSafeRelativePosixPath(rawPath.replace(/^\.\//, ""));
        const nextHash = rawHash.toLowerCase();
        if (!opts.recordHistory && !opts.unmaterializedUiSkinSlots?.includes(slotId)) {
          const verified = await this.assetAdoptionVerifier?.verifyReference(nextPath, UiSkinSha256Schema.parse(nextHash));
          if (this.closed || !verified?.verified) {
            return this.reject(cmd.operationId, "INVALID_PATCH_VALUE", verified?.reason ?? "Skin asset cannot be restored", scope);
          }
        }
        normalizedPatch[pathKey] = rawPath;
        normalizedPatch[hashKey] = rawHash;
        inversePatch[pathKey] = slot.adoptedPath;
        inversePatch[hashKey] = slot.adoptedHash;
        slot.adoptedPath = rawPath;
        slot.adoptedHash = rawHash;
      }
      if (!opts.recordHistory && descriptorHash.data) {
        const verified = await this.assetAdoptionVerifier?.verifyReference(descriptorPath, descriptorHash.data);
        if (this.closed || !verified?.verified) {
          return this.reject(cmd.operationId, "INVALID_PATCH_VALUE", verified?.reason ?? "Skin descriptor cannot be restored", scope);
        }
      }
      inversePatch.descriptorHash = nextUiSkinDescriptors && Object.hasOwn(nextUiSkinDescriptors, descriptorPath)
        ? nextUiSkinDescriptors[descriptorPath]!
        : opts.previousUiSkinDescriptorHash ?? null;
      normalizedPatch.descriptorHash = descriptorHash.data;
      nextUiSkinDescriptors = { ...nextUiSkinDescriptors, [descriptorPath]: descriptorHash.data };
    } else if (cmd.target.kind === "asset_slot") {
      if (!opts.allowVerifiedAssetSlot) {
        // Asset adoption must verify bytes, provenance and slot contracts through the verified adoption command path.
        return this.reject(cmd.operationId, "UNDECLARED_TARGET",
          "Asset slots require verified asset adoption; raw path/hash patches are unsupported", "asset_slot", cmd.applyPolicy);
      }
      const targetSlotId = cmd.target.slotId;
      const slotIdx = nextSlots.findIndex((s) => s.slotId === targetSlotId);
      if (slotIdx === -1) {
        return this.reject(
          cmd.operationId,
          "UNDECLARED_TARGET",
          `Unknown asset slot "${targetSlotId}"`,
          "asset_slot",
          cmd.applyPolicy,
        );
      }
      const nextPath = cmd.patch.adoptedPath;
      const nextHash = cmd.patch.adoptedHash;
      if (typeof nextPath !== "string" || typeof nextHash !== "string" || Object.keys(cmd.patch).length !== 2) {
        return this.reject(
          cmd.operationId,
          "INVALID_PATCH_VALUE",
          "Verified asset slot command requires adoptedPath and adoptedHash strings",
          "asset_slot",
          cmd.applyPolicy,
        );
      }
      if (!opts.recordHistory) {
        const reference = await this.assetAdoptionVerifier?.verifyReference(nextPath, nextHash);
        if (this.closed || !reference?.verified) {
          return this.reject(cmd.operationId, this.closed ? "SESSION_CLOSED" : "INVALID_PATCH_VALUE",
            reference?.reason ?? "Verified asset reference cannot be restored", "asset_slot", cmd.applyPolicy);
        }
      }
      const prevSlot = nextSlots[slotIdx]!;
      normalizedPatch.adoptedPath = nextPath;
      normalizedPatch.adoptedHash = nextHash;
      inversePatch.adoptedPath = prevSlot.adoptedPath;
      inversePatch.adoptedHash = prevSlot.adoptedHash;
      nextSlots[slotIdx] = {
        ...prevSlot,
        adoptedPath: nextPath,
        adoptedHash: nextHash,
      };
    } else {
      // entity_prop | camera | material | transform
      const resolvedEntityId =
        cmd.target.kind === "camera"
          ? (cmd.target.entityId ?? cmd.target.cameraId ?? this.documentView.cameraEntityId ??
              nextEntities.find((e) => e.kind === "camera")?.entityId)
          : cmd.target.entityId;
      const entity = resolvedEntityId
        ? nextEntities.find((e) => e.entityId === resolvedEntityId)
        : undefined;
      if (!entity) {
        return this.reject(
          cmd.operationId,
          "UNDECLARED_TARGET",
          `Unknown entity target "${resolvedEntityId ?? "(none)"}"`,
          "unknown",
          cmd.applyPolicy,
        );
      }

      const propSpecByKey = new Map(entity.editableProps.map((p) => [p.key, p]));
      const paramSpecByKey = new Map(this.documentView.specs.map((s) => [s.key, s]));

      for (const [key, rawVal] of Object.entries(cmd.patch)) {
        const propSpec = propSpecByKey.get(key);
        if (propSpec) {
          const sanitized = sanitizePropAgainstSpec(propSpec, rawVal);
          if (!sanitized.ok) {
            return this.reject(cmd.operationId, "INVALID_PATCH_VALUE", sanitized.reason, scope, cmd.applyPolicy);
          }
          const prevVal =
            Object.hasOwn(entity.props, key)
              ? entity.props[key]!
              : (propSpec.defaultValue ?? (propSpec.type === "boolean" ? false : propSpec.type === "number" ? (propSpec.min ?? 0) : ""));
          normalizedPatch[key] = sanitized.value;
          inversePatch[key] = prevVal;
          entity.props[key] = sanitized.value;
          nextOverlay[entity.entityId] = {
            ...(nextOverlay[entity.entityId] ?? {}),
            [key]: sanitized.value,
          };
          if (propSpec.applyPolicy === "next_restart") {
            effectivePolicy = "next_restart";
          }
          // Mirror into config values when the key is also a declared tuning spec.
          const mirroredParam = paramSpecByKey.get(key);
          if (mirroredParam && entity.tuningKeys.includes(key) && (typeof sanitized.value === "number" || typeof sanitized.value === "boolean")) {
            nextValues[key] = sanitized.value;
          }
          continue;
        }

        // Allow camera target to patch declared tuningKeys bound to the camera entity
        if (cmd.target.kind === "camera" && entity.tuningKeys.includes(key)) {
          const paramSpec = paramSpecByKey.get(key);
          if (paramSpec) {
            const sanitized = sanitizeParamAgainstSpec(paramSpec, rawVal);
            if (!sanitized.ok) {
              return this.reject(cmd.operationId, "INVALID_PATCH_VALUE", sanitized.reason, scope, cmd.applyPolicy);
            }
            const prevVal = nextValues[key] ?? paramSpec.defaultValue;
            normalizedPatch[key] = sanitized.value;
            inversePatch[key] = prevVal;
            nextValues[key] = sanitized.value;
            entity.props[key] = sanitized.value;
            nextOverlay[entity.entityId] = {
              ...(nextOverlay[entity.entityId] ?? {}),
              [key]: sanitized.value,
            };
            continue;
          }
        }

        return this.reject(
          cmd.operationId,
          "UNDECLARED_PROP",
          `Property "${key}" is not declared on entity "${entity.entityId}"`,
          "unknown",
          cmd.applyPolicy,
        );
      }
    }

    // Check if any value actually changed
    let hasChange = false;
    for (const [key, nextVal] of Object.entries(normalizedPatch)) {
      if (!Object.is(inversePatch[key], nextVal)) {
        hasChange = true;
        break;
      }
    }

    if (!hasChange) {
      const noOpInverse: EditCommand = EditCommandSchema.parse({
        operationId: `inv-${cmd.operationId}`,
        projectSessionEpoch: this.projectSessionEpoch,
        expectedDocumentRevision: this.documentRevision,
        target: cmd.target,
        patch: inversePatch,
        applyPolicy: effectivePolicy,
        source: "undo_redo",
        ...(cmd.label ? { label: cmd.label } : {}),
      });
      const result = EditCommandResultSchema.parse({
        status: "accepted",
        operationId: cmd.operationId,
        normalizedPatch,
        inverseCommand: noOpInverse,
        impactScope: scope,
        documentRevision: this.documentRevision,
        requiresBuild: false,
        applyPolicy: effectivePolicy,
        coalesced: true,
        persistedMs: Math.round((performance.now() - opts.startMs) * 100) / 100,
      });
      this.processedOpFingerprints.set(cmd.operationId, this.commandFingerprint(cmd));
      this.processedOpResults.set(cmd.operationId, result);
      if (opts.recordHistory && !opts.deferPersistence) await this.persistAtomic();
      result.persistedMs = Math.round((performance.now() - opts.startMs) * 100) / 100;
      return { result, snapshot: this.getSnapshot() };
    }

    const skinUndoBaseline = cmd.target.kind === "ui_skin"
      ? { sourceRev: this.baseSourceRev, dirty: this.dirty }
      : undefined;
    const nextRevision = this.documentRevision + 1;
    this.documentRevision = nextRevision;
    this.dirty = true;
    this.entityPatchOverlay = nextOverlay;
    this.documentView = EditableDocumentViewSchema.parse({
      ...this.documentView,
      ...(nextArtRecipeId ? { artRecipeId: nextArtRecipeId } : {}),
      documentRevision: nextRevision,
      values: nextValues,
      entities: nextEntities,
      assetSlots: nextSlots,
      ...(nextUiSkinDescriptors ? { uiSkinDescriptors: nextUiSkinDescriptors } : {}),
      updatedAt: new Date().toISOString(),
    });

    const normalizedForward: EditCommand = EditCommandSchema.parse({
      ...cmd,
      patch: normalizedPatch,
      applyPolicy: effectivePolicy,
    });
    const inverseCommand: EditCommand = EditCommandSchema.parse({
      operationId: `inv-${cmd.operationId}`,
      projectSessionEpoch: this.projectSessionEpoch,
      expectedDocumentRevision: nextRevision,
      target: cmd.target,
      patch: inversePatch,
      applyPolicy: effectivePolicy,
      source: "undo_redo",
      ...(cmd.label ? { label: `Undo: ${cmd.label}` } : {}),
    });

    let coalesced = false;
    if (opts.recordHistory) {
      const targetKey = targetIdentityKey(cmd.target);
      const top = this.undoStack.at(-1);
      if (
        cmd.coalesceKey &&
        top &&
        top.inverseCommand.expectedDocumentRevision > this.sealedDocumentRevision &&
        top.coalesceKey === cmd.coalesceKey &&
        top.targetKey === targetKey
      ) {
        // Coalesce rapid drags into 1 undo step: keep original pre-drag inverse patch for touched keys!
        const mergedInversePatch: EditPatchRecord = { ...inversePatch, ...top.inverseCommand.patch };
        const mergedForwardPatch: EditPatchRecord = { ...top.forwardCommand.patch, ...normalizedPatch };
        this.undoStack[this.undoStack.length - 1] = {
          coalesceKey: cmd.coalesceKey,
          targetKey,
          forwardCommand: EditCommandSchema.parse({
            ...normalizedForward,
            patch: mergedForwardPatch,
          }),
          inverseCommand: EditCommandSchema.parse({
            ...top.inverseCommand,
            expectedDocumentRevision: nextRevision,
            patch: mergedInversePatch,
          }),
        };
        coalesced = true;
      } else {
        this.undoStack.push({
          ...(cmd.coalesceKey ? { coalesceKey: cmd.coalesceKey } : {}),
          targetKey,
          forwardCommand: normalizedForward,
          inverseCommand,
          ...(opts.allowVerifiedAssetSlot ? { verifiedAssetAdoption: true } : {}),
          ...(opts.unmaterializedUiSkinSlots?.length ? { unmaterializedUiSkinSlots: opts.unmaterializedUiSkinSlots } : {}),
          ...(skinUndoBaseline ? { skinUndoBaseline } : {}),
        });
        if (this.undoStack.length > MAX_UNDO_ENTRIES) {
          this.undoStack.splice(0, this.undoStack.length - MAX_UNDO_ENTRIES);
        }
      }
      this.redoStack = [];
    }

    const persistedMs = Math.round((performance.now() - opts.startMs) * 100) / 100;

    const result = EditCommandResultSchema.parse({
      status: "accepted",
      operationId: cmd.operationId,
      normalizedPatch,
      inverseCommand,
      impactScope: scope,
      documentRevision: nextRevision,
      requiresBuild: false,
      applyPolicy: effectivePolicy,
      ...(coalesced ? { coalesced: true } : {}),
      persistedMs,
    });
    this.processedOpFingerprints.set(cmd.operationId, this.commandFingerprint(cmd));
    this.processedOpResults.set(cmd.operationId, result);
    if (opts.recordHistory && !opts.deferPersistence) {
      await this.persistAtomic();
      result.persistedMs = Math.round((performance.now() - opts.startMs) * 100) / 100;
      this.emitSnapshot();
    }
    return { result, snapshot: this.getSnapshot() };
  }

  undo(projectSessionEpoch = this.projectSessionEpoch, expectedOperationId?: string): Promise<DispatchEditCommandResponse & { appliedCommand?: EditCommand }> {
    return this.serialize(() => this.undoLocked(projectSessionEpoch, expectedOperationId));
  }

  discardDraft(projectSessionEpoch: number, documentRevision: number): Promise<DispatchEditCommandResponse> {
    return this.serialize(async () => {
      const startMs = performance.now();
      const operationId = `discard-draft-${randomUUID().slice(0, 8)}`;
      if (this.closed || projectSessionEpoch !== this.projectSessionEpoch || documentRevision !== this.documentRevision) {
        return this.reject(operationId, "STALE_EPOCH", "The draft changed before it could be discarded", "unknown");
      }

      this.documentRevision++;
      this.documentView = { ...cloneDocumentView(this.baseDocument), documentRevision: this.documentRevision, updatedAt: new Date().toISOString() };
      this.dirty = false;
      this.entityPatchOverlay = {};
      this.postCommitHandoff = null;
      this.undoStack = [];
      this.redoStack = [];
      this.activeRuntimeRevision = 0;
      this.lastStageAckRevision = 0;
      this.processedOpResults.clear();
      this.processedOpFingerprints.clear();
      await this.persistAtomic();
      this.emitSnapshot();
      return {
        result: EditCommandResultSchema.parse({
          status: "accepted", operationId, impactScope: "unknown", documentRevision: this.documentRevision,
          requiresBuild: false, applyPolicy: "live", persistedMs: Math.round(performance.now() - startMs),
        }),
        snapshot: this.getSnapshot(),
      };
    });
  }

  undoIfCurrent(operationId: string, expectedDocumentRevision: number): Promise<void> {
    return this.serialize(async () => {
      if (this.documentRevision !== expectedDocumentRevision ||
          this.undoStack.at(-1)?.forwardCommand.operationId !== operationId) return;
      await this.undoLocked();
    });
  }

  private async undoLocked(
    projectSessionEpoch = this.projectSessionEpoch,
    expectedOperationId?: string,
  ): Promise<DispatchEditCommandResponse & { appliedCommand?: EditCommand }> {
    const startMs = performance.now();
    const opId = `undo-${randomUUID().slice(0, 8)}`;
    if (this.closed) {
      return this.reject(opId, "SESSION_CLOSED", "CreatorSession is closed", "unknown");
    }
    if (projectSessionEpoch !== this.projectSessionEpoch) {
      return this.reject(
        opId,
        "STALE_EPOCH",
        `Stale projectSessionEpoch=${projectSessionEpoch}; active epoch is ${this.projectSessionEpoch}`,
        "unknown",
      );
    }
    if (expectedOperationId !== undefined && this.undoStack.at(-1)?.forwardCommand.operationId !== expectedOperationId) {
      return this.reject(opId, "REVISION_CONFLICT", "The asset preview is no longer the latest edit", "asset_slot");
    }
    const entry = this.undoStack.pop();
    if (!entry) {
      return this.reject(opId, "NO_OP", "Nothing to undo", "unknown");
    }
    const commandToRun: EditCommand = EditCommandSchema.parse({
      ...entry.inverseCommand,
      operationId: opId,
      projectSessionEpoch: this.projectSessionEpoch,
      expectedDocumentRevision: this.documentRevision,
      source: "undo_redo",
    });
    const outcome = await this.applyValidatedCommand(commandToRun, {
      recordHistory: false,
      startMs,
      ...(entry.verifiedAssetAdoption ? { allowVerifiedAssetSlot: true } : {}),
      ...(entry.unmaterializedUiSkinSlots ? { unmaterializedUiSkinSlots: entry.unmaterializedUiSkinSlots } : {}),
    });
    if (outcome.result.status !== "accepted") {
      this.undoStack.push(entry);
      return { ...outcome, snapshot: this.getSnapshot() };
    }
    this.redoStack.push(entry);
    if (entry.skinUndoBaseline?.sourceRev === this.baseSourceRev) this.dirty = entry.skinUndoBaseline.dirty;
    await this.persistAtomic();
    this.emitSnapshot();
    return {
      result: outcome.result,
      snapshot: this.getSnapshot(),
      appliedCommand: commandToRun,
    };
  }

  redo(projectSessionEpoch = this.projectSessionEpoch): Promise<DispatchEditCommandResponse & { appliedCommand?: EditCommand }> {
    return this.serialize(() => this.redoLocked(projectSessionEpoch));
  }

  private async redoLocked(
    projectSessionEpoch = this.projectSessionEpoch,
  ): Promise<DispatchEditCommandResponse & { appliedCommand?: EditCommand }> {
    const startMs = performance.now();
    const opId = `redo-${randomUUID().slice(0, 8)}`;
    if (this.closed) {
      return this.reject(opId, "SESSION_CLOSED", "CreatorSession is closed", "unknown");
    }
    if (projectSessionEpoch !== this.projectSessionEpoch) {
      return this.reject(
        opId,
        "STALE_EPOCH",
        `Stale projectSessionEpoch=${projectSessionEpoch}; active epoch is ${this.projectSessionEpoch}`,
        "unknown",
      );
    }
    const entry = this.redoStack.pop();
    if (!entry) {
      return this.reject(opId, "NO_OP", "Nothing to redo", "unknown");
    }
    const commandToRun: EditCommand = EditCommandSchema.parse({
      ...entry.forwardCommand,
      operationId: opId,
      projectSessionEpoch: this.projectSessionEpoch,
      expectedDocumentRevision: this.documentRevision,
      source: "undo_redo",
    });
    const outcome = await this.applyValidatedCommand(commandToRun, {
      recordHistory: false,
      startMs,
      ...(entry.verifiedAssetAdoption ? { allowVerifiedAssetSlot: true } : {}),
    });
    if (outcome.result.status !== "accepted") {
      this.redoStack.push(entry);
      return { ...outcome, snapshot: this.getSnapshot() };
    }
    this.undoStack.push({ ...entry, inverseCommand: outcome.result.inverseCommand ?? entry.inverseCommand });
    await this.persistAtomic();
    this.emitSnapshot();
    return {
      result: outcome.result,
      snapshot: this.getSnapshot(),
      appliedCommand: commandToRun,
    };
  }

  ackStageRevision(input: AckStageRevisionInput): Promise<AckStageRevisionResult> {
    return this.serialize(() => this.ackStageRevisionLocked(input));
  }

  private async ackStageRevisionLocked(input: AckStageRevisionInput): Promise<AckStageRevisionResult> {
    const ack = StagePatchAckSchema.parse({
      ok: input.ok,
      ...(input.operationId ? { operationId: input.operationId } : {}),
      appliedRevision: input.appliedRevision,
      ...(input.entityId ? { entityId: input.entityId } : {}),
      appliedProps: input.appliedProps ?? {},
      applyPolicy: input.applyPolicy ?? "live",
      ...(input.error ? { error: input.error } : {}),
    });

    if (this.closed) {
      return { accepted: false, reason: "SESSION_CLOSED", ack, snapshot: this.getSnapshot() };
    }
    if (input.projectSessionEpoch !== this.projectSessionEpoch) {
      return { accepted: false, reason: "STALE_EPOCH", ack, snapshot: this.getSnapshot() };
    }
    if (!ack.ok) {
      return {
        accepted: false,
        reason: ack.error ?? "STAGE_PATCH_REJECTED",
        ack,
        snapshot: this.getSnapshot(),
      };
    }
    if (ack.appliedRevision > this.documentRevision) {
      return {
        accepted: false,
        reason: `Stage ACK revision ${ack.appliedRevision} exceeds documentRevision ${this.documentRevision}`,
        ack,
        snapshot: this.getSnapshot(),
      };
    }
    if (ack.appliedRevision < this.lastStageAckRevision) {
      return {
        accepted: false,
        reason: `Ignored late/out-of-order stage ACK revision ${ack.appliedRevision} < ${this.lastStageAckRevision}`,
        ack,
        snapshot: this.getSnapshot(),
      };
    }

    const accepted = ack.operationId ? this.processedOpResults.get(ack.operationId) : undefined;
    const target = accepted?.inverseCommand?.target;
    const expectedEntity = target && target.kind !== "param" && target.kind !== "asset_slot" && target.kind !== "ui_skin"
      ? (target.kind === "camera" ? target.entityId ?? target.cameraId ?? this.documentView.cameraEntityId : target.entityId) : undefined;
    if (target?.kind === "ui_skin" || (expectedEntity && expectedEntity !== ack.entityId) || !accepted ||
        accepted.status !== "accepted" || accepted.documentRevision !== ack.appliedRevision ||
        accepted.applyPolicy !== ack.applyPolicy ||
        Object.keys(accepted.normalizedPatch ?? {}).length !== Object.keys(ack.appliedProps).length ||
        Object.entries(accepted.normalizedPatch ?? {}).some(([key, value]) => !Object.is(value, ack.appliedProps[key]))) {
      return { accepted: false, reason: "ACK_COMMAND_MISMATCH", ack, snapshot: this.getSnapshot() };
    }

    const changed =
      ack.appliedRevision !== this.lastStageAckRevision ||
      (ack.applyPolicy === "live" && ack.appliedRevision !== this.activeRuntimeRevision);

    const previousAckRevision = this.lastStageAckRevision;
    const previousRuntimeRevision = this.activeRuntimeRevision;
    this.lastStageAckRevision = ack.appliedRevision;
    if (ack.applyPolicy === "live") {
      this.activeRuntimeRevision = ack.appliedRevision;
    }
    if (changed) {
      // Dispatch already persisted the draft files. The ACK only advances journal revisions.
      try {
        await this.persistAtomic({ journalOnly: true });
      } catch (error) {
        this.lastStageAckRevision = previousAckRevision;
        this.activeRuntimeRevision = previousRuntimeRevision;
        throw error;
      }
      this.emitSnapshot();
    }
    return { accepted: true, ack, snapshot: this.getSnapshot() };
  }

  createCheckpoint(opts: CreateCheckpointOptions = {}): Promise<CreatorCheckpointResult> {
    return this.serialize(() => this.createCheckpointLocked(opts));
  }

  private async createCheckpointLocked(opts: CreateCheckpointOptions): Promise<CreatorCheckpointResult> {
    const startMs = performance.now();
    if (this.closed) {
      return CreatorCheckpointResultSchema.parse({
        ok: false,
        documentRevision: this.documentRevision,
        committedRevision: null,
        persistedMs: Math.round((performance.now() - startMs) * 100) / 100,
        snapshot: this.getSnapshot(),
        reason: "CreatorSession is closed",
      });
    }
    if (
      opts.projectSessionEpoch !== undefined &&
      opts.projectSessionEpoch !== this.projectSessionEpoch
    ) {
      return CreatorCheckpointResultSchema.parse({
        ok: false,
        documentRevision: this.documentRevision,
        committedRevision: null,
        persistedMs: Math.round((performance.now() - startMs) * 100) / 100,
        snapshot: this.getSnapshot(),
        reason: `Stale projectSessionEpoch=${opts.projectSessionEpoch}`,
      });
    }

    const configDraft = this.getConfigDraft();
    const overlay = this.getEntityPatchOverlay();
    let sourceRev: string | undefined;
    let committedRevision: number | null = null;
    if (opts.persistToCas) {
      const casOutcome = await opts.persistToCas({
        configDraft,
        entityPatchOverlay: overlay,
        documentView: cloneDocumentView(this.documentView),
      });
      sourceRev = casOutcome.sourceRev;
      committedRevision = casOutcome.committedRevision;
    }

    const checkpointId = `chk-${this.documentRevision}-${randomUUID().slice(0, 8)}`;
    const checkpointsPath = path.join(this.sessionDir, CHECKPOINTS_FILE);
    const existing = (await tryReadJson<CreatorCheckpointRecord[]>(checkpointsPath)) ?? [];
    const record: CreatorCheckpointRecord = {
      checkpointId,
      projectId: this.projectId,
      documentRevision: this.documentRevision,
      ...(sourceRev ? { sourceRev } : {}),
      committedRevision,
      ...(opts.label ? { label: opts.label } : {}),
      createdAt: new Date().toISOString(),
    };
    existing.push(record);

    this.lastCheckpointId = checkpointId;
    this.dirty = false;
    this.postCommitHandoff = null;
    if (committedRevision !== null) {
      this.baseConfig = structuredClone(configDraft);
      this.sealedDocumentRevision = this.documentRevision;
    }

    await this.enqueuePersist(async () => {
      await atomicWriteJson(checkpointsPath, existing);
      await this.writeJournalFilesLocked();
    });
    this.emitSnapshot();

    return CreatorCheckpointResultSchema.parse({
      ok: true,
      checkpointId,
      documentRevision: this.documentRevision,
      committedRevision,
      persistedMs: Math.round((performance.now() - startMs) * 100) / 100,
      snapshot: this.getSnapshot(),
    });
  }

  private enqueuePersist(task: () => Promise<void>): Promise<void> {
    const next = this.persistChain.then(task, task);
    this.persistChain = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  private async writeJournalFilesLocked(options?: { journalOnly?: boolean }): Promise<void> {
    const journal: PersistedCreatorSessionJournal = {
      schemaVersion: 1,
      projectId: this.projectId,
      baseSourceRev: this.baseSourceRev,
      documentRevision: this.documentRevision,
      sealedDocumentRevision: this.sealedDocumentRevision,
      activeRuntimeRevision: this.activeRuntimeRevision,
      lastStageAckRevision: this.lastStageAckRevision,
      dirty: this.dirty,
      lastCheckpointId: this.lastCheckpointId,
      documentView: cloneDocumentView(this.documentView),
      undoStack: structuredClone(this.undoStack),
      redoStack: structuredClone(this.redoStack),
      entityPatchOverlay: structuredClone(this.entityPatchOverlay),
      ...(this.postCommitHandoff ? { postCommitHandoff: structuredClone(this.postCommitHandoff) } : {}),
      processedOpResults: [...this.processedOpResults],
      processedOpFingerprints: [...this.processedOpFingerprints],
      updatedAt: new Date().toISOString(),
    };
    if (!options?.journalOnly) {
      const configDraft = this.getConfigDraft();
      // Commit the journal last so a failed derived write cannot leave a durable
      // command that was reported failed.
      const derivedWrites = await Promise.allSettled([
        atomicWriteJson(path.join(this.sessionDir, CONFIG_DRAFT_FILE), configDraft),
        atomicWriteJson(path.join(this.sessionDir, ENTITY_PATCHES_FILE), this.entityPatchOverlay),
        ...(this.syncWorkspaceConfig
          ? [atomicWriteJson(path.join(this.workspaceDir, "src", "config.json"), configDraft)]
          : []),
      ]);
      for (const write of derivedWrites) {
        if (write.status === "rejected") throw write.reason;
      }
    }
    await atomicWriteJson(path.join(this.sessionDir, JOURNAL_FILE), journal);
  }

  private persistAtomic(options?: { journalOnly?: boolean }): Promise<void> {
    return this.enqueuePersist(() => this.writeJournalFilesLocked(options));
  }
}
