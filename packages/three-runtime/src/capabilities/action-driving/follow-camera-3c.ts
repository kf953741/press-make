import type * as THREE from "three";
import { markOpaqueRuntimeModule } from "../../runtime-session.js";
import { createFollowCamera3C, type CameraTargetState, type FollowCamera3C } from "../../camera-3c.js";
import type { ContactBus } from "../../contact-bus.js";
import {
  computeCraftCameraSafeFrame,
  type CraftCameraStagerHandle,
} from "../../craft/camera-staging.js";
import { RUNTIME_ART_RECIPE_BINDINGS } from "../../look-spec-adapter.js";
import type { TerrainSampler } from "../../physics.js";
import type {
  RuntimeBehaviorModule,
  RuntimeBehaviorStepOutput,
  RuntimeDeclaredParameterSpec,
  RuntimeInitContext,
  RuntimeMigrationResult,
  RuntimeStepContext,
  RuntimeVersionedModuleState,
  RuntimeViewContext,
} from "../../runtime-session.js";
import type { DrivingPhysicsState } from "./driving-physics.js";

export const FOLLOW_CAMERA_3C_PARAMETERS: readonly RuntimeDeclaredParameterSpec[] = [
  {
    key: "chaseDistance",
    label: "追尾镜头距离",
    ownerComponent: "follow-camera-3c",
    type: "number",
    unit: "m",
    min: 3.0,
    max: 14.0,
    step: 0.2,
    defaultValue: 5.8,
    applyPolicy: "live",
    dependencyDomains: ["camera"],
    impactScope: "declared_param",
    aliases: ["镜头距离", "cameraDistance"],
  },
  {
    key: "chaseHeight",
    label: "追尾镜头高度",
    ownerComponent: "follow-camera-3c",
    type: "number",
    unit: "m",
    min: 1.0,
    max: 7.0,
    step: 0.1,
    defaultValue: 2.4,
    applyPolicy: "live",
    dependencyDomains: ["camera"],
    impactScope: "declared_param",
    aliases: ["镜头高度"],
  },
  {
    key: "baseFov",
    label: "基础视野角",
    ownerComponent: "follow-camera-3c",
    type: "number",
    unit: "deg",
    min: 38,
    max: 85,
    step: 1,
    defaultValue: 60,
    applyPolicy: "live",
    dependencyDomains: ["camera"],
    impactScope: "declared_param",
    aliases: ["fov"],
  },
  {
    key: "boostFovKick",
    label: "加速视野扩张",
    ownerComponent: "follow-camera-3c",
    type: "number",
    unit: "deg",
    min: 0,
    max: 18,
    step: 0.5,
    defaultValue: 8,
    applyPolicy: "live",
    dependencyDomains: ["camera", "effects"],
    impactScope: "declared_param",
  },
  {
    key: "driftLateralOffset",
    label: "漂移横向摆幅",
    ownerComponent: "follow-camera-3c",
    type: "number",
    unit: "m",
    min: 0,
    max: 3.0,
    step: 0.05,
    defaultValue: 1.15,
    applyPolicy: "live",
    dependencyDomains: ["camera"],
    impactScope: "declared_param",
  },
  {
    key: "cameraDamping",
    label: "镜头阻尼系数",
    ownerComponent: "follow-camera-3c",
    type: "number",
    unit: "1/s",
    min: 2.0,
    max: 18.0,
    step: 0.5,
    defaultValue: 9.0,
    applyPolicy: "live",
    dependencyDomains: ["camera"],
    impactScope: "declared_param",
  },
  {
    key: "reducedMotion",
    label: "减弱动态晃动",
    ownerComponent: "follow-camera-3c",
    type: "boolean",
    defaultValue: false,
    applyPolicy: "live",
    dependencyDomains: ["camera", "ui"],
    impactScope: "declared_param",
  },
];

export interface FollowCamera3CCapabilityState {
  readonly posX: number;
  readonly posY: number;
  readonly posZ: number;
  readonly lookX: number;
  readonly lookY: number;
  readonly lookZ: number;
  readonly currentFov: number;
  readonly lateralOffset: number;
  readonly trauma: number;
  readonly occlusionPullback: number;
  readonly lagMeters: number;
  readonly peakFov: number;
  readonly tick: number;
}

export interface FollowCamera3CCapabilityOptions {
  readonly moduleId?: string;
  readonly drivingModuleId?: string;
  readonly targetProvider?: (ctx?: RuntimeInitContext | RuntimeStepContext) => CameraTargetState;
  readonly occlusionDistanceProvider?: (from: readonly [number, number, number], to: readonly [number, number, number]) => number | null;
  readonly camera?: THREE.PerspectiveCamera;
  readonly terrain?: TerrainSampler;
  readonly contactBus?: ContactBus;
  readonly occluders?: readonly THREE.Object3D[];
  /** Optional 3-shot cinematic camera stager (`opening` / `core_action` / `climax_result`). */
  readonly cameraStager?: CraftCameraStagerHandle;
  /** Automatically apply 9:16 portrait safe-frame pullback when camera aspect < 1 (default true). */
  readonly portraitSafeFrame?: boolean;
}

function damp(current: number, target: number, lambda: number, dt: number): number {
  return current + (target - current) * (1 - Math.exp(-Math.max(0.01, lambda) * dt));
}

/**
 * Composable 3C Follow Camera capability wrapping `createFollowCamera3C` for Three.js presentation
 * while maintaining a pure deterministic chase solver in simulation for headless A/B feel telemetry.
 */
export function createFollowCamera3CCapability(
  options: FollowCamera3CCapabilityOptions,
): {
  readonly module: RuntimeBehaviorModule<FollowCamera3CCapabilityState>;
  readonly getRigHandle: () => FollowCamera3C | null;
} {
  options = { ...options };
  const moduleId = options.moduleId?.trim() || "cap.action-driving.follow-camera";
  const drivingModuleId = options.drivingModuleId?.trim() || "cap.action-driving.physics";
  const resolveTarget = (ctx?: RuntimeInitContext | RuntimeStepContext): CameraTargetState => {
    if (options.targetProvider) return options.targetProvider(ctx);
    const ds = ctx?.getModuleState<DrivingPhysicsState>(drivingModuleId)?.controllerSnapshot.state;
    if (ds) {
      return {
        x: ds.x,
        y: ds.y,
        z: ds.z,
        heading: ds.heading,
        speed: ds.speed,
        carveAngle: ds.carveAngle,
        boosting: ds.boosting,
        slip: ds.visualSlipAngle,
        boost: ds.boost,
      };
    }
    return { x: 0, y: 0, z: 0, heading: 0, speed: 0, carveAngle: 0, boosting: false };
  };
  let rig: FollowCamera3C | null = null;
  if (options.camera && options.terrain && options.contactBus) {
    rig = createFollowCamera3C(options.camera, options.terrain, options.contactBus, {
      framing: "low-three-quarter-drift",
      ...(options.occluders ? { occluders: options.occluders } : {}),
    });
  }

  const computeDesired = (
    target: CameraTargetState,
    distance: number,
    height: number,
    lateralScale: number,
    reducedMotion: boolean,
  ) => {
    const fwdX = -Math.sin(target.heading);
    const fwdZ = -Math.cos(target.heading);
    const rightX = -fwdZ;
    const rightZ = fwdX;
    const slipSignal = target.slip ?? target.carveAngle;
    const lateral = reducedMotion ? 0 : Math.max(-1, Math.min(1, slipSignal)) * lateralScale;
    return {
      x: target.x - fwdX * distance + rightX * lateral,
      y: target.y + height,
      z: target.z - fwdZ * distance + rightZ * lateral,
      lookX: target.x + fwdX * 4.5,
      lookY: target.y + 1.1,
      lookZ: target.z + fwdZ * 4.5,
      lateral,
    };
  };

  const module: RuntimeBehaviorModule<FollowCamera3CCapabilityState> = {
    contract: {
      id: moduleId,
      version: "1.0.0",
      stateSchemaVersion: 1,
      capabilityMode: options.targetProvider || options.occlusionDistanceProvider ? "opaque_unknown" : "controlled",
      declaredCapabilities: ["camera.follow_3c", "camera.occlusion_avoidance", "camera.fov_surge"],
      declaredEditableProps: [],
      declaredParameters: FOLLOW_CAMERA_3C_PARAMETERS,
    },

    init(ctx) {
      const target = resolveTarget(ctx);
      const recipeShot = ctx.getArtRecipe()?.cameraComposition.coreAction;
      const dist =
        typeof ctx.getParam("chaseDistance") === "number"
          ? (ctx.getParam("chaseDistance") as number)
          : (recipeShot?.distance ?? 5.8);
      const height =
        typeof ctx.getParam("chaseHeight") === "number"
          ? (ctx.getParam("chaseHeight") as number)
          : (recipeShot?.height ?? 2.4);
      const baseFov =
        typeof ctx.getParam("baseFov") === "number"
          ? (ctx.getParam("baseFov") as number)
          : (recipeShot?.fov ?? 60);
      const desired = computeDesired(target, dist, height, 0, ctx.getParam("reducedMotion") === true);
      return {
        posX: desired.x,
        posY: desired.y,
        posZ: desired.z,
        lookX: desired.lookX,
        lookY: desired.lookY,
        lookZ: desired.lookZ,
        currentFov: baseFov,
        lateralOffset: 0,
        trauma: 0,
        occlusionPullback: 0,
        lagMeters: 0,
        peakFov: baseFov,
        tick: 0,
      };
    },

    step(state, _actions, fixedDt, ctx): RuntimeBehaviorStepOutput<FollowCamera3CCapabilityState> {
      const target = resolveTarget(ctx);
      const dist = (ctx.getParam("chaseDistance") as number | undefined) ?? 5.8;
      const height = (ctx.getParam("chaseHeight") as number | undefined) ?? 2.4;
      const baseFov = (ctx.getParam("baseFov") as number | undefined) ?? 60;
      const boostFovKick = (ctx.getParam("boostFovKick") as number | undefined) ?? 8;
      const driftLateralOffset = (ctx.getParam("driftLateralOffset") as number | undefined) ?? 1.15;
      const damping = (ctx.getParam("cameraDamping") as number | undefined) ?? 9.0;
      const reducedMotion = ctx.getParam("reducedMotion") === true;

      const desired = computeDesired(target, dist, height, driftLateralOffset, reducedMotion);

      let effX = desired.x;
      let effY = desired.y;
      let effZ = desired.z;
      let occlusionPullback = 0;
      if (options.occlusionDistanceProvider) {
        const hitDist = options.occlusionDistanceProvider(
          [target.x, target.y + 1.2, target.z],
          [desired.x, desired.y, desired.z],
        );
        if (hitDist !== null && hitDist < dist) {
          const ratio = Math.max(0.25, (hitDist - 0.3) / Math.max(0.5, dist));
          effX = target.x + (desired.x - target.x) * ratio;
          effY = target.y + 1.2 + (desired.y - (target.y + 1.2)) * ratio;
          effZ = target.z + (desired.z - target.z) * ratio;
          occlusionPullback = Number((dist - hitDist).toFixed(3));
        }
      }

      const posX = damp(state.posX, effX, damping, fixedDt);
      const posY = damp(state.posY, effY, damping, fixedDt);
      const posZ = damp(state.posZ, effZ, damping, fixedDt);
      const lookX = damp(state.lookX, desired.lookX, damping * 1.25, fixedDt);
      const lookY = damp(state.lookY, desired.lookY, damping * 1.25, fixedDt);
      const lookZ = damp(state.lookZ, desired.lookZ, damping * 1.25, fixedDt);

      const boostFactor = target.boosting ? Math.max(0.7, target.boost ?? 1) : (target.boost ?? 0);
      const desiredFov = baseFov + (reducedMotion ? 0 : boostFovKick * boostFactor);
      const currentFov = damp(state.currentFov, desiredFov, damping * 0.85, fixedDt);
      const lateralOffset = damp(state.lateralOffset, desired.lateral, damping * 0.7, fixedDt);
      const trauma = Math.max(0, state.trauma * Math.exp(-2.4 * fixedDt));
      const lagMeters = Math.hypot(posX - effX, posY - effY, posZ - effZ);

      return {
        state: {
          posX,
          posY,
          posZ,
          lookX,
          lookY,
          lookZ,
          currentFov,
          lateralOffset,
          trauma,
          occlusionPullback,
          lagMeters,
          peakFov: Math.max(state.peakFov, currentFov),
          tick: ctx.tick,
        },
        events:
          occlusionPullback > 0.1
            ? [
                {
                  kind: "camera_occlusion_pullback",
                  tick: ctx.tick,
                  sourceModuleId: moduleId,
                  channel: "gameplay",
                  intensity: occlusionPullback,
                },
              ]
            : [],
      };
    },

    snapshot(state): RuntimeVersionedModuleState {
      return { moduleId, schemaVersion: 1, tick: state.tick, data: { ...state } };
    },

    restore(snap): FollowCamera3CCapabilityState {
      return { ...(snap.data as FollowCamera3CCapabilityState) };
    },

    migrate(oldState, oldSchemaVersion): RuntimeMigrationResult<FollowCamera3CCapabilityState> {
      if (oldSchemaVersion === 1) return this.restore(oldState);
      return { kind: "restart_required", reason: `Unsupported follow-camera schema ${oldSchemaVersion}` };
    },

    present(readonlyState, _interpolation, _viewContext) {
      // The simulation solver is authoritative in both rig and plain-camera modes.
      // Updating the legacy rig here would run a second, frame-rate-dependent solver.
      if (options.camera) {
        if (options.cameraStager) {
          const stagerState = options.cameraStager.getState();
          if (stagerState.targetShot !== "core_action") {
            options.cameraStager.applyToCamera(options.camera);
            return;
          }
        }
        let px = readonlyState.posX;
        let py = readonlyState.posY;
        let pz = readonlyState.posZ;
        let ly = readonlyState.lookY;
        let fov = readonlyState.currentFov;

        if (options.portraitSafeFrame !== false && options.camera.aspect > 0 && options.camera.aspect < 0.99) {
          const shot = RUNTIME_ART_RECIPE_BINDINGS["kinetic-arcade-coastal"].cameraComposition.coreAction;
          const dx = px - readonlyState.lookX;
          const dy = py - readonlyState.lookY;
          const dz = pz - readonlyState.lookZ;
          const baseDist = Math.max(0.5, Math.hypot(dx, dy, dz));
          const safe = computeCraftCameraSafeFrame(
            { ...shot, distance: baseDist, fov },
            { width: Math.round(options.camera.aspect * 1000), height: 1000 },
          );
          const scale = safe.effectiveDistance / baseDist;
          px = readonlyState.lookX + dx * scale;
          py = readonlyState.lookY + dy * (1 + (scale - 1) * 0.45);
          pz = readonlyState.lookZ + dz * scale;
          ly = readonlyState.lookY + safe.verticalLookBiasMeters;
          fov = safe.effectiveFov;
        }

        options.camera.position.set(px, py, pz);
        options.camera.fov = fov;
        options.camera.updateProjectionMatrix();
        options.camera.lookAt(readonlyState.lookX, ly, readonlyState.lookZ);
      }
    },

    getDiagnostics(state) {
      return {
        cameraFov: Number(state.currentFov.toFixed(2)),
        cameraPeakFov: Number(state.peakFov.toFixed(2)),
        cameraLagMeters: Number(state.lagMeters.toFixed(3)),
        cameraLateralOffset: Number(state.lateralOffset.toFixed(3)),
        cameraOcclusionPullback: Number(state.occlusionPullback.toFixed(3)),
      };
    },
  };

  return {
    module: options.targetProvider || options.occlusionDistanceProvider ? markOpaqueRuntimeModule(module) : module,
    getRigHandle: () => rig,
  };
}
