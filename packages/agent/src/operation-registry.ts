import { KITBASH_RECIPES } from "@pressmake/core";
import { Errors } from "typebox/schema";
import {
  ACTOR_BUDGET_TIERS,
  AMBIENTCG_ASSET_TYPES,
  AMBIENTCG_FORMATS,
  AMBIENTCG_MAX_LIMIT,
  AMBIENTCG_RESOLUTIONS,
  AMBIENTCG_SORT_MODES,
  GLB_RUNTIME_PROFILES,
  INFLATE_3D_BACKGROUND_MODES,
  INFLATE_3D_BACK_MODES,
  INFLATE_3D_LIMITS,
  INFLATE_3D_ORIENTATIONS,
  INFLATE_3D_PRESETS,
  INFLATE_3D_PROFILES,
  MAX_PIXEL_ART_TARGET_DIMENSION,
  MediaOperationKindSchema,
  PROP_3D_PRESETS,
  SimulationStrategySchema,
  ViewportIdSchema,
  assertInflate3DModelsOutputPath,
  formatAudioOrMediaEnumHint,
  formatGenerate3dModelSchemaHint,
  formatInflateImageTo3dSchemaHint,
  formatPbrMaterialSchemaHint,
  type CreatorToolSurface,
  type EditImpactScope,
} from "@pressmake/protocol";
import { AUDIO_PRESETS } from "./media-tools.js";
import type {
  CodexDynamicToolSpec,
  UnifiedHostToolCallbacks,
  UnifiedHostToolContext,
  UnifiedHostToolResult,
} from "./host-tools.js";
import {
  QUARANTINED_UNIFIED_TOOL_NAMES,
  assertNoNewLegacyDualWrite,
  getQuarantinedAliasForOperation,
  isQuarantinedLegacyToolName,
  resolveToolSurface,
  type HostToolSurface,
  type QuarantinedUnifiedToolTarget,
} from "./legacy-compat-quarantine.js";

// ============================================================================
// Canonical OperationRegistry (ADR-006)
// Single authoritative source of truth for input/result JSON schemas,
// permission boundaries, impactScope, idempotency, cancellation/error
// normalization, execution routing, and transport projections across
// Unified Tools, MCP, Pi/BYOK, Codex, ACP, and Quarantined Legacy Surface.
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

export type OperationJsonSchema = Readonly<{
  type: "object";
  properties: Readonly<Record<string, Record<string, unknown>>>;
  required?: readonly string[];
  additionalProperties?: boolean;
}>;

export type OperationExecutor = (
  ctx: UnifiedHostToolContext,
  args: Record<string, unknown>,
  invocation: ResolvedOperationInvocation,
) => Promise<UnifiedHostToolResult>;

export interface CanonicalOperationSpecInput {
  readonly operationId: string;
  readonly unifiedTool: QuarantinedUnifiedToolTarget;
  readonly action?: string;
  readonly legacyAlias?: string;
  readonly permission: OperationPermissionBoundary;
  readonly readOnly: boolean;
  readonly allowedInModes: readonly ("execute" | "plan")[];
  readonly engineConstraint: "all" | "godot-4" | "three-3d";
  readonly impactScope: OperationImpactScope;
  readonly idempotent: boolean;
  readonly longRunning: boolean;
  readonly requiredCallback?: OperationCallbackRequirement;
  readonly description: string;
  readonly unifiedActionDoc?: string;
  readonly legacyDescription?: string;
  readonly inputSchema?: OperationJsonSchema;
  readonly resultSchema?: OperationJsonSchema;
  readonly executor?: OperationExecutor;
}

export interface CanonicalOperationSpec extends CanonicalOperationSpecInput {
  readonly inputSchema: OperationJsonSchema;
  readonly resultSchema: OperationJsonSchema;
  readonly legacyInputSchema?: OperationJsonSchema;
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
        | "PLAN_MODE_REQUIRED"
        | "ENGINE_MISMATCH"
        | "CALLBACK_UNAVAILABLE";
      readonly reason: string;
    };

export type OperationErrorCode =
  | "ABORTED"
  | "TEXT_MODE_DISABLED"
  | "PLAN_MODE_READ_ONLY"
  | "PLAN_MODE_REQUIRED"
  | "ENGINE_MISMATCH"
  | "CALLBACK_UNAVAILABLE"
  | "UNSUPPORTED_TOOL"
  | "INVALID_ARGUMENTS"
  | "EXECUTION_ERROR";

export interface OperationExecutionResult extends UnifiedHostToolResult {
  readonly operationId: string | null;
  readonly impactScope: OperationImpactScope | "unknown";
  readonly permission: OperationPermissionBoundary | "denied";
  readonly idempotent: boolean;
  readonly viaQuarantinedLegacySurface: boolean;
  readonly cancelled?: boolean;
  readonly errorCode?: OperationErrorCode;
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

const DEFAULT_EMPTY_INPUT_SCHEMA: OperationJsonSchema = Object.freeze({
  type: "object" as const,
  properties: Object.freeze({}),
});

const DEFAULT_RESULT_SCHEMA: OperationJsonSchema = Object.freeze({
  type: "object" as const,
  properties: Object.freeze({
    ok: { type: "boolean", description: "Whether the canonical operation succeeded." },
    text: { type: "string", description: "Structured JSON or concise human-readable operation output." },
    images: {
      type: "array",
      items: {
        type: "object",
        properties: {
          dataUrl: { type: "string" },
          mediaType: { type: "string", enum: ["image/png", "image/jpeg", "image/webp"] },
        },
        required: ["dataUrl", "mediaType"],
      },
    },
    details: { type: "object", additionalProperties: true },
    notices: { type: "array", items: { type: "string" } },
  }),
  required: Object.freeze(["ok", "text"]),
});

function makeResultSchema(
  summary: string,
  detailProperties?: Record<string, Record<string, unknown>>,
): OperationJsonSchema {
  return deepFreeze({
    type: "object" as const,
    properties: {
      ok: { type: "boolean", description: "Whether the operation succeeded." },
      text: { type: "string", description: summary },
      ...(detailProperties
        ? {
            details: {
              type: "object",
              properties: detailProperties,
              additionalProperties: true,
            },
          }
        : { details: { type: "object", additionalProperties: true } }),
      images: DEFAULT_RESULT_SCHEMA.properties.images!,
      notices: { type: "array", items: { type: "string" } },
    },
    required: ["ok", "text"],
  });
}

function deepFreeze<T>(value: T): T {
  if (!value || typeof value !== "object") return value;
  for (const child of Object.values(value as Record<string, unknown>)) {
    deepFreeze(child);
  }
  return Object.freeze(value);
}

const EXPLAINED_UNSUPPORTED_PARAMS = new Set(["kind", "stylePreset"]);

interface SchemaViolationDetail {
  readonly path: string;
  readonly field: string;
  readonly message: string;
}

function describePropertyExpectation(propSchema: Record<string, unknown> | undefined): string | undefined {
  if (!propSchema) return undefined;
  if (Array.isArray(propSchema.enum) && propSchema.enum.length > 0) {
    return `one of: ${propSchema.enum.map((v) => JSON.stringify(v)).join(" | ")}`;
  }
  const type = typeof propSchema.type === "string" ? propSchema.type : undefined;
  if (!type) return undefined;
  const bounds: string[] = [];
  if (typeof propSchema.minimum === "number") bounds.push(`>= ${propSchema.minimum}`);
  if (typeof propSchema.maximum === "number") bounds.push(`<= ${propSchema.maximum}`);
  if (typeof propSchema.minItems === "number") bounds.push(`minItems ${propSchema.minItems}`);
  if (typeof propSchema.maxItems === "number") bounds.push(`maxItems ${propSchema.maxItems}`);
  return bounds.length > 0 ? `${type} (${bounds.join(", ")})` : type;
}

function describeSchemaViolation(
  schema: OperationJsonSchema,
  value: unknown,
): SchemaViolationDetail | null {
  const [valid, errors] = Errors(schema, value);
  if (valid) return null;
  const error = errors[0];
  const [field = "", ...nested] = error?.instancePath.split("/").slice(1, 8) ?? [];
  // The validator's messages, instance paths and params can contain caller
  // data. Derive diagnostics from the registered schema and fixed wording.
  const knownField = Object.hasOwn(schema.properties, field) ? field : "";
  const missing = error?.keyword === "required" && !knownField
    ? schema.required?.find((key) => !Object.hasOwn(asRecord(value) ?? {}, key))
    : undefined;
  const property = knownField || missing || "";
  let path = property ? `/${property}` : "/";
  let propSchema = property ? schema.properties[property] : undefined;
  let currentValue: unknown = property ? asRecord(value)?.[property] : value;
  for (const segment of nested) {
    const properties = asRecord(propSchema?.properties);
    const isArrayIndex = propSchema?.type === "array" && /^(?:0|[1-9][0-9]{0,5})$/.test(segment);
    const child = properties && Object.hasOwn(properties, segment) ? asRecord(properties[segment])
      : isArrayIndex ? asRecord(propSchema?.items)
      : null;
    if (!child) break;
    propSchema = child;
    path += `/${segment}`;
    currentValue = isArrayIndex
      ? (Array.isArray(currentValue) ? currentValue[Number(segment)] : undefined)
      : asRecord(currentValue)?.[segment];
  }
  if (error?.keyword === "required" && Array.isArray(propSchema?.required)) {
    const currentRecord = asRecord(currentValue) ?? {};
    const nestedMissing = propSchema.required.find(
      (key): key is string => typeof key === "string" && !Object.hasOwn(currentRecord, key),
    );
    if (nestedMissing) {
      path += `/${nestedMissing}`;
      const nestedProps = asRecord(propSchema.properties);
      if (nestedProps && Object.hasOwn(nestedProps, nestedMissing)) {
        propSchema = asRecord(nestedProps[nestedMissing]) ?? propSchema;
      }
    }
  }
  const expected = describePropertyExpectation(propSchema);
  const guidance = propSchema?.validationMessage;
  let message = "Value does not match the operation schema";
  if (typeof guidance === "string") message = guidance;
  else if (error?.keyword === "required") message = "Missing required argument";
  else if (error?.keyword === "minItems" && typeof propSchema?.minItems === "number") {
    message = `must not have fewer than ${propSchema.minItems} items`;
  } else if (error?.keyword === "enum") message = "must be equal to one of the allowed values";
  return { path, field: property, message: `${path}: ${message}${expected ? ` (expected ${expected})` : ""}` };
}

function schemaViolation(schema: OperationJsonSchema, value: unknown): string | null {
  return describeSchemaViolation(schema, value)?.message ?? null;
}

function formatOperationValidationHint(
  invocation: ResolvedOperationInvocation,
  details: { readonly field?: string; readonly path?: string; readonly unknownKeys?: readonly string[] },
): string | null {
  const surface: CreatorToolSurface = invocation.viaQuarantinedLegacySurface ? "legacy" : "unified";
  const fieldPath = details.path || (details.field ? `/${details.field}` : undefined);
  const unknown = details.unknownKeys ?? [];
  switch (invocation.operationId) {
    case "asset.generate_3d_model":
      return formatGenerate3dModelSchemaHint({
        surface,
        ...(fieldPath ? { fieldPath } : {}),
        mentionsStylePreset: unknown.includes("stylePreset"),
        mentionsAssetProfile: details.field === "assetProfile" || unknown.includes("assetProfile"),
      });
    case "asset.inflate_image_to_3d":
      return formatInflateImageTo3dSchemaHint({
        surface,
        ...(fieldPath ? { fieldPath } : {}),
      });
    case "asset.process_3d_actor": {
      const payload =
        surface === "unified"
          ? { action: "process_3d_actor", inputPath: "art-source/player-car.glb", role: "vehicle_prop", stylePreset: "pbr" }
          : { inputPath: "art-source/player-car.glb", role: "vehicle_prop", stylePreset: "pbr" };
      return `process_3d_actor${fieldPath ? ` (path: ${fieldPath})` : ""}: accepts stylePreset ("pbr"|"cel-stylized"), role, budgetTier, maxTriangles/maxGameTriangles. Minimal valid call: ${JSON.stringify(payload)}`;
    }
    case "asset.resume_media":
      return formatAudioOrMediaEnumHint({
        operation: "asset.resume_media",
        surface,
        ...(fieldPath ? { fieldPath } : {}),
      });
    case "asset.library_search":
      if (details.field === "kind" || unknown.length > 0) {
        return formatAudioOrMediaEnumHint({
          operation: "asset.library_search",
          surface,
          ...(fieldPath ? { fieldPath } : {}),
        });
      }
      return null;
    case "asset.search_pbr_materials":
    case "asset.fetch_pbr_material":
      return formatPbrMaterialSchemaHint({
        operation: invocation.operationId,
        ...(fieldPath ? { fieldPath } : {}),
      });
    case "audio.procedural":
    case "audio.sfx":
    case "audio.music":
    case "audio.tts":
      return formatAudioOrMediaEnumHint({
        operation: invocation.operationId,
        surface,
        ...(fieldPath ? { fieldPath } : {}),
      });
    default:
      return null;
  }
}

function readActionString(rawArgs: Record<string, unknown>): string {
  return typeof rawArgs.action === "string" ? rawArgs.action.trim() : "";
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function isAbortLikeError(err: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted) return true;
  if (err && typeof err === "object") {
    const name = (err as { name?: unknown }).name;
    if (name === "AbortError") return true;
    const code = (err as { code?: unknown }).code;
    if (code === "ABORT_ERR") return true;
  }
  const msg = err instanceof Error ? err.message : String(err ?? "");
  return /\b(?:aborted|cancelled|canceled)\b/i.test(msg);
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
  if (constraint === "three-3d") {
    return ctx.engineId === "three-3d";
  }
  if (ctx.engineId !== undefined) {
    return ctx.engineId === "godot-4";
  }
  return Boolean(ctx.callbacks?.godot);
}

// ============================================================================
// Shared Authoritative JSON Schema Building Blocks (Single Source of Truth)
// ============================================================================

const mediaOperationProperty: Record<string, unknown> = {
  type: "string",
  description: "Stable operation ID from a previous response. Reuse it for the same request after a verified rejection.",
};

const mediaWaitSecondsProperty: Record<string, unknown> = {
  type: "number",
  minimum: 0,
  maximum: 90,
  description: "Optional wait window in seconds (0..90). 0 queues/peeks without blocking.",
};

const assetProfileProperty: Record<string, unknown> = {
  type: "string",
  enum: [...GLB_RUNTIME_PROFILES],
  description: "Intended runtime capability: static visual, skinned humanoid, or vehicle with four independent wheels.",
};

const mediaOutcomeProperty = {
  type: "string",
  enum: ["completed", "pending", "failed", "unknown_outcome", "destination_modified_conflict",
    "game_asset_budget_rejected", "game_asset_role_rejected"],
};

const playSessionActionItemsSchema: Record<string, unknown> = {
  type: "object",
  properties: {
    type: { type: "string", enum: ["click", "key", "drag", "wait", "viewport", "debug"] },
    selector: { type: "string" },
    label: { type: "string" },
    x: { type: "number", minimum: 0, maximum: 1 },
    y: { type: "number", minimum: 0, maximum: 1 },
    button: { type: "string", enum: ["left", "right", "middle"] },
    doubleClick: { type: "boolean" },
    code: { type: "string", description: "KeyboardEvent.code e.g. ArrowRight, Space, KeyW" },
    holdMs: { type: "number", minimum: 0, maximum: 4000 },
    fromX: { type: "number", minimum: 0, maximum: 1 },
    fromY: { type: "number", minimum: 0, maximum: 1 },
    toX: { type: "number", minimum: 0, maximum: 1 },
    toY: { type: "number", minimum: 0, maximum: 1 },
    steps: { type: "integer", minimum: 1, maximum: 60 },
    ms: { type: "number", minimum: 0, maximum: 5000 },
    viewport: { type: "string", enum: ["desktop", "mobile"] },
    command: { type: "string", enum: ["reset", "setSeed", "step", "warp"] },
    seed: { type: "number" },
    ticks: { type: "integer", minimum: 1, maximum: 1000 },
    input: { type: "object", additionalProperties: true },
    target: { anyOf: [{ type: "string" }, { type: "object" }], description: "Optional target ID or scene for debug.warp" },
    level: { anyOf: [{ type: "string" }, { type: "number" }], description: "Optional level identifier for debug.warp" },
    phase: { type: "string", description: "Optional target phase for debug.warp" },
    args: {},
  },
  required: ["type"],
};

const playSessionSharedProps: Record<string, Record<string, unknown>> = {
  sessionId: { type: "string", description: "play_session: session ID returned by open." },
  viewport: { type: "string", enum: ["desktop", "mobile"], description: "play_session (open): viewport preset." },
  seed: { type: "number", description: "Optional deterministic seed for open." },
  sceneId: { type: "string", description: "Optional scene ID for open." },
  actions: {
    type: "array",
    minItems: 1,
    maxItems: 25,
    description: "play_session (act): sequential input steps.",
    items: playSessionActionItemsSchema,
  },
  burstCount: { type: "integer", minimum: 1, maximum: 4 },
  intervalMs: { type: "integer", minimum: 100, maximum: 1500 },
};

const LIBRARY_SEARCH_MAX_LIMIT = 50;

function formatSchemaNumericRange(schema: Record<string, unknown>): string | undefined {
  const min = typeof schema.minimum === "number" ? schema.minimum : undefined;
  const max = typeof schema.maximum === "number" ? schema.maximum : undefined;
  if (min !== undefined && max !== undefined) return `${min}–${max}`;
  if (min !== undefined) return `>= ${min}`;
  if (max !== undefined) return `<= ${max}`;
  return undefined;
}

function descriptionMentionsBounds(description: string, schema: Record<string, unknown>): boolean {
  const min = typeof schema.minimum === "number" ? String(schema.minimum) : undefined;
  const max = typeof schema.maximum === "number" ? String(schema.maximum) : undefined;
  if (min !== undefined && !description.includes(min)) return false;
  if (max !== undefined && !description.includes(max)) return false;
  return true;
}

function hasExplicitActionPrefix(description: string, action: string): boolean {
  const idx = description.indexOf(":");
  if (idx <= 0 || idx > 80) return false;
  const prefix = description.slice(0, idx);
  return prefix.includes(action);
}

function mergeUnifiedPropertySchemas(
  entries: readonly { readonly action: string; readonly schema: Record<string, unknown> }[],
): Record<string, unknown> {
  if (entries.length === 1) {
    return structuredClone(entries[0]!.schema);
  }

  const schemas = entries.map((e) => e.schema);
  const rawTypes = schemas.map((s) => (typeof s.type === "string" ? s.type : undefined));
  const uniqueTypes = Array.from(new Set(rawTypes));
  const allNumeric =
    uniqueTypes.length > 0 && uniqueTypes.every((t) => t === "integer" || t === "number");
  const uniformType =
    uniqueTypes.length === 1 && uniqueTypes[0] !== undefined
      ? uniqueTypes[0]
      : allNumeric
        ? "number"
        : undefined;

  // Build concise, non-lossy description combining differing per-action docs and constraints.
  const boundsDiffer =
    new Set(
      schemas.map(
        (s) =>
          `${String(s.minimum ?? "")}|${String(s.maximum ?? "")}|${String(s.minLength ?? "")}|${String(s.maxLength ?? "")}`,
      ),
    ).size > 1;
  const enumsDiffer =
    new Set(schemas.map((s) => (Array.isArray(s.enum) ? JSON.stringify(s.enum) : ""))).size > 1;

  const groupedNotes = new Map<string, { actions: string[]; alreadyPrefixed: boolean }>();
  for (const { action, schema } of entries) {
    const rawDesc = typeof schema.description === "string" ? schema.description.trim() : "";
    const rangeNote = boundsDiffer ? formatSchemaNumericRange(schema) : undefined;
    const needsRange = Boolean(rangeNote && (!rawDesc || !descriptionMentionsBounds(rawDesc, schema)));
    let note = rawDesc;
    if (needsRange && rangeNote) {
      note = note ? `${note} (${rangeNote})` : `range ${rangeNote}`;
    }
    if (!note && enumsDiffer && Array.isArray(schema.enum)) {
      note = `allowed: ${(schema.enum as unknown[]).map(String).join("|")}`;
    }
    if (!note) continue;
    const existingGroup = groupedNotes.get(note);
    if (existingGroup) {
      if (!existingGroup.actions.includes(action)) existingGroup.actions.push(action);
    } else {
      groupedNotes.set(note, {
        actions: [action],
        alreadyPrefixed: hasExplicitActionPrefix(note, action),
      });
    }
  }

  let mergedDescription: string | undefined;
  if (groupedNotes.size === 1) {
    const firstEntry = groupedNotes.entries().next();
    if (!firstEntry.done) mergedDescription = firstEntry.value[0];
  } else if (groupedNotes.size > 1) {
    const parts: string[] = [];
    for (const [note, group] of groupedNotes.entries()) {
      if (group.alreadyPrefixed && group.actions.length === 1) {
        parts.push(note);
      } else if (group.alreadyPrefixed && group.actions.every((a) => hasExplicitActionPrefix(note, a))) {
        parts.push(note);
      } else {
        parts.push(`${group.actions.join(" / ")}: ${note}`);
      }
    }
    mergedDescription = parts.join(" | ");
  }

  if (!uniformType) {
    const variants: Record<string, unknown>[] = [];
    const seen = new Set<string>();
    for (const schema of schemas) {
      const cloned = structuredClone(schema);
      const key = JSON.stringify(cloned);
      if (!seen.has(key)) {
        seen.add(key);
        variants.push(cloned);
      }
    }
    return {
      anyOf: variants,
      ...(mergedDescription ? { description: mergedDescription } : {}),
    };
  }

  const merged: Record<string, unknown> = { type: uniformType };

  // Union enum only when EVERY participating action defines an enum; otherwise leave unconstrained at top level.
  if (schemas.every((s) => Array.isArray(s.enum))) {
    merged.enum = Array.from(new Set(schemas.flatMap((s) => s.enum as unknown[])));
  }

  // Only propagate numeric/length/item bounds to the top-level merged schema when EVERY participating action
  // defines that bound, using the widest envelope (min of mins, max of maxes) so no action is falsely rejected.
  const propagateMin = (key: "minimum" | "minLength" | "minItems") => {
    if (schemas.every((s) => typeof s[key] === "number")) {
      merged[key] = Math.min(...schemas.map((s) => s[key] as number));
    }
  };
  const propagateMax = (key: "maximum" | "maxLength" | "maxItems") => {
    if (schemas.every((s) => typeof s[key] === "number")) {
      merged[key] = Math.max(...schemas.map((s) => s[key] as number));
    }
  };
  propagateMin("minimum");
  propagateMax("maximum");
  propagateMin("minLength");
  propagateMax("maxLength");
  propagateMin("minItems");
  propagateMax("maxItems");

  if (uniformType === "array") {
    const firstWithItems = schemas.find((s) => s.items !== undefined);
    if (firstWithItems) merged.items = structuredClone(firstWithItems.items);
    if (schemas.every((s) => s.uniqueItems === true)) merged.uniqueItems = true;
  } else if (uniformType === "object") {
    const firstWithProps = schemas.find((s) => s.properties !== undefined);
    if (firstWithProps) merged.properties = structuredClone(firstWithProps.properties);
    if (schemas.some((s) => s.additionalProperties === true)) {
      merged.additionalProperties = true;
    } else if (schemas.every((s) => s.additionalProperties !== undefined)) {
      merged.additionalProperties = structuredClone(schemas[0]!.additionalProperties);
    }
  }

  if (mergedDescription) {
    merged.description = mergedDescription;
  }
  return merged;
}

const UNIFIED_TOOL_ORDER: readonly QuarantinedUnifiedToolTarget[] = [
  "pressmake_context",
  "pressmake_asset",
  "pressmake_audio",
  "pressmake_tuning",
  "pressmake_verify",
  "pressmake_plan",
  "pressmake_godot",
];

/**
 * Authoritative canonical operation registry (ADR-006).
 * Every host capability is registered ONCE with its inputSchema, resultSchema, permission
 * boundary, impactScope, idempotency, long-running classification, and optional executor;
 * all transports (Unified Tools, MCP, Pi/BYOK, Codex, ACP, and Quarantined Legacy Surface)
 * project directly from this single registry.
 */
export class OperationRegistry {
  private readonly byId = new Map<string, CanonicalOperationSpec>();
  private readonly byUnifiedKey = new Map<string, CanonicalOperationSpec>();
  private readonly byLegacyAlias = new Map<string, CanonicalOperationSpec>();
  private readonly byUnifiedTool = new Map<QuarantinedUnifiedToolTarget, CanonicalOperationSpec[]>();
  private sealed = false;

  seal(): this {
    this.sealed = true;
    return this;
  }

  private static unifiedLookupKey(tool: string, action?: string): string {
    return `${tool}::${action ?? ""}`;
  }

  register(rawSpec: CanonicalOperationSpecInput): void {
    if (this.sealed) throw new Error("The host OperationRegistry is sealed");
    const operationId = rawSpec.operationId.trim();
    if (!operationId) {
      throw new Error("Canonical operationId must be non-empty");
    }
    if (this.byId.has(operationId)) {
      throw new Error(`Duplicate canonical operationId "${operationId}"`);
    }
    assertNoNewLegacyDualWrite(operationId, rawSpec.legacyAlias);
    const legacyAlias = getQuarantinedAliasForOperation(operationId, rawSpec.unifiedTool, rawSpec.action);

    const lookupKey = OperationRegistry.unifiedLookupKey(rawSpec.unifiedTool, rawSpec.action);
    if (this.byUnifiedKey.has(lookupKey)) {
      throw new Error(
        `Duplicate unified tool binding (${rawSpec.unifiedTool}, action="${rawSpec.action ?? ""}") for operation "${operationId}"`,
      );
    }

    const inputSchema = deepFreeze(structuredClone(rawSpec.inputSchema ?? DEFAULT_EMPTY_INPUT_SCHEMA));
    const resultSchema = deepFreeze(structuredClone(rawSpec.resultSchema ?? DEFAULT_RESULT_SCHEMA));
    let legacyInputSchema: OperationJsonSchema | undefined;
    if (operationId === "verify.play_session") {
      const { sessionAction, ...properties } = inputSchema.properties;
      if (!sessionAction) throw new Error("Play session input schema must declare sessionAction");
      legacyInputSchema = deepFreeze({
        ...inputSchema,
        properties: { action: sessionAction, ...properties },
        required: inputSchema.required?.map((key) => key === "sessionAction" ? "action" : key) ?? [],
      });
    }

    const frozen: CanonicalOperationSpec = Object.freeze({
      ...rawSpec,
      operationId,
      ...(legacyAlias ? { legacyAlias } : {}),
      allowedInModes: Object.freeze([...rawSpec.allowedInModes]),
      inputSchema,
      ...(legacyInputSchema ? { legacyInputSchema } : {}),
      resultSchema,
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

  /**
   * Projects unified tool specs (`pressmake_context`, `pressmake_asset`, `pressmake_audio`,
   * `pressmake_tuning`, `pressmake_verify`, `pressmake_plan`, `pressmake_godot`) directly
   * from registered canonical operation `inputSchema`s — zero duplicated transport catalogs!
   */
  buildUnifiedToolSpecs(ctx: OperationAvailabilityContext): CodexDynamicToolSpec[] {
    if (ctx.mode === "text") return [];
    const available = this.listAvailable(ctx);
    const byTool = new Map<QuarantinedUnifiedToolTarget, CanonicalOperationSpec[]>();
    for (const op of available) {
      const list = byTool.get(op.unifiedTool) ?? [];
      list.push(op);
      byTool.set(op.unifiedTool, list);
    }

    const specs: CodexDynamicToolSpec[] = [];
    for (const toolName of UNIFIED_TOOL_ORDER) {
      const ops = byTool.get(toolName);
      if (!ops || ops.length === 0) continue;

      if (toolName === "pressmake_tuning") {
        const op = ops[0]!;
        specs.push({
          type: "function",
          name: toolName,
          description: op.description,
          inputSchema: structuredClone(op.inputSchema) as Record<string, unknown>,
        });
        continue;
      }

      const actions = ops.map((op) => op.action).filter((a): a is string => Boolean(a));
      const actionDocs = ops.map((op) => op.unifiedActionDoc ?? `\`${op.action ?? op.operationId}\` (${op.description})`);
      const mergedProps: Record<string, Record<string, unknown>> = {
        action: {
          type: "string",
          enum: actions,
          description:
            toolName === "pressmake_context"
              ? "Inspection action to run (default: stage_context)."
              : toolName === "pressmake_asset"
                ? "Asset pipeline action to execute."
                : toolName === "pressmake_audio"
                  ? "Audio generation mode to execute."
                  : toolName === "pressmake_verify"
                    ? "Verification workflow to execute."
                    : toolName === "pressmake_plan"
                      ? "Planning workflow action to execute."
                      : "Godot 4 plugin action to execute.",
        },
      };

      const propEntriesByKey = new Map<string, Array<{ action: string; schema: Record<string, unknown> }>>();
      for (const op of ops) {
        const actionLabel = op.action ?? op.operationId;
        for (const [propKey, propSchema] of Object.entries(op.inputSchema.properties)) {
          if (propKey === "action") continue;
          const list = propEntriesByKey.get(propKey) ?? [];
          list.push({ action: actionLabel, schema: propSchema });
          propEntriesByKey.set(propKey, list);
        }
      }
      for (const [propKey, entries] of propEntriesByKey.entries()) {
        mergedProps[propKey] = mergeUnifiedPropertySchemas(entries);
      }

      const required: string[] = [];
      if (toolName === "pressmake_audio") {
        required.push("action", "outputPath");
      } else if (toolName !== "pressmake_context") {
        required.push("action");
      }

      const description =
        toolName === "pressmake_context"
          ? `Inspect project state and local offline creative tooling. Actions: ${actionDocs.join(", ")}.`
          : toolName === "pressmake_asset"
            ? `${ctx.mode === "plan" ? "Read-only 2D/3D asset & library inspection." : "Unified 2D/3D/library asset pipeline."} Enabled actions: ${actionDocs.join("; ")}.`
            : toolName === "pressmake_audio"
              ? `Unified game audio synthesis tool. Enabled actions: ${actionDocs.join("; ")}.`
              : toolName === "pressmake_verify"
                ? `Unified candidate verification and playtest tool. Enabled actions: ${actionDocs.join("; ")}.`
                : toolName === "pressmake_plan"
                  ? `Planning-mode workflow tool (read-only). Actions: ${actionDocs.join(" and ")}.`
                  : `Optional Godot 4 engine plugin tool. Enabled actions: ${actionDocs.join("; ")}.`;

      specs.push({
        type: "function",
        name: toolName,
        description,
        inputSchema: {
          type: "object",
          properties: mergedProps,
          ...(required.length > 0 ? { required } : {}),
        },
      });
    }
    return specs;
  }

  /**
   * Projects quarantined legacy tool specs directly from registered canonical operations
   * (eliminating hand-written duplicate schemas in `host-tools.ts`).
   */
  buildLegacyToolSpecs(ctx: OperationAvailabilityContext): CodexDynamicToolSpec[] {
    if (ctx.mode === "text") return [];
    const available = this.listAvailable(ctx);
    const specs: CodexDynamicToolSpec[] = [];
    for (const op of available) {
      if (!op.legacyAlias) continue;
      const schema = op.legacyInputSchema ?? op.inputSchema;
      specs.push({
        type: "function",
        name: op.legacyAlias,
        description: op.legacyDescription ?? op.description,
        inputSchema: structuredClone(schema) as Record<string, unknown>,
      });
    }
    return specs;
  }

  /**
   * Authoritative single entry point for projecting tool specs for the resolved surface
   * (`"unified"` vs quarantined `"legacy"`).
   */
  buildToolSpecsForSurface(
    ctx: OperationAvailabilityContext,
    options?: { readonly defaultSurface?: HostToolSurface },
  ): CodexDynamicToolSpec[] {
    if (ctx.mode === "text") return [];
    const requestedSurface = ctx.toolSurface ?? ctx.callbacks?.toolSurface;
    const surface = resolveToolSurface(
      requestedSurface,
      options?.defaultSurface ? { defaultSurface: options.defaultSurface } : undefined,
    );
    return surface === "unified"
      ? this.buildUnifiedToolSpecs(ctx)
      : this.buildLegacyToolSpecs(ctx);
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
   * Validates an execution result object against the canonical operation's registered `resultSchema`.
   */
  validateOperationResult(
    operationId: string,
    result: unknown,
  ): { readonly valid: boolean; readonly reason?: string } {
    const op = this.byId.get(operationId);
    if (!op) return { valid: false, reason: `Unknown canonical operationId "${operationId}"` };
    const error = schemaViolation(op.resultSchema, result);
    return error ? { valid: false, reason: error } : { valid: true };
  }

  private validateInvocationInput(invocation: ResolvedOperationInvocation): string | null {
    const { operation, normalizedArgs } = invocation;
    if (operation.operationId === "verify.play_session") {
      const { action, ...args } = normalizedArgs;
      return schemaViolation(operation.inputSchema, { ...args, sessionAction: action });
    }
    const violation = describeSchemaViolation(operation.inputSchema, normalizedArgs);
    if (violation) {
      const hint = formatOperationValidationHint(invocation, {
        field: violation.field,
        path: violation.path,
      });
      return hint ? `${violation.message}. ${hint}` : violation.message;
    }
    if (operation.unifiedTool === "pressmake_asset" || operation.unifiedTool === "pressmake_audio") {
      const allowedKeys = new Set(Object.keys(operation.inputSchema.properties));
      const unknownKeys = Object.keys(normalizedArgs).filter(
        (key) => normalizedArgs[key] !== undefined && !allowedKeys.has(key),
      );
      if (unknownKeys.length > 0) {
        const safeUnknown = unknownKeys.filter((key) => EXPLAINED_UNSUPPORTED_PARAMS.has(key));
        const toolLabel = invocation.viaQuarantinedLegacySurface
          ? (invocation.legacyToolName ?? operation.unifiedTool)
          : operation.unifiedTool;
        const actionLabel = operation.action ?? operation.operationId;
        const firstPath = safeUnknown[0] ? `/${safeUnknown[0]}` : "/";
        const extraFields = [...safeUnknown, ...(safeUnknown.length < unknownKeys.length ? ["<unknown field>"] : [])];
        const base = invocation.viaQuarantinedLegacySurface
          ? `Unsupported parameter(s) for ${toolLabel} (path: ${firstPath}): ${extraFields.join(", ")}. Allowed parameters: ${[...allowedKeys].join(", ")}`
          : `Unsupported parameter(s) for ${toolLabel} action "${actionLabel}" (path: ${firstPath}): ${extraFields.join(", ")}. Allowed parameters: ${[...allowedKeys].join(", ")}`;
        const hint = formatOperationValidationHint(invocation, {
          path: firstPath,
          unknownKeys: extraFields,
        });
        return hint ? `${base}. ${hint}` : base;
      }
      if (
        operation.operationId === "asset.process_3d_actor" &&
        normalizedArgs.maxTriangles !== undefined &&
        normalizedArgs.maxGameTriangles !== undefined &&
        normalizedArgs.maxTriangles !== normalizedArgs.maxGameTriangles
      ) {
        const hint = formatOperationValidationHint(invocation, { path: "/maxTriangles" });
        const base =
          "Conflicting triangle limits for process_3d_actor (path: /maxTriangles, /maxGameTriangles): maxTriangles and maxGameTriangles must be equal when both are provided";
        return hint ? `${base}. ${hint}` : base;
      }
      if (operation.operationId === "asset.inflate_image_to_3d") {
        if (normalizedArgs.widthMeters !== undefined && normalizedArgs.heightMeters !== undefined) {
          const hint = formatOperationValidationHint(invocation, { path: "/widthMeters" });
          const base =
            "Conflicting dimensions for inflate_image_to_3d (path: /widthMeters, /heightMeters): specify at most one of widthMeters or heightMeters";
          return hint ? `${base}. ${hint}` : base;
        }
        if (normalizedArgs.thicknessMeters !== undefined && normalizedArgs.relativeThickness !== undefined) {
          const hint = formatOperationValidationHint(invocation, { path: "/thicknessMeters" });
          const base =
            "Conflicting thickness options for inflate_image_to_3d (path: /thicknessMeters, /relativeThickness): specify at most one of thicknessMeters or relativeThickness";
          return hint ? `${base}. ${hint}` : base;
        }
        if (typeof normalizedArgs.outputPath === "string") {
          try {
            assertInflate3DModelsOutputPath(normalizedArgs.outputPath);
          } catch {
            const hint = formatOperationValidationHint(invocation, { path: "/outputPath" });
            const base =
              "Invalid outputPath for inflate_image_to_3d (path: /outputPath): outputPath must be a safe workspace-relative .glb path under assets/models/";
            return hint ? `${base}. ${hint}` : base;
          }
        }
      }
    }
    return null;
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
          'Unsupported pressmake_tuning action (path: /action). Omit action or pass "update".',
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
      throw new Error(`Unsupported ${unifiedToolName} action (path: /action). Expected one of: ${expected}`);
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
      const { sessionAction: _sa, playAction: _pa, candidateWorkspaceDir: _workspace, ...sessionRest } = rest;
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
    if (!op) return null;
    const normalizedArgs = { ...rawArgs };
    if (op.operationId === "verify.play_session") delete normalizedArgs.candidateWorkspaceDir;

    return {
      operation: op,
      operationId: op.operationId,
      unifiedToolName: op.unifiedTool,
      ...(op.action ? { action: op.action } : {}),
      legacyToolName: toolName,
      normalizedArgs,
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
    if (
      invocation.operation.engineConstraint === "three-3d" &&
      !isEngineAllowed(ctx, "three-3d")
    ) {
      return {
        allowed: false,
        code: "ENGINE_MISMATCH",
        reason: `Operation "${invocation.operationId}" is only available on three-3d projects (current engine: ${ctx.engineId ?? "unknown"}).`,
      };
    }

    if (ctx.mode === "execute" && !invocation.operation.allowedInModes.includes("execute")) {
      return { allowed: false, code: "PLAN_MODE_REQUIRED", reason: `Operation "${invocation.operationId}" is only available in Plan Mode.` };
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

    if (!hasRequiredCallback(ctx, invocation.operation.requiredCallback)) {
      return { allowed: false, code: "CALLBACK_UNAVAILABLE", reason: `Operation "${invocation.operationId}" is unavailable in this session.` };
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
        const propSpec = props ? (asRecord(props[key]) ?? undefined) : undefined;
        const expected = describePropertyExpectation(propSpec);
        const base = expected
          ? `Missing required argument "${key}" for ${spec.name} (path: /${key}; expected ${expected})`
          : `Missing required argument "${key}" for ${spec.name} (path: /${key})`;
        const hint = this.formatMissingRequiredTransportHint(spec.name, key, args);
        return hint ? `${base}. ${hint}` : base;
      }
    }
    if (props && Object.hasOwn(props, "action")) {
      const actionProp = asRecord(props.action);
      const allowedEnum = Array.isArray(actionProp?.enum) ? actionProp.enum : null;
      if (allowedEnum && args.action !== undefined) {
        if (typeof args.action !== "string" || !allowedEnum.includes(args.action)) {
          return `Action is not permitted on ${spec.name} in ${mode} mode (path: /action). Expected one of: ${allowedEnum.map(String).join(", ")}`;
        }
      }
    }

    try {
      const resolved = this.resolveAnyInvocation(spec.name, args);
      if (resolved) {
        if (mode === "plan" && !resolved.operation.allowedInModes.includes("plan")) {
          if (resolved.action && !resolved.viaQuarantinedLegacySurface) {
            return `Action "${resolved.action}" on ${spec.name} is blocked in Plan Mode (read-only)`;
          }
          return `Tool ${spec.name} is blocked in Plan Mode (read-only)`;
        }
        return this.validateInvocationInput(resolved);
      }
    } catch (err) {
      return err instanceof Error ? err.message : String(err);
    }
    return null;
  }

  private formatMissingRequiredTransportHint(
    toolName: string,
    missingKey: string,
    args: Record<string, unknown>,
  ): string | null {
    try {
      const invocation = this.resolveAnyInvocation(toolName, args);
      return invocation ? formatOperationValidationHint(invocation, { field: missingKey }) : null;
    } catch {
      return null;
    }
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
   * Executes a canonical (or quarantined legacy) invocation through unified permission checks,
   * AbortSignal cancellation guards, and normalized error handling.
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
        errorCode: "TEXT_MODE_DISABLED",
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
        errorCode: "INVALID_ARGUMENTS",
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
        errorCode: ctx.mode === "plan" ? "PLAN_MODE_READ_ONLY" : "UNSUPPORTED_TOOL",
        text: ctx.mode === "plan" ? `Error: Tool "${toolName}" is blocked in Plan Mode (read-only).` : `Error: Unsupported dynamic tool: ${toolName}`,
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
        errorCode: perm.code,
        text: `Error: ${perm.reason}`,
      };
    }

    if (ctx.signal?.aborted) {
      const reason = ctx.signal.reason instanceof Error ? ctx.signal.reason.message : "Operation aborted";
      return {
        ok: false,
        operationId: invocation.operationId,
        impactScope: invocation.impactScope,
        permission: invocation.permission,
        idempotent: invocation.operation.idempotent,
        viaQuarantinedLegacySurface: invocation.viaQuarantinedLegacySurface,
        cancelled: true,
        errorCode: "ABORTED",
        text: `Error: ${reason}`,
      };
    }

    const executor = invocation.operation.executor ?? defaultExecutor;
    const inputError = this.validateInvocationInput(invocation);
    if (inputError) {
      return {
        ok: false,
        operationId: invocation.operationId,
        impactScope: invocation.impactScope,
        permission: invocation.permission,
        idempotent: invocation.operation.idempotent,
        viaQuarantinedLegacySurface: invocation.viaQuarantinedLegacySurface,
        errorCode: "INVALID_ARGUMENTS",
        text: `Error: Invalid arguments for ${invocation.operationId}: ${inputError}`,
      };
    }
    const signal = ctx.signal;
    let onAbort: (() => void) | undefined;
    try {
      const execPromise = Promise.resolve().then(() => {
        signal?.throwIfAborted();
        return executor(ctx, invocation.normalizedArgs, invocation);
      });
      let rawResult: UnifiedHostToolResult;
      if (signal) {
        // Prevent late rejections from becoming unhandledRejection after AbortSignal cancellation.
        execPromise.catch(() => {});
        const abortPromise = new Promise<never>((_, reject) => {
          const makeAbortErr = (): Error => {
            if (signal.reason instanceof Error) return signal.reason;
            const err = new Error(
              typeof signal.reason === "string" && signal.reason.trim().length > 0
                ? signal.reason
                : "Operation aborted",
            );
            err.name = "AbortError";
            return err;
          };
          if (signal.aborted) {
            reject(makeAbortErr());
            return;
          }
          onAbort = () => reject(makeAbortErr());
          signal.addEventListener("abort", onAbort, { once: true });
        });
        rawResult = await Promise.race([execPromise, abortPromise]);
      } else {
        rawResult = await execPromise;
      }

      if (signal?.aborted) {
        const reason = signal.reason instanceof Error ? signal.reason.message : "Operation aborted";
        return {
          ok: false,
          operationId: invocation.operationId,
          impactScope: invocation.impactScope,
          permission: invocation.permission,
          idempotent: invocation.operation.idempotent,
          viaQuarantinedLegacySurface: invocation.viaQuarantinedLegacySurface,
          cancelled: true,
          errorCode: "ABORTED",
          text: `Error: ${reason}`,
        };
      }

      const output = this.validateOperationResult(invocation.operationId, rawResult);
      if (!output.valid) throw new Error(`Invalid result for ${invocation.operationId}: ${output.reason}`);
      return {
        ...rawResult,
        operationId: invocation.operationId,
        impactScope: invocation.impactScope,
        permission: invocation.permission,
        idempotent: invocation.operation.idempotent,
        viaQuarantinedLegacySurface: invocation.viaQuarantinedLegacySurface,
        ...(!rawResult.ok ? { errorCode: "EXECUTION_ERROR" as const } : {}),
      };
    } catch (err) {
      const aborted = isAbortLikeError(err, signal);
      const message = err instanceof Error ? err.message : String(err);
      return {
        ok: false,
        operationId: invocation.operationId,
        impactScope: invocation.impactScope,
        permission: invocation.permission,
        idempotent: invocation.operation.idempotent,
        viaQuarantinedLegacySurface: invocation.viaQuarantinedLegacySurface,
        ...(aborted ? { cancelled: true, errorCode: "ABORTED" as const } : { errorCode: "EXECUTION_ERROR" as const }),
        text: `Error: ${message}`,
      };
    } finally {
      if (signal && onAbort) {
        signal.removeEventListener("abort", onAbort);
      }
    }
  }
}

// ============================================================================
// All 30 Canonical Core Operations (Authoritative Input & Result Schemas)
// ============================================================================

const CANONICAL_CORE_OPERATIONS: readonly CanonicalOperationSpecInput[] = [
  // --- pressmake_context (3 read-only operations) ---
  {
    operationId: "context.stage_context",
    unifiedTool: "pressmake_context",
    action: "stage_context",
    permission: "read_only",
    readOnly: true,
    allowedInModes: ["execute", "plan"],
    engineConstraint: "all",
    impactScope: "read_only",
    idempotent: true,
    longRunning: false,
    description: "Read src/config.json, src/assets.manifest.json, and design-constraints.json.",
    unifiedActionDoc: "`stage_context` (default — reads src/config.json, src/assets.manifest.json, design-constraints.json)",
    legacyDescription: "Read src/config.json, src/assets.manifest.json, and design-constraints.json from the Press Make project.",
    inputSchema: { type: "object", properties: {} },
    resultSchema: makeResultSchema("JSON payload containing config, assets, constraints, mode, and engineId."),
  },
  {
    operationId: "context.blender_status",
    unifiedTool: "pressmake_context",
    action: "blender_status",
    permission: "read_only",
    readOnly: true,
    allowedInModes: ["execute", "plan"],
    engineConstraint: "all",
    impactScope: "read_only",
    idempotent: true,
    longRunning: false,
    description: "Check local Blender 4.0+ CLI availability.",
    unifiedActionDoc: "`blender_status` (check local Blender 4.0+ CLI)",
    legacyDescription: "Check if local Blender 4.0+ CLI is installed and available for headless .blend -> .glb conversion.",
    inputSchema: { type: "object", properties: {} },
    resultSchema: makeResultSchema("JSON payload reporting Blender availability, binary path, and version."),
  },
  {
    operationId: "context.art_kit_list",
    unifiedTool: "pressmake_context",
    action: "art_kit_list",
    permission: "read_only",
    readOnly: true,
    allowedInModes: ["execute", "plan"],
    engineConstraint: "all",
    impactScope: "read_only",
    idempotent: true,
    longRunning: false,
    description: "List bundled offline HDRIs, PBR textures, and fallback GLBs.",
    unifiedActionDoc: "`art_kit_list` (list bundled offline HDRIs, PBR textures, and fallback GLBs)",
    legacyDescription:
      "List Press Make's bundled offline Art Kit (512x256 RGBE HDRIs, CC0 PBR textures, and sculpted fallback starter GLBs) with IDs, sizes, and material metadata. Zero network required.",
    inputSchema: { type: "object", properties: {} },
    resultSchema: makeResultSchema("JSON catalog of offline Art Kit asset IDs, sizes, and material metadata."),
  },

  // --- pressmake_asset (14 operations: 3 read-only + 11 writes/media) ---
  {
    operationId: "asset.library_search",
    unifiedTool: "pressmake_asset",
    action: "library_search",
    permission: "read_only",
    readOnly: true,
    allowedInModes: ["execute", "plan"],
    engineConstraint: "all",
    impactScope: "read_only",
    idempotent: true,
    longRunning: false,
    description: "Search workspace and local asset libraries by query and kind.",
    unifiedActionDoc: "`library_search` (search workspace & local libraries by query/kind/limit)",
    legacyDescription:
      "Search existing images, sprites, audio files, and 3D models in the workspace and local asset libraries.",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "library_search: optional substring filter." },
        kind: {
          type: "string",
          enum: ["all", "image", "audio", "model3d"],
          description: "library_search: asset kind filter (all|image|audio|model3d).",
        },
        limit: {
          type: "integer",
          minimum: 1,
          maximum: LIBRARY_SEARCH_MAX_LIMIT,
          description: `library_search: optional max results to return (1..${LIBRARY_SEARCH_MAX_LIMIT}).`,
        },
      },
    },
    resultSchema: makeResultSchema("JSON list of matching verified workspace and local library asset entries."),
  },
  {
    operationId: "asset.search_pbr_materials",
    unifiedTool: "pressmake_asset",
    action: "search_pbr_materials",
    permission: "read_only",
    readOnly: true,
    allowedInModes: ["execute", "plan"],
    engineConstraint: "all",
    impactScope: "read_only",
    idempotent: true,
    longRunning: false,
    description: "Search free CC0-1.0 ambientCG PBR materials and HDRIs by keyword, IDs, or type.",
    unifiedActionDoc:
      "`search_pbr_materials` (search free CC0-1.0 ambientCG PBR textures & HDRIs by query/ids/type/sort/limit)",
    inputSchema: {
      type: "object",
      properties: {
        query: {
          type: "string",
          minLength: 1,
          maxLength: 160,
          description: "search_pbr_materials: keyword filter (e.g. 'asphalt', 'grass', 'snow', 'wood', 'brick', 'metal', 'sunset').",
        },
        ids: {
          type: "array",
          minItems: 1,
          maxItems: AMBIENTCG_MAX_LIMIT,
          items: { type: "string", minLength: 1, maxLength: 80 },
          description: "search_pbr_materials: optional specific ambientCG asset IDs (e.g. ['Asphalt033']).",
        },
        type: {
          type: "string",
          enum: [...AMBIENTCG_ASSET_TYPES],
          description: "search_pbr_materials: asset type (material|hdri|decal|terrain; default 'material' unless ids is set).",
        },
        sort: {
          type: "string",
          enum: [...AMBIENTCG_SORT_MODES],
          description: "search_pbr_materials: sort order (popular|downloads|latest|oldest|alphabet; default 'popular').",
        },
        limit: {
          type: "integer",
          minimum: 1,
          maximum: AMBIENTCG_MAX_LIMIT,
          description: `search_pbr_materials: max results to return (1..${AMBIENTCG_MAX_LIMIT}, default 8).`,
        },
        offset: {
          type: "integer",
          minimum: 0,
          maximum: 1000,
          description: "search_pbr_materials: pagination offset (>= 0).",
        },
      },
    },
    resultSchema: makeResultSchema(
      "JSON search result of free CC0-1.0 ambientCG PBR materials/HDRIs with IDs, tags, maps, and download sizes.",
      {
        totalResults: { type: "integer" },
        count: { type: "integer" },
      },
    ),
  },
  {
    operationId: "asset.check_pixel_art",
    unifiedTool: "pressmake_asset",
    action: "check_pixel_art",
    permission: "read_only",
    readOnly: true,
    allowedInModes: ["execute", "plan"],
    engineConstraint: "all",
    impactScope: "read_only",
    idempotent: true,
    longRunning: false,
    description: "Inspect PNG pixel-art grid, palette, alpha, and outline.",
    unifiedActionDoc: "`check_pixel_art` (inspect PNG pixel-art grid/palette/alpha/outline)",
    legacyDescription:
      "Read-only quality inspection on a workspace PNG pixel-art sprite: detects logical grid resolution, integer upscale factor, semi-transparent fringe pixels, palette count, isolated noise pixels, outline coverage, and feet baseline row.",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string", description: "check_pixel_art / inspect_glb: workspace-relative file path." },
        expectedWidth: { type: "number", description: "check_pixel_art: expected logical width." },
        expectedHeight: { type: "number", description: "check_pixel_art: expected logical height." },
        maxColors: { type: "number", description: "check_pixel_art: max allowed color count." },
        outlineHex: { type: "string", description: "check_pixel_art: expected 6-digit hex outline color." },
        baselineRow: { type: "number", description: "check_pixel_art: expected feet baseline row." },
      },
      required: ["path"],
    },
    resultSchema: makeResultSchema("JSON pixel-art inspection report (grid size, palette count, alpha/outline checks)."),
  },
  {
    operationId: "asset.inspect_glb",
    unifiedTool: "pressmake_asset",
    action: "inspect_glb",
    permission: "read_only",
    readOnly: true,
    allowedInModes: ["execute", "plan"],
    engineConstraint: "all",
    impactScope: "read_only",
    idempotent: true,
    longRunning: false,
    description: "Inspect .glb meshes, triangles, bounds, and runtime readiness.",
    unifiedActionDoc: "`inspect_glb` (inspect .glb meshes/triangles/bounds/runtime readiness)",
    legacyDescription:
      "Inspect a glTF 2.0 binary (.glb) 3D model inside the workspace: reports mesh/material/animation/triangle counts, bounding box size, and self-contained offline compliance.",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string", description: "check_pixel_art / inspect_glb: workspace-relative file path." },
        assetProfile: assetProfileProperty,
        maxGameTriangles: {
          type: "integer",
          minimum: 100,
          maximum: 300000,
          description:
            "Maximum realtime triangle budget (inspect_glb / generate_3d_model / resume_media / process_3d_actor; alias of maxTriangles on process_3d_actor).",
        },
      },
      required: ["path"],
    },
    resultSchema: makeResultSchema("JSON GLB structural inspection report (triangles, bounds, animations, offline compliance)."),
  },
  {
    operationId: "asset.library_use",
    unifiedTool: "pressmake_asset",
    action: "library_use",
    permission: "workspace_write",
    readOnly: false,
    allowedInModes: ["execute"],
    engineConstraint: "all",
    impactScope: "asset_slot",
    idempotent: true,
    longRunning: false,
    description: "Copy verified library asset into workspace and record attribution.",
    unifiedActionDoc: "`library_use` (copy verified library asset into workspace & CREDITS.md)",
    legacyDescription:
      "Copy an existing verified asset found via pressmake_library_search into a candidate workspace path (and update CREDITS.md when attribution metadata is present).",
    inputSchema: {
      type: "object",
      properties: {
        assetId: { type: "string", description: "library_use / library_import: verified asset ID from library_search." },
        targetPath: { type: "string", description: "library_use / library_import: destination workspace path." },
        writeCredits: { type: "boolean", description: "library_use / library_import: record attribution in CREDITS.md." },
      },
      required: ["assetId", "targetPath"],
    },
    resultSchema: makeResultSchema("JSON receipt of copied asset targetPath, sha256, bytes, and CREDITS update."),
  },
  {
    operationId: "asset.library_import",
    unifiedTool: "pressmake_asset",
    action: "library_import",
    permission: "workspace_write",
    readOnly: false,
    allowedInModes: ["execute"],
    engineConstraint: "all",
    impactScope: "asset_slot",
    idempotent: true,
    longRunning: false,
    description: "Import verified library asset into workspace and record attribution.",
    unifiedActionDoc: "`library_import` (import verified library asset into workspace & CREDITS.md)",
    legacyDescription:
      "Import a verified cross-project library asset (found via pressmake_library_search) into isolated candidate staging and record license/attribution in CREDITS.md.",
    inputSchema: {
      type: "object",
      properties: {
        assetId: { type: "string", description: "library_use / library_import: verified asset ID from library_search." },
        targetPath: { type: "string", description: "library_use / library_import: destination workspace path." },
        writeCredits: { type: "boolean", description: "library_use / library_import: record attribution in CREDITS.md." },
      },
      required: ["assetId", "targetPath"],
    },
    resultSchema: makeResultSchema("JSON receipt of imported cross-project asset path, hash, and attribution."),
  },
  {
    operationId: "asset.fetch_pbr_material",
    unifiedTool: "pressmake_asset",
    action: "fetch_pbr_material",
    permission: "workspace_write",
    readOnly: false,
    allowedInModes: ["execute"],
    engineConstraint: "all",
    impactScope: "asset_slot",
    idempotent: true,
    longRunning: true,
    description:
      "Download (or reuse local cache for) a free CC0-1.0 ambientCG PBR material or HDRI into assets/, prioritizing OpenGL NormalGL maps and registering src/assets.manifest.json.",
    unifiedActionDoc:
      "`fetch_pbr_material` (fetch/cache free CC0-1.0 ambientCG PBR material or HDRI into assets/ with NormalGL, material.json, and assets.manifest.json registration)",
    inputSchema: {
      type: "object",
      properties: {
        assetId: {
          type: "string",
          minLength: 1,
          maxLength: 80,
          description: "fetch_pbr_material: ambientCG asset ID from search_pbr_materials (e.g. 'Asphalt033' or 'EveningSkyHDRI049B').",
        },
        resolution: {
          type: "string",
          enum: [...AMBIENTCG_RESOLUTIONS],
          description: "fetch_pbr_material: texture resolution ('1K' default, or '2K'; capped at 2048px budget).",
        },
        format: {
          type: "string",
          enum: [...AMBIENTCG_FORMATS],
          description: "fetch_pbr_material: preferred texture/HDRI format ('JPG' default for materials, 'PNG', or 'EXR'/'HDR' for HDRIs).",
        },
        outputDir: {
          type: "string",
          minLength: 1,
          maxLength: 240,
          description:
            "fetch_pbr_material: optional workspace-relative directory strictly under assets/ (default: 'assets/textures/ambientcg/<assetId>' or 'assets/hdri/ambientcg/<assetId>').",
        },
        updateManifest: {
          type: "boolean",
          description: "fetch_pbr_material: upsert CC0-1.0 slots with SHA-256 adoptedHash into src/assets.manifest.json (default: true).",
        },
        writeCredits: {
          type: "boolean",
          description: "fetch_pbr_material: record CC0-1.0 attribution in CREDITS.md (default: true).",
        },
        slotPrefix: {
          type: "string",
          minLength: 1,
          maxLength: 64,
          description: "fetch_pbr_material: optional manifest slotId prefix (default: 'ambientcg-<assetId>').",
        },
      },
      required: ["assetId"],
    },
    resultSchema: makeResultSchema(
      "JSON receipt of materialized CC0-1.0 PBR/HDRI maps, material.json path, cacheHit status, SHA-256 digests, and manifest registration.",
      {
        assetId: { type: "string" },
        cacheHit: { type: "boolean" },
        normalConvention: { type: "string", enum: ["OpenGL"] },
        license: { type: "string", enum: ["CC0-1.0"] },
        outputDir: { type: "string" },
        materialJsonPath: { type: "string" },
      },
    ),
  },
  {
    operationId: "asset.process_image",
    unifiedTool: "pressmake_asset",
    action: "process_image",
    permission: "workspace_write",
    readOnly: false,
    allowedInModes: ["execute"],
    engineConstraint: "all",
    impactScope: "asset_slot",
    idempotent: true,
    longRunning: false,
    description: "Process workspace image (bg_remove, trim, crop, resize, grid_split, PBR derivation).",
    unifiedActionDoc:
      "`process_image` (bg_remove, trim, crop, resize, grid_split, fix_pixel_art, normalize_frames, make_tileable, derive_pbr)",
    legacyDescription:
      "Process candidate PNG sprites/textures: bg_remove, trim, crop, resize, grid_split, fix_pixel_art, normalize_frames, make_tileable, or derive_pbr.",
    inputSchema: {
      type: "object",
      properties: {
        op: {
          type: "string",
          enum: [
            "bg_remove", "trim", "crop", "resize", "grid_split", "fix_pixel_art",
            "normalize_frames", "make_tileable", "derive_pbr",
          ],
          description: "process_image: image processing operation.",
        },
        inputPath: { type: "string", description: "process_image / blend_to_glb / process_3d_actor: workspace-relative input path." },
        outputPath: { type: "string", description: "Workspace-relative output path (.png/.jpg/.webp/.glb or recovered media path)." },
        outputDir: { type: "string", description: "process_image (grid_split): output directory." },
        prefix: { type: "string", description: "process_image (grid_split): frame filename prefix." },
        tolerance: { type: "number" },
        keyColorHex: { type: "string" },
        feather: { type: "number" },
        padding: { type: "number" },
        x: { type: "number" },
        y: { type: "number" },
        width: { type: "number" },
        height: { type: "number" },
        interpolation: { type: "string", enum: ["nearest", "bilinear"] },
        cols: { type: "number" },
        rows: { type: "number" },
        skipEmpty: { type: "boolean" },
        emitAtlasJson: { type: "boolean" },
        atlasPath: { type: "string" },
        targetWidth: { type: "integer", minimum: 1, maximum: MAX_PIXEL_ART_TARGET_DIMENSION },
        targetHeight: { type: "integer", minimum: 1, maximum: MAX_PIXEL_ART_TARGET_DIMENSION },
        mergeDistance: { type: "number" },
        preserveScale: { type: "boolean" },
        despill: { type: "boolean" },
        removeInteriorHoles: { type: "boolean" },
        anchor: { type: "string", enum: ["bottom-center", "center"] },
        alphaThreshold: { type: "number", minimum: 0, maximum: 254 },
        blendFraction: { type: "number", minimum: 0.02, maximum: 0.5 },
        normalOutputPath: { type: "string" },
        roughnessOutputPath: { type: "string" },
        normalStrength: { type: "number", minimum: 0, maximum: 32 },
        normalConvention: { type: "string", enum: ["opengl", "directx"] },
      },
      required: ["op", "inputPath"],
    },
    resultSchema: makeResultSchema("JSON receipt of processed image output path(s), dimensions, and metrics."),
  },
  {
    operationId: "asset.generate_3d_prop",
    unifiedTool: "pressmake_asset",
    action: "generate_3d_prop",
    permission: "workspace_write",
    readOnly: false,
    allowedInModes: ["execute"],
    engineConstraint: "all",
    impactScope: "asset_slot",
    idempotent: true,
    longRunning: false,
    description: "Generate zero-cost procedural low-poly .glb prop.",
    unifiedActionDoc: "`generate_3d_prop` (zero-cost procedural low-poly .glb prop)",
    legacyDescription:
      "Generate a zero-cost, self-contained procedural low-poly glTF 2.0 binary (.glb) 3D prop (crate, crystal, tree, spaceship, tower, coin) directly into the candidate workspace.",
    inputSchema: {
      type: "object",
      properties: {
        preset: { type: "string", enum: [...PROP_3D_PRESETS], description: "generate_3d_prop: procedural prop preset." },
        outputPath: { type: "string", description: "Workspace-relative tracked .glb output path." },
        primaryHex: { type: "string" },
        accentHex: { type: "string" },
        scale: { type: "number", minimum: 0.2, maximum: 10 },
        seed: { type: "integer", minimum: 0, maximum: 1_000_000 },
      },
      required: ["preset", "outputPath"],
    },
    resultSchema: makeResultSchema("JSON receipt of procedural GLB outputPath, sha256, triangles, and bounds."),
  },
  {
    operationId: "asset.inflate_image_to_3d",
    unifiedTool: "pressmake_asset",
    action: "inflate_image_to_3d",
    permission: "workspace_write",
    readOnly: false,
    allowedInModes: ["execute"],
    engineConstraint: "all",
    impactScope: "asset_slot",
    idempotent: true,
    longRunning: false,
    description:
      "Instantly inflate a 2D workspace PNG/WebP/JPEG image into a self-contained, grounded 3D .glb prop (zero cloud wait, zero Blender) and register it in src/assets.manifest.json.",
    unifiedActionDoc:
      "`inflate_image_to_3d` (zero-cost instant pure-TS 2D image -> 3D inflated .glb prop: sign/sticker/plush/food/pillow)",
    inputSchema: {
      type: "object",
      properties: {
        inputPath: {
          type: "string",
          minLength: 1,
          maxLength: 512,
          description: "inflate_image_to_3d: workspace-relative source PNG/WebP/JPEG image path.",
        },
        outputPath: {
          type: "string",
          minLength: 1,
          maxLength: 512,
          description: "inflate_image_to_3d: workspace-relative .glb destination strictly under assets/models/ (e.g. assets/models/neon-sign.glb).",
        },
        preset: {
          type: "string",
          enum: [...INFLATE_3D_PRESETS],
          description: 'inflate_image_to_3d: 3D inflation preset ("sign"|"sticker"|"plush"|"food"|"pillow"; default "plush").',
          validationMessage: `Unsupported inflate_image_to_3d preset (expected ${INFLATE_3D_PRESETS.join("|")})`,
        },
        widthMeters: {
          type: "number",
          minimum: INFLATE_3D_LIMITS.minDimensionMeters,
          maximum: INFLATE_3D_LIMITS.maxDimensionMeters,
          description: "inflate_image_to_3d: target physical width in meters (mutually exclusive with heightMeters).",
        },
        heightMeters: {
          type: "number",
          minimum: INFLATE_3D_LIMITS.minDimensionMeters,
          maximum: INFLATE_3D_LIMITS.maxDimensionMeters,
          description: "inflate_image_to_3d: target physical height in meters (default 1.0 when neither widthMeters nor heightMeters is set).",
        },
        maxTriangles: {
          type: "integer",
          minimum: INFLATE_3D_LIMITS.minTriangles,
          maximum: INFLATE_3D_LIMITS.maxTriangles,
          description: `inflate_image_to_3d: strict upper triangle budget (default ${INFLATE_3D_LIMITS.defaultMaxTriangles}).`,
        },
        profile: {
          type: "string",
          enum: [...INFLATE_3D_PROFILES],
          description: "inflate_image_to_3d: optional height profile override (round|soft|pillow|flat|cone).",
        },
        thicknessMeters: {
          type: "number",
          minimum: INFLATE_3D_LIMITS.minThicknessMeters,
          maximum: INFLATE_3D_LIMITS.maxThicknessMeters,
          description: "inflate_image_to_3d: optional explicit symmetric depth in meters (mutually exclusive with relativeThickness).",
        },
        relativeThickness: {
          type: "number",
          minimum: INFLATE_3D_LIMITS.minRelativeThickness,
          maximum: INFLATE_3D_LIMITS.maxRelativeThickness,
          description: "inflate_image_to_3d: optional thickness relative to inscribed diameter (mutually exclusive with thicknessMeters).",
        },
        back: {
          type: "string",
          enum: [...INFLATE_3D_BACK_MODES],
          description: 'inflate_image_to_3d: back face finish ("mirror" artwork or solid "color").',
        },
        backColorHex: {
          type: "string",
          pattern: "^#?[0-9a-fA-F]{6}$",
          description: 'inflate_image_to_3d: optional #RRGGBB solid back color when back="color" (defaults to dominant foreground color).',
        },
        backScale: {
          type: "number",
          minimum: 0,
          maximum: 1,
          description: "inflate_image_to_3d: back inflation multiplier in [0, 1] (0 = flat back, 1 = symmetric front/back).",
        },
        orient: {
          type: "string",
          enum: [...INFLATE_3D_ORIENTATIONS],
          description: 'inflate_image_to_3d: grounded orientation ("upright" faces +Z with +Y up; "flat" lies on ground facing +Y).',
        },
        backgroundMode: {
          type: "string",
          enum: [...INFLATE_3D_BACKGROUND_MODES],
          description: 'inflate_image_to_3d: foreground segmentation mode ("auto"|"alpha"|"corner"|"none"; default "auto").',
        },
        textureSize: {
          type: "integer",
          minimum: INFLATE_3D_LIMITS.minTextureSize,
          maximum: INFLATE_3D_LIMITS.maxTextureSize,
          description: "inflate_image_to_3d: max embedded albedo texture dimension in px (default 512; 1024 for sign; <= 2048).",
        },
        slotId: {
          type: "string",
          minLength: 1,
          maxLength: 128,
          description: "inflate_image_to_3d: optional src/assets.manifest.json model3d slotId (defaults to filename slug).",
        },
        label: {
          type: "string",
          minLength: 1,
          maxLength: 160,
          description: "inflate_image_to_3d: optional human-readable manifest slot label.",
        },
        updateManifest: {
          type: "boolean",
          description: "inflate_image_to_3d: register/update model3d slot in src/assets.manifest.json (default true).",
        },
      },
      required: ["inputPath", "outputPath"],
    },
    resultSchema: makeResultSchema(
      "JSON receipt with inflated GLB outputPath, adoptedHash, dimensionsMeters, triangleCount, runtime intake status, and manifest slotId.",
      {
        outputPath: { type: "string" },
        adoptedHash: { type: "string" },
        slotId: { type: "string" },
        triangleCount: { type: "integer" },
        manifestUpdated: { type: "boolean" },
      },
    ),
  },
  {
    operationId: "asset.generate_kitbash",
    unifiedTool: "pressmake_asset",
    action: "generate_kitbash",
    permission: "workspace_write",
    readOnly: false,
    allowedInModes: ["execute"],
    engineConstraint: "all",
    impactScope: "asset_slot",
    idempotent: true,
    longRunning: true,
    description: "Generate parametric Blender 4.0+ multi-material kitbash .glb.",
    unifiedActionDoc: "`generate_kitbash` (parametric Blender 4.0+ multi-material kitbash .glb)",
    legacyDescription:
      "Generate a custom-seeded multi-material Blender 4.0+ kitbash .glb (city-pack, coastal-pack, hero-coupe, landmark-arch) with baked _SMOOTH_NORMAL and grounded Y=0 / -Z forward pivot directly into the workspace.",
    inputSchema: {
      type: "object",
      properties: {
        recipe: { type: "string", enum: [...KITBASH_RECIPES], description: "generate_kitbash: Blender kitbash recipe.", validationMessage: "Unsupported kitbash recipe" },
        outputPath: { type: "string", description: "Workspace-relative tracked .glb output path." },
        seed: { type: "integer", minimum: 0, maximum: 1_000_000 },
        palette: { type: "string", description: "generate_kitbash: optional palette preset." },
        timeoutMs: { type: "number", description: "generate_kitbash / blend_to_glb: timeout in ms." },
      },
      required: ["recipe", "outputPath"],
    },
    resultSchema: makeResultSchema("JSON receipt of generated Blender kitbash GLB path and inspection summary."),
  },
  {
    operationId: "asset.materialize_art_kit",
    unifiedTool: "pressmake_asset",
    action: "materialize_art_kit",
    permission: "workspace_write",
    readOnly: false,
    allowedInModes: ["execute"],
    engineConstraint: "all",
    impactScope: "asset_slot",
    idempotent: true,
    longRunning: false,
    description: "Copy requested offline Art Kit files into workspace.",
    unifiedActionDoc: "`materialize_art_kit` (copy requested offline Art Kit IDs into workspace)",
    legacyDescription:
      "Copy ONLY requested asset IDs from Press Make's verified offline Art Kit into assets/art-kit/.",
    inputSchema: {
      type: "object",
      properties: {
        assetIds: {
          type: "array",
          minItems: 1,
          maxItems: 24,
          items: { type: "string" },
          description: "materialize_art_kit: exact asset IDs from pressmake_context(action='art_kit_list').",
        },
        targetSubdir: { type: "string", description: "materialize_art_kit: target directory (default assets/art-kit)." },
      },
      required: ["assetIds"],
    },
    resultSchema: makeResultSchema("JSON list of materialized offline Art Kit workspace paths and hashes."),
  },
  {
    operationId: "asset.process_3d_actor",
    unifiedTool: "pressmake_asset",
    action: "process_3d_actor",
    permission: "workspace_write",
    readOnly: false,
    allowedInModes: ["execute"],
    engineConstraint: "all",
    impactScope: "asset_slot",
    idempotent: true,
    longRunning: true,
    description: "Normalize/decimate/auto-rig/WebP-optimize .glb actor and emit .actor.json.",
    unifiedActionDoc: "`process_3d_actor` (normalize/decimate/auto-rig/WebP-optimize .glb + emit .actor.json)",
    legacyDescription:
      "Normalize and optimize a workspace 3D .glb asset and emit a verified .actor.json contract sidecar.",
    inputSchema: {
      type: "object",
      properties: {
        inputPath: { type: "string", description: "Workspace-relative source .glb path." },
        outputPath: { type: "string", description: "Workspace-relative runtime .glb output path." },
        actorId: { type: "string", description: "process_3d_actor: semantic actor identifier." },
        role: { type: "string", enum: ["humanoid_actor", "creature_actor", "vehicle_prop", "environment_prop"] },
        budgetTier: { type: "string", enum: [...ACTOR_BUDGET_TIERS] },
        stylePreset: { type: "string", enum: ["pbr", "cel-stylized"] },
        styleMode: { type: "string", enum: ["stylized-cel", "unbound-neon", "pbr"] },
        bakeSmoothNormals: { type: "boolean" },
        targetHeightMeters: { type: "number" },
        maxTriangles: {
          type: "integer",
          minimum: 100,
          maximum: 300000,
          description: "process_3d_actor: maximum runtime triangle budget (compatible alias of maxGameTriangles).",
        },
        maxGameTriangles: {
          type: "integer",
          minimum: 100,
          maximum: 300000,
          description: "process_3d_actor: maximum runtime triangle budget (compatible alias of maxTriangles).",
        },
        maxTextureDimension: { type: "integer", minimum: 256, maximum: 4096 },
        textureEncoding: { type: "string", enum: ["webp", "preserve"] },
        preserveOriginalGeometry: { type: "boolean" },
        autoRig: { type: "boolean" },
        posePreset: { type: "string", enum: ["a-pose", "t-pose"], description: "Humanoid pose preset (defaults to T-pose for Voxa3D text-to-3D humanoid generation; supports T-pose/A-pose for zero-Blender local auto-rigging)." },
        facingYawDeg: { type: "number", description: "process_3d_actor: optional front-facing yaw override in degrees." },
        landmarkOverrides: {
          type: "object",
          additionalProperties: true,
          description: "process_3d_actor: optional 13-pin landmark overrides for local humanoid auto-rigging.",
        },
      },
      required: ["inputPath"],
    },
    resultSchema: makeResultSchema("JSON receipt with normalized runtime GLB path, actor contract sidecar, and triangle/texture budgets."),
  },
  {
    operationId: "asset.blend_to_glb",
    unifiedTool: "pressmake_asset",
    action: "blend_to_glb",
    permission: "workspace_write",
    readOnly: false,
    allowedInModes: ["execute"],
    engineConstraint: "all",
    impactScope: "asset_slot",
    idempotent: true,
    longRunning: true,
    description: "Convert workspace .blend to .glb via Blender 4.0+.",
    unifiedActionDoc: "`blend_to_glb` (convert workspace .blend to .glb via Blender 4.0+)",
    legacyDescription:
      "Safely convert a workspace .blend source file into a verified self-contained .glb via local Blender 4.0+ CLI.",
    inputSchema: {
      type: "object",
      properties: {
        inputPath: { type: "string", description: "Workspace-relative .blend path." },
        outputPath: { type: "string", description: "Workspace-relative .glb output path." },
        timeoutMs: { type: "number" },
      },
      required: ["inputPath", "outputPath"],
    },
    resultSchema: makeResultSchema("JSON receipt of converted GLB path, byte length, and inspection summary."),
  },
  {
    operationId: "asset.create_vfx_recipe",
    unifiedTool: "pressmake_asset",
    action: "create_vfx_recipe",
    permission: "workspace_write",
    readOnly: false,
    allowedInModes: ["execute"],
    engineConstraint: "three-3d",
    impactScope: "asset_slot",
    idempotent: true,
    longRunning: false,
    description:
      "Validate, sanitize, write a custom 3D GPU VFX recipe (src/vfx/<id>.vfx.json), and optionally render a daylight/dark self-check preview.",
    unifiedActionDoc:
      "`create_vfx_recipe` (validate/sanitize custom 3D GPU VFX recipe to src/vfx/<id>.vfx.json with optional daylight/dark preview)",
    inputSchema: {
      type: "object",
      properties: {
        recipe: {
          type: "object",
          additionalProperties: true,
          description:
            "create_vfx_recipe: declarative VfxRecipeDocument (schemaVersion: 1, id, name, basePreset? or layers[], optional paths[], palette, surfaceMode).",
        },
        outputPath: {
          type: "string",
          maxLength: 1024,
          description:
            'create_vfx_recipe: optional workspace-relative .vfx.json path (default: "src/vfx/<id>.vfx.json").',
        },
        surfaceMode: {
          type: "string",
          enum: ["daylight", "dark"],
          description:
            'create_vfx_recipe: target lighting surface profile ("daylight" default or "dark").',
        },
        preview: {
          type: "boolean",
          description:
            "create_vfx_recipe: render optional WebGL2 preview & pixel health report when host preview hook is enabled (default: true).",
        },
      },
      required: ["recipe"],
    },
    resultSchema: makeResultSchema(
      "JSON receipt with recipeId, outputPath, sanitizer warnings, budgetSummary, and optional preview pixel health metrics.",
      {
        recipeId: { type: "string" },
        outputPath: { type: "string" },
        warnings: { type: "array", items: { type: "string" } },
      },
    ),
  },
  {
    operationId: "asset.generate_image",
    unifiedTool: "pressmake_asset",
    action: "generate_image",
    permission: "external_media",
    readOnly: false,
    allowedInModes: ["execute"],
    engineConstraint: "all",
    impactScope: "asset_slot",
    idempotent: true,
    longRunning: true,
    requiredCallback: "generateImage",
    description: "Generate 2D sprite/tile/background via configured image provider.",
    unifiedActionDoc:
      "`generate_image` (generate 2D sprite/tile/background via configured image provider; supports waitSeconds 0..90, default 15s—pass 0 to batch in background)",
    legacyDescription:
      "Generate a 2D game sprite, icon, tile, or background via the configured image provider. The project's Art Style Bible applies by default. Set ignoreArtDirection=true to opt out. When transparentBackground=true on PNG output, applies alpha background removal.",
    inputSchema: {
      type: "object",
      properties: {
        prompt: { type: "string", description: "Visual description for generate_image / generate_3d_model." },
        slotId: { type: "string", description: "generate_image: existing manifest slot ID." },
        assetKind: { type: "string", enum: ["sprite", "spritesheet", "background", "poster"] },
        outputPath: { type: "string", description: "Workspace-relative image path (.png/.jpg/.jpeg/.webp)." },
        operationId: mediaOperationProperty,
        waitSeconds: mediaWaitSecondsProperty,
        providerId: { type: "string" },
        modelId: { type: "string" },
        aspectRatio: { type: "string", enum: ["1:1", "16:9", "9:16", "4:3", "3:4"] },
        transparentBackground: { type: "boolean" },
        ignoreArtDirection: { type: "boolean" },
        referencePaths: { type: "array", maxItems: 6, items: { type: "string" } },
      },
      required: ["prompt", "outputPath"],
    },
    resultSchema: makeResultSchema("JSON media operation outcome (completed/pending/failed), operationId, outputPath, and hash.", {
      operationId: { type: "string" },
      outcome: mediaOutcomeProperty,
      kind: { type: "string" },
    }),
  },
  {
    operationId: "asset.generate_ui_skin",
    unifiedTool: "pressmake_asset",
    action: "generate_ui_skin",
    permission: "external_media",
    readOnly: false,
    allowedInModes: ["execute"],
    engineConstraint: "all",
    impactScope: "asset_slot",
    idempotent: true,
    longRunning: true,
    requiredCallback: "generateImage",
    description:
      "Generate a cohesive 2-asset Game UI skin (transparent Crest/Emblem PNG + 9-slice validated Panel/Frame PNG + descriptor JSON) with safe ornament-only fallback.",
    unifiedActionDoc:
      "`generate_ui_skin` (generate 2-asset UI skin pair: alpha-cleaned emblem + 9-slice validated frame + descriptor JSON; safe ornament-only fallback when frame fails 9-slice checks)",
    inputSchema: {
      type: "object",
      properties: {
        prompt: {
          type: "string",
          description: "generate_ui_skin: visual theme, material, and mood description for the 2-asset UI skin.",
        },
        palette: { type: "string", description: "generate_ui_skin: optional palette summary." },
        motif: {
          type: "string",
          description: "generate_ui_skin: optional shape motif (chamfer, ink-seal, tactical-bracket, rounded-craft, editorial).",
        },
        emblemPath: {
          type: "string",
          description: 'generate_ui_skin: workspace-relative PNG output path for emblem (default: "assets/ui/skin-emblem.png").',
        },
        framePath: {
          type: "string",
          description: 'generate_ui_skin: workspace-relative PNG output path for 9-slice frame (default: "assets/ui/skin-frame.png").',
        },
        descriptorPath: {
          type: "string",
          description: 'generate_ui_skin: workspace-relative JSON output path for validated bundle descriptor (default: "assets/ui/ui-skin.descriptor.json").',
        },
        emblemSlotId: { type: "string", description: 'generate_ui_skin: manifest slot ID for emblem (default: "ui-skin-emblem").' },
        frameSlotId: { type: "string", description: 'generate_ui_skin: manifest slot ID for frame (default: "ui-skin-frame").' },
        dpr: { type: "number", minimum: 1, maximum: 4, description: "generate_ui_skin: authoring device pixel ratio (default: 2)." },
        insets: {
          type: "object",
          description: "generate_ui_skin: optional explicit 9-slice insets { top, right, bottom, left } in source pixels.",
          properties: {
            top: { type: "integer", minimum: 1 },
            right: { type: "integer", minimum: 1 },
            bottom: { type: "integer", minimum: 1 },
            left: { type: "integer", minimum: 1 },
          },
          required: ["top", "right", "bottom", "left"],
        },
        edgeMode: { type: "string", enum: ["stretch", "repeat", "round"] },
        updateManifest: { type: "boolean", description: "generate_ui_skin: upsert emblem & frame slots in src/assets.manifest.json (default: true)." },
        operationId: mediaOperationProperty,
        waitSeconds: mediaWaitSecondsProperty,
        providerId: { type: "string" },
        modelId: { type: "string" },
        ignoreArtDirection: { type: "boolean" },
      },
      required: ["prompt"],
    },
    resultSchema: makeResultSchema(
      "JSON 2-asset UI skin result with final-PNG SHA-256 digests, validated descriptor, and frameRenderMode (nine-slice or ornament-only).",
      {
        operationId: { type: "string" },
        outcome: { type: "string" },
        frameRenderMode: { type: "string", enum: ["nine-slice", "ornament-only"] },
      },
    ),
  },
  {
    operationId: "asset.generate_3d_model",
    unifiedTool: "pressmake_asset",
    action: "generate_3d_model",
    permission: "external_media",
    readOnly: false,
    allowedInModes: ["execute"],
    engineConstraint: "all",
    impactScope: "asset_slot",
    idempotent: true,
    longRunning: true,
    requiredCallback: "generateModel3d",
    description: "Queue PBR .glb 3D model generation in host background.",
    unifiedActionDoc:
      "`generate_3d_model` (queue PBR .glb 3D model in host background; defaults to waitSeconds=0 so you can write code immediately and collect later via resume_media)",
    legacyDescription:
      "Generate a PBR glTF 2.0 binary (.glb) 3D model via the configured 3D provider with durable host-managed background execution.",
    inputSchema: {
      type: "object",
      properties: {
        prompt: { type: "string", description: "Visual description for generate_image / generate_3d_model." },
        outputPath: { type: "string", description: "Workspace-relative .glb output path." },
        operationId: mediaOperationProperty,
        waitSeconds: mediaWaitSecondsProperty,
        providerId: { type: "string" },
        modelId: { type: "string" },
        mode: { type: "string", enum: ["text-to-3d", "image-to-3d"] },
        referencePath: { type: "string", description: "generate_3d_model: workspace-relative reference image path." },
        targetPolycount: { type: "integer", minimum: 100, maximum: 300000 },
        assetProfile: assetProfileProperty,
        posePreset: { type: "string", enum: ["a-pose", "t-pose"], description: "Humanoid pose preset (defaults to T-pose for Voxa3D text-to-3D humanoid generation; supports T-pose/A-pose for zero-Blender local auto-rigging)." },
        maxGameTriangles: { type: "integer", minimum: 100, maximum: 300000 },
        assetUsage: { type: "string", enum: ["realtime", "source"] },
        texture: { type: "boolean" },
        pbr: { type: "boolean" },
        rig: { type: "boolean", description: "Request cloud auto-rigging and animation generation when supported by the provider (Voxa3D/Tripo/Meshy); automatically falls back to zero-Blender local auto-rigging if unavailable." },
        animationPreset: { type: "string", description: "Optional single cloud animation preset (e.g. idle, walk, run, wave, combat_idle)." },
        animationPresets: {
          type: "array",
          minItems: 1,
          maxItems: 10,
          items: { type: "string" },
          description: "Optional list of cloud animation presets (Voxa3D defaults to [idle, walk, run] when rig=true and caps at 5 clips).",
        },
        animationActions: {
          type: "object",
          additionalProperties: { anyOf: [{ type: "integer", minimum: 0 }, { type: "string" }] },
          description: "Optional semantic slot -> preset or 'prompt:<description>' map (e.g. { idle: 'idle', move: 'walk', light: 'prompt:fast horizontal sword slash' }).",
        },
        animationPrompts: {
          type: "array",
          minItems: 1,
          maxItems: 5,
          items: {
            type: "object",
            properties: {
              clipName: { type: "string", minLength: 1, maxLength: 64 },
              prompt: { type: "string", minLength: 1, maxLength: 1024 },
            },
            required: ["clipName", "prompt"],
            additionalProperties: false,
          },
          description: "Optional custom natural-language motion clips for Voxa3D animate_model (max 5 clips per character to control credit cost).",
        },
        animationInPlace: { type: "boolean", description: "Request in-place locomotion animations when supported." },
      },
      required: ["prompt", "outputPath"],
    },
    resultSchema: makeResultSchema("JSON durable 3D media job receipt (operationId, outcome, outputPath, polycount).", {
      operationId: { type: "string" },
      outcome: mediaOutcomeProperty,
      kind: { type: "string" },
    }),
  },
  {
    operationId: "asset.resume_media",
    unifiedTool: "pressmake_asset",
    action: "resume_media",
    permission: "external_media",
    readOnly: false,
    allowedInModes: ["execute"],
    engineConstraint: "all",
    impactScope: "asset_slot",
    idempotent: true,
    longRunning: true,
    requiredCallback: "resumeMediaOperation",
    description: "Collect or check a durable background media operation.",
    unifiedActionDoc:
      "`resume_media` (collect or check a background media operation by operationId/kind/outputPath; defaults to waitSeconds=0 for instant collect/peek, or up to 90s when waiting)",
    legacyDescription:
      "Check status, wait (optional waitSeconds 0..90, default 0), or collect a background/recorded media operation by operation ID and write verified bytes to the candidate workspace.",
    inputSchema: {
      type: "object",
      properties: {
        operationId: mediaOperationProperty,
        kind: {
          type: "string",
          enum: [...MediaOperationKindSchema.options],
          description: "resume_media kind (image|speech|sfx|music|model3d).",
        },
        waitSeconds: mediaWaitSecondsProperty,
        assetProfile: assetProfileProperty,
        assetUsage: { type: "string", enum: ["realtime", "source"] },
        maxGameTriangles: { type: "integer", minimum: 100, maximum: 300000 },
        outputPath: { type: "string", description: "Workspace-relative path matching the media format." },
      },
      required: ["operationId", "kind", "outputPath"],
    },
    resultSchema: makeResultSchema("JSON status/collection receipt for durable background media operation.", {
      operationId: { type: "string" },
      outcome: mediaOutcomeProperty,
      kind: { type: "string" },
    }),
  },

  // --- pressmake_audio (4 operations) ---
  {
    operationId: "audio.procedural",
    unifiedTool: "pressmake_audio",
    action: "procedural",
    permission: "workspace_write",
    readOnly: false,
    allowedInModes: ["execute"],
    engineConstraint: "all",
    impactScope: "asset_slot",
    idempotent: true,
    longRunning: false,
    description: "Generate deterministic 16-bit PCM WAV SFX/BGM.",
    unifiedActionDoc: "`procedural` (deterministic 16-bit PCM WAV SFX/BGM using preset + outputPath)",
    legacyDescription:
      "Synthesize a deterministic Web-ready 16-bit PCM WAV sound effect or looping BGM into the candidate workspace.",
    inputSchema: {
      type: "object",
      properties: {
        outputPath: { type: "string", description: "Workspace-relative .wav output path." },
        preset: { type: "string", enum: [...AUDIO_PRESETS], description: "procedural / sfx: audio synthesis preset.", validationMessage: "Unknown audio preset" },
        durationSec: { type: "number", description: "Target duration in seconds." },
        frequencyHz: { type: "number", description: "procedural: base frequency in Hz." },
        volume: { type: "number", description: "procedural: output gain." },
        seed: { type: "number", description: "procedural: deterministic synthesis seed." },
      },
      required: ["preset", "outputPath"],
    },
    resultSchema: makeResultSchema("JSON receipt of generated WAV outputPath, sampleRate, and durationSec."),
  },
  {
    operationId: "audio.sfx",
    unifiedTool: "pressmake_audio",
    action: "sfx",
    permission: "external_media",
    readOnly: false,
    allowedInModes: ["execute"],
    engineConstraint: "all",
    impactScope: "asset_slot",
    idempotent: true,
    longRunning: true,
    requiredCallback: "generateSfx",
    description: "Generate AI sound effect via configured audio provider.",
    unifiedActionDoc: "`sfx` (AI sound effect generation; default waitSeconds=15, pass 0 for background)",
    legacyDescription:
      "Generate a high-fidelity Web-ready game sound effect via the configured SFX provider.",
    inputSchema: {
      type: "object",
      properties: {
        prompt: { type: "string", description: "sfx / music: sound effect or music description." },
        outputPath: {
          type: "string",
          description:
            "Workspace-relative .mp3, .wav, .ogg, .flac, or .m4a output path (prefer .mp3 for ElevenLabs; resume_media auto-aligns extension to returned format).",
        },
        operationId: mediaOperationProperty,
        waitSeconds: mediaWaitSecondsProperty,
        providerId: { type: "string" },
        modelId: { type: "string" },
        durationSec: { type: "number", minimum: 0.5, maximum: 30, description: "Target SFX duration in seconds (0.5–30s)." },
        promptInfluence: { type: "number", minimum: 0, maximum: 1 },
        loop: { type: "boolean" },
        preset: { type: "string", enum: [...AUDIO_PRESETS] },
      },
      required: ["prompt", "outputPath"],
    },
    resultSchema: makeResultSchema("JSON SFX media operation receipt (operationId, outcome, outputPath, durationSec).", {
      operationId: { type: "string" },
      outcome: { type: "string" },
    }),
  },
  {
    operationId: "audio.music",
    unifiedTool: "pressmake_audio",
    action: "music",
    permission: "external_media",
    readOnly: false,
    allowedInModes: ["execute"],
    engineConstraint: "all",
    impactScope: "asset_slot",
    idempotent: true,
    longRunning: true,
    requiredCallback: "generateMusic",
    description: "Generate AI background music track.",
    unifiedActionDoc: "`music` (AI background music track; default waitSeconds=5, runs in background if slower)",
    legacyDescription:
      "Generate a Web-ready background music track via the configured Music provider.",
    inputSchema: {
      type: "object",
      properties: {
        prompt: { type: "string", description: "sfx / music: sound effect or music description." },
        outputPath: {
          type: "string",
          description:
            "Workspace-relative .mp3, .wav, .ogg, .flac, or .m4a output path (prefer .mp3 for ElevenLabs; resume_media auto-aligns extension to returned format).",
        },
        operationId: mediaOperationProperty,
        waitSeconds: mediaWaitSecondsProperty,
        providerId: { type: "string" },
        modelId: { type: "string" },
        durationSec: { type: "number", minimum: 3, maximum: 180, description: "Target music duration in seconds (3–180s)." },
        instrumental: { type: "boolean" },
        loop: { type: "boolean" },
      },
      required: ["prompt", "outputPath"],
    },
    resultSchema: makeResultSchema("JSON music media operation receipt (operationId, outcome, outputPath, durationSec).", {
      operationId: { type: "string" },
      outcome: { type: "string" },
    }),
  },
  {
    operationId: "audio.tts",
    unifiedTool: "pressmake_audio",
    action: "tts",
    permission: "external_media",
    readOnly: false,
    allowedInModes: ["execute"],
    engineConstraint: "all",
    impactScope: "asset_slot",
    idempotent: true,
    longRunning: true,
    requiredCallback: "generateTts",
    description: "Synthesize voiceover/dialogue speech.",
    unifiedActionDoc: "`tts` (voiceover/dialogue speech synthesis; default waitSeconds=15, pass 0 for background)",
    legacyDescription:
      "Synthesize natural voiceover, character dialogue, or announcer lines as a Web-ready .wav or .mp3 audio file via the configured speech provider.",
    inputSchema: {
      type: "object",
      properties: {
        text: { type: "string", description: "tts: spoken script text (1-4000 chars)." },
        outputPath: { type: "string", description: "Workspace-relative .wav or .mp3 output path (resume_media auto-aligns extension to returned format)." },
        operationId: mediaOperationProperty,
        waitSeconds: mediaWaitSecondsProperty,
        providerId: { type: "string" },
        modelId: { type: "string" },
        model: { type: "string", description: "tts: alias for modelId." },
        voice: { type: "string", description: "tts: provider voice name." },
        stylePrompt: { type: "string", description: "tts: performance tone or delivery direction." },
        speakers: {
          type: "array",
          maxItems: 4,
          items: {
            type: "object",
            properties: {
              label: { type: "string" },
              voice: { type: "string" },
            },
            required: ["label", "voice"],
          },
        },
      },
      required: ["text", "outputPath"],
    },
    resultSchema: makeResultSchema("JSON speech synthesis receipt (operationId, outcome, outputPath, voice).", {
      operationId: { type: "string" },
      outcome: { type: "string" },
    }),
  },

  // --- pressmake_tuning (1 operation) ---
  {
    operationId: "tuning.update",
    unifiedTool: "pressmake_tuning",
    permission: "workspace_write",
    readOnly: false,
    allowedInModes: ["execute"],
    engineConstraint: "all",
    impactScope: "declared_param",
    idempotent: true,
    longRunning: false,
    description:
      "Atomically update numeric/boolean gameplay tuning values in src/config.json with schema range and step validation.",
    legacyDescription:
      "Atomically update numeric/boolean values in src/config.json with range & step validation.",
    inputSchema: {
      type: "object",
      properties: {
        patch: {
          type: "object",
          additionalProperties: true,
          description: "Key-value patch for src/config.json values.",
        },
      },
      required: ["patch"],
    },
    resultSchema: makeResultSchema("Confirmation text listing updated src/config.json tuning keys."),
  },

  // --- pressmake_verify (3 operations) ---
  {
    operationId: "verify.playtest_candidate",
    unifiedTool: "pressmake_verify",
    action: "playtest_candidate",
    permission: "verification",
    readOnly: false,
    allowedInModes: ["execute"],
    engineConstraint: "all",
    impactScope: "verification",
    idempotent: true,
    longRunning: true,
    requiredCallback: "playtestCandidate",
    description: "Build and run authoritative Chromium playtest gate.",
    unifiedActionDoc:
      "`playtest_candidate` (authoritative build + Chromium playtest gate returning assertions, console/page errors, and compact screenshots; optionally pass a partial viewport subset like viewports=['desktop'] for iteration diagnosis, and omit `viewports` for final verification to run the full trusted project profile)",
    legacyDescription:
      "Build and run Press Make's authoritative Playtest gate on the current candidate game, returning exact promotion gate reasons, page/console errors, assertion results, and compact rendered screenshots.",
    inputSchema: {
      type: "object",
      properties: {
        seed: { type: "number", description: "Optional deterministic seed (omit for canonical defaultSeed)." },
        sceneId: { type: "string", description: "Optional target scene ID." },
        viewports: {
          type: "array",
          minItems: 1,
          items: { type: "string", enum: [...ViewportIdSchema.options] },
          description:
            "playtest_candidate: optional viewport subset for diagnosis (omit for final check to run the full trusted project profile).",
        },
      },
    },
    resultSchema: makeResultSchema("Playtest gate summary with assertion results, console errors, and optional screenshot images."),
  },
  {
    operationId: "verify.play_session",
    unifiedTool: "pressmake_verify",
    action: "play_session",
    permission: "verification",
    readOnly: false,
    allowedInModes: ["execute"],
    engineConstraint: "all",
    impactScope: "verification",
    idempotent: false,
    longRunning: true,
    requiredCallback: "playSession",
    description: "Stateful multi-turn browser playtest session.",
    unifiedActionDoc:
      "`play_session` (stateful multi-turn Chromium session: pass sessionAction='open'|'act'|'inspect'|'capture'|'close')",
    legacyDescription:
      "Run a stateful multi-turn Chromium playtest session on the candidate workspace (`open` -> `act` -> `inspect` -> `capture` -> `close`).",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        sessionAction: {
          type: "string",
          enum: ["open", "act", "inspect", "capture", "close"],
          description: "play_session lifecycle action (required when action='play_session').",
        },
        ...playSessionSharedProps,
      },
      required: ["sessionAction"],
    },
    resultSchema: makeResultSchema("JSON play session state (sessionId, viewport, snapshot, and optional burst screenshots)."),
  },
  {
    operationId: "verify.simulate",
    unifiedTool: "pressmake_verify",
    action: "simulate",
    permission: "verification",
    readOnly: false,
    allowedInModes: ["execute"],
    engineConstraint: "all",
    impactScope: "verification",
    idempotent: true,
    longRunning: true,
    requiredCallback: "simulateGame",
    description: "Multi-seed idle vs active simulation report.",
    unifiedActionDoc: "`simulate` (multi-seed idle vs active gameplay simulation report)",
    legacyDescription:
      "Build the current candidate in isolation and compare idle and active gameplay across seeds. Returns observed scenarios, input divergence, and score summaries.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        seeds: {
          type: "array",
          minItems: 1,
          maxItems: 10,
          uniqueItems: true,
          items: { type: "integer", minimum: Number.MIN_SAFE_INTEGER, maximum: Number.MAX_SAFE_INTEGER },
        },
        sceneId: { type: "string", minLength: 1, maxLength: 128 },
        durationMsPerSeed: { type: "integer", minimum: 200, maximum: 15_000 },
        strategies: {
          type: "array",
          minItems: 1,
          maxItems: 3,
          uniqueItems: true,
          items: { type: "string", enum: [...SimulationStrategySchema.options] },
        },
      },
    },
    resultSchema: makeResultSchema("JSON multi-seed idle vs active simulation metrics and divergence report."),
  },

  // --- pressmake_plan (2 plan-mode read-only operations) ---
  {
    operationId: "plan.ask_questionnaire",
    unifiedTool: "pressmake_plan",
    action: "ask_questionnaire",
    permission: "plan_workflow",
    readOnly: true,
    allowedInModes: ["plan"],
    engineConstraint: "all",
    impactScope: "plan",
    idempotent: false,
    longRunning: false,
    description: "Ask 1-3 crisp multiple-choice questions during planning.",
    unifiedActionDoc: "`ask_questionnaire` (ask 1-3 crisp multiple-choice questions before finalizing a plan)",
    legacyDescription:
      "Ask the creator 1-3 crisp multiple-choice questions to resolve major gameplay or art direction choices before finalizing a plan.",
    inputSchema: {
      type: "object",
      properties: {
        title: { type: "string", description: "Questionnaire or execution plan title." },
        questions: {
          type: "array",
          minItems: 1,
          maxItems: 3,
          description: "ask_questionnaire: 1-3 multiple-choice questions.",
          items: {
            type: "object",
            properties: {
              id: { type: "string" },
              question: { type: "string" },
              options: { type: "array", items: { type: "string" }, minItems: 2, maxItems: 6 },
              multiSelect: { type: "boolean" },
            },
            required: ["id", "question", "options"],
          },
        },
      },
      required: ["questions"],
    },
    resultSchema: makeResultSchema("Confirmation that structured planning questionnaire was captured for creator input."),
  },
  {
    operationId: "plan.submit_plan",
    unifiedTool: "pressmake_plan",
    action: "submit_plan",
    permission: "plan_workflow",
    readOnly: true,
    allowedInModes: ["plan"],
    engineConstraint: "all",
    impactScope: "plan",
    idempotent: false,
    longRunning: false,
    description: "Submit structured revision-bound execution plan for creator approval.",
    unifiedActionDoc:
      "`submit_plan` (submit a structured revision-bound execution plan; populate directorSpec thoroughly for new games or major redesigns)",
    legacyDescription:
      "Submit a structured, step-by-step execution plan bound to the current project revision for creator approval before any files are modified. Whenever planning a new game or major visual/gameplay redesign, populate directorSpec thoroughly (opening shot, palette & lighting, landmarks & ambient life, distinct silhouettes & hero back details, feel/physics & secondary motion, module contract, and game-specific verification checklist) with no artificial length cap.",
    inputSchema: {
      type: "object",
      properties: {
        title: { type: "string", description: "Questionnaire or execution plan title." },
        summary: { type: "string", description: "submit_plan: concise execution plan summary." },
        directorSpec: {
          type: "object",
          description:
            "submit_plan: Game Director Production Specification (openingShot, paletteAndLighting, landmarksAndLife, distinctSilhouettes, feelAndSecondaryMotion, moduleContract, verificationChecklist).",
          properties: {
            openingShot: { type: "string" },
            paletteAndLighting: { type: "string" },
            landmarksAndLife: { type: "array", items: { type: "string" } },
            distinctSilhouettes: { type: "array", items: { type: "string" } },
            feelAndSecondaryMotion: { type: "string" },
            moduleContract: { type: "string" },
            verificationChecklist: { type: "array", items: { type: "string" } },
          },
        },
        steps: {
          type: "array",
          minItems: 1,
          maxItems: 16,
          description: "submit_plan: ordered implementation steps.",
          items: {
            type: "object",
            properties: {
              id: { type: "string" },
              title: { type: "string" },
              detail: { type: "string" },
            },
            required: ["id", "title", "detail"],
          },
        },
      },
      required: ["title", "summary", "steps"],
    },
    resultSchema: makeResultSchema("Confirmation that revision-bound execution plan was submitted for creator approval."),
  },

  // --- pressmake_godot (3 optional engine plugin operations) ---
  {
    operationId: "godot.status",
    unifiedTool: "pressmake_godot",
    action: "status",
    permission: "engine_plugin",
    readOnly: true,
    allowedInModes: ["execute", "plan"],
    engineConstraint: "godot-4",
    impactScope: "read_only",
    idempotent: true,
    longRunning: false,
    description: "Inspect Godot 4.3+ binary and Web export template readiness.",
    unifiedActionDoc: "`status` (inspect installed Godot 4.3+ binary, version, and Web export template readiness)",
    legacyDescription: "Inspect installed Godot 4.3+ executable, version, diagnostics, and Web export template readiness.",
    inputSchema: { type: "object", properties: {} },
    resultSchema: makeResultSchema("JSON Godot 4 binary availability, version, and export template status."),
  },
  {
    operationId: "godot.run_headless",
    unifiedTool: "pressmake_godot",
    action: "run_headless",
    permission: "engine_plugin",
    readOnly: false,
    allowedInModes: ["execute"],
    engineConstraint: "godot-4",
    impactScope: "verification",
    idempotent: true,
    longRunning: true,
    description: "Run Godot 4 project headless for GDScript parse/runtime verification.",
    unifiedActionDoc: "`run_headless` (run candidate project headless to catch GDScript parse/runtime errors)",
    legacyDescription:
      "Run the candidate Godot 4 project headless (--headless --quit-after N) to catch GDScript parse/runtime errors.",
    inputSchema: {
      type: "object",
      properties: {
        quitAfterFrames: { type: "number", description: "run_headless: bounded frame count (1..180)." },
        timeoutMs: { type: "number", description: "run_headless / export_web: timeout in ms." },
      },
    },
    resultSchema: makeResultSchema("JSON headless Godot run exit status, frame count, and captured stderr/errors."),
  },
  {
    operationId: "godot.export_web",
    unifiedTool: "pressmake_godot",
    action: "export_web",
    permission: "engine_plugin",
    readOnly: false,
    allowedInModes: ["execute"],
    engineConstraint: "godot-4",
    impactScope: "verification",
    idempotent: true,
    longRunning: true,
    requiredCallback: "godot.exportWeb",
    description: "Run isolated Godot 4 single-threaded Web export verification.",
    unifiedActionDoc: "`export_web` (run isolated Godot 4 single-threaded Web export verification check)",
    legacyDescription: "Run an isolated Godot 4 single-threaded Web export verification check on the candidate project.",
    inputSchema: {
      type: "object",
      properties: {
        timeoutMs: { type: "number", description: "run_headless / export_web: timeout in ms." },
      },
    },
    resultSchema: makeResultSchema("JSON Godot 4 Web export verification result and emitted files."),
  },
];

export function createDefaultOperationRegistry(): OperationRegistry {
  const registry = new OperationRegistry();
  for (const op of CANONICAL_CORE_OPERATIONS) {
    registry.register(op);
  }
  return registry;
}

export const DEFAULT_OPERATION_REGISTRY: OperationRegistry = createDefaultOperationRegistry().seal();
