import { mkdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { randomUUID } from "node:crypto";
import {
  AssetsManifestSchema,
  AssetProvenanceSchema,
  assertSafeRelativePosixPath,
  isValidSha256Hex,
  type AssetsManifest,
  type AssetProvenance,
  type EditableAssetSlotBinding,
  type MediaJobKind,
  type PersistedEditableDocument,
} from "@pressmake/protocol";
import { sha256Hex } from "@pressmake/protocol/node";
import {
  MediaJobJournal,
  assertNoSymlinkPath,
  createRestrictedWorkspaceOps,
  probeImageBytes,
  readUiSkinBundleBinding,
  readRegularFileBounded,
  renameWithWindowsRetry,
  upsertCreditsMarkdown,
  validateActorContractFile,
  type ActorContractFile,
} from "@pressmake/core";
import type { OpenProjectSession } from "../host/types.js";
import {
  CreatorSession,
  createMediaJobAndIntakeAssetVerifier,
  type CreatorSessionOpenOptions,
  type VerifiedAssetAdoptionVerifier,
  type VerifiedAssetIntakeRecord,
} from "./creator-session.js";

const MAX_STAGED_ASSET_BYTES = 64 * 1024 * 1024;
const MAX_ACTOR_CONTRACT_BYTES = 256 * 1024;

function boundActorContract(raw: unknown, modelPath: string, hash: string): ActorContractFile {
  const contract = validateActorContractFile(raw);
  if (contract.sourceGlbPath !== modelPath || contract.sourceGlbSha256.toLowerCase() !== hash.toLowerCase()) {
    throw new Error("角色资料与模型文件不匹配");
  }
  return contract;
}

export type StagedSlotProvenance = Readonly<Pick<AssetProvenance, "source"> &
  Partial<Pick<AssetProvenance, "license" | "provider" | "model" | "prompt">>>;

export interface HostProjectMediaContextOptions {
  /**
   * Optional shared global `media-jobs.sqlite` path injected by the desktop host.
   * All media job reads/writes stay scoped by `projectId`. When omitted (standalone CLI/tests),
   * falls back to `<project>/.pressmake/media-jobs.sqlite`.
   */
  readonly mediaJobsDbPath?: string;
}

export interface HostProjectMediaContext {
  readonly projectId: string;
  readonly mediaJobsDbPath: string;
  readonly mediaJobJournal: MediaJobJournal;
  readonly verifiedIntakeRegistry: Map<string, VerifiedAssetIntakeRecord>;
  readonly stagingAssetRootDir: string;
  readonly assetAdoptionVerifier: VerifiedAssetAdoptionVerifier;
  stageVerifiedAssetBytes(
    adoptedPath: string,
    bytes: Buffer,
    provenance?: StagedSlotProvenance,
    actorContract?: ActorContractFile | null,
  ): Promise<{ readonly safePath: string; readonly contentHash: string; readonly stagedFilePath: string }>;
  readVerifiedSlotBytes(
    adoptedPath: string,
    contentHash: string,
    maxBytes?: number,
  ): Promise<Buffer>;
  getStagedProvenance(adoptedPath: string, contentHash: string): Promise<StagedSlotProvenance | undefined>;
  getStagedActorContract(adoptedPath: string, contentHash: string): Promise<ActorContractFile | null | undefined>;
  registerIntakeRecord(record: VerifiedAssetIntakeRecord): void;
  recordCompletedMediaJob(params: {
    readonly kind: MediaJobKind;
    readonly providerId: string;
    readonly providerAccountId?: string;
    readonly model: string;
    readonly idempotencyKey: string;
    readonly requestFingerprint: string;
    readonly contentHash: string;
    readonly mediaType: string;
    readonly localPath?: string;
    readonly outputPath?: string;
    readonly costUsd?: number;
  }): string;
  close(): void;
}

export function createHostProjectMediaContext(
  ctx: Pick<OpenProjectSession, "project" | "metaDir" | "canonicalWorkspaceDir">,
  options?: HostProjectMediaContextOptions,
): HostProjectMediaContext {
  const projectId = ctx.project.projectId;
  const configuredDbPath = options?.mediaJobsDbPath?.trim();
  const mediaJobsDbPath = configuredDbPath
    ? path.resolve(configuredDbPath)
    : path.join(ctx.metaDir, "media-jobs.sqlite");
  const mediaJobJournal = new MediaJobJournal(mediaJobsDbPath);
  const verifiedIntakeRegistry = new Map<string, VerifiedAssetIntakeRecord>();
  const stagingAssetRootDir = path.join(ctx.metaDir, "staged-assets");
  const assetAdoptionVerifier = createMediaJobAndIntakeAssetVerifier({
    projectId,
    mediaJobJournal,
    verifiedIntakeRegistry,
    assetRootDir: ctx.canonicalWorkspaceDir,
    stagingAssetRootDir,
  });

  const provenanceFile = (safePath: string, hash: string): string =>
    path.join(stagingAssetRootDir, "provenance", `${sha256Hex(JSON.stringify([hash.toLowerCase(), safePath]))}.json`);
  const stagedContractPath = (safePath: string, hash: string): string =>
    `actor-contracts/${sha256Hex(JSON.stringify([hash.toLowerCase(), safePath]))}.json`;

  return {
    projectId,
    mediaJobsDbPath: mediaJobJournal.dbPath,
    mediaJobJournal,
    verifiedIntakeRegistry,
    stagingAssetRootDir,
    assetAdoptionVerifier,
    async stageVerifiedAssetBytes(adoptedPath, bytes, provenance, actorContract) {
      if (bytes.byteLength <= 0 || bytes.byteLength > MAX_STAGED_ASSET_BYTES) {
        throw new Error(`Asset size (${bytes.byteLength}B) exceeds allowed limit`);
      }
      const safePath = assertSafeRelativePosixPath(adoptedPath.replace(/^\.\//, ""));
      if (!safePath.startsWith("assets/")) throw new Error("Asset slot destinations must be under assets/");
      const contentHash = sha256Hex(bytes);
      if (actorContract !== undefined) {
        if (!/\.glb$/i.test(safePath)) throw new Error("Actor contracts require a GLB asset");
        if (actorContract) boundActorContract(actorContract, safePath, contentHash);
      }
      const destFile = path.join(stagingAssetRootDir, contentHash, safePath);
      const destDir = path.dirname(destFile);
      await assertNoSymlinkPath(destDir, { leaf: "directory", allowMissing: true });
      await mkdir(destDir, { recursive: true });
      await assertNoSymlinkPath(destDir, { leaf: "directory" });
      await assertNoSymlinkPath(destFile, { leaf: "file", allowMissing: true });
      const tmpFile = path.join(destDir, `.tmp-${randomUUID().slice(0, 8)}`);
      try {
        await writeFile(tmpFile, bytes, { flag: "wx" });
        await renameWithWindowsRetry(tmpFile, destFile);
      } catch (err) {
        await rm(tmpFile, { force: true }).catch(() => {});
        throw err;
      }
      if (provenance) {
        const file = provenanceFile(safePath, contentHash);
        const directory = path.dirname(file);
        await assertNoSymlinkPath(directory, { leaf: "directory", allowMissing: true });
        await mkdir(directory, { recursive: true });
        await assertNoSymlinkPath(file, { leaf: "file", allowMissing: true });
        const temporary = path.join(directory, `.tmp-${randomUUID()}`);
        try {
          const metadata = AssetProvenanceSchema.parse({ ...provenance, license: provenance.license ?? "Unspecified" });
          await writeFile(temporary, JSON.stringify(metadata), { flag: "wx" });
          await renameWithWindowsRetry(temporary, file);
        } finally {
          await rm(temporary, { force: true }).catch(() => {});
        }
      }
      if (actorContract !== undefined) {
        await createRestrictedWorkspaceOps(stagingAssetRootDir).writeBytes(
          stagedContractPath(safePath, contentHash),
          Buffer.from(`${JSON.stringify(actorContract, null, 2)}\n`),
          { maxFileBytes: MAX_ACTOR_CONTRACT_BYTES },
        );
      }
      return { safePath, contentHash, stagedFilePath: destFile };
    },
    async readVerifiedSlotBytes(adoptedPath, contentHash, maxBytes = MAX_STAGED_ASSET_BYTES) {
      const safePath = assertSafeRelativePosixPath(adoptedPath.replace(/^\.\//, ""));
      const normalizedHash = contentHash.toLowerCase();
      if (!isValidSha256Hex(normalizedHash)) throw new Error("Invalid asset SHA-256");
      const candidates = [
        path.join(stagingAssetRootDir, normalizedHash, safePath),
        path.join(ctx.canonicalWorkspaceDir, safePath),
      ];
      let lastError = "Asset file not found";
      for (const candidatePath of candidates) {
        try {
          await assertNoSymlinkPath(candidatePath, { leaf: "file" });
          const buf = await readRegularFileBounded(candidatePath, maxBytes);
          const actual = sha256Hex(buf);
          if (actual === normalizedHash) return buf;
          lastError = `SHA-256 mismatch for "${safePath}" (expected ${normalizedHash}, got ${actual})`;
        } catch (err) {
          lastError = err instanceof Error ? err.message : String(err);
        }
      }
      throw new Error(`Verified asset "${safePath}" (${normalizedHash.slice(0, 12)}) unavailable: ${lastError}`);
    },
    async getStagedProvenance(adoptedPath, contentHash) {
      const safePath = assertSafeRelativePosixPath(adoptedPath.replace(/^\.\//, ""));
      try {
        const raw = await readRegularFileBounded(provenanceFile(safePath, contentHash), 16 * 1024);
        return AssetProvenanceSchema.parse(JSON.parse(raw.toString("utf8")));
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
        throw error;
      }
    },
    async getStagedActorContract(adoptedPath, contentHash) {
      const safePath = assertSafeRelativePosixPath(adoptedPath.replace(/^\.\//, ""));
      try {
        const bytes = await createRestrictedWorkspaceOps(stagingAssetRootDir)
          .readBytes(stagedContractPath(safePath, contentHash), { maxFileBytes: MAX_ACTOR_CONTRACT_BYTES });
        const raw: unknown = JSON.parse(bytes.toString("utf8"));
        return raw === null ? null : boundActorContract(raw, safePath, contentHash);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
        throw error;
      }
    },
    registerIntakeRecord(record) {
      verifiedIntakeRegistry.set(record.assetId, {
        ...record,
        contentHash: record.contentHash.toLowerCase(),
      });
    },
    recordCompletedMediaJob(params) {
      const claimed = mediaJobJournal.claimSubmission({
        projectId,
        kind: params.kind,
        providerId: params.providerId,
        providerAccountId: params.providerAccountId ?? "default",
        model: params.model,
        idempotencyKey: params.idempotencyKey,
        requestFingerprint: params.requestFingerprint.toLowerCase(),
        ...(params.outputPath ? { collectionOptions: { outputPath: params.outputPath } } : {}),
      });
      if (claimed.job.status === "completed") {
        return claimed.job.jobId;
      }
      const completed = mediaJobJournal.recordCompleted(claimed.job.jobId, {
        contentHash: params.contentHash.toLowerCase(),
        mediaType: params.mediaType,
        ...(params.localPath ? { localPath: params.localPath } : {}),
        ...(params.costUsd !== undefined ? { costUsd: params.costUsd } : {}),
      });
      return completed.jobId;
    },
    close() {
      verifiedIntakeRegistry.clear();
      if (mediaJobJournal.isOpen()) {
        mediaJobJournal.close();
      }
    },
  };
}

export async function openHostCreatorSession(
  params: Omit<CreatorSessionOpenOptions, "assetAdoptionVerifier"> & {
    readonly mediaContext: HostProjectMediaContext | null;
  },
): Promise<CreatorSession> {
  const { mediaContext, ...openOpts } = params;
  return CreatorSession.open({
    ...openOpts,
    ...(mediaContext ? { assetAdoptionVerifier: mediaContext.assetAdoptionVerifier } : {}),
  });
}

async function applyVerifiedAssetSlotsToWorkspaceDir(
  workDir: string,
  stagedUpdates: readonly {
    readonly slot: EditableAssetSlotBinding;
    readonly safePath: string;
    readonly bytes: Buffer;
    readonly provenance?: StagedSlotProvenance;
    readonly actorContract?: ActorContractFile | null;
  }[],
): Promise<void> {
  if (stagedUpdates.length === 0) return;
  const ops = createRestrictedWorkspaceOps(workDir);
  for (const update of stagedUpdates) {
    await ops.writeBytes(update.safePath, update.bytes, { maxFileBytes: MAX_STAGED_ASSET_BYTES });
    if (update.slot.kind === "model3d" && update.actorContract !== undefined) {
      const contractPath = update.safePath.replace(/\.glb$/i, ".actor.json");
      if (contractPath === update.safePath) throw new Error("Actor contracts require a GLB asset");
      let previous: Buffer | undefined;
      try {
        previous = await ops.readBytes(contractPath, { maxFileBytes: MAX_ACTOR_CONTRACT_BYTES });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
      if (previous && validateActorContractFile(JSON.parse(previous.toString("utf8"))).sourceGlbPath !== update.safePath) {
        throw new Error("对应的角色资料文件已被其他模型使用");
      }
      if (update.actorContract) {
        await ops.writeText(contractPath, `${JSON.stringify(update.actorContract, null, 2)}\n`);
      } else if (previous) {
        await ops.deleteFile(contractPath, sha256Hex(previous));
      }
    }
  }
  let manifestText: string | null = null;
  try {
    manifestText = await ops.readText("src/assets.manifest.json");
  } catch {
    return;
  }
  const parsed = AssetsManifestSchema.safeParse(JSON.parse(manifestText));
  if (!parsed.success) return;
  const bySlotId = new Map(stagedUpdates.map((u) => [u.slot.slotId, u]));
  const pathReplacements: Array<{ prevPath: string; nextPath: string }> = [];
  const modelCredits: Array<{ targetPath: string; sha256: string; license: string }> = [];
  const updatedSlots: AssetsManifest["slots"] = parsed.data.slots.map((existing) => {
    const update = bySlotId.get(existing.slotId);
    if (!update) return existing;
    const prevPath = existing.adoptedPath.replace(/^\.?\//, "");
    if (prevPath && prevPath !== update.safePath) {
      pathReplacements.push({ prevPath, nextPath: update.safePath });
    }
    const nextProvenance = update.provenance
      ? {
          source: update.provenance.source,
          license: update.provenance.license ?? "Unspecified",
          ...(update.provenance.provider ? { provider: update.provenance.provider } : {}),
          ...(update.provenance.model ? { model: update.provenance.model } : {}),
          ...(update.provenance.prompt ? { prompt: update.provenance.prompt } : {}),
        }
      : existing.provenance;
    let posterDims: { expectedWidth: number; expectedHeight: number } | undefined;
    if (existing.kind === "poster") {
      try {
        const probed = probeImageBytes(update.bytes);
        posterDims = { expectedWidth: probed.width, expectedHeight: probed.height };
      } catch {
        // Keep existing dimensions if bytes are non-raster
      }
    }
    if (existing.kind === "model3d" && nextProvenance.source === "user-upload") {
      modelCredits.push({
        targetPath: update.safePath,
        sha256: update.slot.adoptedHash.toLowerCase(),
        license: nextProvenance.license,
      });
    }
    return {
      ...existing,
      ...(posterDims ?? {}),
      adoptedPath: update.safePath,
      adoptedHash: update.slot.adoptedHash.toLowerCase(),
      provenance: nextProvenance,
    };
  });
  await ops.writeText(
    "src/assets.manifest.json",
    `${JSON.stringify({ ...parsed.data, slots: updatedSlots }, null, 2)}\n`,
  );

  if (pathReplacements.length > 0) {
    const files = await ops.listFiles();
    for (const relPath of files) {
      if (relPath === "src/assets.manifest.json" || relPath === "src/editable-document.json") continue;
      if (relPath !== "index.html" && !relPath.startsWith("src/")) continue;
      if (!/\.(?:html|css|js|mjs|ts|tsx|jsx|json)$/i.test(relPath)) continue;
      const st = await ops.statFile(relPath).catch(() => null);
      if (!st || st.bytes <= 0 || st.bytes > 2 * 1024 * 1024) continue;
      const original = await ops.readText(relPath);
      let updated = original;
      for (const { prevPath, nextPath } of pathReplacements) {
        if (updated.includes(prevPath)) {
          updated = updated.replaceAll(prevPath, nextPath);
        }
      }
      if (updated !== original) {
        await ops.writeText(relPath, updated);
      }
    }
  }

  for (const credit of modelCredits) {
    let credits: string | null = null;
    try {
      credits = await ops.readText("CREDITS.md");
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
    }
    await ops.writeBytes(
      "CREDITS.md",
      Buffer.from(
        upsertCreditsMarkdown(credits, {
          targetPath: credit.targetPath,
          sourceId: `local-model:${credit.sha256.slice(0, 12)}`,
          attribution: { license: credit.license },
        }),
      ),
      { maxFileBytes: 2 * 1024 * 1024 },
    );
  }
}

/**
 * Verifies every declared asset slot binding prior to `promoteToRevision`:
 * - Slots matching `baselineSourceRev` (or untouched legacy placeholder manifests) require no copy.
 * - Slots updated through `CreatorSession.dispatchVerifiedAssetAdoption` are re-verified byte-for-byte
 *   against disk/staging SHA-256 and returned as an `applyVerifiedAssets(workDir)` callback so the
 *   orchestrator seals the exact verified asset bytes, `src/assets.manifest.json`, and
 *   `src/editable-document.json` atomically into the new CAS revision.
 */
export async function preparePromotedAssetSlotSync(params: {
  readonly ctx: Pick<OpenProjectSession, "store">;
  readonly baselineSourceRev: string;
  readonly slots: readonly EditableAssetSlotBinding[];
  readonly uiSkinDescriptors?: PersistedEditableDocument["uiSkinDescriptors"];
  readonly mediaContext: HostProjectMediaContext | null;
}): Promise<{ readonly applyVerifiedAssets?: (workDir: string) => Promise<void> }> {
  if (params.slots.length === 0 && !params.uiSkinDescriptors) return {};
  const source = await params.ctx.store.openSourceSnapshot(params.baselineSourceRev);
  const byPath = new Map(source.files.map((file) => [file.path, file.sha256Hex]));
  const legacyRaw = await params.ctx.store.readSourceFile(params.baselineSourceRev, "src/assets.manifest.json");
  const legacyManifest = legacyRaw ? AssetsManifestSchema.safeParse(JSON.parse(legacyRaw)) : null;
  const legacySlots = new Map(
    legacyManifest?.success ? legacyManifest.data.slots.map((slot) => [slot.slotId, slot]) : [],
  );

  const stagedUpdates: Array<{
    readonly slot: EditableAssetSlotBinding;
    readonly safePath: string;
    readonly bytes: Buffer;
    readonly provenance?: StagedSlotProvenance;
    readonly actorContract?: ActorContractFile | null;
  }> = [];

  for (const slot of params.slots) {
    const safePath = assertSafeRelativePosixPath(slot.adoptedPath.replace(/^\.\//, ""));
    const legacy = legacySlots.get(slot.slotId);
    const isCurrentBinding = legacy?.kind === slot.kind &&
      legacy.adoptedPath.replace(/^\.\//, "") === safePath &&
      legacy.adoptedHash.toLowerCase() === slot.adoptedHash.toLowerCase();
    const isInSealedSource = byPath.get(safePath) === slot.adoptedHash.toLowerCase();
    if (isCurrentBinding || (!legacy && isInSealedSource)) continue;

    if (!params.mediaContext) {
      throw new Error(`Checkpoint asset "${slot.slotId}" is missing from the sealed source or its digest differs`);
    }
    // An undo may reference bytes already in CAS under the old URL. The
    // manifest and runtime references still need to be switched back.
    const bytes = isInSealedSource
      ? await source.readFile(safePath, MAX_STAGED_ASSET_BYTES)
      : await params.mediaContext.readVerifiedSlotBytes(safePath, slot.adoptedHash);
    if (!bytes || sha256Hex(bytes) !== slot.adoptedHash.toLowerCase()) {
      throw new Error(`Checkpoint asset "${slot.slotId}" does not match its digest`);
    }
    const provenance = await params.mediaContext.getStagedProvenance(safePath, slot.adoptedHash);
    const actorContract = slot.kind === "model3d"
      ? await params.mediaContext.getStagedActorContract(safePath, slot.adoptedHash)
      : undefined;
    stagedUpdates.push({
      slot,
      safePath,
      bytes,
      ...(provenance ? { provenance } : {}),
      ...(actorContract !== undefined ? { actorContract } : {}),
    });
  }

  if (stagedUpdates.length === 0 && !params.uiSkinDescriptors) return {};
  return {
    applyVerifiedAssets: async (workDir) => {
      await applyVerifiedAssetSlotsToWorkspaceDir(workDir, stagedUpdates);
      await syncUiSkinDescriptors(workDir, params);
    },
  };
}

async function syncUiSkinDescriptors(
  workDir: string,
  params: {
    readonly slots: readonly EditableAssetSlotBinding[];
    readonly uiSkinDescriptors?: PersistedEditableDocument["uiSkinDescriptors"];
    readonly mediaContext: HostProjectMediaContext | null;
  },
): Promise<void> {
  if (!params.uiSkinDescriptors) return;
  const ops = createRestrictedWorkspaceOps(workDir);
  const maxFileBytes = 128 * 1024;
  for (const [descriptorPath, hash] of Object.entries(params.uiSkinDescriptors)) {
    const previous = await ops.readBytes(descriptorPath, { maxFileBytes }).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
      return null;
    });
    const previousHash = previous ? sha256Hex(previous) : null;
    if (!hash) {
      if (previous) {
        const binding = readUiSkinBundleBinding(previous);
        if (binding.descriptorPath !== descriptorPath) throw new Error("UI skin descriptor path mismatch");
        await ops.deleteFile(descriptorPath, previousHash!);
      }
      continue;
    }
    const bytes = previousHash === hash && previous
      ? previous
      : await params.mediaContext?.readVerifiedSlotBytes(descriptorPath, hash, maxFileBytes);
    if (!bytes || sha256Hex(bytes) !== hash) throw new Error("UI skin descriptor does not match its verified digest");
    const binding = readUiSkinBundleBinding(bytes);
    const matchesSlot = (id: string, image: { path: string; sha256: string }) =>
      params.slots.some((slot) => slot.slotId === id && slot.adoptedHash.toLowerCase() === image.sha256 &&
        slot.adoptedPath.replace(/^\.\//, "") === image.path);
    if (binding.descriptorPath !== descriptorPath || !matchesSlot(binding.emblemSlotId, binding.emblem) ||
        !matchesSlot(binding.frameSlotId, binding.frame)) {
      throw new Error("UI skin descriptor does not match the active emblem and frame slots");
    }
    const manifestPath = "src/assets.manifest.json";
    const manifest = AssetsManifestSchema.parse(JSON.parse(await ops.readText(manifestPath)));
    const slots = [...manifest.slots];
    for (const [slotId, image] of [[binding.emblemSlotId, binding.emblem], [binding.frameSlotId, binding.frame]] as const) {
      const png = await ops.readBytes(image.path, { maxFileBytes: MAX_STAGED_ASSET_BYTES });
      if (sha256Hex(png) !== image.sha256) throw new Error(`UI skin asset "${image.path}" does not match its verified digest`);
      const slot = slots.find((entry) => entry.slotId === slotId);
      if (slot) {
        if (slot.adoptedPath.replace(/^\.\//, "") !== image.path || slot.adoptedHash.toLowerCase() !== image.sha256) {
          throw new Error(`UI skin asset "${image.path}" does not match its manifest slot`);
        }
        continue;
      }
      const { width, height } = probeImageBytes(png, { stillOnly: true });
      const provenance = await params.mediaContext?.getStagedProvenance(image.path, image.sha256);
      slots.push({
        slotId, kind: "sprite", label: params.slots.find((entry) => entry.slotId === slotId)!.label,
        adoptedPath: image.path, adoptedHash: image.sha256, expectedWidth: width, expectedHeight: height,
        maxAspectDelta: 0.5, provenance: {
          ...provenance, source: provenance?.source ?? "generated", license: provenance?.license ?? "ai-generated",
        },
      });
    }
    if (slots.length !== manifest.slots.length) {
      await ops.writeText(manifestPath, `${JSON.stringify(AssetsManifestSchema.parse({ ...manifest, slots }), null, 2)}\n`);
    }
    if (previousHash !== hash) {
      if (previous) {
        const old = readUiSkinBundleBinding(previous);
        if (old.descriptorPath !== descriptorPath || old.emblemSlotId !== binding.emblemSlotId ||
            old.frameSlotId !== binding.frameSlotId) throw new Error("Cannot replace another UI skin descriptor");
      }
      await ops.writeBytes(descriptorPath, bytes, { maxFileBytes, expectedBaseHash: previousHash });
    }
  }
}

/**
 * Copies any staged verified CreatorSession asset bytes into a temporary draft-checkpoint
 * staging directory before `snapshotSource` + `verifyCheckpointAssetBindings`.
 */
export async function syncStagedAssetsIntoCheckpointDir(params: {
  readonly tmpDir: string;
  readonly slots: readonly EditableAssetSlotBinding[];
  readonly uiSkinDescriptors?: PersistedEditableDocument["uiSkinDescriptors"];
  readonly mediaContext: HostProjectMediaContext | null;
}): Promise<void> {
  if (!params.mediaContext || params.slots.length === 0) return;
  const updates: Array<{
    readonly slot: EditableAssetSlotBinding;
    readonly safePath: string;
    readonly bytes: Buffer;
    readonly provenance?: StagedSlotProvenance;
    readonly actorContract?: ActorContractFile | null;
  }> = [];
  for (const slot of params.slots) {
    const safePath = assertSafeRelativePosixPath(slot.adoptedPath.replace(/^\.\//, ""));
    const normalizedHash = slot.adoptedHash.toLowerCase();
    const stagedPath = path.join(params.mediaContext.stagingAssetRootDir, normalizedHash, safePath);
    try {
      await assertNoSymlinkPath(stagedPath, { leaf: "file" });
      const bytes = await readRegularFileBounded(stagedPath, MAX_STAGED_ASSET_BYTES);
      if (sha256Hex(bytes) === normalizedHash) {
        const provenance = await params.mediaContext.getStagedProvenance(safePath, normalizedHash);
        const actorContract = slot.kind === "model3d"
          ? await params.mediaContext.getStagedActorContract(safePath, normalizedHash)
          : undefined;
        updates.push({ slot, safePath, bytes, ...(provenance ? { provenance } : {}),
          ...(actorContract !== undefined ? { actorContract } : {}) });
      }
    } catch (error) {
      if (slot.kind === "model3d" && (error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      // Not staged in `.pressmake/staged-assets`; leave workspace file untouched for normal CAS verification.
    }
  }
  await applyVerifiedAssetSlotsToWorkspaceDir(params.tmpDir, updates);
  await syncUiSkinDescriptors(params.tmpDir, params);
}
