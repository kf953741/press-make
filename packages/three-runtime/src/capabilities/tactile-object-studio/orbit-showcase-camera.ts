import type * as THREE from "three";
import {
  computeCraftCameraSafeFrame,
  type CraftCameraStagerHandle,
} from "../../craft/camera-staging.js";
import { RUNTIME_ART_RECIPE_BINDINGS } from "../../look-spec-adapter.js";
import type {
  RuntimeBehaviorModule,
  RuntimeBehaviorStepOutput,
  RuntimeDeclaredParameterSpec,
  RuntimeMigrationResult,
  RuntimeSimulationEvent,
  RuntimeVersionedModuleState,
  RuntimeViewContext,
} from "../../runtime-session.js";

export const ORBIT_SHOWCASE_CAMERA_PARAMETERS: readonly RuntimeDeclaredParameterSpec[] = [
  {
    key: "orbitDistance",
    label: "展台镜头距离",
    ownerComponent: "orbit-showcase-camera",
    type: "number",
    unit: "m",
    min: 1.8,
    max: 12.0,
    step: 0.1,
    defaultValue: 3.9,
    applyPolicy: "live",
    dependencyDomains: ["camera"],
    impactScope: "declared_param",
    aliases: ["镜头距离", "distance"],
  },
  {
    key: "orbitDamping",
    label: "旋转阻尼手感",
    ownerComponent: "orbit-showcase-camera",
    type: "number",
    unit: "1/s",
    min: 1.5,
    max: 20.0,
    step: 0.5,
    defaultValue: 8.5,
    applyPolicy: "live",
    dependencyDomains: ["camera", "input"],
    impactScope: "declared_param",
    aliases: ["damping", "阻尼"],
  },
  {
    key: "dragSensitivity",
    label: "拖拽旋转灵敏度",
    ownerComponent: "orbit-showcase-camera",
    type: "number",
    unit: "rad/u",
    min: 0.2,
    max: 3.0,
    step: 0.1,
    defaultValue: 1.1,
    applyPolicy: "live",
    dependencyDomains: ["input", "camera"],
    impactScope: "declared_param",
  },
  {
    key: "turntableSpeed",
    label: "转台自动旋转速度",
    ownerComponent: "orbit-showcase-camera",
    type: "number",
    unit: "rad/s",
    min: -2.0,
    max: 2.0,
    step: 0.05,
    defaultValue: 0.25,
    applyPolicy: "live",
    dependencyDomains: ["camera", "scene"],
    impactScope: "declared_param",
  },
  {
    key: "showcaseFov",
    label: "展台镜头视野角",
    ownerComponent: "orbit-showcase-camera",
    type: "number",
    unit: "deg",
    min: 24,
    max: 65,
    step: 1,
    defaultValue: 38,
    applyPolicy: "live",
    dependencyDomains: ["camera"],
    impactScope: "declared_param",
    aliases: ["fov"],
  },
];

export interface OrbitShowcaseCameraState {
  readonly tick: number;
  readonly yaw: number;
  readonly targetYaw: number;
  readonly pitch: number;
  readonly targetPitch: number;
  readonly distance: number;
  readonly targetDistance: number;
  readonly fov: number;
  readonly turntableActive: boolean;
  readonly angularVelocity: number;
  readonly peakAngularVelocity: number;
  readonly settleResidualRad: number;
  readonly totalDragEvents: number;
}

export interface OrbitShowcaseCameraOptions {
  readonly moduleId?: string;
  readonly focusPoint?: readonly [number, number, number];
  readonly minPitch?: number;
  readonly maxPitch?: number;
  readonly camera?: THREE.PerspectiveCamera;
  /** Optional 3-shot cinematic camera stager (`opening` / `core_action` / `climax_result`). */
  readonly cameraStager?: CraftCameraStagerHandle;
  /** Automatically apply 9:16 portrait safe-frame pullback when camera aspect < 1 (default true). */
  readonly portraitSafeFrame?: boolean;
  readonly onPresent?: (state: Readonly<OrbitShowcaseCameraState>, view: RuntimeViewContext) => void;
}

function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

function damp(current: number, target: number, lambda: number, dt: number): number {
  return current + (target - current) * (1 - Math.exp(-Math.max(0.1, lambda) * dt));
}

/**
 * Composable tactile orbit turntable & showcase camera capability.
 * Supports smooth damped drag rotation, zoom clamps, auto-turntable toggle, ArtRecipe camera composition defaults,
 * and quantitative orbit damping/settle feel telemetry.
 */
export function createOrbitShowcaseCameraCapability(
  options: OrbitShowcaseCameraOptions = {},
): RuntimeBehaviorModule<OrbitShowcaseCameraState> {
  options = { ...options, ...(options.focusPoint ? { focusPoint: [...options.focusPoint] } : {}) };
  const moduleId = options.moduleId?.trim() || "cap.tactile-studio.orbit-camera";
  const focus = options.focusPoint ?? [0, 0.9, 0];
  const minPitch = options.minPitch ?? 0.08;
  const maxPitch = options.maxPitch ?? 1.28;

  return {
    contract: {
      id: moduleId,
      version: "1.0.0",
      stateSchemaVersion: 1,
      capabilityMode: "controlled",
      declaredCapabilities: ["camera.orbit_showcase", "camera.damped_turntable", "camera.feel_telemetry"],
      declaredEditableProps: [],
      declaredParameters: ORBIT_SHOWCASE_CAMERA_PARAMETERS,
    },

    init(ctx) {
      const shot = ctx.getArtRecipe()?.cameraComposition.coreAction;
      const dist =
        typeof ctx.getParam("orbitDistance") === "number"
          ? (ctx.getParam("orbitDistance") as number)
          : (shot?.distance ?? 3.9);
      const fov =
        typeof ctx.getParam("showcaseFov") === "number"
          ? (ctx.getParam("showcaseFov") as number)
          : (shot?.fov ?? 38);
      const initYaw = ((shot?.yawOffsetDeg ?? 0) * Math.PI) / 180;
      const initPitch = clamp(((shot?.pitchDeg ?? 18) * Math.PI) / 180, minPitch, maxPitch);
      return {
        tick: 0,
        yaw: initYaw,
        targetYaw: initYaw,
        pitch: initPitch,
        targetPitch: initPitch,
        distance: dist,
        targetDistance: dist,
        fov,
        turntableActive: true,
        angularVelocity: 0,
        peakAngularVelocity: 0,
        settleResidualRad: 0,
        totalDragEvents: 0,
      };
    },

    step(state, actions, fixedDt, ctx): RuntimeBehaviorStepOutput<OrbitShowcaseCameraState> {
      const damping = (ctx.getParam("orbitDamping") as number | undefined) ?? 8.5;
      const sensitivity = (ctx.getParam("dragSensitivity") as number | undefined) ?? 1.1;
      const turntableSpeed = (ctx.getParam("turntableSpeed") as number | undefined) ?? 0.25;
      const fov = (ctx.getParam("showcaseFov") as number | undefined) ?? state.fov;

      let targetYaw = state.targetYaw;
      let targetPitch = state.targetPitch;
      let targetDistance = state.targetDistance;
      let turntableActive = state.turntableActive;
      let draggedThisTick = false;
      const events: RuntimeSimulationEvent[] = [];

      for (const ev of actions) {
        if (ev.actionId === "orbit_drag") {
          const dx = ev.x ?? ev.value;
          const dy = ev.y ?? 0;
          if (Math.abs(dx) > 1e-5 || Math.abs(dy) > 1e-5) {
            targetYaw += dx * sensitivity;
            targetPitch = clamp(targetPitch + dy * sensitivity * 0.6, minPitch, maxPitch);
            draggedThisTick = true;
          }
        } else if (ev.actionId === "orbit_x") {
          if (Math.abs(ev.value) > 1e-5) {
            targetYaw += ev.value * sensitivity;
            draggedThisTick = true;
          }
        } else if (ev.actionId === "orbit_y") {
          if (Math.abs(ev.value) > 1e-5) {
            targetPitch = clamp(targetPitch + ev.value * sensitivity * 0.6, minPitch, maxPitch);
            draggedThisTick = true;
          }
        } else if (ev.actionId === "zoom_delta") {
          targetDistance = clamp(targetDistance + ev.value, 1.8, 12.0);
        } else if (ev.actionId === "turntable_toggle" && (ev.pressed || ev.value > 0)) {
          turntableActive = !turntableActive;
          events.push({
            kind: "turntable_toggled",
            tick: ctx.tick,
            sourceModuleId: moduleId,
            channel: "audio",
            payload: { active: turntableActive },
          });
        }
      }

      if (!draggedThisTick && turntableActive && Math.abs(turntableSpeed) > 1e-4) {
        targetYaw += turntableSpeed * fixedDt;
      }

      const nextYaw = damp(state.yaw, targetYaw, damping, fixedDt);
      const nextPitch = damp(state.pitch, targetPitch, damping, fixedDt);
      const nextDist = damp(state.distance, targetDistance, damping, fixedDt);
      const angularVelocity = Math.abs(nextYaw - state.yaw) / Math.max(0.001, fixedDt);
      const settleResidualRad = Math.abs(targetYaw - nextYaw) + Math.abs(targetPitch - nextPitch);

      if (draggedThisTick) {
        events.push({
          kind: "orbit_drag_response",
          tick: ctx.tick,
          sourceModuleId: moduleId,
          channel: "gameplay",
          intensity: Number(Math.min(2, angularVelocity).toFixed(3)),
        });
      }

      return {
        state: {
          tick: ctx.tick,
          yaw: nextYaw,
          targetYaw,
          pitch: nextPitch,
          targetPitch,
          distance: nextDist,
          targetDistance,
          fov,
          turntableActive,
          angularVelocity,
          peakAngularVelocity: Math.max(state.peakAngularVelocity, angularVelocity),
          settleResidualRad,
          totalDragEvents: state.totalDragEvents + (draggedThisTick ? 1 : 0),
        },
        events,
      };
    },

    snapshot(state): RuntimeVersionedModuleState {
      return { moduleId, schemaVersion: 1, tick: state.tick, data: { ...state } };
    },

    onParamChange(state, patch) {
      return { ...state, ...(typeof patch.orbitDistance === "number" ? { targetDistance: patch.orbitDistance } : {}) };
    },

    restore(snap): OrbitShowcaseCameraState {
      return { ...(snap.data as OrbitShowcaseCameraState) };
    },

    migrate(oldState, oldSchemaVersion): RuntimeMigrationResult<OrbitShowcaseCameraState> {
      if (oldSchemaVersion === 1) return this.restore(oldState);
      return { kind: "restart_required", reason: `Unsupported orbit-showcase-camera schema ${oldSchemaVersion}` };
    },

    present(readonlyState, _interpolation, viewContext) {
      if (options.camera) {
        if (options.cameraStager && options.cameraStager.getState().targetShot !== "core_action") {
          options.cameraStager.applyToCamera(options.camera);
          options.onPresent?.(readonlyState, viewContext);
          return;
        }
        let dist = readonlyState.distance;
        let fov = readonlyState.fov;
        let lookY = focus[1];
        if (options.portraitSafeFrame !== false && options.camera.aspect > 0 && options.camera.aspect < 0.99) {
          const baseShot = RUNTIME_ART_RECIPE_BINDINGS["sunlit-craft-ceramic"].cameraComposition.coreAction;
          const safe = computeCraftCameraSafeFrame(
            { ...baseShot, distance: dist, fov },
            { width: Math.round(options.camera.aspect * 1000), height: 1000 },
          );
          dist = safe.effectiveDistance;
          fov = safe.effectiveFov;
          lookY = focus[1] + safe.verticalLookBiasMeters;
        }
        const horiz = Math.cos(readonlyState.pitch) * dist;
        const x = focus[0] + Math.sin(readonlyState.yaw) * horiz;
        const y = focus[1] + Math.sin(readonlyState.pitch) * dist;
        const z = focus[2] + Math.cos(readonlyState.yaw) * horiz;
        options.camera.position.set(x, y, z);
        if (Math.abs(options.camera.fov - fov) > 0.05) {
          options.camera.fov = fov;
          options.camera.updateProjectionMatrix();
        }
        options.camera.lookAt(focus[0], lookY, focus[2]);
      }
      options.onPresent?.(readonlyState, viewContext);
    },

    getDiagnostics(state) {
      return {
        orbitYawRad: Number(state.yaw.toFixed(4)),
        orbitPitchRad: Number(state.pitch.toFixed(4)),
        orbitDistanceMeters: Number(state.distance.toFixed(3)),
        orbitAngularVelRadPerSec: Number(state.angularVelocity.toFixed(4)),
        orbitPeakAngularVel: Number(state.peakAngularVelocity.toFixed(4)),
        orbitSettleResidualRad: Number(state.settleResidualRad.toFixed(5)),
        orbitDragEvents: state.totalDragEvents,
      };
    },
  };
}
