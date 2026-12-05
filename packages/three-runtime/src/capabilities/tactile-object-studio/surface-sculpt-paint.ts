import * as THREE from "three";
import { markOpaqueRuntimeModule } from "../../runtime-session.js";
import type {
  RuntimeBehaviorModule,
  RuntimeBehaviorStepOutput,
  RuntimeDeclaredParameterSpec,
  RuntimeMigrationResult,
  RuntimeSimulationEvent,
  RuntimeVersionedModuleState,
  RuntimeViewContext,
} from "../../runtime-session.js";

export const SURFACE_SCULPT_PAINT_PARAMETERS: readonly RuntimeDeclaredParameterSpec[] = [
  {
    key: "clayResistance",
    label: "泥料阻力手感",
    ownerComponent: "surface-sculpt-paint",
    type: "number",
    unit: "x",
    min: 0.25,
    max: 2.5,
    step: 0.05,
    defaultValue: 1.0,
    applyPolicy: "live",
    dependencyDomains: ["tactile_craft", "simulation"],
    impactScope: "declared_param",
  },
  {
    key: "brushRadius",
    label: "推塑笔刷范围",
    ownerComponent: "surface-sculpt-paint",
    type: "number",
    unit: "band",
    min: 0.08,
    max: 0.45,
    step: 0.02,
    defaultValue: 0.2,
    applyPolicy: "live",
    dependencyDomains: ["tactile_craft", "input"],
    impactScope: "declared_param",
  },
  {
    key: "brushStrength",
    label: "推塑力度",
    ownerComponent: "surface-sculpt-paint",
    type: "number",
    unit: "m/s",
    min: 0.05,
    max: 0.65,
    step: 0.05,
    defaultValue: 0.25,
    applyPolicy: "live",
    dependencyDomains: ["tactile_craft", "simulation"],
    impactScope: "declared_param",
  },
  {
    key: "wheelSpinRpm",
    label: "陶轮转速",
    ownerComponent: "surface-sculpt-paint",
    type: "number",
    unit: "rpm",
    min: 0,
    max: 120,
    step: 5,
    defaultValue: 45,
    applyPolicy: "live",
    dependencyDomains: ["tactile_craft", "audio"],
    impactScope: "declared_param",
  },
  {
    key: "profileRingCount",
    label: "纵截面环数",
    ownerComponent: "surface-sculpt-paint",
    type: "number",
    unit: "rings",
    min: 6,
    max: 24,
    step: 2,
    defaultValue: 12,
    applyPolicy: "next_restart",
    dependencyDomains: ["tactile_craft", "scene"],
    impactScope: "declared_param",
  },
];

export interface SurfaceSculptStrokeBackup {
  readonly radii: readonly number[];
  readonly glazeBands: readonly (string | null)[];
}

export interface SurfaceSculptPaintState {
  readonly tick: number;
  readonly wheelAngleRad: number;
  readonly radii: readonly number[];
  readonly glazeBands: readonly (string | null)[];
  readonly history: readonly SurfaceSculptStrokeBackup[];
  readonly strokeCount: number;
  readonly undoStrokeCount: number;
  readonly overthinWarnings: number;
  readonly totalDeformationMeters: number;
}

export interface SurfaceSculptPaintOptions {
  readonly moduleId?: string;
  readonly initialRadius?: number;
  readonly minWallRadius?: number;
  readonly maxWallRadius?: number;
  readonly vesselHeight?: number;
  readonly activeGlazeColorProvider?: () => string;
  readonly onPresent?: (state: Readonly<SurfaceSculptPaintState>, view: RuntimeViewContext) => void;
}

function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

/**
 * Pure deterministic Three.js `LatheGeometry` profile point builder from radial craft state.
 */
export function buildSculptLathePoints(
  radii: readonly number[],
  vesselHeight = 1.6,
): THREE.Vector2[] {
  const n = Math.max(2, radii.length);
  return radii.map((r, idx) => new THREE.Vector2(Math.max(0.08, r), (idx / (n - 1)) * vesselHeight));
}

function computeProfileSmoothness(radii: readonly number[]): number {
  if (radii.length < 3) return 1;
  let roughnessSum = 0;
  for (let i = 1; i < radii.length - 1; i++) {
    const secondDiff = Math.abs(radii[i - 1]! - 2 * radii[i]! + radii[i + 1]!);
    roughnessSum += secondDiff;
  }
  const avg = roughnessSum / (radii.length - 2);
  return Number(clamp(1 - avg * 4, 0, 1).toFixed(4));
}

/**
 * Composable tactile surface sculpting & glaze painting capability.
 * Fully deterministic and snapshot-serializable (supports stroke undo, wall-thinning warnings, smoothness & glaze telemetry).
 */
export function createSurfaceSculptPaintCapability(
  options: SurfaceSculptPaintOptions = {},
): RuntimeBehaviorModule<SurfaceSculptPaintState> {
  options = { ...options };
  const moduleId = options.moduleId?.trim() || "cap.tactile-studio.sculpt-paint";
  const baseRadius = options.initialRadius ?? 0.55;
  const minWall = options.minWallRadius ?? 0.18;
  const maxWall = options.maxWallRadius ?? 1.15;

  const module: RuntimeBehaviorModule<SurfaceSculptPaintState> = {
    contract: {
      id: moduleId,
      version: "1.0.0",
      stateSchemaVersion: 1,
      capabilityMode: options.activeGlazeColorProvider ? "opaque_unknown" : "controlled",
      declaredCapabilities: [
        "tactile.surface_deform",
        "tactile.glaze_paint",
        "tactile.stroke_undo",
        "tactile.feel_diagnostics",
      ],
      declaredEditableProps: [],
      declaredParameters: SURFACE_SCULPT_PAINT_PARAMETERS,
    },

    init(ctx) {
      const ringCountRaw = ctx.getParam("profileRingCount");
      const ringCount =
        typeof ringCountRaw === "number" ? clamp(Math.round(ringCountRaw), 6, 24) : 12;
      return {
        tick: 0,
        wheelAngleRad: 0,
        radii: Array.from({ length: ringCount }, () => baseRadius),
        glazeBands: Array.from({ length: ringCount }, () => null),
        history: [],
        strokeCount: 0,
        undoStrokeCount: 0,
        overthinWarnings: 0,
        totalDeformationMeters: 0,
      };
    },

    step(state, actions, fixedDt, ctx): RuntimeBehaviorStepOutput<SurfaceSculptPaintState> {
      const resistance = (ctx.getParam("clayResistance") as number | undefined) ?? 1.0;
      const brushRadius = (ctx.getParam("brushRadius") as number | undefined) ?? 0.2;
      const brushStrength = (ctx.getParam("brushStrength") as number | undefined) ?? 0.25;
      const wheelRpm = (ctx.getParam("wheelSpinRpm") as number | undefined) ?? 45;

      const wheelAngleRad = state.wheelAngleRad + ((wheelRpm * Math.PI * 2) / 60) * fixedDt;
      let radii = [...state.radii];
      let glazeBands = [...state.glazeBands];
      const history = [...state.history];
      let strokeCount = state.strokeCount;
      let undoStrokeCount = state.undoStrokeCount;
      let overthinWarnings = state.overthinWarnings;
      let totalDeformationMeters = state.totalDeformationMeters;
      const events: RuntimeSimulationEvent[] = [];

      const pushHistory = () => {
        history.push({ radii: [...radii], glazeBands: [...glazeBands] });
        if (history.length > 24) history.shift();
      };

      for (const ev of actions) {
        if (ev.actionId === "undo_stroke" && (ev.pressed || ev.value > 0)) {
          const prev = history.pop();
          if (prev) {
            radii = [...prev.radii];
            glazeBands = [...prev.glazeBands];
            undoStrokeCount += 1;
            events.push({
              kind: "sculpt_stroke_undone",
              tick: ctx.tick,
              sourceModuleId: moduleId,
              channel: "audio",
            });
          } else {
            ctx.recordMispress("empty_sculpt_undo");
          }
        } else if (ev.actionId === "sculpt_push" && Math.abs(ev.value) > 1e-4) {
          if (ev.pressed) {
            pushHistory();
            strokeCount += 1;
          }
          const bandY = clamp(ev.y ?? 0.5, 0, 1);
          const n = radii.length;
          let stepDeform = 0;
          let hitMinWall = false;
          for (let i = 0; i < n; i++) {
            const normY = i / Math.max(1, n - 1);
            const dist = Math.abs(normY - bandY);
            if (dist > brushRadius) continue;
            const falloff = Math.cos((dist / brushRadius) * (Math.PI * 0.5));
            const delta = (ev.value * brushStrength * falloff * fixedDt) / Math.max(0.2, resistance);
            const rawNext = radii[i]! + delta;
            if (rawNext < minWall) hitMinWall = true;
            const clamped = clamp(rawNext, minWall, maxWall);
            stepDeform += Math.abs(clamped - radii[i]!);
            radii[i] = Number(clamped.toFixed(5));
          }
          totalDeformationMeters += stepDeform;
          if (hitMinWall) {
            overthinWarnings += 1;
            ctx.recordMispress("clay_wall_overthin");
            events.push({
              kind: "clay_overthin_warning",
              tick: ctx.tick,
              sourceModuleId: moduleId,
              channel: "error",
              intensity: 1,
            });
          } else if (stepDeform > 1e-5) {
            events.push({
              kind: "sculpt_deform",
              tick: ctx.tick,
              sourceModuleId: moduleId,
              channel: "audio",
              intensity: Number(Math.min(1, stepDeform * 40).toFixed(3)),
            });
          }
        } else if (ev.actionId === "sculpt_smooth" && ev.value > 0) {
          if (ev.pressed) {
            pushHistory();
            strokeCount += 1;
          }
          const smoothed = [...radii];
          const blend = clamp(0.25 / Math.max(0.25, resistance), 0.05, 0.5);
          for (let i = 1; i < radii.length - 1; i++) {
            const avg = (radii[i - 1]! + radii[i]! + radii[i + 1]!) / 3;
            smoothed[i] = Number((radii[i]! + (avg - radii[i]!) * blend).toFixed(5));
          }
          radii = smoothed;
          events.push({
            kind: "sculpt_smoothed",
            tick: ctx.tick,
            sourceModuleId: moduleId,
            channel: "audio",
          });
        } else if (ev.actionId === "paint_glaze" && ev.value > 0) {
          if (ev.pressed) {
            pushHistory();
            strokeCount += 1;
          }
          const bandY = clamp(ev.y ?? 0.5, 0, 1);
          const recipeAccent = ctx.getArtRecipe()?.palette.accent ?? "#3d6e70";
          const glazeColor = options.activeGlazeColorProvider?.() ?? recipeAccent;
          let painted = 0;
          const n = glazeBands.length;
          for (let i = 0; i < n; i++) {
            const normY = i / Math.max(1, n - 1);
            if (Math.abs(normY - bandY) <= brushRadius) {
              glazeBands[i] = glazeColor;
              painted += 1;
            }
          }
          if (painted > 0) {
            events.push({
              kind: "glaze_band_painted",
              tick: ctx.tick,
              sourceModuleId: moduleId,
              channel: "vfx",
              payload: { color: glazeColor, bandsPainted: painted },
            });
          }
        }
      }

      return {
        state: {
          tick: ctx.tick,
          wheelAngleRad,
          radii,
          glazeBands,
          history,
          strokeCount,
          undoStrokeCount,
          overthinWarnings,
          totalDeformationMeters,
        },
        events,
      };
    },

    snapshot(state): RuntimeVersionedModuleState {
      return {
        moduleId,
        schemaVersion: 1,
        tick: state.tick,
        data: structuredClone(state),
      };
    },

    restore(snap): SurfaceSculptPaintState {
      return structuredClone(snap.data) as SurfaceSculptPaintState;
    },

    migrate(oldState, oldSchemaVersion): RuntimeMigrationResult<SurfaceSculptPaintState> {
      if (oldSchemaVersion === 1) return this.restore(oldState);
      return { kind: "restart_required", reason: `Unsupported surface-sculpt-paint schema ${oldSchemaVersion}` };
    },

    present(readonlyState, _interpolation, viewContext) {
      options.onPresent?.(readonlyState, viewContext);
    },

    getDiagnostics(state) {
      const sum = state.radii.reduce((acc, r) => acc + r, 0);
      const meanRadius = state.radii.length > 0 ? sum / state.radii.length : 0;
      const minRadius = state.radii.length > 0 ? Math.min(...state.radii) : 0;
      const maxRadius = state.radii.length > 0 ? Math.max(...state.radii) : 0;
      const glazed = state.glazeBands.filter((c) => c !== null).length;
      const glazeCoverageRatio = state.glazeBands.length > 0 ? glazed / state.glazeBands.length : 0;
      return {
        ringCount: state.radii.length,
        meanRadiusMeters: Number(meanRadius.toFixed(4)),
        minRadiusMeters: Number(minRadius.toFixed(4)),
        maxRadiusMeters: Number(maxRadius.toFixed(4)),
        profileSmoothness: computeProfileSmoothness(state.radii),
        glazeCoverageRatio: Number(glazeCoverageRatio.toFixed(4)),
        totalDeformationMeters: Number(state.totalDeformationMeters.toFixed(4)),
        strokeCount: state.strokeCount,
        undoStrokeCount: state.undoStrokeCount,
        overthinWarnings: state.overthinWarnings,
      };
    },
  };
  return options.activeGlazeColorProvider ? markOpaqueRuntimeModule(module) : module;
}
