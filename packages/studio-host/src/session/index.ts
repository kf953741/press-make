export {
  CreatorSession,
  type AckStageRevisionInput,
  type AckStageRevisionResult,
  type CreateCheckpointOptions,
  type CreatorCheckpointRecord,
  type CreatorSessionOpenOptions,
  type RuntimeProjectedEntityInput,
} from "./creator-session.js";

export {
  resolveDeclaredNaturalLanguageEdit,
  type ResolveNaturalLanguageEditInput,
} from "./natural-language-edit-router.js";

export {
  CompilationReceiptCache,
  computeWorkspaceCompilationIdentity,
  type CompilationCacheStats,
  type WorkspaceCompilationIdentityResult,
} from "./compilation-receipt-cache.js";

export {
  IncrementalModuleCompiler,
  LiveBehaviorModuleHost,
  type ActiveBehaviorModuleRecord,
  type IncrementalBehaviorModuleInstance,
  type IncrementalCompileDiagnostic,
  type IncrementalCompileFailureStage,
  type IncrementalCompilerStats,
  type IncrementalModuleCompilationReceipt,
  type IncrementalModuleCompileInput,
  type IncrementalModuleCompileResult,
  type IncrementalModuleCompilerOptions,
  type LiveModuleSessionHost,
  type ModuleHotSwapOutcome,
  type ModuleHotSwapResult,
  type PendingRestartModuleEntry,
  type RecoverableModuleCandidate,
} from "./incremental-module-compiler.js";

export {
  PHASE1_FIXTURES,
  createPhase1LiveStageMirror,
  materializePhase1FixtureWorkspace,
  type Phase1FixtureDefinition,
  type Phase1FixtureId,
  type Phase1LiveStageMirror,
} from "./phase1-fixtures.js";
