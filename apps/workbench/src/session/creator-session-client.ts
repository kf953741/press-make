import type {
  ArtRecipeFamilyId,
  CreatorCheckpointResult,
  CreatorSessionPostCommitHandoff,
  CreatorSessionSnapshot,
  DispatchEditCommandResponse,
  EditCommand,
  EditCommandApplyPolicy,
  EditCommandSource,
  EditCommandTarget,
  EditPatchValue,
  NaturalLanguageEditResolution,
  StagePatchAck,
} from "@pressmake/protocol";
import type { SingleStageController } from "../stage-controller.js";
import type {
  PressMakeDesktopBridge,
  SlotPreviewExpectation,
  StageProjectionSnapshot,
  StudioProjectSnapshot,
} from "../types.js";

export interface CreatorSessionClientOptions {
  readonly desktop: PressMakeDesktopBridge;
  readonly canEdit?: () => boolean;
  readonly stage: SingleStageController;
  readonly getProjectSnapshot: () => StudioProjectSnapshot | null;
}

export interface ClientDispatchEditOptions {
  readonly target: EditCommandTarget;
  readonly patch: Record<string, EditPatchValue>;
  readonly source: EditCommandSource;
  readonly applyPolicy?: EditCommandApplyPolicy;
  readonly coalesceKey?: string;
  readonly label?: string;
  readonly operationId?: string;
  readonly expectedDocumentRevision?: number;
  readonly projectSessionEpoch?: number;
}

export interface ClientDispatchEditOutcome {
  readonly ok: boolean;
  readonly result?: DispatchEditCommandResponse["result"];
  readonly snapshot?: CreatorSessionSnapshot;
  readonly stageAck?: StagePatchAck | null;
  readonly reason?: string;
}

export interface ClientNaturalLanguageOutcome {
  readonly handled: boolean;
  readonly kind: NaturalLanguageEditResolution["kind"];
  readonly summary?: string;
  readonly outcome?: ClientDispatchEditOutcome;
  readonly resolution?: NaturalLanguageEditResolution;
}

export interface CreatorSessionSyncError {
  readonly operation: "sync_project" | "sync_stage_projection" | "ack_stage_revision" | "replay_draft";
  readonly message: string;
  readonly recordedAt: string;
}

export interface CreatorSessionRecoveryState {
  readonly status:
    | "healthy"
    | "replayed"
    | "rebased"
    | "archived_conflict"
    | "reopen_failed"
    | "sync_failed";
  readonly handoff: CreatorSessionPostCommitHandoff | null;
  readonly syncError: CreatorSessionSyncError | null;
  readonly degraded: boolean;
  readonly reason?: string;
  readonly archivedJournalFile?: string;
}

function makeOpId(prefix: string): string {
  const rand = typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
    ? crypto.randomUUID().slice(0, 8)
    : Math.random().toString(36).slice(2, 10);
  return `${prefix}-${Date.now().toString(36)}-${rand}`;
}

/**
 * Thin Workbench projection over the authoritative `CreatorSession`.
 * Holds zero independent edit truth: every mutation dispatches an `EditCommand`,
 * forwards the accepted normalized patch to the stage bridge, and reports Stage ACK back.
 */
export class CreatorSessionClient {
  private snapshot: CreatorSessionSnapshot | null = null;
  private lastSyncError: CreatorSessionSyncError | null = null;
  private boundSessionId: string | null = null;
  private lastSyncedEntitySig = "";
  private syncSeq = 0;
  private mutationChain: Promise<unknown> = Promise.resolve();

  private serialize(task: () => Promise<ClientDispatchEditOutcome>): Promise<ClientDispatchEditOutcome> {
    const next = this.mutationChain.then(task).catch((error: unknown) => ({
      ok: false, reason: error instanceof Error ? error.message : String(error),
    }));
    this.mutationChain = next.catch(() => {});
    return next;
  }

  private isCurrent(project: StudioProjectSnapshot, epoch?: number): boolean {
    const current = this.opts.getProjectSnapshot();
    return current?.projectSessionId === project.projectSessionId &&
      current.project.projectId === project.project.projectId &&
      (epoch === undefined || this.snapshot?.projectSessionEpoch === epoch);
  }
  private readonly listeners = new Set<(snap: CreatorSessionSnapshot | null) => void>();

  constructor(private readonly opts: CreatorSessionClientOptions) {}

  getSnapshot(): CreatorSessionSnapshot | null {
    return this.snapshot;
  }

  getPostCommitHandoff(): CreatorSessionPostCommitHandoff | null {
    return this.snapshot?.postCommitHandoff ?? null;
  }

  getLastSyncError(): CreatorSessionSyncError | null {
    return this.lastSyncError;
  }

  getRecoveryState(): CreatorSessionRecoveryState {
    const handoff = this.snapshot?.postCommitHandoff ?? null;
    if (this.lastSyncError?.operation === "sync_project") {
      return {
        status: "sync_failed",
        handoff,
        syncError: this.lastSyncError,
        degraded: true,
        reason: this.lastSyncError.message,
      };
    }
    if (handoff) {
      return {
        status: handoff.status,
        handoff,
        syncError: this.lastSyncError,
        degraded: handoff.status === "reopen_failed",
        ...(handoff.reason ? { reason: handoff.reason } : {}),
        ...(handoff.archivedJournalFile ? { archivedJournalFile: handoff.archivedJournalFile } : {}),
      };
    }
    return {
      status: "healthy",
      handoff: null,
      syncError: this.lastSyncError,
      degraded: false,
    };
  }

  canEditLive(): boolean {
    const project = this.opts.getProjectSnapshot();
    return Boolean(project && this.isSupported() && this.opts.canEdit?.() !== false &&
      this.snapshot?.projectSessionId === project.projectSessionId &&
      this.snapshot.projectId === project.project.projectId);
  }

  async flushPendingEdits(): Promise<void> {
    await this.mutationChain;
  }

  subscribe(listener: (snap: CreatorSessionSnapshot | null) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private setSnapshot(next: CreatorSessionSnapshot | null): void {
    if (next && this.snapshot && next.projectSessionId === this.snapshot.projectSessionId &&
        (next.projectSessionEpoch < this.snapshot.projectSessionEpoch ||
        (next.projectSessionEpoch === this.snapshot.projectSessionEpoch && next.documentRevision < this.snapshot.documentRevision))) return;
    if (next?.projectSessionEpoch !== this.snapshot?.projectSessionEpoch) this.lastSyncedEntitySig = "";
    this.snapshot = next;
    for (const listener of this.listeners) {
      try {
        listener(next);
      } catch {
        // Ignore UI subscriber errors.
      }
    }
  }

  reset(): void {
    this.syncSeq += 1;
    this.boundSessionId = null;
    this.lastSyncedEntitySig = "";
    this.lastSyncError = null;
    this.setSnapshot(null);
  }

  isSupported(): boolean {
    return Boolean(
      typeof this.opts.desktop.getCreatorSessionState === "function" &&
        typeof this.opts.desktop.dispatchEditCommand === "function",
    );
  }

  canUndoDraft(): boolean {
    return Boolean(this.snapshot?.canUndo);
  }

  canRedoDraft(): boolean {
    return Boolean(this.snapshot?.canRedo);
  }

  hasDirtyDraft(): boolean {
    return Boolean(this.snapshot?.dirty || this.hasEntityOverlayChanges());
  }

  hasEntityOverlayChanges(): boolean {
    const overlay = this.snapshot?.entityPatchOverlay;
    if (!overlay) return false;
    return Object.values(overlay).some((props) => props && Object.keys(props).length > 0);
  }

  getEntityPatchOverlay(): Record<string, Record<string, EditPatchValue>> {
    const overlay = this.snapshot?.entityPatchOverlay;
    if (!overlay) return {};
    const copy: Record<string, Record<string, EditPatchValue>> = {};
    for (const [entityId, props] of Object.entries(overlay)) {
      if (props && Object.keys(props).length > 0) {
        copy[entityId] = { ...props };
      }
    }
    return copy;
  }

  getEffectiveParamValue(key: string, fallback: number | boolean): number | boolean {
    const val = this.snapshot?.documentView.values[key];
    return val !== undefined ? val : fallback;
  }

  getDirtyParamPatch(): Record<string, number | boolean> {
    const projectSnap = this.opts.getProjectSnapshot();
    const sessionSnap = this.snapshot;
    if (!projectSnap?.config || !sessionSnap || sessionSnap.projectSessionId !== projectSnap.projectSessionId ||
        sessionSnap.projectId !== projectSnap.project.projectId) return {};
    const patch: Record<string, number | boolean> = {};
    for (const [key, value] of Object.entries(sessionSnap.documentView.values)) {
      if (projectSnap.config.values[key] !== value) {
        patch[key] = value;
      }
    }
    return patch;
  }

  async syncFromProject(projectSnap: StudioProjectSnapshot | null): Promise<CreatorSessionSnapshot | null> {
    if (!projectSnap || !this.isSupported()) {
      this.reset();
      return null;
    }
    const seq = ++this.syncSeq;
    const sessionId = projectSnap.projectSessionId;
    if (this.boundSessionId !== sessionId) {
      this.setSnapshot(null);
      this.boundSessionId = sessionId;
      this.lastSyncedEntitySig = "";
    }
    try {
      const next = await this.opts.desktop.getCreatorSessionState!({
        projectId: projectSnap.project.projectId,
        projectSessionId: sessionId,
      });
      if (seq !== this.syncSeq || this.boundSessionId !== sessionId || !this.isCurrent(projectSnap)) return this.snapshot;
      this.lastSyncError = null;
      this.setSnapshot(next);
      return this.snapshot;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      console.warn("[workbench] CreatorSessionClient.syncFromProject failed", {
        projectId: projectSnap.project.projectId,
        projectSessionId: sessionId,
        error: message,
      });
      if (seq !== this.syncSeq || this.boundSessionId !== sessionId || !this.isCurrent(projectSnap)) {
        return this.snapshot;
      }
      this.lastSyncError = {
        operation: "sync_project",
        message,
        recordedAt: new Date().toISOString(),
      };
      // Never retain a stale snapshot after an authoritative session sync failure.
      this.setSnapshot(null);
      return null;
    }
  }

  async syncStageProjection(projection: StageProjectionSnapshot): Promise<CreatorSessionSnapshot | null> {
    const projectSnap = this.opts.getProjectSnapshot();
    if (!projectSnap || !this.isSupported() || this.opts.canEdit?.() === false ||
        projection.objects.length === 0) return this.snapshot;
    if (!this.snapshot || this.boundSessionId !== projectSnap.projectSessionId) await this.syncFromProject(projectSnap);
    if (!this.isCurrent(projectSnap) || !this.snapshot || this.opts.canEdit?.() === false) return this.snapshot;

    const annotated = projection.objects.filter(
      (o) =>
        (o.editableProps && o.editableProps.length > 0) ||
        (o.tuningKeys && o.tuningKeys.length > 0) ||
        Boolean(o.assetSlotId) ||
        o.kind === "camera",
    );
    if (annotated.length === 0) return this.snapshot;

    const sig = JSON.stringify(
      annotated.map((o) => [
        o.objectId,
        o.kind,
        o.assetSlotId ?? null,
        o.tuningKeys ?? [],
        o.editableProps?.map((p) => p.key) ?? [],
      ]),
    );
    if (sig === this.lastSyncedEntitySig && this.snapshot) {
      return this.snapshot;
    }
    const epoch = this.snapshot?.projectSessionEpoch;
    try {
      const next = await this.opts.desktop.getCreatorSessionState!({
        projectId: projectSnap.project.projectId,
        projectSessionId: projectSnap.projectSessionId,
        ...(epoch !== undefined ? { projectSessionEpoch: epoch } : {}),
        syncEntities: annotated.map((o) => ({
          objectId: o.objectId,
          ...(o.sceneId ? { sceneId: o.sceneId } : {}),
          label: o.label,
          kind: o.kind,
          ...(o.parentId ? { parentId: o.parentId } : {}),
          ...(o.tuningKeys ? { tuningKeys: o.tuningKeys } : {}),
          ...(o.assetSlotId !== undefined ? { assetSlotId: o.assetSlotId } : {}),
          ...(o.editableProps ? { editableProps: o.editableProps } : {}),
          ...(o.props ? { props: o.props } : {}),
          ...(o.aliases ? { aliases: o.aliases } : {}),
        })),
      });
      if (!this.isCurrent(projectSnap, epoch) || next.projectSessionEpoch !== epoch) return this.snapshot;
      if (this.lastSyncError?.operation === "sync_stage_projection") {
        this.lastSyncError = null;
      }
      this.lastSyncedEntitySig = sig;
      this.setSnapshot(next);
      return next;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      console.warn("[workbench] CreatorSessionClient.syncStageProjection failed", {
        projectId: projectSnap.project.projectId,
        projectSessionId: projectSnap.projectSessionId,
        error: message,
      });
      if (this.isCurrent(projectSnap, epoch)) {
        this.lastSyncError = {
          operation: "sync_stage_projection",
          message,
          recordedAt: new Date().toISOString(),
        };
      }
      return this.snapshot;
    }
  }

  private async applyToLiveStageAndAck(
    projectSnap: StudioProjectSnapshot,
    sessionSnap: CreatorSessionSnapshot,
    target: EditCommandTarget,
    normalizedPatch: Record<string, EditPatchValue>,
    meta: { documentRevision: number; operationId: string; applyPolicy: EditCommandApplyPolicy },
  ): Promise<StagePatchAck | null> {
    if (!this.isCurrent(projectSnap, sessionSnap.projectSessionEpoch) ||
        this.opts.stage.isCandidatePreview?.() || this.opts.stage.getBridgeMode() !== "connected") return null;
    const mountGeneration = this.opts.stage.getMountGeneration?.();

    let stageAck: StagePatchAck | null = null;
    if (target.kind === "param") {
      const tuningPatch: Record<string, number | boolean> = {};
      for (const [k, v] of Object.entries(normalizedPatch)) {
        if (typeof v === "number" || typeof v === "boolean") tuningPatch[k] = v;
      }
      if (Object.keys(tuningPatch).length > 0) {
        const res = await this.opts.stage.bridge.tune(tuningPatch, meta);
        if (res?.ack) {
          stageAck = res.ack;
        }
      }
    } else if (
      target.kind === "entity_prop" ||
      target.kind === "camera" ||
      target.kind === "material" ||
      target.kind === "transform"
    ) {
      const entityId =
        target.kind === "camera"
          ? (target.entityId ?? target.cameraId ?? sessionSnap.documentView.cameraEntityId ?? "main-camera")
          : target.entityId;
      const res = await this.opts.stage.bridge.patchObject(entityId, normalizedPatch, meta);
      if (res) {
        stageAck = res.ack;
      } else if (target.kind === "camera" && this.isCurrent(projectSnap, sessionSnap.projectSessionEpoch) &&
          mountGeneration === this.opts.stage.getMountGeneration?.()) {
        // Fallback for legacy templates exposing camera tuning parameters via pm:bridge:tune
        const tuningPatch: Record<string, number | boolean> = {};
        for (const [k, v] of Object.entries(normalizedPatch)) {
          if (typeof v === "number" || typeof v === "boolean") tuningPatch[k] = v;
        }
        if (Object.keys(tuningPatch).length > 0) {
          const tuneRes = await this.opts.stage.bridge.tune(tuningPatch, meta);
          if (tuneRes?.ack) stageAck = tuneRes.ack;
        }
      }
    }

    if (mountGeneration !== this.opts.stage.getMountGeneration?.()) return null;
    if (stageAck && this.isCurrent(projectSnap, sessionSnap.projectSessionEpoch) && typeof this.opts.desktop.ackStageRevision === "function") {
      try {
        const acked = await this.opts.desktop.ackStageRevision({
          projectId: projectSnap.project.projectId,
          projectSessionId: projectSnap.projectSessionId,
          projectSessionEpoch: sessionSnap.projectSessionEpoch,
          appliedRevision: stageAck.appliedRevision,
          ok: stageAck.ok,
          ...(stageAck.operationId ? { operationId: stageAck.operationId } : {}),
          ...(stageAck.entityId ? { entityId: stageAck.entityId } : {}),
          appliedProps: stageAck.appliedProps,
          applyPolicy: stageAck.applyPolicy,
          ...(stageAck.error ? { error: stageAck.error } : {}),
        });
        if (this.isCurrent(projectSnap, sessionSnap.projectSessionEpoch)) {
          if (this.lastSyncError?.operation === "ack_stage_revision") {
            this.lastSyncError = null;
          }
          this.setSnapshot(acked.snapshot);
        }
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        console.warn("[workbench] CreatorSessionClient.ackStageRevision failed", {
          projectId: projectSnap.project.projectId,
          projectSessionId: projectSnap.projectSessionId,
          appliedRevision: stageAck.appliedRevision,
          error: message,
        });
        if (this.isCurrent(projectSnap, sessionSnap.projectSessionEpoch)) {
          this.lastSyncError = {
            operation: "ack_stage_revision",
            message,
            recordedAt: new Date().toISOString(),
          };
        }
      }
    }

    return stageAck;
  }

  /**
   * Replays all unsealed declarative draft edits (dirty tuning params + per-entity overlay patches)
   * onto a freshly mounted or remounted stage iframe and validates real Stage ACKs.
   */
  async replayDraftStateToStage(
    explicitProjectSnap?: StudioProjectSnapshot | null,
  ): Promise<{
    readonly replayedParams: number;
    readonly replayedEntities: number;
    readonly allAcked: boolean;
    readonly acks: StagePatchAck[];
  }> {
    const generation = this.opts.stage.getMountGeneration?.();
    const project = explicitProjectSnap ?? this.opts.getProjectSnapshot();
    const replay = this.mutationChain.then(() => this.replayDraftStateToStageLocked(project, generation));
    this.mutationChain = replay.catch(() => {});
    return replay.catch((err: unknown) => {
      const message = err instanceof Error ? err.message : String(err);
      console.warn("[workbench] CreatorSessionClient.replayDraftStateToStage failed", { error: message });
      if (project && this.isCurrent(project) && this.opts.stage.getMountGeneration?.() === generation &&
          this.lastSyncError?.operation !== "sync_project") {
        this.lastSyncError = { operation: "replay_draft", message, recordedAt: new Date().toISOString() };
      }
      return { replayedParams: 0, replayedEntities: 0, allAcked: false, acks: [] };
    });
  }

  private async replayDraftStateToStageLocked(
    explicitProjectSnap: StudioProjectSnapshot | null | undefined,
    generation: number | undefined,
  ): Promise<{ replayedParams: number; replayedEntities: number; allAcked: boolean; acks: StagePatchAck[] }> {
    const projectSnap = explicitProjectSnap ?? this.opts.getProjectSnapshot();
    if (!projectSnap || !this.isSupported() || !this.isCurrent(projectSnap) ||
        this.opts.stage.isCandidatePreview?.() || this.opts.stage.getBridgeMode() !== "connected") {
      return { replayedParams: 0, replayedEntities: 0, allAcked: false, acks: [] };
    }
    if (!this.snapshot || this.boundSessionId !== projectSnap.projectSessionId) {
      await this.syncFromProject(projectSnap);
    }
    const sessionSnap = this.snapshot;
    if (!sessionSnap || !this.isCurrent(projectSnap, sessionSnap.projectSessionEpoch)) {
      return { replayedParams: 0, replayedEntities: 0, allAcked: false, acks: [] };
    }
    const dirtyParams = this.getDirtyParamPatch();
    if (sessionSnap.postCommitHandoff?.status === "reopen_failed" && !this.hasDirtyDraft() && !Object.keys(dirtyParams).length) {
      return { replayedParams: 0, replayedEntities: 0, allAcked: false, acks: [] };
    }

    const acks: StagePatchAck[] = [];
    let allAcked = true;
    let replayedParams = 0;
    let replayedEntities = 0;
    const current = () => this.isCurrent(projectSnap, sessionSnap.projectSessionEpoch) &&
      !this.opts.stage.isCandidatePreview?.() &&
      this.opts.stage.getBridgeMode() === "connected" && this.opts.stage.getMountGeneration?.() === generation;
    const replayPatch = async (target: EditCommandTarget, patch: Record<string, EditPatchValue>): Promise<boolean> => {
      if (!current()) return false;
      // Register an idempotent no-op against the current document so the runtime
      // ACK has the same durable command binding as an ordinary edit, without new history.
      const operationId = makeOpId("restore");
      const accepted = await this.opts.desktop.dispatchEditCommand!({
        projectId: projectSnap.project.projectId, projectSessionId: projectSnap.projectSessionId,
        command: { operationId, projectSessionEpoch: sessionSnap.projectSessionEpoch,
          expectedDocumentRevision: sessionSnap.documentRevision, target, patch, applyPolicy: "live", source: "stage_direct" },
      });
      if (!current() || accepted.result.status !== "accepted" ||
          accepted.result.documentRevision !== sessionSnap.documentRevision || !accepted.result.normalizedPatch) return false;
      const normalized = accepted.result.normalizedPatch;
      const meta = { operationId, documentRevision: sessionSnap.documentRevision, applyPolicy: accepted.result.applyPolicy };
      const entityId = target.kind === "entity_prop" ? target.entityId : undefined;
      const response = entityId
        ? await this.opts.stage.bridge.patchObject(entityId, normalized, meta)
        : await this.opts.stage.bridge.tune(normalized as Record<string, number | boolean>, meta);
      const ack = response?.ack;
      if (!current() || !ack || !ack.ok || ack.operationId !== operationId ||
          ack.appliedRevision !== meta.documentRevision || ack.applyPolicy !== meta.applyPolicy ||
          (entityId && ack.entityId !== entityId) ||
          Object.keys(ack.appliedProps).length !== Object.keys(normalized).length ||
          Object.entries(normalized).some(([key, value]) => !Object.is(value, ack.appliedProps[key]))) return false;
      acks.push(ack);
      return true;
    };
    if (Object.keys(dirtyParams).length) {
      allAcked = await replayPatch({ kind: "param" }, dirtyParams);
      replayedParams = Object.keys(dirtyParams).length;
    }
    for (const [entityId, patch] of Object.entries(this.getEntityPatchOverlay()).sort(([a], [b]) => a.localeCompare(b))) {
      if (!allAcked) break;
      allAcked = await replayPatch({ kind: "entity_prop", entityId }, patch);
      replayedEntities++;
    }
    // Do not advance the runtime pointer until the entire restoration was acknowledged.
    if (allAcked && acks.length) {
      if (!this.opts.desktop.ackStageRevision) allAcked = false;
      else for (const ack of acks) {
        if (!current()) { allAcked = false; break; }
        const result = await this.opts.desktop.ackStageRevision({
          projectId: projectSnap.project.projectId, projectSessionId: projectSnap.projectSessionId,
          projectSessionEpoch: sessionSnap.projectSessionEpoch, appliedRevision: ack.appliedRevision, ok: ack.ok,
          appliedProps: ack.appliedProps, applyPolicy: ack.applyPolicy,
          ...(ack.operationId ? { operationId: ack.operationId } : {}),
          ...(ack.entityId ? { entityId: ack.entityId } : {}), ...(ack.error ? { error: ack.error } : {}),
        });
        if (!result.accepted || !current()) { allAcked = false; break; }
        this.setSnapshot(result.snapshot);
      }
    }
    return { replayedParams, replayedEntities, allAcked, acks };
  }

  dispatchEdit(options: ClientDispatchEditOptions): Promise<ClientDispatchEditOutcome> {
    const project = this.opts.getProjectSnapshot();
    return this.serialize(() => project && this.isCurrent(project)
      ? this.dispatchEditLocked(options) : Promise.resolve({ ok: false, reason: "Project session changed" }));
  }

  applyArtRecipe(recipeId: ArtRecipeFamilyId): Promise<ClientDispatchEditOutcome> {
    const project = this.opts.getProjectSnapshot();
    const clicked = this.snapshot;
    return this.serialize(async () => {
      if (!project || !clicked || !this.isCurrent(project, clicked.projectSessionEpoch) || !this.canEditLive()) {
        return { ok: false, reason: "当前项目或舞台不可编辑" };
      }
      const apply = this.opts.desktop.applyArtRecipe;
      if (!apply) return { ok: false, reason: "当前环境未接入视觉家族编辑" };
      const response = await apply({
        projectId: project.project.projectId,
        projectSessionId: project.projectSessionId,
        projectSessionEpoch: clicked.projectSessionEpoch,
        expectedDocumentRevision: clicked.documentRevision,
        recipeId,
      });
      return this.finishEdit(project, clicked, { kind: "material", entityId: response.entityId }, response);
    });
  }

  private async dispatchEditLocked(options: ClientDispatchEditOptions): Promise<ClientDispatchEditOutcome> {
    const projectSnap = this.opts.getProjectSnapshot();
    if (!projectSnap || !this.isSupported() || this.opts.canEdit?.() === false) {
      return { ok: false, reason: "CreatorSession unavailable" };
    }
    if (!this.snapshot || this.boundSessionId !== projectSnap.projectSessionId) {
      await this.syncFromProject(projectSnap);
    }
    const current = this.snapshot;
    if (!current || !this.isCurrent(projectSnap) || this.opts.canEdit?.() === false) {
      return { ok: false, reason: "CreatorSession not initialized" };
    }

    const sendWithRev = async (snap: CreatorSessionSnapshot) =>
      this.opts.desktop.dispatchEditCommand!({
        projectId: projectSnap.project.projectId,
        projectSessionId: projectSnap.projectSessionId,
        command: {
          operationId: options.operationId ?? makeOpId(options.source),
          projectSessionEpoch: options.projectSessionEpoch ?? snap.projectSessionEpoch,
          expectedDocumentRevision: options.expectedDocumentRevision ?? snap.documentRevision,
          target: options.target,
          patch: options.patch,
          applyPolicy: options.applyPolicy ?? "live",
          ...(options.coalesceKey ? { coalesceKey: options.coalesceKey } : {}),
          source: options.source,
          ...(options.label ? { label: options.label } : {}),
        },
      });

    return this.finishEdit(projectSnap, current, options.target, await sendWithRev(current));
  }

  private async finishEdit(
    projectSnap: StudioProjectSnapshot,
    current: CreatorSessionSnapshot,
    target: EditCommandTarget | undefined,
    response: DispatchEditCommandResponse,
  ): Promise<ClientDispatchEditOutcome> {
    if (!this.isCurrent(projectSnap, current.projectSessionEpoch) ||
        response.snapshot.projectId !== projectSnap.project.projectId ||
        response.snapshot.projectSessionId !== projectSnap.projectSessionId ||
        response.snapshot.projectSessionEpoch !== current.projectSessionEpoch) {
      return { ok: false, reason: "Project session changed" };
    }
    if (this.snapshot && this.snapshot.documentRevision > response.snapshot.documentRevision) {
      return { ok: false, reason: "A newer document revision is already loaded" };
    }
    this.setSnapshot(response.snapshot);

    if (response.result.status !== "accepted" || !response.result.normalizedPatch || !target) {
      return {
        ok: false,
        result: response.result,
        snapshot: response.snapshot,
        ...(response.result.reason ? { reason: response.result.reason } : {}),
      };
    }

    const stageAck = this.opts.canEdit?.() === false ? null : await this.applyToLiveStageAndAck(
      projectSnap,
      response.snapshot,
      target,
      response.result.normalizedPatch,
      {
        documentRevision: response.result.documentRevision,
        operationId: response.result.operationId,
        applyPolicy: response.result.applyPolicy,
      },
    );

    if (!this.isCurrent(projectSnap, current.projectSessionEpoch)) {
      return { ok: false, reason: "Project session changed" };
    }
    return {
      ok: true,
      result: response.result,
      snapshot: this.snapshot ?? response.snapshot,
      stageAck,
    };
  }

  undo(expectedOperationId?: string): Promise<ClientDispatchEditOutcome> {
    const project = this.opts.getProjectSnapshot();
    return this.serialize(() => project && this.isCurrent(project)
      ? this.undoLocked(expectedOperationId) : Promise.resolve({ ok: false, reason: "Project session changed" }));
  }

  discardDraft(project: StudioProjectSnapshot): Promise<ClientDispatchEditOutcome> {
    const epoch = this.snapshot?.projectSessionEpoch;
    return this.serialize(async () => {
      const current = this.snapshot;
      const active = this.opts.getProjectSnapshot();
      if (!this.opts.desktop.undoEditCommand || !current || !this.isCurrent(project) ||
          current.projectSessionId !== project.projectSessionId || current.projectSessionEpoch !== epoch ||
          active?.pointers.casVersion !== project.pointers.casVersion) {
        return { ok: false, reason: "Draft session changed" };
      }
      const response = await this.opts.desktop.undoEditCommand({
        projectId: project.project.projectId,
        projectSessionId: project.projectSessionId,
        projectSessionEpoch: current.projectSessionEpoch,
        discardDraftAtRevision: current.documentRevision,
      });
      if (!this.isCurrent(project, current.projectSessionEpoch) || response.snapshot.projectSessionId !== project.projectSessionId ||
          response.snapshot.projectSessionEpoch !== current.projectSessionEpoch) {
        return { ok: false, reason: "Draft session changed" };
      }
      this.setSnapshot(response.snapshot);
      return {
        ok: response.result.status === "accepted",
        ...(response.result.reason ? { reason: response.result.reason } : {}),
      };
    });
  }

  private async undoLocked(expectedOperationId?: string): Promise<ClientDispatchEditOutcome> {
    const projectSnap = this.opts.getProjectSnapshot();
    if (this.opts.canEdit?.() === false) return { ok: false, reason: "Editing is currently read-only" };
    if (!projectSnap || typeof this.opts.desktop.undoEditCommand !== "function" || !this.snapshot) {
      return { ok: false, reason: "Nothing to undo" };
    }
    const current = this.snapshot;
    const response = await this.opts.desktop.undoEditCommand({
      projectId: projectSnap.project.projectId,
      projectSessionId: projectSnap.projectSessionId,
      projectSessionEpoch: current.projectSessionEpoch,
      ...(expectedOperationId ? { expectedOperationId } : {}),
    });
    return this.finishEdit(projectSnap, current, response.appliedCommand?.target, response);
  }

  redo(): Promise<ClientDispatchEditOutcome> {
    const project = this.opts.getProjectSnapshot();
    return this.serialize(() => project && this.isCurrent(project)
      ? this.redoLocked() : Promise.resolve({ ok: false, reason: "Project session changed" }));
  }

  private async redoLocked(): Promise<ClientDispatchEditOutcome> {
    const projectSnap = this.opts.getProjectSnapshot();
    if (this.opts.canEdit?.() === false) return { ok: false, reason: "Editing is currently read-only" };
    if (!projectSnap || typeof this.opts.desktop.redoEditCommand !== "function" || !this.snapshot) {
      return { ok: false, reason: "Nothing to redo" };
    }
    const current = this.snapshot;
    const response = await this.opts.desktop.redoEditCommand({
      projectId: projectSnap.project.projectId,
      projectSessionId: projectSnap.projectSessionId,
      projectSessionEpoch: current.projectSessionEpoch,
    });
    return this.finishEdit(projectSnap, current, response.appliedCommand?.target, response);
  }

  async resolveAndDispatchNaturalLanguage(
    text: string,
    selectedEntityId?: string | null,
  ): Promise<ClientNaturalLanguageOutcome> {
    const projectSnap = this.opts.getProjectSnapshot();
    if (
      !projectSnap ||
      typeof this.opts.desktop.resolveDeclaredNaturalLanguageEdit !== "function" ||
      !this.isSupported()
    ) {
      return { handled: false, kind: "not_declared" };
    }
    if (!this.snapshot || this.boundSessionId !== projectSnap.projectSessionId) {
      await this.syncFromProject(projectSnap);
    }
    const epoch = this.snapshot?.projectSessionEpoch;
    const resolution = await this.opts.desktop.resolveDeclaredNaturalLanguageEdit({
      projectId: projectSnap.project.projectId,
      projectSessionId: projectSnap.projectSessionId,
      text,
      ...(selectedEntityId !== undefined ? { selectedEntityId } : {}),
    });
    if (!this.isCurrent(projectSnap, epoch)) return { handled: true, kind: "not_declared" };
    if (resolution.kind === "not_declared") {
      return { handled: false, kind: "not_declared", resolution };
    }
    if (resolution.kind === "undo") {
      const outcome = await this.undo();
      return { handled: true, kind: "undo", summary: resolution.summary, outcome, resolution };
    }
    if (resolution.kind === "redo") {
      const outcome = await this.redo();
      return { handled: true, kind: "redo", summary: resolution.summary, outcome, resolution };
    }
    const outcome = await this.dispatchEdit({
      target: resolution.command.target,
      patch: resolution.command.patch,
      source: "chat",
      applyPolicy: resolution.command.applyPolicy,
      operationId: resolution.command.operationId,
      expectedDocumentRevision: resolution.command.expectedDocumentRevision,
      projectSessionEpoch: resolution.command.projectSessionEpoch,
      ...(resolution.command.label ? { label: resolution.command.label } : {}),
    });
    return {
      handled: true,
      kind: "edit_command",
      summary: resolution.summary,
      outcome,
      resolution,
    };
  }

  async adoptVerifiedAsset(opts: {
    readonly slotId: string;
    readonly entityId?: string;
    readonly sourceFilePath?: string;
    readonly mediaJobId?: string;
    readonly candidateId?: string;
    readonly adoptedPath?: string;
    readonly applyPolicy?: EditCommandApplyPolicy;
    readonly source?: EditCommandSource;
    readonly label?: string;
  }): Promise<
    ClientDispatchEditOutcome & {
      readonly assetId?: string;
      readonly adoptedPath?: string;
      readonly contentHash?: string;
    }
  > {
    const project = this.opts.getProjectSnapshot();
    const pending = this.mutationChain.then(async () => {
      if (!project || !this.isCurrent(project)) {
        return { ok: false, reason: "No active project session" };
      }
      if (typeof this.opts.desktop.adoptVerifiedAssetToSession !== "function") {
        return { ok: false, reason: "Verified asset session adoption is unavailable" };
      }
      if (!this.snapshot || this.boundSessionId !== project.projectSessionId) {
        await this.syncFromProject(project);
      }
      if (!this.isCurrent(project) || !this.snapshot) {
        return { ok: false, reason: "CreatorSession is unavailable" };
      }
      const res = await this.opts.desktop.adoptVerifiedAssetToSession({
        projectId: project.project.projectId,
        projectSessionId: project.projectSessionId,
        slotId: opts.slotId,
        ...(opts.entityId ? { entityId: opts.entityId } : {}),
        ...(opts.sourceFilePath ? { sourceFilePath: opts.sourceFilePath } : {}),
        ...(opts.mediaJobId ? { mediaJobId: opts.mediaJobId } : {}),
        ...(opts.candidateId ? { candidateId: opts.candidateId } : {}),
        ...(opts.adoptedPath ? { adoptedPath: opts.adoptedPath } : {}),
        operationId: makeOpId(`asset-${opts.slotId}`),
        expectedDocumentRevision: this.snapshot.documentRevision,
        projectSessionEpoch: this.snapshot.projectSessionEpoch,
        applyPolicy: opts.applyPolicy ?? "live",
        source: opts.source ?? "inspector",
        ...(opts.label ? { label: opts.label } : {}),
      });
      if (this.isCurrent(project)) {
        this.setSnapshot(res.snapshot);
      }
      return {
        ok: res.result.status === "accepted",
        result: res.result,
        snapshot: res.snapshot,
        assetId: res.assetId,
        adoptedPath: res.adoptedPath,
        contentHash: res.contentHash,
        ...(res.result.status !== "accepted" && res.result.reason ? { reason: res.result.reason } : {}),
      };
    });
    this.mutationChain = pending.catch(() => {});
    return pending.catch((error: unknown) => ({
      ok: false,
      reason: error instanceof Error ? error.message : String(error),
    }));
  }

  async createCheckpoint(opts?: {
    label?: string;
    promoteToRevision?: boolean;
    turnToken?: string;
    expectedSlotPreview?: SlotPreviewExpectation;
  }): Promise<CreatorCheckpointResult | null> {
    const project = this.opts.getProjectSnapshot();
    const pending = this.mutationChain.then(() => project && this.isCurrent(project)
      ? this.createCheckpointLocked(opts) : null);
    this.mutationChain = pending.catch(() => {});
    return pending.catch((error: unknown) => this.snapshot ? {
      ok: false, documentRevision: this.snapshot.documentRevision, committedRevision: null,
      persistedMs: 0, snapshot: this.snapshot, reason: error instanceof Error ? error.message : String(error),
    } : null);
  }

  private async createCheckpointLocked(opts?: {
    label?: string;
    promoteToRevision?: boolean;
    turnToken?: string;
    expectedSlotPreview?: SlotPreviewExpectation;
  }): Promise<CreatorCheckpointResult | null> {
    const projectSnap = this.opts.getProjectSnapshot();
    if (!projectSnap || typeof this.opts.desktop.createCreatorCheckpoint !== "function") {
      return null;
    }
    const res = await this.opts.desktop.createCreatorCheckpoint({
      projectId: projectSnap.project.projectId,
      projectSessionId: projectSnap.projectSessionId,
      ...(this.snapshot ? { projectSessionEpoch: this.snapshot.projectSessionEpoch } : {}),
      ...(opts?.label ? { label: opts.label } : {}),
      ...(opts?.turnToken ? { turnToken: opts.turnToken } : {}),
      ...(opts?.promoteToRevision !== undefined ? { promoteToRevision: opts.promoteToRevision } : {}),
      ...(opts?.expectedSlotPreview ? { expectedSlotPreview: opts.expectedSlotPreview } : {}),
    });
    if (this.opts.getProjectSnapshot()?.projectSessionId === projectSnap.projectSessionId) {
      this.setSnapshot(res.snapshot);
    }
    return res;
  }
}
