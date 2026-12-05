import { randomUUID } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import { lstat, open, readFile, realpath, writeFile } from "node:fs/promises";
import path from "node:path";
import { performance } from "node:perf_hooks";
import {
  DesignConstraintsSchema,
  GameConfigSchema,
  GameplayModeSchema,
  TurnCommandSchema,
  buildBoundThreeLookSpec,
  canonicalJson,
  evaluatePromotionGate,
  formatDirectorSpecPromptBlock,
  formatGameplayDepthPromptLines,
  formatPlaytestFailureDiagnosisZh,
  type AiRepairFeedback,
  type BuiltArtifact,
  type CodingSkill,
  type CodingSession,
  type DesignConstraints,
  type ExperienceProbe,
  type EngineAdapter,
  type FailedCandidateBaseline,
  type FailedPlaytestDiagnosis,
  type FailedPlaytestFrame,
  type GeneratedTurnImage,
  type PersistedEditableDocument,
  type PlaytestEvidence,
  type PlaytestProfile,
  type ProjectMeta,
  type ResolvedVerificationTrack,
  type RevisionRecord,
  type RuntimeEvent,
  type SessionSnapshot,
  type TurnCommand,
  type TurnEffortMode,
  type TurnVerificationTrack,
  type UserPromptImageAttachment,
  type ViewportId,
  type WorkspaceEditConflict,
} from "@pressmake/protocol";
import { verifyBuiltArtifactOnDisk } from "@pressmake/protocol/node";
import { adoptCandidateIntoSlot } from "./assets.js";
import { createVisibleChatTurn } from "./chat-history.js";
import {
  LedgerConflictError,
  LocalLedger,
  PromotionGateError,
  buildPlaytestProfileWithDesignProbes,
  canReuseParentEvidenceForDesignProbes,
  computeProjectPolicyHash,
} from "./ledger.js";
import { isProcessAlive, withExclusiveWorkspaceLock } from "./lock.js";
import { SandboxViolationError, assertNoSymlinkPath, createRestrictedWorkspaceOps, isOutsideRoot } from "./sandbox.js";
import { LocalCasStore, listChangedSourceEntries } from "./store.js";
import type { OrchestratorCompilationProvider } from "./compilation-provider.js";
import { classifyTurnTrack } from "./track-classifier.js";

export { buildPlaytestProfileWithDesignProbes, canReuseParentEvidenceForDesignProbes } from "./ledger.js";

export class LockedRuleViolationError extends Error {
  readonly code = "LOCKED_RULE_VIOLATION" as const;
  readonly violatedRuleIds: readonly string[];
  constructor(message: string, violatedRuleIds: readonly string[] = [], readonly canAuthorize = false) {
    super(message);
    this.name = "LockedRuleViolationError";
    this.violatedRuleIds = violatedRuleIds;
  }
}

export class WorkspaceEditConflictError extends Error {
  readonly code = "MANUAL_EDIT_CONFLICT";

  constructor(message: string, readonly workspaceConflict: WorkspaceEditConflict, cause?: unknown) {
    super(`MANUAL_EDIT_CONFLICT: ${message}`, { cause });
    this.name = "WorkspaceEditConflictError";
  }
}

class StaleFailureCandidateError extends Error {
  readonly code = "STALE_FAILURE_CANDIDATE";

  constructor(message = "The failed candidate no longer matches the active project baseline. Retry from the current version.") {
    super(message);
  }
}

function assertNotAborted(signal?: AbortSignal, phase = "before commit"): void {
  if (!signal?.aborted) return;
  const err = new Error(`Turn cancelled ${phase}`);
  err.name = "AbortError";
  (err as { code?: string }).code = "TURN_CANCELLED";
  throw err;
}

/**
 * Ensures a committed revision's built artifact exists and verifies intact on disk.
 * If an older cold revision's cached `artifacts/<digest>` directory was pruned by CAS GC while its
 * immutable `sourceRev` remains intact, deterministically rebuilds & re-seals it from `sourceRev`
 * strictly binding `expectedArtifactDigestHex` to the committed digest!
 */
export async function ensureSealedArtifactForRevision(params: {
  store: LocalCasStore;
  engine: EngineAdapter;
  revision: RevisionRecord;
  timeoutMs?: number;
  signal?: AbortSignal;
}): Promise<{ manifest: BuiltArtifact["manifest"]; filesDir: string }> {
  const { store, engine, revision, signal } = params;
  if (await store.hasCachedArtifact(revision.artifactDigestHex)) {
    try {
      const verified = await store.verifySealedArtifact(revision.artifactDigestHex);
      return { manifest: verified.manifest, filesDir: verified.filesDir };
    } catch {
      // Artifact file(s) may be corrupted while content-addressed blobs remain intact: self-heal atomically!
      // If manifest or backing blobs are also corrupted/missing, fail closed so corruption is surfaced!
      const healed = await store.repairSealedArtifactFromBlobs(revision.artifactDigestHex);
      return { manifest: healed.manifest, filesDir: healed.filesDir };
    }
  }
  // Metadata revisions keep the source that originally produced their verified artifact.
  const artifactSourceRev = revision.artifactSourceRev ?? revision.sourceRev;
  await store.verifySealedSource(artifactSourceRev);
  const staging = await store.createIsolatedStagingFromSourceRev(artifactSourceRev);
  try {
    const built = await engine.build(staging.stagingWorkspace, staging.stagingOutDir, {
      timeoutMs: params.timeoutMs ?? 60_000,
      ...(signal ? { signal } : {}),
    });
    const sealed = await store.sealBuiltOutput({
      rawOutDir: built.outDir,
      engineId: built.manifest.engineId,
      entry: built.manifest.entry,
      servingProfile: built.manifest.servingProfile,
      durationMs: built.durationMs,
      warnings: built.warnings,
      expectedArtifactDigestHex: revision.artifactDigestHex,
    });
    return { manifest: sealed.manifest, filesDir: sealed.outDir };
  } finally {
    await staging.cleanup();
  }
}

export interface PlaytestExecutor {
  readonly suiteVersion: string;
  run(params: {
    artifact: BuiltArtifact;
    profile: PlaytestProfile;
    seed: number;
    startSceneId: string;
    evidenceOutputDir: string;
    /** Optional base dir for storing portable relative POSIX frame paths in PlaytestEvidence. */
    evidenceBaseDir?: string;
    /** When true, runs fast single-viewport smoke boot/render verification for authorized fast_tweak turns. */
    fastSmoke?: boolean;
    turnToken?: string;
    signal?: AbortSignal;
  }): Promise<PlaytestEvidence>;
}

const MAX_REPAIR_SCREENSHOT_BYTES = 1_500_000;
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

async function readSafeEvidencePng(
  raw: string,
  evidenceOutDir: string,
  root: string,
  evidenceBaseDir: string | undefined,
  seen: Set<string>,
): Promise<{ name: string; dataUrl: string } | null> {
  const paths = path.isAbsolute(raw)
    ? [raw]
    : [path.resolve(evidenceOutDir, raw), ...(evidenceBaseDir ? [path.resolve(evidenceBaseDir, raw)] : [])];
  for (const candidate of paths) {
    try {
      const relative = path.relative(evidenceOutDir, candidate);
      const canonicalRelative = path.relative(root, candidate);
      if (isOutsideRoot(relative) && isOutsideRoot(canonicalRelative)) continue;
      await assertNoSymlinkPath(candidate, { leaf: "file" });
      const checked = await realpath(candidate);
      const fromRoot = path.relative(root, checked);
      if (!fromRoot || isOutsideRoot(fromRoot) || seen.has(checked)) continue;
      seen.add(checked);
      const st = await lstat(checked);
      if (!st.isFile() || st.size <= 16 || st.size > MAX_REPAIR_SCREENSHOT_BYTES) continue;
      const handle = await open(
        checked, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0) | (fsConstants.O_NONBLOCK ?? 0),
      );
      try {
        const opened = await handle.stat();
        if (!opened.isFile() || opened.dev !== st.dev || opened.ino !== st.ino || opened.size !== st.size) continue;
        const bytes = Buffer.alloc(st.size + 1);
        let offset = 0;
        while (offset < bytes.length) {
          const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset, offset);
          if (bytesRead === 0) break;
          offset += bytesRead;
        }
        if (offset === st.size && bytes.subarray(0, PNG_SIGNATURE.length).equals(PNG_SIGNATURE)) {
          return {
            name: path.basename(checked),
            dataUrl: `data:image/png;base64,${bytes.subarray(0, offset).toString("base64")}`,
          };
        }
      } finally {
        await handle.close();
      }
    } catch {
      // Evidence can be absent or unreadable without blocking repair.
    }
  }
  return null;
}

/** Reads up to four representative bounded PNGs from this playtest's own evidence directory. */
export async function readPlaytestScreenshotDataUrls(
  evidence: PlaytestEvidence,
  evidenceOutDir: string,
  evidenceBaseDir?: string,
  maxFrames = 4,
): Promise<string[]> {
  const frames = await readPlaytestFailedFrames(evidence, evidenceOutDir, evidenceBaseDir);
  return frames.slice(0, Math.max(0, maxFrames)).map(frame => frame.dataUrl);
}

/**
 * Reads up to four bounded PNG frames from this playtest's own evidence directory for
 * failure diagnosis UI & targeted resume-repair, prioritizing at least one desktop frame
 * and one mobile frame whenever available.
 */
export async function readPlaytestFailedFrames(
  evidence: PlaytestEvidence,
  evidenceOutDir: string,
  evidenceBaseDir?: string,
): Promise<FailedPlaytestFrame[]> {
  let root: string;
  try {
    await assertNoSymlinkPath(evidenceOutDir, { leaf: "directory" });
    root = await realpath(evidenceOutDir);
  } catch {
    return [];
  }

  const assertionViewport = new Map<string, ViewportId>();
  for (const a of evidence.assertions) {
    if (a.screenshotPath && !assertionViewport.has(a.screenshotPath)) {
      assertionViewport.set(a.screenshotPath, a.viewportId);
    }
  }
  const inferViewport = (rawPath: string): ViewportId | undefined => {
    const mapped = assertionViewport.get(rawPath);
    if (mapped) return mapped;
    const lower = path.basename(rawPath).toLowerCase();
    if (lower.includes("mobile")) return "mobile";
    if (lower.includes("desktop")) return "desktop";
    return undefined;
  };

  interface FrameCandidate {
    raw: string;
    viewportId?: ViewportId;
    failed: boolean;
  }
  const candidates: FrameCandidate[] = [];
  const seenRaw = new Set<string>();
  const pushCandidate = (raw: string | undefined, failed: boolean, explicitViewport?: ViewportId) => {
    if (!raw || seenRaw.has(raw)) return;
    seenRaw.add(raw);
    const viewportId = explicitViewport ?? inferViewport(raw);
    candidates.push({
      raw,
      ...(viewportId ? { viewportId } : {}),
      failed,
    });
  };

  for (const a of evidence.assertions) {
    if (!a.passed && a.screenshotPath) pushCandidate(a.screenshotPath, true, a.viewportId);
  }
  for (const phase of evidence.experienceProbe ? ["before-input", "action", "playing"] : ["playing", "action"]) {
    for (const vp of ["desktop", "mobile"] as const) {
      const match = evidence.contactSheetPaths.find(file => path.basename(file).endsWith(vp + "-" + phase + ".png"));
      pushCandidate(match, false, vp);
    }
  }
  for (const a of evidence.assertions) {
    if (a.passed && a.screenshotPath) pushCandidate(a.screenshotPath, false, a.viewportId);
  }
  for (const framePath of evidence.contactSheetPaths ?? []) {
    pushCandidate(framePath, false);
  }

  const result: FailedPlaytestFrame[] = [];
  const usedRaw = new Set<string>();
  const seenReal = new Set<string>();

  const tryPick = async (predicate: (c: FrameCandidate) => boolean): Promise<boolean> => {
    for (const c of candidates) {
      if (usedRaw.has(c.raw) || !predicate(c)) continue;
      usedRaw.add(c.raw);
      const read = await readSafeEvidencePng(c.raw, evidenceOutDir, root, evidenceBaseDir, seenReal);
      if (read) {
        result.push({
          name: read.name,
          ...(c.viewportId ? { viewportId: c.viewportId } : {}),
          dataUrl: read.dataUrl,
        });
        return true;
      }
    }
    return false;
  };

  const viewports = ["desktop", "mobile"] as const;
  for (const vp of viewports) await tryPick(c => c.failed && c.viewportId === vp);
  for (const vp of viewports) {
    if (!result.some(frame => frame.viewportId === vp)) await tryPick(c => c.viewportId === vp);
  }
  // Fill remaining slots (up to 4) prioritizing failed assertions, then remaining frames.
  while (result.length < 4) {
    if (await tryPick((c) => c.failed)) continue;
    if (await tryPick(() => true)) continue;
    break;
  }

  return result;
}

export interface TurnExecutionResult {
  attemptId: string;
  committed: boolean;
  replayed?: boolean;
  revision?: RevisionRecord;
  artifact?: BuiltArtifact;
  evidence?: PlaytestEvidence;
  keptRevision: number | null;
  /** True when SQLite commit succeeded but post-commit workspace sync failed and remains pending self-heal. */
  workspaceSyncPending?: boolean;
  /** Exact synchronous SQLite commit duration in milliseconds (measured for warm rollback SLA). */
  sqlCommitMs?: number;
  /** Locked rule IDs that require the creator's approval. */
  violatedRuleIds?: string[];
  lockedRuleCandidate?: FailedCandidateBaseline & { candidateSourceRev: string };
  /** Sealed CAS candidate snapshot preserved when an agent turn was cancelled or interrupted mid-run. */
  resumableCandidate?: FailedCandidateBaseline & { candidateSourceRev: string };
  /** Number of in-turn automatic AI self-repair rounds executed before settling. */
  repairAttempts?: number;
  /** Final concise assistant reply text for agent turns. */
  assistantMessage?: string;
  /** Images produced natively during the turn (e.g., Codex built-in imageGeneration). */
  generatedImages?: GeneratedTurnImage[];
  /** Aggregated token & cost metrics for this turn (including any in-turn repair rounds). */
  usage?: {
    provider: string;
    modelId: string;
    inputTokens: number;
    cachedInputTokens?: number;
    contextInputTokens?: number;
    outputTokens: number;
    costUsd: number;
  };
  /** True when the final promotion gate reused a cryptographically matching in-turn candidate playtest bundle. */
  reusedCandidatePlaytest?: boolean;
  /** Resolved dual-track verification mode executed for this turn (`fast_tweak` | `full_gate`). */
  verificationTrack?: ResolvedVerificationTrack;
  /** True when this build passed fast smoke verification and still recommends a full ship check before Share/Publish. */
  needsFullShipCheck?: boolean;
  /** Structured Chinese failure diagnosis + desktop/mobile screenshots + failed candidate CAS snapshot ref. */
  failedDiagnosis?: FailedPlaytestDiagnosis;
  workspaceConflict?: WorkspaceEditConflict;
  errorCode?: string;
  errorMessage?: string;
}

export interface TurnOrchestratorDeps {
  project: ProjectMeta;
  workspaceDir: string;
  ledger: LocalLedger;
  store: LocalCasStore;
  engine: EngineAdapter;
  session: CodingSession;
  playtest: PlaytestExecutor;
  /** Optional shared compilation receipt provider injected by the host (replaces separate validate+build). */
  compilationProvider?: OrchestratorCompilationProvider;
  /** Optional external staging root outside `.pressmake/` and `/tmp` for single-materialize zero-double-copy turns. */
  externalStagingBaseDir?: string;
  /** A recovery-only orchestrator leaves policy registration to the project opener. */
  deferPolicyRegistration?: boolean;
  buildTimeoutMs?: number;
  onPhaseHook?: (
    phase: "after_agent" | "after_disk_flush" | "after_sql_commit" | "after_commit",
  ) => Promise<void> | void;
}

export interface ExecuteTurnOptions {
  /** Initial creator submission on a newly initialized original project. */
  originalRequest?: string;
  /** Explicit app-layer authorization allowing specific locked rule IDs to be modified/removed. */
  authorizedRuleChangeIds?: readonly string[];
  /** Set only for a creator's project-instructions save. */
  allowCustomInstructionsChange?: boolean;
  /** Set only for a creator's Art Style Bible save. */
  allowArtDirectionChange?: boolean;
  skills?: readonly CodingSkill[];
  /** Optional extra system prompt blocks (e.g. explicitly invoked $skill bodies). */
  extraSystemPromptBlocks?: readonly string[];
  /** Optional live stage screenshot data URL passed to multimodal / Codex coding agents. */
  stageScreenshotDataUrl?: string;
  /** Optional creator-pasted/dropped reference images & annotated screenshots. */
  userAttachments?: readonly UserPromptImageAttachment[];
  /** Optional sealed CAS sourceRev from a previous failed candidate for targeted resume-repair (never commits unverified drafts). */
  resumeFromCandidateSourceRev?: string;
  resumeCandidateBaseline?: FailedCandidateBaseline;
  /** Structured failure diagnosis carried into round-0 prompt when resuming from a failed candidate. */
  resumeFailureContext?: {
    stage?: "validation" | "build" | "playtest";
    summary: string;
    details: string[];
    screenshotDataUrls?: string[];
  };
  /** Maximum automatic in-turn AI self-repair rounds on validation/build/playtest failure (default 0). */
  maxAiRepairRounds?: number;
  approvedPlanContext?: string;
  recordVisibleChat?: boolean;
  visibleUserPrompt?: string;
  signal?: AbortSignal;
  /** Check the active workspace before staging and again under the promotion lock. */
  verifyActiveWorkspace?: (baselineSourceRev: string) => Promise<void>;
  /** Trusted host edit of design-constraints.json only. The sealed source diff is checked before reuse. */
  metadataOnly?: boolean;
  /** Optional per-turn effort mode (`auto` | `fast` | `deep`). */
  effortMode?: TurnEffortMode;
  /** Optional verification track override (`auto` | `fast_tweak` | `full_gate`). Overrides `command.verificationTrack`. */
  verificationTrack?: TurnVerificationTrack;
  /** Active host tool catalog surface (`unified` | `legacy`) used to align system prompt tool instructions. */
  toolSurface?: PromptToolSurface;
  /** Optional in-turn verified playtest evidence reuse hook (strictly bound to artifactDigestHex, profile, seed, sceneId & suiteVersion). */
  tryReuseVerifiedEvidence?: (params: {
    artifactDigestHex: string;
    profile: PlaytestProfile;
    seed: number;
    startSceneId: string;
    testSuiteVersion: string;
    evidenceOutDir: string;
    evidenceBaseDir: string;
    fastSmoke?: boolean;
    signal?: AbortSignal;
  }) => Promise<PlaytestEvidence | null>;
  /** Check operation-specific requirements on the verified, sealed build before playtesting it. */
  verifyCandidateArtifact?: (artifact: BuiltArtifact) => void;
  applyReadyDirectorArtwork?: (workspaceDir: string) => Promise<void>;
}

/**
 * Engine-agnostic Turn Orchestrator enforcing Press Make's core invariants:
 * 1) Strict project ownership check, DB-bound PlaytestPolicy, exclusive write lease,
 *    idempotent replay, monotonic CAS, and workerEpoch fencing
 * 2) Per-attempt isolated working copy (`attemptWork`): live `workspaceDir` is NEVER mutated
 *    during edits or failure recovery — fenced old workers CANNOT overwrite newer commits!
 * 3) Single sealed `sourceRev` snapshot used for locked-rule verification, `engine.validate`,
 *    `engine.build`, attempt build binding, and `commitVerifiedRevision`!
 * 4) Lease-protected live workspace sync (`assertActiveLease` -> `restoreSource` -> `completeWorkspaceSync`)
 *    and unified process-restart recovery (`recoverAfterProcessRestart`)!
 */
export interface FullShipVerificationResult {
  revision: RevisionRecord;
  promotable: boolean;
  evidence: PlaytestEvidence;
  reasons: string[];
  alreadyFullVerified?: boolean;
  failedDiagnosis?: FailedPlaytestDiagnosis;
}

interface FullShipVerificationOptions {
  revision?: number;
  seed?: number;
  startSceneId?: string;
  skipIfAlreadyVerified?: boolean;
  signal?: AbortSignal;
  onEvent?: (event: RuntimeEvent) => void;
}

export class TurnOrchestrator {
  private readonly buildTimeoutMs: number;

  constructor(private readonly deps: TurnOrchestratorDeps) {
    this.buildTimeoutMs = deps.buildTimeoutMs ?? 120_000;
    if (!deps.deferPolicyRegistration) this.ensureProjectPolicyRegistered();
  }

  private ensureProjectPolicyRegistered(): void {
    const existing = this.deps.ledger.getProject(this.deps.project.projectId);
    if (!existing) return;
    const profile = this.deps.engine.playtestProfile(this.deps.project);
    this.deps.ledger.registerProjectPolicy(
      this.deps.project.projectId,
      profile,
      this.deps.playtest.suiteVersion,
    );
  }

  /**
   * Unified cold-start / crash recovery entry for CLI & Desktop processes:
   * - Checks OS-level liveness of `active_owner_pid` before taking over!
   * - NEVER hijacks a still-alive worker unless `forceTakeover: true` is explicitly requested
   * - Acquires OS-level `withExclusiveWorkspaceLock` before fencing/reconciling live `workspaceDir`
   */
  async recoverAfterProcessRestart(opts?: {
    forceTakeover?: boolean;
    preserveDisplacedWorkspace?: boolean;
  }): Promise<{ fencedDeadWorker: boolean; reconciled: boolean; workspaceBackupDir?: string }> {
    return withExclusiveWorkspaceLock(this.deps.store.locksDir, this.deps.workspaceDir, async () => {
      const sync = this.deps.ledger.getProjectSyncState(this.deps.project.projectId);
      if (!sync) return { fencedDeadWorker: false, reconciled: false };
      let fencedDeadWorker = false;
      if (sync.activeAttemptId !== null) {
        const ownerAlive =
          sync.activeOwnerPid !== null && isProcessAlive(sync.activeOwnerPid);
        if (ownerAlive && !opts?.forceTakeover) {
          // Live worker still owns this project — do NOT hijack it!
          return { fencedDeadWorker: false, reconciled: false };
        }
        this.deps.ledger.bumpWorkerEpoch(this.deps.project.projectId);
        fencedDeadWorker = true;
      }
      let workspaceBackupDir: string | undefined;
      const reconciled = await this.reconcileWorkspaceLocked(opts?.preserveDisplacedWorkspace
        ? (backupDir) => { workspaceBackupDir = backupDir; }
        : undefined);
      return { fencedDeadWorker, reconciled, ...(workspaceBackupDir ? { workspaceBackupDir } : {}) };
    });
  }

  /**
   * Aligns live workspace & CodingSession to SQLite's authoritative pointer under the
   * cross-process exclusive workspace lock.
   */
  async reconcileWorkspaceWithLedger(): Promise<boolean> {
    const quick = this.deps.ledger.getProjectSyncState(this.deps.project.projectId);
    if (
      !quick ||
      quick.activeAttemptId !== null ||
      (quick.pendingSyncSourceRev === null && quick.syncedCasVersion >= quick.casVersion)
    ) {
      return false;
    }
    return withExclusiveWorkspaceLock(this.deps.store.locksDir, this.deps.workspaceDir, () =>
      this.reconcileWorkspaceLocked(),
    );
  }

  private async reconcileWorkspaceLocked(onWorkspaceBackup?: (backupDir: string) => void): Promise<boolean> {
    const sync = this.deps.ledger.getProjectSyncState(this.deps.project.projectId);
    if (!sync) return false;
    if (sync.activeAttemptId !== null) return false;

    const needsSync =
      sync.pendingSyncSourceRev !== null || sync.syncedCasVersion < sync.casVersion;
    if (!needsSync) return false;

    let targetSourceRev: string | null = sync.pendingSyncSourceRev;
    let targetSnapshot: SessionSnapshot | null = null;

    if (sync.previewRev !== null) {
      const rev = this.deps.ledger.getRevision(this.deps.project.projectId, sync.previewRev);
      if (rev) {
        targetSourceRev = rev.sourceRev;
      }
      targetSnapshot = this.deps.ledger.getSessionSnapshot(
        this.deps.project.projectId,
        sync.previewRev,
      );
    } else {
      targetSourceRev = targetSourceRev ?? sync.baselineSourceRev;
      targetSnapshot = sync.baselineSessionSnapshot;
    }

    if (targetSourceRev) {
      if (onWorkspaceBackup) {
        // Crash recovery can see external edits or a partial restore. Keep the displaced files
        // even when the original baseline can no longer be inferred from the ledger.
        const { store, workspaceDir } = this.deps;
        const liveSourceRev = await store.computeSourceDigest(workspaceDir);
        if (liveSourceRev === targetSourceRev) {
          await store.verifySealedSource(targetSourceRev);
        } else {
          const backupDir = await store.restoreSource(targetSourceRev, workspaceDir, {
            retainBackup: true,
            beforeApply: async () => {
              if (await store.computeSourceDigest(workspaceDir) !== liveSourceRev) {
                throw new WorkspaceEditConflictError("Workspace changed during recovery. External edits were preserved.", {
                  reason: "changed", changedFiles: [], changedFileCount: 0,
                });
              }
            },
          });
          if (backupDir) onWorkspaceBackup(backupDir);
        }
      } else {
        await this.deps.store.restoreSource(targetSourceRev, this.deps.workspaceDir);
      }
    }
    if (targetSnapshot) {
      await this.deps.session.restore(targetSnapshot);
    }
    this.deps.ledger.markWorkspaceSynced(this.deps.project.projectId, sync.casVersion);
    return true;
  }

  async execute(
    rawCommand: TurnCommand,
    onEvent?: (event: RuntimeEvent) => void,
    options?: ExecuteTurnOptions,
  ): Promise<TurnExecutionResult> {
    const command = TurnCommandSchema.parse(rawCommand);
    if (command.projectId !== this.deps.project.projectId) {
      throw new LedgerConflictError(
        `Command projectId "${command.projectId}" does not match orchestrator project "${this.deps.project.projectId}"`,
      );
    }

    this.ensureProjectPolicyRegistered();
    const verifyActiveWorkspace = options?.verifyActiveWorkspace;
    if (!verifyActiveWorkspace) await this.reconcileWorkspaceWithLedger();

    // Event listener errors must NEVER abort execution or leak a DB lease!
    const safeEmit = (ev: RuntimeEvent) => {
      try {
        onEvent?.(ev);
      } catch {
        // Listener errors isolated from transactional engine
      }
    };

    const attemptId = randomUUID();
    let begin: ReturnType<LocalLedger["beginOrReplayAttempt"]>;
    try {
      begin = this.deps.ledger.beginOrReplayAttempt(command, attemptId);
    } catch (err) {
      if (options?.resumeFromCandidateSourceRev && err instanceof LedgerConflictError) {
        const current = this.deps.ledger.getProjectSyncState(command.projectId);
        if (current && ((current.previewRev ?? 0) !== command.expectedRevision ||
            current.casVersion !== command.expectedCasVersion)) {
          const stale = new StaleFailureCandidateError();
          return {
            attemptId, committed: false, keptRevision: current.previewRev,
            errorCode: stale.code, errorMessage: stale.message,
          };
        }
      }
      throw err;
    }

    if (begin.replayed) {
      const existing = begin.attempt;
      const proj = this.deps.ledger.getProject(command.projectId);
      const committed = existing.status === "committed";
      return {
        attemptId: existing.attemptId,
        committed,
        replayed: true,
        ...(begin.revision ? { revision: begin.revision } : {}),
        ...(begin.revision?.verificationTrack ? { verificationTrack: begin.revision.verificationTrack } : {}),
        ...(begin.revision?.needsFullShipCheck !== undefined
          ? { needsFullShipCheck: begin.revision.needsFullShipCheck }
          : {}),
        keptRevision: existing.committedRevision ?? proj?.pointers.previewRev ?? null,
        ...(existing.errorCode ? { errorCode: existing.errorCode } : {}),
        ...(existing.errorMessage ? { errorMessage: existing.errorMessage } : {}),
      };
    }

    const attempt = begin.attempt;
    const priorRev =
      attempt.baseRevision > 0
        ? this.deps.ledger.getRevision(command.projectId, attempt.baseRevision)
        : null;
    const priorSnapshot =
      attempt.baseRevision > 0
        ? this.deps.ledger.getSessionSnapshot(command.projectId, attempt.baseRevision)
        : null;

    let baselineSnapshot: SessionSnapshot | null = priorSnapshot;
    let attemptWork:
      | { stagingWorkspace: string; stagingOutDir: string; privateTmpDir: string; cleanup: () => Promise<void> }
      | null = null;

    const commitState: { revision?: RevisionRecord } = {};
    let committedArtifact: BuiltArtifact | undefined;
    let committedEvidence: PlaytestEvidence | undefined;
    let committedSummary = `${command.kind} update`;
    let sqlCommitMs: number | undefined;
    let repairAttempts = 0;
    let reusedCandidatePlaytest = false;
    let resolvedTrack: ResolvedVerificationTrack | undefined;
    let resolvedNeedsFullShipCheck: boolean | undefined;
    let assistantMessage: string | undefined;
    const generatedImages: GeneratedTurnImage[] = [];
    let turnUsage: TurnExecutionResult["usage"] | undefined;
    let failedDiagnosis: FailedPlaytestDiagnosis | undefined;
    let lockedRuleCandidate: TurnExecutionResult["lockedRuleCandidate"];
    let turnBaselineSourceRev = priorRev?.sourceRev ?? null;
    let failureBaselineRef: FailedCandidateBaseline | undefined;
    let attemptWorkDirForResume: string | null = null;
    let preAgentWorkspaceRev: string | null = null;
    let agentStarted = false;
    let agentStopped = false;
    let resumeSourceRevRef: string | undefined;

    const sealPartialCandidateIfChanged = async (): Promise<
      (FailedCandidateBaseline & { candidateSourceRev: string }) | undefined
    > => {
      if (!agentStarted || !agentStopped || !attemptWorkDirForResume || !turnBaselineSourceRev || !failureBaselineRef) {
        return undefined;
      }
      const sealAc = new AbortController();
      const sealTimer = setTimeout(() => sealAc.abort(), 15_000);
      sealTimer.unref?.();
      try {
        const snap = await this.deps.store.snapshotSource(attemptWorkDirForResume, sealAc.signal);
        if (!snap.sourceRev || snap.sourceRev === turnBaselineSourceRev) {
          return undefined;
        }
        if (!resumeSourceRevRef && preAgentWorkspaceRev && snap.sourceRev === preAgentWorkspaceRev) {
          return undefined;
        }
        return { ...failureBaselineRef, candidateSourceRev: snap.sourceRev };
      } catch {
        return undefined;
      } finally {
        clearTimeout(sealTimer);
      }
    };

    try {
      // Preserve initial scaffold & empty session baseline inside lease-protected try block!
      if (attempt.baseRevision === 0) {
        const syncBefore = this.deps.ledger.getProjectSyncState(command.projectId);
        if (syncBefore?.baselineSourceRev && syncBefore.baselineSessionSnapshot) {
          turnBaselineSourceRev = syncBefore.baselineSourceRev;
          baselineSnapshot = syncBefore.baselineSessionSnapshot;
        } else {
          const snap = await this.deps.store.snapshotSource(this.deps.workspaceDir);
          const sess = await this.deps.session.exportSnapshot();
          this.deps.ledger.setProjectBaseline(command.projectId, snap.sourceRev, sess);
          turnBaselineSourceRev = snap.sourceRev;
          baselineSnapshot = sess;
        }
      }

      const baselineSourceRev = turnBaselineSourceRev;
      if (!baselineSourceRev) {
        throw new Error(`Missing baseline sourceRev for revision v${attempt.baseRevision}`);
      }
      const resumeSourceRev = options?.resumeFromCandidateSourceRev;
      const approvingLockedRules = Boolean(resumeSourceRev && options?.authorizedRuleChangeIds?.length);
      if (resumeSourceRev) {
        const requested = options?.resumeCandidateBaseline;
        const failed = requested && this.deps.ledger.getFailedCandidate(command.projectId, requested.attemptId);
        if (!requested || !failed || failed.candidateSourceRev !== resumeSourceRev ||
            failed.baseSourceRev !== requested.baseSourceRev || failed.baseSourceRev !== baselineSourceRev ||
            failed.baseRevision !== requested.baseRevision || failed.baseRevision !== attempt.baseRevision ||
            failed.baseCasVersion !== requested.baseCasVersion || failed.baseCasVersion !== attempt.baseCasVersion ||
            (approvingLockedRules && failed.errorCode !== "LOCKED_RULE_VIOLATION")) {
          throw new StaleFailureCandidateError();
        }
        try {
          await this.deps.store.verifySealedSource(resumeSourceRev);
        } catch {
          throw new StaleFailureCandidateError("The failed candidate snapshot is missing or pruned. Retry from the current version.");
        }
      }
      await verifyActiveWorkspace?.(baselineSourceRev);
      assertNotAborted(options?.signal, "before staging");

      const failureBaseline: FailedCandidateBaseline = {
        attemptId,
        baseRevision: attempt.baseRevision,
        baseCasVersion: attempt.baseCasVersion,
        baseSourceRev: baselineSourceRev,
      };
      failureBaselineRef = failureBaseline;
      resumeSourceRevRef = resumeSourceRev;
      safeEmit({
        type: "turn_started",
        commandId: command.commandId,
        attemptId,
        baseRevision: attempt.baseRevision,
        timestamp: new Date().toISOString(),
      });

      // Prepare the replacement first for guarded turns, then check and commit at the apply boundary.
      const promoteWorkspace = async (
        sourceRev: string,
        commit: () => { nextCasVersion: number; rollbackSnapshot?: SessionSnapshot },
        designConstraintsOnly = false,
      ) => {
        let committed: ReturnType<typeof commit> | undefined;
        const commitBeforeApply = async () => {
          committed = commit();
          await this.deps.onPhaseHook?.("after_sql_commit");
        };
        if (!verifyActiveWorkspace) await commitBeforeApply();
        await withExclusiveWorkspaceLock(this.deps.store.locksDir, this.deps.workspaceDir, async () => {
          this.deps.ledger.assertActiveLease(command.projectId, attemptId, command.workerEpoch);
          try {
            await this.deps.store.restoreSource(sourceRev, this.deps.workspaceDir, verifyActiveWorkspace ? {
              ...(designConstraintsOnly ? { designConstraintsOnly: true } : {}),
              beforeApply: async () => {
                await verifyActiveWorkspace(baselineSourceRev);
                this.deps.ledger.assertActiveLease(command.projectId, attemptId, command.workerEpoch);
                await commitBeforeApply();
              },
            } : undefined);
          } catch (err) {
            // A symlink or special file can invalidate the move plan before beforeApply runs.
            if (verifyActiveWorkspace && !commitState.revision && err instanceof SandboxViolationError) {
              await verifyActiveWorkspace(baselineSourceRev);
            }
            throw err;
          }
          if (!committed) throw new Error("Verified revision was not committed");
          if (committed.rollbackSnapshot) await this.deps.session.restore(committed.rollbackSnapshot);
          this.deps.ledger.completeWorkspaceSync({
            projectId: command.projectId,
            attemptId,
            expectedWorkerEpoch: command.workerEpoch,
            expectedCasVersion: committed.nextCasVersion,
          });
        });
      };

      // Rollback reuses the verified revision and its artifact without creating a new revision.
      if (command.kind === "rollback") {
        const targetPreview = this.deps.ledger.getRevision(
          command.projectId,
          command.rollbackTargetRevision,
        );
        if (!targetPreview) {
          throw new Error(`Target revision v${command.rollbackTargetRevision} not found`);
        }
        // Verify sealed source & ensure sealed artifact exists (rebuilding deterministically if cold-pruned!)
        await this.deps.store.verifySealedSource(targetPreview.sourceRev);
        await ensureSealedArtifactForRevision({
          store: this.deps.store,
          engine: this.deps.engine,
          revision: targetPreview,
          ...(options?.signal ? { signal: options.signal } : {}),
        });

        await promoteWorkspace(targetPreview.sourceRev, () => {
          assertNotAborted(options?.signal, "before rollback commit");
          const sqlT0 = performance.now();
          const rolled = this.deps.ledger.rollbackPreviewPointer({
            projectId: command.projectId,
            attemptId,
            commandId: command.commandId,
            targetRevision: command.rollbackTargetRevision,
            expectedRevision: command.expectedRevision,
            expectedCasVersion: command.expectedCasVersion,
            expectedWorkerEpoch: command.workerEpoch,
          });
          sqlCommitMs = Math.round((performance.now() - sqlT0) * 100) / 100;
          commitState.revision = rolled.target;
          committedSummary = `Rolled back to v${rolled.target.revision}`;
          return { nextCasVersion: rolled.pointers.casVersion, rollbackSnapshot: rolled.snapshot };
        });
      } else {
        const metadataEdit = options?.metadataOnly && verifyActiveWorkspace && command.kind === "edit" &&
          !resumeSourceRev && !options.verifyCandidateArtifact;
        // P0-1 & M3.3: Materialize candidate ONCE via CoW/streaming (externally outside `.pressmake/` when configured)!
        attemptWork = await this.deps.store.createIsolatedStagingFromSourceRev(
          resumeSourceRev ?? baselineSourceRev,
          this.deps.externalStagingBaseDir
            ? { externalBaseDir: this.deps.externalStagingBaseDir }
            : undefined,
        );
        const workDir = attemptWork.stagingWorkspace;
        attemptWorkDirForResume = workDir;
        if (!metadataEdit) await this.deps.engine.prepareCandidateWorkspace?.(workDir);

        const baselineConstraints = await readDesignConstraintsFromSourceRev(
          this.deps.store,
          baselineSourceRev,
        );

        let preAgentHostMutated = false;
        const { engineId, skeletonId, lookPreset, worldTheme, sceneAuditPolicy } = this.deps.project;
        if (command.kind === "create" && options?.originalRequest && !resumeSourceRev &&
            engineId === "three-3d" && skeletonId === "blank" && lookPreset) {
          const lookPath = path.join(workDir, "src", "look-spec.json");
          const starterLook = `${JSON.stringify(buildBoundThreeLookSpec(), null, 2)}\n`;
          const file = await lstat(lookPath).catch((error: NodeJS.ErrnoException) => {
            if (error.code !== "ENOENT") throw error;
            return undefined;
          });
          // Refresh only the untouched scaffold, inside the candidate owned by this attempt's lease.
          if (file?.isFile() && file.size === Buffer.byteLength(starterLook) &&
              await readFile(lookPath, "utf8") === starterLook) {
            const look = buildBoundThreeLookSpec({
              prompt: baselineConstraints?.creatorRequest ?? options.originalRequest,
              lookPreset,
              ...(worldTheme ? { worldTheme } : {}),
              ...(sceneAuditPolicy ? { sceneAuditPolicy } : {}),
            });
            await writeFile(lookPath, `${JSON.stringify(look, null, 2)}\n`, "utf8");
            preAgentHostMutated = true;
          }
        }

        if ((options?.originalRequest || (command.kind === "create" && resumeSourceRev)) &&
            baselineConstraints && !baselineConstraints.creatorRequest) {
          const resumed = resumeSourceRev ? await readDesignConstraintsFromSourceRev(this.deps.store, resumeSourceRev) : null;
          const creatorRequest = resumed?.creatorRequest ?? options?.originalRequest?.trim();
          if (creatorRequest) {
            baselineConstraints.creatorRequest = creatorRequest;
            if (!resumed?.creatorRequest) {
              const design = { ...(resumed ?? baselineConstraints), creatorRequest };
              await writeFile(path.join(workDir, "design-constraints.json"), JSON.stringify(design, null, 2) + "\n");
              preAgentHostMutated = true;
            }
          }
        }
        preAgentWorkspaceRev = preAgentHostMutated
          ? (await this.deps.store.snapshotSource(workDir, options?.signal)).sourceRev
          : (resumeSourceRev ?? baselineSourceRev);

        const nextRevision = this.deps.ledger.getNextRevision(command.projectId);
        let summary = `${command.kind} update`;
        let nextSessionSnapshot: SessionSnapshot;

        const maxAiRepairRounds =
          !approvingLockedRules && (command.kind === "create" || command.kind === "edit")
            ? Math.max(0, Math.min(2, Math.trunc(options?.maxAiRepairRounds ?? 0)))
            : 0;
        let repairFeedback: AiRepairFeedback | undefined;
        let sourceRev!: string;
        let sealedArtifact!: BuiltArtifact;
        let evidence!: PlaytestEvidence;
        let reuseParentEvidence = false;
        const policy = this.deps.ledger.getProjectPolicy(command.projectId)!;
        const profile: PlaytestProfile = { ...policy.profile, gameplayMode: policy.profile.gameplayMode ?? "action" };
        const seed = command.abScenario?.seed ?? profile.defaultSeed;
        const startSceneId = command.abScenario?.sceneId ?? profile.defaultSceneId;
        const currentPolicyHash = computeProjectPolicyHash(policy);
        const drift =
          priorRev !== null
            ? this.deps.ledger.getFastTrackDriftStatus(
                command.projectId,
                priorRev.revision,
                currentPolicyHash,
              )
            : {
                hasVerifiedAncestor: false,
                lastFullRevision: null,
                lastFullSourceRev: null,
                consecutiveFastTweaks: 0,
              };
        const parentPassedFullGate = priorRev !== null && drift.hasVerifiedAncestor;
        const lastFullConstraints =
          drift.lastFullSourceRev && drift.lastFullSourceRev !== baselineSourceRev
            ? await readDesignConstraintsFromSourceRev(this.deps.store, drift.lastFullSourceRev)
            : baselineConstraints;
        const baselinePlaytestMode = await readPlaytestModeFromSourceRev(this.deps.store, baselineSourceRev);
        const requestedTrack = options?.verificationTrack ?? command.verificationTrack;
        const classificationPrompt =
          command.kind === "create" || command.kind === "edit"
            ? command.prompt
            : command.kind === "tune_apply"
              ? "apply tuning patch"
              : "adopt asset swap";
        const bindCandidate = () => this.deps.ledger.recordAttemptBuildCandidate({
          projectId: command.projectId,
          attemptId,
          expectedWorkerEpoch: command.workerEpoch,
          sourceRev,
          artifactDigestHex: sealedArtifact.artifactDigestHex,
          seed,
          startSceneId,
        });

        for (let round = 0; ; round++) {
          if (approvingLockedRules && round === 0) {
            summary = "Approved changes to locked rules";
            nextSessionSnapshot = baselineSnapshot ?? (await this.deps.session.exportSnapshot());
          } else if (command.kind === "tune_apply") {
            if (Object.keys(command.tuningPatch).length > 0) {
              await applyTuningPatch(workDir, command.tuningPatch);
            }
            if (command.editableDocument) {
              await applyEditableDocument(workDir, command.editableDocument);
            }
            const tuneParts = Object.entries(command.tuningPatch).map(([k, v]) => `${k}=${String(v)}`);
            if (command.editableDocument) {
              tuneParts.push(`editable-document(${command.editableDocument.entities.length})`);
            }
            summary = `Apply tuning: ${tuneParts.join(", ")}`;
            nextSessionSnapshot = baselineSnapshot ?? (await this.deps.session.exportSnapshot());
          } else if (command.kind === "adopt_asset") {
            const cand = this.deps.ledger.getAssetCandidate(command.adoptAsset.candidateId);
            if (!cand) {
              throw new Error(`Candidate not found: ${command.adoptAsset.candidateId}`);
            }
            const adopted = await adoptCandidateIntoSlot({
              projectId: command.projectId,
              workspaceDir: workDir,
              slotId: command.adoptAsset.slotId,
              candidate: cand,
            });
            summary = `Adopt asset ${adopted.adoptedHash.slice(0, 8)} into slot ${adopted.slotId}`;
            nextSessionSnapshot = baselineSnapshot ?? (await this.deps.session.exportSnapshot());
          } else {
            if (round === 0) {
              summary = command.prompt.slice(0, 120);
            }
            const constraintsContext = baselineConstraints
              ? formatDesignConstraintsPromptBlock(baselineConstraints)
              : "";
            const systemPrompt = buildSystemPrompt(
              this.deps.project,
              constraintsContext,
              options?.extraSystemPromptBlocks,
              options?.toolSurface ? { toolSurface: options.toolSurface } : undefined,
            );
            const initialResumeFeedback: AiRepairFeedback | undefined =
              round === 0 && options?.resumeFailureContext
                ? {
                    round: 1,
                    stage: options.resumeFailureContext.stage ?? "playtest",
                    summary: options.resumeFailureContext.summary,
                    details: options.resumeFailureContext.details,
                    ...(options.resumeFailureContext.screenshotDataUrls?.length
                      ? { screenshotDataUrls: options.resumeFailureContext.screenshotDataUrls.slice(0, 4) }
                      : {}),
                  }
                : undefined;
            const activeRepairFeedback = repairFeedback ?? initialResumeFeedback;
            const baseUserPrompt = repairFeedback
              ? buildRepairPrompt(command, repairFeedback)
              : initialResumeFeedback
                ? buildResumeRepairPrompt(
                    command,
                    initialResumeFeedback,
                    options?.resumeFromCandidateSourceRev,
                  )
                : round === 0 && options?.resumeFromCandidateSourceRev && !approvingLockedRules
                  ? buildResumeInterruptedPrompt(command, options.resumeFromCandidateSourceRev)
                  : buildUserPrompt(command);
            const userPrompt = [
              baseUserPrompt,
              options?.approvedPlanContext,
            ].filter(Boolean).join("\n\n");

            agentStarted = true;
            agentStopped = false;
            const runResult = await this.deps.session.run(
              {
                attemptId,
                command,
                workspaceDir: workDir,
                privateTmpDir: attemptWork.privateTmpDir,
                mode: "execute",
                ...(options?.effortMode ? { effortMode: options.effortMode } : {}),
                baseRevision: attempt.baseRevision,
                nextRevision,
                baseSourceRev: baselineSourceRev,
                baselineArtDirection: baselineConstraints?.artDirection ?? null,
                ...(options?.skills ? { skills: options.skills } : {}),
                ...(options?.resumeFromCandidateSourceRev
                  ? { resumeFromCandidateSourceRev: options.resumeFromCandidateSourceRev }
                  : {}),
                systemPrompt,
                userPrompt,
                ...(round === 0 && options?.stageScreenshotDataUrl
                  ? { stageScreenshotDataUrl: options.stageScreenshotDataUrl }
                  : {}),
                ...(round === 0 && options?.userAttachments?.length
                  ? { userAttachments: [...options.userAttachments] }
                  : {}),
                ...(activeRepairFeedback ? { repairFeedback: activeRepairFeedback } : {}),
                ...(options?.signal ? { signal: options.signal } : {}),
              },
              safeEmit,
            );
            await this.deps.session.awaitSettled(attemptId);
            agentStopped = true;

            this.deps.ledger.recordCost({
              entryId: randomUUID(),
              projectId: command.projectId,
              attemptId,
              category: "llm",
              provider: runResult.provider,
              model: runResult.modelId,
              inputTokens: runResult.inputTokens,
              outputTokens: runResult.outputTokens,
              costUsd: runResult.costUsd,
              succeeded: runResult.settled && !runResult.cancelled && !runResult.errorMessage,
              createdAt: new Date().toISOString(),
            });

            const latestContextInputTokens =
              typeof runResult.contextInputTokens === "number" && runResult.contextInputTokens > 0
                ? runResult.contextInputTokens
                : turnUsage?.contextInputTokens;
            turnUsage = {
              provider: runResult.provider,
              modelId: runResult.modelId,
              inputTokens: (turnUsage?.inputTokens ?? 0) + runResult.inputTokens,
              ...(((turnUsage?.cachedInputTokens ?? 0) + (runResult.cachedInputTokens ?? 0)) > 0
                ? { cachedInputTokens: (turnUsage?.cachedInputTokens ?? 0) + (runResult.cachedInputTokens ?? 0) }
                : {}),
              ...(latestContextInputTokens !== undefined ? { contextInputTokens: latestContextInputTokens } : {}),
              outputTokens: (turnUsage?.outputTokens ?? 0) + runResult.outputTokens,
              costUsd: Number(((turnUsage?.costUsd ?? 0) + runResult.costUsd).toFixed(6)),
            };

            if (runResult.generatedImages?.length) {
              for (const img of runResult.generatedImages) {
                generatedImages.push(img);
                safeEmit({
                  type: "asset_generated",
                  attemptId,
                  assetId: img.id,
                  filename: img.filename,
                  mediaType: img.mediaType,
                  source: img.source,
                  ...(img.prompt ? { prompt: img.prompt } : {}),
                  timestamp: new Date().toISOString(),
                });
              }
            }

            if (runResult.cancelled) {
              const resumableCandidate =
                (await sealPartialCandidateIfChanged()) ??
                (failedDiagnosis?.candidateSourceRev && failureBaselineRef
                  ? { ...failureBaselineRef, candidateSourceRev: failedDiagnosis.candidateSourceRev }
                  : undefined);
              if (baselineSnapshot) {
                await this.deps.session.restore(baselineSnapshot);
              }
              this.deps.ledger.finishAttemptUnsuccessful({
                projectId: command.projectId,
                attemptId,
                commandId: command.commandId,
                expectedRevision: command.expectedRevision,
                expectedCasVersion: command.expectedCasVersion,
                expectedWorkerEpoch: command.workerEpoch,
                status: "cancelled",
                ...(resumableCandidate
                  ? {
                      failureCandidate: {
                        baseSourceRev: resumableCandidate.baseSourceRev,
                        candidateSourceRev: resumableCandidate.candidateSourceRev,
                      },
                    }
                  : {}),
                errorCode: "CANCELLED",
                errorMessage: "Turn was cancelled",
              });
              safeEmit({ type: "turn_cancelled", attemptId, timestamp: new Date().toISOString() });
              return {
                attemptId,
                committed: false,
                keptRevision: priorRev?.revision ?? null,
                ...(resumableCandidate ? { resumableCandidate } : {}),
                ...(repairAttempts > 0 ? { repairAttempts } : {}),
                ...(turnUsage ? { usage: turnUsage } : {}),
                errorCode: "CANCELLED",
                errorMessage: "Turn was cancelled",
              };
            }

            if (!runResult.settled || runResult.errorMessage) {
              throw new Error(runResult.errorMessage ?? "Agent session did not settle cleanly");
            }

            nextSessionSnapshot = runResult.snapshot;
            if (runResult.finalText.trim()) {
              assistantMessage = runResult.finalText.trim();
              summary = assistantMessage.split("\n")[0]!.slice(0, 140);
            }
            if (round === 0) {
              await this.deps.onPhaseHook?.("after_agent");
            }
          }

          // P0-3: Snapshot private working copy ONCE into immutable sealed `sourceRev`,
          // then perform constraints check, validate, AND build ALL on THAT EXACT sealed `sourceRev`!
          await options?.applyReadyDirectorArtwork?.(workDir);
          if (command.kind === "create" && !approvingLockedRules) {
            await removeUnapprovedInitialLocks(workDir, baselineConstraints, options?.authorizedRuleChangeIds);
          }
          sourceRev = (await this.deps.store.snapshotSource(workDir, options?.signal)).sourceRev;
          const candidateDesign = await verifyDesignConstraintsPreserved({
            store: this.deps.store,
            sourceRev,
            baseline: baselineConstraints,
            ...(options?.authorizedRuleChangeIds
              ? { authorizedRuleChangeIds: options.authorizedRuleChangeIds }
              : {}),
            allowCustomInstructionsChange: options?.allowCustomInstructionsChange ?? false,
            allowArtDirectionChange: options?.allowArtDirectionChange ?? false,
          }).catch((error: unknown) => {
            if (error instanceof LockedRuleViolationError && error.canAuthorize) {
              lockedRuleCandidate = { ...failureBaseline, candidateSourceRev: sourceRev };
            }
            throw error;
          });

          const candidateProfile = buildPlaytestProfileWithDesignProbes(profile, candidateDesign);
          const candidatePlaytestMode = await readPlaytestModeFromSourceRev(this.deps.store, sourceRev);
          const changedSourceFiles = await listChangedSourceFiles(this.deps.store, baselineSourceRev, sourceRev);
          const cumulativeChangedFiles = drift.lastFullSourceRev === baselineSourceRev
            ? changedSourceFiles
            : drift.lastFullSourceRev
              ? await listChangedSourceFiles(this.deps.store, drift.lastFullSourceRev, sourceRev)
              : undefined;
          const unchangedParentProbes = canReuseParentEvidenceForDesignProbes(candidateDesign, baselineConstraints);
          const trackDecision = classifyTurnTrack({
            ...(requestedTrack ? { requestedTrack } : metadataEdit ? { requestedTrack: "fast_tweak" } : {}),
            ...(options?.effortMode ? { effortMode: options.effortMode } : {}),
            hasPlayableParent: priorRev !== null,
            parentPassedFullGate,
            prompt: classificationPrompt,
            changedSourceFiles,
            changedGameplayMode: candidatePlaytestMode !== baselinePlaytestMode,
            changedProbes: !unchangedParentProbes || !canReuseParentEvidenceForDesignProbes(candidateDesign, lastFullConstraints),
            consecutiveFastTweaks: drift.consecutiveFastTweaks,
            ...(cumulativeChangedFiles ? { cumulativeChangedFiles } : {}),
          });
          if (
            metadataEdit &&
            priorRev &&
            unchangedParentProbes
          ) {
            const parentEvidence = this.deps.ledger.getEvidence(priorRev.evidenceId);
            const parentFastSmoke = Boolean(
              parentEvidence?.verificationLevel === "boot_smoke_only" &&
                parentEvidence.smokePromotionAuthorized &&
                trackDecision.track === "fast_tweak" &&
                parentEvidence.assertions.some((a) => a.id === "fast_smoke_render" && a.screenshotSha256Hex),
            );
            if (parentEvidence && (parentEvidence.verificationLevel === "gameplay_verified" || parentFastSmoke) &&
                evaluatePromotionGate(parentEvidence, candidateProfile, {
              artifactDigestHex: priorRev.artifactDigestHex,
              testSuiteVersion: policy.expectedSuiteVersion,
              seed,
              startSceneId,
              ...(parentFastSmoke ? { allowFastTrackSmoke: true } : {}),
            }).promotable && await changesOnlyDesignConstraints(this.deps.store, baselineSourceRev, sourceRev)) {
              const verified = await this.deps.store.verifySealedArtifact(priorRev.artifactDigestHex).catch(() => null);
              if (verified?.manifest.engineId === this.deps.engine.id) {
                sealedArtifact = {
                  manifest: verified.manifest,
                  artifactDigestHex: priorRev.artifactDigestHex,
                  artifactDigestLabel: priorRev.artifactDigestLabel,
                  outDir: verified.filesDir,
                  durationMs: 0,
                  warnings: [],
                };
                evidence = parentEvidence;
                reuseParentEvidence = true;
                resolvedTrack =
                  parentEvidence.verificationTrack ??
                  (parentEvidence.verificationLevel === "boot_smoke_only" ? "fast_tweak" : "full_gate");
                resolvedNeedsFullShipCheck =
                  parentEvidence.needsFullShipCheck ??
                  (parentEvidence.verificationLevel === "boot_smoke_only");
                bindCandidate();
                break;
              }
            }
          }

          const missingProbe = (options?.originalRequest || (options?.recordVisibleChat && baselineConstraints?.experienceProbe)) && !candidateDesign?.experienceProbe;
          if (missingProbe || (candidatePlaytestMode !== undefined && candidatePlaytestMode !== profile.gameplayMode)) {
            const modeErr = missingProbe
              ? "Define design-constraints.json.experienceProbe with the player's representative action and real desktop/touch controls, then verify its result."
              : `Unauthorized playtestMode change in src/config.json: candidate requested "${candidatePlaytestMode}", but project policy requires "${profile.gameplayMode}"`;
            if (round < maxAiRepairRounds && !options?.signal?.aborted) {
              repairAttempts = round + 1;
              repairFeedback = {
                round: repairAttempts,
                stage: "validation",
                summary: modeErr,
                details: [modeErr],
              };
              safeEmit({
                type: "ai_repair_started",
                attemptId,
                repairAttempt: repairAttempts,
                stage: "validation",
                reason: modeErr,
                timestamp: new Date().toISOString(),
              });
              continue;
            }
            if (!options?.signal?.aborted) {
              failedDiagnosis = formatPlaytestFailureDiagnosisZh({
                stage: "validation",
                reasons: [modeErr],
                candidateSourceRev: sourceRev,
              });
            }
            throw new PromotionGateError(modeErr);
          }
          const buildStaging = await this.deps.store.createIsolatedStagingFromSourceRev(
            sourceRev,
            options?.signal ? { signal: options.signal } : undefined,
          );
          let buildStageFailure: { stage: "validation" | "build"; message: string; details: string[] } | null = null;
          try {
            safeEmit({ type: "build_started", attemptId, timestamp: new Date().toISOString() });
            const buildStart = Date.now();
            const buildLimits = {
              timeoutMs: this.buildTimeoutMs,
              ...(options?.signal ? { signal: options.signal } : {}),
            };
            let compiled: Awaited<ReturnType<OrchestratorCompilationProvider["validateAndBuild"]>> | null = null;
            let validation: Awaited<ReturnType<EngineAdapter["validate"]>>;
            try {
              if (this.deps.compilationProvider) {
                compiled = await this.deps.compilationProvider.validateAndBuild({
                  engine: this.deps.engine,
                  workspaceDir: buildStaging.stagingWorkspace,
                  outDir: buildStaging.stagingOutDir,
                  limits: buildLimits,
                });
                validation = compiled.validation;
              } else {
                validation = await this.deps.engine.validate(buildStaging.stagingWorkspace, buildLimits);
              }
            } catch (compileErr) {
              assertNotAborted(options?.signal, "during build");
              const errText = compileErr instanceof Error ? compileErr.message : String(compileErr);
              if (round < maxAiRepairRounds) {
                safeEmit({ type: "build_finished", attemptId, ok: false, durationMs: Date.now() - buildStart, timestamp: new Date().toISOString() });
                buildStageFailure = { stage: "build", message: `Build failed: ${errText}`, details: [errText] };
                validation = { ok: false, issues: [], durationMs: Date.now() - buildStart };
              } else {
                failedDiagnosis = formatPlaytestFailureDiagnosisZh({ stage: "build", reasons: [errText], candidateSourceRev: sourceRev });
                throw compileErr;
              }
            }
            if (!buildStageFailure && !validation.ok) {
              const details = validation.issues
                .filter((i) => i.severity === "error")
                .map((i) => `${i.code}: ${i.message}`);
              const msg = details.join("; ");
              safeEmit({
                type: "build_finished",
                attemptId,
                ok: false,
                durationMs: Date.now() - buildStart,
                timestamp: new Date().toISOString(),
              });
              buildStageFailure = {
                stage: "validation",
                message: `Validation failed: ${msg || "unknown error"}`,
                details: details.length ? details : ["unknown validation error"],
              };
            } else if (!buildStageFailure) {
              try {
                const rawBuilt = compiled
                  ? (() => {
                      if (!compiled.artifact) throw new Error("Shared compilation provider returned no artifact");
                      return compiled.artifact;
                    })()
                  : await this.deps.engine.build(
                      buildStaging.stagingWorkspace,
                      buildStaging.stagingOutDir,
                      buildLimits,
                    );
                // P0-3: Verify BOTH the actual in-memory bytes built by the engine AND post-build staging match `sourceRev`!
                if (
                  rawBuilt.builtFromSourceRev !== undefined &&
                  rawBuilt.builtFromSourceRev !== sourceRev
                ) {
                  throw new Error(
                    `Built artifact sourceRev mismatch: builtFromSourceRev=${rawBuilt.builtFromSourceRev}, expected=${sourceRev}`,
                  );
                }
                await this.deps.store.verifyWorkspaceMatchesSourceRev(
                  buildStaging.stagingWorkspace,
                  sourceRev,
                );
                sealedArtifact = await this.deps.store.sealBuiltOutput({
                  rawOutDir: rawBuilt.outDir,
                  engineId: this.deps.engine.id,
                  entry: rawBuilt.manifest.entry,
                  servingProfile: rawBuilt.manifest.servingProfile,
                  durationMs: rawBuilt.durationMs,
                  warnings: rawBuilt.warnings,
                  expectedArtifactDigestHex: rawBuilt.artifactDigestHex,
                });
                if (sealedArtifact.artifactDigestHex !== rawBuilt.artifactDigestHex) {
                  throw new Error(
                    `Sealed artifact digest mismatch: sealed=${sealedArtifact.artifactDigestHex}, builder=${rawBuilt.artifactDigestHex}`,
                  );
                }
                await verifyBuiltArtifactOnDisk(sealedArtifact);
                options?.verifyCandidateArtifact?.(sealedArtifact);
              } catch (buildErr) {
                assertNotAborted(options?.signal, "during build");
                const errText = buildErr instanceof Error ? buildErr.message : String(buildErr);
                if (round < maxAiRepairRounds) {
                  safeEmit({
                    type: "build_finished",
                    attemptId,
                    ok: false,
                    durationMs: Date.now() - buildStart,
                    timestamp: new Date().toISOString(),
                  });
                  buildStageFailure = {
                    stage: "build",
                    message: `Build failed: ${errText}`,
                    details: [errText],
                  };
                } else {
                  failedDiagnosis = formatPlaytestFailureDiagnosisZh({
                    stage: "build",
                    reasons: [errText],
                    candidateSourceRev: sourceRev,
                  });
                  throw buildErr;
                }
              }
            }
          } finally {
            await buildStaging.cleanup();
          }

          if (buildStageFailure) {
            if (round < maxAiRepairRounds && !options?.signal?.aborted) {
              repairAttempts = round + 1;
              repairFeedback = {
                round: repairAttempts,
                stage: buildStageFailure.stage,
                summary: buildStageFailure.message,
                details: buildStageFailure.details,
              };
              safeEmit({
                type: "ai_repair_started",
                attemptId,
                repairAttempt: repairAttempts,
                stage: buildStageFailure.stage,
                reason: buildStageFailure.message,
                timestamp: new Date().toISOString(),
              });
              continue;
            }
            if (!options?.signal?.aborted) {
              failedDiagnosis = formatPlaytestFailureDiagnosisZh({
                stage: buildStageFailure.stage,
                reasons: buildStageFailure.details.length
                  ? buildStageFailure.details
                  : [buildStageFailure.message],
                candidateSourceRev: sourceRev,
              });
            }
            throw new Error(buildStageFailure.message);
          }

          safeEmit({
            type: "build_finished",
            attemptId,
            ok: true,
            artifactDigestLabel: sealedArtifact.artifactDigestLabel,
            durationMs: sealedArtifact.durationMs,
            timestamp: new Date().toISOString(),
          });

          // Bind sealed `(sourceRev, artifactDigestHex, seed, startSceneId)` onto DB attempt BEFORE playtest!
          bindCandidate();

          resolvedTrack = trackDecision.track;
          const isFastTweak = resolvedTrack === "fast_tweak";

          safeEmit({ type: "playtest_started", attemptId, timestamp: new Date().toISOString() });
          const evidenceOutDir = path.join(
            this.deps.store.evidenceDir,
            round === 0 ? attemptId : `${attemptId}-r${round}`,
          );

          const reusedEvidence = options?.tryReuseVerifiedEvidence
            ? await options
                .tryReuseVerifiedEvidence({
                  artifactDigestHex: sealedArtifact.artifactDigestHex,
                  profile: candidateProfile,
                  seed,
                  startSceneId,
                  testSuiteVersion: policy.expectedSuiteVersion,
                  evidenceOutDir,
                  evidenceBaseDir: this.deps.store.storeRoot,
                  ...(isFastTweak ? { fastSmoke: true } : {}),
                  ...(options?.signal ? { signal: options.signal } : {}),
                })
                .catch(() => null)
            : null;
          const rawEvidence =
            reusedEvidence ??
            (await this.deps.playtest.run({
              artifact: sealedArtifact,
              profile: candidateProfile,
              seed,
              startSceneId,
              evidenceOutputDir: evidenceOutDir,
              evidenceBaseDir: this.deps.store.storeRoot,
              fastSmoke: isFastTweak,
              ...(options?.signal ? { signal: options.signal } : {}),
            }));
          reusedCandidatePlaytest = Boolean(reusedEvidence);
          const reusedFullVerified = Boolean(
            reusedEvidence && reusedEvidence.verificationLevel === "gameplay_verified",
          );
          resolvedNeedsFullShipCheck = reusedFullVerified
            ? false
            : rawEvidence.needsFullShipCheck ?? isFastTweak;
          evidence = {
            ...rawEvidence,
            verificationTrack: rawEvidence.verificationTrack ?? (reusedFullVerified ? "full_gate" : resolvedTrack),
            needsFullShipCheck: resolvedNeedsFullShipCheck,
          };

          const gate = evaluatePromotionGate(evidence, candidateProfile, {
            artifactDigestHex: sealedArtifact.artifactDigestHex,
            testSuiteVersion: policy.expectedSuiteVersion,
            seed,
            startSceneId,
            allowFastTrackSmoke: isFastTweak,
          });

          const passedCount = evidence.assertions.filter((a) => a.passed).length;
          safeEmit({
            type: "playtest_finished",
            attemptId,
            promotable: gate.promotable,
            passedCount,
            totalCount: evidence.assertions.length,
            durationMs: evidence.durationMs,
            timestamp: new Date().toISOString(),
          });

          await this.deps.store.saveEvidenceBundle(evidence);
          assertNotAborted(options?.signal, "after evidence save");

          if (!gate.promotable) {
            if (round < maxAiRepairRounds && !options?.signal?.aborted) {
              const failedAssertions = evidence.assertions
                .filter((a) => !a.passed)
                .map((a) => `${a.name}: ${a.message ?? "failed"}`);
              const consoleErrors = evidence.consoleErrors
                .slice(0, 5)
                .map((e) => `console: ${e}`);
              const details = [...gate.reasons, ...failedAssertions, ...consoleErrors];
              const screenshotDataUrls = await readPlaytestScreenshotDataUrls(
                evidence, evidenceOutDir, this.deps.store.storeRoot,
              );
              repairAttempts = round + 1;
              repairFeedback = {
                round: repairAttempts,
                stage: "playtest",
                summary: `Playtest rejected candidate: ${gate.reasons.join("; ")}`,
                details,
                ...(screenshotDataUrls.length ? { screenshotDataUrls } : {}),
                seed,
                startSceneId,
              };
              safeEmit({
                type: "ai_repair_started",
                attemptId,
                repairAttempt: repairAttempts,
                stage: "playtest",
                reason: repairFeedback.summary,
                timestamp: new Date().toISOString(),
              });
              continue;
            }

            const errMsg = `Playtest gate rejected candidate (${evidence.verificationLevel}): ${gate.reasons.join("; ")}`;
            const failedFrames = await readPlaytestFailedFrames(
              evidence,
              evidenceOutDir,
              this.deps.store.storeRoot,
            );
            const playtestDiagnosis = formatPlaytestFailureDiagnosisZh({
              stage: "playtest",
              reasons: gate.reasons,
              evidence,
              frames: failedFrames,
              candidateSourceRev: sourceRev,
              candidateDigestHex: sealedArtifact.artifactDigestHex,
            });
            // Only restore in-memory session; live workspaceDir was NEVER mutated!
            if (baselineSnapshot) {
              await this.deps.session.restore(baselineSnapshot);
            }
            this.deps.ledger.finishAttemptUnsuccessful({
              projectId: command.projectId,
              attemptId,
              commandId: command.commandId,
              expectedRevision: command.expectedRevision,
              expectedCasVersion: command.expectedCasVersion,
              expectedWorkerEpoch: command.workerEpoch,
              status: "rejected",
              candidateDigestHex: sealedArtifact.artifactDigestHex,
              failureCandidate: { baseSourceRev: baselineSourceRev, candidateSourceRev: sourceRev },
              evidence: { ...evidence, promotable: false },
              errorCode: "PLAYTEST_REJECTED",
              errorMessage: errMsg,
            });
            safeEmit({
              type: "turn_failed",
              attemptId,
              code: "PLAYTEST_REJECTED",
              message: errMsg,
              keptRevision: priorRev?.revision ?? null,
              timestamp: new Date().toISOString(),
            });
            return {
              attemptId,
              committed: false,
              artifact: sealedArtifact,
              evidence,
              keptRevision: priorRev?.revision ?? null,
              ...(resolvedTrack ? { verificationTrack: resolvedTrack } : {}),
              ...(resolvedNeedsFullShipCheck !== undefined
                ? { needsFullShipCheck: resolvedNeedsFullShipCheck }
                : {}),
              ...(repairAttempts > 0 ? { repairAttempts } : {}),
              ...(assistantMessage ? { assistantMessage } : {}),
              ...(generatedImages.length ? { generatedImages } : {}),
              ...(turnUsage ? { usage: turnUsage } : {}),
              failedDiagnosis: { ...playtestDiagnosis, baseline: failureBaseline },
              errorCode: "PLAYTEST_REJECTED",
              errorMessage: errMsg,
            };
          }

          break;
        }

        // M3.3 Pre-commit recoverability check: guarantee sealed `sourceRev` & every blob are intact before SQLite commit!
        // The guarded metadata restore already verifies every source blob under the lock before committing.
        if (!reuseParentEvidence) await this.deps.store.assertSourceRecoverable(sourceRev);

        await this.deps.onPhaseHook?.("after_disk_flush");

        await promoteWorkspace(sourceRev, () => {
          assertNotAborted(options?.signal, "before SQLite commit");
          const committed = this.deps.ledger.commitVerifiedRevision({
            projectId: command.projectId,
            attemptId,
            commandId: command.commandId,
            expectedRevision: command.expectedRevision,
            expectedCasVersion: command.expectedCasVersion,
            expectedWorkerEpoch: command.workerEpoch,
            sourceRev,
            artifactDigestHex: sealedArtifact.artifactDigestHex,
            artifactDigestLabel: sealedArtifact.artifactDigestLabel,
            evidence,
            ...(reuseParentEvidence ? { reuseParentEvidence: true } : {}),
            ...(resolvedTrack === "fast_tweak" ? { allowFastTrackSmoke: true } : {}),
            sessionSnapshot: nextSessionSnapshot,
            ...(options?.recordVisibleChat && (command.kind === "create" || command.kind === "edit")
              ? { visibleChat: createVisibleChatTurn(options.visibleUserPrompt ?? command.prompt, assistantMessage ?? summary, nextSessionSnapshot.adapterKind) }
              : {}),
            summary,
            expectedTestSuiteVersion: this.deps.playtest.suiteVersion,
          });
          commitState.revision = committed.revision;
          committedArtifact = sealedArtifact;
          committedEvidence = evidence;
          committedSummary = summary;
          return { nextCasVersion: committed.nextCasVersion };
        }, reuseParentEvidence);
      }
    } catch (err) {
      const committedRevision = commitState.revision;
      if (committedRevision) {
        // SQLite commit ALREADY succeeded (e.g., workspace sync threw or was fenced right after commit).
        // Release this exiting attempt's active lease while preserving `pending_sync_source_rev` &
        // `synced_cas_version < cas_version` so the next turn reconciles cleanly without deadlocking!
        try {
          this.deps.ledger.releaseCommittedAttemptLease({
            projectId: command.projectId,
            attemptId,
            expectedWorkerEpoch: command.workerEpoch,
          });
        } catch {
          // Lease was already released or fenced by a newer worker epoch
        }
        const pendingTrack = resolvedTrack ?? committedRevision.verificationTrack;
        const pendingNeedsShip = resolvedNeedsFullShipCheck ?? committedRevision.needsFullShipCheck;
        return {
          attemptId,
          committed: true,
          workspaceSyncPending: true,
          revision: committedRevision,
          ...(committedArtifact ? { artifact: committedArtifact } : {}),
          ...(committedEvidence ? { evidence: committedEvidence } : {}),
          ...(pendingTrack ? { verificationTrack: pendingTrack } : {}),
          ...(pendingNeedsShip !== undefined ? { needsFullShipCheck: pendingNeedsShip } : {}),
          ...(sqlCommitMs !== undefined ? { sqlCommitMs } : {}),
          keptRevision: committedRevision.revision,
        };
      }

      const rawCode =
        err && typeof err === "object" && "code" in err && typeof (err as { code?: unknown }).code === "string"
          ? (err as { code: string }).code
          : "TURN_ERROR";
      const message = err instanceof Error ? err.message : String(err);
      const isCancelled =
        Boolean(options?.signal?.aborted) ||
        rawCode === "TURN_CANCELLED" ||
        rawCode === "ABORT_ERR" ||
        (err instanceof Error && err.name === "AbortError");
      const typedCode = isCancelled ? "TURN_CANCELLED" : rawCode;
      const terminalStatus = isCancelled ? "cancelled" : "failed";
      const workspaceConflict = !isCancelled && err instanceof WorkspaceEditConflictError
        ? err.workspaceConflict : undefined;
      if (agentStarted && !agentStopped) {
        let settleTimer: NodeJS.Timeout | undefined;
        try {
          await this.deps.session.cancel(attemptId).catch(() => {});
          const settled = await Promise.race([
            this.deps.session.awaitSettled(attemptId).then(() => true, () => false),
            new Promise<boolean>((resolve) => {
              settleTimer = setTimeout(() => resolve(false), 10_000);
              settleTimer.unref?.();
            }),
          ]);
          if (settled) agentStopped = true;
        } finally {
          if (settleTimer) clearTimeout(settleTimer);
        }
      }
      if (!isCancelled && failedDiagnosis?.candidateSourceRev && turnBaselineSourceRev) {
        failedDiagnosis.baseline = {
          attemptId, baseRevision: attempt.baseRevision, baseCasVersion: attempt.baseCasVersion,
          baseSourceRev: turnBaselineSourceRev,
        };
      }
      const resumableCandidate =
        !lockedRuleCandidate && (!failedDiagnosis?.candidateSourceRev || isCancelled)
          ? (await sealPartialCandidateIfChanged()) ??
            (failedDiagnosis?.candidateSourceRev && failureBaselineRef
              ? { ...failureBaselineRef, candidateSourceRev: failedDiagnosis.candidateSourceRev }
              : undefined)
          : undefined;

      // NEVER mutate live workspaceDir on failure/fencing/cancel — only restore in-memory session if we still hold lease!
      try {
        this.deps.ledger.assertActiveLease(command.projectId, attemptId, command.workerEpoch);
        if (baselineSnapshot) {
          await this.deps.session.restore(baselineSnapshot);
        }
      } catch {
        // Lease was fenced by newer worker — do NOT touch shared state!
      }

      try {
        this.deps.ledger.finishAttemptUnsuccessful({
          projectId: command.projectId,
          attemptId,
          commandId: command.commandId,
          expectedRevision: command.expectedRevision,
          expectedCasVersion: command.expectedCasVersion,
          expectedWorkerEpoch: command.workerEpoch,
          status: terminalStatus,
          ...(!isCancelled && lockedRuleCandidate
            ? { failureCandidate: lockedRuleCandidate }
            : failedDiagnosis?.baseline && failedDiagnosis.candidateSourceRev
              ? {
                  failureCandidate: {
                    baseSourceRev: failedDiagnosis.baseline.baseSourceRev,
                    candidateSourceRev: failedDiagnosis.candidateSourceRev,
                  },
                }
              : resumableCandidate
                ? {
                    failureCandidate: {
                      baseSourceRev: resumableCandidate.baseSourceRev,
                      candidateSourceRev: resumableCandidate.candidateSourceRev,
                    },
                  }
                : {}),
          errorCode: typedCode,
          errorMessage: message,
        });
      } catch {
        // Attempt was already fenced or finalized
      }

      safeEmit({
        type: "turn_failed",
        attemptId,
        code: typedCode,
        message,
        keptRevision: priorRev?.revision ?? null,
        ...(workspaceConflict ? { workspaceConflict } : {}),
        timestamp: new Date().toISOString(),
      });
      const violatedRuleIds =
        !isCancelled && err instanceof LockedRuleViolationError && err.canAuthorize ? [...err.violatedRuleIds] : undefined;
      return {
        attemptId,
        committed: false,
        keptRevision: priorRev?.revision ?? null,
        ...(violatedRuleIds?.length ? { violatedRuleIds } : {}),
        ...(!isCancelled && lockedRuleCandidate ? { lockedRuleCandidate } : {}),
        ...(resumableCandidate ? { resumableCandidate } : {}),
        ...(repairAttempts > 0 ? { repairAttempts } : {}),
        ...(assistantMessage ? { assistantMessage } : {}),
        ...(generatedImages.length ? { generatedImages } : {}),
        ...(turnUsage ? { usage: turnUsage } : {}),
        ...(failedDiagnosis && !isCancelled ? { failedDiagnosis } : {}),
        ...(workspaceConflict ? { workspaceConflict } : {}),
        errorCode: typedCode,
        errorMessage: message,
      };
    } finally {
      if (attemptWork) {
        await attemptWork.cleanup().catch(() => {});
      }
    }

    const committedRevision = commitState.revision;
    if (!committedRevision) throw new Error("Turn finished without a committed revision");
    // Post-commit hooks & events run strictly AFTER SQLite commit + lease release!
    try {
      await this.deps.onPhaseHook?.("after_commit");
    } catch {
      // Surface-safe
    }
    safeEmit({
      type: "turn_settled",
      attemptId,
      committedRevision: committedRevision.revision,
      summary: committedSummary,
      timestamp: new Date().toISOString(),
    });

    const finalTrack = resolvedTrack ?? committedRevision.verificationTrack;
    const finalNeedsFullShipCheck =
      resolvedNeedsFullShipCheck ?? committedRevision.needsFullShipCheck;
    return {
      attemptId,
      committed: true,
      revision: committedRevision,
      ...(committedArtifact ? { artifact: committedArtifact } : {}),
      ...(committedEvidence ? { evidence: committedEvidence } : {}),
      ...(finalTrack ? { verificationTrack: finalTrack } : {}),
      ...(finalNeedsFullShipCheck !== undefined ? { needsFullShipCheck: finalNeedsFullShipCheck } : {}),
      ...(sqlCommitMs !== undefined ? { sqlCommitMs } : {}),
      ...(repairAttempts > 0 ? { repairAttempts } : {}),
      ...(reusedCandidatePlaytest ? { reusedCandidatePlaytest: true } : {}),
      ...(assistantMessage ? { assistantMessage } : {}),
      ...(generatedImages.length ? { generatedImages } : {}),
      ...(turnUsage ? { usage: turnUsage } : {}),
      keptRevision: committedRevision.revision,
    };
  }

  /**
   * Runs an on-demand strict full-gate (`gameplay_verified`) playtest against an already committed
   * revision's sealed artifact (defaulting to current `previewRev`) so Share/Publish can upgrade a
   * fast-tracked (`boot_smoke_only`) build before distribution.
   */
  async runFullShipVerification(options: FullShipVerificationOptions = {}): Promise<FullShipVerificationResult> {
    assertNotAborted(options?.signal, "before ship verification");
    this.ensureProjectPolicyRegistered();
    const projectId = this.deps.project.projectId;
    const lease = this.deps.ledger.acquireMaintenanceLease(projectId);
    try {
      return await withExclusiveWorkspaceLock(this.deps.store.locksDir, this.deps.workspaceDir, () => {
        assertNotAborted(options.signal, "before ship verification");
        return this.verifyShipUnderLease(lease, options);
      }, options.signal ? { signal: options.signal } : undefined);
    } finally {
      this.deps.ledger.releaseMaintenanceLease(projectId, lease.leaseId);
    }
  }

  private async verifyShipUnderLease(
    lease: { leaseId: string; workerEpoch: number },
    options: FullShipVerificationOptions,
  ): Promise<FullShipVerificationResult> {
    const projectId = this.deps.project.projectId;
    const proj = this.deps.ledger.getProject(projectId);
    if (!proj) throw new Error(`Project not found: ${projectId}`);
    const targetRevNum = options?.revision ?? proj.pointers.previewRev;
    if (targetRevNum === null) {
      throw new Error(`Project "${projectId}" has no committed revision to verify`);
    }
    const rev = this.deps.ledger.getRevision(projectId, targetRevNum);
    if (!rev) {
      throw new Error(`Revision v${targetRevNum} not found for project "${projectId}"`);
    }
    const policy = this.deps.ledger.getProjectPolicy(projectId);
    if (!policy) {
      throw new PromotionGateError(`Project "${projectId}" has no trusted DB PlaytestPolicy registered`);
    }
    const baseProfile: PlaytestProfile = {
      ...policy.profile,
      gameplayMode: policy.profile.gameplayMode ?? "action",
    };
    const design = await readDesignConstraintsFromSourceRev(this.deps.store, rev.sourceRev);
    const candidateProfile = buildPlaytestProfileWithDesignProbes(baseProfile, design);
    const seed = options?.seed ?? candidateProfile.defaultSeed;
    const startSceneId = options?.startSceneId ?? candidateProfile.defaultSceneId;

    if (options?.skipIfAlreadyVerified) {
      const existingEvidence = this.deps.ledger.getEvidence(rev.evidenceId);
      if (
        existingEvidence &&
        existingEvidence.verificationLevel === "gameplay_verified" &&
        rev.needsFullShipCheck !== true &&
        evaluatePromotionGate(existingEvidence, candidateProfile, {
          artifactDigestHex: rev.artifactDigestHex,
          testSuiteVersion: policy.expectedSuiteVersion,
          seed: options.seed ?? existingEvidence.seed,
          startSceneId: options.startSceneId ?? existingEvidence.startSceneId,
          allowFastTrackSmoke: false,
        }).promotable
      ) {
        await ensureSealedArtifactForRevision({
          store: this.deps.store,
          engine: this.deps.engine,
          revision: rev,
          timeoutMs: this.buildTimeoutMs,
          ...(options?.signal ? { signal: options.signal } : {}),
        });
        assertNotAborted(options?.signal, "after verifying sealed artifact");
        return {
          revision: rev,
          promotable: true,
          evidence: existingEvidence,
          reasons: [],
          alreadyFullVerified: true,
        };
      }
    }

    const ensured = await ensureSealedArtifactForRevision({
      store: this.deps.store,
      engine: this.deps.engine,
      revision: rev,
      timeoutMs: this.buildTimeoutMs,
      ...(options?.signal ? { signal: options.signal } : {}),
    });
    assertNotAborted(options?.signal, "before full ship playtest");
    const sealedArtifact: BuiltArtifact = {
      manifest: ensured.manifest,
      artifactDigestHex: rev.artifactDigestHex,
      artifactDigestLabel: rev.artifactDigestLabel,
      outDir: ensured.filesDir,
      durationMs: 0,
      warnings: [],
    };
    const verificationAttemptId = `ship-v${rev.revision}-${randomUUID().slice(0, 8)}`;
    const evidenceOutDir = path.join(this.deps.store.evidenceDir, verificationAttemptId);
    const safeEmit = (ev: RuntimeEvent) => {
      try {
        options?.onEvent?.(ev);
      } catch {
        // isolate listener errors
      }
    };
    safeEmit({
      type: "playtest_started",
      attemptId: verificationAttemptId,
      timestamp: new Date().toISOString(),
    });
    const rawEvidence = await this.deps.playtest.run({
      artifact: sealedArtifact,
      profile: candidateProfile,
      seed,
      startSceneId,
      evidenceOutputDir: evidenceOutDir,
      evidenceBaseDir: this.deps.store.storeRoot,
      fastSmoke: false,
      ...(options?.signal ? { signal: options.signal } : {}),
    });
    const evidence: PlaytestEvidence = {
      ...rawEvidence,
      verificationTrack: "full_gate",
      needsFullShipCheck: rawEvidence.verificationLevel !== "gameplay_verified",
    };
    const gate = evaluatePromotionGate(evidence, candidateProfile, {
      artifactDigestHex: rev.artifactDigestHex,
      testSuiteVersion: policy.expectedSuiteVersion,
      seed,
      startSceneId,
      allowFastTrackSmoke: false,
    });
    let passed = gate.promotable && evidence.verificationLevel === "gameplay_verified";
    const reasons = passed
      ? []
      : gate.reasons.length
        ? gate.reasons
        : [`Full ship check requires gameplay_verified evidence (got ${evidence.verificationLevel})`];
    let persistedEvidence: PlaytestEvidence = passed
      ? { ...evidence, verificationTrack: "full_gate", needsFullShipCheck: false }
      : {
          ...evidence,
          verificationLevel: "failed",
          promotable: false,
          verificationTrack: "full_gate",
          needsFullShipCheck: true,
        };

    assertNotAborted(options.signal, "before saving ship verification");
    await this.deps.store.saveEvidenceBundle(persistedEvidence);
    assertNotAborted(options?.signal, "before recording ship verification");

    let updatedRevision: RevisionRecord | undefined;
    if (passed) {
      try {
        updatedRevision = this.deps.ledger.recordFullShipVerification({
          projectId,
          revision: rev.revision,
          evidence: persistedEvidence,
          seed,
          startSceneId,
          attemptId: verificationAttemptId,
          expectedTestSuiteVersion: this.deps.playtest.suiteVersion,
          lease,
        });
      } catch (err) {
        if (!(err instanceof PromotionGateError)) throw err;
        passed = false;
        reasons.push(err.message);
        persistedEvidence = { ...evidence, verificationLevel: "failed", promotable: false, needsFullShipCheck: true };
        await this.deps.store.saveEvidenceBundle(persistedEvidence);
        assertNotAborted(options.signal, "before recording failed ship verification");
      }
    }
    if (!passed) {
      updatedRevision = this.deps.ledger.recordFailedShipVerification({
        projectId,
        revision: rev.revision,
        evidence: persistedEvidence,
        attemptId: verificationAttemptId,
        lease,
      });
      safeEmit({
        type: "playtest_finished",
        attemptId: verificationAttemptId,
        promotable: false,
        passedCount: persistedEvidence.assertions.filter((a) => a.passed).length,
        totalCount: persistedEvidence.assertions.length,
        durationMs: persistedEvidence.durationMs,
        timestamp: new Date().toISOString(),
      });
      const failedFrames = await readPlaytestFailedFrames(
        persistedEvidence,
        evidenceOutDir,
        this.deps.store.storeRoot,
      );
      const failedDiagnosis = formatPlaytestFailureDiagnosisZh({
        stage: "playtest",
        reasons,
        evidence: persistedEvidence,
        frames: failedFrames,
        candidateSourceRev: rev.sourceRev,
        candidateDigestHex: rev.artifactDigestHex,
      });
      return {
        revision: updatedRevision,
        promotable: false,
        evidence: persistedEvidence,
        reasons,
        failedDiagnosis,
      };
    }

    safeEmit({
      type: "playtest_finished",
      attemptId: verificationAttemptId,
      promotable: true,
      passedCount: persistedEvidence.assertions.filter((a) => a.passed).length,
      totalCount: persistedEvidence.assertions.length,
      durationMs: persistedEvidence.durationMs,
      timestamp: new Date().toISOString(),
    });
    return {
      revision: updatedRevision!,
      promotable: true,
      evidence: persistedEvidence,
      reasons: [],
    };
  }
}

async function applyTuningPatch(
  workspaceDir: string,
  patch: Record<string, number | boolean>,
): Promise<void> {
  const ops = createRestrictedWorkspaceOps(workspaceDir);
  await ops.updateJsonFile("src/config.json", (parsed) => {
    const config = GameConfigSchema.parse(parsed);
    return GameConfigSchema.parse({
      ...config,
      values: { ...config.values, ...patch },
    });
  });
}

async function applyEditableDocument(
  workspaceDir: string,
  editableDocument: PersistedEditableDocument,
): Promise<void> {
  const ops = createRestrictedWorkspaceOps(workspaceDir, { maxFileBytes: 2 * 1024 * 1024 });
  await ops.writeText("src/editable-document.json", `${JSON.stringify(editableDocument, null, 2)}\n`);
}

export async function removeUnapprovedInitialLocks(
  workspaceDir: string,
  baseline: DesignConstraints | null,
  authorizedIds: readonly string[] = [],
): Promise<void> {
  const file = "design-constraints.json";
  const exists = await lstat(path.join(workspaceDir, file)).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
    return null;
  });
  if (!exists) return;
  const ops = createRestrictedWorkspaceOps(workspaceDir, { maxFileBytes: 1024 * 1024 });
  let raw: { lockedRules?: unknown[] } | null;
  const contents = await ops.readText(file);
  try {
    raw = JSON.parse(contents);
  } catch {
    // Let validation report the original malformed document.
    return;
  }
  if (!Array.isArray(raw?.lockedRules)) return;
  const allowed = new Set([...authorizedIds, ...(baseline?.lockedRules.map((rule) => rule.id) ?? [])]);
  const lockedRules = raw.lockedRules.filter((rule) =>
    rule && typeof rule === "object" && "id" in rule && typeof rule.id === "string" && allowed.has(rule.id),
  );
  if (lockedRules.length !== raw.lockedRules.length) {
    await ops.writeText(file, JSON.stringify({ ...raw, lockedRules }, null, 2) + "\n");
  }
}

async function readPlaytestModeFromSourceRev(store: LocalCasStore, sourceRev: string) {
  const source = await store.openSourceSnapshot(sourceRev);
  const raw = await source.readFile("src/config.json", 1024 * 1024);
  if (raw === null) return undefined;
  let config: { playtestMode?: unknown } | null;
  try {
    config = JSON.parse(raw.toString("utf8"));
  } catch {
    // The engine reports malformed config during validation.
    return undefined;
  }
  return GameplayModeSchema.safeParse(config?.playtestMode).data;
}

export async function readDesignConstraintsFromSourceRev(
  store: LocalCasStore,
  sourceRev: string,
): Promise<DesignConstraints | null> {
  const source = await store.openSourceSnapshot(sourceRev);
  const raw = await source.readFile("design-constraints.json", 1024 * 1024);
  if (raw === null) return null;
  return DesignConstraintsSchema.parse(JSON.parse(raw.toString("utf8")));
}

async function listChangedSourceFiles(store: LocalCasStore, previous: string, next: string): Promise<string[]> {
  if (previous === next) return [];
  const [before, after] = await Promise.all([
    store.openSourceSnapshot(previous),
    store.openSourceSnapshot(next),
  ]);
  return listChangedSourceEntries(before.files, after.files);
}

async function changesOnlyDesignConstraints(store: LocalCasStore, previous: string, next: string): Promise<boolean> {
  const [before, after] = await Promise.all([store.openSourceSnapshot(previous), store.openSourceSnapshot(next)]);
  const runtimeFiles = (snapshot: typeof before) => snapshot.files.filter((entry) => entry.path !== "design-constraints.json");
  const oldFiles = runtimeFiles(before);
  const newFiles = runtimeFiles(after);
  return after.files.some((file) => file.path === "design-constraints.json") &&
    oldFiles.length === newFiles.length && oldFiles.every((entry, index) => {
      const other = newFiles[index]!;
      return entry.path === other.path && entry.sha256Hex === other.sha256Hex && entry.bytes === other.bytes;
    });
}

export async function verifyDesignConstraintsPreserved(params: {
  store: LocalCasStore;
  sourceRev: string;
  baseline: DesignConstraints | null;
  authorizedRuleChangeIds?: readonly string[];
  allowCustomInstructionsChange: boolean;
  allowArtDirectionChange: boolean;
}): Promise<DesignConstraints | undefined> {
  const source = await params.store.openSourceSnapshot(params.sourceRev);
  const candidateRaw = await source.readFile("design-constraints.json", 1024 * 1024);

  if (params.baseline && candidateRaw === null) {
    throw new LockedRuleViolationError(
      "Agent deleted design-constraints.json containing creator constraints",
      params.baseline.lockedRules.map((r) => r.id),
    );
  }
  if (candidateRaw === null) {
    return;
  }

  let candidate: DesignConstraints;
  try {
    candidate = DesignConstraintsSchema.parse(JSON.parse(candidateRaw.toString("utf8")));
  } catch (err) {
    throw new LockedRuleViolationError(
      `Invalid or corrupted design-constraints.json blocks commit: ${err instanceof Error ? err.message : String(err)}`,
      params.baseline?.lockedRules.map((r) => r.id) ?? [],
    );
  }

  if (candidate.creatorRequest !== params.baseline?.creatorRequest) {
    throw new LockedRuleViolationError("Preserve the original creatorRequest; put evolving design decisions in coreLoop, visualDirection and signatureMoment.");
  }
  if (!params.allowCustomInstructionsChange && candidate.customInstructions !== params.baseline?.customInstructions) {
    throw new LockedRuleViolationError("Project customInstructions can only be changed by the creator in project settings");
  }
  if (
    !params.allowArtDirectionChange &&
    JSON.stringify(candidate.artDirection ?? null) !== JSON.stringify(params.baseline?.artDirection ?? null)
  ) {
    throw new LockedRuleViolationError("Project artDirection (Art Style Bible) can only be changed by the creator in Assets settings");
  }

  if (!params.baseline) {
    return candidate;
  }

  const authorized = new Set(params.authorizedRuleChangeIds ?? []);
  const baselineById = new Map(params.baseline.lockedRules.map((r) => [r.id, r]));
  const candidateById = new Map(candidate.lockedRules.map((r) => [r.id, r]));
  const violatedIds: string[] = [];
  const messages: string[] = [];

  for (const baseRule of params.baseline.lockedRules) {
    if (authorized.has(baseRule.id)) continue;
    const current = candidateById.get(baseRule.id);
    if (!current) {
      violatedIds.push(baseRule.id);
      messages.push(
        `Locked rule "${baseRule.id}" ("${baseRule.statement}") was deleted without app authorization`,
      );
      continue;
    }
    if (
      current.statement !== baseRule.statement ||
      current.lockedAtRevision !== baseRule.lockedAtRevision ||
      current.category !== baseRule.category
    ) {
      violatedIds.push(baseRule.id);
      messages.push(`Locked rule "${baseRule.id}" was mutated without app authorization`);
    }
  }

  // Also forbid AI from silently adding unauthorized locked rules!
  for (const candRule of candidate.lockedRules) {
    if (baselineById.has(candRule.id)) continue;
    if (authorized.has(candRule.id)) continue;
    violatedIds.push(candRule.id);
    messages.push(
      `Locked rule "${candRule.id}" ("${candRule.statement}") was added without explicit user authorization`,
    );
  }

  const ruleViolationCount = violatedIds.length;
  const baseRegressionProbes = params.baseline.regressionProbes ?? [];
  if (baseRegressionProbes.length > 0) {
    const candidateRegressionProbes = candidate.regressionProbes ?? [];
    if (candidateRegressionProbes.length < baseRegressionProbes.length) {
      violatedIds.push("regressionProbes");
      messages.push(
        `Locked regressionProbes (${baseRegressionProbes.length}) cannot be deleted or reduced (found ${candidateRegressionProbes.length}); append new probes instead`,
      );
    } else {
      for (let i = 0; i < baseRegressionProbes.length; i++) {
        if (canonicalJson(candidateRegressionProbes[i]) !== canonicalJson(baseRegressionProbes[i])) {
          violatedIds.push(`regressionProbes[${i}]`);
          messages.push(
            `Locked regressionProbes[${i}] ("${baseRegressionProbes[i]!.action}") was modified or removed; only appending new regressionProbes is allowed`,
          );
        }
      }
    }
  }

  if (violatedIds.length > 0) {
    throw new LockedRuleViolationError(
      messages.join("; "),
      [...new Set(violatedIds)],
      violatedIds.length === ruleViolationCount,
    );
  }
  return candidate;
}

export function formatDesignConstraintsPromptBlock(parsed: DesignConstraints): string {
  const locks = parsed.lockedRules
    .map((r) => `- [${r.category}] ${r.statement} (locked at v${r.lockedAtRevision})`)
    .join("\n");
  const artBible = parsed.artDirection
    ? [
        `Art Style Bible (MUST FOLLOW across visuals, UI, shaders, and generated assets):`,
        parsed.artDirection.presetId ? `- Preset: ${parsed.artDirection.presetId}` : "",
        parsed.artDirection.stylePrompt ? `- Style: ${parsed.artDirection.stylePrompt}` : "",
        parsed.artDirection.paletteHex.length > 0
          ? `- Palette: ${parsed.artDirection.paletteHex.join(", ")}`
          : "",
        parsed.artDirection.lighting ? `- Lighting: ${parsed.artDirection.lighting}` : "",
        parsed.artDirection.cameraStyle ? `- Camera/Framing: ${parsed.artDirection.cameraStyle}` : "",
        parsed.artDirection.avoidList.length > 0
          ? `- Avoid: ${parsed.artDirection.avoidList.join(", ")}`
          : "",
      ]
        .filter(Boolean)
        .join("\n")
    : "";
  const directorSpecBlock = formatDirectorSpecPromptBlock(parsed.directorSpec);
  const topLevelDepthBlock = formatGameplayDepthPromptLines({
    genreAnchor: parsed.genreAnchor,
    progressionArc: parsed.progressionArc,
    assetPlan: parsed.assetPlan,
  }).join("\n");
  const regressionBlock = parsed.regressionProbes?.length
    ? `Locked Regression Probes (append new probes as mechanics land; never delete existing probes):\n${parsed.regressionProbes
        .map((probe: ExperienceProbe, idx: number) => `- [${idx + 1}] ${probe.action} -> ${probe.expected}`)
        .join("\n")}`
    : "";
  return [
    `## Versioned Design Constraints (${parsed.gameTitle})`,
    parsed.creatorRequest ? `Original creator request (preserve this record; apply later requested changes): ${parsed.creatorRequest}` : "",
    `Core Fantasy: ${parsed.coreFantasy}`,
    `Core Loop: ${parsed.coreLoop}`,
    `Key Player Choices: ${parsed.keyChoices.join(" | ")}`,
    `Player camera: ${parsed.visualDirection.camera}`,
    `Scene palette: ${parsed.visualDirection.palette.join(", ")}`,
    parsed.signatureMoment ? `Signature player action and visible result: ${parsed.signatureMoment}` : "",
    `Visual Hierarchy: ${parsed.visualDirection.readabilityHierarchy.join(" > ")}`,
    `UI Safe Zones: ${parsed.visualDirection.uiSafeZones}`,
    artBible,
    topLevelDepthBlock,
    directorSpecBlock,
    regressionBlock,
    locks ? `Locked Rules (MUST PRESERVE unless explicitly revoked by user):\n${locks}` : "",
    parsed.customInstructions?.trim()
      ? `Project Custom Instructions (MUST FOLLOW):\n${parsed.customInstructions.trim()}`
      : "",
  ]
    .filter(Boolean)
    .join("\n");
}

export type PromptToolSurface = "unified" | "legacy";

function resolvePromptToolSurface(explicit?: PromptToolSurface): PromptToolSurface {
  if (explicit === "unified" || explicit === "legacy") return explicit;
  const envVal =
    typeof process !== "undefined" ? process.env?.PRESSMAKE_TOOL_SURFACE?.trim().toLowerCase() : undefined;
  if (envVal === "unified") return "unified";
  return "legacy";
}

function promptToolRef(
  surface: PromptToolSurface,
  legacyName: string,
  unifiedName: string,
  action?: string,
): string {
  if (surface === "legacy") return legacyName;
  return action ? `${unifiedName} (action: "${action}")` : unifiedName;
}

function buildModelAssetWorkflow(surface: PromptToolSurface): string {
  const libSearch = promptToolRef(surface, "pressmake_library_search", "pressmake_asset", "library_search");
  const gen3d = promptToolRef(surface, "pressmake_generate_3d_model", "pressmake_asset", "generate_3d_model");
  const resumeMedia = promptToolRef(surface, "pressmake_resume_media_operation", "pressmake_asset", "resume_media");
  const playtestCand = promptToolRef(surface, "pressmake_playtest_candidate", "pressmake_verify", "playtest_candidate");
  return [
    "3D asset production:",
    `- When the requested work needs a new or redesigned player, vehicle, distinctive prop, or other important visible mesh, check the project and run ${libSearch} with kind model3d. Reuse a fitting model when it meets the brief.`,
    `- When that search leaves a required asset missing or the creator wants an original design, call ${gen3d} proactively if it is available. Use the configured default provider unless the creator picks another. Describe one isolated, game-ready subject, carry over the game's art direction, and save it to a stable path under assets/models/. Use image-to-3d for a suitable reference available in the workspace and text-to-3d otherwise.`,
    `- Keep generation scoped to the requested assets. Use a single job per required model. ${gen3d} defaults to waitSeconds=0 (queues durably in host background and returns outcome="pending" immediately) so you can write game code, levels, UI, and clean procedural fallbacks in parallel instead of waiting idle. Save the returned operationId, NEVER spin-loop ${resumeMedia}, and call ${resumeMedia} (waitSeconds: 0 to check/collect immediately, or 30..90 only once nothing else blocks progress) before loading the GLB and before ${playtestCand}. If still pending at handoff, report the receipt and which fallback is active. A completed remote model with a download error is recoverable via ${resumeMedia} using its operation ID and output path. A confirmed capacity rejection has no remote task; continue other work and later retry ${gen3d} with the same operation ID and inputs. If the provider rejects generation for maintenance, report the blocker and keep the original request for later. Honor requests for existing assets, procedural art, or no generation.`,
    "- Use the returned SHA-256 to record the GLB in src/assets.manifest.json as a model3d slot with its actual provider and provenance. Load the local file through the game's existing scene or asset loader, fit its pivot, scale and orientation, and preserve gameplay and collision contracts.",
    `- Verify the loaded model in a real candidate playtest, using ${playtestCand} when available. Check that it appears in the intended gameplay view. Report a pending or failed job accurately and distinguish an asset file from a model placed and verified in the scene.`,
  ].join("\n");
}

function buildImageAssetWorkflow(surface: PromptToolSurface): string {
  const libSearch = promptToolRef(surface, "pressmake_library_search", "pressmake_asset", "library_search");
  const genImage = promptToolRef(surface, "pressmake_generate_image", "pressmake_asset", "generate_image");
  const genSfx = promptToolRef(surface, "pressmake_generate_sfx", "pressmake_audio", "sfx");
  const genMusic = promptToolRef(surface, "pressmake_generate_music", "pressmake_audio", "music");
  const genAudio = promptToolRef(surface, "pressmake_generate_audio", "pressmake_audio", "procedural");
  const imgProcess = promptToolRef(surface, "pressmake_image_process", "pressmake_asset", "process_image");
  const checkPixel = promptToolRef(surface, "pressmake_check_pixel_art", "pressmake_asset", "check_pixel_art");
  const playtestCand = promptToolRef(surface, "pressmake_playtest_candidate", "pressmake_verify", "playtest_candidate");
  return [
    "2D asset production:",
    `- When the requested work needs a new or upgraded hero sprite, character sheet, background, tileset, or UI icon, check the project and run \`${libSearch}\` (\`sprite\` / \`spritesheet\` / \`background\`) first, reusing fitting assets when they match the brief.`,
    `- When a required 2D asset is missing or needs original art, generate it with \`${genImage}\` (carrying over \`artDirection\` and palette; share a reference image across frames of the same character; pass \`waitSeconds: 0\` to batch multiple sprites in host background while coding), and generate crisp audio cues/loops with \`${genSfx}\` / \`${genMusic}\` (or \`${genAudio}\`). If any media tool returns \`outcome: "pending"\`, save the \`operationId\`, keep coding independent logic/fallbacks, and collect via \`${promptToolRef(surface, "pressmake_resume_media_operation", "pressmake_asset", "resume_media")}\` (\`waitSeconds: 0\`) before processing or verifying.`,
    `- Clean and align generated PNGs with \`${imgProcess}\` before binding: run \`op: "bg_remove"\` (with \`despill: true\` to strip fringe halos and \`removeInteriorHoles: true\` to clear enclosed background pockets) + \`op: "trim"\`; use \`op: "fix_pixel_art"\` + \`${checkPixel}\` for pixel art; use \`op: "normalize_frames"\` (union bounding box + \`bottom-center\` / \`center\` anchor alignment) so sprite sheets never jitter; use \`op: "make_tileable"\` for seamless repeating ground/sky tiles; and use \`op: "derive_pbr"\` for Phaser \`Light2D\` normal/roughness maps.`,
    `- Keep shipped media under \`assets/\` and register each slot's SHA-256, provenance, and license in \`src/assets.manifest.json\`. Verify every asset in \`${playtestCand}\` on both desktop and 9:16 mobile viewports.`,
  ].join("\n");
}

const TWO_D_CRAFT_GUIDANCE = [
  "High-Craft 2D Runtime & Feel Pipeline (for Phaser 2D):",
  "- Visual Layering & Silhouettes: separate sky/far parallax (`scrollFactor` 0.1-0.3), mid dressing (0.4-0.7), high-contrast playfield, readable actors (distinct hue + rim contrast), VFX, and HUD using explicit `setDepth` constants; anchor grounded characters at `(0.5, 1)`.",
  "- Shared Mix & Loudness (`@pressmake/game-sdk`): route audio through `AudioDirector` (`createAudioDirector`) with `music` (-18 dBFS), `sfx` (-10 dBFS), `ui` (-12 dBFS), and `voice` (-6 dBFS) buses into a master compressor, `unlock()` on first user gesture, `duckMusic(...)` on heavy hits, `playSynthCue(...)` procedural fallback, and real telemetry via `getAudioMetrics()`.",
  "- Tactile Feel (`@pressmake/game-sdk`): wire `Juice2D` (`createJuice2D` / `FEEL_PRESETS` light/medium/heavy, `HitStopController` selective combatant freeze with input buffering, `CameraShake2D` squared trauma decay respecting `reducedMotion`, `SquashStretchSpring`, `HitFlashTimer`, and `createParticleBurst`) driven by single-source gameplay events.",
  "- Layout, Touch & Direct Editing: keep HUD clear of safe-area insets with zero horizontal overflow at `390x844` and `1280x720`, keep touch buttons >=44x44px with `data-pm-action` IDs, and register editable scene entities via `createStageDirectEditBridge` (`@pressmake/game-sdk`) for depth-sorted picking and live `src/config.json` / slot patching.",
  "- Live tuning: src/config.json spec categories are feel, difficulty, presentation and accessibility. Use presentation for camera and feel for steering. A numeric default and its configured value must be inside the declared range and on its step grid.",
].join("\n");

function buildThreeRuntimeGuidance(surface: PromptToolSurface): string {
  const processActor = promptToolRef(surface, "pressmake_process_3d_actor", "pressmake_asset", "process_3d_actor");
  const playtestCand = promptToolRef(surface, "pressmake_playtest_candidate", "pressmake_verify", "playtest_candidate");
  return [
    "High-Craft 3D Runtime & Studio Production Pipeline (MANDATORY for Three.js 3D):",
    "- Import composable runtime kits from `@pressmake/three-runtime` instead of hand-coding flat WebGL boxes or naive physics:",
    "  `createThreeGameShell`, `createActorAnimationGraph`, `createWorldPresentation`, `createTerrainSurface`, `createPathSurface`, `createKitbashDressing`, `createWindowFacadeMaterial`, `createHeroPresentation`, `createSignatureEffects`, `ContactBus`, `ProceduralHeightfield`, `SlopeGlideController`, `createTieredRenderer`, `createAtmosphericSkyRig`, `createSurfaceTrailSystem`, `createStylizedArticulatedRig`, `createHumanoidPoseController` (with `enforceFootLock`), `createFollowCamera3C`, `createThirdPersonOrbitCamera`, `createTopDownCamera`, `createContactVfxSystem`, `createLayeredAudioEngine`, `FrameTimeTracker`.",
    `- Follow the 5-stage production flow inside your turn: (1) Lock the genre-native \`coreLoop\`, \`genreAnchor\`, \`progressionArc\`, \`assetPlan\`, and \`signatureMoment\` in \`design-constraints.json\` (tailor pacing, beats, and win/lose loop to the creator's genre — puzzle, rhythm, combat, deduction, builder, sim, platformer, or vehicle — never forcing a generic arcade timer or racing loop), (2) Set atmospheric lighting/sky/palette & layered audio direction, (3) Process any generated/imported 3D \`.glb\` through \`${processActor}\` so pivots, metric scale, sockets, and humanoid rigs are verified (never drop static unrigged statues as hero characters) and drive GLB clips with \`createActorAnimationGraph\`, (4) Wire single-source \`ContactBus\` events to animation, persistent ground trails, VFX, camera (\`addTrauma\` / \`occluders\` / \`autoPortraitFraming\`), and audio, plus ensure every \`src/config.json\` slider measurably affects gameplay, (5) Run \`${playtestCand}\` and inspect all returned multi-frame screenshots (up to 4 frames) + telemetry; fix top 1-3 highest-impact visual/feel flaws within at most 2 critique passes.`,
  ].join("\n");
}

function buildThreeBlankWorldCraftGuidance(surface: PromptToolSurface): string {
  const matArtKit = promptToolRef(surface, "pressmake_materialize_art_kit", "pressmake_asset", "materialize_art_kit");
  const gen3d = promptToolRef(surface, "pressmake_generate_3d_model", "pressmake_asset", "generate_3d_model");
  const processActor = promptToolRef(surface, "pressmake_process_3d_actor", "pressmake_asset", "process_3d_actor");
  return [
    "Three.js 3D World-Craft Runtime Kit (MANDATORY for original Three.js 3D games — compose your original layout, rules, and mechanics on top of these visual primitives):",
    "- `src/main.ts` ALREADY wires `createOriginalThreeGame` + `src/look-spec.json` + `window.__PRESSMAKE__` + `#btn-start`/`#btn-hud-restart` + `createStageDirectEditBridge` (powered by `createThreeGameShell` underneath). Build your original 3D rules, world geometry, camera, controls, and feel directly inside `createOriginalThreeGame` hooks instead of rewriting renderer/probe/hook/HUD boilerplate.",
    "- The bound <pressmake-look-spec> and `src/look-spec.json` decide which kits apply. For standard-pbr preserve authored material response and use neutral ACES. Register the visible scene and the actionable focal object (`shell.setFocalObject(...)`) for the live gameplay audit.",
    "- Compose world primitives from `@pressmake/three-runtime` as needed: `createWorldPresentation`, `createCelSky`, `createTerrainSurface`, `createPathSurface`, `createKitbashDressing`, `createWindowFacadeMaterial`, `createActorAnimationGraph`, `createHumanoidPoseController`, `createHeroPresentation` and `createSignatureEffects`. Choose `createFollowCamera3C`, `createThirdPersonOrbitCamera` or `createTopDownCamera` if it matches the player’s perspective. Follow the genre references selected for this brief.",
    `- Offline Art Kit (ONE call to \`${matArtKit}\` using ONLY the exact \`One-Call Materialize IDs\` listed in \`<pressmake-look-spec>\`): follow the theme-specific IDs in \`<pressmake-look-spec>\` verbatim — NEVER force \`models/coastal_kit\`, \`hdri/golden-coast\`, or dark cracked \`pbr/asphalt/diff\` (\`pbr/asphalt/*\`) onto cartoon circuits, alpine, or non-coastal worlds (reserve \`models/coastal_kit\` strictly for coastal themes, and \`hdri/night-city\` + \`models/city_kit\` for wet-night \`unbound-neon\` worlds).`,
    `- Generate the original focal character, vehicle, or landmark with ${gen3d} where appropriate. Use ${processActor} to fit it and preserve approved materials. Inspect its actual mesh and articulation before binding it. Keep the focal silhouette legible in the title and from the real gameplay camera.`,
    "- Expanded `@pressmake/three-runtime` Visual Kits: for 3D pixel-art diorama / HD-2D looks (`look=\"pixel-diorama-3d\"`), use `createWorldPresentation(..., { look: \"pixel-diorama-3d\" })` or `@pressmake/three-runtime/pixel-diorama` (`createPixelDioramaPipeline` + `createCutawayController` for doll's-house near-wall cutaway) with merged-by-material voxel/pixel meshes; for poetic mirror water/lagoons, import `@pressmake/three-runtime/mirror-water` (`createMirrorWaterSurface` with planar reflections + ContactBus bootfall ripples); for comic cel punch, enable `createStylizedCelMaterial({ halftoneShadows: true })` and `@pressmake/three-runtime/stylized-vfx` (`createComicOnomatopoeiaSystem` for `WHOOSH! / ZAP! / POW!` bursts).",
    "- Hard Anti-Slop Bans (enforced by Scene-Graph Craft Audit V2): NEVER ship shadowless sunlit land scenes (`SHADOWLESS_SUNLIT_WORLD`), NEVER use unlit `MeshBasicMaterial` for terrain, roads, walls, or buildings (`UNLIT_WORLD_MATERIALS`), NEVER spam repeated primitive `IcosahedronGeometry` / `SphereGeometry` / `ConeGeometry` / `BoxGeometry` bushes, trees, or foreground city blocks (`PRIMITIVE_DRESSING_SPAM`), NEVER leak off-brief `coastal_kit` props onto non-coastal worlds (`OFF_BRIEF_THEME_KIT`), NEVER ship empty driverless open-cockpit karts or primitive-blob rivals (`HERO_OR_FLEET_COHESION`), and NEVER overwrite Voxa3D PBR hero textures with flat monochrome cel paint.",
  ].join("\n");
}

export function buildSystemPrompt(
  project: ProjectMeta,
  constraintsBlock: string,
  extraSystemPromptBlocks: readonly string[] = [],
  options?: { toolSurface?: PromptToolSurface },
): string {
  const toolSurface = resolvePromptToolSurface(options?.toolSurface);
  const playtestCandTool = promptToolRef(
    toolSurface,
    "pressmake_playtest_candidate",
    "pressmake_verify",
    "playtest_candidate",
  );
  const is3d = project.engineId === "three-3d" || project.engineId === "godot-4";
  const isThree3d = project.engineId === "three-3d";
  const isPhaser2d = project.engineId === "phaser-2d";
  const is2dAssetCapable = isPhaser2d || (project.engineId === "godot-4" && !project.archetypeId?.includes("3d") && project.skeletonId !== "puzzle-room-3d" && project.skeletonId !== "forward-plus-3d" && project.lookPreset !== "godot-forward-plus");
  const blankGuidance = project.skeletonId === "blank"
    ? [
        "Develop an original game around the creator's idea. Lock the genre-native player verb, decision, consequence, `genreAnchor` (`firstGlance`, `nativeFun`, `outcome`, `rejectedCliche`, `signatureTwist`, `peakMoment`), `progressionArc` (`beats`, `difficultyCurve`, `contentInventory`, `winLoseLoop`), and closed-loop `assetPlan` in design-constraints.json — never force a stock 30s arcade timer or racing loop onto puzzle, rhythm, deduction, sim, builder, or combat briefs. Use visualDirection for agent-authored art decisions; preserve creatorRequest, customInstructions and the creator-owned artDirection override.", 
        "First-2-seconds opening shot & live world menu: frame the opening shot intentionally for the genre on both desktop and 9:16 mobile (open worlds establish foreground hero, mid-ground landmark, and horizon depth; tabletop, craft, puzzle, and interior scenes use crisp hero workbench framing, tactile surface lighting, and readable interactive components instead of forcing a distant horizon). Float a crisp lightweight title over a live moving attract-mode scene rather than burying a frozen model under a heavy dark scrim, while keeping post-Start gameplay strictly player-controlled with zero auto-driving.",
        "Camera-facing detail & distinct silhouettes: invest detail and secondary motion budget where the player's camera actually looks (such as third-person hero back, shoulders, tail, and scarf/cloak inertia) and give rivals or enemies distinct, readable silhouettes instead of generic blobs.",
        "Contract-first & single-table coupling: lock coordinate, state, and event conventions up front and drive physics response, surface dust/VFX particles, audio cues, and UI indicators from one shared surface/tuning parameter table.",
        "For a brief idea, keep the first release to one polished, replayable slice: a clear start, one genre-defining decision with visible feedback, a result and replay. Choose one scenario and the smallest cast and asset set that make it work. Explicit creator requirements and approved plans determine any larger scope. When the director brief marks ideas as optional follow-up, keep them out of the current build and acceptance checks.",
        "Identify the hardest thing this particular game must do well. Choose or write the missing production method (e.g. a clue graph, timing map, material, layout tool or animation). Build and inspect that interaction at the player camera before expanding content. Use project-specific modules when the library has no fit.",
        "Make the first playable action discoverable in the scene, show what a valid action changed, and explain why a blocked action did not work without silently consuming progress. Match control hints to the active input; avoid desktop-only instructions on touch. Check the core action and objective visibility at the actual portrait and desktop camera sizes, not only the title screen.",
        "If a failed action sends the player to a checkpoint, retain a short explanation of what failed, what progress was kept, and the next actual control until a deliberate retry starts. On browser games use createCheckpointRetryNotice(host) from @pressmake/game-sdk with a visible HUD status element. Reproduce the missed path, wait while doing nothing, then retry; never replace the explanation with a generic start hint on a timer.",
        "If the brief requests Undo in a discrete puzzle, use createGameUndoHistory from @pressmake/game-sdk. Save compact board/rule state before accepted moves only; illegal moves don't create history or consume moves. Restore derived HUD and world from the saved rule state with a visible Undo on both inputs. Reset clears history; do not rewind separate settings, overall records or unrelated time. Don't impose undo on action games or briefs that do not want it.",
        "Create the assets visible during play first. Share a visual reference across compatible assets where available; preserve intentional differences among scenery, interactive props and UI. Respect the requested scope and media budget.",
        project.archetypeId
          ? isThree3d
            ? "The trusted playtest mode is generic-interactive and the initial scene is main. The current blank template wires createOriginalThreeGame with src/look-spec.json, ?seed=/?scene=, #btn-start, #btn-hud-restart, window.__PRESSMAKE__ (phase, flat metrics, recentEvents, objects with normalized screenBounds, optional runSelfTests), and createStageDirectEditBridge. Populate your game's state, gameplay metrics, selectable objects and touchActions. Set assetSlotId on asset-backed objects using IDs from src/assets.manifest.json. Respect src/config.json.playtestMode."
            : "The trusted playtest mode is generic-interactive and the initial scene is main. Read seed and scene from the launch URL (?seed=0&scene=main); report scene as sceneId and start in menu. Provide a real #btn-start, a reachable #btn-hud-restart or #btn-restart on touch and desktop, and restart to the same initial state. window.__PRESSMAKE__.getSnapshot() returns {schemaVersion:1,phase,sceneId,tick,seed,metrics,recentEvents,objects}. Optional window.__PRESSMAKE__.runSelfTests() may return synchronous or async rule-invariant check results. Phases are menu, playing, paused, upgrade, cleared or failed. metrics is a flat map of numbers/strings/booleans; recentEvents contains strings; each object has sceneId,objectId,kind,label and optional normalized screenBounds {x,y,w,h}. Render the game on a canvas. Respect src/config.json.playtestMode."
          : "",
        project.engineId === "godot-4" ? "The Godot export already provides the web hook and start/restart buttons. In GDScript, use JavaScriptBridge.get_interface('__PRESSMAKE_GODOT__'), getInitialSeedStr(), consumePendingCommand() and publishSnapshot(JSON.stringify(snapshot)) per physics tick. Keep native callbacks and actual game state authoritative." : "",
        "Write design-constraints.json.experienceProbe for the genre-defining interaction from a fresh playing state. Assert its player-visible consequence (e.g. a drift earns charge, a clue connects, a shape changes); basic movement or button presses alone only test control wiring. Append verified mechanic probes to design-constraints.json.regressionProbes and preserve existing ones. Supply {action,expected,desktop:[...],mobile:[...],metric?:{name,equals},settleMs?:0..1500}. Each array has 1..6 steps and at least one native input. Use tap or drag for touch, key for desktop, and chord or multiTap for simultaneous controls. Each item includes type. Coordinates are normalized to the viewport; use {target:'action-id'} for a visible data-pm-action target. Key, chord, drag and multiTap can have holdMs up to 1500 or until:{condition:{operator:'gte',metric:'checkpointCount',value:1},timeoutMs:3000}. Conditions also support eq, lte and phase. Use type:'wait' with until for observation after release. Each timeout is at most 5000 ms and the sum per viewport at most 12000 ms. Choose a persistent gameplay metric; omit it only when the result needs visual inspection.",
        "Record the relevant game-specific failure modes in design-constraints.json.directorSpec.verificationChecklist and inspect those checks on desktop and mobile. Preserve any approved checklist, and keep first-playable checks focused on the current scenario and its failure, completion and restart states.",
        `Call ${playtestCandTool} with both viewports after the core action works. Compare before/after frames to the creator's request. Identify the most damaging visible defect, correct it in the playable scene and verify that exact interaction again. Do not equate an engineering score or a poster with visual acceptance.`,
        "Use stable object IDs, deterministic restart and a working start control. Preserve the engine's native entry point, the existing Press Make hook contract and src/config.json. Place shipped media under assets/.",
      ].filter(Boolean).join("\n")
    : "";
  return [
    `You are Press Make's game creation agent working on "${project.name}" (engine: ${project.engineId}).`,
    blankGuidance,
    isThree3d
      ? project.skeletonId === "blank"
        ? buildThreeBlankWorldCraftGuidance(toolSurface)
        : buildThreeRuntimeGuidance(toolSurface)
      : isPhaser2d
        ? TWO_D_CRAFT_GUIDANCE
        : "",
    "Use ONLY the provided workspace tools to inspect and edit project files.",
    "Make edits in small, coherent steps. Write at most one substantial file or two small related files per step. Wait for the write result before generating the next batch. For a large file, write a valid skeleton first, then add functionality in focused patches. Finish the requested work in the same turn.",
    "Preserve fixed-timestep simulation determinism, stable scene/object IDs, src/config.json tuning schema, and window.__PRESSMAKE__ diagnostic hook.",
    "Preserve customInstructions, artDirection, lockedRules, and locked regressionProbes in design-constraints.json. lockedRules belong to the creator. Leave an empty list empty and put implementation decisions in coreLoop, keyChoices or code comments. Never modify or weaken tests outside the workspace or break restart/state-reset behavior.",
    is3d ? buildModelAssetWorkflow(toolSurface) : "",
    is2dAssetCapable ? buildImageAssetWorkflow(toolSurface) : "",
    project.sceneAuditPolicy ? [
      `The host requires a live scene audit on both viewports for the project's ${project.sceneAuditPolicy.lighting} ${project.sceneAuditPolicy.setting} look.`,
      "Register the renderer, scene and camera that draw the gameplay canvas. Keep the playable subject readable in the captured action frame.",
    ].join(" ") : "",
    constraintsBlock,
    ...extraSystemPromptBlocks,
  ]
    .filter(Boolean)
    .join("\n\n");
}

function buildUserPrompt(command: Extract<TurnCommand, { kind: "create" | "edit" }>): string {
  const parts: string[] = [command.prompt];
  if (command.kind === "edit" && command.selectedObject) {
    parts.push(
      `\n[Selected Object]\nsceneId=${command.selectedObject.sceneId} objectId=${command.selectedObject.objectId} kind=${command.selectedObject.kind} label="${command.selectedObject.label}"`,
    );
  }
  if (command.kind === "edit" && command.annotations?.length) {
    const notes = command.annotations
      .map(
        (a) =>
          `- #${a.id} (${a.bounds.x.toFixed(2)},${a.bounds.y.toFixed(2)} ${a.bounds.w.toFixed(2)}x${a.bounds.h.toFixed(2)}): ${a.note}`,
      )
      .join("\n");
    parts.push(`\n[Canvas Annotations]\n${notes}`);
  }
  return parts.join("\n");
}

function buildRepairPrompt(
  command: Extract<TurnCommand, { kind: "create" | "edit" }>,
  feedback: AiRepairFeedback,
): string {
  const detailsBlock = feedback.details.slice(0, 12).map((d) => `- ${d}`).join("\n");
  return [
    `Automatic self-repair attempt #${feedback.round} for your previous change ("${command.prompt}").`,
    `Stage failed: ${feedback.stage}`,
    `Summary: ${feedback.summary}`,
    detailsBlock ? `Diagnostics:\n${detailsBlock}` : "",
    "Inspect the workspace files, fix the root cause without weakening safety or breaking restart/determinism, and keep locked rules in design-constraints.json intact.",
  ]
    .filter(Boolean)
    .join("\n\n");
}

function buildResumeInterruptedPrompt(
  command: Extract<TurnCommand, { kind: "create" | "edit" }>,
  resumeFromCandidateSourceRev: string,
): string {
  return [
    buildUserPrompt(command),
    `[Resumed Interrupted Progress From Candidate Snapshot ${resumeFromCandidateSourceRev.slice(0, 12)}]`,
    "The workspace is pre-populated with files already written before the previous run was stopped or interrupted. Inspect existing files first, preserve valid work already on disk, and continue finishing the requested changes without rewriting completed files from scratch.",
  ].join("\n\n");
}

function buildResumeRepairPrompt(
  command: Extract<TurnCommand, { kind: "create" | "edit" }>,
  feedback: AiRepairFeedback,
  resumeFromCandidateSourceRev?: string,
): string {
  const detailsBlock = feedback.details.slice(0, 12).map((d) => `- ${d}`).join("\n");
  return [
    buildUserPrompt(command),
    resumeFromCandidateSourceRev
      ? `[Targeted Resume From Failed Candidate Snapshot ${resumeFromCandidateSourceRev.slice(0, 12)}]`
      : "[Targeted Repair From Previous Failure Diagnosis]",
    "The workspace is pre-populated with the exact files from the previous failed candidate (no unverified draft was committed). Repair directly on top of these files instead of rewriting from scratch.",
    `Stage failed: ${feedback.stage}`,
    `Summary: ${feedback.summary}`,
    detailsBlock ? `Diagnostics:\n${detailsBlock}` : "",
    "Preserve fixed-timestep determinism, restart/state-reset behavior, and keep locked rules in design-constraints.json intact.",
  ]
    .filter(Boolean)
    .join("\n\n");
}
