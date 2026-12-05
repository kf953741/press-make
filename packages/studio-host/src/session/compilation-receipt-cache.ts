import { cp, mkdir, mkdtemp, rm } from "node:fs/promises";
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
  engine: Pick<EngineAdapter, "id" | "compilerVersion" | "runtimePackVersion">,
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
  const codeHash = sha256Hex(canonicalJson({ schemaVersion: 1, bucket: "code", files: codeEntries }));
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
    return this.entries.get(receiptId)?.receipt ?? null;
  }

  private async ensureCacheRoot(): Promise<string> {
    if (!this.cacheRootDir) {
      this.cacheRootDir = await mkdtemp(path.join(os.tmpdir(), "pm-compile-receipts-"));
    }
    return this.cacheRootDir;
  }

  private async evictIfNeeded(): Promise<void> {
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

  private async storeVerifiedArtifact(
    receiptId: string,
    artifact: BuiltArtifact,
    signal?: AbortSignal,
  ): Promise<{ cachedArtifactDir: string; cachedArtifact: BuiltArtifact }> {
    // Cryptographically verify built output BEFORE caching!
    await verifyBuiltArtifactOnDisk(artifact, signal);
    const root = await this.ensureCacheRoot();
    const cachedArtifactDir = path.join(root, `${receiptId.slice(0, 24)}-${Date.now().toString(36)}`);
    await mkdir(cachedArtifactDir, { recursive: true });
    await cp(artifact.outDir, cachedArtifactDir, { recursive: true });
    const cachedArtifact: BuiltArtifact = {
      ...artifact,
      manifest: structuredClone(artifact.manifest),
      warnings: [...artifact.warnings],
      outDir: cachedArtifactDir,
    };
    await verifyBuiltArtifactOnDisk(cachedArtifact, signal);
    return { cachedArtifactDir, cachedArtifact };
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

  async validateWithReceipt(
    engine: EngineAdapter,
    workspaceDir: string,
    limits: RunLimits,
  ): Promise<{ validation: ValidationReport; receipt: CompilationReceipt; cacheHit: boolean }> {
    this.validateCalls += 1;
    const identity = await computeWorkspaceCompilationIdentity(workspaceDir, engine, limits.signal);
    const hit = this.entries.get(identity.receiptId);
    if (hit && hit.receipt.sourceRev === identity.sourceRev) {
      this.validateCacheHits += 1;
      return {
        validation: structuredClone(hit.receipt.validation),
        receipt: structuredClone(hit.receipt),
        cacheHit: true,
      };
    }

    const validation = await engine.validate(workspaceDir, limits);
    const receipt = CompilationReceiptSchema.parse({
      schemaVersion: 1,
      receiptId: identity.receiptId,
      inputIdentity: identity.inputIdentity,
      sourceRev: identity.sourceRev,
      validation,
      warnings: [],
      diagnostics: validation.issues,
      createdAt: new Date().toISOString(),
    });
    this.entries.set(identity.receiptId, { receipt });
    await this.evictIfNeeded();
    return { validation, receipt, cacheHit: false };
  }

  async buildWithReceipt(
    engine: EngineAdapter,
    stagingDir: string,
    outDir: string,
    limits: RunLimits,
  ): Promise<{ artifact: BuiltArtifact; receipt: CompilationReceipt; cacheHit: boolean }> {
    this.buildCalls += 1;
    const identity = await computeWorkspaceCompilationIdentity(stagingDir, engine, limits.signal);
    const hit = this.entries.get(identity.receiptId);
    if (hit?.cachedArtifact && hit.receipt.sourceRev === identity.sourceRev) {
      try {
        const artifact = await this.materializeCachedArtifact(hit.cachedArtifact, outDir, limits.signal);
        this.buildCacheHits += 1;
        return { artifact, receipt: structuredClone(hit.receipt), cacheHit: true };
      } catch {
        // Cached dir corrupted or pruned externally: fall through to fresh build.
      }
    }

    const artifact = await engine.build(stagingDir, outDir, limits);
    const { cachedArtifactDir, cachedArtifact } = await this.storeVerifiedArtifact(
      identity.receiptId,
      artifact,
      limits.signal,
    );
    const validation: ValidationReport = hit?.receipt.validation ?? {
      ok: true,
      issues: [],
      durationMs: artifact.durationMs,
    };
    const receipt = CompilationReceiptSchema.parse({
      schemaVersion: 1,
      receiptId: identity.receiptId,
      inputIdentity: identity.inputIdentity,
      sourceRev: artifact.builtFromSourceRev ?? identity.sourceRev,
      validation,
      artifactDigestHex: artifact.artifactDigestHex,
      artifactDigestLabel: artifact.artifactDigestLabel,
      artifactManifest: artifact.manifest,
      buildDurationMs: artifact.durationMs,
      warnings: [...artifact.warnings],
      diagnostics: validation.issues,
      createdAt: new Date().toISOString(),
    });
    this.entries.set(identity.receiptId, { receipt, cachedArtifactDir, cachedArtifact });
    await this.evictIfNeeded();
    return { artifact, receipt, cacheHit: false };
  }

  /**
   * Unified validate+build sharing one receipt and (on supported engines) one compiler pass.
   */
  async validateAndBuildWithReceipt(
    engine: EngineAdapter,
    workspaceDir: string,
    outDir: string,
    limits: RunLimits,
  ): Promise<{
    validation: ValidationReport;
    artifact?: BuiltArtifact;
    receipt: CompilationReceipt;
    cacheHit: boolean;
  }> {
    this.combinedCalls += 1;
    const identity = await computeWorkspaceCompilationIdentity(workspaceDir, engine, limits.signal);
    const hit = this.entries.get(identity.receiptId);
    if (hit && hit.receipt.sourceRev === identity.sourceRev) {
      if (!hit.receipt.validation.ok) {
        this.combinedCacheHits += 1;
        return {
          validation: structuredClone(hit.receipt.validation),
          receipt: structuredClone(hit.receipt),
          cacheHit: true,
        };
      }
      if (hit.cachedArtifact) {
        try {
          const artifact = await this.materializeCachedArtifact(hit.cachedArtifact, outDir, limits.signal);
          this.combinedCacheHits += 1;
          return {
            validation: structuredClone(hit.receipt.validation),
            artifact,
            receipt: structuredClone(hit.receipt),
            cacheHit: true,
          };
        } catch {
          // Fall through to clean rebuild if cache artifact disappeared.
        }
      }
    }

    let validation: ValidationReport;
    let artifact: BuiltArtifact | undefined;

    if (typeof engine.validateAndBuild === "function") {
      const compiled = await engine.validateAndBuild(workspaceDir, outDir, limits);
      validation = compiled.validation;
      artifact = compiled.artifact;
    } else {
      validation = await engine.validate(workspaceDir, limits);
      if (validation.ok) {
        artifact = await engine.build(workspaceDir, outDir, limits);
      }
    }

    let cachedArtifactDir: string | undefined;
    let cachedArtifact: BuiltArtifact | undefined;
    if (validation.ok && artifact) {
      ({ cachedArtifactDir, cachedArtifact } = await this.storeVerifiedArtifact(
        identity.receiptId,
        artifact,
        limits.signal,
      ));
    }

    const receipt = CompilationReceiptSchema.parse({
      schemaVersion: 1,
      receiptId: identity.receiptId,
      inputIdentity: identity.inputIdentity,
      sourceRev: artifact?.builtFromSourceRev ?? identity.sourceRev,
      validation,
      ...(artifact
        ? {
            artifactDigestHex: artifact.artifactDigestHex,
            artifactDigestLabel: artifact.artifactDigestLabel,
            artifactManifest: artifact.manifest,
            buildDurationMs: artifact.durationMs,
            warnings: [...artifact.warnings],
          }
        : { warnings: [] }),
      diagnostics: validation.issues,
      createdAt: new Date().toISOString(),
    });
    this.entries.set(identity.receiptId, {
      receipt,
      ...(cachedArtifactDir ? { cachedArtifactDir } : {}),
      ...(cachedArtifact ? { cachedArtifact } : {}),
    });
    await this.evictIfNeeded();

    return {
      validation,
      ...(artifact ? { artifact } : {}),
      receipt,
      cacheHit: false,
    };
  }

  async dispose(): Promise<void> {
    this.entries.clear();
    if (this.cacheRootDir) {
      const dir = this.cacheRootDir;
      this.cacheRootDir = null;
      await rm(dir, { recursive: true, force: true }).catch(() => {});
    }
  }
}
