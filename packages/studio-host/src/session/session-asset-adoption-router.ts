import path from "node:path";
import { randomUUID } from "node:crypto";
import {
  AssetsManifestSchema,
  PersistedEditableDocumentSchema,
  assertSafeRelativePosixPath,
  type AssetSlotEntry,
  type AssetsManifest,
  type BuiltArtifact,
  type DispatchEditCommandResponse,
  type EditableAssetSlotBinding,
  type PersistedEditableDocument,
} from "@pressmake/protocol";
import {
  AssetAdoptionError,
  ImageProbeError,
  LedgerConflictError,
  MAX_IMAGE_BYTES,
  createRestrictedWorkspaceOps,
  probeImageBytes,
  validateActorContractFile,
  type ActorContractFile,
  type ProbedImageInfo,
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
import { mergePersistedEditableDocumentForSave } from "./host-session-ops.js";

const RASTER_SLOT_KINDS = new Set(["sprite", "spritesheet", "background", "poster"]);
const DISGUISED_MARKUP_RE = /^(?:<!doctype\b|<svg\b|<\?xml\b|<html\b|<script\b|<iframe\b|javascript:|data:image\/svg\+xml|#!\/)/i;

export interface SessionAssetAdoptionOutcome extends TurnExecutionResult {
  readonly sessionAdoption?: DispatchEditCommandResponse & {
    readonly assetId: string;
    readonly adoptedPath: string;
    readonly contentHash: string;
    readonly previewDataUrl?: string;
    readonly mediaType?: string;
    readonly width?: number;
    readonly height?: number;
    readonly bytes?: number;
  };
}

export interface EligibleSessionSlotContext {
  readonly session: CreatorSession;
  readonly mediaContext: HostProjectMediaContext;
  readonly declaredSlot: EditableAssetSlotBinding;
  readonly documentRevision: number;
  readonly projectSessionEpoch: number;
}

export interface VerifiedRasterSlotTarget {
  readonly adoptedPath: string;
  readonly contentHash: string;
  readonly mediaType: ProbedImageInfo["mediaType"];
  readonly width: number;
  readonly height: number;
  readonly bytes: number;
}

export function decodeRasterSlotReference(dataUrl: string): {
  readonly bytes: Buffer;
  readonly mediaType: string;
} {
  const header = /^data:(image\/(?:png|jpeg|webp));base64,/i.exec(dataUrl);
  if (!header) throw new AssetAdoptionError("Expected a PNG, JPEG, or WebP reference image");
  const base64 = dataUrl.slice(header[0].length);
  if (base64.length % 4 !== 0 || !/^[a-z0-9+/]+={0,2}$/i.test(base64)) {
    throw new AssetAdoptionError("Invalid base64 reference image");
  }
  const bytes = Buffer.from(base64, "base64");
  if (bytes.length > MAX_IMAGE_BYTES) throw new AssetAdoptionError("Reference image exceeds the 16 MiB limit");
  return { bytes, mediaType: header[1]!.toLowerCase() };
}

function detectDisguisedMarkupPayload(bytes: Uint8Array): string | null {
  const sampleLen = Math.min(bytes.byteLength, 512);
  let start = 0;
  // Skip UTF-8 BOM and leading ASCII whitespace
  if (sampleLen >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) {
    start = 3;
  }
  while (start < sampleLen && (bytes[start] === 0x20 || bytes[start] === 0x09 || bytes[start] === 0x0a || bytes[start] === 0x0d)) {
    start += 1;
  }
  if (start >= sampleLen) return null;
  const prefix = Buffer.from(bytes.subarray(start, sampleLen)).toString("utf8");
  const match = DISGUISED_MARKUP_RE.exec(prefix);
  return match ? match[0] : null;
}

function assertActiveSessionBinding(
  host: StudioHostOpsContext,
  ctx: OpenProjectSession,
  eligible: EligibleSessionSlotContext,
): void {
  host.assertNotClosing(ctx);
  if (eligible.session.isClosed()) {
    throw new LedgerConflictError("CreatorSession closed before asset adoption could complete");
  }
  const activeSession = host.getCreatorSession?.();
  if (activeSession !== eligible.session) {
    throw new LedgerConflictError("Active project session changed during asset adoption");
  }
  const snap = eligible.session.getSnapshot();
  if (snap.projectId !== ctx.project.projectId || snap.projectSessionId !== ctx.projectSessionId) {
    throw new LedgerConflictError("CreatorSession identity mismatch during asset adoption");
  }
  if (eligible.mediaContext.projectId !== ctx.project.projectId) {
    throw new LedgerConflictError("Media context project mismatch during asset adoption");
  }
}

/**
 * Validates raw raster bytes against binary still-image rules (PNG/WebP/JPEG only; rejects
 * corrupted binaries, SVG/HTML/script disguises, animated images, oversized payloads, and
 * aspect-ratio contract violations declared on the target slot).
 */
export function validateRasterSlotCandidateBytes(params: {
  readonly slotId: string;
  readonly declaredSlot: Pick<EditableAssetSlotBinding, "kind">;
  readonly manifestSlot?: Pick<AssetSlotEntry, "kind" | "expectedWidth" | "expectedHeight" | "maxAspectDelta"> | null;
  readonly bytes: Buffer;
}): { readonly probed: ProbedImageInfo; readonly contentHash: string } {
  const { slotId, declaredSlot, manifestSlot, bytes } = params;
  if (declaredSlot.kind === "model3d") {
    throw new AssetAdoptionError(
      `Cannot adopt raster image candidate into 3D model slot "${slotId}"; use the GLB model replacement flow`,
    );
  }
  if (!RASTER_SLOT_KINDS.has(declaredSlot.kind)) {
    throw new AssetAdoptionError(
      `Cannot adopt raster image candidate into non-visual "${declaredSlot.kind}" slot "${slotId}"`,
    );
  }
  if (bytes.byteLength <= 0 || bytes.byteLength > MAX_IMAGE_BYTES) {
    throw new AssetAdoptionError(
      `Image file size (${bytes.byteLength}B) for slot "${slotId}" is outside allowed 1B..${MAX_IMAGE_BYTES}B limit`,
    );
  }
  const markupToken = detectDisguisedMarkupPayload(bytes);
  if (markupToken) {
    throw new AssetAdoptionError(
      `Rejected unsafe markup/script payload (${markupToken}) for raster slot "${slotId}"; only static PNG, WebP, or JPEG images are allowed`,
    );
  }

  let probed: ProbedImageInfo;
  try {
    probed = probeImageBytes(bytes, { stillOnly: true });
  } catch (err) {
    if (err instanceof ImageProbeError) {
      throw new AssetAdoptionError(`Invalid or corrupted image for slot "${slotId}": ${err.message}`);
    }
    throw err;
  }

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

  return { probed, contentHash: sha256Hex(bytes) };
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
  if (mediaContext.projectId !== snap.projectId) return null;
  const declaredSlot = snap.documentView.assetSlots.find((s) => s.slotId === slotId);
  if (!declaredSlot) return null;
  return { session, mediaContext, declaredSlot, documentRevision: snap.documentRevision, projectSessionEpoch: snap.projectSessionEpoch };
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

async function readPreviousEditableDocument(
  ctx: OpenProjectSession,
  baselineSourceRev: string,
): Promise<PersistedEditableDocument | null> {
  try {
    const raw = await createRestrictedWorkspaceOps(ctx.canonicalWorkspaceDir).readText(
      "src/editable-document.json",
    );
    const parsed = PersistedEditableDocumentSchema.safeParse(JSON.parse(raw));
    if (parsed.success) return parsed.data;
  } catch {
    // Fall through to sealed baseline
  }
  try {
    const raw = await ctx.store.readSourceFile(baselineSourceRev, "src/editable-document.json");
    if (raw) {
      const parsed = PersistedEditableDocumentSchema.safeParse(JSON.parse(raw));
      if (parsed.success) return parsed.data;
    }
  } catch {
    // No baseline editable document
  }
  return null;
}

async function buildVerifiedPreviewMeta(
  mediaContext: HostProjectMediaContext,
  declaredSlot: EditableAssetSlotBinding,
  adoptedPath: string,
  contentHash: string,
): Promise<{
  readonly previewDataUrl?: string;
  readonly mediaType?: string;
  readonly width?: number;
  readonly height?: number;
  readonly bytes?: number;
}> {
  if (!RASTER_SLOT_KINDS.has(declaredSlot.kind)) return {};
  try {
    const bytes = await mediaContext.readVerifiedSlotBytes(
      adoptedPath,
      contentHash,
      MAX_IMAGE_BYTES,
    );
    const probed = probeImageBytes(bytes, { stillOnly: true });
    return {
      previewDataUrl: `data:${probed.mediaType};base64,${bytes.toString("base64")}`,
      mediaType: probed.mediaType,
      width: probed.width,
      height: probed.height,
      bytes: probed.bytes,
    };
  } catch {
    return {};
  }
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
}): Promise<VerifiedRasterSlotTarget> {
  const { ctx, baselineSourceRev, slotId, declaredSlot, bytes } = params;
  const manifest = await readManifestFromBaselineOrWorkspace(ctx, baselineSourceRev);
  const manifestSlot = manifest?.slots.find((s) => s.slotId === slotId);
  const { probed, contentHash } = validateRasterSlotCandidateBytes({
    slotId,
    declaredSlot,
    ...(manifestSlot ? { manifestSlot } : {}),
    bytes,
  });

  const prevAdoptedPath = assertSafeRelativePosixPath(
    (manifestSlot?.adoptedPath ?? declaredSlot.adoptedPath).replace(/^\.?\//, ""),
  );
  const rawDestDir = path.posix.dirname(prevAdoptedPath);
  const destDir = rawDestDir === "assets" || rawDestDir.startsWith("assets/") ? rawDestDir : "assets";
  const nextAdoptedPath = assertSafeRelativePosixPath(
    `${destDir}/${slotId}-${contentHash.slice(0, 10)}${probed.extension}`,
  );
  return {
    adoptedPath: nextAdoptedPath,
    contentHash,
    mediaType: probed.mediaType,
    width: probed.width,
    height: probed.height,
    bytes: probed.bytes,
  };
}

/**
 * Preserves verifiable baseline bytes for undo even if a saved replacement overwrites the path.
 */
export async function stageBaselineSlotBytesForUndo(params: {
  readonly ctx: OpenProjectSession;
  readonly mediaContext: HostProjectMediaContext;
  readonly baselineSourceRev: string;
  readonly declaredSlot: EditableAssetSlotBinding;
  readonly signal?: AbortSignal;
}): Promise<boolean> {
  const { ctx, mediaContext, baselineSourceRev, declaredSlot, signal } = params;
  const safePrevPath = assertSafeRelativePosixPath(declaredSlot.adoptedPath.replace(/^\.?\//, ""));
  if (!safePrevPath.startsWith("assets/")) return false;
  const expectedHash = declaredSlot.adoptedHash.toLowerCase();
  let bytes: Buffer;
  try {
    bytes = await mediaContext.readVerifiedSlotBytes(safePrevPath, expectedHash);
  } catch {
    signal?.throwIfAborted();
    const source = await ctx.store.openSourceSnapshot(baselineSourceRev);
    const original = source.files.find((file) => file.path === safePrevPath);
    // Legacy placeholder slots may not have a file in the sealed source.
    if (!original) return false;
    const fromCas = await source.readFile(safePrevPath, 64 * 1024 * 1024);
    if (!fromCas || sha256Hex(fromCas) !== expectedHash) {
      throw new AssetAdoptionError(`Could not preserve verified undo bytes for slot "${declaredSlot.slotId}"`);
    }
    bytes = fromCas;
  }
  signal?.throwIfAborted();
  const manifest = await readManifestFromBaselineOrWorkspace(ctx, baselineSourceRev);
  const sealedSlot = manifest?.slots.find((slot) => slot.slotId === declaredSlot.slotId && slot.adoptedHash === expectedHash);
  const provenance: StagedSlotProvenance | undefined = sealedSlot?.provenance;
  let contract: ActorContractFile | null | undefined;
  if (declaredSlot.kind === "model3d" && await mediaContext.getStagedActorContract(safePrevPath, expectedHash) === undefined) {
    const source = await ctx.store.openSourceSnapshot(baselineSourceRev);
    const raw = await source.readFile(safePrevPath.replace(/\.glb$/i, ".actor.json"), 256 * 1024);
    contract = raw ? validateActorContractFile(JSON.parse(raw.toString("utf8"))) : null;
  }
  signal?.throwIfAborted();
  await mediaContext.stageVerifiedAssetBytes(safePrevPath, bytes, provenance, contract);
  return true;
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
  const { session, mediaContext, declaredSlot } = eligible;

  signal.throwIfAborted();
  assertActiveSessionBinding(host, ctx, eligible);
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

  const adopted = await adoptViaSession({
    ...adoptRequest,
    expectedDocumentRevision: adoptRequest.expectedDocumentRevision ?? eligible.documentRevision,
    projectSessionEpoch: adoptRequest.projectSessionEpoch ?? eligible.projectSessionEpoch,
  }, signal);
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

  const rollbackUncommittedSessionEdit = async (): Promise<void> => {
    if (!adopted.result.coalesced && !session.isClosed()) {
      await session.undoIfCurrent(adopted.result.operationId, adopted.snapshot.documentRevision).catch(() => {});
    }
  };

  const assertUnchangedBase = () => {
    signal.throwIfAborted();
    assertActiveSessionBinding(host, ctx, eligible);
    const postAdoptProj = ctx.ledger.getProject(ctx.project.projectId);
    if (
      !postAdoptProj ||
      postAdoptProj.pointers.previewRev !== expectedRevision ||
      postAdoptProj.pointers.casVersion !== expectedCasVersion
    ) {
      throw new LedgerConflictError(
        `Stale revision/CAS after asset adoption staging (expected rev=${expectedRevision}/cas=${expectedCasVersion}, current rev=${String(postAdoptProj?.pointers.previewRev)}/cas=${String(postAdoptProj?.pointers.casVersion)})`,
      );
    }
  };
  try {
    assertUnchangedBase();
  } catch (err) {
    await rollbackUncommittedSessionEdit();
    throw err;
  }

  if (!promoteToRevision) {
    const previewMeta = await buildVerifiedPreviewMeta(
      mediaContext,
      declaredSlot,
      adopted.adoptedPath,
      adopted.contentHash,
    );
    try {
      assertUnchangedBase();
    } catch (err) {
      await rollbackUncommittedSessionEdit();
      throw err;
    }
    return {
      attemptId: adopted.result.operationId,
      committed: false,
      keptRevision: expectedRevision,
      sessionAdoption: { ...adopted, ...previewMeta },
    };
  }

  let promotedTurn: TurnExecutionResult;
  let capturedDocRevision = adopted.snapshot.documentRevision;
  try {
    const previousEditableDoc = await readPreviousEditableDocument(ctx, baselineRev.sourceRev);
    const captured = await session.captureForPromotion(async ({ snapshot, configDraft, baseValues }) => {
      assertUnchangedBase();
      const slot = snapshot.documentView.assetSlots.find((entry) => entry.slotId === declaredSlot.slotId);
      if (slot?.adoptedHash !== adopted.contentHash || slot.adoptedPath !== adopted.adoptedPath) {
        throw new LedgerConflictError("The asset slot changed before the replacement could be saved");
      }
      const tuningPatch: Record<string, number | boolean> = {};
      for (const [key, value] of Object.entries(configDraft.values)) {
        if (baseValues[key] !== value) tuningPatch[key] = value;
      }
      const editableDocument = mergePersistedEditableDocumentForSave({
        documentView: snapshot.documentView,
        entityPatchOverlay: {},
        previousDoc: previousEditableDoc,
      });
      const { applyVerifiedAssets } = await preparePromotedAssetSlotSync({
        ctx,
        baselineSourceRev: baselineRev.sourceRev,
        slots: editableDocument.assetSlots ?? [],
        uiSkinDescriptors: editableDocument.uiSkinDescriptors,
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
