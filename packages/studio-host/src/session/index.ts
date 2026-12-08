export {
  CreatorSession,
  createMediaJobAndIntakeAssetVerifier,
  type AckStageRevisionInput,
  type AckStageRevisionResult,
  type CreateCheckpointOptions,
  type CreatorCheckpointRecord,
  type CreatorSessionOpenOptions,
  type RuntimeProjectedEntityInput,
  type VerifiedAssetAdoptionCheckInput,
  type VerifiedAssetAdoptionCheckResult,
  type VerifiedAssetAdoptionVerifier,
  type VerifiedAssetIntakeRecord,
} from "./creator-session.js";

export {
  createHostProjectMediaContext,
  openHostCreatorSession,
  preparePromotedAssetSlotSync,
  syncStagedAssetsIntoCheckpointDir,
  type HostProjectMediaContext,
  type HostProjectMediaContextOptions,
  type StagedSlotProvenance,
} from "./host-asset-adoption.js";

export {
  resolveDeclaredNaturalLanguageEdit,
  type ResolveNaturalLanguageEditInput,
} from "./natural-language-edit-router.js";

export {
  adoptAndPromoteViaCreatorSessionOp,
  prepareVerifiedRasterSlotTarget,
  resolveEligibleSessionAssetSlot,
  stageBaselineSlotBytesForUndo,
  type EligibleSessionSlotContext,
  type SessionAssetAdoptionOutcome,
} from "./session-asset-adoption-router.js";

export {
  CompilationReceiptCache,
  computeWorkspaceCompilationIdentity,
  type CompilationCacheIoTelemetry,
  type CompilationCacheStats,
  type CompilationIoPhaseMetrics,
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
