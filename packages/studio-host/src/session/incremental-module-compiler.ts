import { randomUUID } from "node:crypto";
import path from "node:path";
import { performance } from "node:perf_hooks";
import * as esbuild from "esbuild";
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
  getActiveModule(moduleId: string): ActiveBehaviorModuleRecord | undefined;
  listActiveContracts(): readonly BehaviorModuleContract[];
  snapshotActiveModule(moduleId: string): VersionedModuleState | undefined;
  commitLiveModuleSwap(
    moduleId: string,
    nextRecord: ActiveBehaviorModuleRecord,
    migratedState: unknown,
    receipt: IncrementalModuleCompilationReceipt,
  ): void;
  stageModuleForNextRestart(
    moduleId: string,
    nextRecord: ActiveBehaviorModuleRecord,
    receipt: IncrementalModuleCompilationReceipt,
    reason: string,
  ): void;
}

export interface IncrementalModuleCompileInput {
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
  /** Optional direct runtime instance or factory override (otherwise dynamically imports compiled ESM). */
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
  return JSON.parse(JSON.stringify(value)) as T;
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

async function importCompiledModuleFromEsm(
  compiledCode: string,
  receipt: IncrementalModuleCompilationReceipt,
): Promise<unknown> {
  const payload = `${compiledCode}\n//# sourceURL=${receipt.sourcePath}?digest=${receipt.compiledCodeDigest.slice(0, 12)}\n`;
  const url = `data:text/javascript;base64,${Buffer.from(payload, "utf8").toString("base64")}`;
  const mod = (await import(url)) as Record<string, unknown>;
  if (typeof mod.createBehaviorModule === "function") {
    return (mod.createBehaviorModule as () => unknown)();
  }
  if (mod.behaviorModule && typeof mod.behaviorModule === "object") {
    return mod.behaviorModule;
  }
  if (typeof mod.default === "function") {
    return (mod.default as () => unknown)();
  }
  if (mod.default && typeof mod.default === "object") {
    return mod.default;
  }
  return mod;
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
    this.maxCachedReceipts = Math.max(4, options?.maxCachedReceipts ?? 64);
    this.maxRecoverableCandidates = Math.max(4, options?.maxRecoverableCandidates ?? 32);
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
  }): RecoverableModuleCandidate {
    const candidate: RecoverableModuleCandidate = {
      candidateId: `modcand-${randomUUID().slice(0, 12)}`,
      moduleId: params.moduleId,
      sourcePath: params.sourcePath,
      sourceCode: params.sourceCode,
      sourceDigest: params.sourceDigest,
      contract: structuredClone(params.contract),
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
    const started = performance.now();
    this.compileCalls += 1;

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
      const transformed = await esbuild.transform(input.sourceCode, {
        loader: resolveEsbuildLoader(input.sourcePath),
        format: "esm",
        target: "es2022",
        sourcefile: input.sourcePath,
      });
      compiledCode = transformed.code;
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
      if (input.candidateInstance) {
        rawInstance = input.candidateInstance;
      } else if (input.instantiateFromCompiled) {
        rawInstance = await input.instantiateFromCompiled(receipt.compiledCode, receipt);
      } else {
        rawInstance = await importCompiledModuleFromEsm(receipt.compiledCode, receipt);
      }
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
    if (!validated.ok) {
      const recoverableCandidate = this.saveRecoverableCandidate({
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
      moduleId: input.moduleId,
      contract: receipt.contract,
      sourceDigest: receipt.sourceDigest,
      instance: validated.instance,
    };

    // Aggregate session policy across existing active modules + candidate module (fails closed on any opaque_unknown).
    const otherActiveContracts = host
      .listActiveContracts()
      .filter((c) => c.id !== input.moduleId);
    const aggregatePolicy = resolveSessionVerificationPolicy([
      ...otherActiveContracts,
      receipt.contract,
    ]);

    // Case 1: opaque_unknown escape hatch OR session policy disallows hot-swap -> conservative deferred_next_restart!
    if (receipt.contract.capabilityMode === "opaque_unknown" || !aggregatePolicy.allowHotSwap) {
      const reason =
        receipt.contract.conservativeReason ??
        aggregatePolicy.reasons[0] ??
        `Module "${input.moduleId}" is in opaque_unknown mode and requires conservative restart.`;
      host.stageModuleForNextRestart(input.moduleId, nextRecord, receipt, reason);
      return {
        outcome: "deferred_next_restart",
        moduleId: input.moduleId,
        receipt,
        cacheHit: compiled.cacheHit,
        skippedFullBaseRebuild: true,
        activeVersionPreserved: true,
        activeModuleDigestBefore,
        activeModuleDigestAfter: activeModuleDigestBefore,
        ...(activeBefore ? { fromSchemaVersion: activeBefore.contract.stateSchemaVersion } : {}),
        toSchemaVersion: receipt.contract.stateSchemaVersion,
        verificationPolicy: aggregatePolicy,
        requiresFullValidation: true,
        deferredReason: reason,
        diagnostics: [],
        compileMs: Number((performance.now() - started).toFixed(3)),
      };
    }

    // Case 2: Module is not currently loaded in active session -> stage cleanly for next restart.
    if (!activeBefore) {
      const reason = `Module "${input.moduleId}" is not currently loaded in active runtime; staged for next restart.`;
      host.stageModuleForNextRestart(input.moduleId, nextRecord, receipt, reason);
      return {
        outcome: "deferred_next_restart",
        moduleId: input.moduleId,
        receipt,
        cacheHit: compiled.cacheHit,
        skippedFullBaseRebuild: true,
        activeVersionPreserved: true,
        activeModuleDigestBefore: null,
        activeModuleDigestAfter: null,
        toSchemaVersion: receipt.contract.stateSchemaVersion,
        verificationPolicy: aggregatePolicy,
        requiresFullValidation: aggregatePolicy.requiresFullValidation,
        deferredReason: reason,
        diagnostics: [],
        compileMs: Number((performance.now() - started).toFixed(3)),
      };
    }

    // Case 3: Active controlled module -> snapshot isolated copy & execute tick-boundary `migrate()`!
    const fromSchemaVersion = activeBefore.contract.stateSchemaVersion;
    const toSchemaVersion = receipt.contract.stateSchemaVersion;
    const rawSnapshot = host.snapshotActiveModule(input.moduleId);
    if (!rawSnapshot) {
      const reason = `Active module "${input.moduleId}" produced no restorable snapshot; staged for next restart.`;
      host.stageModuleForNextRestart(input.moduleId, nextRecord, receipt, reason);
      return {
        outcome: "deferred_next_restart",
        moduleId: input.moduleId,
        receipt,
        cacheHit: compiled.cacheHit,
        skippedFullBaseRebuild: true,
        activeVersionPreserved: true,
        activeModuleDigestBefore,
        activeModuleDigestAfter: activeModuleDigestBefore,
        fromSchemaVersion,
        toSchemaVersion,
        verificationPolicy: aggregatePolicy,
        requiresFullValidation: aggregatePolicy.requiresFullValidation,
        deferredReason: reason,
        diagnostics: [],
        compileMs: Number((performance.now() - started).toFixed(3)),
      };
    }

    const isolatedSnapshot = deepCloneJsonSafe(rawSnapshot);
    let migrated: ModuleMigrationResult<unknown>;
    try {
      migrated = validated.instance.migrate(isolatedSnapshot, fromSchemaVersion);
    } catch (error) {
      const diagnostics: IncrementalCompileDiagnostic[] = [
        {
          stage: "migration_error",
          severity: "error",
          file: input.sourcePath,
          message: `BehaviorModule.migrate() threw at tick ${host.getCurrentTick()}: ${error instanceof Error ? error.message : String(error)}`,
        },
      ];
      const recoverableCandidate = this.saveRecoverableCandidate({
        moduleId: input.moduleId,
        sourcePath: input.sourcePath,
        sourceCode: input.sourceCode,
        sourceDigest,
        contract: input.contract,
        failureStage: "migration_error",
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
        fromSchemaVersion,
        toSchemaVersion,
        verificationPolicy: aggregatePolicy,
        requiresFullValidation: aggregatePolicy.requiresFullValidation,
        diagnostics,
        recoverableCandidate,
        compileMs: Number((performance.now() - started).toFixed(3)),
      };
    }

    if (isMigrationRestartRequired(migrated)) {
      host.stageModuleForNextRestart(input.moduleId, nextRecord, receipt, migrated.reason);
      return {
        outcome: "deferred_next_restart",
        moduleId: input.moduleId,
        receipt,
        cacheHit: compiled.cacheHit,
        skippedFullBaseRebuild: true,
        activeVersionPreserved: true,
        activeModuleDigestBefore,
        activeModuleDigestAfter: activeModuleDigestBefore,
        fromSchemaVersion,
        toSchemaVersion,
        verificationPolicy: aggregatePolicy,
        requiresFullValidation: aggregatePolicy.requiresFullValidation,
        deferredReason: migrated.reason,
        diagnostics: [],
        compileMs: Number((performance.now() - started).toFixed(3)),
      };
    }

    // Verify migrated state is cleanly serializable and accepted by nextModule.snapshot/restore before committing live swap!
    let verifiedMigratedState: unknown;
    try {
      if (migrated === undefined) {
        throw new Error(`BehaviorModule.migrate() returned undefined for module "${input.moduleId}".`);
      }
      verifiedMigratedState = deepCloneJsonSafe(migrated);
      const sanitySnap = validated.instance.snapshot(verifiedMigratedState);
      if (!sanitySnap || typeof sanitySnap !== "object" || sanitySnap.moduleId !== input.moduleId) {
        throw new Error(`Migrated snapshot verification failed for module "${input.moduleId}".`);
      }
      const restoredCheck = validated.instance.restore(deepCloneJsonSafe(sanitySnap));
      if (restoredCheck === undefined) {
        throw new Error(`Migrated restore round-trip returned undefined for module "${input.moduleId}".`);
      }
    } catch (error) {
      const diagnostics: IncrementalCompileDiagnostic[] = [
        {
          stage: "migration_error",
          severity: "error",
          file: input.sourcePath,
          message: `Migrated state validation failed: ${error instanceof Error ? error.message : String(error)}`,
        },
      ];
      const recoverableCandidate = this.saveRecoverableCandidate({
        moduleId: input.moduleId,
        sourcePath: input.sourcePath,
        sourceCode: input.sourceCode,
        sourceDigest,
        contract: input.contract,
        failureStage: "migration_error",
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
        fromSchemaVersion,
        toSchemaVersion,
        verificationPolicy: aggregatePolicy,
        requiresFullValidation: aggregatePolicy.requiresFullValidation,
        diagnostics,
        recoverableCandidate,
        compileMs: Number((performance.now() - started).toFixed(3)),
      };
    }

    host.commitLiveModuleSwap(input.moduleId, nextRecord, verifiedMigratedState, receipt);

    return {
      outcome: "applied_live",
      moduleId: input.moduleId,
      receipt,
      cacheHit: compiled.cacheHit,
      skippedFullBaseRebuild: true,
      activeVersionPreserved: false,
      activeModuleDigestBefore,
      activeModuleDigestAfter: receipt.sourceDigest,
      fromSchemaVersion,
      toSchemaVersion,
      verificationPolicy: aggregatePolicy,
      requiresFullValidation: aggregatePolicy.requiresFullValidation,
      diagnostics: [],
      compileMs: Number((performance.now() - started).toFixed(3)),
    };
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
  private tick = 0;
  private readonly activeModules = new Map<string, ActiveBehaviorModuleRecord>();
  private readonly activeStates = new Map<string, unknown>();
  private readonly pendingRestart = new Map<string, PendingRestartModuleEntry>();
  private readonly initContext: unknown;
  private readonly document: unknown;

  constructor(options?: { readonly initContext?: unknown; readonly document?: unknown }) {
    this.initContext = options?.initContext ?? { seed: 42, fixedDt: 1 / 60 };
    this.document = options?.document ?? { schemaVersion: 1, projectId: "live-session" };
  }

  mountModule(record: ActiveBehaviorModuleRecord): void {
    const parsed = BehaviorModuleContractSchema.parse(record.contract);
    const normalized: ActiveBehaviorModuleRecord = {
      ...record,
      contract: parsed,
    };
    const initialState = deepCloneJsonSafe(normalized.instance.init(this.initContext, this.document));
    this.activeModules.set(normalized.moduleId, normalized);
    this.activeStates.set(normalized.moduleId, initialState);
    this.pendingRestart.delete(normalized.moduleId);
  }

  getCurrentTick(): number {
    return this.tick;
  }

  getActiveModule(moduleId: string): ActiveBehaviorModuleRecord | undefined {
    return this.activeModules.get(moduleId);
  }

  getActiveState<TState = unknown>(moduleId: string): TState | undefined {
    const st = this.activeStates.get(moduleId);
    return st === undefined ? undefined : (deepCloneJsonSafe(st) as TState);
  }

  listActiveContracts(): readonly BehaviorModuleContract[] {
    return [...this.activeModules.values()].map((m) => m.contract);
  }

  listPendingRestartModules(): readonly PendingRestartModuleEntry[] {
    return [...this.pendingRestart.values()];
  }

  snapshotActiveModule(moduleId: string): VersionedModuleState | undefined {
    const mod = this.activeModules.get(moduleId);
    if (!mod) return undefined;
    const state = this.activeStates.get(moduleId);
    return deepCloneJsonSafe(mod.instance.snapshot(deepCloneJsonSafe(state)));
  }

  stepTick(actionsAtTick: readonly unknown[] = [], fixedDt = 1 / 60): {
    readonly tick: number;
    readonly events: readonly unknown[];
  } {
    this.tick += 1;
    const events: unknown[] = [];
    for (const [moduleId, mod] of this.activeModules) {
      const prevState = deepCloneJsonSafe(this.activeStates.get(moduleId));
      const out = mod.instance.step(prevState, actionsAtTick, fixedDt, { tick: this.tick, fixedDt });
      this.activeStates.set(moduleId, deepCloneJsonSafe(out.state));
      events.push(...out.events);
    }
    return { tick: this.tick, events };
  }

  commitLiveModuleSwap(
    moduleId: string,
    nextRecord: ActiveBehaviorModuleRecord,
    migratedState: unknown,
  ): void {
    this.activeModules.set(moduleId, nextRecord);
    this.activeStates.set(moduleId, deepCloneJsonSafe(migratedState));
    this.pendingRestart.delete(moduleId);
  }

  stageModuleForNextRestart(
    moduleId: string,
    nextRecord: ActiveBehaviorModuleRecord,
    receipt: IncrementalModuleCompilationReceipt,
    reason: string,
  ): void {
    this.pendingRestart.set(moduleId, {
      moduleId,
      record: nextRecord,
      receipt,
      reason,
    });
  }

  /**
   * Starts the next play run cleanly, applying any modules previously staged as `deferred_next_restart`.
   */
  restartNextRun(): { readonly appliedDeferredModuleIds: readonly string[]; readonly tick: number } {
    this.tick = 0;
    const appliedDeferredModuleIds: string[] = [];
    for (const [moduleId, pending] of this.pendingRestart) {
      this.activeModules.set(moduleId, pending.record);
      appliedDeferredModuleIds.push(moduleId);
    }
    this.pendingRestart.clear();
    for (const [moduleId, mod] of this.activeModules) {
      const freshState = deepCloneJsonSafe(mod.instance.init(this.initContext, this.document));
      this.activeStates.set(moduleId, freshState);
    }
    return { appliedDeferredModuleIds, tick: this.tick };
  }
}
