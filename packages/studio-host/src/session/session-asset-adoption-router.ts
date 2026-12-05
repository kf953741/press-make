import path from "node:path";
import { randomUUID } from "node:crypto";
import {
  AssetsManifestSchema,
  PersistedEditableDocumentSchema,
  assertSafeRelativePosixPath,
  type AssetsManifest,
  type BuiltArtifact,
  type DispatchEditCommandResponse,
  type EditableAssetSlotBinding,
} from "@pressmake/protocol";
import {
  AssetAdoptionError,
  LedgerConflictError,
  createRestrictedWorkspaceOps,
  probeImageBytes,
  type TurnExecutionResult,
} from "@pressmake/core";
import { sha256Hex } from "@pressmake/protocol/node";
import type { OpenProjectSession, StudioHostOpsContext } from "../host/types.js";
import type { AdoptVerifiedAssetToSessionRequest } from "../rpc.js";
import type { CreatorSession } from "./creator-session.js";
import {
  preparePromotedAssetSlotSync,
  type HostProjectMediaContext,
  type StagedSlotProvenance,
} from "./host-asset-adoption.js";

export interface SessionAssetAdoptionOutcome extends TurnExecutionResult {
  readonly sessionAdoption?: DispatchEditCommandResponse & {
    readonly assetId: string;
    readonly adoptedPath: string;
    readonly contentHash: string;
  };
}

export interface EligibleSessionSlotContext {
  readonly session: CreatorSession;
  readonly mediaContext: HostProjectMediaContext;
  readonly declaredSlot: EditableAssetSlotBinding;
}

/**
 * Determines whether an asset adoption request can be routed through the active
 * `CreatorSession` verified command stack (`adoptVerifiedAssetToSession` -> undoable
 * `EditCommand` -> `promoteToRevision` CAS sealing). Undeclared slots, legacy projects
 * without an open `CreatorSession`, or pre-v1 projects fall back cleanly to legacy paths.
 */
export function resolveEligibleSessionAssetSlot(
  host: StudioHostOpsContext,
  slotId: string,
  expectedRevision: number,
): EligibleSessionSlotContext | null {
  if (expectedRevision <= 0) return null;
  const session = host.getCreatorSession?.();
  if (!session || session.isClosed()) return null;
  const mediaContext = host.getMediaContext?.();
  if (!mediaContext) return null;
  const snap = session.getSnapshot();
  const declaredSlot = snap.documentView.assetSlots.find((s) => s.slotId === slotId);
  if (!declaredSlot) return null;
  return { session, mediaContext, declaredSlot };
}

async function readManifestFromBaselineOrWorkspace(
  ctx: OpenProjectSession,
  baselineSourceRev: string,
): Promise<AssetsManifest | null> {
  try {
    const raw = await ctx.store.readSourceFile(baselineSourceRev, "src/assets.manifest.json");
    if (raw) {
      const parsed = AssetsManifestSchema.safeParse(JSON.parse(raw));
      if (parsed.success) return parsed.data;
    }
  } catch {
    // Fall through to workspace manifest read
  }
  try {
    const raw = await createRestrictedWorkspaceOps(ctx.canonicalWorkspaceDir).readText(
      "src/assets.manifest.json",
    );
    const parsed = AssetsManifestSchema.safeParse(JSON.parse(raw));
    if (parsed.success) return parsed.data;
  } catch {
    // No readable manifest
  }
  return null;
}

/**
 * Validates raster dimensions & aspect ratio against `src/assets.manifest.json`
 * (matching `adoptCandidateIntoSlot`) and computes the hash-suffixed destination path
 * derived strictly from real decoded binary format.
 */
export async function prepareVerifiedRasterSlotTarget(params: {
  readonly ctx: OpenProjectSession;
  readonly baselineSourceRev: string;
  readonly slotId: string;
  readonly declaredSlot: EditableAssetSlotBinding;
  readonly bytes: Buffer;
}): Promise<{ readonly adoptedPath: string; readonly contentHash: string }> {
  const { ctx, baselineSourceRev, slotId, declaredSlot, bytes } = params;
  if (declaredSlot.kind === "model3d") {
    throw new AssetAdoptionError(
      `Cannot adopt raster image candidate into 3D model slot "${slotId}"; use the GLB model replacement flow`,
    );
  }
  const probed = probeImageBytes(bytes);
  const manifest = await readManifestFromBaselineOrWorkspace(ctx, baselineSourceRev);
  const manifestSlot = manifest?.slots.find((s) => s.slotId === slotId);
  const isFullBleedArtwork = (manifestSlot?.kind ?? declaredSlot.kind) === "poster";

  if (manifestSlot?.expectedWidth && manifestSlot?.expectedHeight) {
    const expectedRatio = manifestSlot.expectedWidth / manifestSlot.expectedHeight;
    const actualRatio = probed.width / probed.height;
    const delta = Math.abs(actualRatio - expectedRatio) / expectedRatio;
    if (isFullBleedArtwork) {
      if (actualRatio < 0.4 || actualRatio > 2.6) {
        throw new AssetAdoptionError(
          `Decoded candidate aspect ratio (${probed.width}x${probed.height}=${actualRatio.toFixed(3)}) is too extreme for ${manifestSlot.kind} slot "${slotId}"`,
        );
      }
    } else if (delta > manifestSlot.maxAspectDelta) {
      throw new AssetAdoptionError(
        `Decoded candidate aspect ratio (${probed.width}x${probed.height}=${actualRatio.toFixed(3)}) deviates from slot "${slotId}" (${expectedRatio.toFixed(3)}) by ${(delta * 100).toFixed(1)}% > ${(manifestSlot.maxAspectDelta * 100).toFixed(1)}%`,
      );
    }
  }

  const contentHash = sha256Hex(bytes);
  const prevAdoptedPath = assertSafeRelativePosixPath(
    (manifestSlot?.adoptedPath ?? declaredSlot.adoptedPath).replace(/^\.?\//, ""),
  );
  const destDir = path.posix.dirname(prevAdoptedPath);
  const nextAdoptedPath = assertSafeRelativePosixPath(
    destDir === "."
      ? `${slotId}-${contentHash.slice(0, 10)}${probed.extension}`
      : `${destDir}/${slotId}-${contentHash.slice(0, 10)}${probed.extension}`,
  );
  return { adoptedPath: nextAdoptedPath, contentHash };
}

/**
 * Best-effort stages the baseline slot's real bytes into `.pressmake/staged-assets/<hash>/<path>`
 * prior to replacing it so `CreatorSession.undo()` can always verify and restore the previous asset
 * even after the workspace file is overwritten on disk.
 */
export async function stageBaselineSlotBytesForUndo(params: {
  readonly ctx: OpenProjectSession;
  readonly mediaContext: HostProjectMediaContext;
  readonly baselineSourceRev: string;
  readonly declaredSlot: EditableAssetSlotBinding;
  readonly signal?: AbortSignal;
}): Promise<void> {
  const { ctx, mediaContext, baselineSourceRev, declaredSlot, signal } = params;
  const safePrevPath = assertSafeRelativePosixPath(declaredSlot.adoptedPath.replace(/^\.?\//, ""));
  if (!safePrevPath.startsWith("assets/")) return;
  const expectedHash = declaredSlot.adoptedHash.toLowerCase();
  try {
    let bytes: Buffer | null = null;
    try {
      bytes = await mediaContext.readVerifiedSlotBytes(safePrevPath, expectedHash);
    } catch {
      const source = await ctx.store.openSourceSnapshot(baselineSourceRev);
      const fromCas = await source.readFile(safePrevPath, 64 * 1024 * 1024).catch(() => null);
      if (fromCas && sha256Hex(fromCas) === expectedHash) {
        bytes = fromCas;
      }
    }
    signal?.throwIfAborted();
    if (!bytes) return;
    const manifest = await readManifestFromBaselineOrWorkspace(ctx, baselineSourceRev);
    const manifestSlot = manifest?.slots.find((s) => s.slotId === declaredSlot.slotId);
    const provenance: StagedSlotProvenance | undefined = manifestSlot?.provenance
      ? {
          source: manifestSlot.provenance.source,
          ...(manifestSlot.provenance.license ? { license: manifestSlot.provenance.license } : {}),
          ...(manifestSlot.provenance.provider ? { provider: manifestSlot.provenance.provider } : {}),
          ...(manifestSlot.provenance.model ? { model: manifestSlot.provenance.model } : {}),
          ...(manifestSlot.provenance.prompt ? { prompt: manifestSlot.provenance.prompt } : {}),
        }
      : undefined;
    await mediaContext.stageVerifiedAssetBytes(safePrevPath, bytes, provenance);
  } catch (err) {
    if (err instanceof Error && err.name === "AbortError") throw err;
    // Best-effort only for legacy placeholder slots that do not yet have real bytes on disk.
  }
}

/**
 * Executes verified asset adoption through `adoptVerifiedAssetToSessionOp` (undoable `EditCommand`
 * + real file byte/format/GLB verification + staged CAS payload) and optionally promotes the
 * verified `CreatorSession` document into a sealed CAS revision using the exact same pipeline as
 * `createCreatorCheckpoint({ promoteToRevision: true })`.
 */
export async function adoptAndPromoteViaCreatorSessionOp(params: {
  readonly host: StudioHostOpsContext;
  readonly ctx: OpenProjectSession;
  readonly eligible: EligibleSessionSlotContext;
  readonly expectedRevision: number;
  readonly expectedCasVersion: number;
  readonly turnToken: string | undefined;
  readonly abortController: AbortController;
  readonly adoptRequest: AdoptVerifiedAssetToSessionRequest;
  readonly adoptViaSession: (
    req: AdoptVerifiedAssetToSessionRequest,
    signal?: AbortSignal,
  ) => Promise<
    DispatchEditCommandResponse & {
      readonly assetId: string;
      readonly adoptedPath: string;
      readonly contentHash: string;
    }
  >;
  readonly commandId?: string;
  readonly promoteToRevision?: boolean;
  readonly label?: string;
  readonly verifyCandidateArtifact?: (artifact: BuiltArtifact, adoptedPath: string, contentHash: string) => void;
}): Promise<SessionAssetAdoptionOutcome> {
  const {
    host,
    ctx,
    eligible,
    expectedRevision,
    expectedCasVersion,
    turnToken,
    abortController,
    adoptRequest,
    adoptViaSession,
    promoteToRevision = true,
    verifyCandidateArtifact,
  } = params;
  const { signal } = abortController;
  const { session, mediaContext } = eligible;

  const proj = ctx.ledger.getProject(ctx.project.projectId);
  if (!proj) throw new Error("Project missing from ledger");
  if (
    proj.pointers.previewRev !== expectedRevision ||
    proj.pointers.casVersion !== expectedCasVersion
  ) {
    throw new LedgerConflictError(
      `Stale revision/CAS before asset adoption (expected rev=${expectedRevision}/cas=${expectedCasVersion}, current rev=${String(proj.pointers.previewRev)}/cas=${proj.pointers.casVersion})`,
    );
  }
  const baselineRev = ctx.ledger.getRevision(ctx.project.projectId, expectedRevision);
  if (!baselineRev) {
    throw new Error(`Cannot resolve baseline revision v${expectedRevision} for verified asset adoption`);
  }

  signal.throwIfAborted();

  const adopted = await adoptViaSession(adoptRequest, signal);
  if (adopted.result.status !== "accepted") {
    return {
      attemptId: adopted.result.operationId,
      committed: false,
      keptRevision: expectedRevision,
      ...(adopted.result.rejectionCode ? { errorCode: adopted.result.rejectionCode } : {}),
      ...(adopted.result.reason ? { errorMessage: adopted.result.reason } : {}),
      sessionAdoption: adopted,
    };
  }

  if (!promoteToRevision) {
    return {
      attemptId: adopted.result.operationId,
      committed: false,
      keptRevision: expectedRevision,
      sessionAdoption: adopted,
    };
  }

  const rollbackUncommittedSessionEdit = async (): Promise<void> => {
    if (!adopted.result.coalesced && !session.isClosed()) {
      await session.undoIfCurrent(adopted.result.operationId, adopted.snapshot.documentRevision).catch(() => {});
    }
  };

  let promotedTurn: TurnExecutionResult;
  let capturedDocRevision = adopted.snapshot.documentRevision;
  try {
    const captured = await session.captureForPromotion(async ({ snapshot, configDraft, baseValues }) => {
      host.assertNotClosing(ctx);
      signal.throwIfAborted();
      const tuningPatch: Record<string, number | boolean> = {};
      for (const [key, value] of Object.entries(configDraft.values)) {
        if (baseValues[key] !== value) tuningPatch[key] = value;
      }
      const editableDocument = PersistedEditableDocumentSchema.parse({
        schemaVersion: 1,
        ...(snapshot.documentView.cameraEntityId ? { cameraEntityId: snapshot.documentView.cameraEntityId } : {}),
        ...(snapshot.documentView.artRecipeId ? { artRecipeId: snapshot.documentView.artRecipeId } : {}),
        entities: snapshot.documentView.entities,
        assetSlots: snapshot.documentView.assetSlots,
        entityPatchOverlay: {},
      });
      const { applyVerifiedAssets } = await preparePromotedAssetSlotSync({
        ctx,
        baselineSourceRev: baselineRev.sourceRev,
        slots: editableDocument.assetSlots ?? [],
        mediaContext,
      });
      return {
        snapshot,
        turn: host.runOrchestratedTurn({
          ctx,
          kind: "tune_apply",
          turnToken,
          abortController,
          creatorPromotion: { session, documentRevision: snapshot.documentRevision },
          ...(applyVerifiedAssets ? { applyReadyDirectorArtwork: applyVerifiedAssets } : {}),
          ...(verifyCandidateArtifact
            ? {
                verifyCandidateArtifact: (artifact: BuiltArtifact) =>
                  verifyCandidateArtifact(artifact, adopted.adoptedPath, adopted.contentHash),
              }
            : {}),
          command: {
            commandId: params.commandId ?? `studio-adopt-${randomUUID().slice(0, 8)}`,
            projectId: ctx.project.projectId,
            expectedRevision,
            expectedCasVersion,
            workerEpoch: proj.pointers.workerEpoch,
            kind: "tune_apply",
            tuningPatch,
            editableDocument,
            createdAt: new Date().toISOString(),
            expiresAt: new Date(Date.now() + 30 * 60_000).toISOString(),
          },
        }),
      };
    });
    capturedDocRevision = captured.snapshot.documentRevision;
    promotedTurn = await captured.turn;
  } catch (err) {
    await rollbackUncommittedSessionEdit();
    throw err;
  }

  if (!promotedTurn.committed || !promotedTurn.revision) {
    await rollbackUncommittedSessionEdit();
    return { ...promotedTurn, sessionAdoption: { ...adopted, snapshot: session.getSnapshot() } };
  }

  const activeSession = host.getCreatorSession?.();
  const sameSession = activeSession && !activeSession.isClosed() &&
    activeSession.getSnapshot().projectSessionId === ctx.projectSessionId;
  if (sameSession) {
    await activeSession
      .appendCheckpointRecord({
        checkpointId: `chk-v${promotedTurn.revision.revision}-${randomUUID().slice(0, 8)}`,
        projectId: ctx.project.projectId,
        documentRevision: capturedDocRevision,
        sourceRev: promotedTurn.revision.sourceRev,
        committedRevision: promotedTurn.revision.revision,
        ...(params.label ? { label: params.label } : {}),
        createdAt: new Date().toISOString(),
      })
      .catch(() => {});
  }

  return {
    ...promotedTurn,
    sessionAdoption: { ...adopted, snapshot: sameSession
      ? activeSession.getSnapshot()
      : adopted.snapshot },
  };
}
