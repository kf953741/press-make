import type {
  CreatorCheckpointResult,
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
    if (!projectSnap?.config || !sessionSnap) return {};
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
      this.setSnapshot(next);
      return next;
    } catch {
      return this.snapshot;
    }
  }

  async syncStageProjection(projection: StageProjectionSnapshot): Promise<CreatorSessionSnapshot | null> {
    const projectSnap = this.opts.getProjectSnapshot();
    if (!projectSnap || !this.isSupported() || projection.objects.length === 0) return this.snapshot;
    if (!this.snapshot || this.boundSessionId !== projectSnap.projectSessionId) await this.syncFromProject(projectSnap);
    if (!this.isCurrent(projectSnap) || !this.snapshot) return this.snapshot;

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
      if (!this.isCurrent(projectSnap, epoch)) return this.snapshot;
      this.lastSyncedEntitySig = sig;
      this.setSnapshot(next);
      return next;
    } catch {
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
        this.opts.stage.getBridgeMode() !== "connected") return null;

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
      } else if (target.kind === "camera") {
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
          this.setSnapshot(acked.snapshot);
        }
      } catch {
        // Keep stageAck even if ack persistence raced with project close.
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
    const projectSnap = explicitProjectSnap ?? this.opts.getProjectSnapshot();
    if (!projectSnap || !this.isSupported() || this.opts.stage.getBridgeMode() !== "connected") {
      return { replayedParams: 0, replayedEntities: 0, allAcked: true, acks: [] };
    }
    if (!this.snapshot || this.boundSessionId !== projectSnap.projectSessionId) {
      await this.syncFromProject(projectSnap);
    }
    const sessionSnap = this.snapshot;
    if (!sessionSnap || !this.isCurrent(projectSnap, sessionSnap.projectSessionEpoch)) {
      return { replayedParams: 0, replayedEntities: 0, allAcked: false, acks: [] };
    }

    const acks: StagePatchAck[] = [];
    let allAcked = true;
    let replayedParams = 0;
    let replayedEntities = 0;

    const dirtyParams = this.getDirtyParamPatch();
    const dirtyParamKeys = Object.keys(dirtyParams);
    if (dirtyParamKeys.length > 0) {
      const tuneRes = await this.opts.stage.bridge.tune(dirtyParams);
      if (!this.isCurrent(projectSnap, sessionSnap.projectSessionEpoch)) {
        return { replayedParams, replayedEntities, allAcked: false, acks };
      }
      if (tuneRes?.ack) {
        acks.push(tuneRes.ack);
        const matched =
          tuneRes.ack.ok &&
          dirtyParamKeys.every((key) => Object.is(tuneRes.ack!.appliedProps[key], dirtyParams[key]));
        if (!matched) allAcked = false;
      } else if (!tuneRes || dirtyParamKeys.some((k) => !tuneRes.appliedKeys.includes(k))) {
        allAcked = false;
      }
      replayedParams = dirtyParamKeys.length;
    }

    const overlay = this.getEntityPatchOverlay();
    const entityIds = Object.keys(overlay).sort();
    for (const entityId of entityIds) {
      if (!this.isCurrent(projectSnap, sessionSnap.projectSessionEpoch)) {
        return { replayedParams, replayedEntities, allAcked: false, acks };
      }
      const patch = overlay[entityId]!;
      const patchKeys = Object.keys(patch);
      if (patchKeys.length === 0) continue;
      let res = await this.opts.stage.bridge.patchObject(entityId, patch, { applyPolicy: "live" });
      if (!this.isCurrent(projectSnap, sessionSnap.projectSessionEpoch)) {
        return { replayedParams, replayedEntities, allAcked: false, acks };
      }
      if (res) {
        acks.push(res.ack);
        const matched =
          res.ack.ok &&
          patchKeys.every((key) => Object.is(res!.ack.appliedProps[key], patch[key]));
        if (!matched) allAcked = false;
        replayedEntities += 1;
      } else if (entityId === sessionSnap.documentView.cameraEntityId) {
        // Fallback for legacy bridges without patchObject on camera tuning keys
        const camTune: Record<string, number | boolean> = {};
        for (const [k, v] of Object.entries(patch)) {
          if (typeof v === "number" || typeof v === "boolean") camTune[k] = v;
        }
        if (Object.keys(camTune).length > 0) {
          const tuneRes = await this.opts.stage.bridge.tune(camTune);
          if (tuneRes?.ack) {
            acks.push(tuneRes.ack);
            if (!tuneRes.ack.ok) allAcked = false;
          } else {
            allAcked = false;
          }
          replayedEntities += 1;
        } else {
          allAcked = false;
        }
      } else {
        allAcked = false;
      }
    }

    return { replayedParams, replayedEntities, allAcked, acks };
  }

  dispatchEdit(options: ClientDispatchEditOptions): Promise<ClientDispatchEditOutcome> {
    const project = this.opts.getProjectSnapshot();
    return this.serialize(() => project && this.isCurrent(project)
      ? this.dispatchEditLocked(options) : Promise.resolve({ ok: false, reason: "Project session changed" }));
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
    if (!current || !this.isCurrent(projectSnap)) {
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

    const response = await sendWithRev(current);
    if (!this.isCurrent(projectSnap, current.projectSessionEpoch)) {
      return { ok: false, reason: "Project session changed" };
    }
    this.setSnapshot(response.snapshot);

    if (response.result.status !== "accepted" || !response.result.normalizedPatch) {
      return {
        ok: false,
        result: response.result,
        snapshot: response.snapshot,
        ...(response.result.reason ? { reason: response.result.reason } : {}),
      };
    }

    const stageAck = await this.applyToLiveStageAndAck(
      projectSnap,
      response.snapshot,
      options.target,
      response.result.normalizedPatch,
      {
        documentRevision: response.result.documentRevision,
        operationId: response.result.operationId,
        applyPolicy: response.result.applyPolicy,
      },
    );

    return {
      ok: true,
      result: response.result,
      snapshot: this.snapshot ?? response.snapshot,
      stageAck,
    };
  }

  undo(): Promise<ClientDispatchEditOutcome> {
    const project = this.opts.getProjectSnapshot();
    return this.serialize(() => project && this.isCurrent(project)
      ? this.undoLocked() : Promise.resolve({ ok: false, reason: "Project session changed" }));
  }

  private async undoLocked(): Promise<ClientDispatchEditOutcome> {
    const projectSnap = this.opts.getProjectSnapshot();
    if (this.opts.canEdit?.() === false) return { ok: false, reason: "Editing is currently read-only" };
    if (!projectSnap || typeof this.opts.desktop.undoEditCommand !== "function" || !this.snapshot) {
      return { ok: false, reason: "Nothing to undo" };
    }
    const response = await this.opts.desktop.undoEditCommand({
      projectId: projectSnap.project.projectId,
      projectSessionId: projectSnap.projectSessionId,
      projectSessionEpoch: this.snapshot.projectSessionEpoch,
    });
    if (this.opts.getProjectSnapshot()?.projectSessionId !== projectSnap.projectSessionId) {
      return { ok: false, reason: "Project session changed" };
    }
    this.setSnapshot(response.snapshot);
    if (response.result.status !== "accepted" || !response.appliedCommand || !response.result.normalizedPatch) {
      return {
        ok: false,
        result: response.result,
        snapshot: response.snapshot,
        ...(response.result.reason ? { reason: response.result.reason } : {}),
      };
    }
    const stageAck = await this.applyToLiveStageAndAck(
      projectSnap,
      response.snapshot,
      response.appliedCommand.target,
      response.result.normalizedPatch,
      {
        documentRevision: response.result.documentRevision,
        operationId: response.result.operationId,
        applyPolicy: response.result.applyPolicy,
      },
    );
    return { ok: true, result: response.result, snapshot: this.snapshot ?? response.snapshot, stageAck };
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
    const response = await this.opts.desktop.redoEditCommand({
      projectId: projectSnap.project.projectId,
      projectSessionId: projectSnap.projectSessionId,
      projectSessionEpoch: this.snapshot.projectSessionEpoch,
    });
    if (this.opts.getProjectSnapshot()?.projectSessionId !== projectSnap.projectSessionId) {
      return { ok: false, reason: "Project session changed" };
    }
    this.setSnapshot(response.snapshot);
    if (response.result.status !== "accepted" || !response.appliedCommand || !response.result.normalizedPatch) {
      return {
        ok: false,
        result: response.result,
        snapshot: response.snapshot,
        ...(response.result.reason ? { reason: response.result.reason } : {}),
      };
    }
    const stageAck = await this.applyToLiveStageAndAck(
      projectSnap,
      response.snapshot,
      response.appliedCommand.target,
      response.result.normalizedPatch,
      {
        documentRevision: response.result.documentRevision,
        operationId: response.result.operationId,
        applyPolicy: response.result.applyPolicy,
      },
    );
    return { ok: true, result: response.result, snapshot: this.snapshot ?? response.snapshot, stageAck };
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

  async createCheckpoint(opts?: {
    label?: string;
    promoteToRevision?: boolean;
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
      ...(opts?.promoteToRevision !== undefined ? { promoteToRevision: opts.promoteToRevision } : {}),
    });
    if (this.opts.getProjectSnapshot()?.projectSessionId === projectSnap.projectSessionId) {
      this.setSnapshot(res.snapshot);
    }
    return res;
  }
}
