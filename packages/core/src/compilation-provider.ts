import type { BuiltArtifact, EngineAdapter, RunLimits, ValidationReport } from "@pressmake/protocol";

export interface OrchestratorCompilationResult {
  readonly validation: ValidationReport;
  readonly artifact?: BuiltArtifact;
  readonly cacheHit?: boolean;
  readonly receiptId?: string;
}

/**
 * Thin dependency-injection contract allowing a host (e.g. `StudioHost`'s shared
 * `CompilationReceiptCache`) to supply unified single-pass `validateAndBuild` receipts
 * to `TurnOrchestrator` without placing caching or engine details inside `orchestrator.ts`.
 */
export interface OrchestratorCompilationProvider {
  validateAndBuild(params: {
    readonly engine: EngineAdapter;
    readonly workspaceDir: string;
    readonly outDir: string;
    readonly limits: RunLimits;
  }): Promise<OrchestratorCompilationResult>;
}
