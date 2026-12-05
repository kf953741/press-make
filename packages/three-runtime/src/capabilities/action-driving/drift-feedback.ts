import type { CraftJuiceControllerHandle } from "../../craft/juice-synth.js";
import type { KartDriftState } from "../../kart-drift-physics.js";
import { markOpaqueRuntimeModule } from "../../runtime-session.js";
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
import type { DrivingPhysicsState } from "./driving-physics.js";

export const DRIFT_FEEDBACK_PARAMETERS: readonly RuntimeDeclaredParameterSpec[] = [
  {
    key: "feedbackIntensity",
    label: "漂移反馈强度",
    ownerComponent: "drift-feedback",
    type: "number",
    unit: "x",
    min: 0,
    max: 2.0,
    step: 0.1,
    defaultValue: 1.0,
    applyPolicy: "live",
    dependencyDomains: ["effects", "audio"],
    impactScope: "declared_param",
  },
  {
    key: "sparkThresholdSlip",
    label: "火花触发滑移角",
    ownerComponent: "drift-feedback",
    type: "number",
    unit: "rad",
    min: 0.08,
    max: 0.65,
    step: 0.02,
    defaultValue: 0.18,
    applyPolicy: "live",
    dependencyDomains: ["effects"],
    impactScope: "declared_param",
  },
  {
    key: "hapticTraumaScale",
    label: "碰撞触觉震感",
    ownerComponent: "drift-feedback",
    type: "number",
    unit: "x",
    min: 0,
    max: 2.0,
    step: 0.1,
    defaultValue: 1.0,
    applyPolicy: "live",
    dependencyDomains: ["effects", "camera"],
    impactScope: "declared_param",
  },
];

export interface DriftFeedbackState {
  readonly tick: number;
  readonly sparkTier: 0 | 1 | 2;
  readonly scrubIntensity: number;
  readonly peakScrubIntensity: number;
  readonly totalSparkBursts: number;
  readonly totalBoostCues: number;
  readonly totalImpactCues: number;
  readonly prevWallImpacts: number;
  readonly prevBoosting: boolean;
}

export interface DriftFeedbackCapabilityOptions {
  readonly moduleId?: string;
  readonly drivingModuleId?: string;
  readonly drivingStateProvider?: (ctx: RuntimeStepContext) => Readonly<KartDriftState>;
  /** Optional local Web Audio + micro-particle + hitstop juice controller fed during present(). */
  readonly juiceController?: CraftJuiceControllerHandle;
  readonly onPresentCue?: (state: Readonly<DriftFeedbackState>, view: RuntimeViewContext) => void;
}

/**
 * Deterministic event-driven VFX/Audio/Haptic feedback capability for Action-Driving.
 */
export function createDriftFeedbackCapability(
  options: DriftFeedbackCapabilityOptions,
): RuntimeBehaviorModule<DriftFeedbackState> {
  options = { ...options };
  const moduleId = options.moduleId?.trim() || "cap.action-driving.drift-feedback";
  const drivingModuleId = options.drivingModuleId?.trim() || "cap.action-driving.physics";
  let presentedSparks = 0;
  let presentedBoosts = 0;
  let presentedImpacts = 0;

  const module: RuntimeBehaviorModule<DriftFeedbackState> = {
    contract: {
      id: moduleId,
      version: "1.0.0",
      stateSchemaVersion: 1,
      capabilityMode: options.drivingStateProvider ? "opaque_unknown" : "controlled",
      declaredCapabilities: ["effects.drift_sparks", "audio.tire_scrub", "haptic.impact_feedback"],
      declaredEditableProps: [],
      declaredParameters: DRIFT_FEEDBACK_PARAMETERS,
    },

    init() {
      return {
        tick: 0,
        sparkTier: 0,
        scrubIntensity: 0,
        peakScrubIntensity: 0,
        totalSparkBursts: 0,
        totalBoostCues: 0,
        totalImpactCues: 0,
        prevWallImpacts: 0,
        prevBoosting: false,
      };
    },

    step(state, _actions, _fixedDt, ctx): RuntimeBehaviorStepOutput<DriftFeedbackState> {
      const ds = options.drivingStateProvider
        ? options.drivingStateProvider(ctx)
        : ctx.getModuleState<DrivingPhysicsState>(drivingModuleId)?.controllerSnapshot.state;
      if (!ds) {
        return { state: { ...state, tick: ctx.tick }, events: [] };
      }
      const intensityScale = (ctx.getParam("feedbackIntensity") as number | undefined) ?? 1.0;
      const sparkThreshold = (ctx.getParam("sparkThresholdSlip") as number | undefined) ?? 0.18;
      const traumaScale = (ctx.getParam("hapticTraumaScale") as number | undefined) ?? 1.0;

      const absSlip = Math.abs(ds.slipAngle);
      const events: RuntimeSimulationEvent[] = [];

      let sparkTier: 0 | 1 | 2 = 0;
      if (ds.drifting && absSlip >= sparkThreshold) {
        sparkTier = ds.driftDuration >= 0.45 || absSlip >= sparkThreshold * 2.1 ? 2 : 1;
      }
      const scrubIntensity =
        ds.drifting && ds.speed > 3
          ? Math.min(2, (absSlip / Math.max(0.05, sparkThreshold)) * 0.55 * intensityScale)
          : 0;

      let totalSparkBursts = state.totalSparkBursts;
      if (sparkTier > state.sparkTier && intensityScale > 0) {
        totalSparkBursts += 1;
        events.push({
          kind: "vfx_drift_sparks",
          tick: ctx.tick,
          sourceModuleId: moduleId,
          channel: "vfx",
          intensity: Number((sparkTier * 0.5 * intensityScale).toFixed(3)),
          payload: { sparkTier, slipAngle: Number(absSlip.toFixed(4)) },
        });
        events.push({
          kind: "audio_tire_scrub",
          tick: ctx.tick,
          sourceModuleId: moduleId,
          channel: "audio",
          intensity: Number(scrubIntensity.toFixed(3)),
        });
      }

      let totalBoostCues = state.totalBoostCues;
      if (ds.boosting && !state.prevBoosting && intensityScale > 0) {
        totalBoostCues += 1;
        events.push({
          kind: "audio_boost_burst",
          tick: ctx.tick,
          sourceModuleId: moduleId,
          channel: "audio",
          intensity: Number((1.0 * intensityScale).toFixed(3)),
          payload: { boostSource: ds.boostSource },
        });
      }

      let totalImpactCues = state.totalImpactCues;
      if (ds.wallImpactCount > state.prevWallImpacts && traumaScale > 0) {
        totalImpactCues += 1;
        events.push({
          kind: "haptic_wall_bump",
          tick: ctx.tick,
          sourceModuleId: moduleId,
          channel: "haptic",
          intensity: Number((0.8 * traumaScale).toFixed(3)),
        });
      }

      return {
        state: {
          tick: ctx.tick,
          sparkTier,
          scrubIntensity,
          peakScrubIntensity: Math.max(state.peakScrubIntensity, scrubIntensity),
          totalSparkBursts,
          totalBoostCues,
          totalImpactCues,
          prevWallImpacts: ds.wallImpactCount,
          prevBoosting: ds.boosting,
        },
        events,
      };
    },

    snapshot(state): RuntimeVersionedModuleState {
      return { moduleId, schemaVersion: 1, tick: state.tick, data: { ...state } };
    },

    restore(snap): DriftFeedbackState {
      return { ...(snap.data as DriftFeedbackState) };
    },

    migrate(oldState, oldSchemaVersion): RuntimeMigrationResult<DriftFeedbackState> {
      if (oldSchemaVersion === 1) return this.restore(oldState);
      return { kind: "restart_required", reason: `Unsupported drift-feedback schema ${oldSchemaVersion}` };
    },

    present(readonlyState, _interpolation, viewContext) {
      if (options.juiceController) {
        if (readonlyState.totalSparkBursts < presentedSparks) presentedSparks = readonlyState.totalSparkBursts;
        if (readonlyState.totalBoostCues < presentedBoosts) presentedBoosts = readonlyState.totalBoostCues;
        if (readonlyState.totalImpactCues < presentedImpacts) presentedImpacts = readonlyState.totalImpactCues;

        if (readonlyState.totalSparkBursts > presentedSparks) {
          presentedSparks = readonlyState.totalSparkBursts;
          options.juiceController.triggerCue("drift_start", {
            intensity: Math.max(0.4, readonlyState.scrubIntensity),
          });
        }
        if (readonlyState.totalBoostCues > presentedBoosts) {
          presentedBoosts = readonlyState.totalBoostCues;
          options.juiceController.triggerCue("boost_burst", { intensity: 1.0 });
        }
        if (readonlyState.totalImpactCues > presentedImpacts) {
          presentedImpacts = readonlyState.totalImpactCues;
          options.juiceController.triggerCue("collision_thud", { intensity: 0.9 });
        }
      }
      options.onPresentCue?.(readonlyState, viewContext);
    },

    getDiagnostics(state) {
      return {
        sparkTier: state.sparkTier,
        peakScrubIntensity: Number(state.peakScrubIntensity.toFixed(3)),
        totalSparkBursts: state.totalSparkBursts,
        totalBoostCues: state.totalBoostCues,
        totalImpactCues: state.totalImpactCues,
      };
    },
  };
  return options.drivingStateProvider ? markOpaqueRuntimeModule(module) : module;
}
