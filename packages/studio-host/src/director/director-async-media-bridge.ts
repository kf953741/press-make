import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import path from "node:path";
import {
  MediaJobJournal,
  adoptCandidateIntoSlot,
  generateCandidateAsset,
  createRestrictedWorkspaceOps,
  type LocalCasStore,
  type LocalLedger,
} from "@pressmake/core";
import {
  AssetsManifestSchema,
  ImageGenerationRequestSchema,
  canonicalJson,
  type ArtRecipe,
  type AssetCandidate,
  type AssetPlanItem,
  type AssetProvenance,
  type AssetsManifest,
  type DesignConstraints,
} from "@pressmake/protocol";
import { sha256Hex } from "@pressmake/protocol/node";
import type { StudioMediaProviderHandle } from "../host/types.js";

const SAFE_DIRECTOR_PNG_PATH_RE = /^assets\/(?:[a-z0-9_-]+\/)*[a-z0-9_-]+\.png$/;

export type DirectorAsyncMediaJobStatus =
  | "queued"
  | "running"
  | "candidate_ready"
  | "adopted"
  | "reverted"
  | "failed"
  | "unavailable";

export interface DirectorAsyncMediaProvenance {
  readonly source: "generated" | "fallback_procedural";
  readonly provider?: string;
  readonly model?: string;
  readonly providerAccountId?: string;
  readonly contentHash?: string;
  readonly idempotencyKey: string;
  readonly journalJobId?: string;
}

export interface DirectorAsyncMediaJobRecord {
  readonly jobId: string;
  readonly projectId: string;
  readonly slotId: string;
  readonly assetPlanId: string;
  readonly role: string;
  readonly targetPath: string;
  readonly fallback: string;
  readonly blocksFirstPlayable: false;
  readonly status: DirectorAsyncMediaJobStatus;
  readonly provenance: DirectorAsyncMediaProvenance;
  readonly candidate?: AssetCandidate;
  readonly lastAdoptionId?: string;
  readonly errorMessage?: string;
  readonly createdAt: string;
  readonly updatedAt: string;
}

interface PreviousSlotBackup {
  readonly existedInManifest: boolean;
  readonly previousManifestSlot?: AssetsManifest["slots"][number];
  readonly existedOnDisk: boolean;
  readonly previousFileBytes?: Uint8Array;
}

export interface UndoableSlotAdoptionRecord {
  readonly adoptionId: string;
  readonly jobId: string;
  readonly projectId: string;
  readonly workspaceDir: string;
  readonly slotId: string;
  readonly targetPath: string;
  readonly adoptedHash: string;
  readonly provenance: AssetProvenance;
  readonly fallback: string;
  readonly impactScope: "asset_slot";
  readonly applyPolicy: "live";
  readonly state: "adopted" | "undone";
  readonly adoptedAt: string;
  readonly undoneAt?: string;
}

export interface DirectorAsyncMediaEnqueueResult {
  readonly jobs: readonly DirectorAsyncMediaJobRecord[];
  readonly blocksFirstPlayable: false;
  readonly guidance: string;
}

export interface DirectorAsyncMediaBridgeOptions {
  /** Optional persistent or in-memory MediaJobJournal; defaults to an in-memory project journal. */
  readonly journal?: MediaJobJournal;
  /** Optional DB file path for a project-level SQLite MediaJobJournal when `journal` is not injected. */
  readonly journalDbPath?: string;
  /**
   * Project-level media jobs detach from individual turn cancellation by default so a
   * cancelled turn waiter never drops an already-started paid background generation.
   */
  readonly detachFromTurnCancellation?: boolean;
}

export interface EnqueueDirectorMediaParams {
  readonly projectId: string;
  readonly ledger: LocalLedger;
  readonly store: LocalCasStore;
  readonly mediaProviderFactory?: (params: {
    turnToken: string | undefined;
    projectId?: string;
  }) => Promise<StudioMediaProviderHandle | null> | StudioMediaProviderHandle | null;
  readonly assetPlan: readonly AssetPlanItem[];
  readonly creatorRequest?: string;
  readonly artRecipe?: ArtRecipe;
  readonly constraints?: DesignConstraints;
  readonly turnToken?: string;
  /** Optional cancellation signal; only aborts provider execution when `detachFromTurnCancellation` is false. */
  readonly signal?: AbortSignal;
  /** Maximum planned raster jobs to queue per call (defaults to all valid PNG items with fallbacks). */
  readonly maxItems?: number;
}

export interface AdoptDirectorCandidateParams {
  readonly jobId: string;
  readonly workspaceDir: string;
  readonly signal?: AbortSignal;
}

export interface UndoSlotAdoptionResult {
  readonly undone: boolean;
  readonly adoptionId: string;
  readonly slotId: string;
  readonly targetPath: string;
  readonly restoredToFallback: boolean;
  readonly fallback: string;
}

interface InternalJobEntry {
  record: DirectorAsyncMediaJobRecord;
  inFlight?: Promise<DirectorAsyncMediaJobRecord>;
  controller?: AbortController;
}

interface InternalAdoptionEntry {
  record: UndoableSlotAdoptionRecord;
  backup: PreviousSlotBackup;
  candidate: AssetCandidate;
  role: string;
  adoptedSlot: AssetsManifest["slots"][number];
}

/**
 * Unified project-level async media bridge for Director concept art & visual reference slots.
 *
 * Replaces ad-hoc 90-second turn-coupled image generation side-chains with:
 * 1. Non-blocking project-scoped async jobs backed by `MediaJobJournal` (idempotent & durable);
 * 2. Explicit provenance & mandatory procedural fallback guidance so first-playable starts immediately;
 * 3. Explicit, verified, **undoable & redoable** slot adoption (`adoptReadyCandidate` / `undoSlotAdoption` / `redoSlotAdoption`).
 */
export class DirectorAsyncMediaBridge {
  private readonly journal: MediaJobJournal;
  private readonly ownsJournal: boolean;
  private readonly detachFromTurnCancellation: boolean;
  private readonly jobsById = new Map<string, InternalJobEntry>();
  private readonly jobIdByKey = new Map<string, string>();
  private readonly adoptions = new Map<string, InternalAdoptionEntry>();
  private readonly latestJobBySlot = new Map<string, string>();
  private mutationTail: Promise<unknown> = Promise.resolve();
  private closed = false;

  constructor(options?: DirectorAsyncMediaBridgeOptions) {
    if (options?.journal) {
      this.journal = options.journal;
      this.ownsJournal = false;
    } else {
      this.journal = new MediaJobJournal(options?.journalDbPath ?? ":memory:");
      this.ownsJournal = true;
    }
    this.detachFromTurnCancellation = options?.detachFromTurnCancellation ?? true;
  }

  enqueuePlannedArtwork(params: EnqueueDirectorMediaParams): DirectorAsyncMediaEnqueueResult {
    if (this.closed) {
      throw new Error("DirectorAsyncMediaBridge is closed.");
    }
    const validItems = params.assetPlan
      .filter(
        (item) =>
          item.kind.toLowerCase() === "image" &&
          SAFE_DIRECTOR_PNG_PATH_RE.test(item.targetPath) &&
          Boolean(item.fallback?.trim()),
      )
      .slice(0, params.maxItems ?? params.assetPlan.length);

    if (validItems.length === 0) {
      return {
        jobs: [],
        blocksFirstPlayable: false,
        guidance: "",
      };
    }

    const createdOrReused: DirectorAsyncMediaJobRecord[] = [];
    const guidanceLines: string[] = [];

    for (const item of validItems) {
      const slotId = `director-${sha256Hex(item.targetPath).slice(0, 16)}`;
      const prompt = this.buildPrompt(item, params);
      const idempotencyKey = `director-${sha256Hex(canonicalJson([params.projectId, item.targetPath, prompt]))}`;
      const dedupKey = `${params.projectId}::${idempotencyKey}`;

      const existingId = this.jobIdByKey.get(dedupKey);
      if (existingId) {
        const existing = this.jobsById.get(existingId);
        if (existing) {
          this.latestJobBySlot.set(`${params.projectId}::${slotId}`, existingId);
          createdOrReused.push(this.cloneJob(existing.record));
          guidanceLines.push(this.formatItemGuidance(item, existing.record));
          continue;
        }
      }

      const now = new Date().toISOString();
      const jobId = `dmedia-${randomUUID().slice(0, 12)}`;
      const fallbackText = item.fallback!.trim();
      const initialStatus: DirectorAsyncMediaJobStatus = params.mediaProviderFactory ? "queued" : "unavailable";

      const record: DirectorAsyncMediaJobRecord = {
        jobId,
        projectId: params.projectId,
        slotId,
        assetPlanId: item.id,
        role: item.role,
        targetPath: item.targetPath,
        fallback: fallbackText,
        blocksFirstPlayable: false,
        status: initialStatus,
        provenance: {
          source: "fallback_procedural",
          idempotencyKey,
        },
        ...(initialStatus === "unavailable"
          ? { errorMessage: "No mediaProviderFactory configured; using declared fallback without blocking first playable." }
          : {}),
        createdAt: now,
        updatedAt: now,
      };

      const entry: InternalJobEntry = { record };
      this.jobsById.set(jobId, entry);
      this.jobIdByKey.set(dedupKey, jobId);
      this.latestJobBySlot.set(`${params.projectId}::${slotId}`, jobId);

      if (params.mediaProviderFactory) {
        const controller = new AbortController();
        entry.controller = controller;
        const jobSignal =
          !this.detachFromTurnCancellation && params.signal
            ? AbortSignal.any([controller.signal, params.signal])
            : controller.signal;
        entry.inFlight = this.runBackgroundJob(entry, item, prompt, idempotencyKey, params, jobSignal);
      }

      createdOrReused.push(this.cloneJob(entry.record));
      guidanceLines.push(this.formatItemGuidance(item, entry.record));
    }

    return {
      jobs: createdOrReused,
      blocksFirstPlayable: false,
      guidance: guidanceLines.join("\n"),
    };
  }

  private buildPrompt(item: AssetPlanItem, params: EnqueueDirectorMediaParams): string {
    const spec = params.constraints?.directorSpec;
    return [
      "Create one game-ready original raster image. Output PNG artwork without a UI overlay or lettering.",
      `Use: ${item.role}`,
      params.artRecipe?.directorBrief ?? spec?.paletteAndLighting,
      params.artRecipe?.cameraComposition.opening.compositionRule ?? spec?.openingShot,
      params.artRecipe ? canonicalJson({ palette: params.artRecipe.palette, materials: params.artRecipe.materialRules, lighting: params.artRecipe.lightingRig, shape: params.artRecipe.shapeLanguage }) : undefined,
      params.creatorRequest ?? params.constraints?.creatorRequest
        ? `Keep the artwork coherent with the creator's brief: ${params.creatorRequest ?? params.constraints?.creatorRequest}`
        : undefined,
    ]
      .filter(Boolean)
      .join("\n");
  }

  private formatItemGuidance(item: AssetPlanItem, job: DirectorAsyncMediaJobRecord): string {
    return (
      `PressMake queued non-blocking project async media job (${job.jobId}) for ${item.targetPath} (${item.role}). ` +
      `Load ${item.targetPath} ONLY when adoptedPath appears in src/assets.manifest.json; otherwise render the declared fallback without error. ` +
      `Fallback: ${item.fallback}. Keep the core playable loop independent of async artwork.`
    );
  }

  private async runBackgroundJob(
    entry: InternalJobEntry,
    item: AssetPlanItem,
    prompt: string,
    idempotencyKey: string,
    params: EnqueueDirectorMediaParams,
    signal: AbortSignal,
  ): Promise<DirectorAsyncMediaJobRecord> {
    let journalJobId: string | undefined;
    try {
      if (signal.aborted || this.closed) {
        this.updateJob(entry, {
          status: "failed",
          errorMessage: "Project async media job aborted before provider execution.",
        });
        return this.cloneJob(entry.record);
      }

      const handle = await params.mediaProviderFactory!({
        turnToken: params.turnToken,
        projectId: params.projectId,
      });
      if (!handle || signal.aborted || this.closed || !(await handle.provider.isAvailable())) {
        this.updateJob(entry, {
          status: "unavailable",
          errorMessage: "Media provider unavailable; continuing with procedural fallback.",
        });
        return this.cloneJob(entry.record);
      }

      const requestFingerprint = sha256Hex(
        canonicalJson({
          projectId: params.projectId,
          provider: handle.provider.id,
          model: handle.modelName,
          slotId: entry.record.slotId,
          targetPath: item.targetPath,
          prompt,
        }),
      );

      const claimed = this.journal.claimSubmission({
        projectId: params.projectId,
        kind: "image",
        providerId: handle.provider.id,
        providerAccountId: handle.providerAccountId,
        model: handle.modelName,
        idempotencyKey,
        requestFingerprint,
        collectionOptions: {
          outputPath: item.targetPath,
        },
      });
      journalJobId = claimed.job.jobId;
      if (claimed.action !== "submit" && claimed.action !== "reuse_completed") {
        this.updateJob(entry, { status: "unavailable", errorMessage: `Existing journal job requires recovery (${claimed.action}); refusing a second submission.` });
        return this.cloneJob(entry.record);
      }

      this.updateJob(entry, {
        status: "running",
        provenance: {
          ...entry.record.provenance,
          provider: handle.provider.id,
          model: handle.modelName,
          providerAccountId: handle.providerAccountId,
          journalJobId,
        },
      });

      const existingCandidate = claimed.action === "reuse_completed"
        ? params.ledger.getAssetCandidateByKey(params.projectId, handle.providerAccountId, idempotencyKey)
        : null;
      if (claimed.action === "reuse_completed" && existingCandidate?.status !== "ready") {
        this.updateJob(entry, { status: "unavailable", errorMessage: "Completed journal job requires local artifact recovery; refusing regeneration." });
        return this.cloneJob(entry.record);
      }
      const candidate = existingCandidate ?? await generateCandidateAsset({
        ...handle,
        projectId: params.projectId,
        ledger: params.ledger,
        store: params.store,
        signal,
        request: ImageGenerationRequestSchema.parse({
          slotId: entry.record.slotId,
          prompt,
          providerAccountId: handle.providerAccountId,
          idempotencyKey,
        }),
      });

      // close() drains these promises before closing the journal or project ledger.
      // Persist a paid completion even when teardown started while the provider ran.
      if (candidate.status === "ready" && candidate.contentHash) {
        try {
          this.journal.recordCompleted(journalJobId, {
            contentHash: candidate.contentHash,
            mediaType: "image/png",
            ...(candidate.localPath ? { localPath: candidate.localPath } : {}),
            ...(candidate.providerJobId ? { providerJobId: candidate.providerJobId } : {}),
            ...(candidate.costUsd !== undefined ? { costUsd: candidate.costUsd } : {}),
          });
        } catch {
          // Idempotent reuse of an already completed journal record is safe.
        }
        const { errorMessage: _cleared, ...withoutError } = entry.record;
        entry.record = {
          ...withoutError,
          status: "candidate_ready",
          candidate,
          provenance: {
            source: "generated",
            provider: candidate.provider,
            model: candidate.model,
            providerAccountId: handle.providerAccountId,
            contentHash: candidate.contentHash,
            idempotencyKey,
            journalJobId,
          },
          updatedAt: new Date().toISOString(),
        };
      } else {
        const message = candidate.errorMessage ?? `Candidate ended in status=${candidate.status}`;
        try {
          if (candidate.status === "unknown_outcome") {
            this.journal.recordUnknownOutcome(journalJobId, { errorMessage: message });
          } else {
            this.journal.recordFailed(journalJobId, {
              errorMessage: message,
              confirmedNotExecuted: false,
            });
          }
        } catch {
          // Journal may already be closed during teardown.
        }
        this.updateJob(entry, {
          status: "failed",
          errorMessage: message,
        });
      }
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      if (journalJobId) {
        try {
          this.journal.recordFailed(journalJobId, {
            errorMessage: msg,
            confirmedNotExecuted: false,
          });
        } catch {
          // Ignore journal state mismatch during teardown.
        }
      }
      this.updateJob(entry, {
        status: "failed",
        errorMessage: msg,
      });
    }
    return this.cloneJob(entry.record);
  }

  private updateJob(entry: InternalJobEntry, patch: Partial<DirectorAsyncMediaJobRecord>): void {
    entry.record = {
      ...entry.record,
      ...patch,
      updatedAt: new Date().toISOString(),
    };
  }

  private cloneJob(record: DirectorAsyncMediaJobRecord): DirectorAsyncMediaJobRecord {
    return {
      ...record,
      provenance: { ...record.provenance },
      ...(record.candidate ? { candidate: { ...record.candidate } } : {}),
    };
  }

  getJob(jobId: string): DirectorAsyncMediaJobRecord | null {
    const entry = this.jobsById.get(jobId);
    return entry ? this.cloneJob(entry.record) : null;
  }

  listProjectJobs(projectId: string): readonly DirectorAsyncMediaJobRecord[] {
    const out: DirectorAsyncMediaJobRecord[] = [];
    for (const entry of this.jobsById.values()) {
      if (entry.record.projectId === projectId) {
        out.push(this.cloneJob(entry.record));
      }
    }
    return out;
  }

  getReadyCandidates(projectId: string): readonly DirectorAsyncMediaJobRecord[] {
    return this.listProjectJobs(projectId).filter((job) => job.status === "candidate_ready" && Boolean(job.candidate));
  }

  listJournalRecords(projectId: string) {
    return this.journal.listJobs({ projectId, kind: "image" });
  }

  async waitForJob(jobId: string): Promise<DirectorAsyncMediaJobRecord> {
    const entry = this.jobsById.get(jobId);
    if (!entry) {
      throw new Error(`Unknown director async media job "${jobId}"`);
    }
    if (entry.inFlight) {
      await entry.inFlight;
    }
    return this.cloneJob(entry.record);
  }

  /**
   * Explicitly adopts a ready async candidate into a target workspace slot with full binary verification
   * (`adoptCandidateIntoSlot`) AND captures a clean pre-adoption snapshot so the slot change is 100% undoable.
   */
  async adoptReadyCandidate(params: AdoptDirectorCandidateParams): Promise<UndoableSlotAdoptionRecord> {
    return this.serializeMutation(() => this.adoptReadyCandidateUnlocked(params));
  }

  private async adoptReadyCandidateUnlocked(params: AdoptDirectorCandidateParams): Promise<UndoableSlotAdoptionRecord> {
    if (this.closed) throw new Error("DirectorAsyncMediaBridge is closed");
    const entry = this.jobsById.get(params.jobId);
    if (!entry) {
      throw new Error(`Unknown director async media job "${params.jobId}"`);
    }
    if (!entry.record.candidate || entry.record.candidate.status !== "ready") {
      throw new Error(
        `Director async media job "${params.jobId}" is not ready for adoption (status=${entry.record.status})`,
      );
    }
    this.assertLatestJob(entry.record);
    const previous = [...this.adoptions.values()].find((a) => a.record.jobId === params.jobId && a.record.workspaceDir === path.resolve(params.workspaceDir) && a.record.state === "adopted");
    if (previous) return structuredClone(previous.record);

    const targetAbsPath = path.join(params.workspaceDir, entry.record.targetPath);
    const ops = createRestrictedWorkspaceOps(params.workspaceDir);
    const manifestBefore = AssetsManifestSchema.parse(JSON.parse(await ops.readText("src/assets.manifest.json")));
    const existingSlot = manifestBefore.slots.find((s) => s.slotId === entry.record.slotId);
    const existedOnDisk = existsSync(targetAbsPath);
    const previousFileBytes = existedOnDisk ? new Uint8Array(await ops.readBytes(entry.record.targetPath)) : undefined;
    this.assertLatestJob(entry.record);

    const adopted = await adoptCandidateIntoSlot({
      projectId: entry.record.projectId,
      workspaceDir: params.workspaceDir,
      slotId: entry.record.slotId,
      candidate: entry.record.candidate,
      directorSlot: {
        label: entry.record.role,
        targetPath: entry.record.targetPath,
      },
      ...(params.signal ? { signal: params.signal } : {}),
    });

    const adoptedSlot = adopted.manifest.slots.find((s) => s.slotId === entry.record.slotId);
    const provenance: AssetProvenance = adoptedSlot?.provenance ?? {
      source: "generated",
      license: "ai-generated",
      provider: entry.record.candidate.provider,
      model: entry.record.candidate.model,
    };

    const adoptionId = `adopt-${randomUUID().slice(0, 12)}`;
    const record: UndoableSlotAdoptionRecord = {
      adoptionId,
      jobId: entry.record.jobId,
      projectId: entry.record.projectId,
      workspaceDir: path.resolve(params.workspaceDir),
      slotId: entry.record.slotId,
      targetPath: entry.record.targetPath,
      adoptedHash: adopted.adoptedHash,
      provenance,
      fallback: entry.record.fallback,
      impactScope: "asset_slot",
      applyPolicy: "live",
      state: "adopted",
      adoptedAt: new Date().toISOString(),
    };

    this.adoptions.set(adoptionId, {
      record,
      backup: {
        existedInManifest: Boolean(existingSlot),
        ...(existingSlot ? { previousManifestSlot: structuredClone(existingSlot) } : {}),
        existedOnDisk,
        ...(previousFileBytes ? { previousFileBytes } : {}),
      },
      candidate: { ...entry.record.candidate },
      role: entry.record.role,
      adoptedSlot: structuredClone(adoptedSlot!),
    });

    this.updateJob(entry, {
      status: "adopted",
      lastAdoptionId: adoptionId,
    });

    return { ...record, provenance: { ...record.provenance } };
  }

  /**
   * Reverts a previously adopted slot back to its exact pre-adoption manifest & file state
   * (or cleanly removes the newly added director slot so the game falls back to its declared procedural fallback).
   */
  async undoSlotAdoption(adoptionId: string): Promise<UndoSlotAdoptionResult> {
    return this.serializeMutation(() => this.undoSlotAdoptionUnlocked(adoptionId));
  }

  private async undoSlotAdoptionUnlocked(adoptionId: string): Promise<UndoSlotAdoptionResult> {
    if (this.closed) throw new Error("DirectorAsyncMediaBridge is closed");
    const stored = this.adoptions.get(adoptionId);
    if (!stored) {
      throw new Error(`Unknown slot adoption "${adoptionId}"`);
    }
    const { record, backup } = stored;
    if (record.state !== "adopted") return { undone: false, adoptionId, slotId: record.slotId, targetPath: record.targetPath, restoredToFallback: !backup.existedInManifest, fallback: record.fallback };

    const ops = createRestrictedWorkspaceOps(record.workspaceDir);
    await ops.updateJsonFile("src/assets.manifest.json", async (raw) => {
      const currentManifest = AssetsManifestSchema.parse(raw);
      const slot = currentManifest.slots.find((s) => s.slotId === record.slotId);
      if (!slot || canonicalJson(slot) !== canonicalJson(stored.adoptedSlot) || sha256Hex(await ops.readBytes(record.targetPath)) !== record.adoptedHash) throw new Error("Slot changed since adoption; refusing stale undo");
      const nextSlots = backup.existedInManifest && backup.previousManifestSlot
        ? currentManifest.slots.map((s) =>
            s.slotId === record.slotId ? structuredClone(backup.previousManifestSlot!) : s,
          )
        : currentManifest.slots.filter((s) => s.slotId !== record.slotId);

      const restoredManifest = AssetsManifestSchema.parse({
        ...currentManifest,
        slots: nextSlots,
      });
      if (backup.existedOnDisk && backup.previousFileBytes) await ops.writeBytes(record.targetPath, backup.previousFileBytes, { maxFileBytes: 16 * 1024 * 1024, expectedBaseHash: record.adoptedHash });
      else await ops.deleteFile(record.targetPath, record.adoptedHash);
      return restoredManifest;
    });

    stored.record = {
      ...record,
      state: "undone",
      undoneAt: new Date().toISOString(),
    };

    const jobEntry = this.jobsById.get(record.jobId);
    if (jobEntry) {
      this.updateJob(jobEntry, { status: "reverted" });
    }

    return {
      undone: true,
      adoptionId,
      slotId: record.slotId,
      targetPath: record.targetPath,
      restoredToFallback: !backup.existedInManifest,
      fallback: record.fallback,
    };
  }

  /**
   * Re-applies an undone slot adoption using the same verified candidate without re-billing the provider.
   */
  async redoSlotAdoption(adoptionId: string, signal?: AbortSignal): Promise<UndoableSlotAdoptionRecord> {
    return this.serializeMutation(() => this.redoSlotAdoptionUnlocked(adoptionId, signal));
  }

  private async redoSlotAdoptionUnlocked(adoptionId: string, signal?: AbortSignal): Promise<UndoableSlotAdoptionRecord> {
    const stored = this.adoptions.get(adoptionId);
    if (!stored) {
      throw new Error(`Unknown slot adoption "${adoptionId}"`);
    }
    if (this.closed) throw new Error("DirectorAsyncMediaBridge is closed");
    if (stored.record.state !== "undone") throw new Error("Only an undone adoption can be redone");
    const job = this.jobsById.get(stored.record.jobId);
    if (!job) throw new Error("Missing media job");
    this.assertLatestJob(job.record);
    const adopted = await adoptCandidateIntoSlot({
      projectId: stored.record.projectId,
      workspaceDir: stored.record.workspaceDir,
      slotId: stored.record.slotId,
      candidate: stored.candidate,
      directorSlot: {
        label: stored.role,
        targetPath: stored.record.targetPath,
      },
      ...(signal ? { signal } : {}),
    });

    stored.record = {
      ...stored.record,
      adoptedHash: adopted.adoptedHash,
      state: "adopted",
      adoptedAt: new Date().toISOString(),
    };
    stored.adoptedSlot = structuredClone(adopted.manifest.slots.find((s) => s.slotId === stored.record.slotId)!);
    const jobEntry = this.jobsById.get(stored.record.jobId);
    if (jobEntry) {
      this.updateJob(jobEntry, { status: "adopted" });
    }
    return { ...stored.record, provenance: { ...stored.record.provenance } };
  }

  listAdoptions(projectId: string): readonly UndoableSlotAdoptionRecord[] {
    const out: UndoableSlotAdoptionRecord[] = [];
    for (const item of this.adoptions.values()) {
      if (item.record.projectId === projectId) {
        out.push({ ...item.record, provenance: { ...item.record.provenance } });
      }
    }
    return out;
  }

  private assertLatestJob(record: DirectorAsyncMediaJobRecord): void {
    if (this.latestJobBySlot.get(`${record.projectId}::${record.slotId}`) !== record.jobId) throw new Error("Media candidate was superseded by a newer slot plan");
  }

  private serializeMutation<T>(action: () => Promise<T>): Promise<T> {
    const result = this.mutationTail.then(action);
    this.mutationTail = result.catch(() => {});
    return result;
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    const inflight: Promise<unknown>[] = [];
    for (const entry of this.jobsById.values()) {
      entry.controller?.abort();
      if (entry.inFlight) inflight.push(entry.inFlight);
    }
    await Promise.allSettled(inflight);
    await this.mutationTail;
    if (this.ownsJournal) {
      this.journal.close();
    }
  }
}
