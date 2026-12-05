import type {
  RuntimeBehaviorModule,
  RuntimeBehaviorStepOutput,
  RuntimeDeclaredParameterSpec,
  RuntimeMigrationResult,
  RuntimeSimulationEvent,
  RuntimeVersionedModuleState,
  RuntimeViewContext,
} from "../../runtime-session.js";

export type MechanismNodeKind = "gear" | "switch" | "relay" | "lock";

export interface MechanismJamCondition {
  readonly otherNodeId: string;
  readonly whenThisStep: number;
  readonly whenOtherStep: number;
  readonly reason?: string;
}

export interface MechanismNodeDef {
  readonly id: string;
  readonly label: string;
  readonly kind: MechanismNodeKind;
  readonly initialStep: number;
  readonly targetStep: number;
  readonly detentCount?: number;
  readonly jamCondition?: MechanismJamCondition;
  readonly pos2D?: readonly [number, number];
  readonly pos3D?: readonly [number, number, number];
}

export interface MechanismEdgeDef {
  readonly from: string;
  readonly to: string;
  readonly stepDelta: number;
  readonly requiresFromStep?: number;
}

export const MECHANISM_GRAPH_PARAMETERS: readonly RuntimeDeclaredParameterSpec[] = [
  {
    key: "detentSteps",
    label: "齿轮分度齿数",
    ownerComponent: "mechanism-graph",
    type: "number",
    unit: "steps",
    min: 4,
    max: 12,
    step: 1,
    defaultValue: 4,
    applyPolicy: "next_restart",
    dependencyDomains: ["puzzle_logic", "simulation"],
    impactScope: "declared_param",
  },
  {
    key: "cascadeCooldownTicks",
    label: "连锁棘轮冷却帧",
    ownerComponent: "mechanism-graph",
    type: "number",
    unit: "ticks",
    min: 0,
    max: 12,
    step: 1,
    defaultValue: 3,
    applyPolicy: "live",
    dependencyDomains: ["puzzle_logic", "input", "effects"],
    impactScope: "declared_param",
  },
  {
    key: "jamPenaltyEnabled",
    label: "启用卡死互锁检测",
    ownerComponent: "mechanism-graph",
    type: "boolean",
    defaultValue: true,
    applyPolicy: "live",
    dependencyDomains: ["puzzle_logic", "audio"],
    impactScope: "declared_param",
  },
  {
    key: "hintGlowEnabled",
    label: "启用对齐提示微光",
    ownerComponent: "mechanism-graph",
    type: "boolean",
    defaultValue: true,
    applyPolicy: "live",
    dependencyDomains: ["ui", "material"],
    impactScope: "declared_param",
  },
];

export interface MechanismUndoSnapshot {
  readonly steps: Readonly<Record<string, number>>;
  readonly selectedIndex: number;
  readonly jammed: boolean;
  readonly jammedNodeIds: readonly string[];
}

export interface MechanismGraphState {
  readonly tick: number;
  readonly detentSteps: number;
  readonly steps: Readonly<Record<string, number>>;
  readonly selectedIndex: number;
  readonly cooldownTicksRemaining: number;
  readonly jammed: boolean;
  readonly jammedNodeIds: readonly string[];
  readonly solved: boolean;
  readonly moveCount: number;
  readonly chainPropagations: number;
  readonly jamCount: number;
  readonly undoCount: number;
  readonly recoveryCount: number;
  readonly lastErrorTick: number | null;
  readonly lastRecoveryDurationTicks: number;
  readonly undoHistory: readonly MechanismUndoSnapshot[];
  readonly hintGlowEnabled?: boolean;
}

export interface MechanismGraphCapabilityOptions {
  readonly moduleId?: string;
  readonly nodes: readonly MechanismNodeDef[];
  readonly edges: readonly MechanismEdgeDef[];
  readonly onPresent?: (state: Readonly<MechanismGraphState>, view: RuntimeViewContext) => void;
}

function wrapMod(value: number, mod: number): number {
  const m = Math.max(2, Math.floor(mod));
  return ((value % m) + m) % m;
}

export interface Mechanism3DTransformProjection {
  readonly nodeId: string;
  readonly kind: MechanismNodeKind;
  readonly position: readonly [number, number, number];
  readonly rotationRad: number;
  readonly aligned: boolean;
  readonly jammed: boolean;
  readonly selected: boolean;
  readonly highlightGlow: number;
}

export interface Mechanism2DBoardProjection {
  readonly nodeId: string;
  readonly label: string;
  readonly kind: MechanismNodeKind;
  readonly x: number;
  readonly y: number;
  readonly step: number;
  readonly targetStep: number;
  readonly angleDeg: number;
  readonly aligned: boolean;
  readonly jammed: boolean;
  readonly selected: boolean;
}

/**
 * Engine-agnostic 3D transform projection (drives Three.js clockwork diorama meshes).
 */
export function projectMechanism3DTransforms(
  nodes: readonly MechanismNodeDef[],
  state: Readonly<MechanismGraphState>,
  hintGlowEnabled = state.hintGlowEnabled ?? true,
): Mechanism3DTransformProjection[] {
  const jammedSet = new Set(state.jammedNodeIds);
  return nodes.map((node, idx) => {
    const detents = node.detentCount ?? state.detentSteps;
    const cur = state.steps[node.id] ?? node.initialStep;
    const aligned = cur === wrapMod(node.targetStep, detents);
    const jammed = jammedSet.has(node.id);
    const selected = idx === state.selectedIndex;
    const pos: readonly [number, number, number] = node.pos3D ?? [
      (idx - (nodes.length - 1) / 2) * 1.6,
      0.4,
      0,
    ];
    return {
      nodeId: node.id,
      kind: node.kind,
      position: pos,
      rotationRad: (cur / detents) * Math.PI * 2,
      aligned,
      jammed,
      selected,
      highlightGlow: jammed ? 1.0 : !hintGlowEnabled ? 0 : aligned ? 0.65 : selected ? 0.45 : 0,
    };
  });
}

/**
 * Engine-agnostic 2D board projection (drives Phaser 2D / Canvas / SVG puzzle boards).
 */
export function projectPuzzleBoard2D(
  nodes: readonly MechanismNodeDef[],
  state: Readonly<MechanismGraphState>,
): Mechanism2DBoardProjection[] {
  const jammedSet = new Set(state.jammedNodeIds);
  return nodes.map((node, idx) => {
    const detents = node.detentCount ?? state.detentSteps;
    const cur = state.steps[node.id] ?? node.initialStep;
    const target = wrapMod(node.targetStep, detents);
    const pos2D = node.pos2D ?? [(idx + 1) / (nodes.length + 1), 0.5];
    return {
      nodeId: node.id,
      label: node.label,
      kind: node.kind,
      x: pos2D[0],
      y: pos2D[1],
      step: cur,
      targetStep: target,
      angleDeg: Number(((cur / detents) * 360).toFixed(2)),
      aligned: cur === target,
      jammed: jammedSet.has(node.id),
      selected: idx === state.selectedIndex,
    };
  });
}

/**
 * Engine-agnostic pure deterministic coupled mechanism graph capability (gears, switches, relays, locks).
 * Supports cascading propagation, input buffering over mechanical cooldowns, deliberate jam error feedback,
 * 1-step undo/recovery, and deterministic replay metrics. Zero Three.js/DOM dependencies.
 */
export function createMechanismGraphCapability(
  options: MechanismGraphCapabilityOptions,
): {
  readonly module: RuntimeBehaviorModule<MechanismGraphState>;
  readonly nodes: readonly MechanismNodeDef[];
  readonly edges: readonly MechanismEdgeDef[];
  readonly computeAlignedRatio: (state: Readonly<MechanismGraphState>) => number;
} {
  options = { ...options };
  const moduleId = options.moduleId?.trim() || "cap.rule-puzzle.mechanism-graph";
  const nodes = structuredClone(options.nodes);
  const edges = structuredClone(options.edges);
  const seenIds = new Set<string>();
  for (const node of nodes) {
    if (!node.id || ["__proto__", "constructor", "prototype"].includes(node.id) || seenIds.has(node.id) ||
        !Number.isInteger(node.initialStep) || !Number.isInteger(node.targetStep) ||
        (node.detentCount !== undefined && (!Number.isInteger(node.detentCount) || node.detentCount < 2))) throw new Error("Invalid mechanism node");
    seenIds.add(node.id);
  }
  for (const edge of edges) if (!seenIds.has(edge.from) || !seenIds.has(edge.to) || !Number.isInteger(edge.stepDelta)) throw new Error("Invalid mechanism edge");
  const nodeById = new Map(nodes.map((n) => [n.id, n]));

  const computeAlignedRatio = (state: Readonly<MechanismGraphState>): number => {
    if (nodes.length === 0) return 1;
    let aligned = 0;
    for (const node of nodes) {
      const detents = node.detentCount ?? state.detentSteps;
      const cur = state.steps[node.id] ?? 0;
      if (cur === wrapMod(node.targetStep, detents)) aligned += 1;
    }
    return Number((aligned / nodes.length).toFixed(4));
  };

  const evaluateJams = (
    steps: Readonly<Record<string, number>>,
    detentSteps: number,
    jamEnabled: boolean,
  ): string[] => {
    if (!jamEnabled) return [];
    const jammed: string[] = [];
    for (const node of nodes) {
      const cond = node.jamCondition;
      if (!cond) continue;
      const other = nodeById.get(cond.otherNodeId);
      if (!other) continue;
      const curThis = steps[node.id] ?? 0;
      const curOther = steps[other.id] ?? 0;
      const dThis = node.detentCount ?? detentSteps;
      const dOther = other.detentCount ?? detentSteps;
      if (
        curThis === wrapMod(cond.whenThisStep, dThis) &&
        curOther === wrapMod(cond.whenOtherStep, dOther)
      ) {
        jammed.push(node.id);
      }
    }
    return jammed;
  };

  const actuateNode = (
    nodeId: string,
    deltaDir: number,
    steps: Record<string, number>,
    detentSteps: number,
  ): { readonly propagations: number; readonly touched: string[] } => {
    const root = nodeById.get(nodeId);
    if (!root) return { propagations: 0, touched: [] };
    const rootDetents = root.detentCount ?? detentSteps;
    steps[root.id] = wrapMod((steps[root.id] ?? 0) + deltaDir, rootDetents);

    const touched = [root.id];
    let propagations = 0;
    const queue: Array<{ readonly id: string; readonly dir: number; readonly depth: number }> = [
      { id: root.id, dir: deltaDir, depth: 0 },
    ];
    const visitedInPulse = new Set<string>([root.id]);

    while (queue.length > 0) {
      const cur = queue.shift()!;
      for (const edge of edges) {
        if (edge.from !== cur.id) continue;
        if (edge.requiresFromStep !== undefined) {
          const fromNode = nodeById.get(edge.from);
          const fromDetents = fromNode?.detentCount ?? detentSteps;
          if (steps[edge.from] !== wrapMod(edge.requiresFromStep, fromDetents)) continue;
        }
        const target = nodeById.get(edge.to);
        if (!target || visitedInPulse.has(target.id)) continue;
        visitedInPulse.add(target.id);
        const targetDetents = target.detentCount ?? detentSteps;
        const delta = edge.stepDelta * (cur.dir >= 0 ? 1 : -1);
        steps[target.id] = wrapMod((steps[target.id] ?? 0) + delta, targetDetents);
        touched.push(target.id);
        propagations += 1;
        queue.push({ id: target.id, dir: delta >= 0 ? 1 : -1, depth: cur.depth + 1 });
      }
    }
    return { propagations, touched };
  };

  const module: RuntimeBehaviorModule<MechanismGraphState> = {
    contract: {
      id: moduleId,
      version: "1.0.0",
      stateSchemaVersion: 1,
      capabilityMode: "controlled",
      declaredCapabilities: [
        "puzzle.mechanism_graph",
        "puzzle.chain_propagation",
        "puzzle.error_recovery_undo",
        "puzzle.engine_agnostic",
      ],
      declaredEditableProps: [],
      declaredParameters: MECHANISM_GRAPH_PARAMETERS,
    },

    init(ctx) {
      const rawDetents = ctx.getParam("detentSteps");
      const detentSteps =
        typeof rawDetents === "number" ? Math.max(4, Math.min(12, Math.round(rawDetents))) : 4;
      const steps: Record<string, number> = {};
      for (const node of nodes) {
        steps[node.id] = wrapMod(node.initialStep, node.detentCount ?? detentSteps);
      }
      const jammedNodeIds = evaluateJams(steps, detentSteps, ctx.getParam("jamPenaltyEnabled") !== false);
      const initialState: MechanismGraphState = {
        tick: 0,
        detentSteps,
        steps,
        selectedIndex: 0,
        cooldownTicksRemaining: 0,
        jammed: jammedNodeIds.length > 0,
        jammedNodeIds,
        solved: false,
        moveCount: 0,
        chainPropagations: 0,
        jamCount: 0,
        undoCount: 0,
        recoveryCount: 0,
        lastErrorTick: null,
        lastRecoveryDurationTicks: 0,
        undoHistory: [],
        hintGlowEnabled: ctx.getParam("hintGlowEnabled") !== false,
      };
      return {
        ...initialState,
        solved: !initialState.jammed && computeAlignedRatio(initialState) === 1,
      };
    },

    step(state, actions, _fixedDt, ctx): RuntimeBehaviorStepOutput<MechanismGraphState> {
      const cooldownCfg = Math.max(
        0,
        Math.round((ctx.getParam("cascadeCooldownTicks") as number | undefined) ?? 3),
      );
      const jamEnabled = ctx.getParam("jamPenaltyEnabled") !== false;

      let steps = { ...state.steps };
      let selectedIndex = state.selectedIndex;
      let cooldownTicksRemaining = Math.max(0, state.cooldownTicksRemaining - 1);
      let jammedNodeIds = evaluateJams(steps, state.detentSteps, jamEnabled);
      let jammed = jammedNodeIds.length > 0;
      let solved = state.solved;
      let moveCount = state.moveCount;
      let chainPropagations = state.chainPropagations;
      let jamCount = state.jamCount;
      let undoCount = state.undoCount;
      let recoveryCount = state.recoveryCount;
      let lastErrorTick = state.lastErrorTick;
      let lastRecoveryDurationTicks = state.lastRecoveryDurationTicks;
      const undoHistory = [...state.undoHistory];
      const events: RuntimeSimulationEvent[] = [];

      // Process selection & undo actions immediately (never blocked by mechanical cooldown!)
      let requestedActuation: { readonly nodeId: string; readonly dir: number } | null = null;
      for (const ev of actions) {
        if (ev.actionId === "select_next" && (ev.pressed || ev.value > 0) && nodes.length > 0) {
          selectedIndex = (selectedIndex + 1) % nodes.length;
        } else if (ev.actionId === "select_prev" && (ev.pressed || ev.value > 0) && nodes.length > 0) {
          selectedIndex = (selectedIndex - 1 + nodes.length) % nodes.length;
        } else if (ev.actionId === "undo_move" && (ev.pressed || ev.value > 0) && ctx.getParam("allowUndoRecovery") !== false) {
          const prev = undoHistory.pop();
          if (prev) {
            const wasJammed = jammed;
            steps = { ...prev.steps };
            selectedIndex = prev.selectedIndex;
            jammed = prev.jammed;
            jammedNodeIds = [...prev.jammedNodeIds];
            cooldownTicksRemaining = 0;
            solved = !jammed && computeAlignedRatio({ ...state, steps, jammed }) === 1;
            undoCount += 1;
            events.push({
              kind: "mechanism_undo",
              tick: ctx.tick,
              sourceModuleId: moduleId,
              channel: "audio",
            });
            if (wasJammed && !jammed) {
              recoveryCount += 1;
              if (lastErrorTick !== null) {
                lastRecoveryDurationTicks = Math.max(0, ctx.tick - lastErrorTick);
                lastErrorTick = null;
              }
              events.push({
                kind: "mechanism_error_recovered",
                tick: ctx.tick,
                sourceModuleId: moduleId,
                channel: "milestone",
                payload: { recoveryDurationTicks: lastRecoveryDurationTicks },
              });
            }
          } else {
            ctx.recordMispress("undo_on_empty_history");
          }
        } else if (ev.actionId.startsWith("actuate:") && (ev.pressed || ev.value !== 0)) {
          const targetId = ev.actionId.slice("actuate:".length);
          requestedActuation = { nodeId: targetId, dir: ev.value < 0 ? -1 : 1 };
        } else if (ev.actionId === "actuate_primary" && (ev.pressed || ev.value !== 0)) {
          const selected = nodes[selectedIndex];
          if (selected) {
            requestedActuation = { nodeId: selected.id, dir: ev.value < 0 ? -1 : 1 };
          }
        }
      }

      // If no fresh actuation arrived on this tick, consume a buffered actuation once cooldown clears!
      if (!requestedActuation && cooldownTicksRemaining === 0 && ctx.hasBufferedAction("actuate_primary")) {
        const buffered = ctx.consumeBufferedAction("actuate_primary");
        const selected = nodes[selectedIndex];
        if (buffered && selected) {
          requestedActuation = { nodeId: selected.id, dir: buffered.value < 0 ? -1 : 1 };
        }
      }
      if (!requestedActuation && cooldownTicksRemaining === 0) {
        for (const node of nodes) {
          const actionKey = `actuate:${node.id}`;
          if (ctx.hasBufferedAction(actionKey)) {
            const buffered = ctx.consumeBufferedAction(actionKey);
            if (buffered) {
              requestedActuation = { nodeId: node.id, dir: buffered.value < 0 ? -1 : 1 };
              break;
            }
          }
        }
      }

      if (requestedActuation && !nodeById.has(requestedActuation.nodeId)) {
        ctx.recordMispress("unknown_mechanism_node");
        requestedActuation = null;
      }
      const moveBudget = ctx.getParam("moveBudget");
      if (requestedActuation && typeof moveBudget === "number" && moveCount >= moveBudget) {
        ctx.consumeBufferedAction("actuate_primary");
        ctx.consumeBufferedAction(`actuate:${requestedActuation.nodeId}`);
        ctx.recordMispress("move_budget_exhausted");
        events.push({ kind: "mechanism_move_budget_exhausted", tick: ctx.tick, sourceModuleId: moduleId, channel: "error" });
        requestedActuation = null;
      }
      if (requestedActuation) {
        if (jammed) {
          // Attempting to turn a jammed mechanism gives crisp error feedback instead of silently breaking!
          ctx.recordMispress("actuate_while_jammed");
          events.push({
            kind: "mechanism_jammed_blocked",
            tick: ctx.tick,
            sourceModuleId: moduleId,
            entityId: requestedActuation.nodeId,
            channel: "error",
            payload: { jammedNodeIds },
          });
        } else if (cooldownTicksRemaining === 0) {
          // Consume any redundant buffer copy matching this immediate tick so it won't double-fire!
          ctx.consumeBufferedAction("actuate_primary");
          ctx.consumeBufferedAction(`actuate:${requestedActuation.nodeId}`);

          undoHistory.push({
            steps: { ...steps },
            selectedIndex,
            jammed,
            jammedNodeIds: [...jammedNodeIds],
          });
          if (undoHistory.length > 32) undoHistory.shift();

          const { propagations, touched } = actuateNode(
            requestedActuation.nodeId,
            requestedActuation.dir,
            steps,
            state.detentSteps,
          );
          moveCount += 1;
          chainPropagations += propagations;
          cooldownTicksRemaining = cooldownCfg;

          events.push({
            kind: "mechanism_actuated",
            tick: ctx.tick,
            sourceModuleId: moduleId,
            entityId: requestedActuation.nodeId,
            channel: "audio",
            payload: { touched, propagations },
          });

          jammedNodeIds = evaluateJams(steps, state.detentSteps, jamEnabled);
          jammed = jammedNodeIds.length > 0;
          if (jammed) {
            jamCount += 1;
            lastErrorTick = ctx.tick;
            ctx.recordMispress("mechanism_jammed");
            events.push({
              kind: "mechanism_jammed",
              tick: ctx.tick,
              sourceModuleId: moduleId,
              ...(jammedNodeIds[0] ? { entityId: jammedNodeIds[0] } : {}),
              channel: "error",
              intensity: 1,
              payload: { jammedNodeIds },
            });
          } else {
            const nextAligned = computeAlignedRatio({ ...state, steps, jammed });
            const wasSolved = solved;
            solved = nextAligned === 1;
            if (solved && !wasSolved) {
              solved = true;
              events.push({
                kind: "mechanism_solved",
                tick: ctx.tick,
                sourceModuleId: moduleId,
                channel: "milestone",
                intensity: 1,
                payload: { moveCount, chainPropagations },
              });
            }
          }
        }
      }

      const nextState: MechanismGraphState = {
        tick: ctx.tick,
        detentSteps: state.detentSteps,
        steps,
        selectedIndex,
        cooldownTicksRemaining,
        jammed,
        jammedNodeIds,
        solved,
        moveCount,
        chainPropagations,
        jamCount,
        undoCount,
        recoveryCount,
        lastErrorTick,
        lastRecoveryDurationTicks,
        undoHistory,
        hintGlowEnabled: ctx.getParam("hintGlowEnabled") !== false,
      };
      return { state: nextState, events };
    },

    snapshot(state): RuntimeVersionedModuleState {
      return {
        moduleId,
        schemaVersion: 1,
        tick: state.tick,
        data: structuredClone(state),
      };
    },

    restore(snap): MechanismGraphState {
      return structuredClone(snap.data) as MechanismGraphState;
    },

    migrate(oldState, oldSchemaVersion): RuntimeMigrationResult<MechanismGraphState> {
      if (oldSchemaVersion === 1) return this.restore(oldState);
      return { kind: "restart_required", reason: `Unsupported mechanism-graph schema ${oldSchemaVersion}` };
    },

    present(readonlyState, _interpolation, viewContext) {
      options.onPresent?.(readonlyState, viewContext);
    },

    getDiagnostics(state) {
      return {
        detentSteps: state.detentSteps,
        alignedRatio: computeAlignedRatio(state),
        moveCount: state.moveCount,
        chainPropagations: state.chainPropagations,
        jammed: state.jammed,
        jamCount: state.jamCount,
        undoCount: state.undoCount,
        recoveryCount: state.recoveryCount,
        lastRecoveryDurationTicks: state.lastRecoveryDurationTicks,
        solved: state.solved,
      };
    },
  };

  return {
    module,
    nodes: structuredClone(nodes),
    edges: structuredClone(edges),
    computeAlignedRatio,
  };
}
