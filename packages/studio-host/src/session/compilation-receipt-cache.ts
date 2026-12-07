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

interface CachedCompilationEntry {
  receipt: CompilationReceipt;
  cachedArtifactDir?: string;
  cachedArtifact?: BuiltArtifact;
}

interface InFlightCompilationJob {
  readonly controller: AbortController;
  readonly snapshotReady: Promise<string>;
  readonly promise: Promise<CachedCompilationEntry>;
  readonly cleanup: Promise<void>;
  readonly progress: { stage: string };
  activeWaiters: number;
}

export interface CompilationCacheStats {
  readonly validateCalls: number;
  readonly validateCacheHits: number;
  readonly buildCalls: number;
  readonly buildCacheHits: number;
  readonly combinedCalls: number;
  readonly combinedCacheHits: number;
  readonly cachedReceiptCount: number;
}

export interface WorkspaceCompilationIdentityResult {
  readonly receiptId: string;
  readonly inputIdentity: CompilationInputIdentity;
  readonly sourceRev: string;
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
  const relFiles = await listTrackedSourceFiles(workspaceDir, signal);
  const allEntries: Array<{ path: string; sha256Hex: string; bytes: number }> = [];
  const docEntries: Array<{ path: string; sha256Hex: string; bytes: number }> = [];
  const assetEntries: Array<{ path: string; sha256Hex: string; bytes: number }> = [];
  const codeEntries: Array<{ path: string; sha256Hex: string; bytes: number }> = [];

  for (const rel of relFiles) {
    signal?.throwIfAborted();
    const hashed = await sha256FileStreaming(path.join(workspaceDir, rel), signal);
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

  return { receiptId, inputIdentity, sourceRev };
}

/**
 * Content-addressed compilation receipt cache shared across candidate preview,
 * `play_session`, `playtestCandidate`, `DraftPreviewManager`, and formal acceptance.
 * Never weakens schema validation, resolver sandboxing, or cryptographic artifact verification.
 */
export class CompilationReceiptCache {
  private readonly entries = new Map<string, CachedCompilationEntry>();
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

  constructor(opts?: { maxEntries?: number }) {
    this.maxEntries = Math.max(4, opts?.maxEntries ?? 32);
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
      const evicted = this.entries.get(oldestKey);
      this.entries.delete(oldestKey);
      if (evicted?.cachedArtifactDir) {
        await rm(evicted.cachedArtifactDir, { recursive: true, force: true }).catch(() => {});
      }
    }
  }

  private async materializeCachedArtifact(
    cached: BuiltArtifact,
    outDir: string,
    signal?: AbortSignal,
  ): Promise<BuiltArtifact> {
    await verifyBuiltArtifactOnDisk(cached, signal);
    await rm(outDir, { recursive: true, force: true }).catch(() => {});
    await mkdir(outDir, { recursive: true });
    await cp(cached.outDir, outDir, { recursive: true });
    const materialized: BuiltArtifact = {
      ...cached,
      manifest: structuredClone(cached.manifest),
      warnings: [...cached.warnings],
      outDir,
      durationMs: 0,
    };
    await verifyBuiltArtifactOnDisk(materialized, signal);
    return materialized;
  }

  private async compile(
    engine: EngineAdapter, workspaceDir: string, limits: RunLimits,
  ): Promise<{ entry: CachedCompilationEntry; cacheHit: boolean }> {
    limits.signal?.throwIfAborted();
    const generation = this.generation;
    const identity = await computeWorkspaceCompilationIdentity(workspaceDir, engine, limits.signal);
    if (generation !== this.generation) throw new Error("Compilation cache closed while hashing inputs");
    // Output limits affect eligibility even when a compiled artifact is reused.
    const key = identity.receiptId;
    let entry = this.entries.get(key);
    let cacheHit = Boolean(entry);
    if (entry?.cachedArtifact) {
      try { await verifyBuiltArtifactOnDisk(entry.cachedArtifact, limits.signal); }
      catch (error) {
        limits.signal?.throwIfAborted();
        this.entries.delete(key);
        entry = undefined;
        cacheHit = false;
      }
    }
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
          const copied = await computeWorkspaceCompilationIdentity(snapshotDir, engine, controller.signal);
          if (copied.receiptId !== key || copied.sourceRev !== identity.sourceRev) {
            throw new Error("Compilation inputs changed while capturing snapshot");
          }
          return snapshotDir;
        })();
        const promise = (async () => {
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
          const after = await computeWorkspaceCompilationIdentity(snapshotDir, engine, controller.signal);
          if (after.receiptId !== key || after.sourceRev !== identity.sourceRev ||
              (artifact?.builtFromSourceRev && artifact.builtFromSourceRev !== identity.sourceRev)) {
            throw new Error("Compilation inputs changed during build; receipt discarded");
          }
          if (validation.ok && !artifact) throw new Error("Successful compilation produced no artifact");
          progress.stage = "verifying the built artifact";
          if (artifact) await verifyBuiltArtifactOnDisk(artifact, controller.signal);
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
          return compiled;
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
      entry = await new Promise<CachedCompilationEntry>((resolve, reject) => {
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
    }
    limits.signal?.throwIfAborted();
    if (entry.cachedArtifact && limits.maxOutputBytes !== undefined &&
        entry.cachedArtifact.manifest.files.reduce((sum, file) => sum + file.bytes, 0) > limits.maxOutputBytes) {
      throw new Error("Compiled artifact exceeds maxOutputBytes");
    }
    return { entry, cacheHit };
  }

  async validateWithReceipt(engine: EngineAdapter, workspaceDir: string, limits: RunLimits):
    Promise<{ validation: ValidationReport; receipt: CompilationReceipt; cacheHit: boolean }> {
    return this.useCache(async () => {
    this.validateCalls++;
    const { entry, cacheHit } = await this.compile(engine, workspaceDir, limits);
    if (cacheHit) this.validateCacheHits++;
    return { validation: structuredClone(entry.receipt.validation), receipt: structuredClone(entry.receipt), cacheHit };
    });
  }

  async buildWithReceipt(engine: EngineAdapter, workspaceDir: string, outDir: string, limits: RunLimits):
    Promise<{ artifact: BuiltArtifact; receipt: CompilationReceipt; cacheHit: boolean }> {
    return this.useCache(async () => {
    this.buildCalls++;
    const { entry, cacheHit } = await this.compile(engine, workspaceDir, limits);
    if (!entry.cachedArtifact || !entry.receipt.validation.ok) throw new Error("Cannot build invalid workspace");
    const artifact = await this.materializeCachedArtifact(entry.cachedArtifact, outDir, limits.signal);
    if (cacheHit) this.buildCacheHits++;
    return { artifact, receipt: structuredClone(entry.receipt), cacheHit };
    });
  }

  async validateAndBuildWithReceipt(engine: EngineAdapter, workspaceDir: string, outDir: string, limits: RunLimits):
    Promise<{ validation: ValidationReport; artifact?: BuiltArtifact; receipt: CompilationReceipt; cacheHit: boolean; materializeDurationMs: number }> {
    return this.useCache(async () => {
    this.combinedCalls++;
    const { entry, cacheHit } = await this.compile(engine, workspaceDir, limits);
    const materializeStarted = performance.now();
    const artifact = entry.cachedArtifact
      ? await this.materializeCachedArtifact(entry.cachedArtifact, outDir, limits.signal) : undefined;
    const materializeDurationMs = artifact ? Math.round(performance.now() - materializeStarted) : 0;
    if (cacheHit) this.combinedCacheHits++;
    return { validation: structuredClone(entry.receipt.validation), ...(artifact ? { artifact } : {}),
      receipt: structuredClone(entry.receipt), cacheHit, materializeDurationMs };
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
    if (this.cacheRootPromise) await this.cacheRootPromise;
    if (this.cacheRootDir) await rm(this.cacheRootDir, { recursive: true, force: true, maxRetries: 3 });
    this.cacheRootDir = null;
    this.cacheRootPromise = null;
  }
}
