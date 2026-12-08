import type {
  RuntimeEditApplyPolicy,
  RuntimeEditablePropSpec,
  RuntimeEditablePropValue,
  RuntimeEditableDocumentLike,
} from "./editable-props.js";
import {
  coerceBoundArtRecipe,
  resolveShellOptionsFromArtRecipe,
  type BoundArtRecipe,
} from "./look-spec-adapter.js";
import { FIXED_DT } from "./physics.js";
import type { WorldPresentationOptions } from "./world-presentation.js";

const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const HEX_COLOR_RE = /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{4}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/;
const opaqueSteps = new WeakSet<Function>();

/** Preserve known opaque provenance even if a caller spreads/relabels its contract. */
export function markOpaqueRuntimeModule<T>(module: RuntimeBehaviorModule<T>): RuntimeBehaviorModule<T> {
  opaqueSteps.add(module.step);
  return module;
}

// --- Browser-Safe RuntimeModule & EditCommand Contracts (ADR-003, Zero Node/Zod) ---

export type RuntimeCapabilityMode = "controlled" | "opaque_unknown";

export type RuntimeCapabilityDomain =
  | "simulation"
  | "input"
  | "camera"
  | "material"
  | "effects"
  | "audio"
  | "ui"
  | "puzzle_logic"
  | "tactile_craft"
  | "locomotion"
  | "scene";

export type RuntimeEditImpactScope =
  | "declared_param"
  | "object_prop"
  | "asset_slot"
  | "behavior_code"
  | "unknown";

export type RuntimeEditCommandSource =
  | "chat"
  | "slider"
  | "stage_direct"
  | "inspector"
  | "undo_redo";

export interface RuntimeDeclaredParameterSpec {
  readonly key: string;
  readonly label: string;
  readonly ownerComponent: string;
  readonly type: "number" | "boolean" | "string" | "color";
  readonly unit?: string;
  readonly min?: number;
  readonly max?: number;
  readonly step?: number;
  readonly options?: readonly string[];
  readonly defaultValue: RuntimeEditablePropValue;
  readonly applyPolicy?: RuntimeEditApplyPolicy;
  readonly dependencyDomains: readonly RuntimeCapabilityDomain[];
  readonly impactScope?: RuntimeEditImpactScope;
  readonly aliases?: readonly string[];
}

export interface RuntimeBehaviorModuleContract {
  readonly id: string;
  readonly version: string;
  readonly stateSchemaVersion: number;
  readonly capabilityMode: RuntimeCapabilityMode;
  readonly codeDigest?: string;
  readonly declaredCapabilities: readonly string[];
  readonly declaredEditableProps: readonly RuntimeEditablePropSpec[];
  readonly declaredParameters: readonly RuntimeDeclaredParameterSpec[];
  readonly unsupportedCapabilities?: readonly string[];
  readonly conservativeReason?: string;
}

export interface RuntimeVerificationPolicy {
  readonly capabilityMode: RuntimeCapabilityMode;
  readonly allowHotSwap: boolean;
  readonly allowIncrementalValidation: boolean;
  readonly allowDeterministicReplay: boolean;
  readonly requiresFullValidation: boolean;
  readonly restartPolicy: "tick_boundary_migrate" | "conservative_restart";
  readonly verificationCoverage: "controlled_deterministic" | "conservative_opaque_unknown";
  readonly opaqueModuleIds: readonly string[];
  readonly reasons: readonly string[];
}

export interface RuntimeInputDeviceBinding {
  readonly keyboard?: readonly string[];
  readonly touch?: readonly string[];
  readonly gamepad?: readonly string[];
  readonly pointer?: readonly string[];
}

export interface RuntimeInputActionDefinition {
  readonly actionId: string;
  readonly label: string;
  readonly kind?: "digital" | "axis" | "pointer_delta" | "trigger";
  readonly bufferTicks?: number;
  readonly bindings: RuntimeInputDeviceBinding;
}

export interface RuntimeInputActionMap {
  readonly schemaVersion: 1;
  readonly actions: readonly RuntimeInputActionDefinition[];
}

export interface RuntimeInputActionFrameEvent {
  readonly tick: number;
  readonly actionId: string;
  readonly value: number;
  readonly pressed?: boolean;
  readonly released?: boolean;
  readonly x?: number;
  readonly y?: number;
  readonly pointerId?: number;
  readonly clientX?: number;
  readonly clientY?: number;
  readonly sourceDevice?: "keyboard" | "touch" | "gamepad" | "pointer" | "replay";
}

export interface RuntimeInputActionTrace {
  readonly schemaVersion: 1;
  readonly seed: number;
  readonly fixedDt: number;
  readonly totalTicks: number;
  readonly events: readonly RuntimeInputActionFrameEvent[];
}

export interface RuntimeSimulationEvent {
  readonly kind: string;
  readonly tick: number;
  readonly sourceModuleId?: string;
  readonly entityId?: string;
  readonly channel?: "gameplay" | "audio" | "vfx" | "haptic" | "milestone" | "error";
  readonly intensity?: number;
  readonly payload?: Readonly<Record<string, unknown>>;
}

export interface RuntimeVersionedModuleState<TData = unknown> {
  readonly moduleId: string;
  readonly schemaVersion: number;
  readonly tick: number;
  readonly data: TData;
}

export interface RuntimeMigrationRestartRequired {
  readonly kind: "restart_required";
  readonly reason: string;
}

export type RuntimeMigrationResult<TState> = TState | RuntimeMigrationRestartRequired;

export function isRuntimeMigrationRestartRequired(
  value: unknown,
): value is RuntimeMigrationRestartRequired {
  return (
    typeof value === "object" &&
    value !== null &&
    !Array.isArray(value) &&
    (value as { kind?: unknown }).kind === "restart_required" &&
    typeof (value as { reason?: unknown }).reason === "string"
  );
}

export type RuntimeReplayMilestoneKind =
  | "initial"
  | "core_action"
  | "error_recovery"
  | "success"
  | "failure"
  | "restart"
  | "custom";

export interface RuntimeEntityDocumentEntry {
  readonly entityId: string;
  readonly sceneId?: string;
  readonly label: string;
  readonly kind: string;
  readonly parentId?: string;
  readonly tuningKeys?: readonly string[];
  readonly assetSlotId?: string | null;
  readonly editableProps?: readonly RuntimeEditablePropSpec[];
  readonly props?: Readonly<Record<string, RuntimeEditablePropValue>>;
  readonly aliases?: readonly string[];
}

export interface RuntimeAssetSlotEntry {
  readonly slotId: string;
  readonly kind: string;
  readonly label: string;
  readonly adoptedPath: string;
  readonly adoptedHash: string;
}

export interface RuntimeReplayBookmark {
  readonly schemaVersion: 1;
  readonly bookmarkId: string;
  readonly label: string;
  readonly milestone: RuntimeReplayMilestoneKind;
  readonly seed: number;
  readonly rngState: number;
  readonly tick: number;
  readonly elapsedSec: number;
  readonly documentRevision: number;
  readonly artRecipeId?: string;
  readonly paramValues: Record<string, RuntimeEditablePropValue>;
  readonly entityProps: Record<string, Record<string, RuntimeEditablePropValue>>;
  readonly moduleSnapshots: Record<string, RuntimeVersionedModuleState>;
  readonly createdAt?: string;
  /** Full execution checkpoint, including pending edits and buffered input. */
  readonly sessionSnapshot?: RuntimeSessionSnapshot;
}

export interface RuntimeGameDocument {
  readonly schemaVersion: 1;
  readonly projectId: string;
  readonly runtimeVersion?: string;
  readonly documentRevision?: number;
  readonly seed?: number;
  readonly fixedDt?: number;
  readonly artRecipeId?: string;
  readonly cameraEntityId?: string;
  readonly entities?: readonly RuntimeEntityDocumentEntry[];
  readonly assetSlots?: readonly RuntimeAssetSlotEntry[];
  readonly parameters?: readonly RuntimeDeclaredParameterSpec[];
  readonly paramValues?: Readonly<Record<string, RuntimeEditablePropValue>>;
  readonly inputActions?: RuntimeInputActionMap;
  readonly behaviorModules?: readonly RuntimeBehaviorModuleContract[];
  readonly bookmarks?: readonly RuntimeReplayBookmark[];
}

export type RuntimeEditCommandTarget =
  | { readonly kind: "param"; readonly key?: string }
  | { readonly kind: "entity_prop"; readonly entityId: string; readonly sceneId?: string }
  | { readonly kind: "asset_slot"; readonly slotId: string; readonly entityId?: string }
  | {
      readonly kind: "ui_skin";
      readonly emblemSlotId: string;
      readonly frameSlotId: string;
      readonly descriptorPath: string;
    }
  | { readonly kind: "camera"; readonly entityId?: string; readonly cameraId?: string }
  | { readonly kind: "material"; readonly entityId: string; readonly materialSlot?: string }
  | { readonly kind: "transform"; readonly entityId: string };

export interface RuntimeEditCommand {
  readonly operationId: string;
  readonly projectSessionEpoch: number;
  readonly expectedDocumentRevision: number;
  readonly target: RuntimeEditCommandTarget;
  readonly patch: Readonly<Record<string, RuntimeEditablePropValue>>;
  readonly applyPolicy?: RuntimeEditApplyPolicy;
  readonly coalesceKey?: string;
  readonly source: RuntimeEditCommandSource;
  readonly label?: string;
}

export type RuntimeEditRejectionCode =
  | "STALE_EPOCH"
  | "REVISION_CONFLICT"
  | "UNDECLARED_TARGET"
  | "UNDECLARED_PROP"
  | "INVALID_PATCH_VALUE"
  | "NO_OP"
  | "SESSION_CLOSED"
  | "READ_ONLY_MODE";

export interface RuntimeEditCommandResult {
  readonly status: "accepted" | "rejected";
  readonly operationId: string;
  readonly reason?: string;
  readonly rejectionCode?: RuntimeEditRejectionCode;
  readonly normalizedPatch?: Record<string, RuntimeEditablePropValue>;
  readonly inverseCommand?: RuntimeEditCommand;
  readonly impactScope: RuntimeEditImpactScope;
  readonly documentRevision: number;
  readonly requiresBuild: boolean;
  readonly applyPolicy: RuntimeEditApplyPolicy;
}

export interface RuntimeStagePatchAck {
  readonly ok: boolean;
  readonly operationId?: string;
  readonly appliedRevision: number;
  readonly entityId?: string;
  readonly appliedProps: Record<string, RuntimeEditablePropValue>;
  readonly applyPolicy: RuntimeEditApplyPolicy;
  readonly error?: string;
}

export interface RuntimeEditDispatchOutcome {
  readonly result: RuntimeEditCommandResult;
  readonly ack: RuntimeStagePatchAck;
}

export interface RuntimeHotSwapResult {
  readonly status: "migrated" | "restart_required";
  readonly moduleId: string;
  readonly fromSchemaVersion?: number;
  readonly toSchemaVersion?: number;
  readonly reason?: string;
  readonly activeVersionPreserved: boolean;
}

export interface RuntimeInitContext {
  readonly seed: number;
  readonly fixedDt: number;
  readonly rng: () => number;
  getParam(key: string): RuntimeEditablePropValue | undefined;
  getAllParams(): Readonly<Record<string, RuntimeEditablePropValue>>;
  getEntityProps(entityId: string): Readonly<Record<string, RuntimeEditablePropValue>>;
  getModuleState<TState = unknown>(moduleId: string): Readonly<TState> | undefined;
  getArtRecipe(): BoundArtRecipe | null;
}

export interface RuntimeStepContext {
  readonly tick: number;
  readonly elapsedSec: number;
  readonly fixedDt: number;
  readonly rng: () => number;
  getParam(key: string): RuntimeEditablePropValue | undefined;
  getEntityProps(entityId: string): Readonly<Record<string, RuntimeEditablePropValue>>;
  getModuleState<TState = unknown>(moduleId: string): Readonly<TState> | undefined;
  getArtRecipe(): BoundArtRecipe | null;
  consumeBufferedAction(actionId: string): RuntimeInputActionFrameEvent | null;
  hasBufferedAction(actionId: string): boolean;
  recordMispress(reason?: string): void;
}

export interface RuntimeViewContext {
  readonly tick: number;
  readonly elapsedSec: number;
  readonly interpolation: number;
  readonly artRecipeId?: string;
  readonly artRecipe: BoundArtRecipe | null;
  readonly emitPresenterCue: (cue: RuntimeSimulationEvent) => void;
}

export interface RuntimeBehaviorStepOutput<TState> {
  readonly state: TState;
  readonly events: readonly RuntimeSimulationEvent[];
}

export interface RuntimeBehaviorModule<
  TState = unknown,
  TDoc = RuntimeGameDocument,
  TViewContext extends RuntimeViewContext = RuntimeViewContext,
> {
  readonly contract: RuntimeBehaviorModuleContract;
  init(context: RuntimeInitContext, document: TDoc): TState;
  step(
    state: TState,
    actionsAtTick: readonly RuntimeInputActionFrameEvent[],
    fixedDt: number,
    context: RuntimeStepContext,
  ): RuntimeBehaviorStepOutput<TState>;
  snapshot(state: TState): RuntimeVersionedModuleState;
  restore(snapshot: RuntimeVersionedModuleState): TState;
  migrate(
    oldState: RuntimeVersionedModuleState,
    oldSchemaVersion: number,
  ): RuntimeMigrationResult<TState>;
  present(readonlyState: Readonly<TState>, interpolation: number, viewContext: TViewContext): void;
  onParamChange?(
    state: TState,
    patch: Readonly<Record<string, RuntimeEditablePropValue>>,
    applyPolicy: RuntimeEditApplyPolicy,
  ): TState;
  onEntityPatch?(
    state: TState,
    entityId: string,
    patch: Readonly<Record<string, RuntimeEditablePropValue>>,
  ): TState;
  getDiagnostics?(state: Readonly<TState>): Readonly<Record<string, number | string | boolean>>;
}

export interface RuntimeFeelDiagnostics {
  readonly tick: number;
  readonly elapsedSec: number;
  readonly capabilityMode: RuntimeCapabilityMode;
  readonly verificationCoverage: "controlled_deterministic" | "conservative_opaque_unknown";
  readonly verificationPolicy: RuntimeVerificationPolicy;
  readonly inputToEventLatencyTicks: {
    readonly samples: number;
    readonly mean: number;
    readonly max: number;
  };
  readonly mispressCount: number;
  readonly bufferedInputHits: number;
  readonly pendingRestartEdits: number;
  readonly pendingRestartModules: readonly string[];
  readonly eventCounts: Record<string, number>;
  readonly moduleMetrics: Record<string, Record<string, number | string | boolean>>;
}

export interface RuntimeSessionSnapshot {
  readonly schemaVersion: 1;
  readonly projectId: string;
  readonly tick: number;
  readonly elapsedSec: number;
  readonly seed: number;
  readonly rngState: number;
  readonly documentRevision: number;
  readonly activeRuntimeRevision: number;
  readonly artRecipeId?: string;
  readonly paramValues: Record<string, RuntimeEditablePropValue>;
  readonly entityProps: Record<string, Record<string, RuntimeEditablePropValue>>;
  readonly pendingRestartParams: Record<string, RuntimeEditablePropValue>;
  readonly pendingRestartEntities: Record<string, Record<string, RuntimeEditablePropValue>>;
  readonly bufferedActions: Record<string, RuntimeInputActionFrameEvent>;
  readonly inputRecording?: RuntimeInputRecording;
  readonly moduleSnapshots: Record<string, RuntimeVersionedModuleState>;
  readonly effectsState: {
    readonly totalEmitted: number;
    readonly eventCounts: Record<string, number>;
    readonly latencySamples: number;
    readonly latencySum: number;
    readonly latencyMax: number;
    readonly mispressCount: number;
    readonly bufferedInputHits: number;
    readonly pendingInputTick: number | null;
    readonly history?: readonly RuntimeSimulationEvent[];
  };
  readonly documentParams?: Record<string, RuntimeEditablePropValue>;
  readonly documentEntityProps?: Record<string, Record<string, RuntimeEditablePropValue>>;
  readonly assetSlots?: readonly RuntimeAssetSlotEntry[];
  readonly pendingRestartAssetSlots?: readonly RuntimeAssetSlotEntry[];
  readonly moduleContracts?: readonly RuntimeBehaviorModuleContract[];
  readonly pendingModuleContracts?: readonly RuntimeBehaviorModuleContract[];
  readonly undoStack?: readonly SessionUndoRecord[];
  readonly redoStack?: readonly SessionUndoRecord[];
}

interface RuntimeInputRecording {
  readonly active: boolean;
  readonly events: readonly RuntimeInputActionFrameEvent[];
  readonly seed: number;
  readonly fixedDt: number;
  readonly startTick: number;
}

export interface RuntimeStepResult {
  readonly tick: number;
  readonly elapsedSec: number;
  readonly events: readonly RuntimeSimulationEvent[];
  readonly diagnostics: RuntimeFeelDiagnostics;
}

export interface RuntimeReplayOptions {
  readonly paramOverrides?: Readonly<Record<string, RuntimeEditablePropValue>>;
  readonly entityPropOverrides?: Readonly<Record<string, Readonly<Record<string, RuntimeEditablePropValue>>>>;
  readonly artRecipeId?: string;
  readonly inspectFinalSession?: (session: RuntimeSession) => void;
}

export interface RuntimeReplayResult {
  readonly bookmarkId: string;
  readonly startTick: number;
  readonly finalTick: number;
  readonly elapsedSec: number;
  readonly events: readonly RuntimeSimulationEvent[];
  readonly finalSnapshot: RuntimeSessionSnapshot;
  readonly diagnostics: RuntimeFeelDiagnostics;
}

export interface FeelReplayComparison {
  readonly baselineTick: number;
  readonly variantTick: number;
  readonly latencyMeanDelta: number;
  readonly mispressDelta: number;
  readonly bufferedHitDelta: number;
  readonly metricDeltas: Record<string, Record<string, number>>;
  readonly eventCountDeltas: Record<string, number>;
}

// --- Serializable Deterministic Mulberry32 PRNG ---

export class DeterministicRng {
  private state: number;

  constructor(seed: number) {
    this.state = (seed | 0) ^ 0x9e3779b9;
  }

  getState(): number {
    return this.state | 0;
  }

  setState(nextState: number): void {
    this.state = nextState | 0;
  }

  reset(seed: number): void {
    this.state = (seed | 0) ^ 0x9e3779b9;
  }

  next(): number {
    this.state = (this.state + 0x6d2b79f5) | 0;
    let t = Math.imul(this.state ^ (this.state >>> 15), 1 | this.state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  }
}

// --- Decoupled Semantic Input Layer (Mapping + Buffering + Trace Recording) ---

export class SemanticInputController {
  private readonly actionsById = new Map<string, RuntimeInputActionDefinition>();
  private readonly bindingLookup = new Map<string, string>();
  private readonly buffer = new Map<string, RuntimeInputActionFrameEvent>();
  private recording = false;
  private recordedEvents: RuntimeInputActionFrameEvent[] = [];
  private traceSeed = 0;
  private traceFixedDt = FIXED_DT;
  private bufferedInputHits = 0;
  private currentTick = 0;
  private recordingStartTick = 0;

  loadActionMap(map?: RuntimeInputActionMap): void {
    this.actionsById.clear();
    this.bindingLookup.clear();
    this.buffer.clear();
    if (!map) return;
    for (const def of deepCloneJson(map).actions) {
      this.actionsById.set(def.actionId, def);
      for (const code of def.bindings.keyboard ?? []) {
        this.bindingLookup.set(`keyboard:${code}`, def.actionId);
      }
      for (const code of def.bindings.touch ?? []) {
        this.bindingLookup.set(`touch:${code}`, def.actionId);
      }
      for (const code of def.bindings.gamepad ?? []) {
        this.bindingLookup.set(`gamepad:${code}`, def.actionId);
      }
      for (const code of def.bindings.pointer ?? []) {
        this.bindingLookup.set(`pointer:${code}`, def.actionId);
      }
    }
  }

  resolveDeviceBinding(
    device: "keyboard" | "touch" | "gamepad" | "pointer",
    code: string,
  ): string | null {
    return this.bindingLookup.get(`${device}:${code}`) ?? null;
  }

  isTriggerAction(actionId: string): boolean {
    return this.actionsById.get(actionId)?.kind === "trigger";
  }

  translateDeviceInput(
    device: "keyboard" | "touch" | "gamepad" | "pointer",
    code: string,
    tick: number,
    value: number,
    opts?: { readonly pressed?: boolean; readonly released?: boolean; readonly x?: number; readonly y?: number },
  ): RuntimeInputActionFrameEvent | null {
    const actionId = this.resolveDeviceBinding(device, code);
    if (!actionId) return null;
    const definition = this.actionsById.get(actionId);
    if (device === "keyboard" && definition?.kind === "axis") {
      for (const [negative, positive] of [["ArrowLeft", "ArrowRight"], ["KeyA", "KeyD"], ["ArrowDown", "ArrowUp"], ["KeyS", "KeyW"]]) {
        const keys = definition.bindings.keyboard ?? [];
        if (keys.includes(negative!) && keys.includes(positive!) && code === negative) value = -Math.abs(value);
      }
    }
    return {
      tick,
      actionId,
      value,
      ...(opts?.pressed !== undefined ? { pressed: opts.pressed } : {}),
      ...(opts?.released !== undefined ? { released: opts.released } : {}),
      ...(opts?.x !== undefined ? { x: opts.x } : {}),
      ...(opts?.y !== undefined ? { y: opts.y } : {}),
      sourceDevice: device,
    };
  }

  ingestTickActions(
    tick: number,
    actions: readonly RuntimeInputActionFrameEvent[],
  ): readonly RuntimeInputActionFrameEvent[] {
    this.currentTick = tick;
    // Expire stale buffered actions deterministically before ingesting this tick's frames.
    for (const [actionId, buffered] of this.buffer) {
      const def = this.actionsById.get(actionId);
      const maxWindow = def?.bufferTicks ?? 0;
      if (tick - buffered.tick > maxWindow) {
        this.buffer.delete(actionId);
      }
    }

    const normalized: RuntimeInputActionFrameEvent[] = [];
    for (const raw of actions) {
      const frame: RuntimeInputActionFrameEvent = {
        ...raw,
        tick,
      };
      normalized.push(frame);
      if (this.recording) {
        this.recordedEvents.push(frame);
      }
      const def = this.actionsById.get(frame.actionId);
      const bufferTicks = def?.bufferTicks ?? 0;
      if (bufferTicks > 0 && (frame.pressed || frame.value !== 0) && !frame.released) {
        this.buffer.set(frame.actionId, frame);
      }
    }
    return deepCloneJson(normalized);
  }

  hasBuffered(actionId: string, currentTick: number): boolean {
    const entry = this.buffer.get(actionId);
    if (!entry) return false;
    const def = this.actionsById.get(actionId);
    const maxWindow = def?.bufferTicks ?? 0;
    if (currentTick - entry.tick > maxWindow) {
      this.buffer.delete(actionId);
      return false;
    }
    return true;
  }

  consumeBuffered(actionId: string, currentTick: number): RuntimeInputActionFrameEvent | null {
    if (!this.hasBuffered(actionId, currentTick)) return null;
    const entry = this.buffer.get(actionId) ?? null;
    this.buffer.delete(actionId);
    if (entry && currentTick > entry.tick) {
      this.bufferedInputHits += 1;
    }
    return deepCloneJson(entry);
  }

  getBufferedInputHits(): number {
    return this.bufferedInputHits;
  }

  setBufferedInputHits(hits: number): void {
    this.bufferedInputHits = Math.max(0, Math.floor(hits));
  }

  captureBuffer(): Record<string, RuntimeInputActionFrameEvent> {
    const out: Record<string, RuntimeInputActionFrameEvent> = Object.create(null);
    for (const [k, v] of this.buffer) {
      out[k] = { ...v };
    }
    return out;
  }

  restoreBuffer(snapshot: Readonly<Record<string, RuntimeInputActionFrameEvent>>, tick = 0): void {
    this.buffer.clear();
    this.currentTick = tick;
    this.recording = false;
    this.recordedEvents = [];
    for (const [k, v] of Object.entries(snapshot)) {
      this.buffer.set(k, { ...v });
    }
  }

  captureRecording(): RuntimeInputRecording | undefined {
    if (!this.recording && this.recordedEvents.length === 0) return undefined;
    return { active: this.recording, events: deepCloneJson(this.recordedEvents), seed: this.traceSeed,
      fixedDt: this.traceFixedDt, startTick: this.recordingStartTick };
  }

  restoreRecording(snapshot: RuntimeInputRecording): void {
    this.recording = snapshot.active;
    this.recordedEvents = snapshot.events.map((event) => ({ ...event }));
    this.traceSeed = snapshot.seed;
    this.traceFixedDt = snapshot.fixedDt;
    this.recordingStartTick = snapshot.startTick;
  }

  startRecording(seed: number, fixedDt: number): void {
    this.recording = true;
    this.traceSeed = seed;
    this.traceFixedDt = fixedDt;
    this.recordedEvents = [];
    this.recordingStartTick = this.currentTick;
  }

  stopRecording(totalTicks: number): RuntimeInputActionTrace {
    this.recording = false;
    return {
      schemaVersion: 1,
      seed: this.traceSeed,
      fixedDt: this.traceFixedDt,
      totalTicks: Math.max(0, totalTicks - this.recordingStartTick),
      events: this.recordedEvents.map((e) => ({ ...e })),
    };
  }

  reset(): void {
    this.buffer.clear();
    this.recordedEvents = [];
    this.bufferedInputHits = 0;
    this.currentTick = 0;
    this.recording = false;
  }
}

// --- Decoupled Event-Driven Effects Bus (Audio / VFX / Haptics / Milestones) ---

export type RuntimeEffectsListener = (event: RuntimeSimulationEvent) => void;

export class RuntimeEffectsBus {
  private readonly listeners = new Set<RuntimeEffectsListener>();
  private readonly history: RuntimeSimulationEvent[] = [];
  private readonly eventCounts = new Map<string, number>();
  private totalEmitted = 0;
  private readonly maxHistory: number;

  private pendingInputTick: number | null = null;
  private latencySamples = 0;
  private latencySum = 0;
  private latencyMax = 0;
  private mispressCount = 0;

  constructor(maxHistory = 256) {
    this.maxHistory = Math.max(16, Math.floor(maxHistory));
  }

  subscribe(listener: RuntimeEffectsListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  noteInputActivity(tick: number): void {
    if (this.pendingInputTick === null) {
      this.pendingInputTick = tick;
    }
  }

  recordMispress(): void {
    this.mispressCount += 1;
  }

  emit(event: RuntimeSimulationEvent, simulation = true): void {
    event = deepCloneJson(event);
    if (!simulation) {
      for (const listener of this.listeners) {
        try { listener(deepCloneJson(event)); } catch { /* Observer failure. */ }
      }
      return;
    }
    this.totalEmitted += 1;
    this.eventCounts.set(event.kind, (this.eventCounts.get(event.kind) ?? 0) + 1);
    this.history.push(event);
    if (this.history.length > this.maxHistory) {
      this.history.shift();
    }
    if (this.pendingInputTick !== null && event.tick >= this.pendingInputTick) {
      const delta = event.tick - this.pendingInputTick;
      this.latencySamples += 1;
      this.latencySum += delta;
      if (delta > this.latencyMax) this.latencyMax = delta;
      this.pendingInputTick = null;
    }
    for (const listener of this.listeners) {
      // Presentation observers cannot corrupt history or abort simulation.
      try { listener(deepCloneJson(event)); } catch { /* An observer owns its failures. */ }
    }
  }

  recent(limit = 32): readonly RuntimeSimulationEvent[] {
    if (limit <= 0) return [];
    return deepCloneJson(this.history.slice(-limit));
  }

  getEventCounts(): Record<string, number> {
    const out: Record<string, number> = Object.create(null);
    for (const [k, v] of this.eventCounts) out[k] = v;
    return out;
  }

  getLatencySummary(): { readonly samples: number; readonly mean: number; readonly max: number } {
    return {
      samples: this.latencySamples,
      mean: this.latencySamples > 0 ? Number((this.latencySum / this.latencySamples).toFixed(4)) : 0,
      max: this.latencyMax,
    };
  }

  getMispressCount(): number {
    return this.mispressCount;
  }

  captureState() {
    return {
      totalEmitted: this.totalEmitted,
      eventCounts: this.getEventCounts(),
      latencySamples: this.latencySamples,
      latencySum: this.latencySum,
      latencyMax: this.latencyMax,
      mispressCount: this.mispressCount,
      pendingInputTick: this.pendingInputTick,
      history: deepCloneJson(this.history),
    };
  }

  restoreState(state: RuntimeSessionSnapshot["effectsState"]): void {
    this.history.splice(0, this.history.length, ...deepCloneJson(state.history?.slice(-this.maxHistory) ?? []));
    this.eventCounts.clear();
    for (const [k, v] of Object.entries(state.eventCounts)) {
      this.eventCounts.set(k, v);
    }
    this.totalEmitted = state.totalEmitted;
    this.latencySamples = state.latencySamples;
    this.latencySum = state.latencySum;
    this.latencyMax = state.latencyMax;
    this.mispressCount = state.mispressCount;
    this.pendingInputTick = state.pendingInputTick;
  }

  reset(): void {
    this.history.length = 0;
    this.eventCounts.clear();
    this.totalEmitted = 0;
    this.pendingInputTick = null;
    this.latencySamples = 0;
    this.latencySum = 0;
    this.latencyMax = 0;
    this.mispressCount = 0;
  }
}

// --- Helpers ---

function deepCloneJson<T>(value: T): T {
  const seen = new Set<object>();
  const clone = (entry: unknown): unknown => {
    if (typeof entry === "number") {
      if (!Number.isFinite(entry)) throw new Error("Runtime data requires finite JSON numbers");
      return Object.is(entry, -0) ? 0 : entry;
    }
    if (entry === null || entry === undefined || typeof entry === "string" || typeof entry === "boolean") return entry;
    if (typeof entry !== "object" || (!Array.isArray(entry) && Object.getPrototypeOf(entry) !== Object.prototype && Object.getPrototypeOf(entry) !== null)) throw new Error("Runtime data must be plain serializable JSON");
    if (seen.has(entry)) throw new Error("Runtime data cannot contain cycles");
    seen.add(entry);
    const copy = Array.isArray(entry)
      ? Array.from(entry, (item) => item === undefined ? null : clone(item))
      : Object.fromEntries(Object.entries(entry).filter(([, item]) => item !== undefined).map(([key, item]) => [key, clone(item)]));
    seen.delete(entry);
    return copy;
  };
  return clone(value) as T;
}

function contractSignature(value: unknown): string {
  return JSON.stringify(value, (_key, entry: unknown) => {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) return entry;
    return Object.fromEntries(Object.entries(entry).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0));
  });
}

function deepFreezeView<T>(value: T): Readonly<T> {
  if (value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) {
    const copy = value.map((item) => deepFreezeView(item));
    return Object.freeze(copy) as unknown as Readonly<T>;
  }
  const out: Record<string, unknown> = Object.create(null);
  for (const key of Object.keys(value as Record<string, unknown>)) {
    out[key] = deepFreezeView((value as Record<string, unknown>)[key]);
  }
  return Object.freeze(out) as Readonly<T>;
}

function snapNumeric(value: number, min?: number, max?: number, step?: number): number {
  let v = value;
  if (typeof min === "number" && Number.isFinite(min)) v = Math.max(min, v);
  if (typeof max === "number" && Number.isFinite(max)) v = Math.min(max, v);
  if (typeof step === "number" && Number.isFinite(step) && step > 0) {
    const origin = typeof min === "number" && Number.isFinite(min) ? min : 0;
    v = Number((origin + Math.round((v - origin) / step) * step).toFixed(6));
    if (typeof min === "number" && Number.isFinite(min)) v = Math.max(min, v);
    if (typeof max === "number" && Number.isFinite(max)) v = Math.min(max, v);
  }
  return v;
}

function sanitizeValueForSpec(
  raw: RuntimeEditablePropValue,
  spec: {
    readonly type: "number" | "boolean" | "string" | "color";
    readonly min?: number;
    readonly max?: number;
    readonly step?: number;
    readonly options?: readonly string[];
  },
): { readonly ok: true; readonly value: RuntimeEditablePropValue } | { readonly ok: false } {
  if (spec.type === "number") {
    if (typeof raw !== "number" || !Number.isFinite(raw)) return { ok: false };
    if ((spec.min !== undefined && raw < spec.min) || (spec.max !== undefined && raw > spec.max)) return { ok: false };
    return { ok: true, value: snapNumeric(raw, spec.min, spec.max, spec.step) };
  }
  if (spec.type === "boolean") {
    if (typeof raw !== "boolean") return { ok: false };
    return { ok: true, value: raw };
  }
  if (spec.type === "color") {
    if (typeof raw !== "string" || !HEX_COLOR_RE.test(raw.trim())) return { ok: false };
    return { ok: true, value: raw.trim().toLowerCase() };
  }
  if (typeof raw !== "string") return { ok: false };
  if (spec.options && spec.options.length > 0 && !spec.options.includes(raw)) {
    return { ok: false };
  }
  return { ok: true, value: raw };
}

function resolveVerificationPolicy(
  modules: readonly RuntimeBehaviorModule<any, any, any>[],
): RuntimeVerificationPolicy {
  const opaqueIds: string[] = [];
  const reasons: string[] = [];
  for (const mod of modules) {
    if (mod.contract.capabilityMode !== "controlled") {
      opaqueIds.push(mod.contract.id);
      reasons.push(
        mod.contract.conservativeReason ??
          `Module "${mod.contract.id}" declares opaque_unknown capability mode and requires conservative restart and full validation.`,
      );
    }
  }
  if (opaqueIds.length > 0) {
    return {
      capabilityMode: "opaque_unknown",
      allowHotSwap: false,
      allowIncrementalValidation: false,
      allowDeterministicReplay: false,
      requiresFullValidation: true,
      restartPolicy: "conservative_restart",
      verificationCoverage: "conservative_opaque_unknown",
      opaqueModuleIds: opaqueIds,
      reasons,
    };
  }
  return {
    capabilityMode: "controlled",
    allowHotSwap: true,
    allowIncrementalValidation: true,
    allowDeterministicReplay: true,
    requiresFullValidation: false,
    restartPolicy: "tick_boundary_migrate",
    verificationCoverage: "controlled_deterministic",
    opaqueModuleIds: [],
    reasons: [],
  };
}

export interface SessionUndoRecord {
  readonly inverseCommand: RuntimeEditCommand;
  readonly forwardCommand: RuntimeEditCommand;
  readonly applyPolicy: RuntimeEditApplyPolicy;
}

export type RuntimePresenterCallback = (
  states: Readonly<Record<string, Readonly<unknown>>>,
  interpolation: number,
  viewContext: RuntimeViewContext,
) => void;

export interface RuntimeSessionOptions {
  readonly projectSessionEpoch?: number;
  readonly enforceEpoch?: boolean;
  readonly enforceRevision?: boolean;
  readonly freezePresenterState?: boolean;
}

/**
 * Reusable, genre-agnostic RuntimeSession decoupling:
 *  - Simulation (pure deterministic fixed-step + serializable seeded PRNG, zero DOM/wall-clock/renderer)
 *  - Input (semantic action map + input buffering + trace recording)
 *  - Effects (event-driven audio/particle/haptic/milestone bus + latency telemetry)
 *  - Presenter (read-only view rendering with interpolation)
 */
export class RuntimeSession {
  readonly input = new SemanticInputController();
  readonly effects = new RuntimeEffectsBus();

  private readonly rng = new DeterministicRng(42);
  private readonly enforceEpoch: boolean;
  private readonly enforceRevision: boolean;
  private readonly freezePresenterState: boolean;
  private projectSessionEpoch: number;

  private loaded = false;
  private busy = false;
  private simulationCallback = false;
  private document: RuntimeGameDocument | null = null;
  private seed = 42;
  private fixedDt = FIXED_DT;
  private tick = 0;
  private elapsedSec = 0;
  private documentRevision = 0;
  private activeRuntimeRevision = 0;
  private artRecipe: BoundArtRecipe | null = null;

  private readonly moduleOrder: string[] = [];
  private readonly modules = new Map<string, RuntimeBehaviorModule<any, any, any>>();
  private readonly moduleStates = new Map<string, any>();
  private readonly pendingRestartModules = new Map<string, RuntimeBehaviorModule<any, any, any>>();

  private readonly paramSpecs = new Map<string, RuntimeDeclaredParameterSpec>();
  private readonly activeParams = new Map<string, RuntimeEditablePropValue>();
  private readonly documentParams = new Map<string, RuntimeEditablePropValue>();
  private readonly pendingRestartParams = new Map<string, RuntimeEditablePropValue>();

  private readonly entitySpecs = new Map<string, Map<string, RuntimeEditablePropSpec>>();
  private readonly activeEntityProps = new Map<string, Map<string, RuntimeEditablePropValue>>();
  private readonly documentEntityProps = new Map<string, Map<string, RuntimeEditablePropValue>>();
  private readonly pendingRestartEntities = new Map<string, Map<string, RuntimeEditablePropValue>>();
  private readonly assetSlots = new Map<string, RuntimeAssetSlotEntry>();
  private readonly pendingRestartAssetSlots = new Map<string, RuntimeAssetSlotEntry>();

  private readonly presenters = new Set<RuntimePresenterCallback>();
  private readonly bookmarks = new Map<string, RuntimeReplayBookmark>();
  private readonly undoStack: SessionUndoRecord[] = [];
  private readonly redoStack: SessionUndoRecord[] = [];

  constructor(options: RuntimeSessionOptions = {}) {
    this.projectSessionEpoch = options.projectSessionEpoch ?? 1;
    this.enforceEpoch = options.enforceEpoch ?? true;
    this.enforceRevision = options.enforceRevision ?? true;
    this.freezePresenterState = options.freezePresenterState ?? true;
  }

  load(
    document: RuntimeGameDocument,
    modules: readonly RuntimeBehaviorModule<any, any, any>[],
  ): RuntimeSessionSnapshot {
    if (this.busy) throw new Error("Cannot load during a runtime callback");
    // Capture caller-owned registries and contracts before any module receives them.
    document = deepCloneJson(document);
    if (document.artRecipeId && !coerceBoundArtRecipe(document.artRecipeId)) throw new Error(`Unknown ArtRecipe: ${document.artRecipeId}`);
    if (!Number.isSafeInteger(document.seed ?? 42) || !Number.isSafeInteger(document.documentRevision ?? 0) || (document.documentRevision ?? 0) < 0 ||
        (document.fixedDt !== undefined && (!Number.isFinite(document.fixedDt) || document.fixedDt <= 0 || document.fixedDt > 0.1))) throw new Error("Invalid document seed/revision/fixedDt");
    modules = modules.map((mod) => this.captureModule(mod));
    const declared = new Map((document.behaviorModules ?? []).map((c) => [c.id, c]));
    for (const contract of declared.values()) {
      const implementation = modules.find((mod) => mod.contract.id === contract.id);
      if (!implementation || contractSignature(implementation.contract) !== contractSignature(contract)) {
        throw new Error(`Document/module contract mismatch for "${contract.id}"`);
      }
    }
    if (this.loaded) this.projectSessionEpoch += 1;
    this.loaded = false;
    this.document = deepCloneJson(document);
    this.seed = document.seed ?? 42;
    this.fixedDt =
      typeof document.fixedDt === "number" && Number.isFinite(document.fixedDt) && document.fixedDt > 0
        ? document.fixedDt
        : FIXED_DT;
    this.documentRevision = document.documentRevision ?? 0;
    this.activeRuntimeRevision = this.documentRevision;
    this.tick = 0;
    this.elapsedSec = 0;
    this.artRecipe = document.artRecipeId ? coerceBoundArtRecipe(document.artRecipeId) : null;

    this.moduleOrder.length = 0;
    this.modules.clear();
    this.moduleStates.clear();
    this.pendingRestartModules.clear();
    this.paramSpecs.clear();
    this.activeParams.clear();
    this.documentParams.clear();
    this.pendingRestartParams.clear();
    this.entitySpecs.clear();
    this.activeEntityProps.clear();
    this.documentEntityProps.clear();
    this.pendingRestartEntities.clear();
    this.assetSlots.clear();
    this.pendingRestartAssetSlots.clear();
    this.bookmarks.clear();
    this.undoStack.length = 0;
    this.redoStack.length = 0;

    for (const mod of modules) {
      if (this.modules.has(mod.contract.id)) {
        throw new Error(`Duplicate behavior module id "${mod.contract.id}"`);
      }
      this.moduleOrder.push(mod.contract.id);
      this.modules.set(mod.contract.id, mod);
    }

    this.rebuildDeclaredRegistries(document);

    this.input.loadActionMap(document.inputActions);
    this.input.reset();
    this.effects.reset();
    this.rng.reset(this.seed);

    const initCtx = this.createInitContext();
    for (const modId of this.moduleOrder) {
      const mod = this.modules.get(modId)!;
      this.moduleStates.set(modId, deepCloneJson(this.callSimulation(() => mod.init(initCtx, deepCloneJson(this.document)))));
    }

    this.loaded = true;
    const initialBm = this.createBookmark("initial", "Initial state");
    this.bookmarks.set(initialBm.bookmarkId, initialBm);
    for (const bm of document.bookmarks ?? []) {
      this.bookmarks.set(bm.bookmarkId, deepCloneJson(bm));
    }

    return this.snapshot();
  }

  private rebuildDeclaredRegistries(document: RuntimeGameDocument): void {
    for (const spec of document.parameters ?? []) {
      if (!spec.key || FORBIDDEN_KEYS.has(spec.key) || !sanitizeValueForSpec(spec.defaultValue, spec).ok) throw new Error(`Invalid document parameter: ${spec.key}`);
    }
    // 1. Register document-level and module-declared parameters
    for (const spec of document.parameters ?? []) {
      this.paramSpecs.set(spec.key, spec);
      this.activeParams.set(spec.key, spec.defaultValue);
      this.documentParams.set(spec.key, spec.defaultValue);
    }
    for (const modId of this.moduleOrder) {
      const mod = this.modules.get(modId)!;
      for (const spec of mod.contract.declaredParameters) {
        this.paramSpecs.set(spec.key, spec);
        if (!this.activeParams.has(spec.key)) {
          this.activeParams.set(spec.key, spec.defaultValue);
          this.documentParams.set(spec.key, spec.defaultValue);
        }
      }
    }
    // Built-in ArtRecipe visual family switch parameter
    if (!this.paramSpecs.has("artRecipeId")) {
      this.paramSpecs.set("artRecipeId", {
        key: "artRecipeId",
        label: "视觉家族 (ArtRecipe)",
        ownerComponent: "art-recipe",
        type: "string",
        defaultValue: this.artRecipe?.id ?? "sunlit-craft-ceramic",
        applyPolicy: "live",
        dependencyDomains: ["material", "camera", "scene"],
        impactScope: "declared_param",
      });
    }
    if (!this.artRecipe) this.artRecipe = coerceBoundArtRecipe(this.paramSpecs.get("artRecipeId")!.defaultValue);
    if (this.artRecipe) {
      this.activeParams.set("artRecipeId", this.artRecipe.id);
      this.documentParams.set("artRecipeId", this.artRecipe.id);
    }
    for (const [k, v] of Object.entries(document.paramValues ?? {})) {
      const spec = this.paramSpecs.get(k);
      if (FORBIDDEN_KEYS.has(k) || !spec || !sanitizeValueForSpec(v, spec).ok) throw new Error(`Invalid initial parameter: ${k}`);
      this.activeParams.set(k, v);
      this.documentParams.set(k, v);
      if (k === "artRecipeId" && typeof v === "string") {
        const coerced = coerceBoundArtRecipe(v);
        if (!coerced) throw new Error(`Unknown ArtRecipe: ${v}`);
        this.artRecipe = coerced;
      }
    }

    // 2. Register declared entities and editableProps
    for (const entity of document.entities ?? []) {
      if (FORBIDDEN_KEYS.has(entity.entityId) || this.entitySpecs.has(entity.entityId)) throw new Error(`Invalid/duplicate entity: ${entity.entityId}`);
      const specMap = new Map<string, RuntimeEditablePropSpec>();
      for (const propSpec of entity.editableProps ?? []) {
        if (FORBIDDEN_KEYS.has(propSpec.key) || specMap.has(propSpec.key)) throw new Error(`Invalid/duplicate entity prop: ${propSpec.key}`);
        specMap.set(propSpec.key, propSpec);
        if (propSpec.defaultValue === undefined && entity.props?.[propSpec.key] === undefined) throw new Error(`Editable prop needs an initial value: ${entity.entityId}.${propSpec.key}`);
      }
      this.entitySpecs.set(entity.entityId, specMap);

      const activeMap = new Map<string, RuntimeEditablePropValue>();
      const docMap = new Map<string, RuntimeEditablePropValue>();
      for (const propSpec of entity.editableProps ?? []) {
        if (propSpec.defaultValue !== undefined) {
          activeMap.set(propSpec.key, propSpec.defaultValue);
          docMap.set(propSpec.key, propSpec.defaultValue);
        }
      }
      for (const [k, v] of Object.entries(entity.props ?? {})) {
        if (FORBIDDEN_KEYS.has(k)) continue;
        activeMap.set(k, v);
        docMap.set(k, v);
      }
      this.activeEntityProps.set(entity.entityId, activeMap);
      this.documentEntityProps.set(entity.entityId, docMap);
      for (const key of entity.tuningKeys ?? []) {
        const spec = this.paramSpecs.get(key);
        const value = activeMap.get(key);
        if (!spec || value === undefined || !sanitizeValueForSpec(value, spec).ok) throw new Error(`Invalid tuning binding: ${entity.entityId}.${key}`);
        if (document.paramValues?.[key] !== undefined && !Object.is(document.paramValues[key], value)) throw new Error(`Conflicting tuning baseline: ${key}`);
        this.activeParams.set(key, value);
        this.documentParams.set(key, value);
      }
    }

    // 3. Register asset slots
    for (const slot of document.assetSlots ?? []) {
      if (FORBIDDEN_KEYS.has(slot.slotId) || this.assetSlots.has(slot.slotId)) throw new Error(`Invalid/duplicate asset slot: ${slot.slotId}`);
      this.assetSlots.set(slot.slotId, { ...slot });
    }
  }

  private assertLoaded(): void {
    if (!this.loaded || !this.document) {
      throw new Error("RuntimeSession has not been loaded. Call load(document, modules) first.");
    }
  }

  private prepareParameterRegistry(modules: readonly RuntimeBehaviorModule<any, any, any>[]): Map<string, RuntimeDeclaredParameterSpec> {
    const specs = new Map((this.document?.parameters ?? []).map((spec) => [spec.key, spec]));
    for (const mod of modules) for (const spec of mod.contract.declaredParameters) {
      const prior = specs.get(spec.key);
      if (prior && contractSignature(prior) !== contractSignature(spec)) throw new Error(`Conflicting parameter declarations: ${spec.key}`);
      specs.set(spec.key, spec);
    }
    if (!specs.has("artRecipeId")) specs.set("artRecipeId", this.paramSpecs.get("artRecipeId")!);
    return specs;
  }

  private commitParameterRegistry(specs: Map<string, RuntimeDeclaredParameterSpec>): void {
    for (const key of this.paramSpecs.keys()) if (!specs.has(key)) {
      this.activeParams.delete(key); this.documentParams.delete(key); this.pendingRestartParams.delete(key);
    }
    this.paramSpecs.clear();
    for (const [key, spec] of specs) {
      this.paramSpecs.set(key, spec);
      for (const values of [this.activeParams, this.documentParams]) {
        const value = values.get(key);
        const checked = value === undefined ? null : sanitizeValueForSpec(value, spec);
        values.set(key, checked?.ok ? checked.value : spec.defaultValue);
      }
    }
  }

  private captureModule<T>(mod: RuntimeBehaviorModule<T, any, any>): RuntimeBehaviorModule<T, any, any> {
    const c = mod.contract;
    if (opaqueSteps.has(mod.step) && c.capabilityMode !== "opaque_unknown") throw new Error("Known opaque module cannot declare controlled capability mode");
    if (!c || !c.id?.trim() || FORBIDDEN_KEYS.has(c.id) ||
        !["controlled", "opaque_unknown"].includes(c.capabilityMode) ||
        !Number.isSafeInteger(c.stateSchemaVersion) || c.stateSchemaVersion < 1 ||
        !Array.isArray(c.declaredParameters) || !Array.isArray(c.declaredEditableProps) ||
        !Array.isArray(c.declaredCapabilities)) {
      throw new Error("Invalid behavior module contract");
    }
    const seen = new Set<string>();
    for (const spec of c.declaredParameters) {
      const checked = sanitizeValueForSpec(spec.defaultValue, spec);
      if (!spec.key || FORBIDDEN_KEYS.has(spec.key) || seen.has(spec.key) ||
          !spec.ownerComponent || !spec.dependencyDomains?.length ||
          !checked.ok || (spec.type === "number" && checked.ok && !Object.is(checked.value, spec.defaultValue)) ||
          (spec.min !== undefined && !Number.isFinite(spec.min)) ||
          (spec.max !== undefined && !Number.isFinite(spec.max)) ||
          (spec.step !== undefined && (!Number.isFinite(spec.step) || spec.step <= 0))) throw new Error(`Invalid declared parameter: ${spec.key}`);
      seen.add(spec.key);
    }
    return { ...mod, contract: deepFreezeView(deepCloneJson(c)) };
  }

  private callSimulation<T>(callback: () => T): T {
    const priorBusy = this.busy;
    const priorSimulation = this.simulationCallback;
    this.busy = true;
    this.simulationCallback = true;
    try { return callback(); } finally {
      this.busy = priorBusy;
      this.simulationCallback = priorSimulation;
    }
  }

  private assertSimulationCallback(): void {
    if (!this.simulationCallback) throw new Error("Simulation context expired outside init/step");
  }

  private createInitContext(): RuntimeInitContext {
    return {
      seed: this.seed,
      fixedDt: this.fixedDt,
      rng: () => { this.assertSimulationCallback(); return this.rng.next(); },
      getParam: (key) => this.activeParams.get(key),
      getAllParams: () => Object.fromEntries(this.activeParams.entries()),
      getEntityProps: (entityId) => {
        const map = this.activeEntityProps.get(entityId);
        return map ? Object.fromEntries(map.entries()) : {};
      },
      getModuleState: <TState = unknown>(moduleId: string) =>
        this.getModuleState<TState>(moduleId),
      getArtRecipe: () => this.getArtRecipe(),
    };
  }

  private createStepContext(): RuntimeStepContext {
    return {
      tick: this.tick,
      elapsedSec: this.elapsedSec,
      fixedDt: this.fixedDt,
      rng: () => { this.assertSimulationCallback(); return this.rng.next(); },
      getParam: (key) => this.activeParams.get(key),
      getEntityProps: (entityId) => {
        const map = this.activeEntityProps.get(entityId);
        return map ? Object.fromEntries(map.entries()) : {};
      },
      getModuleState: <TState = unknown>(moduleId: string) =>
        this.getModuleState<TState>(moduleId),
      getArtRecipe: () => this.getArtRecipe(),
      consumeBufferedAction: (actionId) => { this.assertSimulationCallback(); return this.input.consumeBuffered(actionId, this.tick); },
      hasBufferedAction: (actionId) => this.input.hasBuffered(actionId, this.tick),
      recordMispress: () => {
        this.assertSimulationCallback();
        this.effects.recordMispress();
      },
    };
  }

  getVerificationPolicy(): RuntimeVerificationPolicy {
    return resolveVerificationPolicy(this.moduleOrder.map((id) => this.modules.get(id)!));
  }

  getArtRecipe(): BoundArtRecipe | null {
    return deepCloneJson(this.artRecipe);
  }

  getWorldPresentationOptions(): Partial<WorldPresentationOptions> {
    return resolveShellOptionsFromArtRecipe(this.artRecipe);
  }

  getParam(key: string): RuntimeEditablePropValue | undefined {
    return this.activeParams.get(key);
  }

  getDocumentParam(key: string): RuntimeEditablePropValue | undefined {
    return this.documentParams.get(key);
  }

  getEntityProps(entityId: string): Record<string, RuntimeEditablePropValue> {
    const map = this.activeEntityProps.get(entityId);
    return map ? Object.fromEntries(map.entries()) : {};
  }

  getDocumentEntityProps(entityId: string): Record<string, RuntimeEditablePropValue> {
    const map = this.documentEntityProps.get(entityId);
    return map ? Object.fromEntries(map.entries()) : {};
  }

  getDocumentRevision(): number {
    return this.documentRevision;
  }

  hasScene(sceneId: string, entityId?: string): boolean {
    return this.document?.entities?.some((entity) => entity.sceneId === sceneId &&
      (entityId === undefined || entity.entityId === entityId)) ?? false;
  }

  getProjectSessionEpoch(): number {
    return this.projectSessionEpoch;
  }

  getActiveRuntimeRevision(): number {
    return this.activeRuntimeRevision;
  }

  getTick(): number {
    return this.tick;
  }

  getModuleState<TState = unknown>(moduleId: string): Readonly<TState> | undefined {
    const state = this.moduleStates.get(moduleId);
    if (state === undefined) return undefined;
    return this.freezePresenterState
      ? (deepFreezeView(state) as Readonly<TState>)
      : (deepCloneJson(state) as Readonly<TState>);
  }

  getDeclaredParameters(): readonly RuntimeDeclaredParameterSpec[] {
    return deepCloneJson([...this.paramSpecs.values()]);
  }

  getAssetSlot(slotId: string): RuntimeAssetSlotEntry | undefined {
    const slot = this.assetSlots.get(slotId);
    return slot ? { ...slot } : undefined;
  }

  /** Hydrate the verified presentation bindings embedded in a sealed document at boot. */
  hydratePersistedPresentation(document: RuntimeEditableDocumentLike): void {
    this.assertLoaded();
    if (this.busy || this.tick !== 0 || this.undoStack.length || this.redoStack.length) {
      throw new Error("Persisted presentation bindings may only be hydrated at boot");
    }
    const recipe = document.artRecipeId === undefined ? this.artRecipe : coerceBoundArtRecipe(document.artRecipeId);
    if (document.artRecipeId !== undefined && !recipe) throw new Error("Invalid persisted ArtRecipe");
    const slots = new Map(this.assetSlots);
    for (const reference of document.assetSlots ?? []) {
      const declared = slots.get(reference.slotId);
      if (!declared) continue;
      const adoptedPath = reference.adoptedPath.replace(/^\.\//, "");
      if (!adoptedPath.startsWith("assets/") || adoptedPath.split("/").some((part) =>
        !/^[a-zA-Z0-9_][a-zA-Z0-9_.-]*$/.test(part) || part.endsWith(".")) ||
        !/^[0-9a-f]{64}$/i.test(reference.adoptedHash)) throw new Error("Invalid persisted asset reference");
      slots.set(reference.slotId, { ...declared, adoptedPath, adoptedHash: reference.adoptedHash.toLowerCase() });
    }
    if (recipe) {
      this.artRecipe = recipe;
      this.activeParams.set("artRecipeId", recipe.id);
      this.documentParams.set("artRecipeId", recipe.id);
    }
    this.assetSlots.clear();
    for (const [id, slot] of slots) this.assetSlots.set(id, slot);
    this.document = {
      ...this.document!,
      ...(recipe ? { artRecipeId: recipe.id } : {}),
      assetSlots: deepCloneJson([...slots.values()]),
    };
  }

  canUndo(): boolean {
    return this.undoStack.length > 0;
  }

  canRedo(): boolean {
    return this.redoStack.length > 0;
  }

  getPendingRestartParams(): Record<string, RuntimeEditablePropValue> {
    return Object.fromEntries(this.pendingRestartParams.entries());
  }

  registerPresenter(callback: RuntimePresenterCallback): () => void {
    this.presenters.add(callback);
    return () => {
      this.presenters.delete(callback);
    };
  }

  // --- Phase 1 EditCommand & Stage ACK Seamless Integration ---

  applyEditCommand(command: RuntimeEditCommand): RuntimeEditDispatchOutcome {
    if (this.busy) return this.dispatchEditCommand(command);
    const before = this.snapshot();
    try {
      this.busy = true;
      return deepCloneJson(this.dispatchEditCommand(command, true));
    } catch (error) {
      this.busy = false;
      this.restoreCheckpoint(before, true);
      this.documentRevision = before.documentRevision;
      this.activeRuntimeRevision = before.activeRuntimeRevision;
      return {
        result: { status: "rejected", operationId: command.operationId, rejectionCode: "INVALID_PATCH_VALUE", reason: String(error), impactScope: "unknown", documentRevision: this.documentRevision, requiresBuild: false, applyPolicy: command.applyPolicy ?? "live" },
        ack: { ok: false, operationId: command.operationId, appliedRevision: this.documentRevision, appliedProps: {}, applyPolicy: command.applyPolicy ?? "live", error: String(error) },
      };
    } finally { this.busy = false; }
  }

  applyEditCommandsAtomically(commands: readonly RuntimeEditCommand[]): RuntimeEditDispatchOutcome[] {
    if (this.busy) throw new Error("Cannot apply an edit batch during a runtime callback");
    const before = this.snapshot();
    try {
      return commands.map((command) => {
        const outcome = this.applyEditCommand(command);
        if (outcome.result.status !== "accepted" || !outcome.ack.ok) {
          throw new Error(`Edit "${command.operationId}" rejected: ${outcome.result.reason ?? outcome.ack.error}`);
        }
        return outcome;
      });
    } catch (error) {
      this.restoreCheckpoint(before, true);
      throw error;
    }
  }

  private dispatchEditCommand(command: RuntimeEditCommand, internal = false): RuntimeEditDispatchOutcome {
    this.assertLoaded();

    const reject = (
      rejectionCode: RuntimeEditRejectionCode,
      reason: string,
      impactScope: RuntimeEditImpactScope = "unknown",
    ): RuntimeEditDispatchOutcome => {
      const requestedPolicy: RuntimeEditApplyPolicy = command.applyPolicy ?? "live";
      const entityId = "entityId" in command.target ? command.target.entityId : undefined;
      return {
        result: {
          status: "rejected",
          operationId: command.operationId,
          reason,
          rejectionCode,
          impactScope,
          documentRevision: this.documentRevision,
          requiresBuild: false,
          applyPolicy: requestedPolicy,
        },
        ack: {
          ok: false,
          operationId: command.operationId,
          appliedRevision: this.documentRevision,
          ...(entityId ? { entityId } : {}),
          appliedProps: {},
          applyPolicy: requestedPolicy,
          error: reason,
        },
      };
    };

    if (this.enforceEpoch && command.projectSessionEpoch !== this.projectSessionEpoch) {
      return reject(
        "STALE_EPOCH",
        `Stale projectSessionEpoch ${command.projectSessionEpoch}; expected ${this.projectSessionEpoch}`,
      );
    }
    if (this.busy && !internal) return reject("READ_ONLY_MODE", "Edit cannot run inside a runtime callback");
    // Undo records and response objects must never retain caller-owned references.
    command = deepCloneJson(command);
    if (!command.operationId?.trim() || command.operationId.length > 128 ||
        !Number.isSafeInteger(command.projectSessionEpoch) || command.projectSessionEpoch < 0 ||
        !Number.isSafeInteger(command.expectedDocumentRevision) || command.expectedDocumentRevision < 0 ||
        (command.applyPolicy !== undefined && !["live", "next_restart"].includes(command.applyPolicy)) ||
        !["chat", "slider", "stage_direct", "inspector", "undo_redo"].includes(command.source) ||
        !["param", "entity_prop", "asset_slot", "ui_skin", "camera", "material", "transform"].includes(command.target.kind) ||
        !command.patch || typeof command.patch !== "object" || Array.isArray(command.patch)) return reject("INVALID_PATCH_VALUE", "Invalid EditCommand envelope");
    if (this.enforceRevision && command.expectedDocumentRevision !== this.documentRevision) {
      return reject(
        "REVISION_CONFLICT",
        `Revision conflict: expected ${command.expectedDocumentRevision}, current ${this.documentRevision}`,
      );
    }

    const patchEntries = Object.entries(command.patch ?? {});
    if (patchEntries.length === 0 || patchEntries.length > 32) {
      return reject("INVALID_PATCH_VALUE", "EditCommand patch cannot be empty");
    }
    for (const [k, value] of patchEntries) {
      if (!k.trim() || k.length > 80 || FORBIDDEN_KEYS.has(k) ||
          !(value === null || typeof value === "boolean" || (typeof value === "number" && Number.isFinite(value)) || (typeof value === "string" && value.length <= 512))) {
        return reject("INVALID_PATCH_VALUE", `Forbidden patch key "${k}"`);
      }
    }

    const target = command.target;

    // Case A: Declared Parameter patch (including artRecipeId live family switch)
    if (target.kind === "param") {
      const normalizedPatch: Record<string, RuntimeEditablePropValue> = Object.create(null);
      const inversePatch: Record<string, RuntimeEditablePropValue> = Object.create(null);
      let effectivePolicy: RuntimeEditApplyPolicy = command.applyPolicy ?? "live";

      for (const [key, rawVal] of patchEntries) {
        if (target.key && target.key !== key) {
          return reject(
            "UNDECLARED_PROP",
            `Patch key "${key}" does not match targeted parameter "${target.key}"`,
            "declared_param",
          );
        }
        const spec = this.paramSpecs.get(key);
        if (!spec) {
          return reject("UNDECLARED_PROP", `Undeclared parameter "${key}"`, "declared_param");
        }
        if (key === "artRecipeId") {
          const coerced = coerceBoundArtRecipe(rawVal);
          if (!coerced) {
            return reject(
              "INVALID_PATCH_VALUE",
              `Unknown ArtRecipe family "${String(rawVal)}"`,
              "declared_param",
            );
          }
          normalizedPatch[key] = coerced.id;
        } else {
          const checked = sanitizeValueForSpec(rawVal, spec);
          if (!checked.ok) {
            return reject(
              "INVALID_PATCH_VALUE",
              `Invalid value for declared parameter "${key}"`,
              "declared_param",
            );
          }
          normalizedPatch[key] = checked.value;
        }
        if (spec.applyPolicy === "next_restart") {
          effectivePolicy = "next_restart";
        }
        const prev = this.documentParams.get(key) ?? spec.defaultValue;
        inversePatch[key] = prev;
      }

      const changedKeys = Object.keys(normalizedPatch).filter(
        (k) => !Object.is(this.documentParams.get(k), normalizedPatch[k]),
      );
      if (changedKeys.length === 0) {
        return reject("NO_OP", "Parameter patch produced no change", "declared_param");
      }

      this.documentRevision += 1;
      for (const [k, v] of Object.entries(normalizedPatch)) {
        this.documentParams.set(k, v);
      }

      if (effectivePolicy === "live") {
        for (const [k, v] of Object.entries(normalizedPatch)) {
          this.activeParams.set(k, v);
          this.pendingRestartParams.delete(k);
          if (k === "artRecipeId" && typeof v === "string") {
            this.artRecipe = coerceBoundArtRecipe(v);
          }
        }
        this.notifyModulesParamChange(normalizedPatch, "live");
        this.activeRuntimeRevision = this.documentRevision;
      } else {
        for (const [k, v] of Object.entries(normalizedPatch)) {
          if (Object.is(this.activeParams.get(k), v)) {
            this.pendingRestartParams.delete(k);
          } else {
            this.pendingRestartParams.set(k, v);
          }
        }
      }

      const inverseCommand: RuntimeEditCommand = {
        operationId: `inv-${command.operationId}`,
        projectSessionEpoch: this.projectSessionEpoch,
        expectedDocumentRevision: this.documentRevision,
        target,
        patch: inversePatch,
        applyPolicy: effectivePolicy,
        source: "undo_redo",
      };

      if (command.source !== "undo_redo") {
        this.undoStack.push({
          inverseCommand,
          forwardCommand: { ...command, patch: normalizedPatch, applyPolicy: effectivePolicy },
          applyPolicy: effectivePolicy,
        });
        this.redoStack.length = 0;
      }

      return {
        result: {
          status: "accepted",
          operationId: command.operationId,
          normalizedPatch,
          inverseCommand,
          impactScope: "declared_param",
          documentRevision: this.documentRevision,
          requiresBuild: false,
          applyPolicy: effectivePolicy,
        },
        ack: {
          ok: true,
          operationId: command.operationId,
          appliedRevision: this.documentRevision,
          appliedProps: { ...normalizedPatch },
          applyPolicy: effectivePolicy,
        },
      };
    }

    // Case B: Asset Slot adoption patch
    if (target.kind === "asset_slot") {
      const slot = this.assetSlots.get(target.slotId);
      if (!slot) {
        return reject("UNDECLARED_TARGET", `Unknown asset slot "${target.slotId}"`, "asset_slot");
      }
      const normalizedPatch: Record<string, RuntimeEditablePropValue> = Object.create(null);
      const inversePatch: Record<string, RuntimeEditablePropValue> = Object.create(null);
      for (const [k, v] of patchEntries) {
        if (k !== "adoptedPath" && k !== "adoptedHash") {
          return reject("UNDECLARED_PROP", `Undeclared asset_slot prop "${k}"`, "asset_slot");
        }
        if (typeof v !== "string" || !v.trim()) {
          return reject("INVALID_PATCH_VALUE", `Asset slot "${k}" must be a non-empty string`, "asset_slot");
        }
        normalizedPatch[k] = v.trim();
        inversePatch[k] = slot[k];
      }
      const previous = this.pendingRestartAssetSlots.get(target.slotId) ?? slot;
      for (const [key] of patchEntries) inversePatch[key] = previous[key as "adoptedPath" | "adoptedHash"];
      const mergedSlot = { ...previous, ...normalizedPatch } as RuntimeAssetSlotEntry;
      if (Object.entries(normalizedPatch).every(([key, value]) => Object.is(previous[key as "adoptedPath" | "adoptedHash"], value))) {
        return reject("NO_OP", "Asset patch produced no change", "asset_slot");
      }
      this.documentRevision += 1;
      const effectivePolicy: RuntimeEditApplyPolicy = command.applyPolicy ?? "live";
      if (effectivePolicy === "live") {
        this.assetSlots.set(target.slotId, mergedSlot);
        this.pendingRestartAssetSlots.delete(target.slotId);
        this.activeRuntimeRevision = this.documentRevision;
      } else {
        if (mergedSlot.adoptedPath === slot.adoptedPath && mergedSlot.adoptedHash === slot.adoptedHash) this.pendingRestartAssetSlots.delete(target.slotId);
        else this.pendingRestartAssetSlots.set(target.slotId, mergedSlot);
      }
      const inverseCommand: RuntimeEditCommand = {
        operationId: `inv-${command.operationId}`,
        projectSessionEpoch: this.projectSessionEpoch,
        expectedDocumentRevision: this.documentRevision,
        target,
        patch: inversePatch,
        applyPolicy: effectivePolicy,
        source: "undo_redo",
      };
      if (command.source !== "undo_redo") {
        this.undoStack.push({
          inverseCommand,
          forwardCommand: { ...command, patch: normalizedPatch, applyPolicy: effectivePolicy },
          applyPolicy: effectivePolicy,
        });
        this.redoStack.length = 0;
      }
      return {
        result: {
          status: "accepted",
          operationId: command.operationId,
          normalizedPatch,
          inverseCommand,
          impactScope: "asset_slot",
          documentRevision: this.documentRevision,
          requiresBuild: false,
          applyPolicy: effectivePolicy,
        },
        ack: {
          ok: true,
          operationId: command.operationId,
          appliedRevision: this.documentRevision,
          ...(target.entityId ? { entityId: target.entityId } : {}),
          appliedProps: { ...normalizedPatch },
          applyPolicy: effectivePolicy,
        },
      };
    }

    if (target.kind === "ui_skin") {
      return reject(
        "UNDECLARED_TARGET",
        "UI skins require verified host asset adoption; raw patches are unsupported",
        "asset_slot",
      );
    }

    // Case C: Entity prop / camera / material / transform patch
    const entityId =
      target.kind === "camera"
        ? target.entityId ?? this.document?.cameraEntityId ?? "main-camera"
        : target.entityId;
    const specMap = this.entitySpecs.get(entityId);
    const activeMap = this.activeEntityProps.get(entityId);
    const docMap = this.documentEntityProps.get(entityId);
    if (!specMap || !activeMap || !docMap) {
      return reject("UNDECLARED_TARGET", `Unknown runtime entity "${entityId}"`, "object_prop");
    }

    const normalizedPatch: Record<string, RuntimeEditablePropValue> = Object.create(null);
    const inversePatch: Record<string, RuntimeEditablePropValue> = Object.create(null);
    let effectivePolicy: RuntimeEditApplyPolicy = command.applyPolicy ?? "live";
    const tuningKeys = this.document?.entities?.find((entity) => entity.entityId === entityId)?.tuningKeys ?? [];

    for (const [key, rawVal] of patchEntries) {
      const spec = specMap.get(key);
      if (!spec) {
        return reject(
          "UNDECLARED_PROP",
          `Undeclared prop "${key}" on entity "${entityId}"`,
          "object_prop",
        );
      }
      if (key === "artRecipeId") {
        const coerced = coerceBoundArtRecipe(rawVal);
        if (!coerced) {
          return reject("INVALID_PATCH_VALUE", `Unknown ArtRecipe "${String(rawVal)}"`, "object_prop");
        }
        normalizedPatch[key] = coerced.id;
      } else {
        const checked = sanitizeValueForSpec(rawVal, spec);
        if (!checked.ok) {
          return reject(
            "INVALID_PATCH_VALUE",
            `Invalid value for prop "${key}" on entity "${entityId}"`,
            "object_prop",
          );
        }
        normalizedPatch[key] = checked.value;
      }
      if (spec.applyPolicy === "next_restart") {
        effectivePolicy = "next_restart";
      }
      if (tuningKeys.includes(key)) {
        const paramSpec = this.paramSpecs.get(key)!;
        const checked = sanitizeValueForSpec(normalizedPatch[key]!, paramSpec);
        if (!checked.ok) return reject("INVALID_PATCH_VALUE", `Invalid bound parameter "${key}"`, "object_prop");
        normalizedPatch[key] = checked.value;
        if (paramSpec.applyPolicy === "next_restart") effectivePolicy = "next_restart";
      }
      inversePatch[key] = docMap.get(key) ?? spec.defaultValue ?? null;
    }

    const changedKeys = Object.keys(normalizedPatch).filter(
      (k) => !Object.is(docMap.get(k), normalizedPatch[k]),
    );
    if (changedKeys.length === 0) {
      return reject("NO_OP", `Patch on "${entityId}" produced no change`, "object_prop");
    }

    this.documentRevision += 1;
    for (const [k, v] of Object.entries(normalizedPatch)) {
      docMap.set(k, v);
    }

    if (effectivePolicy === "live") {
      const pendingMap = this.pendingRestartEntities.get(entityId);
      for (const [k, v] of Object.entries(normalizedPatch)) {
        activeMap.set(k, v);
        pendingMap?.delete(k);
        if (k === "artRecipeId" && tuningKeys.includes(k) && typeof v === "string") {
          this.artRecipe = coerceBoundArtRecipe(v);
        }
      }
      this.notifyModulesEntityPatch(entityId, normalizedPatch);
      // Mirror any prop key that also exists as a declared live parameter
      const mirroredParams: Record<string, RuntimeEditablePropValue> = Object.create(null);
      for (const [k, v] of Object.entries(normalizedPatch)) {
      const paramSpec = this.paramSpecs.get(k);
        if (paramSpec && paramSpec.applyPolicy !== "next_restart" &&
            tuningKeys.includes(k)) {
          this.activeParams.set(k, v);
          this.documentParams.set(k, v);
          mirroredParams[k] = v;
        }
      }
      if (Object.keys(mirroredParams).length > 0) {
        this.notifyModulesParamChange(mirroredParams, "live");
      }
      this.activeRuntimeRevision = this.documentRevision;
    } else {
      const pendingMap =
        this.pendingRestartEntities.get(entityId) ?? new Map<string, RuntimeEditablePropValue>();
      for (const [k, v] of Object.entries(normalizedPatch)) {
        if (Object.is(activeMap.get(k), v)) {
          pendingMap.delete(k);
        } else {
          pendingMap.set(k, v);
        }
        if (tuningKeys.includes(k)) {
          this.documentParams.set(k, v);
          if (Object.is(this.activeParams.get(k), v)) this.pendingRestartParams.delete(k);
          else this.pendingRestartParams.set(k, v);
        }
      }
      if (pendingMap.size > 0) {
        this.pendingRestartEntities.set(entityId, pendingMap);
      } else {
        this.pendingRestartEntities.delete(entityId);
      }
    }

    const inverseCommand: RuntimeEditCommand = {
      operationId: `inv-${command.operationId}`,
      projectSessionEpoch: this.projectSessionEpoch,
      expectedDocumentRevision: this.documentRevision,
      target,
      patch: inversePatch,
      applyPolicy: effectivePolicy,
      source: "undo_redo",
    };

    if (command.source !== "undo_redo") {
      this.undoStack.push({
        inverseCommand,
        forwardCommand: { ...command, patch: normalizedPatch, applyPolicy: effectivePolicy },
        applyPolicy: effectivePolicy,
      });
      this.redoStack.length = 0;
    }

    return {
      result: {
        status: "accepted",
        operationId: command.operationId,
        normalizedPatch,
        inverseCommand,
        impactScope: "object_prop",
        documentRevision: this.documentRevision,
        requiresBuild: false,
        applyPolicy: effectivePolicy,
      },
      ack: {
        ok: true,
        operationId: command.operationId,
        appliedRevision: this.documentRevision,
        entityId,
        appliedProps: { ...normalizedPatch },
        applyPolicy: effectivePolicy,
      },
    };
  }

  undo(): RuntimeEditDispatchOutcome | null {
    const entry = this.undoStack.pop();
    if (!entry) return null;
    const outcome = this.applyEditCommand({
      ...entry.inverseCommand,
      expectedDocumentRevision: this.documentRevision,
      source: "undo_redo",
    });
    if (outcome.result.status === "accepted") {
      this.redoStack.push(entry);
    } else this.undoStack.push(entry);
    return outcome;
  }

  redo(): RuntimeEditDispatchOutcome | null {
    const entry = this.redoStack.pop();
    if (!entry) return null;
    const outcome = this.applyEditCommand({
      ...entry.forwardCommand,
      expectedDocumentRevision: this.documentRevision,
      source: "undo_redo",
    });
    if (outcome.result.status === "accepted") {
      this.undoStack.push(entry);
    } else this.redoStack.push(entry);
    return outcome;
  }

  private notifyModulesParamChange(
    patch: Readonly<Record<string, RuntimeEditablePropValue>>,
    applyPolicy: RuntimeEditApplyPolicy,
  ): void {
    for (const modId of this.moduleOrder) {
      const mod = this.modules.get(modId)!;
      if (!mod.onParamChange) continue;
      const keys = new Set(mod.contract.declaredParameters.map((spec) => spec.key));
      const ownedPatch = Object.fromEntries(Object.entries(patch).filter(([key]) => keys.has(key)));
      if (Object.keys(ownedPatch).length === 0) continue;
      const prevState = this.moduleStates.get(modId);
      const nextState = mod.onParamChange(deepCloneJson(prevState), deepCloneJson(ownedPatch), applyPolicy);
      this.moduleStates.set(modId, deepCloneJson(nextState));
    }
  }

  private notifyModulesEntityPatch(
    entityId: string,
    patch: Readonly<Record<string, RuntimeEditablePropValue>>,
  ): void {
    for (const modId of this.moduleOrder) {
      const mod = this.modules.get(modId)!;
      if (!mod.onEntityPatch) continue;
      const prevState = this.moduleStates.get(modId);
      const nextState = mod.onEntityPatch(deepCloneJson(prevState), entityId, deepCloneJson(patch));
      this.moduleStates.set(modId, deepCloneJson(nextState));
    }
  }

  // --- Behavior Module Tick-Boundary Hot Swap & Safe Migration ---

  hotSwapModule<TNextState = unknown>(
    nextModule: RuntimeBehaviorModule<TNextState, RuntimeGameDocument, RuntimeViewContext>,
  ): RuntimeHotSwapResult {
    this.assertLoaded();
    if (this.busy) return { status: "restart_required", moduleId: nextModule.contract.id, reason: "Hot swap must run between runtime callbacks", activeVersionPreserved: true };
    nextModule = this.captureModule(nextModule);
    const modId = nextModule.contract.id;
    const current = this.modules.get(modId);
    if (!current) {
      this.pendingRestartModules.set(modId, nextModule);
      return {
        status: "restart_required",
        moduleId: modId,
        reason: `Module "${modId}" is not currently loaded; staged for next restart.`,
        activeVersionPreserved: true,
      };
    }

    // ADR-003 Escape Hatch: opaque_unknown modules NEVER hot-swap; always conservative restart!
    if (
      !this.getVerificationPolicy().allowHotSwap ||
      nextModule.contract.capabilityMode === "opaque_unknown"
    ) {
      this.pendingRestartModules.set(modId, nextModule);
      return {
        status: "restart_required",
        moduleId: modId,
        fromSchemaVersion: current.contract.stateSchemaVersion,
        toSchemaVersion: nextModule.contract.stateSchemaVersion,
        reason: `Module "${modId}" is in opaque_unknown mode and requires conservative restart.`,
        activeVersionPreserved: true,
      };
    }

    const oldState = this.moduleStates.get(modId);
    const oldSchemaVersion = current.contract.stateSchemaVersion;

    try {
      this.busy = true;
      const nextRegistry = this.prepareParameterRegistry(this.moduleOrder.map((id) => id === modId ? nextModule : this.modules.get(id)!));
      for (const spec of nextRegistry.values()) {
        const value = this.activeParams.get(spec.key);
        const checked = value === undefined ? null : sanitizeValueForSpec(value, spec);
        if (checked && (!checked.ok || !Object.is(checked.value, value))) throw new Error(`Parameter "${spec.key}" requires restart under its new declaration`);
      }
      const oldSnapshot = deepCloneJson(current.snapshot(deepCloneJson(oldState)));
      const migrated = nextModule.migrate(oldSnapshot, oldSchemaVersion);
      if (isRuntimeMigrationRestartRequired(migrated)) {
        // Safely preserve the active live module & state untouched!
        this.pendingRestartModules.set(modId, nextModule);
        return {
          status: "restart_required",
          moduleId: modId,
          fromSchemaVersion: oldSchemaVersion,
          toSchemaVersion: nextModule.contract.stateSchemaVersion,
          reason: migrated.reason,
          activeVersionPreserved: true,
        };
      }

      // Migration succeeded at tick boundary: swap in the new module cleanly!
      const capturedState = deepCloneJson(migrated);
      this.modules.set(modId, nextModule);
      this.moduleStates.set(modId, capturedState);
      this.pendingRestartModules.delete(modId);
      this.commitParameterRegistry(nextRegistry);
      this.documentRevision += 1;
      this.activeRuntimeRevision = this.documentRevision;
      return {
        status: "migrated",
        moduleId: modId,
        fromSchemaVersion: oldSchemaVersion,
        toSchemaVersion: nextModule.contract.stateSchemaVersion,
        activeVersionPreserved: false,
      };
    } catch (error) {
      // Migration threw: fail safely and preserve the active running version untouched!
      // A failed candidate must not replace a previously valid deferred candidate.
      // The host retains the failed source for repair; restart never activates it implicitly.
      return {
        status: "restart_required",
        moduleId: modId,
        fromSchemaVersion: oldSchemaVersion,
        toSchemaVersion: nextModule.contract.stateSchemaVersion,
        reason: error instanceof Error ? `Migration threw: ${error.message}` : "Migration failed unexpectedly",
        activeVersionPreserved: true,
      };
    } finally {
      this.busy = false;
    }
  }

  // --- Pure Deterministic Simulation Step ---

  step(
    actionsAtTick: readonly RuntimeInputActionFrameEvent[] = [],
    fixedDt = this.fixedDt,
  ): RuntimeStepResult {
    this.assertLoaded();
    if (this.busy) throw new Error("Cannot step during a runtime callback");
    for (const action of actionsAtTick) {
      if (!action.actionId?.trim() || !Number.isFinite(action.value) ||
          (action.x !== undefined && !Number.isFinite(action.x)) ||
          (action.y !== undefined && !Number.isFinite(action.y))) throw new Error("Invalid semantic input action");
    }
    this.busy = true;
    try {
    const dt =
      Number.isFinite(fixedDt) && fixedDt > 0 ? Math.max(0.0001, Math.min(0.1, fixedDt)) : this.fixedDt;

    this.tick += 1;
    this.elapsedSec = Number((this.elapsedSec + dt).toFixed(6));

    const normalizedActions = this.input.ingestTickActions(this.tick, actionsAtTick);
    if (normalizedActions.some((a) => a.pressed || Math.abs(a.value) > 0)) {
      this.effects.noteInputActivity(this.tick);
    }

    const stepCtx = { ...this.createStepContext(), fixedDt: dt };
    const tickEvents: RuntimeSimulationEvent[] = [];

    for (const modId of this.moduleOrder) {
      const mod = this.modules.get(modId)!;
      const prevState = this.moduleStates.get(modId);
      const out = this.callSimulation(() => mod.step(deepCloneJson(prevState), deepCloneJson(normalizedActions), dt, stepCtx));
      this.moduleStates.set(modId, deepCloneJson(out.state));
      for (const rawEv of out.events) {
        const ev: RuntimeSimulationEvent = {
          ...deepCloneJson(rawEv),
          tick: this.tick,
          sourceModuleId: rawEv.sourceModuleId ?? modId,
          channel: rawEv.channel ?? "gameplay",
        };
        tickEvents.push(ev);
        this.effects.emit(ev);
      }
    }

    return {
      tick: this.tick,
      elapsedSec: this.elapsedSec,
      events: tickEvents,
      diagnostics: this.getDiagnostics(),
    };
    } finally {
      this.busy = false;
    }
  }

  // --- Decoupled Presenter Pass (Read-Only State + Interpolation) ---

  present(
    interpolation = 1,
    overrides?: { readonly emitPresenterCue?: (cue: RuntimeSimulationEvent) => void },
  ): void {
    this.assertLoaded();
    if (this.busy) throw new Error("Cannot present during a runtime callback");
    this.busy = true;
    try {
    const alpha = Number.isFinite(interpolation) ? Math.max(0, Math.min(1, interpolation)) : 1;
    const viewContext: RuntimeViewContext = {
      tick: this.tick,
      elapsedSec: this.elapsedSec,
      interpolation: alpha,
      ...(this.artRecipe ? { artRecipeId: this.artRecipe.id } : {}),
      artRecipe: this.getArtRecipe(),
      emitPresenterCue:
        overrides?.emitPresenterCue ??
        ((cue) => {
          this.effects.emit({ ...cue, tick: this.tick }, false);
        }),
    };

    const readonlyMap: Record<string, Readonly<unknown>> = Object.create(null);
    for (const modId of this.moduleOrder) {
      const mod = this.modules.get(modId)!;
      const state = this.moduleStates.get(modId);
      const readonlyState = this.freezePresenterState ? deepFreezeView(state) : deepCloneJson(state);
      readonlyMap[modId] = readonlyState;
      mod.present(readonlyState, alpha, viewContext);
    }
    for (const presenter of this.presenters) {
      presenter(readonlyMap, alpha, viewContext);
    }
    } finally { this.busy = false; }
  }

  // --- Snapshot / Restore / Restart ---

  snapshot(): RuntimeSessionSnapshot {
    this.assertLoaded();
    const moduleSnapshots: Record<string, RuntimeVersionedModuleState> = Object.create(null);
    for (const modId of this.moduleOrder) {
      const mod = this.modules.get(modId)!;
      moduleSnapshots[modId] = deepCloneJson(mod.snapshot(deepCloneJson(this.moduleStates.get(modId))));
    }
    const entityProps: Record<string, Record<string, RuntimeEditablePropValue>> = Object.create(null);
    for (const [eid, map] of this.activeEntityProps) {
      entityProps[eid] = Object.fromEntries(map.entries());
    }
    const pendingRestartEntities: Record<string, Record<string, RuntimeEditablePropValue>> = Object.create(null);
    for (const [eid, map] of this.pendingRestartEntities) {
      pendingRestartEntities[eid] = Object.fromEntries(map.entries());
    }
    const effectsState = this.effects.captureState();
    const inputRecording = this.input.captureRecording();

    return {
      schemaVersion: 1,
      projectId: this.document!.projectId,
      tick: this.tick,
      elapsedSec: this.elapsedSec,
      seed: this.seed,
      rngState: this.rng.getState(),
      documentRevision: this.documentRevision,
      activeRuntimeRevision: this.activeRuntimeRevision,
      ...(this.artRecipe ? { artRecipeId: this.artRecipe.id } : {}),
      paramValues: Object.fromEntries(this.activeParams.entries()),
      entityProps,
      pendingRestartParams: Object.fromEntries(this.pendingRestartParams.entries()),
      pendingRestartEntities,
      bufferedActions: this.input.captureBuffer(),
      ...(inputRecording ? { inputRecording } : {}),
      moduleSnapshots,
      effectsState: {
        ...effectsState,
        bufferedInputHits: this.input.getBufferedInputHits(),
      },
      documentParams: Object.fromEntries(this.documentParams),
      documentEntityProps: Object.fromEntries([...this.documentEntityProps].map(([id, props]) => [id, Object.fromEntries(props)])),
      assetSlots: deepCloneJson([...this.assetSlots.values()]),
      pendingRestartAssetSlots: deepCloneJson([...this.pendingRestartAssetSlots.values()]),
      moduleContracts: deepCloneJson(this.moduleOrder.map((id) => this.modules.get(id)!.contract)),
      pendingModuleContracts: deepCloneJson([...this.pendingRestartModules.values()].map((mod) => mod.contract)),
      undoStack: deepCloneJson(this.undoStack),
      redoStack: deepCloneJson(this.redoStack),
    };
  }

  restore(snapshot: RuntimeSessionSnapshot): void {
    this.restoreCheckpoint(snapshot, false);
  }

  private restoreCheckpoint(snapshot: RuntimeSessionSnapshot, exactRevision: boolean): void {
    this.assertLoaded();
    if (this.busy) throw new Error("Cannot restore during a runtime callback");
    if (snapshot.projectId !== this.document!.projectId || snapshot.schemaVersion !== 1) throw new Error("Snapshot project/schema mismatch");
    snapshot = deepCloneJson(snapshot);
    if (![snapshot.tick, snapshot.documentRevision, snapshot.activeRuntimeRevision].every((value) => Number.isSafeInteger(value) && value >= 0) ||
        !Number.isSafeInteger(snapshot.seed) || !Number.isInteger(snapshot.rngState) ||
        !Number.isFinite(snapshot.elapsedSec) || snapshot.elapsedSec < 0) throw new Error("Invalid snapshot clock/revision/RNG metadata");
    if (snapshot.moduleContracts && contractSignature(snapshot.moduleContracts) !== contractSignature(this.moduleOrder.map((id) => this.modules.get(id)!.contract))) throw new Error("Snapshot module versions differ; migration required");
    if (snapshot.pendingModuleContracts && contractSignature(snapshot.pendingModuleContracts) !== contractSignature([...this.pendingRestartModules.values()].map((mod) => mod.contract))) throw new Error("Snapshot pending modules differ");
    const states = new Map<string, unknown>();
    this.busy = true;
    try { for (const id of this.moduleOrder) {
      const mod = this.modules.get(id)!;
      const snap = snapshot.moduleSnapshots[id];
      if (!snap || snap.moduleId !== id || snap.schemaVersion !== mod.contract.stateSchemaVersion) throw new Error(`Snapshot module/schema mismatch: ${id}`);
      states.set(id, deepCloneJson(mod.restore(deepCloneJson(snap))));
    } } finally { this.busy = false; }
    const documentChanged = contractSignature([
      Object.fromEntries(this.documentParams), Object.fromEntries([...this.documentEntityProps].map(([id, props]) => [id, Object.fromEntries(props)])),
      [...this.assetSlots.values()], [...this.pendingRestartAssetSlots.values()],
    ]) !== contractSignature([
      snapshot.documentParams ?? { ...snapshot.paramValues, ...snapshot.pendingRestartParams }, snapshot.documentEntityProps ?? snapshot.entityProps,
      snapshot.assetSlots ?? this.document!.assetSlots ?? [], snapshot.pendingRestartAssetSlots ?? [],
    ]);
    this.tick = snapshot.tick;
    this.elapsedSec = snapshot.elapsedSec;
    this.seed = snapshot.seed;
    this.rng.setState(snapshot.rngState);
    const revisionFloor = this.documentRevision;
    this.documentRevision = exactRevision ? snapshot.documentRevision : Math.max(revisionFloor, snapshot.documentRevision) + (documentChanged ? 1 : 0);
    this.activeRuntimeRevision = exactRevision ? snapshot.activeRuntimeRevision : Math.max(this.activeRuntimeRevision, snapshot.activeRuntimeRevision, documentChanged ? this.documentRevision : 0);
    this.artRecipe = snapshot.artRecipeId ? coerceBoundArtRecipe(snapshot.artRecipeId) : null;

    this.activeParams.clear();
    for (const [k, v] of Object.entries(snapshot.paramValues)) {
      this.activeParams.set(k, v);
    }
    this.pendingRestartParams.clear();
    for (const [k, v] of Object.entries(snapshot.pendingRestartParams)) {
      this.pendingRestartParams.set(k, v);
    }
    this.activeEntityProps.clear();
    for (const [eid, props] of Object.entries(snapshot.entityProps)) {
      this.activeEntityProps.set(eid, new Map(Object.entries(props)));
    }
    this.pendingRestartEntities.clear();
    for (const [eid, props] of Object.entries(snapshot.pendingRestartEntities)) {
      this.pendingRestartEntities.set(eid, new Map(Object.entries(props)));
    }
    this.input.restoreBuffer(snapshot.bufferedActions, snapshot.tick);
    if (snapshot.inputRecording) this.input.restoreRecording(snapshot.inputRecording);
    this.input.setBufferedInputHits(snapshot.effectsState.bufferedInputHits);
    this.effects.restoreState(snapshot.effectsState);

    this.documentParams.clear();
    for (const [k, v] of Object.entries(snapshot.documentParams ?? { ...snapshot.paramValues, ...snapshot.pendingRestartParams })) this.documentParams.set(k, v);
    this.documentEntityProps.clear();
    for (const [id, props] of Object.entries(snapshot.documentEntityProps ?? snapshot.entityProps)) this.documentEntityProps.set(id, new Map(Object.entries(props)));
    this.assetSlots.clear();
    for (const slot of snapshot.assetSlots ?? this.document!.assetSlots ?? []) this.assetSlots.set(slot.slotId, slot);
    this.pendingRestartAssetSlots.clear();
    for (const slot of snapshot.pendingRestartAssetSlots ?? []) this.pendingRestartAssetSlots.set(slot.slotId, slot);
    this.undoStack.splice(0, this.undoStack.length, ...snapshot.undoStack ?? []);
    this.redoStack.splice(0, this.redoStack.length, ...snapshot.redoStack ?? []);
    this.moduleStates.clear();
    for (const [id, state] of states) this.moduleStates.set(id, state);
  }

  restart(options?: { readonly seed?: number }): RuntimeSessionSnapshot {
    this.assertLoaded();
    if (this.busy) throw new Error("Cannot restart during a runtime callback");
    const candidates = new Map(this.modules);
    for (const [id, module] of this.pendingRestartModules) candidates.set(id, module);
    const nextRegistry = this.prepareParameterRegistry([...candidates.values()]);
    const changesModules = this.pendingRestartModules.size > 0;
    if (typeof options?.seed === "number" && Number.isSafeInteger(options.seed)) {
      this.seed = options.seed;
    }

    // Flush queued next_restart parameter & entity overrides into active runtime!
    for (const [k, v] of this.pendingRestartParams) {
      this.activeParams.set(k, v);
      if (k === "artRecipeId" && typeof v === "string") {
        this.artRecipe = coerceBoundArtRecipe(v);
      }
    }
    this.pendingRestartParams.clear();

    for (const [eid, pendingMap] of this.pendingRestartEntities) {
      const activeMap =
        this.activeEntityProps.get(eid) ?? new Map<string, RuntimeEditablePropValue>();
      for (const [k, v] of pendingMap) {
        activeMap.set(k, v);
      }
      this.activeEntityProps.set(eid, activeMap);
    }
    this.pendingRestartEntities.clear();

    // Activate any pending restart behavior module candidates!
    for (const [modId, candidate] of this.pendingRestartModules) {
      if (!this.modules.has(modId)) {
        this.moduleOrder.push(modId);
      }
      this.modules.set(modId, candidate);
      for (const spec of candidate.contract.declaredParameters) {
        this.paramSpecs.set(spec.key, spec);
        if (!this.activeParams.has(spec.key)) {
          this.activeParams.set(spec.key, spec.defaultValue);
          this.documentParams.set(spec.key, spec.defaultValue);
        }
      }
    }
    this.pendingRestartModules.clear();
    this.commitParameterRegistry(nextRegistry);
    if (changesModules) this.documentRevision += 1;
    for (const [id, slot] of this.pendingRestartAssetSlots) this.assetSlots.set(id, slot);
    this.pendingRestartAssetSlots.clear();

    this.tick = 0;
    this.elapsedSec = 0;
    this.activeRuntimeRevision = this.documentRevision;
    this.rng.reset(this.seed);
    this.input.reset();
    this.effects.reset();

    const initCtx = this.createInitContext();
    this.moduleStates.clear();
    for (const modId of this.moduleOrder) {
      const mod = this.modules.get(modId)!;
      this.moduleStates.set(modId, deepCloneJson(this.callSimulation(() => mod.init(initCtx, deepCloneJson(this.document!)))));
    }

    return this.snapshot();
  }

  // --- Bookmarks & Headless Pure-Simulation Replay (A/B Feel Comparison) ---

  createBookmark(
    milestone: RuntimeReplayMilestoneKind,
    label: string = milestone,
    bookmarkId?: string,
  ): RuntimeReplayBookmark {
    const bookmark = this.captureBookmark(milestone, label, bookmarkId);
    this.bookmarks.set(bookmark.bookmarkId, deepCloneJson(bookmark));
    return bookmark;
  }

  captureBookmark(
    milestone: RuntimeReplayMilestoneKind,
    label: string = milestone,
    bookmarkId?: string,
  ): RuntimeReplayBookmark {
    const snap = this.snapshot();
    const id = bookmarkId ?? `bm-${milestone}-t${snap.tick}`;
    const bookmark: RuntimeReplayBookmark = {
      schemaVersion: 1,
      bookmarkId: id,
      label,
      milestone,
      seed: snap.seed,
      rngState: snap.rngState,
      tick: snap.tick,
      elapsedSec: snap.elapsedSec,
      documentRevision: snap.documentRevision,
      ...(snap.artRecipeId ? { artRecipeId: snap.artRecipeId } : {}),
      paramValues: deepCloneJson(snap.paramValues),
      entityProps: deepCloneJson(snap.entityProps),
      moduleSnapshots: deepCloneJson(snap.moduleSnapshots),
      sessionSnapshot: deepCloneJson(snap),
    };
    return deepCloneJson(bookmark);
  }

  getBookmark(bookmarkId: string): RuntimeReplayBookmark | undefined {
    const bm = this.bookmarks.get(bookmarkId);
    return bm ? deepCloneJson(bm) : undefined;
  }

  /**
   * Pure simulation deterministic replay from a fixed `ReplayBookmark` + `InputActionTrace`.
   * Zero wall-clock waiting, zero DOM/renderer work, and NEVER mutates the live session state!
   * Supports parameter / entity / ArtRecipe overrides for exact A/B feel comparison.
   */
  replayFromBookmark(
    bookmark: RuntimeReplayBookmark,
    actionTrace: RuntimeInputActionTrace,
    options: RuntimeReplayOptions = {},
  ): RuntimeReplayResult {
    this.assertLoaded();
    if (!Number.isSafeInteger(actionTrace.totalTicks) || actionTrace.totalTicks < 0 || actionTrace.totalTicks > 100_000 ||
        actionTrace.events.length > 20_000 || !Number.isFinite(actionTrace.fixedDt) || actionTrace.fixedDt <= 0 || actionTrace.fixedDt > 0.1 || actionTrace.seed !== bookmark.seed) throw new Error("Invalid replay trace or seed mismatch");
    if (!this.getVerificationPolicy().allowDeterministicReplay) throw new Error("opaque_unknown modules cannot be deterministically replayed");

    const twin = this.forkFromBookmark(bookmark);

    if (options.artRecipeId) {
      const outcome = twin.applyEditCommand({
        operationId: "replay-art-override",
        projectSessionEpoch: this.projectSessionEpoch,
        expectedDocumentRevision: twin.getDocumentRevision(),
        target: { kind: "param", key: "artRecipeId" },
        patch: { artRecipeId: options.artRecipeId },
        applyPolicy: "live",
        source: "inspector",
      });
      if (!outcome.ack.ok && outcome.result.rejectionCode !== "NO_OP") throw new Error(outcome.result.reason);
    }
    if (options.paramOverrides && Object.keys(options.paramOverrides).length > 0) {
      const outcome = twin.applyEditCommand({
        operationId: "replay-param-override",
        projectSessionEpoch: this.projectSessionEpoch,
        expectedDocumentRevision: twin.getDocumentRevision(),
        target: { kind: "param" },
        patch: options.paramOverrides,
        applyPolicy: "live",
        source: "slider",
      });
      if (!outcome.ack.ok && outcome.result.rejectionCode !== "NO_OP") throw new Error(outcome.result.reason);
      if (outcome.result.applyPolicy === "next_restart") throw new Error("Replay override requires restart; capture a new bookmark after restart");
    }
    if (options.entityPropOverrides) {
      for (const [entityId, patch] of Object.entries(options.entityPropOverrides)) {
        if (Object.keys(patch).length === 0) continue;
        const outcome = twin.applyEditCommand({
          operationId: `replay-entity-${entityId}`,
          projectSessionEpoch: this.projectSessionEpoch,
          expectedDocumentRevision: twin.getDocumentRevision(),
          target: { kind: "entity_prop", entityId },
          patch,
          applyPolicy: "live",
          source: "inspector",
        });
        if (!outcome.ack.ok && outcome.result.rejectionCode !== "NO_OP") throw new Error(outcome.result.reason);
        if (outcome.result.applyPolicy === "next_restart") throw new Error("Replay entity override requires restart");
      }
    }

    // Group trace events by relative tick offset (or absolute tick >= bookmark.tick)
    const eventsByStep = new Map<number, RuntimeInputActionFrameEvent[]>();
    for (const ev of actionTrace.events) {
      // Traces use absolute session ticks, including recordings started mid-run.
      const stepIdx = ev.tick - bookmark.tick;
      if (stepIdx < 1 || stepIdx > actionTrace.totalTicks) continue;
      const bucket = eventsByStep.get(stepIdx) ?? [];
      bucket.push(ev);
      eventsByStep.set(stepIdx, bucket);
    }

    const collectedEvents: RuntimeSimulationEvent[] = [];
    const dt = actionTrace.fixedDt > 0 ? actionTrace.fixedDt : this.fixedDt;
    for (let i = 1; i <= actionTrace.totalTicks; i++) {
      const stepRes = twin.step(eventsByStep.get(i) ?? [], dt);
      for (const ev of stepRes.events) {
        collectedEvents.push(ev);
      }
    }

    const result: RuntimeReplayResult = {
      bookmarkId: bookmark.bookmarkId,
      startTick: bookmark.tick,
      finalTick: twin.getTick(),
      elapsedSec: Number((twin.snapshot().elapsedSec - bookmark.elapsedSec).toFixed(6)),
      events: collectedEvents,
      finalSnapshot: twin.snapshot(),
      diagnostics: twin.getDiagnostics(),
    };
    options.inspectFinalSession?.(twin);
    return result;
  }

  /** Fork a trusted bookmark without changing the live document, playhead or edit history. */
  forkFromBookmark(bookmark: RuntimeReplayBookmark): RuntimeSession {
    this.assertLoaded();
    const twin = new RuntimeSession({ projectSessionEpoch: this.projectSessionEpoch });
    const loadedModules = this.moduleOrder.map((id) => this.modules.get(id)!);
    // Initialize registries without invoking module init, which can own presentation resources.
    const registryModules = loadedModules.map((mod) => ({ ...mod, init: () => mod.restore(deepCloneJson(bookmark.moduleSnapshots[mod.contract.id]!)) }));
    twin.load({ ...this.document!, paramValues: {}, behaviorModules: [], bookmarks: [] }, registryModules);
    for (const mod of loadedModules) twin.modules.set(mod.contract.id, mod);
    for (const [id, mod] of this.pendingRestartModules) twin.pendingRestartModules.set(id, mod);
    twin.restoreCheckpoint(bookmark.sessionSnapshot ?? {
      ...twin.snapshot(),
      tick: bookmark.tick,
      elapsedSec: bookmark.elapsedSec,
      seed: bookmark.seed,
      rngState: bookmark.rngState,
      documentRevision: bookmark.documentRevision,
      activeRuntimeRevision: bookmark.documentRevision,
      ...(bookmark.artRecipeId ? { artRecipeId: bookmark.artRecipeId } : {}),
      paramValues: bookmark.paramValues,
      entityProps: bookmark.entityProps,
      documentParams: bookmark.paramValues,
      documentEntityProps: bookmark.entityProps,
      moduleSnapshots: bookmark.moduleSnapshots,
    }, true);
    return twin;
  }

  // --- Structured Feel & Runtime Diagnostics ---

  getDiagnostics(): RuntimeFeelDiagnostics {
    const policy = this.getVerificationPolicy();
    const moduleMetrics: Record<string, Record<string, number | string | boolean>> = Object.create(null);
    for (const modId of this.moduleOrder) {
      const mod = this.modules.get(modId)!;
      if (!mod.getDiagnostics) continue;
      const raw = mod.getDiagnostics(deepCloneJson(this.moduleStates.get(modId)));
      const clean: Record<string, number | string | boolean> = Object.create(null);
      for (const [k, v] of Object.entries(raw)) {
        if (typeof v === "boolean" || typeof v === "string") {
          clean[k] = v;
        } else if (typeof v === "number" && Number.isFinite(v)) {
          clean[k] = v;
        }
      }
      moduleMetrics[modId] = clean;
    }

    let pendingRestartEdits = this.pendingRestartParams.size + this.pendingRestartAssetSlots.size;
    for (const map of this.pendingRestartEntities.values()) {
      pendingRestartEdits += map.size;
    }

    return {
      tick: this.tick,
      elapsedSec: this.elapsedSec,
      capabilityMode: policy.capabilityMode,
      verificationCoverage: policy.verificationCoverage,
      verificationPolicy: policy,
      inputToEventLatencyTicks: this.effects.getLatencySummary(),
      mispressCount: this.effects.getMispressCount(),
      bufferedInputHits: this.input.getBufferedInputHits(),
      pendingRestartEdits,
      pendingRestartModules: [...this.pendingRestartModules.keys()],
      eventCounts: this.effects.getEventCounts(),
      moduleMetrics,
    };
  }
}

export function createRuntimeSession(options?: RuntimeSessionOptions): RuntimeSession {
  return new RuntimeSession(options);
}

/**
 * Pure comparator for A/B feel replays run from the exact same `ReplayBookmark` + `InputActionTrace`.
 */
export function compareFeelReplays(
  baseline: RuntimeReplayResult,
  variant: RuntimeReplayResult,
): FeelReplayComparison {
  const metricDeltas: Record<string, Record<string, number>> = Object.create(null);
  const moduleIds = new Set([
    ...Object.keys(baseline.diagnostics.moduleMetrics),
    ...Object.keys(variant.diagnostics.moduleMetrics),
  ]);
  for (const modId of moduleIds) {
    const bMetrics = baseline.diagnostics.moduleMetrics[modId] ?? {};
    const vMetrics = variant.diagnostics.moduleMetrics[modId] ?? {};
    const deltas: Record<string, number> = Object.create(null);
    const keys = new Set([...Object.keys(bMetrics), ...Object.keys(vMetrics)]);
    for (const key of keys) {
      const bv = bMetrics[key];
      const vv = vMetrics[key];
      if (typeof bv === "number" && typeof vv === "number") {
        deltas[key] = Number((vv - bv).toFixed(6));
      }
    }
    if (Object.keys(deltas).length > 0) {
      metricDeltas[modId] = deltas;
    }
  }

  const eventCountDeltas: Record<string, number> = Object.create(null);
  const eventKinds = new Set([
    ...Object.keys(baseline.diagnostics.eventCounts),
    ...Object.keys(variant.diagnostics.eventCounts),
  ]);
  for (const kind of eventKinds) {
    eventCountDeltas[kind] =
      (variant.diagnostics.eventCounts[kind] ?? 0) - (baseline.diagnostics.eventCounts[kind] ?? 0);
  }

  return {
    baselineTick: baseline.finalTick,
    variantTick: variant.finalTick,
    latencyMeanDelta: Number(
      (
        variant.diagnostics.inputToEventLatencyTicks.mean -
        baseline.diagnostics.inputToEventLatencyTicks.mean
      ).toFixed(4),
    ),
    mispressDelta: variant.diagnostics.mispressCount - baseline.diagnostics.mispressCount,
    bufferedHitDelta:
      variant.diagnostics.bufferedInputHits - baseline.diagnostics.bufferedInputHits,
    metricDeltas,
    eventCountDeltas,
  };
}

// --- Explicit `opaque_unknown` Legacy Escape-Hatch Adapter (ADR-003) ---

export interface LegacyHookModuleOptions {
  readonly id?: string;
  readonly version?: string;
  readonly reason?: string;
  readonly onReset?: (seed: number) => void;
  readonly onFixedStep?: (dt: number, elapsedSec: number, tick: number) => void;
  readonly onFrame?: (interpolation: number, viewContext: RuntimeViewContext) => void;
  readonly getMetrics?: () => Readonly<Record<string, number | string | boolean>>;
}

interface LegacyHookState {
  readonly tick: number;
  readonly elapsedSec: number;
  readonly seed: number;
}

/**
 * Wraps an arbitrary imperative / legacy hook game as an explicit `opaque_unknown` module.
 * Forces conservative restart & full validation — never pretends to be a controlled module.
 */
export function createLegacyHookBehaviorModule(
  options: LegacyHookModuleOptions,
): RuntimeBehaviorModule<LegacyHookState> {
  const id = options.id?.trim() || "legacy-imperative-hook";
  return markOpaqueRuntimeModule({
    contract: {
      id,
      version: options.version ?? "1.0.0-legacy",
      stateSchemaVersion: 1,
      capabilityMode: "opaque_unknown",
      declaredCapabilities: ["legacy.imperative_hooks"],
      declaredEditableProps: [],
      declaredParameters: [],
      unsupportedCapabilities: ["tick_boundary_hot_swap", "deterministic_replay", "incremental_validation"],
      conservativeReason:
        options.reason ??
        "Legacy imperative game hook manages opaque external state; conservative restart and full validation required.",
    },
    init(ctx) {
      options.onReset?.(ctx.seed);
      return { tick: 0, elapsedSec: 0, seed: ctx.seed };
    },
    step(state, _actions, fixedDt) {
      const nextTick = state.tick + 1;
      const nextElapsed = Number((state.elapsedSec + fixedDt).toFixed(6));
      options.onFixedStep?.(fixedDt, nextElapsed, nextTick);
      return {
        state: { ...state, tick: nextTick, elapsedSec: nextElapsed },
        events: [],
      };
    },
    snapshot(state) {
      return {
        moduleId: id,
        schemaVersion: 1,
        tick: state.tick,
        data: { ...state },
      };
    },
    restore(snap) {
      const d = (snap.data ?? {}) as Partial<LegacyHookState>;
      return {
        tick: typeof d.tick === "number" ? d.tick : snap.tick,
        elapsedSec: typeof d.elapsedSec === "number" ? d.elapsedSec : 0,
        seed: typeof d.seed === "number" ? d.seed : 42,
      };
    },
    migrate() {
      return {
        kind: "restart_required",
        reason: "opaque_unknown legacy hook cannot safely hot-migrate state; restart required.",
      };
    },
    present(_readonlyState, interpolation, viewContext) {
      options.onFrame?.(interpolation, viewContext);
    },
    getDiagnostics() {
      return options.getMetrics?.() ?? {};
    },
  });
}
