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
  EditableEntityBinding,
  EditablePropSpec,
  NaturalLanguageEditResolution,
  StagePatchAck,
} from "@pressmake/protocol";
import { hasCompleteStageObjectList } from "../bridge-client.js";
import type { SingleStageController } from "../stage-controller.js";
import type {
  PressMakeDesktopBridge,
  ProjectedStageObject,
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

type EditDispatchCheck = { readonly ok: true } | { readonly ok: false; readonly reason: string };
type EditDispatchGate = EditDispatchCheck & { readonly recheck?: () => EditDispatchCheck };
type LiveStageConfirmation = {
  readonly stageAck: StagePatchAck | null;
  readonly confirmed: boolean;
  readonly reason?: string;
};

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
  readonly beforeDispatch?: () => EditDispatchGate | Promise<EditDispatchGate>;
  readonly verifyRuntimeValue?: boolean;
}

export interface ClientDispatchEditOutcome {
  readonly ok: boolean;
  readonly result?: DispatchEditCommandResponse["result"];
  readonly snapshot?: CreatorSessionSnapshot;
  readonly stageAck?: StagePatchAck | null;
  readonly stageAckConfirmed?: boolean;
  readonly stageAckReason?: string;
  readonly reason?: string;
}

export interface ClientResolveNaturalLanguageOptions {
  readonly expectedProjectSessionEpoch?: number;
  readonly expectedDocumentRevision?: number;
  readonly validateResolution?: (
    resolution: NaturalLanguageEditResolution,
    sessionSnapshot: CreatorSessionSnapshot,
  ) =>
    | { readonly ok: true }
    | { readonly ok: false; readonly fallbackToAgent: boolean; readonly reason?: string };
  readonly beforeDispatch?: ClientDispatchEditOptions["beforeDispatch"];
}

export interface ClientNaturalLanguageOutcome {
  readonly handled: boolean;
  readonly kind: NaturalLanguageEditResolution["kind"];
  readonly summary?: string;
  readonly outcome?: ClientDispatchEditOutcome;
  readonly resolution?: NaturalLanguageEditResolution;
  readonly rejected?: boolean;
  readonly rejectReason?: string;
}

export function isMatchingStageAck(
  ack: StagePatchAck | null | undefined,
  expected: {
    readonly documentRevision: number;
    readonly operationId: string;
    readonly applyPolicy: EditCommandApplyPolicy;
    readonly entityId?: string;
    readonly normalizedPatch: Record<string, EditPatchValue>;
  },
): ack is StagePatchAck {
  if (!ack || !ack.ok || ack.error) return false;
  if (ack.operationId !== expected.operationId) return false;
  if (ack.appliedRevision !== expected.documentRevision) return false;
  if (ack.applyPolicy !== expected.applyPolicy) return false;
  if (expected.entityId && ack.entityId !== expected.entityId) return false;
  const expectedKeys = Object.keys(expected.normalizedPatch);
  const appliedKeys = Object.keys(ack.appliedProps);
  if (appliedKeys.length !== expectedKeys.length) return false;
  return patchValuesMatch(ack.appliedProps, expected.normalizedPatch);
}

function patchValuesMatch(values: Readonly<Record<string, EditPatchValue>> | undefined, patch: Readonly<Record<string, EditPatchValue>>): boolean {
  return Boolean(values && Object.entries(patch).every(([key, value]) => Object.hasOwn(values, key) && Object.is(values[key], value)));
}

function hasProjectedPatchValues(entity: ProjectedStageObject, patch: Readonly<Record<string, EditPatchValue>>): boolean {
  const expandHex = (hex: string) => {
    const color = hex.toLowerCase();
    return color.length === 4 || color.length === 5
      ? "#" + color.slice(1).replace(/./g, (digit) => digit + digit)
      : color;
  };
  return Object.entries(patch).every(([key, value]) => {
    const projected = entity.props?.[key];
    if (Object.is(value, projected)) return true;
    return typeof value === "string" && typeof projected === "string" &&
      entity.editableProps?.some((spec) => spec.key === key && spec.type === "color") &&
      expandHex(value) === expandHex(projected);
  });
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

export interface SyncStageProjectionOptions {
  readonly expectedEpoch?: number;
  readonly expectedMountGeneration?: number;
  readonly expectedDocumentRevision?: number;
}

const PROJECTION_HEX_COLOR_RE = /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{4}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/;

export function getAnnotatedProjectionEntities(
  projection: Pick<StageProjectionSnapshot, "sceneId" | "objects">,
): ProjectedStageObject[] {
  return projection.objects.filter(
    (o) =>
      Boolean(o.objectId?.trim()) &&
      ((o.editableProps && o.editableProps.length > 0) ||
        (o.tuningKeys && o.tuningKeys.length > 0) ||
        Boolean(o.assetSlotId) ||
        o.kind === "camera"),
  );
}

export function canonicalizeEditablePropSpec(spec: EditablePropSpec, entityKind: string) {
  return {
    key: spec.key,
    label: spec.label ?? null,
    group: spec.group ?? (entityKind === "camera" ? "camera" : "prop"),
    type: spec.type,
    min: typeof spec.min === "number" && Number.isFinite(spec.min) ? spec.min : null,
    max: typeof spec.max === "number" && Number.isFinite(spec.max) ? spec.max : null,
    step: typeof spec.step === "number" && Number.isFinite(spec.step) ? spec.step : null,
    unit: spec.unit ?? null,
    options: spec.options ? [...spec.options] : null,
    defaultValue: spec.defaultValue ?? null,
    applyPolicy: spec.applyPolicy ?? "live",
    aliases: [...new Set((spec.aliases ?? []).map((a) => a.trim()).filter(Boolean))].sort(),
  };
}

function canonicalizeEntityDeclaration(
  entity: {
    readonly objectId: string;
    readonly sceneId?: string;
    readonly parentId?: string;
    readonly label: string;
    readonly kind: string;
    readonly assetSlotId?: string | null;
    readonly tuningKeys?: readonly string[];
    readonly aliases?: readonly string[];
    readonly editableProps?: readonly EditablePropSpec[];
  },
  fallbackSceneId: string,
) {
  const objectId = entity.objectId.trim();
  const kind = entity.kind || "prop";
  return {
    objectId,
    sceneId: entity.sceneId?.trim() || fallbackSceneId || "main",
    parentId: entity.parentId ?? null,
    label: entity.label.trim() || objectId,
    kind,
    assetSlotId: entity.assetSlotId ?? null,
    tuningKeys: [...new Set((entity.tuningKeys ?? []).map((k) => k.trim()).filter(Boolean))].sort(),
    aliases: [...new Set((entity.aliases ?? []).map((a) => a.trim()).filter(Boolean))].sort(),
    editableProps: [...(entity.editableProps ?? [])]
      .map((spec) => canonicalizeEditablePropSpec(spec, kind))
      .sort((a, b) => a.key.localeCompare(b.key)),
  };
}

/**
 * Deterministic canonical signature for runtime-projected entity declarations.
 * Covers scene, label, aliases, slot, tuning keys, and full editableProp schemas
 * (type, min/max, step, unit, options, defaultValue, policy) while deliberately
 * excluding volatile per-frame runtime values (`tick`, `screenBounds`, live `props`).
 */
export function buildStageProjectionDeclarationSignature(
  projection: Pick<StageProjectionSnapshot, "sceneId" | "objects">,
): string {
  const fallbackSceneId = projection.sceneId || "main";
  const annotated = getAnnotatedProjectionEntities(projection);
  const canonical = annotated
    .map((o) => canonicalizeEntityDeclaration(o, fallbackSceneId))
    .sort((a, b) => a.objectId.localeCompare(b.objectId));
  return JSON.stringify([fallbackSceneId, canonical]);
}

function isPropValueCompatibleWithSpec(value: EditPatchValue, spec: EditablePropSpec): boolean {
  if (spec.type === "number") return typeof value === "number" && Number.isFinite(value);
  if (spec.type === "boolean") return typeof value === "boolean";
  if (spec.type === "color") return typeof value === "string" && PROJECTION_HEX_COLOR_RE.test(value.trim());
  if (spec.type === "string") {
    return typeof value === "string" && (!spec.options?.length || spec.options.includes(value));
  }
  return false;
}

function buildSeededDeclaredProps(
  runtimeEntity: ProjectedStageObject,
  existingDocEntity: EditableEntityBinding | undefined,
  overlay: Readonly<Record<string, EditPatchValue>> | undefined,
): Record<string, EditPatchValue> {
  const props: Record<string, EditPatchValue> = {};
  for (const spec of runtimeEntity.editableProps ?? []) {
    const key = spec.key;
    if (overlay && Object.hasOwn(overlay, key)) {
      // Never let volatile runtime values override a persisted draft overlay.
      continue;
    }
    if (
      existingDocEntity &&
      Object.hasOwn(existingDocEntity.props, key) &&
      isPropValueCompatibleWithSpec(existingDocEntity.props[key]!, spec)
    ) {
      // The Host already owns this value. Echoing it could overwrite a newer edit.
      continue;
    }
    if (spec.defaultValue !== undefined && isPropValueCompatibleWithSpec(spec.defaultValue, spec)) {
      props[key] = spec.defaultValue;
    } else if (
      runtimeEntity.props &&
      Object.hasOwn(runtimeEntity.props, key) &&
      isPropValueCompatibleWithSpec(runtimeEntity.props[key]!, spec)
    ) {
      props[key] = runtimeEntity.props[key]!;
    }
  }
  return props;
}

function documentAlreadyMatchesProjection(
  snapshot: CreatorSessionSnapshot,
  annotated: readonly ProjectedStageObject[],
  fallbackSceneId: string,
): boolean {
  const existingById = new Map(snapshot.documentView.entities.map((e) => [e.entityId, e]));
  const overlayById = snapshot.entityPatchOverlay ?? {};
  let hasCameraInProjection = false;

  for (const o of annotated) {
    const objectId = o.objectId.trim();
    if (o.kind === "camera") hasCameraInProjection = true;
    const existing = existingById.get(objectId);
    if (!existing) return false;

    const incomingCanon = canonicalizeEntityDeclaration(o, fallbackSceneId);
    const existingCanon = canonicalizeEntityDeclaration(
      {
        objectId: existing.entityId,
        sceneId: existing.sceneId,
        ...(existing.parentId ? { parentId: existing.parentId } : {}),
        label: existing.label,
        kind: existing.kind,
        assetSlotId: existing.assetSlotId,
        tuningKeys: existing.tuningKeys,
        ...(existing.aliases ? { aliases: existing.aliases } : {}),
        editableProps: existing.editableProps,
      },
      fallbackSceneId,
    );
    if (JSON.stringify(incomingCanon) !== JSON.stringify(existingCanon)) {
      return false;
    }
    if (Object.keys(buildSeededDeclaredProps(o, existing, overlayById[objectId])).length > 0) return false;
  }

  if (hasCameraInProjection && !snapshot.documentView.cameraEntityId) {
    return false;
  }
  return true;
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
  private lastSyncedScopeKey = "";
  private pendingProjectionSync: { readonly key: string; readonly promise: Promise<CreatorSessionSnapshot | null> } | null = null;
  private inFlightSessionSync: { readonly key: string; readonly promise: Promise<CreatorSessionSnapshot | null> } | null = null;
  private epochObservedAt = Number.POSITIVE_INFINITY;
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
      (epoch === undefined || (this.snapshot?.projectSessionEpoch === epoch &&
        this.snapshot.projectId === project.project.projectId && this.snapshot.projectSessionId === project.projectSessionId));
  }
  private readonly listeners = new Set<(snap: CreatorSessionSnapshot | null) => void>();

  constructor(private readonly opts: CreatorSessionClientOptions) {}

  getSnapshot(): CreatorSessionSnapshot | null {
    return this.snapshot;
  }

  wasSessionEpochObservedAt(captureStartedAtMs: number): boolean {
    return this.snapshot !== null && this.epochObservedAt <= captureStartedAtMs;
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

  private setSnapshot(next: CreatorSessionSnapshot | null, notify = true): boolean {
    if (next && this.snapshot && next.projectId === this.snapshot.projectId &&
        next.projectSessionId === this.snapshot.projectSessionId &&
        (next.projectSessionEpoch < this.snapshot.projectSessionEpoch ||
        (next.projectSessionEpoch === this.snapshot.projectSessionEpoch && next.documentRevision < this.snapshot.documentRevision))) return false;
    if (
      next?.projectSessionEpoch !== this.snapshot?.projectSessionEpoch ||
      next?.projectSessionId !== this.snapshot?.projectSessionId ||
      next?.projectId !== this.snapshot?.projectId
    ) {
      this.lastSyncedScopeKey = "";
      this.epochObservedAt = next ? performance.now() : Number.POSITIVE_INFINITY;
    } else if (next?.documentRevision !== this.snapshot?.documentRevision) {
      // Discarding or restoring a draft may replace the editable document.
      this.lastSyncedScopeKey = "";
    }
    this.snapshot = next;
    if (notify) this.notifySnapshot(next);
    return true;
  }

  private notifySnapshot(next: CreatorSessionSnapshot | null): void {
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
    this.lastSyncedScopeKey = "";
    this.pendingProjectionSync = null;
    this.inFlightSessionSync = null;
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

  syncFromProject(projectSnap: StudioProjectSnapshot | null): Promise<CreatorSessionSnapshot | null> {
    if (!projectSnap || !this.isSupported()) {
      this.reset();
      return Promise.resolve(null);
    }
    const key = JSON.stringify([projectSnap.project.projectId, projectSnap.projectSessionId, projectSnap.pointers?.casVersion]);
    if (this.inFlightSessionSync?.key === key) return this.inFlightSessionSync.promise;
    const promise = this.fetchSessionSnapshot(projectSnap).finally(() => {
      if (this.inFlightSessionSync?.promise === promise) {
        this.inFlightSessionSync = null;
      }
    });
    this.inFlightSessionSync = { key, promise };
    return promise;
  }

  private async fetchSessionSnapshot(projectSnap: StudioProjectSnapshot): Promise<CreatorSessionSnapshot | null> {
    const seq = ++this.syncSeq;
    const sessionId = projectSnap.projectSessionId;
    if (this.boundSessionId !== sessionId || (this.snapshot && this.snapshot.projectId !== projectSnap.project.projectId)) {
      this.setSnapshot(null);
      this.boundSessionId = sessionId;
      this.pendingProjectionSync = null;
    }
    const before = this.snapshot;
    try {
      const next = await this.opts.desktop.getCreatorSessionState!({
        projectId: projectSnap.project.projectId,
        projectSessionId: sessionId,
      });
      if (seq !== this.syncSeq || this.boundSessionId !== sessionId || !this.isCurrent(projectSnap)) return this.snapshot;
      if (next.projectId !== projectSnap.project.projectId || next.projectSessionId !== sessionId) {
        throw new Error("CreatorSession snapshot belongs to another project session");
      }
      this.lastSyncError = null;
      if (this.snapshot && this.snapshot !== before && next.projectSessionEpoch === this.snapshot.projectSessionEpoch &&
          next.documentRevision === this.snapshot.documentRevision) {
        // A declaration merge or ACK completed while this read was in flight.
        return this.snapshot;
      }
      this.lastSyncedScopeKey = "";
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

  async syncStageProjection(
    projection: StageProjectionSnapshot,
    options?: SyncStageProjectionOptions,
  ): Promise<CreatorSessionSnapshot | null> {
    const projectSnap = this.opts.getProjectSnapshot();
    if (
      !projectSnap ||
      !this.isSupported() ||
      this.opts.canEdit?.() === false ||
      this.opts.stage.isCandidatePreview?.() || this.opts.stage.getAbState?.()?.active ||
      this.getRecoveryState().degraded ||
      projection.objects.length === 0
    ) {
      return this.snapshot;
    }
    const preview = this.opts.stage.getCurrentPreview?.();
    if (preview && (preview.projectSessionId !== projectSnap.projectSessionId || preview.isPrebuiltSample ||
        preview.isDraft || preview.candidateId || preview.revision !== projectSnap.pointers?.previewRev)) {
      return this.snapshot;
    }
    const annotated = getAnnotatedProjectionEntities(projection);
    if (annotated.length === 0 || !hasCompleteStageObjectList(projection)) {
      return this.snapshot;
    }
    const mountGeneration = options?.expectedMountGeneration ?? this.opts.stage.getMountGeneration?.();
    if (
      options?.expectedMountGeneration !== undefined &&
      this.opts.stage.getMountGeneration?.() !== options.expectedMountGeneration
    ) {
      return this.snapshot;
    }
    if (
      !this.snapshot ||
      this.boundSessionId !== projectSnap.projectSessionId ||
      this.snapshot.projectId !== projectSnap.project.projectId
    ) {
      await this.syncFromProject(projectSnap);
    }
    const checkStillOwned = (expectedEpoch?: number): boolean =>
      Boolean(
        this.snapshot &&
          this.isCurrent(projectSnap, expectedEpoch) &&
          this.opts.canEdit?.() !== false &&
          !this.opts.stage.isCandidatePreview?.() &&
          !this.opts.stage.getAbState?.()?.active &&
        !this.opts.stage.bridge?.hasIncompleteObjectList?.() &&
          !this.getRecoveryState().degraded &&
          mountGeneration === this.opts.stage.getMountGeneration?.() &&
          preview?.artifactDigestHex === this.opts.stage.getCurrentPreview?.()?.artifactDigestHex &&
          preview?.revision === this.opts.stage.getCurrentPreview?.()?.revision &&
          (options?.expectedDocumentRevision === undefined ||
            this.snapshot.documentRevision === options.expectedDocumentRevision),
      );
    if (!checkStillOwned(options?.expectedEpoch)) return this.snapshot;

    const epoch = this.snapshot!.projectSessionEpoch;
    const sig = buildStageProjectionDeclarationSignature(projection);
    const scopeKey = JSON.stringify([
      projectSnap.project.projectId,
      projectSnap.projectSessionId,
      epoch,
      mountGeneration ?? null,
      preview?.artifactDigestHex ?? null,
      sig,
    ]);
    if (this.pendingProjectionSync?.key === scopeKey) return this.pendingProjectionSync.promise;
    if (!this.pendingProjectionSync && scopeKey === this.lastSyncedScopeKey) return this.snapshot;

    // Use the edit queue so the merge cannot seed from a document that is about
    // to change. A newer declaration supersedes any older merge still queued.
    const tracked: Promise<CreatorSessionSnapshot | null> = this.mutationChain.then(async () => {
      if (this.pendingProjectionSync?.promise !== tracked || !checkStillOwned(epoch)) return this.snapshot;
      const latest = this.opts.stage.bridge?.getLastProjection?.();
      if (latest && latest !== projection && latest.tick >= projection.tick &&
          (!hasCompleteStageObjectList(latest) || buildStageProjectionDeclarationSignature(latest) !== sig)) return this.snapshot;
      const before = this.snapshot!;
      const fallbackSceneId = projection.sceneId || "main";
      if (scopeKey === this.lastSyncedScopeKey || documentAlreadyMatchesProjection(before, annotated, fallbackSceneId)) {
        this.lastSyncedScopeKey = scopeKey;
        return before;
      }
      const existingById = new Map(before.documentView.entities.map((entity) => [entity.entityId, entity]));
      const syncEntities = annotated.map((object) => {
        const objectId = object.objectId.trim();
        const props = buildSeededDeclaredProps(object, existingById.get(objectId), before.entityPatchOverlay?.[objectId]);
        return {
          objectId,
          sceneId: object.sceneId ?? fallbackSceneId,
          label: object.label,
          kind: object.kind,
          ...(object.parentId ? { parentId: object.parentId } : {}),
          ...(object.tuningKeys ? { tuningKeys: object.tuningKeys } : {}),
          ...(object.assetSlotId !== undefined ? { assetSlotId: object.assetSlotId } : {}),
          ...(object.editableProps ? { editableProps: object.editableProps } : {}),
          ...(Object.keys(props).length > 0 ? { props } : {}),
          ...(object.aliases ? { aliases: object.aliases } : {}),
        };
      });
      try {
        const next = await this.opts.desktop.getCreatorSessionState!({
          projectId: projectSnap.project.projectId,
          projectSessionId: projectSnap.projectSessionId,
          projectSessionEpoch: epoch,
          syncEntities,
        });
        if (!checkStillOwned(epoch) || next.projectSessionEpoch !== epoch ||
            next.projectSessionId !== before.projectSessionId || next.projectId !== before.projectId ||
            next.documentRevision < this.snapshot!.documentRevision) return this.snapshot;
        if (this.lastSyncError?.operation === "sync_stage_projection") {
          this.lastSyncError = null;
        }
        this.setSnapshot(next);
        this.lastSyncedScopeKey = scopeKey;
        return this.snapshot;
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        console.warn("[workbench] CreatorSessionClient.syncStageProjection failed", {
          projectId: projectSnap.project.projectId,
          projectSessionId: projectSnap.projectSessionId,
          error: message,
        });
        if (checkStillOwned(epoch)) {
          this.lastSyncError = {
            operation: "sync_stage_projection",
            message,
            recordedAt: new Date().toISOString(),
          };
        }
        return this.snapshot;
      }
    }).finally(() => {
      if (this.pendingProjectionSync?.promise === tracked) {
        this.pendingProjectionSync = null;
      }
    });
    this.mutationChain = tracked.catch(() => null);
    this.pendingProjectionSync = { key: scopeKey, promise: tracked };
    return tracked;
  }

  private async applyToLiveStageAndAck(
    projectSnap: StudioProjectSnapshot,
    sessionSnap: CreatorSessionSnapshot,
    target: EditCommandTarget,
    normalizedPatch: Record<string, EditPatchValue>,
    meta: { documentRevision: number; operationId: string; applyPolicy: EditCommandApplyPolicy },
    mountGeneration: number | undefined,
    verifyRuntimeValue = false,
  ): Promise<LiveStageConfirmation> {
    if (mountGeneration !== this.opts.stage.getMountGeneration?.()) {
      return { stageAck: null, confirmed: false, reason: "STAGE_REMOUNTED" };
    }
    if (!this.isCurrent(projectSnap, sessionSnap.projectSessionEpoch) ||
        this.opts.stage.isCandidatePreview?.() || this.opts.stage.getBridgeMode() !== "connected") {
      return { stageAck: null, confirmed: false, reason: "STAGE_NOT_CONNECTED" };
    }
    const isStillMounted = () =>
      this.isCurrent(projectSnap, sessionSnap.projectSessionEpoch) &&
      this.snapshot?.documentRevision === meta.documentRevision &&
      this.opts.canEdit?.() !== false &&
      !this.opts.stage.isCandidatePreview?.() &&
      this.opts.stage.getBridgeMode() === "connected" &&
      mountGeneration === this.opts.stage.getMountGeneration?.();

    let stageAck: StagePatchAck | null = null;
    let expectedEntityId: string | undefined;
    let runtimeFrame: StageProjectionSnapshot | null | undefined;
    if (target.kind === "param") {
      const tuningPatch: Record<string, number | boolean> = {};
      for (const [k, v] of Object.entries(normalizedPatch)) {
        if (typeof v === "number" || typeof v === "boolean") tuningPatch[k] = v;
      }
      if (Object.keys(tuningPatch).length > 0) {
        const res = await this.opts.stage.bridge.tune(tuningPatch, meta);
        if (res?.ack) {
          if (verifyRuntimeValue && !patchValuesMatch(res.tuning, tuningPatch)) {
            return { stageAck: null, confirmed: false, reason: "STAGE_VALUE_MISMATCH" };
          }
          stageAck = res.ack;
        }
      }
    } else if (
      target.kind === "entity_prop" ||
      target.kind === "camera" ||
      target.kind === "material" ||
      target.kind === "transform"
    ) {
      expectedEntityId =
        target.kind === "camera"
          ? (target.entityId ?? target.cameraId ?? sessionSnap.documentView.cameraEntityId ?? "main-camera")
          : target.entityId;
      const patchRequest = this.opts.stage.bridge.patchObject(expectedEntityId, normalizedPatch, meta);
      // Both requests use the same ordered stage port. Queue the independent
      // read after the patch without waiting for a round trip through the editor.
      const frameRequest = verifyRuntimeValue && meta.applyPolicy === "live"
        ? this.opts.stage.bridge.readPointEditFrame?.()
        : undefined;
      const [res, frame] = await Promise.all([patchRequest, frameRequest]);
      runtimeFrame = frame;
      if (res) {
        if (!res.ok) return { stageAck: null, confirmed: false, reason: res.error ?? "STAGE_PATCH_REJECTED" };
        stageAck = res.ack;
      } else if (!verifyRuntimeValue && target.kind === "camera" && isStillMounted()) {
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

    if (!isStillMounted()) {
      return { stageAck: null, confirmed: false, reason: "STAGE_REMOUNTED" };
    }
    const stageAckError = stageAck?.error;
    if (
      !isMatchingStageAck(stageAck, {
        documentRevision: meta.documentRevision,
        operationId: meta.operationId,
        applyPolicy: meta.applyPolicy,
        ...(expectedEntityId ? { entityId: expectedEntityId } : {}),
        normalizedPatch,
      })
    ) {
      return {
        stageAck: null,
        confirmed: false,
        reason: stageAckError ?? "STAGE_ACK_MISMATCH",
      };
    }

    if (verifyRuntimeValue && expectedEntityId && meta.applyPolicy === "live") {
      // The SDK's ACK echoes the requested patch. Verify the stage's own projected
      // state, which also catches setters returning success without changing it.
      const matches = runtimeFrame?.objects.filter((object) => object.objectId === expectedEntityId);
      if (!runtimeFrame || !hasCompleteStageObjectList(runtimeFrame) || runtimeFrame.appliedRevision !== meta.documentRevision ||
          matches?.length !== 1 || !hasProjectedPatchValues(matches[0]!, normalizedPatch)) {
        return { stageAck: null, confirmed: false, reason: "STAGE_VALUE_MISMATCH" };
      }
    }
    if (typeof this.opts.desktop.ackStageRevision !== "function") {
      return { stageAck: null, confirmed: false, reason: "ACK_IPC_UNAVAILABLE" };
    }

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
      if (!this.isCurrent(projectSnap, sessionSnap.projectSessionEpoch) ||
          acked.snapshot.projectId !== projectSnap.project.projectId ||
          acked.snapshot.projectSessionId !== projectSnap.projectSessionId ||
          acked.snapshot.projectSessionEpoch !== sessionSnap.projectSessionEpoch) {
        return { stageAck: null, confirmed: false, reason: "PROJECT_SESSION_CHANGED" };
      }
      if (this.lastSyncError?.operation === "ack_stage_revision") {
        this.lastSyncError = null;
      }
      this.setSnapshot(acked.snapshot);
      if (acked.accepted !== true) {
        return {
          stageAck: null,
          confirmed: false,
          reason: acked.reason ?? "HOST_ACK_REJECTED",
        };
      }
      if (!isStillMounted()) {
        return { stageAck: null, confirmed: false, reason: "STAGE_REMOUNTED" };
      }
      return { stageAck, confirmed: true };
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
      return { stageAck: null, confirmed: false, reason: message };
    }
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
          accepted.result.operationId !== operationId ||
          accepted.result.documentRevision !== sessionSnap.documentRevision || !accepted.result.normalizedPatch) return false;
      const normalized = accepted.result.normalizedPatch;
      const meta = { operationId, documentRevision: sessionSnap.documentRevision, applyPolicy: accepted.result.applyPolicy };
      const entityId = target.kind === "entity_prop" ? target.entityId : undefined;
      const response = entityId
        ? await this.opts.stage.bridge.patchObject(entityId, normalized, meta)
        : await this.opts.stage.bridge.tune(normalized as Record<string, number | boolean>, meta);
      if (response && "ok" in response && response.ok !== true) return false;
      const ack = response?.ack;
      if (
        !current() ||
        !isMatchingStageAck(ack, {
          documentRevision: meta.documentRevision,
          operationId,
          applyPolicy: meta.applyPolicy,
          ...(entityId ? { entityId } : {}),
          normalizedPatch: normalized,
        })
      ) return false;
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
      const mountGeneration = this.opts.stage.getMountGeneration?.();
      const response = await apply({
        projectId: project.project.projectId,
        projectSessionId: project.projectSessionId,
        projectSessionEpoch: clicked.projectSessionEpoch,
        expectedDocumentRevision: clicked.documentRevision,
        recipeId,
      });
      return this.finishEdit(project, clicked, { kind: "material", entityId: response.entityId }, response, mountGeneration);
    });
  }

  private async dispatchEditLocked(options: ClientDispatchEditOptions): Promise<ClientDispatchEditOutcome> {
    const projectSnap = this.opts.getProjectSnapshot();
    if (!projectSnap || !this.isSupported() || this.opts.canEdit?.() === false || this.getRecoveryState().degraded) {
      return { ok: false, reason: "CreatorSession unavailable" };
    }
    if (!this.snapshot || this.boundSessionId !== projectSnap.projectSessionId) {
      await this.syncFromProject(projectSnap);
    }
    const current = this.snapshot;
    if (!current || !this.isCurrent(projectSnap) || this.opts.canEdit?.() === false || this.getRecoveryState().degraded) {
      return { ok: false, reason: "CreatorSession not initialized" };
    }
    if (options.projectSessionEpoch !== undefined && current.projectSessionEpoch !== options.projectSessionEpoch) {
      return { ok: false, reason: "STALE_EPOCH" };
    }
    if (options.expectedDocumentRevision !== undefined && current.documentRevision !== options.expectedDocumentRevision) {
      return { ok: false, reason: "REVISION_CONFLICT" };
    }
    if (options.beforeDispatch) {
      const gate = await options.beforeDispatch();
      if (!gate.ok) {
        return { ok: false, reason: gate.reason };
      }
      if (
        !this.isCurrent(projectSnap, current.projectSessionEpoch) ||
        this.opts.canEdit?.() === false ||
        this.getRecoveryState().degraded ||
        this.snapshot?.documentRevision !== current.documentRevision
      ) {
        return { ok: false, reason: "Project session changed" };
      }
      // The asynchronous stage pick hands back a synchronous guard so a
      // remount or invalidated target cannot slip between the pick and IPC.
      const rechecked = gate.recheck?.();
      if (rechecked && !rechecked.ok) return { ok: false, reason: rechecked.reason };
    }

    const mountGeneration = this.opts.stage.getMountGeneration?.();
    const command: EditCommand = {
      operationId: options.operationId ?? makeOpId(options.source),
      projectSessionEpoch: options.projectSessionEpoch ?? current.projectSessionEpoch,
      expectedDocumentRevision: options.expectedDocumentRevision ?? current.documentRevision,
      target: options.target,
      patch: options.patch,
      applyPolicy: options.applyPolicy ?? "live",
      ...(options.coalesceKey ? { coalesceKey: options.coalesceKey } : {}),
      source: options.source,
      ...(options.label ? { label: options.label } : {}),
    };
    const response = await this.opts.desktop.dispatchEditCommand!({
      projectId: projectSnap.project.projectId,
      projectSessionId: projectSnap.projectSessionId,
      command,
    });
    return this.finishEdit(projectSnap, current, options.target, response, mountGeneration, command.operationId, options.verifyRuntimeValue);
  }

  private async finishEdit(
    projectSnap: StudioProjectSnapshot,
    current: CreatorSessionSnapshot,
    target: EditCommandTarget | undefined,
    response: DispatchEditCommandResponse,
    mountGeneration: number | undefined,
    expectedOperationId?: string,
    verifyRuntimeValue?: boolean,
  ): Promise<ClientDispatchEditOutcome> {
    if (response.snapshot.projectId !== projectSnap.project.projectId ||
        response.snapshot.projectSessionId !== projectSnap.projectSessionId ||
        response.snapshot.projectSessionEpoch !== current.projectSessionEpoch) {
      return { ok: false, reason: "Project session changed" };
    }
    const sameEpoch = this.isCurrent(projectSnap, current.projectSessionEpoch);
    let snapshotNeedsNotification = sameEpoch && this.setSnapshot(response.snapshot, false);
    const notifyAcceptedSnapshot = () => {
      if (snapshotNeedsNotification) this.notifySnapshot(response.snapshot);
      snapshotNeedsNotification = false;
    };

    if (response.result.status !== "accepted") {
      notifyAcceptedSnapshot();
      return {
        ok: false,
        result: response.result,
        snapshot: response.snapshot,
        ...(response.result.reason ? { reason: response.result.reason } : {}),
      };
    }

    let ackOutcome: LiveStageConfirmation;
    if (!sameEpoch) {
      ackOutcome = { stageAck: null, confirmed: false, reason: "PROJECT_SESSION_CHANGED" };
    } else if (!response.result.normalizedPatch || !target) {
      ackOutcome = { stageAck: null, confirmed: false, reason: "STAGE_PATCH_UNAVAILABLE" };
    } else if ((expectedOperationId !== undefined && response.result.operationId !== expectedOperationId) ||
               this.snapshot?.documentRevision !== response.result.documentRevision) {
      ackOutcome = { stageAck: null, confirmed: false, reason: "STALE_EDIT_RESPONSE" };
    } else if (this.opts.canEdit?.() === false) {
      ackOutcome = { stageAck: null, confirmed: false, reason: "READ_ONLY_MODE" };
    } else {
      try {
        const pendingAck = this.applyToLiveStageAndAck(
          projectSnap,
          response.snapshot,
          target,
          response.result.normalizedPatch,
          {
            documentRevision: response.result.documentRevision,
            operationId: response.result.operationId,
            applyPolicy: response.result.applyPolicy,
          },
          mountGeneration,
          verifyRuntimeValue,
        );
        // Queue the stage request before updating subscribers that render editor panels.
        notifyAcceptedSnapshot();
        ackOutcome = await pendingAck;
      } catch (err) {
        // Host acceptance already represents a persisted edit.
        ackOutcome = { stageAck: null, confirmed: false, reason: err instanceof Error ? err.message : String(err) };
      }
    }
    notifyAcceptedSnapshot();
    const confirmed = ackOutcome.confirmed &&
      this.isCurrent(projectSnap, current.projectSessionEpoch) &&
      this.snapshot?.documentRevision === response.result.documentRevision &&
      mountGeneration === this.opts.stage.getMountGeneration?.();
    return {
      ok: true,
      result: response.result,
      snapshot: confirmed && this.snapshot ? this.snapshot : response.snapshot,
      stageAck: confirmed ? ackOutcome.stageAck : null,
      stageAckConfirmed: confirmed,
      ...(ackOutcome.reason ? { stageAckReason: ackOutcome.reason } : {}),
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
    const mountGeneration = this.opts.stage.getMountGeneration?.();
    const response = await this.opts.desktop.undoEditCommand({
      projectId: projectSnap.project.projectId,
      projectSessionId: projectSnap.projectSessionId,
      projectSessionEpoch: current.projectSessionEpoch,
      ...(expectedOperationId ? { expectedOperationId } : {}),
    });
    return this.finishEdit(projectSnap, current, response.appliedCommand?.target, response, mountGeneration);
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
    const mountGeneration = this.opts.stage.getMountGeneration?.();
    const response = await this.opts.desktop.redoEditCommand({
      projectId: projectSnap.project.projectId,
      projectSessionId: projectSnap.projectSessionId,
      projectSessionEpoch: current.projectSessionEpoch,
    });
    return this.finishEdit(projectSnap, current, response.appliedCommand?.target, response, mountGeneration);
  }

  async resolveAndDispatchNaturalLanguage(
    text: string,
    selectedEntityId?: string | null,
    options?: ClientResolveNaturalLanguageOptions,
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
    const preSnap = this.snapshot;
    if (options) {
      if (!preSnap || !this.isCurrent(projectSnap, options.expectedProjectSessionEpoch)) {
        return { handled: true, kind: "not_declared", rejected: true, rejectReason: "项目或会话已变更，请重新点选。" };
      }
      if (options.expectedDocumentRevision !== undefined && preSnap.documentRevision !== options.expectedDocumentRevision) {
        return { handled: true, kind: "not_declared", rejected: true, rejectReason: "当前草稿版本已更新，请重新点选后再试。" };
      }
      if (this.opts.canEdit?.() === false || this.getRecoveryState().degraded) {
        return { handled: true, kind: "not_declared", rejected: true, rejectReason: "当前会话为只读或正在恢复，暂无法直接编辑。" };
      }
    }
    const epoch = preSnap?.projectSessionEpoch;
    const resolution = await this.opts.desktop.resolveDeclaredNaturalLanguageEdit({
      projectId: projectSnap.project.projectId,
      projectSessionId: projectSnap.projectSessionId,
      text,
      ...(selectedEntityId !== undefined ? { selectedEntityId } : {}),
    });
    if (!this.isCurrent(projectSnap, epoch)) {
      return { handled: true, kind: "not_declared", rejected: true, rejectReason: "项目或会话已变更，请重新点选。" };
    }
    if (options) {
      if (!this.snapshot || this.opts.canEdit?.() === false || this.getRecoveryState().degraded) {
        return { handled: true, kind: "not_declared", rejected: true, rejectReason: "当前会话已变为只读或不可用，请重试。" };
      }
      if (options.expectedDocumentRevision !== undefined && this.snapshot.documentRevision !== options.expectedDocumentRevision) {
        return { handled: true, kind: "not_declared", rejected: true, rejectReason: "当前草稿版本已更新，请重新点选后再试。" };
      }
    }
    if (resolution.kind === "not_declared") {
      return { handled: false, kind: "not_declared", resolution };
    }
    if (options?.validateResolution && this.snapshot) {
      const verdict = options.validateResolution(resolution, this.snapshot);
      if (!verdict.ok) {
        if (verdict.fallbackToAgent) {
          return { handled: false, kind: "not_declared", resolution };
        }
        return {
          handled: true,
          kind: "not_declared",
          rejected: true,
          ...(verdict.reason ? { rejectReason: verdict.reason } : {}),
          resolution,
        };
      }
    }
    if (resolution.kind === "undo") {
      const outcome = await this.undo();
      return { handled: true, kind: "undo", summary: resolution.summary, outcome, resolution };
    }
    if (resolution.kind === "redo") {
      const outcome = await this.redo();
      return { handled: true, kind: "redo", summary: resolution.summary, outcome, resolution };
    }
    if (
      options &&
      this.snapshot &&
      (resolution.command.projectSessionEpoch !== this.snapshot.projectSessionEpoch ||
        resolution.command.expectedDocumentRevision !== this.snapshot.documentRevision)
    ) {
      return {
        handled: true,
        kind: "not_declared",
        rejected: true,
        rejectReason: "草稿版本或会话代际已变化，请重新点选后再试。",
        resolution,
      };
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
      ...(options?.beforeDispatch ? { beforeDispatch: options.beforeDispatch } : {}),
      ...(options?.validateResolution ? { verifyRuntimeValue: true } : {}),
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
