import { SplineRoadTrack, type RoadControlPoint } from "../../arcade-car-physics.js";
import { ContactBus, type ContactEvent } from "../../contact-bus.js";
import {
  DEFAULT_KART_DRIFT_TUNING,
  KartDriftController,
  type KartBoostPad,
  type KartDriftControllerSnapshot,
  type KartDriftInput,
  type KartDriftState,
  type KartDriftTuning,
} from "../../kart-drift-physics.js";
import { FIXED_DT } from "../../physics.js";
import type {
  RuntimeBehaviorModule,
  RuntimeBehaviorStepOutput,
  RuntimeDeclaredParameterSpec,
  RuntimeInputActionFrameEvent,
  RuntimeMigrationResult,
  RuntimeSimulationEvent,
  RuntimeStepContext,
  RuntimeVersionedModuleState,
  RuntimeViewContext,
} from "../../runtime-session.js";

export const DRIVING_PHYSICS_PARAMETERS: readonly RuntimeDeclaredParameterSpec[] = [
  {
    key: "topSpeed",
    label: "最高速度倍率",
    ownerComponent: "driving-physics",
    type: "number",
    unit: "x",
    min: 0.55,
    max: 1.8,
    step: 0.05,
    defaultValue: 1.0,
    applyPolicy: "live",
    dependencyDomains: ["simulation", "camera", "audio"],
    impactScope: "declared_param",
    aliases: ["速度", "maxSpeed"],
  },
  {
    key: "accelRate",
    label: "加速响应倍率",
    ownerComponent: "driving-physics",
    type: "number",
    unit: "x",
    min: 0.5,
    max: 2.0,
    step: 0.05,
    defaultValue: 1.0,
    applyPolicy: "live",
    dependencyDomains: ["simulation", "audio"],
    impactScope: "declared_param",
  },
  {
    key: "gripSteerRate",
    label: "抓地转向灵敏度",
    ownerComponent: "driving-physics",
    type: "number",
    unit: "x",
    min: 0.5,
    max: 2.0,
    step: 0.05,
    defaultValue: 1.0,
    applyPolicy: "live",
    dependencyDomains: ["simulation", "input"],
    impactScope: "declared_param",
    aliases: ["turnRate", "转向"],
  },
  {
    key: "driftTurnRate",
    label: "漂移甩尾转向率",
    ownerComponent: "driving-physics",
    type: "number",
    unit: "x",
    min: 0.5,
    max: 2.0,
    step: 0.05,
    defaultValue: 1.0,
    applyPolicy: "live",
    dependencyDomains: ["simulation", "camera"],
    impactScope: "declared_param",
  },
  {
    key: "driftGrip",
    label: "漂移侧向抓地力",
    ownerComponent: "driving-physics",
    type: "number",
    unit: "x",
    min: 0.45,
    max: 2.0,
    step: 0.05,
    defaultValue: 1.0,
    applyPolicy: "live",
    dependencyDomains: ["simulation", "effects"],
    impactScope: "declared_param",
    aliases: ["抓地力"],
  },
  {
    key: "miniBoostThrust",
    label: "小喷推力倍率",
    ownerComponent: "driving-physics",
    type: "number",
    unit: "x",
    min: 0.5,
    max: 2.0,
    step: 0.05,
    defaultValue: 1.0,
    applyPolicy: "live",
    dependencyDomains: ["simulation", "camera", "effects"],
    impactScope: "declared_param",
  },
  {
    key: "nitroThrust",
    label: "氮气推力倍率",
    ownerComponent: "driving-physics",
    type: "number",
    unit: "x",
    min: 0.5,
    max: 2.0,
    step: 0.05,
    defaultValue: 1.0,
    applyPolicy: "live",
    dependencyDomains: ["simulation", "camera", "effects"],
    impactScope: "declared_param",
  },
  {
    key: "autoMiniBoost",
    label: "出弯自动小喷",
    ownerComponent: "driving-physics",
    type: "boolean",
    defaultValue: false,
    applyPolicy: "live",
    dependencyDomains: ["input", "simulation"],
    impactScope: "declared_param",
  },
  {
    key: "startingNitroSlots",
    label: "开局氮气罐数",
    ownerComponent: "driving-physics",
    type: "number",
    unit: "slots",
    min: 0,
    max: 2,
    step: 1,
    defaultValue: 1,
    applyPolicy: "next_restart",
    dependencyDomains: ["simulation"],
    impactScope: "declared_param",
  },
];

export interface DrivingPhysicsCapabilityOptions {
  readonly moduleId?: string;
  readonly trackPoints?: readonly RoadControlPoint[];
  readonly track?: SplineRoadTrack;
  readonly roadHalfWidth?: number;
  readonly closed?: boolean;
  readonly spawnS?: number;
  readonly spawnLateral?: number;
  readonly checkpointCount?: number;
  readonly boostPads?: readonly KartBoostPad[];
  readonly initialTuning?: Partial<KartDriftTuning>;
  readonly contactBus?: ContactBus;
  readonly onPresent?: (state: Readonly<DrivingPhysicsState>, interpolation: number, view: RuntimeViewContext) => void;
}

export interface DrivingFeelTelemetry {
  readonly peakSpeedKmh: number;
  readonly peakAbsSlipRad: number;
  readonly turnRadiusSum: number;
  readonly turnRadiusSamples: number;
  readonly minTurnRadiusMeters: number;
  readonly brakingActive: boolean;
  readonly brakingDistanceMeters: number;
  readonly totalBrakingDistanceMeters: number;
  readonly driftEntries: number;
  readonly boostIgnitions: number;
  readonly lastMiniBoostRequestTick: number | null;
  readonly miniBoostTriggerLatencyTicks: number;
}

export interface DrivingPhysicsState {
  readonly controllerSnapshot: KartDriftControllerSnapshot;
  readonly autoMiniBoost: boolean;
  readonly prevHeading: number;
  readonly prevLap: number;
  readonly prevCheckpointIndex: number;
  readonly prevDrifting: boolean;
  readonly feel: DrivingFeelTelemetry;
  readonly contacts: readonly ContactEvent[];
}

export const DEFAULT_CIRCUIT_CONTROL_POINTS: readonly RoadControlPoint[] = [
  { x: 0, y: 0, z: 0, bank: 0 },
  { x: 0, y: 0.4, z: -72, bank: 0.04 },
  { x: 56, y: 1.5, z: -128, bank: 0.12 },
  { x: 132, y: 0.8, z: -112, bank: 0.08 },
  { x: 162, y: 0.2, z: -38, bank: 0.1 },
  { x: 120, y: 0, z: 32, bank: 0.08 },
  { x: 48, y: 0, z: 46, bank: 0.05 },
];

function wrapAngleDelta(a: number, b: number): number {
  let d = a - b;
  while (d > Math.PI) d -= Math.PI * 2;
  while (d < -Math.PI) d += Math.PI * 2;
  return d;
}

function readTuningFromParams(
  getParam: (k: string) => unknown,
  base: KartDriftTuning,
): KartDriftTuning {
  const num = (k: string, fallback: number): number => {
    const v = getParam(k);
    return typeof v === "number" && Number.isFinite(v) ? v : fallback;
  };
  return {
    topSpeed: num("topSpeed", base.topSpeed),
    accelRate: num("accelRate", base.accelRate),
    gripSteerRate: num("gripSteerRate", base.gripSteerRate),
    driftTurnRate: num("driftTurnRate", base.driftTurnRate),
    driftGrip: num("driftGrip", base.driftGrip),
    miniBoostThrust: num("miniBoostThrust", base.miniBoostThrust),
    nitroThrust: num("nitroThrust", base.nitroThrust),
    nitroChargeRate: num("nitroChargeRate", base.nitroChargeRate),
  };
}

function extractDrivingInput(
  actions: readonly RuntimeInputActionFrameEvent[],
  ctx: RuntimeStepContext,
  autoMiniBoost: boolean,
): { readonly input: KartDriftInput; readonly miniBoostRequested: boolean } {
  let throttle = 0;
  let brake = 0;
  let steer = 0;
  let drift = false;
  let driftPressed = false;
  let miniBoostPressed = false;
  let nitroPressed = false;

  for (const ev of actions) {
    switch (ev.actionId) {
      case "throttle":
        throttle = Math.max(throttle, ev.value);
        break;
      case "brake":
        brake = Math.max(brake, ev.value);
        break;
      case "steer":
        steer = Math.max(-1, Math.min(1, ev.value));
        break;
      case "steer_left":
        if (ev.value > 0) steer = Math.max(-1, steer - ev.value);
        break;
      case "steer_right":
        if (ev.value > 0) steer = Math.min(1, steer + ev.value);
        break;
      case "drift":
        if (ev.value > 0) drift = true;
        if (ev.pressed) driftPressed = true;
        break;
      case "mini_boost":
        if (ev.pressed || ev.value > 0) miniBoostPressed = true;
        break;
      case "nitro":
        if (ev.pressed || ev.value > 0) nitroPressed = true;
        break;
    }
  }

  // Consume buffered drift/mini-boost taps for responsive 3C feel!
  if (!driftPressed && ctx.hasBufferedAction("drift")) {
    const buffered = ctx.consumeBufferedAction("drift");
    if (buffered) {
      drift = true;
      driftPressed = true;
    }
  }
  if (!miniBoostPressed && ctx.hasBufferedAction("mini_boost")) {
    const buffered = ctx.consumeBufferedAction("mini_boost");
    if (buffered) miniBoostPressed = true;
  }

  return {
    input: {
      throttle,
      brake,
      steer,
      drift,
      driftPressed,
      miniBoostPressed,
      nitroPressed,
      autoMiniBoost,
    },
    miniBoostRequested: miniBoostPressed,
  };
}

/**
 * Composable Action-Driving 3C physics capability wrapping `KartDriftController` + `SplineRoadTrack` + `ContactBus`.
 * Pure deterministic fixed-step simulation with full snapshot/restore, live parameter tuning, and feel diagnostics.
 */
export function createDrivingPhysicsCapability(
  options: DrivingPhysicsCapabilityOptions = {},
): {
  readonly module: RuntimeBehaviorModule<DrivingPhysicsState>;
  readonly track: SplineRoadTrack;
  readonly contactBus: ContactBus;
  readonly getControllerState: (state: Readonly<DrivingPhysicsState>) => Readonly<KartDriftState>;
} {
  options = { ...options,
    ...(options.trackPoints ? { trackPoints: structuredClone(options.trackPoints) } : {}),
    ...(options.boostPads ? { boostPads: structuredClone(options.boostPads) } : {}),
    ...(options.initialTuning ? { initialTuning: { ...options.initialTuning } } : {}),
  };
  const moduleId = options.moduleId?.trim() || "cap.action-driving.physics";
  const track =
    options.track ??
    new SplineRoadTrack({
      points: options.trackPoints ?? DEFAULT_CIRCUIT_CONTROL_POINTS,
      roadHalfWidth: options.roadHalfWidth ?? 11.5,
      closed: options.closed ?? true,
    });
  const contactBus = options.contactBus ?? new ContactBus(128);
  const baseTuning: KartDriftTuning = { ...DEFAULT_KART_DRIFT_TUNING, ...options.initialTuning };

  // Each simulation call owns its controller and private bus. Replay cannot reset
  // a live controller or publish contact feedback to the live renderer.
  const createController = (bus: ContactBus) => new KartDriftController({
    track,
    bus,
    objectId: "hero-vehicle",
    tuning: baseTuning,
    ...(options.spawnS !== undefined ? { spawnS: options.spawnS } : {}),
    ...(options.spawnLateral !== undefined ? { spawnLateral: options.spawnLateral } : {}),
    ...(options.checkpointCount !== undefined ? { checkpointCount: options.checkpointCount } : {}),
    ...(options.boostPads ? { boostPads: options.boostPads } : {}),
    initialNitroSlots: 1,
  });
  let lastPresentedTick = -1;

  const module: RuntimeBehaviorModule<DrivingPhysicsState> = {
    contract: {
      id: moduleId,
      version: "1.0.0",
      stateSchemaVersion: 1,
      capabilityMode: "controlled",
      declaredCapabilities: [
        "driving.drift_physics",
        "driving.input_buffering",
        "driving.feel_diagnostics",
        "simulation.fixed_step",
      ],
      declaredEditableProps: [],
      declaredParameters: DRIVING_PHYSICS_PARAMETERS,
    },

    init(ctx) {
      const controller = createController(new ContactBus(128));
      const tuning = readTuningFromParams((k) => ctx.getParam(k), baseTuning);
      const startNitro = ctx.getParam("startingNitroSlots");
      controller.setTuning(tuning);
      controller.reset({
        initialNitroSlots: typeof startNitro === "number" ? startNitro : 1,
      });
      const snap = controller.captureSnapshot();
      return {
        controllerSnapshot: snap,
        autoMiniBoost: ctx.getParam("autoMiniBoost") === true,
        prevHeading: snap.state.heading,
        prevLap: snap.state.lap,
        prevCheckpointIndex: snap.state.checkpointIndex,
        prevDrifting: false,
        contacts: [],
        feel: {
          peakSpeedKmh: 0,
          peakAbsSlipRad: 0,
          turnRadiusSum: 0,
          turnRadiusSamples: 0,
          minTurnRadiusMeters: 999,
          brakingActive: false,
          brakingDistanceMeters: 0,
          totalBrakingDistanceMeters: 0,
          driftEntries: 0,
          boostIgnitions: 0,
          lastMiniBoostRequestTick: null,
          miniBoostTriggerLatencyTicks: 0,
        },
      };
    },

    step(state, actions, fixedDt, ctx): RuntimeBehaviorStepOutput<DrivingPhysicsState> {
      const simulationBus = new ContactBus(128);
      const controller = createController(simulationBus);
      controller.restoreSnapshot(state.controllerSnapshot);
      const liveTuning = readTuningFromParams((k) => ctx.getParam(k), state.controllerSnapshot.tuning);
      controller.setTuning(liveTuning);
      const autoMiniBoost =
        typeof ctx.getParam("autoMiniBoost") === "boolean"
          ? (ctx.getParam("autoMiniBoost") as boolean)
          : state.autoMiniBoost;

      const capturedContacts: ContactEvent[] = [];
      const unsub = simulationBus.subscribe((ev) => capturedContacts.push(ev));

      const { input, miniBoostRequested } = extractDrivingInput(actions, ctx, autoMiniBoost);
      const prevSpeed = controller.state.speed;
      const prevDist = controller.state.distance;
      const prevBoostCount = controller.state.miniBoostCount + controller.state.nitroCount;
      const nextCtrlState = controller.step(input, fixedDt || FIXED_DT);
      unsub();

      const nextSnap = controller.captureSnapshot();
      const events: RuntimeSimulationEvent[] = [];

      // Translate ContactBus events into canonical RuntimeSimulationEvents
      for (const ce of capturedContacts) {
        events.push({
          kind: `contact:${ce.kind}`,
          tick: ctx.tick,
          sourceModuleId: moduleId,
          ...(ce.objectId ? { entityId: ce.objectId } : {}),
          channel: ce.kind === "hazard_hit" ? "haptic" : ce.kind === "boost_ignite" ? "vfx" : "gameplay",
          intensity: ce.intensity,
          payload: {
            surface: ce.surface,
            speed: ce.speed,
            ...(ce.tag ? { tag: ce.tag } : {}),
          },
        });
      }

      if (!state.prevDrifting && nextCtrlState.drifting) {
        events.push({
          kind: "drift_start",
          tick: ctx.tick,
          sourceModuleId: moduleId,
          entityId: controller.objectId,
          channel: "gameplay",
          intensity: Math.abs(nextCtrlState.slipAngle),
        });
      }
      if (nextCtrlState.checkpointIndex !== state.prevCheckpointIndex) {
        events.push({
          kind: "checkpoint_passed",
          tick: ctx.tick,
          sourceModuleId: moduleId,
          entityId: controller.objectId,
          channel: "milestone",
          payload: { checkpointIndex: nextCtrlState.checkpointIndex },
        });
      }
      if (nextCtrlState.lap > state.prevLap) {
        events.push({
          kind: "lap_completed",
          tick: ctx.tick,
          sourceModuleId: moduleId,
          entityId: controller.objectId,
          channel: "milestone",
          payload: { lap: nextCtrlState.lap },
        });
      }

      // Compute observable feel diagnostics (turn radius, braking stop distance, boost latency)
      const yawDelta = Math.abs(wrapAngleDelta(nextCtrlState.heading, state.prevHeading));
      const yawRate = yawDelta / Math.max(0.001, fixedDt);
      let turnRadiusSum = state.feel.turnRadiusSum;
      let turnRadiusSamples = state.feel.turnRadiusSamples;
      let minTurnRadiusMeters = state.feel.minTurnRadiusMeters;
      if (nextCtrlState.speed > 4 && yawRate > 0.15) {
        const radius = Math.min(250, nextCtrlState.speed / yawRate);
        turnRadiusSum += radius;
        turnRadiusSamples += 1;
        if (radius < minTurnRadiusMeters) minTurnRadiusMeters = radius;
      }

      const stepDist = Math.max(0, nextCtrlState.distance - prevDist);
      let brakingActive = state.feel.brakingActive;
      let brakingDistanceMeters = state.feel.brakingDistanceMeters;
      let totalBrakingDistanceMeters = state.feel.totalBrakingDistanceMeters;
      if (input.brake > 0.2 && prevSpeed > 1.5) {
        if (!brakingActive) {
          brakingActive = true;
          brakingDistanceMeters = 0;
        }
        brakingDistanceMeters += stepDist;
        totalBrakingDistanceMeters += stepDist;
      } else if (brakingActive && (nextCtrlState.speed < 1.0 || input.brake <= 0.05)) {
        brakingActive = false;
      }

      let lastMiniBoostRequestTick = state.feel.lastMiniBoostRequestTick;
      let miniBoostTriggerLatencyTicks = state.feel.miniBoostTriggerLatencyTicks;
      if (miniBoostRequested) {
        lastMiniBoostRequestTick = ctx.tick;
        if (nextCtrlState.miniBoostWindow <= 0 && !nextCtrlState.drifting && nextCtrlState.miniBoostTime <= 0) {
          ctx.recordMispress("mini_boost_outside_window");
        }
      }
      const nextBoostCount = nextCtrlState.miniBoostCount + nextCtrlState.nitroCount;
      if (nextBoostCount > prevBoostCount && lastMiniBoostRequestTick !== null) {
        miniBoostTriggerLatencyTicks = Math.max(0, ctx.tick - lastMiniBoostRequestTick);
        lastMiniBoostRequestTick = null;
      }

      const nextState: DrivingPhysicsState = {
        controllerSnapshot: nextSnap,
        autoMiniBoost,
        prevHeading: nextCtrlState.heading,
        prevLap: nextCtrlState.lap,
        prevCheckpointIndex: nextCtrlState.checkpointIndex,
        prevDrifting: nextCtrlState.drifting,
        contacts: capturedContacts,
        feel: {
          peakSpeedKmh: Math.max(state.feel.peakSpeedKmh, nextCtrlState.speedKmh),
          peakAbsSlipRad: Math.max(state.feel.peakAbsSlipRad, Math.abs(nextCtrlState.slipAngle)),
          turnRadiusSum,
          turnRadiusSamples,
          minTurnRadiusMeters,
          brakingActive,
          brakingDistanceMeters,
          totalBrakingDistanceMeters,
          driftEntries: state.feel.driftEntries + (!state.prevDrifting && nextCtrlState.drifting ? 1 : 0),
          boostIgnitions: state.feel.boostIgnitions + Math.max(0, nextBoostCount - prevBoostCount),
          lastMiniBoostRequestTick,
          miniBoostTriggerLatencyTicks,
        },
      };

      return { state: nextState, events };
    },

    snapshot(state): RuntimeVersionedModuleState {
      return {
        moduleId,
        schemaVersion: 1,
        tick: state.controllerSnapshot.state.tick,
        data: structuredClone(state),
      };
    },

    restore(snap): DrivingPhysicsState {
      const restored = structuredClone(snap.data) as DrivingPhysicsState;
      return restored;
    },

    migrate(oldState, oldSchemaVersion): RuntimeMigrationResult<DrivingPhysicsState> {
      if (oldSchemaVersion === 1) {
        return this.restore(oldState);
      }
      return {
        kind: "restart_required",
        reason: `Unsupported driving-physics state schemaVersion ${oldSchemaVersion}`,
      };
    },

    present(readonlyState, interpolation, viewContext) {
      if (readonlyState.controllerSnapshot.state.tick !== lastPresentedTick) {
        lastPresentedTick = readonlyState.controllerSnapshot.state.tick;
        for (const contact of readonlyState.contacts ?? []) contactBus.emit(structuredClone(contact));
      }
      options.onPresent?.(readonlyState, interpolation, viewContext);
    },

    onParamChange(state, patch) {
      const nextTuning: KartDriftTuning = {
        ...state.controllerSnapshot.tuning,
        ...(typeof patch.topSpeed === "number" ? { topSpeed: patch.topSpeed } : {}),
        ...(typeof patch.accelRate === "number" ? { accelRate: patch.accelRate } : {}),
        ...(typeof patch.gripSteerRate === "number" ? { gripSteerRate: patch.gripSteerRate } : {}),
        ...(typeof patch.driftTurnRate === "number" ? { driftTurnRate: patch.driftTurnRate } : {}),
        ...(typeof patch.driftGrip === "number" ? { driftGrip: patch.driftGrip } : {}),
        ...(typeof patch.miniBoostThrust === "number" ? { miniBoostThrust: patch.miniBoostThrust } : {}),
        ...(typeof patch.nitroThrust === "number" ? { nitroThrust: patch.nitroThrust } : {}),
      };
      return {
        ...state,
        ...(typeof patch.autoMiniBoost === "boolean" ? { autoMiniBoost: patch.autoMiniBoost } : {}),
        controllerSnapshot: {
          ...state.controllerSnapshot,
          tuning: nextTuning,
        },
      };
    },

    getDiagnostics(state) {
      const s = state.controllerSnapshot.state;
      const meanTurnRadius =
        state.feel.turnRadiusSamples > 0
          ? Number((state.feel.turnRadiusSum / state.feel.turnRadiusSamples).toFixed(3))
          : 0;
      return {
        speedKmh: Number(s.speedKmh.toFixed(2)),
        peakSpeedKmh: Number(state.feel.peakSpeedKmh.toFixed(2)),
        slipAngleRad: Number(s.slipAngle.toFixed(4)),
        peakAbsSlipRad: Number(state.feel.peakAbsSlipRad.toFixed(4)),
        meanTurnRadiusMeters: meanTurnRadius,
        minTurnRadiusMeters:
          state.feel.turnRadiusSamples > 0 ? Number(state.feel.minTurnRadiusMeters.toFixed(3)) : 0,
        brakingDistanceMeters: Number(state.feel.totalBrakingDistanceMeters.toFixed(3)),
        distanceMeters: Number(s.distance.toFixed(3)),
        driftEntries: state.feel.driftEntries,
        boostIgnitions: state.feel.boostIgnitions,
        miniBoostTriggerLatencyTicks: state.feel.miniBoostTriggerLatencyTicks,
        wallImpactCount: s.wallImpactCount,
        lap: s.lap,
        checkpointIndex: s.checkpointIndex,
        nitroSlots: s.nitroSlots,
      };
    },
  };

  return {
    module,
    track,
    contactBus,
    getControllerState: (state) => state.controllerSnapshot.state,
  };
}
