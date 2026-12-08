import { cp, mkdir, mkdtemp, rm } from "node:fs/promises";
import { copyTrackedWorkspace, type OrchestratorCompilationProvider } from "@pressmake/core";
import os from "node:os";
import path from "node:path";
import {
  CompilationInputIdentitySchema,
  CompilationReceiptSchema,
  canonicalCompilationInputIdentity,
  canonicalJson,
  type BuiltArtifact,
  type CompilationInputIdentity,
  type CompilationReceipt,
  type EngineAdapter,
  type RunLimits,
  type ValidationReport,
} from "@pressmake/protocol";
import {
  listTrackedSourceFiles,
  sha256FileStreaming,
  sha256Hex,
  verifyBuiltArtifactOnDisk,
} from "@pressmake/protocol/node";

const DOCUMENT_FILES = new Set([
  "src/config.json",
  "design-constraints.json",
  "src/look-spec.json",
  "src/editable-document.json",
  "src/assets.manifest.json",
]);

const ASSET_EXT_RE = /\.(?:png|jpg|jpeg|webp|avif|svg|glb|gltf|bin|wav|ogg|mp3|m4a|webm|woff2|ktx2)$/i;

interface VerifiedCachedSource {
  readonly receiptId: string;
  readonly artifact: BuiltArtifact;
  readonly canonicalOutDir: string;
  readonly totalBytes: number;
}

interface CachedCompilationEntry {
  receipt: CompilationReceipt;
  cachedArtifactDir?: string;
  cachedArtifact?: BuiltArtifact;
}

interface CompiledJobOutcome {
  readonly entry: CachedCompilationEntry;
  readonly verifiedSource?: VerifiedCachedSource;
}

interface InFlightCompilationJob {
  readonly controller: AbortController;
  readonly snapshotReady: Promise<string>;
  readonly promise: Promise<CompiledJobOutcome>;
  readonly cleanup: Promise<void>;
  readonly progress: { stage: string };
  activeWaiters: number;
}

export interface CompilationIoPhaseMetrics {
  readonly count: number;
  readonly durationMs: number;
  readonly bytes: number;
}

export interface CompilationCacheIoTelemetry {
  readonly inputDigest: CompilationIoPhaseMetrics;
  readonly cacheValidation: CompilationIoPhaseMetrics;
  readonly cacheValidationDeduped: {
    readonly count: number;
    readonly bytes: number;
  };
  readonly materializeCopy: CompilationIoPhaseMetrics;
  readonly destinationVerification: CompilationIoPhaseMetrics;
}

export interface CompilationCacheStats {
  readonly validateCalls: number;
  readonly validateCacheHits: number;
  readonly buildCalls: number;
  readonly buildCacheHits: number;
  readonly combinedCalls: number;
  readonly combinedCacheHits: number;
  readonly cachedReceiptCount: number;
  readonly io: CompilationCacheIoTelemetry;
}

export interface WorkspaceCompilationIdentityResult {
  readonly receiptId: string;
  readonly inputIdentity: CompilationInputIdentity;
  readonly sourceRev: string;
}

interface MutableIoPhase {
  count: number;
  durationMs: number;
  bytes: number;
}

interface MutableIoTelemetry {
  inputDigest: MutableIoPhase;
  cacheValidation: MutableIoPhase;
  cacheValidationDeduped: { count: number; bytes: number };
  materializeCopy: MutableIoPhase;
  destinationVerification: MutableIoPhase;
}

function createMutableIoTelemetry(): MutableIoTelemetry {
  return {
    inputDigest: { count: 0, durationMs: 0, bytes: 0 },
    cacheValidation: { count: 0, durationMs: 0, bytes: 0 },
    cacheValidationDeduped: { count: 0, bytes: 0 },
    materializeCopy: { count: 0, durationMs: 0, bytes: 0 },
    destinationVerification: { count: 0, durationMs: 0, bytes: 0 },
  };
}

function roundMs(ms: number): number {
  return Math.round(ms * 1000) / 1000;
}

function snapshotIoTelemetry(io: MutableIoTelemetry): CompilationCacheIoTelemetry {
  return {
    inputDigest: {
      count: io.inputDigest.count,
      durationMs: roundMs(io.inputDigest.durationMs),
      bytes: io.inputDigest.bytes,
    },
    cacheValidation: {
      count: io.cacheValidation.count,
      durationMs: roundMs(io.cacheValidation.durationMs),
      bytes: io.cacheValidation.bytes,
    },
    cacheValidationDeduped: {
      count: io.cacheValidationDeduped.count,
      bytes: io.cacheValidationDeduped.bytes,
    },
    materializeCopy: {
      count: io.materializeCopy.count,
      durationMs: roundMs(io.materializeCopy.durationMs),
      bytes: io.materializeCopy.bytes,
    },
    destinationVerification: {
      count: io.destinationVerification.count,
      durationMs: roundMs(io.destinationVerification.durationMs),
      bytes: io.destinationVerification.bytes,
    },
  };
}

async function computeWorkspaceCompilationIdentityWithMetrics(
  workspaceDir: string,
  engine: Pick<EngineAdapter, "id" | "compilerVersion" | "runtimePackVersion" | "getCompilationFingerprint">,
  signal?: AbortSignal,
): Promise<{
  identity: WorkspaceCompilationIdentityResult;
  hashedBytes: number;
  durationMs: number;
}> {
  const started = performance.now();
  const relFiles = await listTrackedSourceFiles(workspaceDir, signal);
  const allEntries: Array<{ path: string; sha256Hex: string; bytes: number }> = [];
  const docEntries: Array<{ path: string; sha256Hex: string; bytes: number }> = [];
  const assetEntries: Array<{ path: string; sha256Hex: string; bytes: number }> = [];
  const codeEntries: Array<{ path: string; sha256Hex: string; bytes: number }> = [];
  let hashedBytes = 0;

  for (const rel of relFiles) {
    signal?.throwIfAborted();
    const hashed = await sha256FileStreaming(path.join(workspaceDir, rel), signal);
    hashedBytes += hashed.bytes;
    const entry = { path: rel, ...hashed };
    allEntries.push(entry);
    if (DOCUMENT_FILES.has(rel)) {
      docEntries.push(entry);
    } else if (rel.startsWith("assets/") || ASSET_EXT_RE.test(rel)) {
      assetEntries.push(entry);
    } else {
      codeEntries.push(entry);
    }
  }

  const documentHash = sha256Hex(canonicalJson({ schemaVersion: 1, bucket: "document", files: docEntries }));
  const assetSetHash = sha256Hex(canonicalJson({ schemaVersion: 1, bucket: "assets", files: assetEntries }));
  const dependencyFingerprint = await engine.getCompilationFingerprint?.();
  signal?.throwIfAborted();
  const codeHash = sha256Hex(canonicalJson({ schemaVersion: 1, bucket: "code", files: codeEntries,
    ...(dependencyFingerprint ? { dependencyFingerprint } : {}) }));
  const sourceRev = sha256Hex(canonicalJson({ schemaVersion: 1, files: allEntries }));

  const inputIdentity = CompilationInputIdentitySchema.parse({
    engineId: engine.id,
    documentHash,
    codeHash,
    runtimePackVersion: engine.runtimePackVersion ?? `${engine.id}@0.1.0`,
    assetSetHash,
    compilerVersion: engine.compilerVersion ?? "esbuild@default",
  });
  const receiptId = sha256Hex(canonicalCompilationInputIdentity(inputIdentity));

  return {
    identity: { receiptId, inputIdentity, sourceRev },
    hashedBytes,
    durationMs: Math.max(0, performance.now() - started),
  };
}

/**
 * Computes the immutable content-addressed compilation identity:
 * `documentHash + codeHash + runtimePackVersion + assetSetHash + compilerVersion`
 * across all tracked workspace files (never skipping any tracked file).
 */
export async function computeWorkspaceCompilationIdentity(
  workspaceDir: string,
  engine: Pick<EngineAdapter, "id" | "compilerVersion" | "runtimePackVersion" | "getCompilationFingerprint">,
  signal?: AbortSignal,
): Promise<WorkspaceCompilationIdentityResult> {
  const { identity } = await computeWorkspaceCompilationIdentityWithMetrics(workspaceDir, engine, signal);
  return identity;
}

/**
 * Content-addressed compilation receipt cache shared across candidate preview,
 * `play_session`, `playtestCandidate`, `DraftPreviewManager`, and formal acceptance.
 * Never weakens schema validation, resolver sandboxing, or cryptographic artifact verification.
 */
export class CompilationReceiptCache {
  private readonly entries = new Map<string, CachedCompilationEntry>();
  private readonly retiredArtifactDirs = new Set<string>();
  private readonly maxEntries: number;
  private cacheRootDir: string | null = null;
  private cacheRootPromise: Promise<string> | null = null;
  private readonly inFlight = new Map<string, InFlightCompilationJob>();
  private readonly jobs = new Set<InFlightCompilationJob>();
  private activeConsumers = 0;
  private idle: (() => void) | null = null;
  private disposing: Promise<void> | null = null;
  private generation = 0;
  private validateCalls = 0;
  private validateCacheHits = 0;
  private buildCalls = 0;
  private buildCacheHits = 0;
  private combinedCalls = 0;
  private combinedCacheHits = 0;
  private readonly io = createMutableIoTelemetry();

  constructor(opts?: { maxEntries?: number }) {
    this.maxEntries = Math.max(4, opts?.maxEntries ?? 32);
  }

  private recordIoPhase(
    phase: "inputDigest" | "cacheValidation" | "materializeCopy" | "destinationVerification",
    durationMs: number,
    bytes: number,
    callIo?: MutableIoTelemetry,
  ): void {
    const safeDuration = Math.max(0, durationMs);
    const safeBytes = Math.max(0, bytes);
    this.io[phase].count += 1;
    this.io[phase].durationMs += safeDuration;
    this.io[phase].bytes += safeBytes;
    if (callIo) {
      callIo[phase].count += 1;
      callIo[phase].durationMs += safeDuration;
      callIo[phase].bytes += safeBytes;
    }
  }

  private recordDedupedCacheValidation(bytes: number, callIo?: MutableIoTelemetry): void {
    const safeBytes = Math.max(0, bytes);
    this.io.cacheValidationDeduped.count += 1;
    this.io.cacheValidationDeduped.bytes += safeBytes;
    if (callIo) {
      callIo.cacheValidationDeduped.count += 1;
      callIo.cacheValidationDeduped.bytes += safeBytes;
    }
  }

  private async measureWorkspaceIdentity(
    workspaceDir: string,
    engine: Pick<EngineAdapter, "id" | "compilerVersion" | "runtimePackVersion" | "getCompilationFingerprint">,
    signal: AbortSignal | undefined,
    callIo?: MutableIoTelemetry,
  ): Promise<WorkspaceCompilationIdentityResult> {
    const measured = await computeWorkspaceCompilationIdentityWithMetrics(workspaceDir, engine, signal);
    this.recordIoPhase("inputDigest", measured.durationMs, measured.hashedBytes, callIo);
    return measured.identity;
  }

  getStats(): CompilationCacheStats {
    return {
      validateCalls: this.validateCalls,
      validateCacheHits: this.validateCacheHits,
      buildCalls: this.buildCalls,
      buildCacheHits: this.buildCacheHits,
      combinedCalls: this.combinedCalls,
      combinedCacheHits: this.combinedCacheHits,
      cachedReceiptCount: this.entries.size,
      io: snapshotIoTelemetry(this.io),
    };
  }

  getReceipt(receiptId: string): CompilationReceipt | null {
    const receipt = this.entries.get(receiptId)?.receipt;
    return receipt ? structuredClone(receipt) : null;
  }

  private async ensureCacheRoot(): Promise<string> {
    this.cacheRootPromise ??= mkdtemp(path.join(os.tmpdir(), "pm-compile-receipts-")).then(dir => {
      this.cacheRootDir = dir;
      return dir;
    });
    return this.cacheRootPromise;
  }

  private async evictIfNeeded(): Promise<void> {
    // Materialization readers must finish before their immutable source directory is evicted.
    if (this.activeConsumers) return;
    while (this.entries.size > this.maxEntries) {
      const oldestKey = this.entries.keys().next().value;
      if (!oldestKey) break;
      this.discardEntry(oldestKey, this.entries.get(oldestKey)!);
    }
    if (!this.retiredArtifactDirs.size) return;
    const retired = [...this.retiredArtifactDirs];
    this.retiredArtifactDirs.clear();
    await Promise.allSettled(retired.map((dir) => rm(dir, { recursive: true, force: true, maxRetries: 3 })));
  }

  private discardEntry(key: string, entry: CachedCompilationEntry): void {
    if (this.entries.get(key) !== entry) return;
    this.entries.delete(key);
    if (entry.cachedArtifactDir) this.retiredArtifactDirs.add(entry.cachedArtifactDir);
  }

  private async verifyCacheSource(
    receiptId: string,
    artifact: BuiltArtifact,
    signal?: AbortSignal,
    callIo?: MutableIoTelemetry,
  ): Promise<VerifiedCachedSource> {
    const started = performance.now();
    let verifiedBytes = 0;
    try {
      const verified = await verifyBuiltArtifactOnDisk(artifact, signal);
      verifiedBytes = verified.canonicalManifest.totalBytes;
      return { receiptId, artifact, canonicalOutDir: verified.canonicalOutDir, totalBytes: verifiedBytes };
    } finally {
      this.recordIoPhase("cacheValidation", performance.now() - started, verifiedBytes, callIo);
    }
  }

  private async materializeCachedArtifact(
    source: VerifiedCachedSource,
    outDir: string,
    signal?: AbortSignal,
    callIo?: MutableIoTelemetry,
  ): Promise<BuiltArtifact> {
    signal?.throwIfAborted();
    const { artifact: cached, canonicalOutDir, totalBytes } = source;
    this.recordDedupedCacheValidation(totalBytes, callIo);
    const copyStarted = performance.now();
    try {
      await rm(outDir, { recursive: true, force: true });
      await mkdir(outDir, { recursive: true });
      signal?.throwIfAborted();
      await cp(canonicalOutDir, outDir, { recursive: true, verbatimSymlinks: true });
      this.recordIoPhase("materializeCopy", performance.now() - copyStarted, totalBytes, callIo);
      const materialized: BuiltArtifact = {
        ...cached,
        manifest: structuredClone(cached.manifest),
        warnings: [...cached.warnings],
        outDir,
        durationMs: 0,
      };
      const destVerifyStarted = performance.now();
      const verifiedDest = await verifyBuiltArtifactOnDisk(materialized, signal);
      this.recordIoPhase(
        "destinationVerification",
        performance.now() - destVerifyStarted,
        verifiedDest.canonicalManifest.totalBytes,
        callIo,
      );
      return materialized;
    } catch (err) {
      await rm(outDir, { recursive: true, force: true }).catch(() => {});
      const current = this.entries.get(source.receiptId);
      if (!signal?.aborted && current?.cachedArtifact === cached) this.discardEntry(source.receiptId, current);
      throw err;
    }
  }

  private async compile(
    engine: EngineAdapter,
    workspaceDir: string,
    limits: RunLimits,
    callIo?: MutableIoTelemetry,
  ): Promise<{ entry: CachedCompilationEntry; cacheHit: boolean; verifiedSource?: VerifiedCachedSource }> {
    limits.signal?.throwIfAborted();
    const generation = this.generation;
    const identity = await this.measureWorkspaceIdentity(workspaceDir, engine, limits.signal, callIo);
    if (generation !== this.generation) throw new Error("Compilation cache closed while hashing inputs");
    // Output limits affect eligibility even when a compiled artifact is reused.
    const key = identity.receiptId;
    let entry = this.entries.get(key);
    let cacheHit = Boolean(entry);
    let verifiedSource: VerifiedCachedSource | undefined;
    while (entry?.cachedArtifact) {
      try {
        const verified = await this.verifyCacheSource(key, entry.cachedArtifact, limits.signal, callIo);
        if (this.entries.get(key) === entry) {
          verifiedSource = verified;
          break;
        }
      } catch {
        limits.signal?.throwIfAborted();
        this.discardEntry(key, entry);
      }
      // Another reader may already have replaced the invalid entry.
      entry = this.entries.get(key);
    }
    if (generation !== this.generation) throw new Error("Compilation cache closed while verifying inputs");
    if (!entry) {
      let job = this.inFlight.get(key);
      if (job?.controller.signal.aborted) {
        this.inFlight.delete(key);
        job = undefined;
      }
      cacheHit = Boolean(job);
      if (!job) {
        const controller = new AbortController();
        const progress = { stage: "capturing the source snapshot" };
        let snapshotDir: string | undefined;
        let failedArtifactDir: string | undefined;
        const snapshotReady = (async () => {
          const root = await this.ensureCacheRoot();
          snapshotDir = await mkdtemp(path.join(root, "source-"));
          await copyTrackedWorkspace(workspaceDir, snapshotDir, controller.signal);
          const copied = await this.measureWorkspaceIdentity(snapshotDir, engine, controller.signal, callIo);
          if (copied.receiptId !== key || copied.sourceRev !== identity.sourceRev) {
            throw new Error("Compilation inputs changed while capturing snapshot");
          }
          return snapshotDir;
        })();
        const promise = (async (): Promise<CompiledJobOutcome> => {
          const snapshotDir = await snapshotReady;
          progress.stage = "creating the build output directory";
          controller.signal.throwIfAborted();
          const root = await this.ensureCacheRoot();
          const outDir = await mkdtemp(path.join(root, "artifact-"));
          failedArtifactDir = outDir;
          controller.signal.throwIfAborted();
          progress.stage = "running the engine compiler";
          // Keep the shared compiler alive until its last waiter cancels.
          const compileLimits: RunLimits = {
            timeoutMs: Math.max(60_000, limits.timeoutMs),
            signal: controller.signal,
          };
          let validation: ValidationReport;
          let artifact: BuiltArtifact | undefined;
          if (engine.validateAndBuild) {
            ({ validation, artifact } = await engine.validateAndBuild(snapshotDir, outDir, compileLimits));
          } else {
            validation = await engine.validate(snapshotDir, compileLimits);
            if (validation.ok) artifact = await engine.build(snapshotDir, outDir, compileLimits);
          }
          progress.stage = "verifying the source and runtime fingerprint";
          const after = await this.measureWorkspaceIdentity(snapshotDir, engine, controller.signal, callIo);
          if (after.receiptId !== key || after.sourceRev !== identity.sourceRev ||
              (artifact?.builtFromSourceRev && artifact.builtFromSourceRev !== identity.sourceRev)) {
            throw new Error("Compilation inputs changed during build; receipt discarded");
          }
          if (validation.ok && !artifact) throw new Error("Successful compilation produced no artifact");
          progress.stage = "verifying the built artifact";
          // Keep the cache's verified manifest and metadata independent of the engine's copy.
          if (artifact) artifact = structuredClone(artifact);
          const builtVerifiedSource = artifact
            ? await this.verifyCacheSource(key, artifact, controller.signal, callIo)
            : undefined;
          controller.signal.throwIfAborted();
          const receipt = CompilationReceiptSchema.parse({
            schemaVersion: 1, receiptId: key, inputIdentity: identity.inputIdentity,
            sourceRev: identity.sourceRev, validation,
            ...(artifact ? { artifactDigestHex: artifact.artifactDigestHex,
              artifactDigestLabel: artifact.artifactDigestLabel, artifactManifest: artifact.manifest,
              buildDurationMs: artifact.durationMs } : {}),
            warnings: artifact?.warnings ?? [], diagnostics: validation.issues,
            createdAt: new Date().toISOString(),
          });
          const compiled: CachedCompilationEntry = { receipt,
            ...(validation.ok && artifact ? { cachedArtifact: artifact, cachedArtifactDir: outDir } : {}) };
          // Transient failures are retryable and never become durable negative cache entries.
          if (validation.ok) {
            this.entries.set(key, compiled);
            failedArtifactDir = undefined;
          }
          return {
            entry: compiled,
            ...(validation.ok && builtVerifiedSource ? { verifiedSource: builtVerifiedSource } : {}),
          };
        })();
        const cleanup = async () => {
          if (this.inFlight.get(key) === createdJob) this.inFlight.delete(key);
          // A Windows handle can delay deleting temporary files after compilation settles.
          // Dispose still owns these paths and retries removal of the entire cache root.
          const options = { recursive: true, force: true, maxRetries: 3 };
          await Promise.allSettled([
            snapshotDir && rm(snapshotDir, options),
            failedArtifactDir && rm(failedArtifactDir, options),
          ]);
          this.jobs.delete(createdJob);
        };
        const createdJob: InFlightCompilationJob = {
          controller,
          snapshotReady,
          promise,
          cleanup: promise.then(cleanup, cleanup),
          progress,
          activeWaiters: 0,
        };
        job = createdJob;
        this.inFlight.set(key, job);
        this.jobs.add(job);
      }
      const activeJob = job;
      activeJob.activeWaiters += 1;
      let released = false;
      const releaseWaiter = (abortReason?: unknown) => {
        if (released) return;
        released = true;
        activeJob.activeWaiters = Math.max(0, activeJob.activeWaiters - 1);
        if (abortReason !== undefined && activeJob.activeWaiters === 0 && !activeJob.controller.signal.aborted) {
          if (this.inFlight.get(key) === activeJob) this.inFlight.delete(key);
          activeJob.controller.abort(abortReason);
        }
      };
      // Do not return cancellation until our snapshot is independent of caller-owned staging.
      try {
        await activeJob.snapshotReady;
      } catch (err) {
        releaseWaiter(err);
        throw err;
      }
      const outcome = await new Promise<CompiledJobOutcome>((resolve, reject) => {
        const finish = (abortReason?: unknown) => {
          clearTimeout(timer);
          limits.signal?.removeEventListener("abort", abort);
          releaseWaiter(abortReason);
        };
        const abort = () => {
          const reason = limits.signal?.reason ?? Object.assign(new Error("Compilation waiter cancelled"), { name: "AbortError" });
          finish(reason);
          reject(reason);
        };
        const timer = setTimeout(() => {
          const err = new Error(`Compilation waiter timed out after ${limits.timeoutMs}ms while ${activeJob.progress.stage} (${engine.id})`);
          finish(err);
          reject(err);
        }, limits.timeoutMs);
        limits.signal?.addEventListener("abort", abort, { once: true });
        activeJob.promise.then(
          (value) => { finish(); resolve(value); },
          (error) => { finish(); reject(error); },
        );
        if (limits.signal?.aborted) abort();
      });
      entry = outcome.entry;
      verifiedSource = outcome.verifiedSource;
    }
    limits.signal?.throwIfAborted();
    if (verifiedSource && limits.maxOutputBytes !== undefined && verifiedSource.totalBytes > limits.maxOutputBytes) {
      throw new Error("Compiled artifact exceeds maxOutputBytes");
    }
    return { entry, cacheHit, ...(verifiedSource ? { verifiedSource } : {}) };
  }

  async validateWithReceipt(engine: EngineAdapter, workspaceDir: string, limits: RunLimits):
    Promise<{ validation: ValidationReport; receipt: CompilationReceipt; cacheHit: boolean; io: CompilationCacheIoTelemetry }> {
    return this.useCache(async () => {
    this.validateCalls++;
    const callIo = createMutableIoTelemetry();
    const { entry, cacheHit } = await this.compile(engine, workspaceDir, limits, callIo);
    if (cacheHit) this.validateCacheHits++;
    return {
      validation: structuredClone(entry.receipt.validation),
      receipt: structuredClone(entry.receipt),
      cacheHit,
      io: snapshotIoTelemetry(callIo),
    };
    });
  }

  async buildWithReceipt(engine: EngineAdapter, workspaceDir: string, outDir: string, limits: RunLimits):
    Promise<{ artifact: BuiltArtifact; receipt: CompilationReceipt; cacheHit: boolean; io: CompilationCacheIoTelemetry }> {
    return this.useCache(async () => {
    this.buildCalls++;
    const callIo = createMutableIoTelemetry();
    const { entry, cacheHit, verifiedSource } = await this.compile(engine, workspaceDir, limits, callIo);
    if (!verifiedSource) throw new Error("Cannot build invalid workspace");
    const artifact = await this.materializeCachedArtifact(verifiedSource, outDir, limits.signal, callIo);
    if (cacheHit) this.buildCacheHits++;
    return { artifact, receipt: structuredClone(entry.receipt), cacheHit, io: snapshotIoTelemetry(callIo) };
    });
  }

  async validateAndBuildWithReceipt(engine: EngineAdapter, workspaceDir: string, outDir: string, limits: RunLimits):
    Promise<{ validation: ValidationReport; artifact?: BuiltArtifact; receipt: CompilationReceipt; cacheHit: boolean; materializeDurationMs: number; io: CompilationCacheIoTelemetry }> {
    return this.useCache(async () => {
    this.combinedCalls++;
    const callIo = createMutableIoTelemetry();
    const { entry, cacheHit, verifiedSource } = await this.compile(engine, workspaceDir, limits, callIo);
    const materializeStarted = performance.now();
    const artifact = verifiedSource
      ? await this.materializeCachedArtifact(verifiedSource, outDir, limits.signal, callIo) : undefined;
    const materializeDurationMs = artifact ? Math.round(performance.now() - materializeStarted) : 0;
    if (cacheHit) this.combinedCacheHits++;
    return { validation: structuredClone(entry.receipt.validation), ...(artifact ? { artifact } : {}),
      receipt: structuredClone(entry.receipt), cacheHit, materializeDurationMs, io: snapshotIoTelemetry(callIo) };
    });
  }

  asOrchestratorProvider(): OrchestratorCompilationProvider {
    return {
      validateAndBuild: async ({ engine, workspaceDir, outDir, limits }) => {
        const res = await this.validateAndBuildWithReceipt(engine, workspaceDir, outDir, limits);
        return {
          validation: res.validation,
          ...(res.artifact ? { artifact: res.artifact } : {}),
          cacheHit: res.cacheHit,
          receiptId: res.receipt.receiptId,
        };
      },
    };
  }

  private async useCache<T>(task: () => Promise<T>): Promise<T> {
    if (this.disposing) await this.disposing;
    this.activeConsumers++;
    try { return await task(); }
    finally {
      this.activeConsumers--;
      if (!this.activeConsumers) {
        this.idle?.();
        this.idle = null;
        await this.evictIfNeeded();
      }
    }
  }

  async dispose(): Promise<void> {
    if (this.disposing) return this.disposing;
    const cleanup = this.disposeLocked();
    this.disposing = cleanup;
    try { await cleanup; } finally { this.disposing = null; }
  }

  private async disposeLocked(): Promise<void> {
    this.generation++;
    // Last-waiter cancellation removes lookup eligibility, not ownership of its background job.
    for (const job of this.jobs) {
      if (!job.controller.signal.aborted) {
        job.controller.abort(Object.assign(new Error("CompilationReceiptCache disposed"), { name: "AbortError" }));
      }
    }
    await Promise.allSettled([...this.jobs].map((job) => job.cleanup));
    if (this.activeConsumers) await new Promise<void>(resolve => { this.idle = resolve; });
    this.inFlight.clear();
    this.entries.clear();
    this.retiredArtifactDirs.clear();
    if (this.cacheRootPromise) await this.cacheRootPromise;
    if (this.cacheRootDir) await rm(this.cacheRootDir, { recursive: true, force: true, maxRetries: 3 });
    this.cacheRootDir = null;
    this.cacheRootPromise = null;
  }
}
