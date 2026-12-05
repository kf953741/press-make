import type { CraftCameraStagerHandle } from "../../craft/camera-staging.js";
import type { CraftJuiceControllerHandle } from "../../craft/juice-synth.js";
import type {
  RuntimeBehaviorModule,
  RuntimeBehaviorStepOutput,
  RuntimeDeclaredParameterSpec,
  RuntimeMigrationResult,
  RuntimeSimulationEvent,
  RuntimeStepContext,
  RuntimeVersionedModuleState,
  RuntimeViewContext,
} from "../../runtime-session.js";
import { markOpaqueRuntimeModule } from "../../runtime-session.js";
import type { MechanismGraphState } from "./mechanism-graph.js";

export type PuzzleRunOutcome = "playing" | "jammed" | "cleared" | "failed";

export const TURN_TICK_PUZZLE_PARAMETERS: readonly RuntimeDeclaredParameterSpec[] = [
  {
    key: "moveBudget",
    label: "步数上限",
    ownerComponent: "turn-tick-puzzle",
    type: "number",
    unit: "moves",
    min: 3,
    max: 40,
    step: 1,
    defaultValue: 12,
    applyPolicy: "next_restart",
    dependencyDomains: ["puzzle_logic", "ui"],
    impactScope: "declared_param",
  },
  {
    key: "allowUndoRecovery",
    label: "允许一步撤销恢复",
    ownerComponent: "turn-tick-puzzle",
    type: "boolean",
    defaultValue: true,
    applyPolicy: "live",
    dependencyDomains: ["puzzle_logic", "input"],
    impactScope: "declared_param",
  },
  {
    key: "parMoves",
    label: "星级参考步数",
    ownerComponent: "turn-tick-puzzle",
    type: "number",
    unit: "moves",
    min: 1,
    max: 25,
    step: 1,
    defaultValue: 5,
    applyPolicy: "live",
    dependencyDomains: ["puzzle_logic", "ui"],
    impactScope: "declared_param",
  },
];

export interface TurnOrTickPuzzleState {
  readonly tick: number;
  readonly outcome: PuzzleRunOutcome;
  readonly moveBudget: number;
  readonly movesUsed: number;
  readonly movesRemaining: number;
  readonly starsEarned: 0 | 1 | 2 | 3;
  readonly errorRecoveries: number;
  readonly clearedAtTick: number | null;
}

export interface TurnOrTickPuzzleOptions {
  readonly moduleId?: string;
  readonly mechanismModuleId?: string;
  readonly mechanismStateProvider?: (ctx: RuntimeStepContext) => Readonly<MechanismGraphState>;
  /** Optional 3-shot camera stager automatically transitioned to `climax_result` on puzzle clear. */
  readonly cameraStager?: CraftCameraStagerHandle;
  /** Optional procedural juice synth triggered cleanly during present() on jam/clear transitions. */
  readonly juiceController?: CraftJuiceControllerHandle;
  readonly onPresent?: (state: Readonly<TurnOrTickPuzzleState>, view: RuntimeViewContext) => void;
}

/**
 * Engine-agnostic turn/tick puzzle session controller tracking move budget, outcome milestones,
 * error-recovery states, and par-star scoring cleanly decoupled from any renderer.
 */
export function createTurnOrTickPuzzleCapability(
  options: TurnOrTickPuzzleOptions,
): RuntimeBehaviorModule<TurnOrTickPuzzleState> {
  options = { ...options };
  const moduleId = options.moduleId?.trim() || "cap.rule-puzzle.turn-controller";
  const mechanismModuleId = options.mechanismModuleId?.trim() || "cap.rule-puzzle.mechanism-graph";
  let lastPresentedOutcome: PuzzleRunOutcome = "playing";

  const module: RuntimeBehaviorModule<TurnOrTickPuzzleState> = {
    contract: {
      id: moduleId,
      version: "1.0.0",
      stateSchemaVersion: 1,
      capabilityMode: options.mechanismStateProvider ? "opaque_unknown" : "controlled",
      declaredCapabilities: [
        "puzzle.turn_lifecycle",
        "puzzle.move_budget",
        "puzzle.milestone_scoring",
        "puzzle.engine_agnostic",
      ],
      declaredEditableProps: [],
      declaredParameters: TURN_TICK_PUZZLE_PARAMETERS,
    },

    init(ctx) {
      const budgetRaw = ctx.getParam("moveBudget");
      const moveBudget =
        typeof budgetRaw === "number" ? Math.max(3, Math.min(40, Math.round(budgetRaw))) : 12;
      return {
        tick: 0,
        outcome: "playing",
        moveBudget,
        movesUsed: 0,
        movesRemaining: moveBudget,
        starsEarned: 0,
        errorRecoveries: 0,
        clearedAtTick: null,
      };
    },

    step(state, _actions, _fixedDt, ctx): RuntimeBehaviorStepOutput<TurnOrTickPuzzleState> {
      const mech = options.mechanismStateProvider
        ? options.mechanismStateProvider(ctx)
        : ctx.getModuleState<MechanismGraphState>(mechanismModuleId);
      if (!mech) {
        return { state: { ...state, tick: ctx.tick }, events: [] };
      }
      const parMoves = Math.max(1, Math.round((ctx.getParam("parMoves") as number | undefined) ?? 5));
      const movesUsed = mech.moveCount;
      const movesRemaining = Math.max(0, state.moveBudget - movesUsed);
      const events: RuntimeSimulationEvent[] = [];

      let outcome: PuzzleRunOutcome = state.outcome;
      let starsEarned = state.starsEarned;
      let clearedAtTick = state.clearedAtTick;

      if (mech.solved && movesUsed <= state.moveBudget) {
        if (outcome !== "cleared") {
          outcome = "cleared";
          clearedAtTick = ctx.tick;
          starsEarned = movesUsed <= parMoves ? 3 : movesUsed <= parMoves + 2 ? 2 : 1;
          events.push({
            kind: "puzzle_cleared",
            tick: ctx.tick,
            sourceModuleId: moduleId,
            channel: "milestone",
            payload: { movesUsed, starsEarned, errorRecoveries: mech.recoveryCount },
          });
        }
      } else if (mech.jammed) {
        outcome = "jammed";
      } else if (movesRemaining <= 0) {
        if (outcome !== "failed") {
          outcome = "failed";
          events.push({
            kind: "puzzle_failed_out_of_moves",
            tick: ctx.tick,
            sourceModuleId: moduleId,
            channel: "milestone",
            payload: { moveBudget: state.moveBudget },
          });
        }
      } else {
        outcome = "playing";
      }

      return {
        state: {
          tick: ctx.tick,
          outcome,
          moveBudget: state.moveBudget,
          movesUsed,
          movesRemaining,
          starsEarned,
          errorRecoveries: mech.recoveryCount,
          clearedAtTick,
        },
        events,
      };
    },

    snapshot(state): RuntimeVersionedModuleState {
      return { moduleId, schemaVersion: 1, tick: state.tick, data: { ...state } };
    },

    restore(snap): TurnOrTickPuzzleState {
      return { ...(snap.data as TurnOrTickPuzzleState) };
    },

    migrate(oldState, oldSchemaVersion): RuntimeMigrationResult<TurnOrTickPuzzleState> {
      if (oldSchemaVersion === 1) return this.restore(oldState);
      return { kind: "restart_required", reason: `Unsupported turn-tick-puzzle schema ${oldSchemaVersion}` };
    },

    present(readonlyState, _interpolation, viewContext) {
      if (readonlyState.outcome !== lastPresentedOutcome) {
        if (readonlyState.outcome === "cleared") {
          options.cameraStager?.setShot("climax_result", { durationSec: 0.9 });
          options.juiceController?.triggerCue("puzzle_solve_chime", { intensity: 1.0 });
        } else if (readonlyState.outcome === "jammed" || readonlyState.outcome === "failed") {
          options.juiceController?.triggerCue("error_jam_buzz", { intensity: 0.95 });
        } else if (readonlyState.outcome === "playing" && lastPresentedOutcome === "cleared") {
          options.cameraStager?.setShot("core_action", { durationSec: 0.6 });
        }
        lastPresentedOutcome = readonlyState.outcome;
      }
      options.onPresent?.(readonlyState, viewContext);
    },

    getDiagnostics(state) {
      return {
        puzzleOutcome: state.outcome,
        moveBudget: state.moveBudget,
        movesUsed: state.movesUsed,
        movesRemaining: state.movesRemaining,
        starsEarned: state.starsEarned,
        errorRecoveries: state.errorRecoveries,
      };
    },
  };
  return options.mechanismStateProvider ? markOpaqueRuntimeModule(module) : module;
}
