import type { EditImpactScope } from "@pressmake/protocol";
import type {
  CodexDynamicToolSpec,
  UnifiedHostToolCallbacks,
  UnifiedHostToolContext,
  UnifiedHostToolResult,
} from "./host-tools.js";
import {
  QUARANTINED_UNIFIED_TOOL_NAMES,
  assertNoNewLegacyDualWrite,
  isQuarantinedLegacyToolName,
  resolveQuarantinedLegacyAlias,
  type HostToolSurface,
  type QuarantinedUnifiedToolTarget,
} from "./legacy-compat-quarantine.js";

// ============================================================================
// Canonical OperationRegistry (ADR-006)
// Single authoritative source of truth for schema metadata, permission
// boundaries, impactScope, idempotency, execution routing, and transport
// projections across Unified Tools, MCP, Pi/BYOK, Codex, and ACP.
// ============================================================================

export type OperationPermissionBoundary =
  | "read_only"
  | "workspace_write"
  | "external_media"
  | "verification"
  | "plan_workflow"
  | "engine_plugin";

export type OperationImpactScope = EditImpactScope | "read_only" | "verification" | "plan";

export type OperationTransportKind = "unified" | "codex" | "mcp" | "pi" | "acp";

export type OperationCallbackRequirement =
  | "generateImage"
  | "generateModel3d"
  | "resumeMediaOperation"
  | "generateSfx"
  | "generateMusic"
  | "generateTts"
  | "playtestCandidate"
  | "playSession"
  | "simulateGame"
  | "godot.exportWeb";

export type OperationAvailabilityContext = {
  readonly mode: UnifiedHostToolContext["mode"];
  readonly engineId?: string | undefined;
  readonly toolSurface?: HostToolSurface | undefined;
  readonly callbacks?:
    | (Partial<Record<keyof UnifiedHostToolCallbacks, unknown>> & {
        readonly godot?: { probeStatus?: unknown; runHeadless?: unknown; exportWeb?: unknown } | undefined;
        readonly toolSurface?: HostToolSurface | undefined;
      })
    | undefined;
};

export type OperationExecutor = (
  ctx: UnifiedHostToolContext,
  args: Record<string, unknown>,
  invocation: ResolvedOperationInvocation,
) => Promise<UnifiedHostToolResult>;

export interface CanonicalOperationSpec {
  readonly operationId: string;
  readonly unifiedTool: QuarantinedUnifiedToolTarget;
  readonly action?: string;
  readonly legacyAlias?: string;
  readonly permission: OperationPermissionBoundary;
  readonly readOnly: boolean;
  readonly allowedInModes: readonly ("execute" | "plan")[];
  readonly engineConstraint: "all" | "godot-4";
  readonly impactScope: OperationImpactScope;
  readonly idempotent: boolean;
  readonly longRunning: boolean;
  readonly requiredCallback?: OperationCallbackRequirement;
  readonly description: string;
  readonly requiredArgs?: readonly string[];
  readonly executor?: OperationExecutor;
}

export interface ResolvedOperationInvocation {
  readonly operation: CanonicalOperationSpec;
  readonly operationId: string;
  readonly unifiedToolName: QuarantinedUnifiedToolTarget;
  readonly action?: string;
  readonly legacyToolName?: string;
  readonly normalizedArgs: Record<string, unknown>;
  readonly readOnly: boolean;
  readonly permission: OperationPermissionBoundary;
  readonly impactScope: OperationImpactScope;
  readonly viaQuarantinedLegacySurface: boolean;
}

export type OperationPermissionCheckResult =
  | { readonly allowed: true }
  | {
      readonly allowed: false;
      readonly code:
        | "TEXT_MODE_DISABLED"
        | "PLAN_MODE_READ_ONLY"
        | "ENGINE_MISMATCH"
        | "CALLBACK_UNAVAILABLE";
      readonly reason: string;
    };

export interface OperationExecutionResult extends UnifiedHostToolResult {
  readonly operationId: string | null;
  readonly impactScope: OperationImpactScope | "unknown";
  readonly permission: OperationPermissionBoundary | "denied";
  readonly idempotent: boolean;
  readonly viaQuarantinedLegacySurface: boolean;
}

export interface TransportProjectedToolDescriptor {
  readonly transport: OperationTransportKind;
  readonly name: string;
  readonly description: string;
  readonly inputSchema: Record<string, unknown>;
  readonly readOnly: boolean;
  readonly longRunning: boolean;
  readonly operationIds: readonly string[];
}

const UNIFIED_TOOL_SET: ReadonlySet<string> = new Set<string>(QUARANTINED_UNIFIED_TOOL_NAMES);

function readActionString(rawArgs: Record<string, unknown>): string {
  return typeof rawArgs.action === "string" ? rawArgs.action.trim() : "";
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function hasRequiredCallback(
  ctx: OperationAvailabilityContext,
  req?: OperationCallbackRequirement,
): boolean {
  if (!req) return true;
  if (req === "godot.exportWeb") {
    return Boolean(ctx.callbacks?.godot?.exportWeb);
  }
  return Boolean(ctx.callbacks?.[req]);
}

function isEngineAllowed(
  ctx: Pick<OperationAvailabilityContext, "engineId" | "callbacks">,
  constraint: CanonicalOperationSpec["engineConstraint"],
): boolean {
  if (constraint === "all") return true;
  if (ctx.engineId !== undefined) {
    return ctx.engineId === "godot-4";
  }
  return Boolean(ctx.callbacks?.godot);
}

/**
 * Authoritative canonical operation registry (ADR-006).
 * Every host capability is registered ONCE with its permission boundary, impactScope,
 * idempotency, long-running classification, and optional executor; all transports
 * (Unified Tools, MCP, Pi/BYOK, Codex, ACP) project from this single registry.
 */
export class OperationRegistry {
  private readonly byId = new Map<string, CanonicalOperationSpec>();
  private readonly byUnifiedKey = new Map<string, CanonicalOperationSpec>();
  private readonly byLegacyAlias = new Map<string, CanonicalOperationSpec>();
  private readonly byUnifiedTool = new Map<QuarantinedUnifiedToolTarget, CanonicalOperationSpec[]>();

  private static unifiedLookupKey(tool: string, action?: string): string {
    return `${tool}::${action ?? ""}`;
  }

  register(rawSpec: CanonicalOperationSpec): void {
    const operationId = rawSpec.operationId.trim();
    if (!operationId) {
      throw new Error("Canonical operationId must be non-empty");
    }
    if (this.byId.has(operationId)) {
      throw new Error(`Duplicate canonical operationId "${operationId}"`);
    }
    assertNoNewLegacyDualWrite(operationId, rawSpec.legacyAlias);

    const lookupKey = OperationRegistry.unifiedLookupKey(rawSpec.unifiedTool, rawSpec.action);
    if (this.byUnifiedKey.has(lookupKey)) {
      throw new Error(
        `Duplicate unified tool binding (${rawSpec.unifiedTool}, action="${rawSpec.action ?? ""}") for operation "${operationId}"`,
      );
    }

    const frozen: CanonicalOperationSpec = Object.freeze({
      ...rawSpec,
      operationId,
      allowedInModes: Object.freeze([...rawSpec.allowedInModes]),
      ...(rawSpec.requiredArgs ? { requiredArgs: Object.freeze([...rawSpec.requiredArgs]) } : {}),
    });

    this.byId.set(operationId, frozen);
    this.byUnifiedKey.set(lookupKey, frozen);
    if (frozen.legacyAlias) {
      this.byLegacyAlias.set(frozen.legacyAlias, frozen);
    }
    const list = this.byUnifiedTool.get(frozen.unifiedTool) ?? [];
    list.push(frozen);
    this.byUnifiedTool.set(frozen.unifiedTool, list);
  }

  get(operationId: string): CanonicalOperationSpec | undefined {
    return this.byId.get(operationId);
  }

  listAll(): readonly CanonicalOperationSpec[] {
    return [...this.byId.values()];
  }

  listByUnifiedTool(toolName: QuarantinedUnifiedToolTarget): readonly CanonicalOperationSpec[] {
    return [...(this.byUnifiedTool.get(toolName) ?? [])];
  }

  listAvailable(ctx: OperationAvailabilityContext): readonly CanonicalOperationSpec[] {
    if (ctx.mode === "text") return [];
    return this.listAll().filter(
      (op) =>
        op.allowedInModes.includes(ctx.mode as "execute" | "plan") &&
        isEngineAllowed(ctx, op.engineConstraint) &&
        hasRequiredCallback(ctx, op.requiredCallback),
    );
  }

  isLongRunningTool(toolName: string): boolean {
    if (UNIFIED_TOOL_SET.has(toolName)) {
      const ops = this.byUnifiedTool.get(toolName as QuarantinedUnifiedToolTarget) ?? [];
      return ops.some((op) => op.longRunning);
    }
    const legacyOp = this.byLegacyAlias.get(toolName);
    return Boolean(legacyOp?.longRunning);
  }

  /**
   * Resolves a unified tool call `(toolName, rawArgs)` to its canonical operation record and normalized args.
   * Returns `null` when `toolName` is not a unified tool name (preserving transparent legacy compat lookup).
   */
  resolveUnifiedInvocation(
    toolName: string,
    rawArgs: Record<string, unknown>,
  ): ResolvedOperationInvocation | null {
    if (!UNIFIED_TOOL_SET.has(toolName)) {
      return null;
    }
    const unifiedToolName = toolName as QuarantinedUnifiedToolTarget;
    const { action: _rawAction, ...rest } = rawArgs;
    const toolOps = this.byUnifiedTool.get(unifiedToolName) ?? [];

    if (unifiedToolName === "pressmake_tuning") {
      if (rawArgs.action !== undefined && readActionString(rawArgs) !== "update") {
        throw new Error(
          `Unsupported pressmake_tuning action "${String(rawArgs.action)}". Omit action or pass "update".`,
        );
      }
      const op = this.byUnifiedKey.get(OperationRegistry.unifiedLookupKey(unifiedToolName));
      if (!op) {
        throw new Error(`No canonical operation registered for ${unifiedToolName}`);
      }
      return {
        operation: op,
        operationId: op.operationId,
        unifiedToolName,
        ...(op.legacyAlias ? { legacyToolName: op.legacyAlias } : {}),
        normalizedArgs: rest,
        readOnly: op.readOnly,
        permission: op.permission,
        impactScope: op.impactScope,
        viaQuarantinedLegacySurface: false,
      };
    }

    const action =
      unifiedToolName === "pressmake_context" && rawArgs.action === undefined
        ? "stage_context"
        : readActionString(rawArgs);
    const op = this.byUnifiedKey.get(OperationRegistry.unifiedLookupKey(unifiedToolName, action));
    if (!op) {
      const expected = toolOps.map((o) => o.action).filter(Boolean).join(", ");
      const displayAction =
        unifiedToolName === "pressmake_context" ? String(rawArgs.action ?? "") : action;
      throw new Error(`Unsupported ${unifiedToolName} action "${displayAction}". Expected one of: ${expected}`);
    }

    let normalizedArgs: Record<string, unknown> = rest;
    if (unifiedToolName === "pressmake_verify" && action === "play_session") {
      const sessionAction =
        typeof rest.sessionAction === "string" && rest.sessionAction.trim()
          ? rest.sessionAction.trim()
          : typeof rest.playAction === "string" && rest.playAction.trim()
            ? rest.playAction.trim()
            : "";
      if (!sessionAction) {
        throw new Error(
          'sessionAction is required for pressmake_verify action "play_session" (one of: open, act, inspect, capture, close)',
        );
      }
      const { sessionAction: _sa, playAction: _pa, ...sessionRest } = rest;
      normalizedArgs = { ...sessionRest, action: sessionAction };
    }

    return {
      operation: op,
      operationId: op.operationId,
      unifiedToolName,
      action,
      ...(op.legacyAlias ? { legacyToolName: op.legacyAlias } : {}),
      normalizedArgs,
      readOnly: op.readOnly,
      permission: op.permission,
      impactScope: op.impactScope,
      viaQuarantinedLegacySurface: false,
    };
  }

  /**
   * Resolves EITHER a canonical unified tool invocation OR a quarantined legacy alias
   * into the exact same canonical `ResolvedOperationInvocation`.
   */
  resolveAnyInvocation(
    toolName: string,
    rawArgs: Record<string, unknown>,
  ): ResolvedOperationInvocation | null {
    const unified = this.resolveUnifiedInvocation(toolName, rawArgs);
    if (unified) return unified;

    const op = this.byLegacyAlias.get(toolName);
    if (!op) {
      if (isQuarantinedLegacyToolName(toolName)) {
        const quarantined = resolveQuarantinedLegacyAlias(toolName);
        if (quarantined) {
          const fallbackOp = this.byId.get(quarantined.canonicalOperationId);
          if (fallbackOp) {
            return {
              operation: fallbackOp,
              operationId: fallbackOp.operationId,
              unifiedToolName: fallbackOp.unifiedTool,
              ...(fallbackOp.action ? { action: fallbackOp.action } : {}),
              legacyToolName: toolName,
              normalizedArgs: { ...rawArgs },
              readOnly: fallbackOp.readOnly,
              permission: fallbackOp.permission,
              impactScope: fallbackOp.impactScope,
              viaQuarantinedLegacySurface: true,
            };
          }
        }
      }
      return null;
    }

    return {
      operation: op,
      operationId: op.operationId,
      unifiedToolName: op.unifiedTool,
      ...(op.action ? { action: op.action } : {}),
      legacyToolName: toolName,
      normalizedArgs: { ...rawArgs },
      readOnly: op.readOnly,
      permission: op.permission,
      impactScope: op.impactScope,
      viaQuarantinedLegacySurface: true,
    };
  }

  /**
   * Authoritative permission boundary check shared across Unified Tools, Codex, MCP, Pi, and ACP.
   */
  checkPermission(
    ctx: OperationAvailabilityContext,
    invocation: ResolvedOperationInvocation,
  ): OperationPermissionCheckResult {
    if (ctx.mode === "text") {
      return {
        allowed: false,
        code: "TEXT_MODE_DISABLED",
        reason: `Tool "${invocation.viaQuarantinedLegacySurface ? invocation.legacyToolName : invocation.unifiedToolName}" is disabled in pure-text mode.`,
      };
    }

    if (
      invocation.operation.engineConstraint === "godot-4" &&
      ctx.engineId !== undefined &&
      ctx.engineId !== "godot-4"
    ) {
      return {
        allowed: false,
        code: "ENGINE_MISMATCH",
        reason: `Tool "${invocation.unifiedToolName}" is only available on godot-4 projects (current engine: ${ctx.engineId}).`,
      };
    }

    if (ctx.mode === "plan" && !invocation.operation.allowedInModes.includes("plan")) {
      const displayName = invocation.viaQuarantinedLegacySurface
        ? (invocation.legacyToolName ?? invocation.unifiedToolName)
        : invocation.unifiedToolName;
      const actionSuffix =
        !invocation.viaQuarantinedLegacySurface && invocation.action
          ? ` (action "${invocation.action}")`
          : "";
      return {
        allowed: false,
        code: "PLAN_MODE_READ_ONLY",
        reason: `Tool "${displayName}"${actionSuffix} is blocked in Plan Mode (read-only). Submit a plan via pressmake_plan (submit_plan) or pressmake_submit_plan for creator approval first.`,
      };
    }

    return { allowed: true };
  }

  /**
   * Single shared transport argument & mode validator used by MCP/ACP/Codex bridges so
   * transports never hand-roll duplicate `if (spec.name === "pressmake_asset") ...` switch logic.
   */
  validateTransportToolCall(
    spec: CodexDynamicToolSpec,
    mode: "execute" | "plan",
    args: Record<string, unknown>,
  ): string | null {
    const schema = asRecord(spec.inputSchema);
    const props = asRecord(schema?.properties);
    const required = Array.isArray(schema?.required) ? schema.required : [];
    for (const key of required) {
      if (typeof key === "string" && (args[key] === undefined || args[key] === null)) {
        return `Missing required argument "${key}" for ${spec.name}`;
      }
    }
    if (props && Object.hasOwn(props, "action")) {
      const actionProp = asRecord(props.action);
      const allowedEnum = Array.isArray(actionProp?.enum) ? actionProp.enum : null;
      if (allowedEnum && args.action !== undefined) {
        if (typeof args.action !== "string" || !allowedEnum.includes(args.action)) {
          return `Action "${String(args.action)}" is not permitted on ${spec.name} in ${mode} mode`;
        }
      }
    }

    if (mode === "plan") {
      try {
        const resolved = this.resolveAnyInvocation(spec.name, args);
        if (resolved && !resolved.operation.allowedInModes.includes("plan")) {
          if (resolved.action && !resolved.viaQuarantinedLegacySurface) {
            return `Action "${resolved.action}" on ${spec.name} is blocked in Plan Mode (read-only)`;
          }
          return `Tool ${spec.name} is blocked in Plan Mode (read-only)`;
        }
      } catch (err) {
        return err instanceof Error ? err.message : String(err);
      }
    }
    return null;
  }

  /**
   * Projects canonical tool descriptors for a specific transport (`unified`, `codex`, `mcp`, `pi`, `acp`)
   * using a shared spec list, attaching authoritative readOnly/longRunning/operationIds metadata.
   */
  projectTransportTools(
    transport: OperationTransportKind,
    specs: readonly CodexDynamicToolSpec[],
    availability: OperationAvailabilityContext,
  ): readonly TransportProjectedToolDescriptor[] {
    const available = this.listAvailable(availability);
    return specs.map((spec) => {
      const matchingOps = available.filter(
        (op) => op.unifiedTool === spec.name || op.legacyAlias === spec.name,
      );
      const allReadOnly =
        matchingOps.length > 0 ? matchingOps.every((op) => op.readOnly) : false;
      const anyLongRunning = matchingOps.some((op) => op.longRunning) || this.isLongRunningTool(spec.name);
      return {
        transport,
        name: spec.name,
        description: spec.description,
        inputSchema: spec.inputSchema,
        readOnly: allReadOnly,
        longRunning: anyLongRunning,
        operationIds: matchingOps.map((op) => op.operationId),
      };
    });
  }

  /**
   * Executes a canonical (or quarantined legacy) invocation through unified permission checks
   * and returns structured metadata (`operationId`, `impactScope`, `permission`, `idempotent`).
   */
  async executeOperation(
    ctx: UnifiedHostToolContext,
    toolName: string,
    rawArgs: Record<string, unknown>,
    defaultExecutor: OperationExecutor,
  ): Promise<OperationExecutionResult> {
    if (ctx.mode === "text") {
      return {
        ok: false,
        operationId: null,
        impactScope: "unknown",
        permission: "denied",
        idempotent: false,
        viaQuarantinedLegacySurface: isQuarantinedLegacyToolName(toolName),
        text: `Error: Tool "${toolName}" is disabled in pure-text mode.`,
      };
    }

    let invocation: ResolvedOperationInvocation | null;
    try {
      invocation = this.resolveAnyInvocation(toolName, rawArgs);
    } catch (err) {
      return {
        ok: false,
        operationId: null,
        impactScope: "unknown",
        permission: "denied",
        idempotent: false,
        viaQuarantinedLegacySurface: false,
        text: `Error: ${err instanceof Error ? err.message : String(err)}`,
      };
    }

    if (!invocation) {
      return {
        ok: false,
        operationId: null,
        impactScope: "unknown",
        permission: "denied",
        idempotent: false,
        viaQuarantinedLegacySurface: false,
        text: `Error: Unsupported dynamic tool: ${toolName}`,
      };
    }

    const perm = this.checkPermission(ctx, invocation);
    if (!perm.allowed) {
      return {
        ok: false,
        operationId: invocation.operationId,
        impactScope: invocation.impactScope,
        permission: "denied",
        idempotent: invocation.operation.idempotent,
        viaQuarantinedLegacySurface: invocation.viaQuarantinedLegacySurface,
        text: `Error: ${perm.reason}`,
      };
    }

    const executor = invocation.operation.executor ?? defaultExecutor;
    const rawResult = await executor(ctx, invocation.normalizedArgs, invocation);
    return {
      ...rawResult,
      operationId: invocation.operationId,
      impactScope: invocation.impactScope,
      permission: invocation.permission,
      idempotent: invocation.operation.idempotent,
      viaQuarantinedLegacySurface: invocation.viaQuarantinedLegacySurface,
    };
  }
}

const CANONICAL_CORE_OPERATIONS: readonly CanonicalOperationSpec[] = [
  // --- pressmake_context (read-only) ---
  {
    operationId: "context.stage_context",
    unifiedTool: "pressmake_context",
    action: "stage_context",
    legacyAlias: "pressmake_get_stage_context",
    permission: "read_only",
    readOnly: true,
    allowedInModes: ["execute", "plan"],
    engineConstraint: "all",
    impactScope: "read_only",
    idempotent: true,
    longRunning: false,
    description: "Read src/config.json, src/assets.manifest.json, and design-constraints.json.",
  },
  {
    operationId: "context.blender_status",
    unifiedTool: "pressmake_context",
    action: "blender_status",
    legacyAlias: "pressmake_blender_status",
    permission: "read_only",
    readOnly: true,
    allowedInModes: ["execute", "plan"],
    engineConstraint: "all",
    impactScope: "read_only",
    idempotent: true,
    longRunning: false,
    description: "Check local Blender 4.0+ CLI availability.",
  },
  {
    operationId: "context.art_kit_list",
    unifiedTool: "pressmake_context",
    action: "art_kit_list",
    legacyAlias: "pressmake_list_art_kit",
    permission: "read_only",
    readOnly: true,
    allowedInModes: ["execute", "plan"],
    engineConstraint: "all",
    impactScope: "read_only",
    idempotent: true,
    longRunning: false,
    description: "List bundled offline HDRIs, PBR textures, and fallback GLBs.",
  },

  // --- pressmake_asset (read-only + workspace/external writes) ---
  {
    operationId: "asset.library_search",
    unifiedTool: "pressmake_asset",
    action: "library_search",
    legacyAlias: "pressmake_library_search",
    permission: "read_only",
    readOnly: true,
    allowedInModes: ["execute", "plan"],
    engineConstraint: "all",
    impactScope: "read_only",
    idempotent: true,
    longRunning: false,
    description: "Search workspace and local asset libraries by query and kind.",
  },
  {
    operationId: "asset.check_pixel_art",
    unifiedTool: "pressmake_asset",
    action: "check_pixel_art",
    legacyAlias: "pressmake_check_pixel_art",
    permission: "read_only",
    readOnly: true,
    allowedInModes: ["execute", "plan"],
    engineConstraint: "all",
    impactScope: "read_only",
    idempotent: true,
    longRunning: false,
    description: "Inspect PNG pixel-art grid, palette, alpha, and outline.",
  },
  {
    operationId: "asset.inspect_glb",
    unifiedTool: "pressmake_asset",
    action: "inspect_glb",
    legacyAlias: "pressmake_inspect_glb",
    permission: "read_only",
    readOnly: true,
    allowedInModes: ["execute", "plan"],
    engineConstraint: "all",
    impactScope: "read_only",
    idempotent: true,
    longRunning: false,
    description: "Inspect .glb meshes, triangles, bounds, and runtime readiness.",
  },
  {
    operationId: "asset.library_use",
    unifiedTool: "pressmake_asset",
    action: "library_use",
    legacyAlias: "pressmake_library_use",
    permission: "workspace_write",
    readOnly: false,
    allowedInModes: ["execute"],
    engineConstraint: "all",
    impactScope: "asset_slot",
    idempotent: true,
    longRunning: false,
    description: "Copy verified library asset into workspace and record attribution.",
  },
  {
    operationId: "asset.library_import",
    unifiedTool: "pressmake_asset",
    action: "library_import",
    legacyAlias: "pressmake_library_import",
    permission: "workspace_write",
    readOnly: false,
    allowedInModes: ["execute"],
    engineConstraint: "all",
    impactScope: "asset_slot",
    idempotent: true,
    longRunning: false,
    description: "Import verified library asset into workspace and record attribution.",
  },
  {
    operationId: "asset.generate_image",
    unifiedTool: "pressmake_asset",
    action: "generate_image",
    legacyAlias: "pressmake_generate_image",
    permission: "external_media",
    readOnly: false,
    allowedInModes: ["execute"],
    engineConstraint: "all",
    impactScope: "asset_slot",
    idempotent: true,
    longRunning: true,
    requiredCallback: "generateImage",
    description: "Generate 2D sprite/tile/background via configured image provider.",
  },
  {
    operationId: "asset.process_image",
    unifiedTool: "pressmake_asset",
    action: "process_image",
    legacyAlias: "pressmake_image_process",
    permission: "workspace_write",
    readOnly: false,
    allowedInModes: ["execute"],
    engineConstraint: "all",
    impactScope: "asset_slot",
    idempotent: true,
    longRunning: false,
    description: "Process workspace image (bg_remove, trim, crop, resize, grid_split, PBR derivation).",
  },
  {
    operationId: "asset.generate_3d_model",
    unifiedTool: "pressmake_asset",
    action: "generate_3d_model",
    legacyAlias: "pressmake_generate_3d_model",
    permission: "external_media",
    readOnly: false,
    allowedInModes: ["execute"],
    engineConstraint: "all",
    impactScope: "asset_slot",
    idempotent: true,
    longRunning: true,
    requiredCallback: "generateModel3d",
    description: "Queue PBR .glb 3D model generation in host background.",
  },
  {
    operationId: "asset.generate_3d_prop",
    unifiedTool: "pressmake_asset",
    action: "generate_3d_prop",
    legacyAlias: "pressmake_generate_3d_prop",
    permission: "workspace_write",
    readOnly: false,
    allowedInModes: ["execute"],
    engineConstraint: "all",
    impactScope: "asset_slot",
    idempotent: true,
    longRunning: false,
    description: "Generate zero-cost procedural low-poly .glb prop.",
  },
  {
    operationId: "asset.generate_kitbash",
    unifiedTool: "pressmake_asset",
    action: "generate_kitbash",
    legacyAlias: "pressmake_generate_kitbash",
    permission: "workspace_write",
    readOnly: false,
    allowedInModes: ["execute"],
    engineConstraint: "all",
    impactScope: "asset_slot",
    idempotent: true,
    longRunning: true,
    description: "Generate parametric Blender 4.0+ multi-material kitbash .glb.",
  },
  {
    operationId: "asset.materialize_art_kit",
    unifiedTool: "pressmake_asset",
    action: "materialize_art_kit",
    legacyAlias: "pressmake_materialize_art_kit",
    permission: "workspace_write",
    readOnly: false,
    allowedInModes: ["execute"],
    engineConstraint: "all",
    impactScope: "asset_slot",
    idempotent: true,
    longRunning: false,
    description: "Copy requested offline Art Kit files into workspace.",
  },
  {
    operationId: "asset.process_3d_actor",
    unifiedTool: "pressmake_asset",
    action: "process_3d_actor",
    legacyAlias: "pressmake_process_3d_actor",
    permission: "workspace_write",
    readOnly: false,
    allowedInModes: ["execute"],
    engineConstraint: "all",
    impactScope: "asset_slot",
    idempotent: true,
    longRunning: true,
    description: "Normalize/decimate/auto-rig/WebP-optimize .glb actor and emit .actor.json.",
  },
  {
    operationId: "asset.blend_to_glb",
    unifiedTool: "pressmake_asset",
    action: "blend_to_glb",
    legacyAlias: "pressmake_blend_to_glb",
    permission: "workspace_write",
    readOnly: false,
    allowedInModes: ["execute"],
    engineConstraint: "all",
    impactScope: "asset_slot",
    idempotent: true,
    longRunning: true,
    description: "Convert workspace .blend to .glb via Blender 4.0+.",
  },
  {
    operationId: "asset.resume_media",
    unifiedTool: "pressmake_asset",
    action: "resume_media",
    legacyAlias: "pressmake_resume_media_operation",
    permission: "external_media",
    readOnly: false,
    allowedInModes: ["execute"],
    engineConstraint: "all",
    impactScope: "asset_slot",
    idempotent: true,
    longRunning: true,
    requiredCallback: "resumeMediaOperation",
    description: "Collect or check a durable background media operation.",
  },

  // --- pressmake_audio ---
  {
    operationId: "audio.procedural",
    unifiedTool: "pressmake_audio",
    action: "procedural",
    legacyAlias: "pressmake_generate_audio",
    permission: "workspace_write",
    readOnly: false,
    allowedInModes: ["execute"],
    engineConstraint: "all",
    impactScope: "asset_slot",
    idempotent: true,
    longRunning: false,
    description: "Generate deterministic 16-bit PCM WAV SFX/BGM.",
  },
  {
    operationId: "audio.sfx",
    unifiedTool: "pressmake_audio",
    action: "sfx",
    legacyAlias: "pressmake_generate_sfx",
    permission: "external_media",
    readOnly: false,
    allowedInModes: ["execute"],
    engineConstraint: "all",
    impactScope: "asset_slot",
    idempotent: true,
    longRunning: true,
    requiredCallback: "generateSfx",
    description: "Generate AI sound effect via configured audio provider.",
  },
  {
    operationId: "audio.music",
    unifiedTool: "pressmake_audio",
    action: "music",
    legacyAlias: "pressmake_generate_music",
    permission: "external_media",
    readOnly: false,
    allowedInModes: ["execute"],
    engineConstraint: "all",
    impactScope: "asset_slot",
    idempotent: true,
    longRunning: true,
    requiredCallback: "generateMusic",
    description: "Generate AI background music track.",
  },
  {
    operationId: "audio.tts",
    unifiedTool: "pressmake_audio",
    action: "tts",
    legacyAlias: "pressmake_generate_tts",
    permission: "external_media",
    readOnly: false,
    allowedInModes: ["execute"],
    engineConstraint: "all",
    impactScope: "asset_slot",
    idempotent: true,
    longRunning: true,
    requiredCallback: "generateTts",
    description: "Synthesize voiceover/dialogue speech.",
  },

  // --- pressmake_tuning ---
  {
    operationId: "tuning.update",
    unifiedTool: "pressmake_tuning",
    legacyAlias: "pressmake_update_tuning_config",
    permission: "workspace_write",
    readOnly: false,
    allowedInModes: ["execute"],
    engineConstraint: "all",
    impactScope: "declared_param",
    idempotent: true,
    longRunning: false,
    description: "Atomically update declared gameplay tuning parameters in src/config.json.",
  },

  // --- pressmake_verify ---
  {
    operationId: "verify.playtest_candidate",
    unifiedTool: "pressmake_verify",
    action: "playtest_candidate",
    legacyAlias: "pressmake_playtest_candidate",
    permission: "verification",
    readOnly: false,
    allowedInModes: ["execute"],
    engineConstraint: "all",
    impactScope: "verification",
    idempotent: true,
    longRunning: true,
    requiredCallback: "playtestCandidate",
    description: "Build and run authoritative Chromium playtest gate.",
  },
  {
    operationId: "verify.play_session",
    unifiedTool: "pressmake_verify",
    action: "play_session",
    legacyAlias: "pressmake_play_session",
    permission: "verification",
    readOnly: false,
    allowedInModes: ["execute"],
    engineConstraint: "all",
    impactScope: "verification",
    idempotent: false,
    longRunning: true,
    requiredCallback: "playSession",
    description: "Stateful multi-turn browser playtest session.",
  },
  {
    operationId: "verify.simulate",
    unifiedTool: "pressmake_verify",
    action: "simulate",
    legacyAlias: "pressmake_simulate_game",
    permission: "verification",
    readOnly: false,
    allowedInModes: ["execute"],
    engineConstraint: "all",
    impactScope: "verification",
    idempotent: true,
    longRunning: true,
    requiredCallback: "simulateGame",
    description: "Multi-seed idle vs active simulation report.",
  },

  // --- pressmake_plan ---
  {
    operationId: "plan.ask_questionnaire",
    unifiedTool: "pressmake_plan",
    action: "ask_questionnaire",
    legacyAlias: "pressmake_ask_questionnaire",
    permission: "plan_workflow",
    readOnly: true,
    allowedInModes: ["plan"],
    engineConstraint: "all",
    impactScope: "plan",
    idempotent: false,
    longRunning: false,
    description: "Ask 1-3 crisp multiple-choice questions during planning.",
  },
  {
    operationId: "plan.submit_plan",
    unifiedTool: "pressmake_plan",
    action: "submit_plan",
    legacyAlias: "pressmake_submit_plan",
    permission: "plan_workflow",
    readOnly: true,
    allowedInModes: ["plan"],
    engineConstraint: "all",
    impactScope: "plan",
    idempotent: false,
    longRunning: false,
    description: "Submit structured revision-bound execution plan for creator approval.",
  },

  // --- pressmake_godot (optional plugin) ---
  {
    operationId: "godot.status",
    unifiedTool: "pressmake_godot",
    action: "status",
    legacyAlias: "godot_status",
    permission: "engine_plugin",
    readOnly: true,
    allowedInModes: ["execute", "plan"],
    engineConstraint: "godot-4",
    impactScope: "read_only",
    idempotent: true,
    longRunning: false,
    description: "Inspect Godot 4.3+ binary and Web export template readiness.",
  },
  {
    operationId: "godot.run_headless",
    unifiedTool: "pressmake_godot",
    action: "run_headless",
    legacyAlias: "godot_run_headless",
    permission: "engine_plugin",
    readOnly: false,
    allowedInModes: ["execute"],
    engineConstraint: "godot-4",
    impactScope: "verification",
    idempotent: true,
    longRunning: true,
    description: "Run Godot 4 project headless for GDScript parse/runtime verification.",
  },
  {
    operationId: "godot.export_web",
    unifiedTool: "pressmake_godot",
    action: "export_web",
    legacyAlias: "godot_export_web",
    permission: "engine_plugin",
    readOnly: false,
    allowedInModes: ["execute"],
    engineConstraint: "godot-4",
    impactScope: "verification",
    idempotent: true,
    longRunning: true,
    requiredCallback: "godot.exportWeb",
    description: "Run isolated Godot 4 single-threaded Web export verification.",
  },
];

export function createDefaultOperationRegistry(): OperationRegistry {
  const registry = new OperationRegistry();
  for (const op of CANONICAL_CORE_OPERATIONS) {
    registry.register(op);
  }
  return registry;
}

export const DEFAULT_OPERATION_REGISTRY: OperationRegistry = createDefaultOperationRegistry();
