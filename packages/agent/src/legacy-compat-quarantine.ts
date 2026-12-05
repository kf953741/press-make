/**
 * Quarantined Legacy Tool Surface Compatibility Layer (ADR-006).
 *
 * - Concentrates `PRESSMAKE_TOOL_SURFACE=legacy` and `LEGACY_TO_UNIFIED_TOOL_MAP` in one read-only
 *   compatibility quarantine so no new business feature can dual-write into legacy tool names.
 * - Preserves 100% backward compatibility for existing fixtures, saved sessions, and legacy callers
 *   while enforcing clear retirement criteria.
 */

export type HostToolSurface = "unified" | "legacy";

export const DEFAULT_TOOL_SURFACE: HostToolSurface = "unified";

export const QUARANTINED_UNIFIED_TOOL_NAMES = Object.freeze([
  "pressmake_context",
  "pressmake_asset",
  "pressmake_audio",
  "pressmake_tuning",
  "pressmake_verify",
  "pressmake_plan",
  "pressmake_godot",
] as const);

export type QuarantinedUnifiedToolTarget = (typeof QUARANTINED_UNIFIED_TOOL_NAMES)[number];

export interface LegacyToolQuarantineEntry {
  readonly tool: QuarantinedUnifiedToolTarget;
  readonly action?: string;
  readonly canonicalOperationId: string;
  readonly deprecated: true;
  readonly replacement: string;
}

export interface LegacySurfaceRetirementPolicy {
  readonly status: "quarantined_deprecated";
  readonly forbidNewBusinessDualWrite: true;
  readonly frozenLegacyToolCount: 30;
  readonly envVarName: "PRESSMAKE_TOOL_SURFACE";
  readonly retirementCriteria: readonly string[];
}

export const LEGACY_SURFACE_RETIREMENT_POLICY: LegacySurfaceRetirementPolicy = Object.freeze({
  status: "quarantined_deprecated",
  forbidNewBusinessDualWrite: true,
  frozenLegacyToolCount: 30,
  envVarName: "PRESSMAKE_TOOL_SURFACE",
  retirementCriteria: Object.freeze([
    "All canonical operations are registered in OperationRegistry with single-source schema, permission, and impactScope metadata.",
    "Mainline Agent transports (Pi/BYOK, Codex, MCP, ACP) project tool surfaces directly from OperationRegistry.",
    "Existing saved sessions and compatibility fixtures have migrated off legacy tool names.",
    "No new business operation may add an entry to LEGACY_TO_UNIFIED_TOOL_MAP.",
  ]),
});

function entry(
  tool: QuarantinedUnifiedToolTarget,
  canonicalOperationId: string,
  action?: string,
): LegacyToolQuarantineEntry {
  return Object.freeze({
    tool,
    ...(action !== undefined ? { action } : {}),
    canonicalOperationId,
    deprecated: true as const,
    replacement: action ? `${tool}(action="${action}")` : tool,
  });
}

/**
 * Deeply frozen, read-only legacy-to-unified compatibility mapping (30 frozen legacy names).
 * Do NOT add new business operations here; register them exclusively in `OperationRegistry`.
 */
export const LEGACY_TO_UNIFIED_TOOL_MAP: Readonly<Record<string, LegacyToolQuarantineEntry>> = Object.freeze({
  pressmake_get_stage_context: entry("pressmake_context", "context.stage_context", "stage_context"),
  pressmake_blender_status: entry("pressmake_context", "context.blender_status", "blender_status"),
  pressmake_list_art_kit: entry("pressmake_context", "context.art_kit_list", "art_kit_list"),
  pressmake_library_search: entry("pressmake_asset", "asset.library_search", "library_search"),
  pressmake_library_use: entry("pressmake_asset", "asset.library_use", "library_use"),
  pressmake_library_import: entry("pressmake_asset", "asset.library_import", "library_import"),
  pressmake_generate_image: entry("pressmake_asset", "asset.generate_image", "generate_image"),
  pressmake_image_process: entry("pressmake_asset", "asset.process_image", "process_image"),
  pressmake_check_pixel_art: entry("pressmake_asset", "asset.check_pixel_art", "check_pixel_art"),
  pressmake_generate_3d_model: entry("pressmake_asset", "asset.generate_3d_model", "generate_3d_model"),
  pressmake_generate_3d_prop: entry("pressmake_asset", "asset.generate_3d_prop", "generate_3d_prop"),
  pressmake_generate_kitbash: entry("pressmake_asset", "asset.generate_kitbash", "generate_kitbash"),
  pressmake_materialize_art_kit: entry("pressmake_asset", "asset.materialize_art_kit", "materialize_art_kit"),
  pressmake_process_3d_actor: entry("pressmake_asset", "asset.process_3d_actor", "process_3d_actor"),
  pressmake_blend_to_glb: entry("pressmake_asset", "asset.blend_to_glb", "blend_to_glb"),
  pressmake_inspect_glb: entry("pressmake_asset", "asset.inspect_glb", "inspect_glb"),
  pressmake_resume_media_operation: entry("pressmake_asset", "asset.resume_media", "resume_media"),
  pressmake_generate_audio: entry("pressmake_audio", "audio.procedural", "procedural"),
  pressmake_generate_sfx: entry("pressmake_audio", "audio.sfx", "sfx"),
  pressmake_generate_music: entry("pressmake_audio", "audio.music", "music"),
  pressmake_generate_tts: entry("pressmake_audio", "audio.tts", "tts"),
  pressmake_update_tuning_config: entry("pressmake_tuning", "tuning.update"),
  pressmake_playtest_candidate: entry("pressmake_verify", "verify.playtest_candidate", "playtest_candidate"),
  pressmake_play_session: entry("pressmake_verify", "verify.play_session", "play_session"),
  pressmake_simulate_game: entry("pressmake_verify", "verify.simulate", "simulate"),
  pressmake_ask_questionnaire: entry("pressmake_plan", "plan.ask_questionnaire", "ask_questionnaire"),
  pressmake_submit_plan: entry("pressmake_plan", "plan.submit_plan", "submit_plan"),
  godot_status: entry("pressmake_godot", "godot.status", "status"),
  godot_run_headless: entry("pressmake_godot", "godot.run_headless", "run_headless"),
  godot_export_web: entry("pressmake_godot", "godot.export_web", "export_web"),
});

export const QUARANTINED_LEGACY_TOOL_NAMES: readonly string[] = Object.freeze(
  Object.keys(LEGACY_TO_UNIFIED_TOOL_MAP),
);

const aliasByOperationId = new Map(Object.entries(LEGACY_TO_UNIFIED_TOOL_MAP).map(([alias, entry]) =>
  [entry.canonicalOperationId, { alias, entry }] as const,
));

export function getQuarantinedAliasForOperation(operationId: string, tool: QuarantinedUnifiedToolTarget, action?: string): string | undefined {
  const binding = aliasByOperationId.get(operationId);
  if (binding && (binding.entry.tool !== tool || binding.entry.action !== action)) {
    throw new Error(`ADR-006 violation: operation "${operationId}" changes the frozen compatibility binding`);
  }
  return binding?.alias;
}

const QUARANTINED_LEGACY_NAME_SET: ReadonlySet<string> = new Set(QUARANTINED_LEGACY_TOOL_NAMES);

export function isQuarantinedLegacyToolName(name: string): boolean {
  return QUARANTINED_LEGACY_NAME_SET.has(name);
}

export function resolveQuarantinedLegacyAlias(legacyToolName: string): LegacyToolQuarantineEntry | null {
  if (!Object.prototype.hasOwnProperty.call(LEGACY_TO_UNIFIED_TOOL_MAP, legacyToolName)) {
    return null;
  }
  return LEGACY_TO_UNIFIED_TOOL_MAP[legacyToolName] ?? null;
}

/**
 * Resolves the effective host tool surface while keeping `PRESSMAKE_TOOL_SURFACE=legacy`
 * strictly quarantined inside the compatibility boundary.
 */
export function resolveToolSurface(
  requested?: HostToolSurface | string | null,
  options?: {
    defaultSurface?: HostToolSurface;
    env?: Record<string, string | undefined>;
  },
): HostToolSurface {
  if (requested === "unified" || requested === "legacy") {
    return requested;
  }
  const envSource = options?.env ?? (typeof process !== "undefined" ? process.env : undefined);
  const envVal = envSource?.PRESSMAKE_TOOL_SURFACE?.trim().toLowerCase();
  if (envVal === "unified" || envVal === "legacy") {
    return envVal;
  }
  return options?.defaultSurface ?? DEFAULT_TOOL_SURFACE;
}

export interface LegacySurfaceResolutionAudit {
  readonly surface: HostToolSurface;
  readonly isQuarantinedLegacy: boolean;
  readonly policy: LegacySurfaceRetirementPolicy;
  readonly deprecationNotice?: string;
}

export function inspectToolSurfaceResolution(
  requested?: HostToolSurface | string | null,
  options?: {
    defaultSurface?: HostToolSurface;
    env?: Record<string, string | undefined>;
  },
): LegacySurfaceResolutionAudit {
  const surface = resolveToolSurface(requested, options);
  if (surface === "legacy") {
    return {
      surface,
      isQuarantinedLegacy: true,
      policy: LEGACY_SURFACE_RETIREMENT_POLICY,
      deprecationNotice:
        "PRESSMAKE_TOOL_SURFACE=legacy is quarantined for backward compatibility only (ADR-006); migrate callers to the unified OperationRegistry surface.",
    };
  }
  return {
    surface,
    isQuarantinedLegacy: false,
    policy: LEGACY_SURFACE_RETIREMENT_POLICY,
  };
}

export interface LegacyMigrationCompatBoundary {
  readonly scope: "saved_legacy_session_replay" | "legacy_env_surface" | "new_business_operations" | "transport_projection";
  readonly allowed: boolean;
  readonly summary: string;
  readonly enforcementMechanism: string;
}

export interface LegacyRetirementChecklistItem {
  readonly id: string;
  readonly title: string;
  readonly satisfied: boolean;
  readonly evidence: string;
}

export const LEGACY_MIGRATION_COMPAT_BOUNDARIES: readonly LegacyMigrationCompatBoundary[] = Object.freeze([
  Object.freeze({
    scope: "saved_legacy_session_replay" as const,
    allowed: true,
    summary:
      "Saved sessions or external fixtures referencing any of the 30 frozen legacy tool names may be translated via translateLegacySessionToolCall() or executed through OperationRegistry with identical permission, validation, and cancellation rules.",
    enforcementMechanism: "OperationRegistry.resolveAnyInvocation() + LEGACY_TO_UNIFIED_TOOL_MAP (frozen 30 entries)",
  }),
  Object.freeze({
    scope: "legacy_env_surface" as const,
    allowed: true,
    summary:
      "PRESSMAKE_TOOL_SURFACE=legacy remains available strictly as a quarantined deprecation compatibility toggle projected from OperationRegistry.",
    enforcementMechanism: "OperationRegistry.buildLegacyToolSpecs() + inspectToolSurfaceResolution() deprecation audit",
  }),
  Object.freeze({
    scope: "new_business_operations" as const,
    allowed: false,
    summary:
      "New business operations are strictly forbidden from adding new legacy tool names or dual-writing separate legacy schemas.",
    enforcementMechanism: "assertNoNewLegacyDualWrite() enforced inside OperationRegistry.register()",
  }),
  Object.freeze({
    scope: "transport_projection" as const,
    allowed: false,
    summary:
      "Transports (Unified, Codex, MCP, Pi/BYOK, ACP) must never maintain independent hand-written tool catalogs or permission branches.",
    enforcementMechanism: "OperationRegistry.buildToolSpecsForSurface() + OperationRegistry.validateTransportToolCall()",
  }),
]);

export const LEGACY_RETIREMENT_CHECKLIST: readonly LegacyRetirementChecklistItem[] = Object.freeze([
  Object.freeze({
    id: "registry-single-source-schemas",
    title: "All 30 canonical operations define authoritative inputSchema and resultSchema inside OperationRegistry",
    satisfied: true,
    evidence: "operation-registry.ts CANONICAL_CORE_OPERATIONS + operation-registry-conformance.test.ts",
  }),
  Object.freeze({
    id: "transport-catalog-deduped",
    title: "unified-tools.ts, host-tools.ts, and host-mcp-bridge.ts project tool catalogs directly from OperationRegistry",
    satisfied: true,
    evidence: "OperationRegistry.buildUnifiedToolSpecs / buildLegacyToolSpecs / buildToolSpecsForSurface",
  }),
  Object.freeze({
    id: "forbid-legacy-dual-write",
    title: "Frozen 30-entry legacy alias table rejects any new business operation dual-write",
    satisfied: true,
    evidence: "Object.freeze(LEGACY_TO_UNIFIED_TOOL_MAP) + assertNoNewLegacyDualWrite()",
  }),
  Object.freeze({
    id: "legacy-session-migration-helper",
    title: "Deterministic saved-session translator migrates all 30 legacy tool calls to canonical unified calls",
    satisfied: true,
    evidence: "translateLegacySessionToolCall() verified across all 30 aliases in operation-registry-conformance.test.ts",
  }),
  Object.freeze({
    id: "external-callers-off-legacy-env",
    title: "External scripts and saved sessions no longer require PRESSMAKE_TOOL_SURFACE=legacy",
    satisfied: false,
    evidence: "Pending deprecation window completion before removing PRESSMAKE_TOOL_SURFACE=legacy",
  }),
]);

export interface TranslatedLegacySessionToolCall {
  readonly originalToolName: string;
  readonly canonicalOperationId: string;
  readonly unifiedToolName: QuarantinedUnifiedToolTarget;
  readonly unifiedArgs: Record<string, unknown>;
  readonly wasMigrated: boolean;
  readonly deprecationNotice?: string;
}

/**
 * Deterministically translates a saved legacy session tool call (any of the 30 frozen legacy tool names)
 * into its canonical unified tool call `(unifiedToolName, unifiedArgs)` for migration & recovery.
 */
export function translateLegacySessionToolCall(
  toolName: string,
  rawArgs: Record<string, unknown>,
): TranslatedLegacySessionToolCall | null {
  const entry = resolveQuarantinedLegacyAlias(toolName);
  if (!entry) return null;

  const argsCopy: Record<string, unknown> = { ...rawArgs };
  let unifiedArgs: Record<string, unknown>;
  if (entry.tool === "pressmake_tuning") {
    unifiedArgs = argsCopy;
  } else if (entry.tool === "pressmake_verify" && entry.action === "play_session") {
    const { action: legacySessionAction, ...rest } = argsCopy;
    unifiedArgs = {
      action: "play_session",
      ...(legacySessionAction !== undefined ? { sessionAction: legacySessionAction } : {}),
      ...rest,
    };
  } else {
    unifiedArgs = {
      ...(entry.action ? { action: entry.action } : {}),
      ...argsCopy,
    };
  }

  return {
    originalToolName: toolName,
    canonicalOperationId: entry.canonicalOperationId,
    unifiedToolName: entry.tool,
    unifiedArgs,
    wasMigrated: true,
    deprecationNotice: `Migrated quarantined legacy tool "${toolName}" to canonical "${entry.replacement}" (${entry.canonicalOperationId}).`,
  };
}

/**
 * Guard enforced by `OperationRegistry.register()`: forbids new business operations from
 * dual-writing into new legacy tool names outside the frozen 30-entry quarantine map.
 */
export function assertNoNewLegacyDualWrite(operationId: string, legacyAlias?: string): void {
  if (!legacyAlias) return;
  const quarantined = resolveQuarantinedLegacyAlias(legacyAlias);
  if (!quarantined) {
    throw new Error(
      `ADR-006 violation: operation "${operationId}" attempted to register new legacy tool alias "${legacyAlias}". New business operations must not dual-write into the quarantined legacy surface.`,
    );
  }
  if (quarantined.canonicalOperationId !== operationId) {
    throw new Error(
      `ADR-006 violation: legacy alias "${legacyAlias}" is frozen to "${quarantined.canonicalOperationId}" and cannot be rebound to "${operationId}".`,
    );
  }
}
