import { randomUUID } from "node:crypto";
import { lstat } from "node:fs/promises";
import path from "node:path";
import {
  CreatorSessionPostCommitHandoffSchema,
  CreatorSessionSnapshotSchema,
  canonicalJson,
  type CreatorSessionPostCommitHandoff,
  type CreatorSessionSnapshot,
  type EditCommandInput,
  type EditPatchRecord,
  type EditPatchValue,
  type EditableDocumentView,
  type GameConfig,
  type PostCommitDraftConflictDetail,
  type TuningParamSpec,
  type TurnCommandKind,
} from "@pressmake/protocol";
import { computeTrackedSourceDigest } from "@pressmake/protocol/node";
import { archiveCreatorDraftJournal, snapToGrid, type CapturedCreatorDraftState, type CreatorSession } from "./creator-session.js";

export interface PlanPostCommitDraftHandoffInput {
  readonly pendingDraft: CapturedCreatorDraftState;
  readonly newBaseRev: string;
  readonly newBaseConfig: GameConfig;
  readonly newBaseDocument: EditableDocumentView;
  readonly nextEpoch: number;
  readonly commandKind?: TurnCommandKind;
}

export interface PostCommitDraftHandoffPlan {
  readonly hadPendingDraft: boolean;
  readonly replayCommands: readonly EditCommandInput[];
  readonly replayedParamKeys: readonly string[];
  readonly conflicts: readonly PostCommitDraftConflictDetail[];
}

export interface RunPostCommitDraftHandoffInput {
  readonly workspaceDir: string;
  readonly projectId: string;
  readonly projectSessionId: string;
  readonly engineId: string;
  readonly skeletonId?: string;
  readonly committedRevision: number | null;
  readonly newBaseRev?: string;
  readonly commandKind: TurnCommandKind;
  readonly previousSession: CreatorSession | null;
  readonly creatorPromotion?: { readonly session: CreatorSession; readonly documentRevision: number };
  readonly allocateNextEpoch: () => number;
  readonly openNextSession: (epoch: number, startFromCommittedSource: boolean) => Promise<CreatorSession>;
  readonly acquireWorkspaceLease?: () => () => void;
  readonly isStillActive: () => boolean;
  readonly onWarning?: (message: string, details: Record<string, unknown>) => void;
}

export interface RunPostCommitDraftHandoffResult {
  readonly nextSession: CreatorSession | null;
  readonly degradedSnapshot: CreatorSessionSnapshot | null;
  readonly handoff: CreatorSessionPostCommitHandoff | null;
  readonly abortedByClose: boolean;
}

function isCompatibleParamValue(
  spec: TuningParamSpec,
  value: EditPatchValue | undefined,
): value is number | boolean {
  if (spec.type === "boolean") return typeof value === "boolean";
  return typeof value === "number" && Number.isFinite(value) &&
    Object.is(value, snapToGrid(value, spec.min, spec.max, spec.step));
}

function getParamBindings(document: EditableDocumentView, key: string) {
  return document.entities
    .filter((entity) => entity.tuningKeys.includes(key))
    .map((entity) => ({
      entityId: entity.entityId,
      sceneId: entity.sceneId,
      kind: entity.kind,
      parentId: entity.parentId ?? null,
      asset: document.assetSlots.find((slot) => slot.slotId === entity.assetSlotId) ?? null,
      prop: entity.editableProps.find((prop) => prop.key === key) ?? null,
      hasValue: Object.hasOwn(entity.props, key),
      value: entity.props[key] ?? null,
    }))
    .sort((left, right) => left.entityId.localeCompare(right.entityId));
}

/** Reconstruct only pending parameter steps with a verified path from the old source value to the draft. */
export function planPostCommitDraftHandoff(input: PlanPostCommitDraftHandoffInput): PostCommitDraftHandoffPlan {
  const { pendingDraft, newBaseConfig, newBaseDocument, nextEpoch, commandKind } = input;
  const { baseConfig, baseDocument, documentView } = pendingDraft;
  const oldSpecs = new Map(baseConfig.specs.map((spec) => [spec.key, spec]));
  const newSpecs = new Map(newBaseConfig.specs.map((spec) => [spec.key, spec]));
  const dirtyParams = Object.entries(documentView.values).filter(([key, value]) =>
    !Object.is(value, baseConfig.values[key]));
  const pendingSteps = pendingDraft.undoStack.filter((step) =>
    step.inverseCommand.expectedDocumentRevision > pendingDraft.sealedDocumentRevision);
  const paramStepsByKey = new Map<string, typeof pendingSteps>();
  const entityEditedKeys = new Set<string>();
  const conflicts: PostCommitDraftConflictDetail[] = [];
  const addCompositionConflict = (key: string, previousValue?: EditPatchValue) => {
    conflicts.push({
      kind: "entity_or_asset_draft",
      key: key.slice(0, 160),
      ...(previousValue !== undefined ? { previousValue } : {}),
      reason: "Entity or asset draft requires recovery from its archived journal",
    });
  };

  for (const step of pendingSteps) {
    const command = step.forwardCommand;
    for (const key of Object.keys(command.patch)) {
      if (command.target.kind === "param") {
        if (Object.hasOwn(command.patch, "artRecipeId")) entityEditedKeys.add(key);
        const steps = paramStepsByKey.get(key) ?? [];
        steps.push(step);
        paramStepsByKey.set(key, steps);
      } else if (command.target.kind !== "asset_slot" && command.target.kind !== "ui_skin") {
        entityEditedKeys.add(key);
      }
    }
  }

  for (const [entityId, props] of Object.entries(pendingDraft.entityPatchOverlay)) {
    const baseEntity = baseDocument.entities.find((entity) => entity.entityId === entityId);
    const draftEntity = documentView.entities.find((entity) => entity.entityId === entityId);
    for (const [key, value] of Object.entries(props)) {
      const baseProp = baseEntity && Object.hasOwn(baseEntity.props, key)
        ? baseEntity.props[key]
        : baseEntity?.editableProps.find((prop) => prop.key === key)?.defaultValue;
      if (Object.is(value, baseProp)) continue;
      const isParamMirror = !entityEditedKeys.has(key) &&
        draftEntity?.tuningKeys.includes(key) && draftEntity.editableProps.some((prop) => prop.key === key) &&
        Object.is(value, documentView.values[key]) && paramStepsByKey.has(key);
      if (!isParamMirror) {
        entityEditedKeys.add(key);
        addCompositionConflict(`${entityId}.${key}`, value);
      }
    }
  }
  if (documentView.artRecipeId !== baseDocument.artRecipeId) {
    addCompositionConflict("artRecipeId", documentView.artRecipeId ?? null);
  }
  const oldSlots = new Map(baseDocument.assetSlots.map((slot) => [slot.slotId, slot]));
  const draftSlots = new Map(documentView.assetSlots.map((slot) => [slot.slotId, slot]));
  for (const slotId of new Set([...oldSlots.keys(), ...draftSlots.keys()])) {
    const slot = draftSlots.get(slotId);
    if (canonicalJson(slot ?? null) !== canonicalJson(oldSlots.get(slotId) ?? null)) {
      addCompositionConflict(`asset_slot:${slotId}`, slot?.adoptedPath ?? null);
    }
  }
  if (canonicalJson(documentView.uiSkinDescriptors ?? null) !== canonicalJson(baseDocument.uiSkinDescriptors ?? null)) {
    addCompositionConflict("ui_skin");
  }

  const independentKeys = new Set<string>();
  for (const [key, value] of dirtyParams) {
    const oldSpec = oldSpecs.get(key);
    const newSpec = newSpecs.get(key);
    const baseValue = baseConfig.values[key];
    const addConflict = (kind: PostCommitDraftConflictDetail["kind"], reason: string) =>
      conflicts.push({ key, kind, previousValue: value, reason });

    if (commandKind === "rollback") {
      addConflict("same_field_edited", "Rollback selected a committed revision. The previous draft was archived.");
      continue;
    }
    if (!oldSpec) {
      addConflict("replay_rejected", "The draft had no declared parameter in the previous source");
      continue;
    }
    if (!newSpec) {
      addConflict("spec_deleted", "The committed revision removed this declared parameter");
      continue;
    }
    if (!Object.is(baseValue, newBaseConfig.values[key])) {
      addConflict("same_field_edited", "The committed revision changed the parameter value");
      continue;
    }

    const oldBindings = getParamBindings(baseDocument, key);
    const newBindings = getParamBindings(newBaseDocument, key);
    const draftBindings = getParamBindings(documentView, key);
    const withoutValues = (bindings: typeof oldBindings) => bindings.map(({ value: _value, hasValue: _hasValue, ...binding }) => binding);
    if (entityEditedKeys.has(key) || canonicalJson(oldBindings) !== canonicalJson(newBindings) ||
        canonicalJson(withoutValues(oldBindings)) !== canonicalJson(withoutValues(draftBindings))) {
      addConflict("entity_or_asset_draft", "This parameter shares a property or binding with a changed entity or asset");
      continue;
    }

    const steps = paramStepsByKey.get(key) ?? [];
    const valuesAreCompatible = (candidate: EditPatchValue | undefined) =>
      isCompatibleParamValue(newSpec, candidate) && newBindings.every(({ prop }) =>
        !prop || ((prop.type === "boolean" && typeof candidate === "boolean") ||
          (prop.type === "number" && typeof candidate === "number" &&
            Object.is(candidate, snapToGrid(candidate, prop.min, prop.max, prop.step)))));
    const unitChanged = oldSpec.type === "number" && newSpec.type === "number" && oldSpec.unit !== newSpec.unit;
    if (oldSpec.type !== newSpec.type || unitChanged || !valuesAreCompatible(value) ||
        steps.some((step) => !valuesAreCompatible(step.forwardCommand.patch[key]) ||
          !valuesAreCompatible(step.inverseCommand.patch[key]))) {
      addConflict("spec_incompatible", "The committed schema cannot represent the draft value and its undo steps exactly");
      continue;
    }
    let current = baseValue;
    const undoIsComplete = steps.every((step) => {
      if (!Object.is(current, step.inverseCommand.patch[key])) return false;
      current = step.forwardCommand.patch[key] as number | boolean;
      return true;
    });
    if (!undoIsComplete || !Object.is(current, value)) {
      addConflict("replay_rejected", "The complete parameter edit history could not be verified from the committed baseline");
      continue;
    }
    // Undo uses the old committed parameter value. It must also restore the sealed mirror.
    if (newBindings.some(({ prop, value: propValue, hasValue }) =>
      prop && !Object.is(hasValue ? propValue : prop.defaultValue, baseValue))) {
      addConflict("entity_or_asset_draft", "Undoing the parameter would change the committed bound entity property");
      continue;
    }
    independentKeys.add(key);
  }

  const replayCommands: EditCommandInput[] = [];
  for (const step of pendingSteps) {
    const command = step.forwardCommand;
    if (command.target.kind !== "param") continue;
    const patch: EditPatchRecord = Object.fromEntries(Object.entries(command.patch).filter(([key, value]) =>
      independentKeys.has(key) && !Object.is(value, step.inverseCommand.patch[key])));
    if (!Object.keys(patch).length) continue;
    replayCommands.push({
      operationId: `handoff-${randomUUID()}`,
      projectSessionEpoch: nextEpoch,
      expectedDocumentRevision: replayCommands.length,
      target: command.target,
      patch,
      applyPolicy: command.applyPolicy,
      source: command.source,
      ...(command.label ? { label: command.label } : {}),
    });
  }

  return {
    hadPendingDraft: dirtyParams.length > 0 || conflicts.length > 0,
    replayCommands,
    replayedParamKeys: [...independentKeys],
    conflicts,
  };
}

async function writeFallbackArchiveSnapshot(
  sessionDir: string,
  pendingDraft: CapturedCreatorDraftState,
  warn: (msg: string, details: Record<string, unknown>) => void,
): Promise<string | undefined> {
  try {
    return await archiveCreatorDraftJournal(sessionDir, {
      schemaVersion: 1,
      projectId: pendingDraft.projectId,
      baseSourceRev: pendingDraft.oldBaseRev,
      documentRevision: pendingDraft.documentRevision,
      sealedDocumentRevision: pendingDraft.sealedDocumentRevision,
      activeRuntimeRevision: 0,
      lastStageAckRevision: 0,
      dirty: pendingDraft.dirty,
      lastCheckpointId: pendingDraft.lastCheckpointId,
      documentView: pendingDraft.documentView,
      undoStack: pendingDraft.undoStack,
      redoStack: pendingDraft.redoStack,
      entityPatchOverlay: pendingDraft.entityPatchOverlay,
      updatedAt: new Date().toISOString(),
    });
  } catch (err) {
    warn("[studio-host] failed to write fallback archived draft journal", {
      projectId: pendingDraft.projectId,
      sessionDir,
      error: err instanceof Error ? err.message : String(err),
    });
    return undefined;
  }
}

export function buildUnavailableCreatorSessionSnapshot(
  input: Pick<RunPostCommitDraftHandoffInput, "projectId" | "projectSessionId" | "engineId" | "skeletonId">,
  epoch: number,
  handoff: CreatorSessionPostCommitHandoff,
): CreatorSessionSnapshot {
  return CreatorSessionSnapshotSchema.parse({
    projectId: input.projectId,
    projectSessionId: input.projectSessionId,
    projectSessionEpoch: epoch,
    documentRevision: 0,
    activeRuntimeRevision: 0,
    lastStageAckRevision: 0,
    dirty: false,
    canUndo: false,
    canRedo: false,
    undoCount: 0,
    redoCount: 0,
    lastCheckpointId: null,
    documentView: {
      schemaVersion: 1,
      projectId: input.projectId,
      engineId: input.engineId,
      ...(input.skeletonId ? { skeletonId: input.skeletonId } : {}),
      documentRevision: 0,
      specs: [],
      values: {},
      entities: [],
      assetSlots: [],
      updatedAt: new Date().toISOString(),
    },
    postCommitHandoff: handoff,
  });
}

/** Editor recovery is optional once the ledger and playable source are committed. */
export async function runPostCommitDraftHandoff(
  input: RunPostCommitDraftHandoffInput,
): Promise<RunPostCommitDraftHandoffResult> {
  const warn = input.onWarning ?? ((message, details) => console.warn(message, details));
  let pendingDraft: CapturedCreatorDraftState | null = null;
  let nextSession: CreatorSession | null = null;
  let releaseLease: (() => void) | undefined;
  let archivedJournalFile: string | undefined;
  let plan: PostCommitDraftHandoffPlan | undefined;
  let newBaseRev = input.newBaseRev;
  const aborted = (): RunPostCommitDraftHandoffResult => {
    nextSession?.close();
    return { nextSession: null, degradedSnapshot: null, handoff: null, abortedByClose: true };
  };
  const publish = (handoff: CreatorSessionPostCommitHandoff | null): RunPostCommitDraftHandoffResult =>
    input.isStillActive() ? { nextSession, degradedSnapshot: null, handoff, abortedByClose: false } : aborted();

  if (!input.isStillActive()) return aborted();
  const nextEpoch = input.allocateNextEpoch();
  const createHandoff = (
    status: CreatorSessionPostCommitHandoff["status"],
    conflicts: readonly PostCommitDraftConflictDetail[],
    reason: string,
    replayedParamKeys: readonly string[] = [],
    replayedStepCount = 0,
  ) => CreatorSessionPostCommitHandoffSchema.parse({
    status,
    ...(pendingDraft ? { oldBaseRev: pendingDraft.oldBaseRev } : {}),
    ...(newBaseRev ? { newBaseRev } : {}),
    committedRevision: input.committedRevision,
    replayedParamKeys,
    replayedStepCount,
    conflicts: conflicts.slice(0, 64),
    conflictCount: conflicts.length,
    ...(archivedJournalFile ? { archivedJournalFile } : {}),
    reason: reason.slice(0, 500),
    recordedAt: new Date().toISOString(),
  });

  let failurePhase = "draft capture";
  let promotionError: unknown;
  try {
    pendingDraft = await input.previousSession?.capturePendingDraftAndClose() ?? null;
    if (!input.isStillActive()) return aborted();

    failurePhase = "workspace lease";
    releaseLease = input.acquireWorkspaceLease?.();
    const promotion = input.creatorPromotion;
    const isPromotion = promotion !== undefined && promotion.session === input.previousSession;
    if (isPromotion) {
      try {
        newBaseRev ??= await computeTrackedSourceDigest(input.workspaceDir);
        if (!input.isStillActive()) return aborted();
        await promotion.session.rebaseAfterPromotion(newBaseRev, promotion.documentRevision);
      } catch (error) {
        promotionError = error;
        warn("[studio-host] post-commit rebaseAfterPromotion failed", {
          projectId: input.projectId,
          committedRevision: input.committedRevision,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
    if (!input.isStillActive()) return aborted();

    failurePhase = "session reopen";
    nextSession = await input.openNextSession(nextEpoch, !isPromotion || promotionError !== undefined);
    if (!input.isStillActive()) return aborted();
    archivedJournalFile = nextSession.getArchivedJournalFile() ?? undefined;
    if (newBaseRev && newBaseRev !== nextSession.getBaseSourceRev()) {
      nextSession.close();
      nextSession = null;
      throw new Error("Workspace source changed after the committed revision");
    }
    newBaseRev = nextSession.getBaseSourceRev();
    if (promotionError !== undefined) {
      failurePhase = "promotion journal rebase";
      throw promotionError;
    }
    if (isPromotion) return publish(nextSession.getSnapshot().postCommitHandoff ?? null);

    failurePhase = "draft planning";
    if (pendingDraft) {
      plan = planPostCommitDraftHandoff({
        pendingDraft,
        newBaseRev,
        newBaseConfig: nextSession.getBaseConfig(),
        newBaseDocument: nextSession.getBaseDocument(),
        nextEpoch,
        commandKind: input.commandKind,
      });
    }
    if (!plan?.hadPendingDraft) {
      const handoff = pendingDraft ? null : nextSession.getSnapshot().postCommitHandoff ?? null;
      if (archivedJournalFile) await nextSession.setPostCommitHandoff(handoff, { persist: true });
      return publish(handoff);
    }

    failurePhase = "draft archive";
    archivedJournalFile ??= await writeFallbackArchiveSnapshot(nextSession.getSessionDir(), pendingDraft!, warn);
    if (!input.isStillActive()) return aborted();
    if (!archivedJournalFile) throw new Error("The previous draft archive could not be written");

    failurePhase = "draft journal persistence";
    const { conflicts, replayCommands, replayedParamKeys } = plan;
    const handoff = createHandoff(
      conflicts.length ? "archived_conflict" : "replayed",
      conflicts,
      conflicts.length
        ? "Conflicting drafts were archived for recovery"
        : "Independent parameter drafts and their undo history were saved on the committed revision",
      replayedParamKeys,
      replayCommands.length,
    );
    if (replayCommands.length) {
      await nextSession.dispatchEditCommandsAtomically(replayCommands, { postCommitHandoff: handoff });
    } else {
      await nextSession.setPostCommitHandoff(handoff, { persist: true });
    }
    return publish(handoff);
  } catch (error) {
    input.previousSession?.close();
    if (!input.isStillActive()) return aborted();
    const message = error instanceof Error ? error.message : String(error);
    warn("[studio-host] post-commit CreatorSession reopen failed; committed revision remains playable", {
      projectId: input.projectId,
      committedRevision: input.committedRevision,
      phase: failurePhase,
      error: message,
    });

    const sessionDir = input.previousSession?.getSessionDir() ?? nextSession?.getSessionDir();
    if (archivedJournalFile && sessionDir) {
      try {
        if (!(await lstat(path.join(sessionDir, archivedJournalFile))).isFile()) archivedJournalFile = undefined;
      } catch {
        archivedJournalFile = undefined;
      }
    }
    if (!input.isStillActive()) return aborted();
    if (!archivedJournalFile && pendingDraft && sessionDir &&
        failurePhase !== "draft archive" && (releaseLease || !input.acquireWorkspaceLease)) {
      archivedJournalFile = await writeFallbackArchiveSnapshot(sessionDir, pendingDraft, warn);
    }
    if (!input.isStillActive()) return aborted();

    const conflicts: PostCommitDraftConflictDetail[] = [
      ...(plan?.conflicts ?? []),
      ...((plan?.replayedParamKeys ?? []).map((key) => ({
        kind: "replay_rejected" as const,
        key,
        previousValue: pendingDraft!.documentView.values[key]!,
        reason: "The parameter replay could not be saved",
      }))),
    ];
    const archiveStatus = !archivedJournalFile && pendingDraft
      ? " No recoverable archive was confirmed."
      : "";
    const handoff = createHandoff(
      "reopen_failed",
      conflicts,
      `Creator session recovery failed during ${failurePhase}.${archiveStatus} ${message}`,
    );
    if (nextSession) {
      if (archivedJournalFile) {
        try {
          await nextSession.setPostCommitHandoff(handoff, { persist: true });
        } catch (metadataError) {
          warn("[studio-host] failed to persist creator handoff error status", {
            projectId: input.projectId,
            error: metadataError instanceof Error ? metadataError.message : String(metadataError),
          });
          await nextSession.setPostCommitHandoff(handoff);
        }
      } else {
        await nextSession.setPostCommitHandoff(handoff);
      }
      return publish(handoff);
    }
    return {
      nextSession: null,
      degradedSnapshot: buildUnavailableCreatorSessionSnapshot(input, nextEpoch, handoff),
      handoff,
      abortedByClose: false,
    };
  } finally {
    releaseLease?.();
  }
}
