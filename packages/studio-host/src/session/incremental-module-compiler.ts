import { randomUUID } from "node:crypto";
import path from "node:path";
import { performance } from "node:perf_hooks";
import * as esbuild from "esbuild";
import { RuntimeSession, type RuntimeBehaviorModule, type RuntimeGameDocument, type RuntimeHotSwapResult, type RuntimeInputActionFrameEvent } from "@pressmake/three-runtime/runtime-session";
import { instantiateIsolatedBehaviorModule } from "./isolated-behavior-module.js";
import {
  BehaviorModuleContractSchema,
  canonicalJson,
  classifyModuleVerificationPolicy,
  isMigrationRestartRequired,
  resolveSessionVerificationPolicy,
  type BehaviorModuleContract,
  type BehaviorModuleContractInput,
  type CompilationReceipt,
  type ModuleMigrationResult,
  type ModuleVerificationPolicy,
  type VersionedModuleState,
} from "@pressmake/protocol";
import { sha256Hex } from "@pressmake/protocol/node";

export type IncrementalCompileFailureStage =
  | "contract_validation"
  | "esbuild_compile"
  | "static_purity_check"
  | "runtime_export_validation"
  | "cancelled_or_superseded"
  | "migration_error";

export interface IncrementalCompileDiagnostic {
  readonly stage: IncrementalCompileFailureStage;
  readonly severity: "error" | "warning";
  readonly message: string;
  readonly file?: string;
  readonly line?: number;
  readonly column?: number;
}

export interface IncrementalModuleCompilationReceipt {
  readonly schemaVersion: 1;
  readonly receiptId: string;
  readonly moduleId: string;
  readonly sourcePath: string;
  readonly sourceDigest: string;
  readonly dependencyFingerprint: string;
  readonly contractFingerprint: string;
  readonly baseRuntimeFingerprint: string;
  readonly compilerVersion: string;
  readonly compiledCodeDigest: string;
  readonly compiledCode: string;
  readonly contract: BehaviorModuleContract;
  readonly verificationPolicy: ModuleVerificationPolicy;
  readonly skippedFullBaseRebuild: true;
  readonly compileMs: number;
  readonly createdAt: string;
}

export interface RecoverableModuleCandidate {
  readonly candidateId: string;
  readonly moduleId: string;
  readonly sourcePath: string;
  readonly sourceCode: string;
  readonly sourceDigest: string;
  readonly contract: BehaviorModuleContractInput;
  readonly dependencyFiles: Readonly<Record<string, string>>;
  readonly baseRuntimeFingerprint: string;
  readonly failureStage: IncrementalCompileFailureStage;
  readonly diagnostics: readonly IncrementalCompileDiagnostic[];
  readonly preservedActiveModuleDigest: string | null;
  readonly createdAt: string;
}

export interface IncrementalBehaviorModuleInstance<TState = unknown> {
  readonly contract?: BehaviorModuleContractInput;
  init(context: unknown, document: unknown): TState;
  step(
    state: TState,
    actionsAtTick: readonly unknown[],
    fixedDt: number,
    context?: unknown,
  ): { readonly state: TState; readonly events: readonly unknown[] };
  snapshot(state: TState): VersionedModuleState;
  restore(snapshot: VersionedModuleState): TState;
  migrate(oldState: VersionedModuleState, oldSchemaVersion: number): ModuleMigrationResult<TState>;
  present(readonlyState: Readonly<TState>, interpolation: number, viewContext?: unknown): void;
}

export interface ActiveBehaviorModuleRecord {
  readonly moduleId: string;
  readonly contract: BehaviorModuleContract;
  readonly sourceDigest: string;
  readonly instance: IncrementalBehaviorModuleInstance;
}

export interface LiveModuleSessionHost {
  getCurrentTick(): number;
  hotSwapCompiledModule(record: ActiveBehaviorModuleRecord, receipt: IncrementalModuleCompilationReceipt): RuntimeHotSwapResult;
  getActiveModule(moduleId: string): ActiveBehaviorModuleRecord | undefined;
  listActiveContracts(): readonly BehaviorModuleContract[];
  snapshotActiveModule(moduleId: string): VersionedModuleState | undefined;
}

export interface IncrementalModuleCompileInput {
  readonly signal?: AbortSignal;
  readonly moduleId: string;
  readonly sourcePath: string;
  readonly sourceCode: string;
  readonly contract: BehaviorModuleContractInput;
  /** Optional local dependency files imported by this module (`relPath -> sourceContent`). */
  readonly dependencyFiles?: Readonly<Record<string, string>>;
  /** Fingerprint of the unchanged engine/runtime base (or derived from a Stage 1 `CompilationReceipt`). */
  readonly baseRuntimeFingerprint?: string;
  /** Optional Stage 1 full-workspace `CompilationReceipt` used to anchor the unchanged base fingerprint. */
  readonly baseCompilationReceipt?: CompilationReceipt;
  /** Trusted host adapters only; generated source always runs inside the isolated WASM VM. */
  readonly candidateInstance?: IncrementalBehaviorModuleInstance;
  readonly instantiateFromCompiled?: (
    compiledCode: string,
    receipt: IncrementalModuleCompilationReceipt,
  ) => Promise<IncrementalBehaviorModuleInstance> | IncrementalBehaviorModuleInstance;
}

export interface IncrementalModuleCompileResult {
  readonly ok: boolean;
  readonly cacheHit: boolean;
  readonly skippedFullBaseRebuild: boolean;
  readonly receipt: IncrementalModuleCompilationReceipt | null;
  readonly diagnostics: readonly IncrementalCompileDiagnostic[];
  readonly failureStage?: IncrementalCompileFailureStage;
  readonly compileMs: number;
}

export type ModuleHotSwapOutcome =
  | "applied_live"
  | "deferred_next_restart"
  | "rejected_preserved_active";

export interface ModuleHotSwapResult {
  readonly outcome: ModuleHotSwapOutcome;
  readonly moduleId: string;
  readonly receipt: IncrementalModuleCompilationReceipt | null;
  readonly cacheHit: boolean;
  readonly skippedFullBaseRebuild: boolean;
  readonly activeVersionPreserved: boolean;
  readonly activeModuleDigestBefore: string | null;
  readonly activeModuleDigestAfter: string | null;
  readonly fromSchemaVersion?: number;
  readonly toSchemaVersion?: number;
  readonly verificationPolicy: ModuleVerificationPolicy;
  readonly requiresFullValidation: boolean;
  readonly deferredReason?: string;
  readonly diagnostics: readonly IncrementalCompileDiagnostic[];
  readonly recoverableCandidate?: RecoverableModuleCandidate;
  readonly compileMs: number;
}

export interface IncrementalCompilerStats {
  readonly compileCalls: number;
  readonly cacheHits: number;
  readonly cacheMisses: number;
  readonly fullBaseBuildsSkipped: number;
  readonly failedCompileCount: number;
  readonly cachedReceiptCount: number;
  readonly recoverableCandidateCount: number;
}

export interface IncrementalModuleCompilerOptions {
  readonly maxCachedReceipts?: number;
  readonly maxRecoverableCandidates?: number;
  readonly compilerVersion?: string;
}

const REQUIRED_MODULE_METHODS = [
  "init",
  "step",
  "snapshot",
  "restore",
  "migrate",
  "present",
] as const;
const hostGenerations = new WeakMap<LiveModuleSessionHost, Map<string, number>>();

const FORBIDDEN_CONTROLLED_APIS: ReadonlyArray<{ readonly pattern: RegExp; readonly label: string }> = [
  { pattern: /\bwindow\s*\./, label: "DOM global `window` access" },
  { pattern: /\bdocument\s*\./, label: "DOM global `document` access" },
  { pattern: /\bfetch\s*\(/, label: "network `fetch()` call" },
  { pattern: /\bXMLHttpRequest\b/, label: "network `XMLHttpRequest` access" },
  { pattern: /\bDate\.now\s*\(/, label: "wall-clock `Date.now()` call" },
  { pattern: /\bperformance\.now\s*\(/, label: "wall-clock `performance.now()` call" },
  { pattern: /\bMath\.random\s*\(/, label: "unseeded `Math.random()` call" },
  { pattern: /\b(?:setTimeout|setInterval)\s*\(/, label: "wall-clock timer `setTimeout`/`setInterval` call" },
];

function resolveEsbuildLoader(sourcePath: string): esbuild.Loader {
  const ext = path.posix.extname(sourcePath).toLowerCase();
  if (ext === ".js" || ext === ".mjs" || ext === ".cjs") return "js";
  if (ext === ".tsx") return "tsx";
  if (ext === ".jsx") return "jsx";
  return "ts";
}

function deepCloneJsonSafe<T>(value: T): T {
  if (value === undefined) return value;
  return JSON.parse(JSON.stringify(value, (_key, v: unknown) => {
    if ((typeof v === "number" && !Number.isFinite(v)) || typeof v === "function" || typeof v === "symbol" || typeof v === "bigint") throw new Error("Module state must be finite JSON data");
    return v;
  })) as T;
}

function computeBaseRuntimeFingerprint(input: IncrementalModuleCompileInput): string {
  if (input.baseRuntimeFingerprint?.trim()) {
    return input.baseRuntimeFingerprint.trim();
  }
  if (input.baseCompilationReceipt) {
    const id = input.baseCompilationReceipt.inputIdentity;
    return sha256Hex(
      canonicalJson({
        engineId: id.engineId,
        runtimePackVersion: id.runtimePackVersion,
        compilerVersion: id.compilerVersion,
        baseReceiptId: input.baseCompilationReceipt.receiptId,
      }),
    );
  }
  return sha256Hex("default-three-runtime-base@2.0.0-alpha");
}

function computeDependencyFingerprint(
  baseRuntimeFingerprint: string,
  dependencyFiles?: Readonly<Record<string, string>>,
): string {
  const sortedDeps = Object.keys(dependencyFiles ?? {})
    .sort()
    .map((depPath) => ({
      path: depPath,
      sha256Hex: sha256Hex(dependencyFiles![depPath] ?? ""),
    }));
  return sha256Hex(
    canonicalJson({
      schemaVersion: 1,
      baseRuntimeFingerprint,
      dependencies: sortedDeps,
    }),
  );
}

function inspectControlledPurity(compiledCode: string, sourcePath: string): IncrementalCompileDiagnostic[] {
  // Strip single-line and multi-line comments before scanning so doc comments never cause false positives.
  const stripped = compiledCode
    .replace(/\/\*[\s\S]*?\*\//g, " ")
    .replace(/\/\/[^\n]*/g, " ");
  const diagnostics: IncrementalCompileDiagnostic[] = [];
  for (const rule of FORBIDDEN_CONTROLLED_APIS) {
    if (rule.pattern.test(stripped)) {
      diagnostics.push({
        stage: "static_purity_check",
        severity: "error",
        file: sourcePath,
        message: `Controlled behavior module violates deterministic simulation purity via ${rule.label}. Declare capabilityMode: "opaque_unknown" to use the conservative escape hatch.`,
      });
    }
  }
  return diagnostics;
}

function validateBehaviorModuleInstance(
  candidate: unknown,
  expectedModuleId: string,
  sourcePath: string,
): { ok: true; instance: IncrementalBehaviorModuleInstance } | { ok: false; diagnostics: IncrementalCompileDiagnostic[] } {
  if (!candidate || typeof candidate !== "object") {
    return {
      ok: false,
      diagnostics: [
        {
          stage: "runtime_export_validation",
          severity: "error",
          file: sourcePath,
          message: `Compiled module "${expectedModuleId}" did not export a BehaviorModule object.`,
        },
      ],
    };
  }
  const obj = candidate as Record<string, unknown>;
  const diagnostics: IncrementalCompileDiagnostic[] = [];
  for (const method of REQUIRED_MODULE_METHODS) {
    if (typeof obj[method] !== "function") {
      diagnostics.push({
        stage: "runtime_export_validation",
        severity: "error",
        file: sourcePath,
        message: `BehaviorModule "${expectedModuleId}" is missing required method "${method}()".`,
      });
    }
  }
  const exportedContract = obj.contract as { id?: unknown } | undefined;
  if (exportedContract && typeof exportedContract.id === "string" && exportedContract.id !== expectedModuleId) {
    diagnostics.push({
      stage: "runtime_export_validation",
      severity: "error",
      file: sourcePath,
      message: `Exported BehaviorModule contract.id ("${exportedContract.id}") does not match expected moduleId ("${expectedModuleId}").`,
    });
  }
  if (diagnostics.length > 0) {
    return { ok: false, diagnostics };
  }
  return { ok: true, instance: candidate as IncrementalBehaviorModuleInstance };
}

function normalizedSourcePath(value: string): string {
  const normalized = path.posix.normalize(value.replaceAll("\\", "/"));
  if (normalized.startsWith("../") || normalized.startsWith("/") || normalized.includes(":")) throw new Error("Module paths must be relative workspace paths");
  return normalized;
}

/**
 * Content-addressed incremental compiler & tick-boundary hot-swap gate for single BehaviorModules.
 *
 * - Skips full engine/base rebuilds when only one behavior module changes;
 * - Invalidates deterministically on any 1-byte source, dependency, contract, or base fingerprint change;
 * - Enforces ADR-003 `controlled` vs `opaque_unknown` verification policies;
 * - Guarantees 100% active-version preservation on `restart_required`, `opaque_unknown`, and compile/migration failures,
 *   while retaining failed candidates in a recoverable queue for continued editing.
 */
export class IncrementalModuleCompiler {
  private readonly maxCachedReceipts: number;
  private readonly maxRecoverableCandidates: number;
  private readonly compilerVersion: string;
  private readonly receiptCache = new Map<string, IncrementalModuleCompilationReceipt>();
  private readonly recoverableCandidates = new Map<string, RecoverableModuleCandidate>();

  private compileCalls = 0;
  private cacheHits = 0;
  private cacheMisses = 0;
  private fullBaseBuildsSkipped = 0;
  private failedCompileCount = 0;

  constructor(options?: IncrementalModuleCompilerOptions) {
    for (const limit of [options?.maxCachedReceipts, options?.maxRecoverableCandidates]) {
      if (limit !== undefined && (!Number.isSafeInteger(limit) || limit < 1)) throw new Error("Compiler cache limits must be positive integers");
    }
    this.maxCachedReceipts = options?.maxCachedReceipts ?? 64;
    this.maxRecoverableCandidates = options?.maxRecoverableCandidates ?? 32;
    this.compilerVersion = options?.compilerVersion ?? `esbuild@${esbuild.version}`;
  }

  getStats(): IncrementalCompilerStats {
    return {
      compileCalls: this.compileCalls,
      cacheHits: this.cacheHits,
      cacheMisses: this.cacheMisses,
      fullBaseBuildsSkipped: this.fullBaseBuildsSkipped,
      failedCompileCount: this.failedCompileCount,
      cachedReceiptCount: this.receiptCache.size,
      recoverableCandidateCount: this.recoverableCandidates.size,
    };
  }

  getReceipt(receiptId: string): IncrementalModuleCompilationReceipt | null {
    const found = this.receiptCache.get(receiptId);
    return found ? structuredClone(found) : null;
  }

  getRecoverableCandidate(candidateId: string): RecoverableModuleCandidate | null {
    const found = this.recoverableCandidates.get(candidateId);
    return found ? structuredClone(found) : null;
  }

  listRecoverableCandidates(moduleId?: string): readonly RecoverableModuleCandidate[] {
    const out: RecoverableModuleCandidate[] = [];
    for (const candidate of this.recoverableCandidates.values()) {
      if (!moduleId || candidate.moduleId === moduleId) {
        out.push(structuredClone(candidate));
      }
    }
    return out;
  }

  clearRecoverableCandidate(candidateId: string): boolean {
    return this.recoverableCandidates.delete(candidateId);
  }

  private saveRecoverableCandidate(params: {
    moduleId: string;
    sourcePath: string;
    sourceCode: string;
    sourceDigest: string;
    contract: BehaviorModuleContractInput;
    failureStage: IncrementalCompileFailureStage;
    diagnostics: readonly IncrementalCompileDiagnostic[];
    preservedActiveModuleDigest: string | null;
    dependencyFiles?: Readonly<Record<string, string>>;
    baseRuntimeFingerprint?: string;
    baseCompilationReceipt?: CompilationReceipt;
  }): RecoverableModuleCandidate {
    const candidate: RecoverableModuleCandidate = {
      candidateId: `modcand-${randomUUID().slice(0, 12)}`,
      moduleId: params.moduleId,
      sourcePath: params.sourcePath,
      sourceCode: params.sourceCode,
      sourceDigest: params.sourceDigest,
      contract: structuredClone(params.contract),
      dependencyFiles: structuredClone(params.dependencyFiles ?? {}),
      baseRuntimeFingerprint: computeBaseRuntimeFingerprint(params as IncrementalModuleCompileInput),
      failureStage: params.failureStage,
      diagnostics: [...params.diagnostics],
      preservedActiveModuleDigest: params.preservedActiveModuleDigest,
      createdAt: new Date().toISOString(),
    };
    this.recoverableCandidates.set(candidate.candidateId, candidate);
    while (this.recoverableCandidates.size > this.maxRecoverableCandidates) {
      const oldest = this.recoverableCandidates.keys().next().value;
      if (!oldest) break;
      this.recoverableCandidates.delete(oldest);
    }
    return structuredClone(candidate);
  }

  async compileModule(input: IncrementalModuleCompileInput): Promise<IncrementalModuleCompileResult> {
    input = { ...input, contract: structuredClone(input.contract), ...(input.dependencyFiles ? { dependencyFiles: { ...input.dependencyFiles } } : {}) };
    const started = performance.now();
    this.compileCalls += 1;
    if (input.signal?.aborted) return { ok: false, cacheHit: false, skippedFullBaseRebuild: true, receipt: null, failureStage: "cancelled_or_superseded", diagnostics: [{ stage: "cancelled_or_superseded", severity: "error", message: "Compilation cancelled" }], compileMs: 0 };

    const sourceDigest = sha256Hex(input.sourceCode);
    const parsedContractResult = BehaviorModuleContractSchema.safeParse({
      ...input.contract,
      codeDigest: sourceDigest,
    });
    if (!parsedContractResult.success) {
      this.failedCompileCount += 1;
      const diagnostics: IncrementalCompileDiagnostic[] = parsedContractResult.error.issues.map((issue) => ({
        stage: "contract_validation",
        severity: "error",
        file: input.sourcePath,
        message: `${issue.path.join(".") || "contract"}: ${issue.message}`,
      }));
      return {
        ok: false,
        cacheHit: false,
        skippedFullBaseRebuild: true,
        receipt: null,
        diagnostics,
        failureStage: "contract_validation",
        compileMs: Number((performance.now() - started).toFixed(3)),
      };
    }

    const contract = parsedContractResult.data;
    if (contract.id !== input.moduleId) {
      this.failedCompileCount += 1;
      return {
        ok: false,
        cacheHit: false,
        skippedFullBaseRebuild: true,
        receipt: null,
        diagnostics: [
          {
            stage: "contract_validation",
            severity: "error",
            file: input.sourcePath,
            message: `Contract id "${contract.id}" does not match moduleId "${input.moduleId}".`,
          },
        ],
        failureStage: "contract_validation",
        compileMs: Number((performance.now() - started).toFixed(3)),
      };
    }

    const baseRuntimeFingerprint = computeBaseRuntimeFingerprint(input);
    const dependencyFingerprint = computeDependencyFingerprint(baseRuntimeFingerprint, input.dependencyFiles);
    const contractFingerprint = sha256Hex(canonicalJson(contract));
    const receiptId = sha256Hex(
      canonicalJson({
        schemaVersion: 1,
        moduleId: input.moduleId,
        sourcePath: input.sourcePath,
        sourceDigest,
        dependencyFingerprint,
        contractFingerprint,
        baseRuntimeFingerprint,
        compilerVersion: this.compilerVersion,
      }),
    );

    const cached = this.receiptCache.get(receiptId);
    if (cached) {
      this.cacheHits += 1;
      this.fullBaseBuildsSkipped += 1;
      return {
        ok: true,
        cacheHit: true,
        skippedFullBaseRebuild: true,
        receipt: structuredClone(cached),
        diagnostics: [],
        compileMs: Number((performance.now() - started).toFixed(3)),
      };
    }

    this.cacheMisses += 1;
    const verificationPolicy = classifyModuleVerificationPolicy(contract);

    let compiledCode: string;
    try {
      input.signal?.throwIfAborted();
      const entryPath = normalizedSourcePath(input.sourcePath);
      const files = new Map(Object.entries(input.dependencyFiles ?? {}).map(([key, value]) => [normalizedSourcePath(key), value]));
      if (files.has(entryPath)) throw new Error("Dependency cannot replace the entry source");
      files.set(entryPath, input.sourceCode);
      const transformed = await esbuild.build({
        entryPoints: [entryPath], bundle: true, write: false, logLevel: "silent",
        format: "iife", globalName: "__pmExports", platform: "neutral",
        target: "es2022",
        plugins: [{ name: "isolated-dependencies", setup(build) {
          build.onResolve({ filter: /.*/ }, (args) => {
            const requested = args.kind === "entry-point" ? args.path
              : args.path.startsWith(".") ? path.posix.join(path.posix.dirname(args.importer), args.path) : "";
            const found = [requested, requested.replace(/\.js$/, ".ts"), `${requested}.ts`, `${requested}/index.ts`].find((p) => files.has(p));
            if (!found) return { errors: [{ text: `Import ${args.path} is outside the declared dependency fingerprint` }] };
            return { path: found, namespace: "module-input" };
          });
          build.onLoad({ filter: /.*/, namespace: "module-input" }, (args) => ({ contents: files.get(args.path)!, loader: resolveEsbuildLoader(args.path) }));
        } }],
      });
      input.signal?.throwIfAborted();
      compiledCode = transformed.outputFiles![0]!.text;
    } catch (error) {
      this.failedCompileCount += 1;
      const esbuildErr = error as esbuild.TransformFailure;
      const diagnostics: IncrementalCompileDiagnostic[] =
        Array.isArray(esbuildErr?.errors) && esbuildErr.errors.length > 0
          ? esbuildErr.errors.map((err) => ({
              stage: "esbuild_compile" as const,
              severity: "error" as const,
              file: err.location?.file ?? input.sourcePath,
              ...(err.location?.line !== undefined ? { line: err.location.line } : {}),
              ...(err.location?.column !== undefined ? { column: err.location.column } : {}),
              message: err.text,
            }))
          : [
              {
                stage: "esbuild_compile",
                severity: "error",
                file: input.sourcePath,
                message: error instanceof Error ? error.message : String(error),
              },
            ];
      return {
        ok: false,
        cacheHit: false,
        skippedFullBaseRebuild: true,
        receipt: null,
        diagnostics,
        failureStage: "esbuild_compile",
        compileMs: Number((performance.now() - started).toFixed(3)),
      };
    }

    // Controlled modules MUST satisfy static simulation purity checks; opaque_unknown uses the conservative escape hatch.
    if (contract.capabilityMode === "controlled") {
      const purityDiagnostics = inspectControlledPurity(compiledCode, input.sourcePath);
      if (purityDiagnostics.length > 0) {
        this.failedCompileCount += 1;
        return {
          ok: false,
          cacheHit: false,
          skippedFullBaseRebuild: true,
          receipt: null,
          diagnostics: purityDiagnostics,
          failureStage: "static_purity_check",
          compileMs: Number((performance.now() - started).toFixed(3)),
        };
      }
    }

    const compileMs = Number((performance.now() - started).toFixed(3));
    const receipt: IncrementalModuleCompilationReceipt = {
      schemaVersion: 1,
      receiptId,
      moduleId: input.moduleId,
      sourcePath: input.sourcePath,
      sourceDigest,
      dependencyFingerprint,
      contractFingerprint,
      baseRuntimeFingerprint,
      compilerVersion: this.compilerVersion,
      compiledCodeDigest: sha256Hex(compiledCode),
      compiledCode,
      contract,
      verificationPolicy,
      skippedFullBaseRebuild: true,
      compileMs,
      createdAt: new Date().toISOString(),
    };

    // Only successful compiled receipts enter the positive cache.
    this.receiptCache.set(receiptId, receipt);
    while (this.receiptCache.size > this.maxCachedReceipts) {
      const oldest = this.receiptCache.keys().next().value;
      if (!oldest) break;
      this.receiptCache.delete(oldest);
    }
    this.fullBaseBuildsSkipped += 1;

    return {
      ok: true,
      cacheHit: false,
      skippedFullBaseRebuild: true,
      receipt: structuredClone(receipt),
      diagnostics: [],
      compileMs,
    };
  }

  /**
   * End-to-end incremental compile + BehaviorModule validation + tick-boundary hot-swap gate.
   *
   * Outcomes:
   * - `applied_live`: controlled module compiled/cached & migrated cleanly at tick boundary without restarting;
   * - `deferred_next_restart`: `migrate()` returned `restart_required` or `opaque_unknown` escape hatch triggered —
   *   active running version continues undisturbed and the new version is staged for the next restart;
   * - `rejected_preserved_active`: contract/compile/purity/export/migration error — active running version has zero
   *   pollution and the failed candidate is stored for recovery and continued fixing.
   */
  async compileAndHotSwap(
    host: LiveModuleSessionHost,
    input: IncrementalModuleCompileInput,
  ): Promise<ModuleHotSwapResult> {
    input = { ...input, contract: structuredClone(input.contract), ...(input.dependencyFiles ? { dependencyFiles: { ...input.dependencyFiles } } : {}) };
    const versions = hostGenerations.get(host) ?? new Map<string, number>();
    hostGenerations.set(host, versions);
    const generation = (versions.get(input.moduleId) ?? 0) + 1;
    versions.set(input.moduleId, generation);
    const assertCurrent = () => {
      input.signal?.throwIfAborted();
      if (versions.get(input.moduleId) !== generation) throw new Error("Module candidate was superseded");
    };
    const started = performance.now();
    const activeBefore = host.getActiveModule(input.moduleId);
    const activeModuleDigestBefore = activeBefore?.sourceDigest ?? null;
    const sourceDigest = sha256Hex(input.sourceCode);

    const compiled = await this.compileModule(input);
    if (!compiled.ok || !compiled.receipt) {
      const fallbackPolicy = (() => {
        const parsed = BehaviorModuleContractSchema.safeParse(input.contract);
        return parsed.success
          ? classifyModuleVerificationPolicy(parsed.data)
          : classifyModuleVerificationPolicy({
              id: input.moduleId || "invalid-module",
              version: "0.0.0",
              stateSchemaVersion: 1,
              capabilityMode: "opaque_unknown",
              declaredCapabilities: [],
              declaredEditableProps: [],
              declaredParameters: [],
              conservativeReason: "Invalid behavior module contract rejected prior to runtime entry.",
            });
      })();

      const recoverableCandidate = this.saveRecoverableCandidate({
        ...input,
        moduleId: input.moduleId,
        sourcePath: input.sourcePath,
        sourceCode: input.sourceCode,
        sourceDigest,
        contract: input.contract,
        failureStage: compiled.failureStage ?? "esbuild_compile",
        diagnostics: compiled.diagnostics,
        preservedActiveModuleDigest: activeModuleDigestBefore,
      });

      return {
        outcome: "rejected_preserved_active",
        moduleId: input.moduleId,
        receipt: null,
        cacheHit: compiled.cacheHit,
        skippedFullBaseRebuild: compiled.skippedFullBaseRebuild,
        activeVersionPreserved: true,
        activeModuleDigestBefore,
        activeModuleDigestAfter: activeModuleDigestBefore,
        verificationPolicy: fallbackPolicy,
        requiresFullValidation: fallbackPolicy.requiresFullValidation,
        diagnostics: compiled.diagnostics,
        recoverableCandidate,
        compileMs: Number((performance.now() - started).toFixed(3)),
      };
    }

    const receipt = compiled.receipt;
    let rawInstance: unknown;
    try {
      assertCurrent();
      if (input.candidateInstance) {
        rawInstance = input.candidateInstance;
      } else if (input.instantiateFromCompiled) {
        rawInstance = await input.instantiateFromCompiled(receipt.compiledCode, structuredClone(receipt));
      } else {
        rawInstance = await instantiateIsolatedBehaviorModule(receipt);
      }
      assertCurrent();
    } catch (error) {
      const diagnostics: IncrementalCompileDiagnostic[] = [
        {
          stage: "runtime_export_validation",
          severity: "error",
          file: input.sourcePath,
          message: `Failed to instantiate compiled module "${input.moduleId}": ${error instanceof Error ? error.message : String(error)}`,
        },
      ];
      const recoverableCandidate = this.saveRecoverableCandidate({
        ...input,
        moduleId: input.moduleId,
        sourcePath: input.sourcePath,
        sourceCode: input.sourceCode,
        sourceDigest,
        contract: input.contract,
        failureStage: "runtime_export_validation",
        diagnostics,
        preservedActiveModuleDigest: activeModuleDigestBefore,
      });
      return {
        outcome: "rejected_preserved_active",
        moduleId: input.moduleId,
        receipt,
        cacheHit: compiled.cacheHit,
        skippedFullBaseRebuild: true,
        activeVersionPreserved: true,
        activeModuleDigestBefore,
        activeModuleDigestAfter: activeModuleDigestBefore,
        verificationPolicy: receipt.verificationPolicy,
        requiresFullValidation: receipt.verificationPolicy.requiresFullValidation,
        diagnostics,
        recoverableCandidate,
        compileMs: Number((performance.now() - started).toFixed(3)),
      };
    }

    const validated = validateBehaviorModuleInstance(rawInstance, input.moduleId, input.sourcePath);
    if (validated.ok && validated.instance.contract) {
      const exported = BehaviorModuleContractSchema.safeParse({ ...validated.instance.contract, codeDigest: receipt.sourceDigest });
      if (!exported.success || canonicalJson(exported.data) !== canonicalJson(receipt.contract)) {
        return this.rejectRuntimeCandidate(input, receipt, compiled.cacheHit, activeModuleDigestBefore, "Exported module contract differs from the compiled receipt");
      }
    }
    if (!validated.ok) {
      const recoverableCandidate = this.saveRecoverableCandidate({
        ...input,
        moduleId: input.moduleId,
        sourcePath: input.sourcePath,
        sourceCode: input.sourceCode,
        sourceDigest,
        contract: input.contract,
        failureStage: "runtime_export_validation",
        diagnostics: validated.diagnostics,
        preservedActiveModuleDigest: activeModuleDigestBefore,
      });
      return {
        outcome: "rejected_preserved_active",
        moduleId: input.moduleId,
        receipt,
        cacheHit: compiled.cacheHit,
        skippedFullBaseRebuild: true,
        activeVersionPreserved: true,
        activeModuleDigestBefore,
        activeModuleDigestAfter: activeModuleDigestBefore,
        verificationPolicy: receipt.verificationPolicy,
        requiresFullValidation: receipt.verificationPolicy.requiresFullValidation,
        diagnostics: validated.diagnostics,
        recoverableCandidate,
        compileMs: Number((performance.now() - started).toFixed(3)),
      };
    }

    const nextRecord: ActiveBehaviorModuleRecord = {
      moduleId: input.moduleId, contract: receipt.contract,
      sourceDigest: receipt.sourceDigest, instance: validated.instance,
    };
    const aggregatePolicy = resolveSessionVerificationPolicy([
      ...host.listActiveContracts().filter((c) => c.id !== input.moduleId), receipt.contract,
    ]);
    try {
      assertCurrent();
      // RuntimeSession owns the tick-boundary lock, snapshot isolation, parameter
      // registry and monotonic revisions. Never maintain a second migration engine.
      const result = host.hotSwapCompiledModule(nextRecord, receipt);
      if (result.status !== "migrated" && result.reason?.startsWith("Migration threw:")) {
        return this.rejectRuntimeCandidate(input, receipt, compiled.cacheHit, activeModuleDigestBefore, result.reason, "migration_error");
      }
      return {
        outcome: result.status === "migrated" ? "applied_live" : "deferred_next_restart",
        moduleId: input.moduleId, receipt, cacheHit: compiled.cacheHit, skippedFullBaseRebuild: true,
        activeVersionPreserved: result.activeVersionPreserved,
        activeModuleDigestBefore,
        activeModuleDigestAfter: result.status === "migrated" ? receipt.sourceDigest : activeModuleDigestBefore,
        ...(activeBefore ? { fromSchemaVersion: activeBefore.contract.stateSchemaVersion } : {}),
        toSchemaVersion: receipt.contract.stateSchemaVersion,
        verificationPolicy: aggregatePolicy, requiresFullValidation: aggregatePolicy.requiresFullValidation,
        ...(result.status !== "migrated" ? { deferredReason: result.reason } : {}),
        diagnostics: [], compileMs: Number((performance.now() - started).toFixed(3)),
      };
    } catch (error) {
      return this.rejectRuntimeCandidate(input, receipt, compiled.cacheHit, activeModuleDigestBefore, error instanceof Error ? error.message : String(error));
    }
  }

  private rejectRuntimeCandidate(input: IncrementalModuleCompileInput, receipt: IncrementalModuleCompilationReceipt, cacheHit: boolean, digest: string | null, message: string, stage: IncrementalCompileFailureStage = "runtime_export_validation"): ModuleHotSwapResult {
    const diagnostics: IncrementalCompileDiagnostic[] = [{ stage, severity: "error", message }];
    return { outcome: "rejected_preserved_active", moduleId: input.moduleId, receipt, cacheHit, skippedFullBaseRebuild: true, activeVersionPreserved: true,
      activeModuleDigestBefore: digest, activeModuleDigestAfter: digest, verificationPolicy: receipt.verificationPolicy, requiresFullValidation: receipt.verificationPolicy.requiresFullValidation, diagnostics, compileMs: receipt.compileMs,
      recoverableCandidate: this.saveRecoverableCandidate({ ...input, sourceDigest: receipt.sourceDigest, failureStage: stage, diagnostics, preservedActiveModuleDigest: digest }) };
  }
}

export interface PendingRestartModuleEntry {
  readonly moduleId: string;
  readonly record: ActiveBehaviorModuleRecord;
  readonly receipt: IncrementalModuleCompilationReceipt;
  readonly reason: string;
}

/**
 * Self-contained deterministic live session host implementing tick-boundary execution,
 * isolated state snapshots, live hot-swap commit, and deferred next-restart activation.
 */
export class LiveBehaviorModuleHost implements LiveModuleSessionHost {
  private busy = false;
  private runtime: RuntimeSession;
  private readonly activeModules = new Map<string, ActiveBehaviorModuleRecord>();
  private readonly pendingRestart = new Map<string, PendingRestartModuleEntry>();
  private readonly document: RuntimeGameDocument;

  constructor(options?: { readonly initContext?: unknown; readonly document?: unknown }) {
    this.document = deepCloneJsonSafe(options?.document ?? { schemaVersion: 1, projectId: "live-session" }) as RuntimeGameDocument;
    this.runtime = new RuntimeSession();
    this.runtime.load(this.document, []);
  }

  private runtimeModule(record: ActiveBehaviorModuleRecord): RuntimeBehaviorModule {
    const instance = record.instance;
    const contract = BehaviorModuleContractSchema.parse(record.contract);
    if (contract.id !== record.moduleId) throw new Error("Module record ID mismatch");
    const checkedSnapshot = (state: unknown) => {
      const snap = deepCloneJsonSafe(instance.snapshot(deepCloneJsonSafe(state)));
      if (!snap || snap.moduleId !== record.moduleId || snap.schemaVersion !== contract.stateSchemaVersion ||
          !Number.isSafeInteger(snap.tick) || snap.tick < 0 || snap.data === undefined) throw new Error("Invalid migrated module snapshot");
      return snap;
    };
    return {
      contract: JSON.parse(JSON.stringify(contract)) as RuntimeBehaviorModule["contract"],
      init: (ctx, doc) => {
        const state = instance.init(ctx, doc);
        if (state === undefined) throw new Error("Module init returned undefined");
        return deepCloneJsonSafe(state);
      },
      step: (state, actions, dt, ctx) => instance.step(state, actions, dt, ctx) as ReturnType<RuntimeBehaviorModule["step"]>,
      snapshot: checkedSnapshot,
      restore: (snap) => instance.restore(snap),
      migrate: (snap, version) => {
        const state = instance.migrate(deepCloneJsonSafe(snap), version);
        if (isMigrationRestartRequired(state)) return state;
        if (state === undefined) throw new Error("Migration returned undefined");
        const captured = deepCloneJsonSafe(state);
        const roundTrip = instance.restore(checkedSnapshot(captured));
        if (roundTrip === undefined || canonicalJson(deepCloneJsonSafe(roundTrip)) !== canonicalJson(captured)) throw new Error("Migration snapshot/restore round-trip failed");
        return captured;
      },
      present: (state, alpha, view) => instance.present(state, alpha, view),
    };
  }

  mountModule(record: ActiveBehaviorModuleRecord): void {
    if (this.busy) throw new Error("Cannot mount during a runtime callback");
    if (this.getCurrentTick() !== 0) throw new Error("Mount modules before starting playback");
    const records = [...this.activeModules.values()].filter((m) => m.moduleId !== record.moduleId).concat(record);
    const next = new RuntimeSession();
    this.busy = true;
    try { next.load(this.document, records.map((r) => this.runtimeModule(r))); }
    finally { this.busy = false; }
    this.runtime = next;
    this.activeModules.set(record.moduleId, Object.freeze({ ...record, contract: structuredClone(record.contract) }));
  }

  getCurrentTick(): number { return this.runtime.snapshot().tick; }
  getRuntimeSnapshot() { return this.runtime.snapshot(); }
  getActiveModule(moduleId: string): ActiveBehaviorModuleRecord | undefined {
    const found = this.activeModules.get(moduleId);
    return found ? { ...found, contract: structuredClone(found.contract) } : undefined;
  }
  getActiveState<TState = unknown>(moduleId: string): TState | undefined {
    return this.runtime.getModuleState<TState>(moduleId) as TState | undefined;
  }
  listActiveContracts(): readonly BehaviorModuleContract[] {
    return [...this.activeModules.values()].map((m) => structuredClone(m.contract));
  }
  listPendingRestartModules(): readonly PendingRestartModuleEntry[] {
    return [...this.pendingRestart.values()].map((p) => ({ ...p, record: { ...p.record, contract: structuredClone(p.record.contract) }, receipt: structuredClone(p.receipt) }));
  }
  snapshotActiveModule(moduleId: string): VersionedModuleState | undefined {
    return this.runtime.snapshot().moduleSnapshots[moduleId];
  }
  stepTick(actionsAtTick: readonly unknown[] = [], fixedDt = 1 / 60) {
    if (this.busy) throw new Error("Cannot step during a runtime callback");
    const tick = this.getCurrentTick() + 1;
    return this.runtime.step(actionsAtTick.map((a) => ({ ...(a as RuntimeInputActionFrameEvent), tick })), fixedDt);
  }
  private stageModuleForNextRestart(moduleId: string, record: ActiveBehaviorModuleRecord, receipt: IncrementalModuleCompilationReceipt, reason: string): void {
    this.pendingRestart.set(moduleId, { moduleId, record, receipt: structuredClone(receipt), reason });
  }
  hotSwapCompiledModule(record: ActiveBehaviorModuleRecord, receipt: IncrementalModuleCompilationReceipt): RuntimeHotSwapResult {
    if (this.busy) throw new Error("Cannot hot swap during a runtime callback");
    this.busy = true;
    let result: RuntimeHotSwapResult;
    try { result = this.runtime.hotSwapModule(this.runtimeModule(record)); }
    finally { this.busy = false; }
    if (result.status === "migrated") {
      this.activeModules.set(record.moduleId, { ...record, contract: structuredClone(record.contract) });
      this.pendingRestart.delete(record.moduleId);
    } else if (!result.reason?.startsWith("Migration threw:")) {
      this.stageModuleForNextRestart(record.moduleId, record, receipt, result.reason ?? "Restart required");
    }
    return result;
  }

  restartNextRun(options?: { readonly fullValidationPassed?: boolean }): { readonly appliedDeferredModuleIds: readonly string[]; readonly tick: number } {
    if (this.busy) throw new Error("Cannot restart during a runtime callback");
    if ([...this.pendingRestart.values()].some((p) => p.receipt.verificationPolicy.requiresFullValidation) && !options?.fullValidationPassed) throw new Error("Deferred opaque modules require full validation before restart");
    const records = new Map(this.activeModules);
    for (const [id, pending] of this.pendingRestart) records.set(id, pending.record);
    // Build all fresh states before touching the current running session.
    const next = new RuntimeSession();
    this.busy = true;
    try { next.load({ ...this.document, documentRevision: this.runtime.snapshot().documentRevision + 1 }, [...records.values()].map((r) => this.runtimeModule(r))); }
    finally { this.busy = false; }
    const appliedDeferredModuleIds = [...this.pendingRestart.keys()];
    this.runtime = next;
    this.activeModules.clear();
    for (const [id, record] of records) this.activeModules.set(id, record);
    this.pendingRestart.clear();
    return { appliedDeferredModuleIds, tick: this.getCurrentTick() };
  }
}
