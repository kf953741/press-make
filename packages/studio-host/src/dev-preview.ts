import { randomBytes, randomUUID } from "node:crypto";
import { copyFile, mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  GameConfigSchema,
  canonicalJson,
  type ArtifactFileEntry,
  type BuiltArtifact,
  type EngineAdapter,
  type PlaytestProfile,
} from "@pressmake/protocol";
import {
  normalizeAndHashManifest,
  sha256FileStreaming,
  verifyBuiltArtifactOnDisk,
} from "@pressmake/protocol/node";
import {
  createRestrictedWorkspaceOps,
  isOutsideRoot,
  type LocalCasStore,
  type RestrictedWorkspaceOps,
} from "@pressmake/core";
import {
  startSealedArtifactServer,
  type SealedArtifactServer,
  type SealedArtifactServerOptions,
} from "@pressmake/playtest/kernel";
import { deriveProjectPreviewPort } from "./host/project-helpers.js";
import type { CompilationReceiptCache } from "./session/compilation-receipt-cache.js";

export interface DraftPreviewEdit {
  path: string;
  content: string;
}

export interface BuildDraftPreviewParams {
  projectId: string;
  projectSessionId: string;
  baseRevision: number | null;
  baseSourceRev: string;
  store: LocalCasStore;
  engine: EngineAdapter;
  profile: Pick<PlaytestProfile, "defaultSeed" | "defaultSceneId">;
  canPublish?: () => boolean;
  onPublish?: () => void;
  frameAncestorsOrigin: string;
  getGameServicesOrigin?: () => string | null;
  seed?: number;
  sceneId?: string;
  preferredPort?: number;
  edits?: readonly DraftPreviewEdit[];
  tuningPatch?: Record<string, number | boolean>;
  compilationCache?: CompilationReceiptCache;
  buildTimeoutMs?: number;
  deferActivation?: boolean;
  mountConfirmationTimeoutMs?: number;
  signal?: AbortSignal;
}

export interface DraftPreviewManagerOptions {
  mountConfirmationTimeoutMs?: number;
}

export interface DraftPreviewSessionInfo {
  superseded?: false;
  draftId: string;
  draftGeneration: number;
  isDraft: true;
  candidateId?: string;
  turnToken?: string;
  projectId: string;
  baseRevision: number | null;
  baseSourceRev: string;
  projectSessionId: string;
  baseUrl: string;
  origin: string;
  frameAncestorsOrigin: string;
  bridgeNonce: string;
  artifactDigestHex: string;
  artifactDigestLabel: string;
  seed: number;
  sceneId: string;
  buildDurationMs: number;
  warnings: string[];
}

export interface DraftPreviewSuperseded {
  superseded: true;
  draftId: string;
  draftGeneration: number;
}

export type BuildDraftPreviewResult = DraftPreviewSessionInfo | DraftPreviewSuperseded;

interface InFlightDraftBuild {
  projectSessionId: string;
  controller: AbortController;
  superseded: boolean;
}

interface ActiveDraftPreview {
  server: SealedArtifactServer;
  info: DraftPreviewSessionInfo;
  onClose?: () => void;
  rendererConfirmed?: boolean;
}

interface PendingDraftCandidate {
  draft: ActiveDraftPreview;
  canPublish: () => boolean;
  onPublish?: () => void;
  releaseListeners: () => void;
  cancelled: boolean;
}

const DRAFT_MOUNT_CONFIRMATION_MS = 30_000;

const DEFAULT_BUILD_TIMEOUT_MS = 120_000;
const FORBIDDEN_TUNING_KEYS = new Set(["__proto__", "constructor", "prototype"]);

function makeAbortError(message: string): Error {
  const err = new Error(message);
  err.name = "AbortError";
  (err as { code?: string }).code = "ABORT_ERR";
  return err;
}

async function startDraftArtifactServer(
  projectId: string,
  artifact: BuiltArtifact,
  options: SealedArtifactServerOptions,
): Promise<SealedArtifactServer> {
  const formalPort = deriveProjectPreviewPort(projectId);
  let preferredPort = options.preferredPort === formalPort ? 0 : (options.preferredPort ?? 0);
  for (let attempt = 0; attempt < 3; attempt++) {
    const server = await startSealedArtifactServer(artifact, { ...options, preferredPort });
    if (Number(new URL(server.baseUrl).port) !== formalPort) return server;
    // The OS can assign the formal origin as an ephemeral port while the project is showing a draft.
    await server.close();
    preferredPort = 0;
  }
  throw new Error("Could not bind a draft port distinct from the formal preview origin");
}

async function applyValidatedTuningPatch(
  ops: RestrictedWorkspaceOps,
  tuningPatch: Record<string, number | boolean>,
): Promise<void> {
  const entries = Object.entries(tuningPatch);
  if (entries.length === 0) return;
  await ops.updateJsonFile("src/config.json", (parsed) => {
    const config = GameConfigSchema.parse(parsed);
    const specByKey = new Map(config.specs.map((spec) => [spec.key, spec]));
    const nextValues: Record<string, number | boolean> = { ...config.values };
    for (const [key, value] of entries) {
      if (FORBIDDEN_TUNING_KEYS.has(key)) {
        throw new Error(`Forbidden tuning key: "${key}"`);
      }
      const spec = specByKey.get(key);
      if (!spec) {
        throw new Error(`Undeclared tuning key "${key}" is not present in src/config.json specs`);
      }
      if (spec.type === "number") {
        if (typeof value !== "number" || !Number.isFinite(value)) {
          throw new Error(`Tuning value "${key}" must be a finite number`);
        }
        if (value < spec.min || value > spec.max) {
          throw new Error(`Tuning value "${key}" (${value}) outside [${spec.min}, ${spec.max}]`);
        }
      } else if (typeof value !== "boolean") {
        throw new Error(`Tuning value "${key}" must be a boolean`);
      }
      nextValues[key] = value;
    }
    return GameConfigSchema.parse({
      ...config,
      values: nextValues,
    });
  });
}

/**
 * Fast, isolated draft preview builder & ephemeral sealed HTTP server manager.
 *
 * Strictly guarantees:
 * - ZERO mutations to SQLite revisions/ledger, CAS `blobs/`/`sources/`/`artifacts/`/`evidence/`, or live workspace.
 * - All edits/tuning patches run inside an isolated staging copy materialized from `baseSourceRev`.
 * - Every built artifact is cryptographically sealed & verified in a temp draft dir before serving.
 * - Monotonic `draftGeneration` fencing immediately discards stale/superseded builds and prevents socket or temp-dir leaks.
 */
export class DraftPreviewManager {
  private readonly mountConfirmationTimeoutMs: number;
  private draftGeneration = 0;
  private activeDraft: ActiveDraftPreview | null = null;
  private pendingCandidate: PendingDraftCandidate | null = null;
  private readonly inFlightBuilds = new Map<number, InFlightDraftBuild>();
  private serverLock: Promise<void> = Promise.resolve();

  constructor(opts?: DraftPreviewManagerOptions) {
    this.mountConfirmationTimeoutMs = Math.max(
      1,
      opts?.mountConfirmationTimeoutMs ?? DRAFT_MOUNT_CONFIRMATION_MS,
    );
  }

  private withServerLock<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.serverLock.then(fn, fn);
    this.serverLock = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  getActiveDraft(): DraftPreviewSessionInfo | null {
    return this.activeDraft ? { ...this.activeDraft.info, warnings: [...this.activeDraft.info.warnings] } : null;
  }

  getPendingDraft(): DraftPreviewSessionInfo | null {
    return this.pendingCandidate
      ? { ...this.pendingCandidate.draft.info, warnings: [...this.pendingCandidate.draft.info.warnings] }
      : null;
  }

  getCurrentGeneration(): number {
    return this.draftGeneration;
  }

  private stagePendingCandidateLocked(
    draft: ActiveDraftPreview,
    canPublish: () => boolean,
    opts?: { onPublish?: () => void; timeoutMs?: number; signal?: AbortSignal },
  ): void {
    const timeoutMs = Math.max(1, opts?.timeoutMs ?? this.mountConfirmationTimeoutMs);
    const deadline = Date.now() + timeoutMs;
    const { projectSessionId, draftGeneration } = draft.info;
    const discard = () => {
      if (this.pendingCandidate !== pending) return;
      pending.cancelled = true;
      void this.settleCandidate(projectSessionId, draftGeneration, false);
    };
    const expiry = setTimeout(discard, timeoutMs);
    expiry.unref?.();
    const pending: PendingDraftCandidate = {
      draft,
      canPublish: () => Date.now() < deadline && canPublish(),
      ...(opts?.onPublish ? { onPublish: opts.onPublish } : {}),
      releaseListeners: () => {
        clearTimeout(expiry);
        opts?.signal?.removeEventListener("abort", discard);
      },
      cancelled: false,
    };
    this.pendingCandidate = pending;
    opts?.signal?.addEventListener("abort", discard, { once: true });
    if (opts?.signal?.aborted) discard();
  }

  async startBuiltCandidate(params: Pick<BuildDraftPreviewParams,
    "projectId" | "projectSessionId" | "baseRevision" | "baseSourceRev" | "frameAncestorsOrigin" | "canPublish"
  > & {
    candidateId: string;
    turnToken: string;
    artifact: BuiltArtifact;
    seed: number;
    sceneId: string;
    deferActivation?: boolean;
    mountConfirmationTimeoutMs?: number;
    onActivated?: () => (() => void) | void;
  }): Promise<BuildDraftPreviewResult> {
    const prevGen = this.draftGeneration;
    const draftGeneration = ++this.draftGeneration;
    this.cancelPending(undefined, prevGen);
    const superseded = { superseded: true as const, draftId: params.candidateId, draftGeneration };
    const canPublish = () => draftGeneration === this.draftGeneration && params.canPublish?.() !== false;
    return this.withServerLock(async () => {
      if (!canPublish()) return superseded;
      await this.closePendingLocked();
      if (!canPublish()) return superseded;
      const { artifact } = params;
      const bridgeNonce = randomBytes(24).toString("hex");
      const server = await startDraftArtifactServer(params.projectId, artifact, {
        mode: "desktop-preview",
        frameAncestorsOrigin: params.frameAncestorsOrigin,
        bridgeNonce,
      });
      if (!canPublish()) {
        await server.close();
        return superseded;
      }
      const info: DraftPreviewSessionInfo = {
        draftId: params.candidateId,
        candidateId: params.candidateId,
        turnToken: params.turnToken,
        draftGeneration,
        isDraft: true,
        projectId: params.projectId,
        projectSessionId: params.projectSessionId,
        baseRevision: params.baseRevision,
        baseSourceRev: params.baseSourceRev,
        frameAncestorsOrigin: params.frameAncestorsOrigin,
        baseUrl: server.baseUrl,
        origin: new URL(server.baseUrl).origin,
        bridgeNonce,
        artifactDigestHex: artifact.artifactDigestHex,
        artifactDigestLabel: artifact.artifactDigestLabel,
        seed: params.seed,
        sceneId: params.sceneId,
        buildDurationMs: artifact.durationMs,
        warnings: [...artifact.warnings],
      };
      let onClose: (() => void) | undefined;
      try {
        onClose = params.onActivated?.() ?? undefined;
      } catch (err) {
        await server.close().catch(() => {});
        throw err;
      }
      const draft = { server, info, ...(onClose ? { onClose } : {}) };
      if (params.deferActivation) {
        this.stagePendingCandidateLocked(draft, canPublish, {
          ...(params.mountConfirmationTimeoutMs !== undefined
            ? { timeoutMs: params.mountConfirmationTimeoutMs }
            : {}),
        });
      } else {
        await this.closeActiveLocked();
        if (!canPublish()) {
          await this.closeDraft(draft);
          return superseded;
        }
        this.activeDraft = draft;
      }
      return { ...info, warnings: [...info.warnings] };
    });
  }

  settleCandidate(
    projectSessionId: string,
    draftGeneration: number,
    accept: boolean,
    expectedArtifactDigestHex?: string,
  ): Promise<boolean> {
    return this.withServerLock(async () => {
      const pending = this.pendingCandidate;
      if (!pending || pending.draft.info.projectSessionId !== projectSessionId ||
          pending.draft.info.draftGeneration !== draftGeneration) return false;
      if (
        !accept ||
        pending.cancelled ||
        !pending.canPublish() ||
        (expectedArtifactDigestHex !== undefined &&
          pending.draft.info.artifactDigestHex !== expectedArtifactDigestHex)
      ) {
        await this.closePendingLocked();
        return false;
      }
      this.pendingCandidate = null;
      pending.releaseListeners();
      const previous = this.activeDraft;
      this.activeDraft = { ...pending.draft, rendererConfirmed: true };
      try {
        pending.onPublish?.();
      } catch {
        // Isolate caller publish hooks from settled server ownership
      }
      if (previous) await this.closeDraft(previous);
      return true;
    });
  }

  private async closePendingLocked(projectSessionId?: string, maxDraftGeneration?: number): Promise<void> {
    const pending = this.pendingCandidate;
    if (
      !pending ||
      (projectSessionId && pending.draft.info.projectSessionId !== projectSessionId) ||
      (maxDraftGeneration !== undefined && pending.draft.info.draftGeneration > maxDraftGeneration)
    ) {
      return;
    }
    this.pendingCandidate = null;
    pending.releaseListeners();
    await this.closeDraft(pending.draft);
  }

  async buildAndStartDraftPreview(params: BuildDraftPreviewParams): Promise<BuildDraftPreviewResult> {
    if (params.signal?.aborted) {
      throw makeAbortError("Draft preview build aborted before start");
    }

    const prevGen = this.draftGeneration;
    const myGen = ++this.draftGeneration;
    const draftId = `draft-${myGen}-${randomUUID()}`;
    const buildController = new AbortController();
    const inFlight: InFlightDraftBuild = {
      projectSessionId: params.projectSessionId,
      controller: buildController,
      superseded: false,
    };

    this.cancelPending(undefined, prevGen);
    this.inFlightBuilds.set(myGen, inFlight);

    const onExternalAbort = () => {
      buildController.abort(params.signal?.reason ?? makeAbortError("Draft preview build aborted"));
    };
    params.signal?.addEventListener("abort", onExternalAbort, { once: true });

    const isSuperseded = (): boolean =>
      inFlight.superseded || myGen !== this.draftGeneration || params.canPublish?.() === false;
    const supersededResult = (): DraftPreviewSuperseded => ({
      superseded: true,
      draftId,
      draftGeneration: myGen,
    });

    let stagingRoot: string | undefined;
    const startMs = Date.now();

    try {
      const tempRoot = await realpath(os.tmpdir());
      const relativeToStore = path.relative(await realpath(params.store.storeRoot), tempRoot);
      if (!relativeToStore || !isOutsideRoot(relativeToStore)) {
        throw new Error("Draft preview temp directory must be outside the CAS store");
      }
      buildController.signal.throwIfAborted();
      const ownedRoot = await mkdtemp(path.join(tempRoot, `pressmake-draft-${process.pid}-`));
      stagingRoot = ownedRoot;
      const staging = await params.store.createIsolatedStagingFromSourceRev(params.baseSourceRev, {
        externalBaseDir: ownedRoot,
        signal: buildController.signal,
      });
      if (isSuperseded()) {
        return supersededResult();
      }
      if (params.signal?.aborted) {
        throw makeAbortError("Draft preview build aborted after staging");
      }

      const ops = createRestrictedWorkspaceOps(staging.stagingWorkspace);
      if (params.edits && params.edits.length > 0) {
        for (const edit of params.edits) {
          if (isSuperseded()) return supersededResult();
          if (params.signal?.aborted) throw makeAbortError("Draft preview build aborted during edits");
          await ops.writeText(edit.path, edit.content);
        }
      }
      if (params.tuningPatch && Object.keys(params.tuningPatch).length > 0) {
        if (isSuperseded()) return supersededResult();
        await applyValidatedTuningPatch(ops, params.tuningPatch);
      }

      if (isSuperseded()) {
        return supersededResult();
      }

      const timeoutMs = params.buildTimeoutMs ?? DEFAULT_BUILD_TIMEOUT_MS;
      const limits = { timeoutMs, signal: buildController.signal };
      await params.engine.prepareCandidateWorkspace?.(staging.stagingWorkspace);
      buildController.signal.throwIfAborted();

      let validation;
      let rawBuilt: BuiltArtifact;
      if (params.compilationCache) {
        const compiled = await params.compilationCache.validateAndBuildWithReceipt(
          params.engine,
          staging.stagingWorkspace,
          staging.stagingOutDir,
          limits,
        );
        if (isSuperseded()) {
          return supersededResult();
        }
        validation = compiled.validation;
        if (!validation.ok || !compiled.artifact) {
          const errDetails = validation.issues
            .filter((i) => i.severity === "error")
            .map((i) => `${i.code}: ${i.message}`);
          throw new Error(`Draft validation failed: ${errDetails.join("; ") || "unknown validation error"}`);
        }
        rawBuilt = compiled.artifact;
      } else {
        validation = await params.engine.validate(staging.stagingWorkspace, limits);
        if (isSuperseded()) {
          return supersededResult();
        }
        if (!validation.ok) {
          const errDetails = validation.issues
            .filter((i) => i.severity === "error")
            .map((i) => `${i.code}: ${i.message}`);
          throw new Error(`Draft validation failed: ${errDetails.join("; ") || "unknown validation error"}`);
        }

        rawBuilt = await params.engine.build(
          staging.stagingWorkspace,
          staging.stagingOutDir,
          limits,
        );
        if (isSuperseded()) {
          return supersededResult();
        }
      }

      // Cryptographically verify raw build output and seal into isolated temp draft dir (never mutating CAS!).
      const verifiedRaw = await verifyBuiltArtifactOnDisk(rawBuilt, buildController.signal);
      if (isSuperseded()) {
        return supersededResult();
      }

      const sealedDraftRoot = path.join(staging.privateTmpDir, `sealed-${draftId}`);
      const sealedFilesDir = path.join(sealedDraftRoot, "files");
      await mkdir(sealedFilesDir, { recursive: true, mode: 0o700 });

      const sealedFiles: ArtifactFileEntry[] = [];
      let totalBytes = 0;
      for (const entry of verifiedRaw.canonicalManifest.files) {
        if (isSuperseded()) return supersededResult();
        const srcAbs = path.join(verifiedRaw.canonicalOutDir, entry.path);
        const dstAbs = path.join(sealedFilesDir, entry.path);
        await mkdir(path.dirname(dstAbs), { recursive: true });
        await copyFile(srcAbs, dstAbs);
        const hashed = await sha256FileStreaming(dstAbs, buildController.signal);
        if (hashed.bytes !== entry.bytes || hashed.sha256Hex !== entry.sha256Hex) {
          throw new Error(`Draft artifact file mismatch after temp seal: ${entry.path}`);
        }
        totalBytes += hashed.bytes;
        sealedFiles.push({
          path: entry.path,
          bytes: hashed.bytes,
          sha256Hex: hashed.sha256Hex,
          contentType: entry.contentType,
        });
      }

      const rehashed = normalizeAndHashManifest({
        schemaVersion: 1,
        engineId: verifiedRaw.canonicalManifest.engineId,
        entry: verifiedRaw.canonicalManifest.entry,
        servingProfile: verifiedRaw.canonicalManifest.servingProfile,
        files: sealedFiles,
        totalBytes,
      });
      if (rehashed.artifactDigestHex !== rawBuilt.artifactDigestHex) {
        throw new Error(
          `Sealed draft artifact digest mismatch: sealed=${rehashed.artifactDigestHex}, builder=${rawBuilt.artifactDigestHex}`,
        );
      }
      await writeFile(path.join(sealedDraftRoot, "manifest.json"), rehashed.canonicalBytes);
      await writeFile(
        path.join(sealedDraftRoot, "sealed.json"),
        canonicalJson({ schemaVersion: 1, draftId, artifactDigestHex: rehashed.artifactDigestHex }),
      );

      const warnings = [
        ...validation.issues
          .filter((i) => i.severity === "warning")
          .map((i) => `${i.code}: ${i.message}`),
        ...rawBuilt.warnings,
      ];
      const sealedDraftArtifact: BuiltArtifact = {
        manifest: rehashed.canonicalManifest,
        artifactDigestHex: rehashed.artifactDigestHex,
        artifactDigestLabel: rehashed.artifactDigestLabel,
        outDir: sealedFilesDir,
        durationMs: rawBuilt.durationMs,
        warnings,
      };
      await verifyBuiltArtifactOnDisk(sealedDraftArtifact, buildController.signal);
      if (isSuperseded()) {
        return supersededResult();
      }

      const seed = params.seed ?? params.profile.defaultSeed;
      const sceneId = params.sceneId ?? params.profile.defaultSceneId;
      const bridgeNonce = randomBytes(24).toString("hex");
      const buildDurationMs = Math.max(0, Date.now() - startMs);

      return await this.withServerLock(async (): Promise<BuildDraftPreviewResult> => {
        if (isSuperseded()) {
          return supersededResult();
        }
        if (params.signal?.aborted) {
          throw makeAbortError("Draft preview build aborted before server start");
        }

        const server = await startDraftArtifactServer(params.projectId, sealedDraftArtifact, {
          mode: "desktop-preview",
          frameAncestorsOrigin: params.frameAncestorsOrigin,
          ...(params.getGameServicesOrigin ? { getGameServicesOrigin: params.getGameServicesOrigin } : {}),
          bridgeNonce,
          ...(params.preferredPort !== undefined ? { preferredPort: params.preferredPort } : {}),
          signal: buildController.signal,
        });

        // The server has buffered the verified files. Release staging before publishing.
        await rm(ownedRoot, { recursive: true, force: true }).then(() => {
          stagingRoot = undefined;
        }).catch(() => {});
        if (isSuperseded() || params.signal?.aborted) {
          await server.close().catch(() => {});
          if (isSuperseded()) {
            return supersededResult();
          }
          throw makeAbortError("Draft preview build aborted during server bind");
        }

        const info: DraftPreviewSessionInfo = {
          draftId,
          draftGeneration: myGen,
          isDraft: true,
          projectId: params.projectId,
          baseRevision: params.baseRevision,
          baseSourceRev: params.baseSourceRev,
          projectSessionId: params.projectSessionId,
          baseUrl: server.baseUrl,
          origin: new URL(server.baseUrl).origin,
          frameAncestorsOrigin: params.frameAncestorsOrigin,
          bridgeNonce,
          artifactDigestHex: sealedDraftArtifact.artifactDigestHex,
          artifactDigestLabel: sealedDraftArtifact.artifactDigestLabel,
          seed,
          sceneId,
          buildDurationMs,
          warnings: [...warnings],
        };
        await this.closePendingLocked();
        if (isSuperseded() || params.signal?.aborted) {
          await server.close().catch(() => {});
          if (isSuperseded()) return supersededResult();
          throw makeAbortError("Draft preview build aborted during server replacement");
        }
        const draft: ActiveDraftPreview = { server, info };
        if (params.deferActivation) {
          this.stagePendingCandidateLocked(
            draft,
            () => !isSuperseded() && !params.signal?.aborted,
            {
              ...(params.onPublish ? { onPublish: params.onPublish } : {}),
              ...(params.mountConfirmationTimeoutMs !== undefined
                ? { timeoutMs: params.mountConfirmationTimeoutMs }
                : {}),
              ...(params.signal ? { signal: params.signal } : {}),
            },
          );
          return { ...info, warnings: [...info.warnings] };
        }
        await this.closeActiveLocked();
        if (isSuperseded() || params.signal?.aborted) {
          await server.close().catch(() => {});
          if (isSuperseded()) return supersededResult();
          throw makeAbortError("Draft preview build aborted during server replacement");
        }
        this.activeDraft = draft;
        params.onPublish?.();
        return { ...info, warnings: [...info.warnings] };
      });
    } catch (err) {
      if (isSuperseded() && !params.signal?.aborted) {
        return supersededResult();
      }
      throw err;
    } finally {
      params.signal?.removeEventListener("abort", onExternalAbort);
      this.inFlightBuilds.delete(myGen);
      if (stagingRoot) await rm(stagingRoot, { recursive: true, force: true }).catch(() => {});
    }
  }

  cancelPending(projectSessionId?: string, maxDraftGeneration?: number): void {
    for (const [generation, entry] of this.inFlightBuilds) {
      if ((projectSessionId === undefined || entry.projectSessionId === projectSessionId) &&
          (maxDraftGeneration === undefined || generation <= maxDraftGeneration)) {
        entry.superseded = true;
        entry.controller.abort(makeAbortError("Draft preview superseded"));
      }
    }
    const pending = this.pendingCandidate;
    if (
      pending &&
      (projectSessionId === undefined || pending.draft.info.projectSessionId === projectSessionId) &&
      (maxDraftGeneration === undefined || pending.draft.info.draftGeneration <= maxDraftGeneration)
    ) {
      pending.cancelled = true;
      const boundGen = maxDraftGeneration ?? pending.draft.info.draftGeneration;
      void this.withServerLock(() => this.closePendingLocked(projectSessionId, boundGen));
    }
  }

  async invalidate(projectSessionId?: string): Promise<boolean> {
    const previousGeneration = this.draftGeneration++;
    this.cancelPending(projectSessionId, previousGeneration);
    return this.withServerLock(async () => {
      await this.closePendingLocked(projectSessionId, previousGeneration);
      return this.closeActiveLocked(projectSessionId, previousGeneration);
    });
  }

  async stop(): Promise<void> {
    await this.invalidate();
  }

  async closeTurnCandidate(turnToken: string): Promise<void> {
    await this.withServerLock(async () => {
      if (this.pendingCandidate?.draft.info.turnToken === turnToken) await this.closePendingLocked();
      const active = this.activeDraft;
      if (active?.info.turnToken !== turnToken) return;
      if (active.rendererConfirmed) {
        // The server already owns verified, buffered bytes. An occupied stage can keep playing
        // while the turn's mount authorization and its files are released.
        active.onClose?.();
        delete active.onClose;
      } else {
        await this.closeActiveLocked();
      }
    });
  }

  closeActive(projectSessionId?: string): Promise<boolean> {
    return this.withServerLock(async () => {
      await this.closePendingLocked(projectSessionId);
      return this.closeActiveLocked(projectSessionId);
    });
  }

  private async closeActiveLocked(projectSessionId?: string, maxDraftGeneration?: number): Promise<boolean> {
    const prev = this.activeDraft;
    if (!prev ||
        (projectSessionId !== undefined && prev.info.projectSessionId !== projectSessionId) ||
        (maxDraftGeneration !== undefined && prev.info.draftGeneration > maxDraftGeneration)) return false;
    this.activeDraft = null;
    await this.closeDraft(prev);
    return true;
  }

  private async closeDraft(prev: ActiveDraftPreview): Promise<void> {
    try {
      await prev.server.close().catch(() => {});
    } finally {
      try {
        prev.onClose?.();
      } catch {
        // Isolate draft lifecycle teardown hooks from server cleanup
      }
    }
  }
}
