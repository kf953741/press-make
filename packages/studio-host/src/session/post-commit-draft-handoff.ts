import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import {
  CreatorSessionPostCommitHandoffSchema,
  CreatorSessionSnapshotSchema,
  EditableDocumentViewSchema,
  GameConfigSchema,
  canonicalJson,
  isOnTuningStepGrid,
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
import type { CapturedCreatorDraftState, CreatorSession } from "./creator-session.js";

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
  readonly openNextSession: (epoch: number) => Promise<CreatorSession>;
  readonly isStillActive: () => boolean;
  readonly onWarning?: (message: string, details: Record<string, unknown>) => void;
}

export interface RunPostCommitDraftHandoffResult {
  readonly nextSession: CreatorSession | null;
  readonly degradedSnapshot: CreatorSessionSnapshot | null;
  readonly handoff: CreatorSessionPostCommitHandoff | null;
  readonly abortedByClose: boolean;
}

function isParamValueStrictlyCompatibleWithSpec(
  newSpec: TuningParamSpec,
  oldSpec: TuningParamSpec | undefined,
  val: EditPatchValue,
): val is number | boolean {
  if (oldSpec && oldSpec.type !== newSpec.type) return false;
  if (newSpec.type === "boolean") {
    return typeof val === "boolean";
  }
  return (
    typeof val === "number" &&
    Number.isFinite(val) &&
    val >= newSpec.min &&
    val <= newSpec.max &&
    isOnTuningStepGrid(val, newSpec.min, newSpec.max, newSpec.step)
  );
}

function describeNonParamTarget(target: CapturedCreatorDraftState["undoStack"][number]["forwardCommand"]["target"]): string {
  switch (target.kind) {
    case "entity_prop":
    case "transform":
    case "material":
      return target.entityId;
    case "camera":
      return target.entityId ?? target.cameraId ?? "main-camera";
    case "asset_slot":
      return `asset_slot:${target.slotId}`;
    case "ui_skin":
      return `ui_skin:${target.descriptorPath}`;
    case "param":
      return target.key ?? "param";
  }
}

function summarizeConflicts(conflicts: readonly PostCommitDraftConflictDetail[]): string {
  if (conflicts.length === 0) {
    return "Previous unsaved draft conflicted with the committed revision and was archived for recovery";
  }
  const head = conflicts.slice(0, 3).map((c) => c.key).join(", ");
  const extra = conflicts.length > 3 ? ` (+${conflicts.length - 3} more)` : "";
  return `Archived conflicting draft changes (${head}${extra}) instead of overwriting the committed revision`;
}

/**
 * Computes a provably safe post-commit handoff plan for `{ oldBaseRev, pendingDraftOps, newBaseRev }`.
 *
 * - Only provably independent, schema-compatible declared parameter drafts are scheduled for replay
 *   onto the new epoch via normal `CreatorSession` commands (preserving undo history & persistence).
 * - Same-field AI edits, deleted/incompatible specs, rollbacks, and entity/asset composition drafts
 *   are reported as explicit conflicts so the committed revision is never clobbered.
 */
export function planPostCommitDraftHandoff(
  input: PlanPostCommitDraftHandoffInput,
): PostCommitDraftHandoffPlan {
  const { pendingDraft, newBaseConfig, nextEpoch, commandKind } = input;
  const oldBaseConfig = pendingDraft.baseConfig;
  const oldBaseDocument = pendingDraft.baseDocument;
  const draftDoc = pendingDraft.documentView;
  const oldSpecByKey = new Map(oldBaseConfig.specs.map((s) => [s.key, s]));
  const newSpecByKey = new Map(newBaseConfig.specs.map((s) => [s.key, s]));

  // 1. Collect net dirty declared parameter values relative to oldBaseConfig.
  const dirtyParamValues = new Map<string, number | boolean>();
  const allOldParamKeys = new Set<string>([
    ...Object.keys(oldBaseConfig.values),
    ...Object.keys(draftDoc.values),
    ...oldBaseConfig.specs.map((s) => s.key),
  ]);
  for (const key of allOldParamKeys) {
    const oldSpec = oldSpecByKey.get(key);
    const oldBaseVal = Object.hasOwn(oldBaseConfig.values, key)
      ? oldBaseConfig.values[key]
      : oldSpec?.defaultValue;
    const draftVal = Object.hasOwn(draftDoc.values, key) ? draftDoc.values[key] : undefined;
    if (draftVal !== undefined && !Object.is(draftVal, oldBaseVal)) {
      dirtyParamValues.set(key, draftVal);
    }
  }

  // 2. Detect non-param / entity / asset / composition edits from undo history and document diffs.
  const nonParamTouchedParamKeys = new Set<string>();
  const entityAssetConflicts = new Map<string, PostCommitDraftConflictDetail>();
  const addEntityAssetConflict = (
    key: string,
    reason: string,
    previousValue?: EditPatchValue,
  ): void => {
    const safeKey = key.slice(0, 160);
    entityAssetConflicts.set(safeKey, {
      kind: "entity_or_asset_draft",
      key: safeKey,
      ...(previousValue !== undefined ? { previousValue } : {}),
      reason: reason.slice(0, 400),
    });
  };

  for (const step of pendingDraft.undoStack) {
    const { target, patch } = step.forwardCommand;
    if (target.kind === "param") {
      if (Object.hasOwn(patch, "artRecipeId")) {
        addEntityAssetConflict(
          "artRecipeId",
          "Art recipe draft cannot be auto-replayed across a source commit",
          patch.artRecipeId,
        );
      }
      continue;
    }
    const targetPrefix = describeNonParamTarget(target);
    for (const [patchKey, patchVal] of Object.entries(patch)) {
      if (
        target.kind === "camera" ||
        target.kind === "entity_prop" ||
        target.kind === "material" ||
        target.kind === "transform"
      ) {
        nonParamTouchedParamKeys.add(patchKey);
      }
      addEntityAssetConflict(
        `${targetPrefix}.${patchKey}`,
        `Entity or asset draft on "${targetPrefix}.${patchKey}" cannot be auto-replayed across a source commit`,
        patchVal,
      );
    }
  }

  // Build lookup of entity props that are purely mirrored from declared tuningKeys.
  const mirroredByEntity = new Map<string, Set<string>>();
  for (const entity of draftDoc.entities) {
    const mirrored = new Set<string>();
    const editableKeys = new Set(entity.editableProps.map((p) => p.key));
    for (const key of entity.tuningKeys) {
      if (editableKeys.has(key)) mirrored.add(key);
    }
    mirroredByEntity.set(entity.entityId, mirrored);
  }

  for (const [entityId, props] of Object.entries(pendingDraft.entityPatchOverlay)) {
    const mirrored = mirroredByEntity.get(entityId);
    for (const [propKey, propVal] of Object.entries(props)) {
      const isPureMirroredParam =
        dirtyParamValues.has(propKey) &&
        !nonParamTouchedParamKeys.has(propKey) &&
        Boolean(mirrored?.has(propKey));
      if (!isPureMirroredParam) {
        addEntityAssetConflict(
          `${entityId}.${propKey}`,
          `Entity draft override on "${entityId}.${propKey}" cannot be auto-replayed across a source commit`,
          propVal,
        );
      }
    }
  }

  if (draftDoc.artRecipeId !== oldBaseDocument.artRecipeId && !entityAssetConflicts.has("artRecipeId")) {
    addEntityAssetConflict(
      "artRecipeId",
      "Art recipe draft cannot be auto-replayed across a source commit",
      draftDoc.artRecipeId ?? null,
    );
  }
  if (canonicalJson(draftDoc.assetSlots) !== canonicalJson(oldBaseDocument.assetSlots)) {
    const hasAssetConflict = [...entityAssetConflicts.keys()].some((k) => k.startsWith("asset_slot:"));
    if (!hasAssetConflict) {
      addEntityAssetConflict(
        "asset_slots",
        "Asset slot draft cannot be auto-replayed across a source commit",
      );
    }
  }
  if (
    canonicalJson(draftDoc.uiSkinDescriptors ?? null) !==
    canonicalJson(oldBaseDocument.uiSkinDescriptors ?? null)
  ) {
    const hasUiSkinConflict = [...entityAssetConflicts.keys()].some((k) => k.startsWith("ui_skin:"));
    if (!hasUiSkinConflict) {
      addEntityAssetConflict(
        "ui_skin",
        "UI skin draft cannot be auto-replayed across a source commit",
      );
    }
  }

  const hasActualDiff = dirtyParamValues.size > 0 || entityAssetConflicts.size > 0;
  if (!hasActualDiff) {
    return {
      hadPendingDraft: false,
      replayCommands: [],
      replayedParamKeys: [],
      conflicts: [],
    };
  }

  // 3. Explicit rollback should never auto-replay prior unsaved drafts over the target revision.
  if (commandKind === "rollback") {
    const conflicts: PostCommitDraftConflictDetail[] = [...entityAssetConflicts.values()];
    for (const [key, draftVal] of dirtyParamValues) {
      if (nonParamTouchedParamKeys.has(key)) continue;
      conflicts.push({
        kind: "same_field_edited",
        key,
        previousValue: draftVal,
        reason: `Rolled back to target revision; unsaved draft for "${key}" was archived instead of reapplied`,
      });
    }
    return {
      hadPendingDraft: true,
      replayCommands: [],
      replayedParamKeys: [],
      conflicts,
    };
  }

  // 4. Classify each dirty declared parameter as independent+compatible vs conflicting.
  const conflicts: PostCommitDraftConflictDetail[] = [...entityAssetConflicts.values()];
  const independentKeys = new Set<string>();

  for (const [key, draftVal] of dirtyParamValues) {
    if (nonParamTouchedParamKeys.has(key)) {
      continue;
    }
    const oldSpec = oldSpecByKey.get(key);
    const oldBaseVal = Object.hasOwn(oldBaseConfig.values, key)
      ? oldBaseConfig.values[key]
      : oldSpec?.defaultValue;
    const newSpec = newSpecByKey.get(key);
    const newBaseVal = newSpec
      ? (Object.hasOwn(newBaseConfig.values, key) ? newBaseConfig.values[key] : newSpec.defaultValue)
      : undefined;

    if (!newSpec) {
      conflicts.push({
        kind: "spec_deleted",
        key,
        previousValue: draftVal,
        reason: `Declared parameter "${key}" was removed in the committed revision`,
      });
      continue;
    }

    if (!Object.is(newBaseVal, oldBaseVal)) {
      conflicts.push({
        kind: "same_field_edited",
        key,
        previousValue: draftVal,
        reason: `Declared parameter "${key}" was edited by the committed revision (${String(oldBaseVal)} -> ${String(newBaseVal)})`,
      });
      continue;
    }

    if (!isParamValueStrictlyCompatibleWithSpec(newSpec, oldSpec, draftVal)) {
      conflicts.push({
        kind: "spec_incompatible",
        key,
        previousValue: draftVal,
        reason: `Draft value ${String(draftVal)} for "${key}" is incompatible with the committed parameter schema`,
      });
      continue;
    }

    independentKeys.add(key);
  }

  if (independentKeys.size === 0) {
    return {
      hadPendingDraft: true,
      replayCommands: [],
      replayedParamKeys: [],
      conflicts,
    };
  }

  // 5. Reconstruct ordered normal CreatorSession EditCommands from undoStack so undo history survives!
  const runningValues: Record<string, number | boolean> = {};
  for (const key of independentKeys) {
    const spec = newSpecByKey.get(key)!;
    runningValues[key] = Object.hasOwn(newBaseConfig.values, key)
      ? newBaseConfig.values[key]!
      : spec.defaultValue;
  }

  const replayCommands: EditCommandInput[] = [];
  let expectedRev = 0;

  for (const step of pendingDraft.undoStack) {
    const cmd = step.forwardCommand;
    if (cmd.target.kind !== "param") continue;
    const filteredPatch: EditPatchRecord = {};
    for (const [key, rawVal] of Object.entries(cmd.patch)) {
      if (!independentKeys.has(key)) continue;
      const newSpec = newSpecByKey.get(key)!;
      if (!isParamValueStrictlyCompatibleWithSpec(newSpec, oldSpecByKey.get(key), rawVal)) continue;
      if (Object.is(runningValues[key], rawVal)) continue;
      filteredPatch[key] = rawVal;
      runningValues[key] = rawVal;
    }
    const patchKeys = Object.keys(filteredPatch);
    if (patchKeys.length === 0) continue;

    const target =
      patchKeys.length === 1 && cmd.target.key === patchKeys[0]
        ? { kind: "param" as const, key: patchKeys[0]! }
        : { kind: "param" as const };
    const opId = `handoff-replay-${expectedRev + 1}-${cmd.operationId}`.slice(0, 128);
    replayCommands.push({
      operationId: opId,
      projectSessionEpoch: nextEpoch,
      expectedDocumentRevision: expectedRev,
      target,
      patch: filteredPatch,
      applyPolicy: cmd.applyPolicy,
      source: cmd.source === "undo_redo" ? "slider" : cmd.source,
      ...(cmd.label ? { label: cmd.label } : {}),
    });
    expectedRev += 1;
  }

  // Reconciliation pass in case undo history was capped or an intermediate value fell outside new bounds.
  for (const key of independentKeys) {
    const finalVal = dirtyParamValues.get(key)!;
    if (!Object.is(runningValues[key], finalVal)) {
      const opId = `handoff-replay-sync-${expectedRev + 1}-${key}`.slice(0, 128);
      replayCommands.push({
        operationId: opId,
        projectSessionEpoch: nextEpoch,
        expectedDocumentRevision: expectedRev,
        target: { kind: "param", key },
        patch: { [key]: finalVal },
        applyPolicy: "live",
        source: "slider",
        label: `Preserve ${key}`,
      });
      runningValues[key] = finalVal;
      expectedRev += 1;
    }
  }

  return {
    hadPendingDraft: true,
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
  const filename = `journal-before-source-change-${randomUUID()}.json`;
  const targetPath = path.join(sessionDir, filename);
  const tmpPath = `${targetPath}.tmp-${process.pid}-${randomUUID()}`;
  try {
    await mkdir(sessionDir, { recursive: true });
    await writeFile(
      tmpPath,
      `${JSON.stringify(
        {
          schemaVersion: 1,
          projectId: pendingDraft.projectId,
          baseSourceRev: pendingDraft.oldBaseRev,
          documentRevision: pendingDraft.documentRevision,
          activeRuntimeRevision: 0,
          lastStageAckRevision: 0,
          dirty: pendingDraft.dirty,
          lastCheckpointId: pendingDraft.lastCheckpointId,
          documentView: pendingDraft.documentView,
          undoStack: pendingDraft.undoStack,
          redoStack: pendingDraft.redoStack,
          entityPatchOverlay: pendingDraft.entityPatchOverlay,
          updatedAt: new Date().toISOString(),
        },
        null,
        2,
      )}\n`,
      "utf8",
    );
    await rename(tmpPath, targetPath);
    return filename;
  } catch (err) {
    await rm(tmpPath, { force: true }).catch(() => {});
    warn("[studio-host] failed to write fallback archived draft journal", {
      projectId: pendingDraft.projectId,
      sessionDir,
      error: err instanceof Error ? err.message : String(err),
    });
    return undefined;
  }
}

async function buildDegradedReopenFailedSnapshot(params: {
  readonly workspaceDir: string;
  readonly projectId: string;
  readonly projectSessionId: string;
  readonly projectSessionEpoch: number;
  readonly engineId: string;
  readonly skeletonId?: string;
  readonly handoff: CreatorSessionPostCommitHandoff;
}): Promise<CreatorSessionSnapshot> {
  let config = GameConfigSchema.parse({ schemaVersion: 1, specs: [], values: {} });
  try {
    const raw = await readFile(path.join(params.workspaceDir, "src", "config.json"), "utf8");
    config = GameConfigSchema.parse(JSON.parse(raw));
  } catch {
    // Best-effort read for read-only degraded projection; keep empty fallback if unreadable.
  }
  const documentView = EditableDocumentViewSchema.parse({
    schemaVersion: 1,
    projectId: params.projectId,
    engineId: params.engineId,
    ...(params.skeletonId ? { skeletonId: params.skeletonId } : {}),
    documentRevision: 0,
    specs: config.specs,
    values: { ...config.values },
    entities: [],
    assetSlots: [],
    updatedAt: new Date().toISOString(),
  });
  return CreatorSessionSnapshotSchema.parse({
    projectId: params.projectId,
    projectSessionId: params.projectSessionId,
    projectSessionEpoch: params.projectSessionEpoch,
    documentRevision: 0,
    activeRuntimeRevision: 0,
    lastStageAckRevision: 0,
    dirty: false,
    canUndo: false,
    canRedo: false,
    undoCount: 0,
    redoCount: 0,
    lastCheckpointId: null,
    documentView,
    postCommitHandoff: params.handoff,
  });
}

/**
 * Authoritative post-commit CreatorSession handoff coordinator.
 *
 * Manages `{ oldBaseRev, pendingDraftOps, newBaseRev }` cleanly:
 * 1. Atomically drains & closes the previous CreatorSession epoch (capturing fast pre-commit edits).
 * 2. Rebases promotion commits without swallowing failures.
 * 3. Reopens the new CreatorSession epoch and replays ONLY provably independent, schema-compatible
 *    declared parameter drafts via normal `CreatorSession` commands so undo history & restart survival work.
 * 4. Preserves safe archiving + explicit `postCommitHandoff` diagnostics for conflicts or recovery failures
 *    while keeping the committed game revision playable.
 */
export async function runPostCommitDraftHandoff(
  input: RunPostCommitDraftHandoffInput,
): Promise<RunPostCommitDraftHandoffResult> {
  const warn =
    input.onWarning ??
    ((message: string, details: Record<string, unknown>) => {
      console.warn(message, details);
    });

  if (!input.isStillActive()) {
    return { nextSession: null, degradedSnapshot: null, handoff: null, abortedByClose: true };
  }

  let pendingDraft: CapturedCreatorDraftState | null = null;
  let rebaseError: Error | null = null;

  if (input.previousSession) {
    try {
      pendingDraft = await input.previousSession.capturePendingDraftAndClose();
    } catch (err) {
      input.previousSession.close();
      warn("[studio-host] failed to capture pending CreatorSession draft before commit handoff", {
        projectId: input.projectId,
        committedRevision: input.committedRevision,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  const resolvedNewBaseRev =
    input.newBaseRev ??
    (await computeTrackedSourceDigest(input.workspaceDir).catch(() => undefined));

  const isCreatorPromotion = Boolean(
    input.creatorPromotion && input.previousSession === input.creatorPromotion.session,
  );

  if (isCreatorPromotion && input.previousSession && input.creatorPromotion && resolvedNewBaseRev) {
    try {
      await input.previousSession.rebaseAfterPromotion(
        resolvedNewBaseRev,
        input.creatorPromotion.documentRevision,
      );
    } catch (err) {
      rebaseError = err instanceof Error ? err : new Error(String(err));
      warn("[studio-host] post-commit rebaseAfterPromotion failed; committed revision remains playable", {
        projectId: input.projectId,
        committedRevision: input.committedRevision,
        oldBaseRev: pendingDraft?.oldBaseRev,
        newBaseRev: resolvedNewBaseRev,
        error: rebaseError.message,
      });
    }
  }

  if (!input.isStillActive()) {
    return { nextSession: null, degradedSnapshot: null, handoff: null, abortedByClose: true };
  }

  const nextEpoch = input.allocateNextEpoch();
  let nextSession: CreatorSession;
  try {
    nextSession = await input.openNextSession(nextEpoch);
  } catch (err) {
    const openError = err instanceof Error ? err : new Error(String(err));
    warn("[studio-host] post-commit CreatorSession reopen failed; committed revision remains playable", {
      projectId: input.projectId,
      committedRevision: input.committedRevision,
      oldBaseRev: pendingDraft?.oldBaseRev,
      newBaseRev: resolvedNewBaseRev,
      ...(rebaseError ? { rebaseError: rebaseError.message } : {}),
      error: openError.message,
    });
    if (!input.isStillActive()) {
      return { nextSession: null, degradedSnapshot: null, handoff: null, abortedByClose: true };
    }
    const reasonParts: string[] = [];
    if (rebaseError) reasonParts.push(`promotion rebase failed: ${rebaseError.message}`);
    reasonParts.push(`session reopen failed: ${openError.message}`);
    const handoff = CreatorSessionPostCommitHandoffSchema.parse({
      status: "reopen_failed",
      ...(pendingDraft?.oldBaseRev ? { oldBaseRev: pendingDraft.oldBaseRev } : {}),
      ...(resolvedNewBaseRev ? { newBaseRev: resolvedNewBaseRev } : {}),
      committedRevision: input.committedRevision,
      replayedParamKeys: [],
      replayedStepCount: 0,
      conflicts: [],
      reason: `Committed revision is playable, but creator session recovery failed (${reasonParts.join("; ")})`.slice(
        0,
        500,
      ),
      recordedAt: new Date().toISOString(),
    });
    const degradedSnapshot = await buildDegradedReopenFailedSnapshot({
      workspaceDir: input.workspaceDir,
      projectId: input.projectId,
      projectSessionId: input.projectSessionId,
      projectSessionEpoch: nextEpoch,
      engineId: input.engineId,
      ...(input.skeletonId ? { skeletonId: input.skeletonId } : {}),
      handoff,
    });
    return {
      nextSession: null,
      degradedSnapshot,
      handoff,
      abortedByClose: false,
    };
  }

  if (!input.isStillActive()) {
    nextSession.close();
    return { nextSession: null, degradedSnapshot: null, handoff: null, abortedByClose: true };
  }

  const newBaseRev = resolvedNewBaseRev ?? nextSession.getBaseSourceRev();

  // Promotion commit path: if rebase succeeded, session journal is already rebased cleanly.
  if (isCreatorPromotion) {
    if (!rebaseError) {
      return {
        nextSession,
        degradedSnapshot: null,
        handoff: nextSession.getSnapshot().postCommitHandoff ?? null,
        abortedByClose: false,
      };
    }
    const archivedJournalFile = nextSession.getArchivedJournalFile() ?? undefined;
    const handoff = CreatorSessionPostCommitHandoffSchema.parse({
      status: "reopen_failed",
      ...(pendingDraft?.oldBaseRev ? { oldBaseRev: pendingDraft.oldBaseRev } : {}),
      newBaseRev,
      committedRevision: input.committedRevision,
      replayedParamKeys: [],
      replayedStepCount: 0,
      conflicts: [],
      ...(archivedJournalFile ? { archivedJournalFile } : {}),
      reason: `Committed revision is playable, but promotion draft journal rebase failed: ${rebaseError.message}`.slice(
        0,
        500,
      ),
      recordedAt: new Date().toISOString(),
    });
    await nextSession.setPostCommitHandoff(handoff, { persist: false });
    return {
      nextSession,
      degradedSnapshot: null,
      handoff,
      abortedByClose: false,
    };
  }

  if (!pendingDraft) {
    return {
      nextSession,
      degradedSnapshot: null,
      handoff: nextSession.getSnapshot().postCommitHandoff ?? null,
      abortedByClose: false,
    };
  }

  const plan = planPostCommitDraftHandoff({
    pendingDraft,
    newBaseRev,
    newBaseConfig: nextSession.getBaseConfig(),
    newBaseDocument: nextSession.getBaseDocument(),
    nextEpoch: nextSession.getEpoch(),
    commandKind: input.commandKind,
  });

  if (!plan.hadPendingDraft) {
    if (nextSession.getSnapshot().postCommitHandoff) {
      await nextSession.setPostCommitHandoff(null, { persist: false });
    }
    return {
      nextSession,
      degradedSnapshot: null,
      handoff: null,
      abortedByClose: false,
    };
  }

  let archivedJournalFile = nextSession.getArchivedJournalFile() ?? undefined;
  if (!archivedJournalFile && plan.conflicts.length > 0) {
    archivedJournalFile = await writeFallbackArchiveSnapshot(
      nextSession.getSessionDir(),
      pendingDraft,
      warn,
    );
  }

  if (plan.replayCommands.length > 0) {
    const status = plan.conflicts.length > 0 ? "archived_conflict" : "replayed";
    const reason =
      plan.conflicts.length > 0
        ? `Replayed ${plan.replayedParamKeys.length} independent parameter(s); ${summarizeConflicts(plan.conflicts)}`
        : `Replayed ${plan.replayedParamKeys.length} independent parameter draft(s) (${plan.replayCommands.length} undo step(s)) onto committed revision`;
    const handoff = CreatorSessionPostCommitHandoffSchema.parse({
      status,
      oldBaseRev: pendingDraft.oldBaseRev,
      newBaseRev,
      committedRevision: input.committedRevision,
      replayedParamKeys: [...plan.replayedParamKeys],
      replayedStepCount: plan.replayCommands.length,
      conflicts: [...plan.conflicts],
      ...(archivedJournalFile ? { archivedJournalFile } : {}),
      reason: reason.slice(0, 500),
      recordedAt: new Date().toISOString(),
    });

    try {
      await nextSession.dispatchEditCommandsAtomically(plan.replayCommands, {
        postCommitHandoff: handoff,
      });
      if (!input.isStillActive()) {
        nextSession.close();
        return { nextSession: null, degradedSnapshot: null, handoff: null, abortedByClose: true };
      }
      return {
        nextSession,
        degradedSnapshot: null,
        handoff,
        abortedByClose: false,
      };
    } catch (err) {
      const replayError = err instanceof Error ? err : new Error(String(err));
      warn("[studio-host] post-commit independent draft replay failed; committed revision remains playable", {
        projectId: input.projectId,
        committedRevision: input.committedRevision,
        oldBaseRev: pendingDraft.oldBaseRev,
        newBaseRev,
        replayedParamKeys: plan.replayedParamKeys,
        error: replayError.message,
      });
      if (!input.isStillActive()) {
        nextSession.close();
        return { nextSession: null, degradedSnapshot: null, handoff: null, abortedByClose: true };
      }
      const failedHandoff = CreatorSessionPostCommitHandoffSchema.parse({
        status: "reopen_failed",
        oldBaseRev: pendingDraft.oldBaseRev,
        newBaseRev,
        committedRevision: input.committedRevision,
        replayedParamKeys: [],
        replayedStepCount: 0,
        conflicts: [
          ...plan.conflicts,
          ...plan.replayedParamKeys.map((key) => ({
            kind: "replay_rejected" as const,
            key,
            ...(pendingDraft.documentView.values[key] !== undefined
              ? { previousValue: pendingDraft.documentView.values[key] }
              : {}),
            reason: `Replay persistence failed: ${replayError.message}`.slice(0, 400),
          })),
        ],
        ...(archivedJournalFile ? { archivedJournalFile } : {}),
        reason: `Committed revision is playable, but post-commit draft replay could not be persisted: ${replayError.message}`.slice(
          0,
          500,
        ),
        recordedAt: new Date().toISOString(),
      });
      await nextSession.setPostCommitHandoff(failedHandoff, { persist: false });
      return {
        nextSession,
        degradedSnapshot: null,
        handoff: failedHandoff,
        abortedByClose: false,
      };
    }
  }

  // Pure conflict case: keep committed revision untouched, expose explicit archived conflict & snapshot ref.
  const conflictHandoff = CreatorSessionPostCommitHandoffSchema.parse({
    status: "archived_conflict",
    oldBaseRev: pendingDraft.oldBaseRev,
    newBaseRev,
    committedRevision: input.committedRevision,
    replayedParamKeys: [],
    replayedStepCount: 0,
    conflicts: [...plan.conflicts],
    ...(archivedJournalFile ? { archivedJournalFile } : {}),
    reason: summarizeConflicts(plan.conflicts).slice(0, 500),
    recordedAt: new Date().toISOString(),
  });
  try {
    await nextSession.setPostCommitHandoff(conflictHandoff, { persist: true });
    if (!input.isStillActive()) {
      nextSession.close();
      return { nextSession: null, degradedSnapshot: null, handoff: null, abortedByClose: true };
    }
    return {
      nextSession,
      degradedSnapshot: null,
      handoff: conflictHandoff,
      abortedByClose: false,
    };
  } catch (err) {
    const persistError = err instanceof Error ? err : new Error(String(err));
    warn("[studio-host] failed to persist archived_conflict handoff metadata after commit", {
      projectId: input.projectId,
      committedRevision: input.committedRevision,
      oldBaseRev: pendingDraft.oldBaseRev,
      newBaseRev,
      error: persistError.message,
    });
    if (!input.isStillActive()) {
      nextSession.close();
      return { nextSession: null, degradedSnapshot: null, handoff: null, abortedByClose: true };
    }
    const degradedHandoff = CreatorSessionPostCommitHandoffSchema.parse({
      ...conflictHandoff,
      status: "reopen_failed",
      reason: `${conflictHandoff.reason}; journal persist failed: ${persistError.message}`.slice(0, 500),
    });
    await nextSession.setPostCommitHandoff(degradedHandoff, { persist: false });
    return {
      nextSession,
      degradedSnapshot: null,
      handoff: degradedHandoff,
      abortedByClose: false,
    };
  }
}
