import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { LocalCasStore, MediaJobJournal, generateProceduralGlbBuffer, inspectGlbBuffer } from "@pressmake/core";
import { EditableEntityBindingSchema, TuningParamSpecSchema, canonicalJson } from "@pressmake/protocol";
import { sha256Hex } from "@pressmake/protocol/node";
import {
  createRuntimeSession,
  type RuntimeBehaviorModule,
  type RuntimeGameDocument,
  type RuntimeSession,
  type RuntimeSessionSnapshot,
  type RuntimeSimulationEvent,
} from "@pressmake/three-runtime/runtime-session";
import {
  createDriftFeedbackCapability,
  createDrivingPhysicsCapability,
  createFollowCamera3CCapability,
  type DrivingPhysicsState,
} from "@pressmake/three-runtime/capabilities/action-driving";
import {
  createOrbitShowcaseCameraCapability,
  createSurfaceSculptPaintCapability,
  createTactileMaterialCraftCapability,
  type SurfaceSculptPaintState,
} from "@pressmake/three-runtime/capabilities/tactile-object-studio";
import {
  createMechanismGraphCapability,
  createTurnOrTickPuzzleCapability,
  type MechanismGraphState,
} from "@pressmake/three-runtime/capabilities/rule-puzzle-mechanics";
import { StudioHost } from "../host.js";
import { IncrementalModuleCompiler } from "../session/incremental-module-compiler.js";
import { CreatorSession, createMediaJobAndIntakeAssetVerifier } from "../session/creator-session.js";
import { verifyCheckpointAssetBindings } from "../session/host-session-ops.js";
import {
  VERIFICATION_MILESTONE_KINDS,
  VerificationScheduler,
  buildFourLayerQualificationReport,
  createRuntimeSessionVerificationDriver,
  type SharedVerificationSuite,
  type VerificationContentIdentity,
  type VerificationMilestoneKind,
} from "./index.js";

// ============================================================================
// Evolution Ledger & Shared Harness Helpers
// ============================================================================

interface EvolutionRoundRecord {
  readonly round: number;
  readonly kind:
    | "declared_param"
    | "object_prop"
    | "art_recipe_switch"
    | "undo"
    | "redo"
    | "behavior_hot_swap"
    | "asset_slot_adopt"
    | "checkpoint_seal"
    | "checkpoint_rollback"
    | "regression_inject";
  readonly operationId: string;
  readonly documentRevisionBefore: number;
  readonly documentRevisionAfter: number;
  readonly impactScope: "declared_param" | "object_prop" | "asset_slot" | "behavior_code" | "unknown";
  readonly moduleReceiptId?: string;
  readonly checkpointId?: string;
  readonly verificationPassed: boolean;
  readonly failedMilestones: readonly VerificationMilestoneKind[];
}

interface SealedEvolutionCheckpoint {
  readonly checkpointId: string;
  readonly round: number;
  readonly documentRevision: number;
  readonly sourceRev: string;
  readonly codeDigest: string;
}

function visualVariant(version: number): Buffer {
  return generateProceduralGlbBuffer({ preset: "coin", seed: 1, primaryHex: ["#A3A3A3", "#F59E0B", "#38BDF8"][version - 1]! }).glbBuffer;
}

function computeContentIdentityFromSession(
  session: RuntimeSession,
  codeDigest: string,
): VerificationContentIdentity {
  const snap = session.snapshot();
  return {
    documentHash: sha256Hex(
      canonicalJson({
        documentRevision: snap.documentRevision,
        artRecipeId: snap.artRecipeId ?? null,
        paramValues: snap.paramValues,
        entityProps: snap.entityProps,
      }),
    ),
    codeHash: codeDigest,
    runtimePackVersion: "three-runtime@2.0.0-phase3",
    assetSetHash: sha256Hex(canonicalJson(snap.assetSlots ?? [])),
  };
}

function assertDocumentInvariants(session: RuntimeSession, expectedMinRev: number): void {
  const snap = session.snapshot();
  const diag = session.getDiagnostics();
  expect(snap.documentRevision).toBeGreaterThanOrEqual(expectedMinRev);
  expect(Number.isFinite(snap.elapsedSec)).toBe(true);
  expect(Number.isFinite(diag.tick)).toBe(true);
  expect(session.getArtRecipe()).not.toBeNull();
  for (const val of Object.values(snap.paramValues)) {
    if (typeof val === "number") {
      expect(Number.isFinite(val)).toBe(true);
    }
  }
  for (const metrics of Object.values(diag.moduleMetrics)) {
    for (const v of Object.values(metrics)) {
      if (typeof v === "number") {
        expect(Number.isFinite(v)).toBe(true);
      }
    }
  }
}

// ============================================================================
// WORK 1: Action Driving 3C (Sunburst Drift Circuit)
// ============================================================================

interface DrivingRuleState {
  readonly tick: number;
  readonly comboScore: number;
  readonly prevBoosts: number;
  readonly wrongInputs: number;
  readonly recoveredFromWall: boolean;
  readonly cleared: boolean;
  readonly restartedCount: number;
}

function createDrivingRuleModule(opts?: {
  version?: string;
  schemaVersion?: number;
  scoreScale?: number;
  brokenScoring?: boolean;
}): RuntimeBehaviorModule<DrivingRuleState> {
  const id = "game.sunburst-circuit.evolution-rule";
  const schemaVersion = opts?.schemaVersion ?? 1;
  const scoreScale = opts?.scoreScale ?? 1;
  const brokenScoring = opts?.brokenScoring ?? false;
  return {
    contract: {
      id,
      version: opts?.version ?? "1.0.0",
      stateSchemaVersion: schemaVersion,
      capabilityMode: "controlled",
      declaredCapabilities: ["game.drift_combo_scoring"],
      declaredEditableProps: [],
      declaredParameters: [],
    },
    init: () => ({
      tick: 0,
      comboScore: 0,
      prevBoosts: 0,
      wrongInputs: 0,
      recoveredFromWall: false,
      cleared: false,
      restartedCount: 0,
    }),
    step(state, actions, fixedDt, ctx) {
      const ds = ctx.getModuleState<DrivingPhysicsState>("cap.action-driving.physics")?.controllerSnapshot.state;
      const events: RuntimeSimulationEvent[] = [];
      let comboScore = state.comboScore;
      let prevBoosts = state.prevBoosts;
      let wrongInputs = state.wrongInputs;
      let recoveredFromWall = state.recoveredFromWall;
      let cleared = state.cleared;
      let restartedCount = state.restartedCount;

      for (const a of actions) {
        if (a.actionId === "wrong_reverse_wall") {
          wrongInputs += 1;
          ctx.recordMispress("reverse_into_wall");
          events.push({ kind: "wall_scrape_error", tick: ctx.tick, sourceModuleId: id, channel: "error" });
        } else if (a.actionId === "recover_centerline" && wrongInputs > 0) {
          recoveredFromWall = true;
          events.push({ kind: "recovered_centerline", tick: ctx.tick, sourceModuleId: id, channel: "milestone" });
        } else if (a.actionId === "restart_lap") {
          comboScore = 0;
          wrongInputs = 0;
          recoveredFromWall = false;
          cleared = false;
          restartedCount += 1;
          events.push({ kind: "lap_restarted", tick: ctx.tick, sourceModuleId: id, channel: "milestone" });
        }
      }

      if (ds && !brokenScoring) {
        if (ds.speed > 4) {
          comboScore += ds.speed * fixedDt * 6 * scoreScale;
        }
        if (ds.drifting && Math.abs(ds.slipAngle) > 0.08) {
          comboScore += Math.abs(ds.slipAngle) * ds.speed * fixedDt * 24 * scoreScale;
        }
        const totalBoosts = ds.miniBoostCount + ds.nitroCount;
        if (totalBoosts > prevBoosts) {
          comboScore += 80 * scoreScale;
          prevBoosts = totalBoosts;
          events.push({ kind: "drift_boost_combo", tick: ctx.tick, sourceModuleId: id, channel: "milestone" });
        }
        if (comboScore >= 60 && !cleared) {
          cleared = true;
          events.push({ kind: "circuit_goal_cleared", tick: ctx.tick, sourceModuleId: id, channel: "milestone" });
        }
      }

      return {
        state: {
          tick: ctx.tick,
          comboScore: Number(comboScore.toFixed(2)),
          prevBoosts,
          wrongInputs,
          recoveredFromWall,
          cleared,
          restartedCount,
        },
        events,
      };
    },
    snapshot: (s) => ({ moduleId: id, schemaVersion, tick: s.tick, data: { ...s } }),
    restore: (snap) => ({ ...(snap.data as DrivingRuleState) }),
    migrate: (old) => ({ ...(old.data as DrivingRuleState) }),
    present() {},
    getDiagnostics: (s) => ({
      comboScore: s.comboScore,
      wrongInputs: s.wrongInputs,
      recoveredFromWall: s.recoveredFromWall,
      goalCleared: s.cleared,
      restartedCount: s.restartedCount,
    }),
  };
}

function buildDrivingWork() {
  const driving = createDrivingPhysicsCapability({ checkpointCount: 4 });
  const followCam = createFollowCamera3CCapability({ drivingModuleId: driving.module.contract.id });
  const feedback = createDriftFeedbackCapability({ drivingModuleId: driving.module.contract.id });
  const rule = createDrivingRuleModule();

  const doc: RuntimeGameDocument = {
    schemaVersion: 1,
    projectId: "evo-work-driving",
    seed: 101,
    artRecipeId: "kinetic-arcade-coastal",
    cameraEntityId: "main-camera",
    assetSlots: [
      {
        slotId: "hero-kart",
        kind: "model3d",
        label: "Hero Kart Mesh",
        adoptedPath: "assets/kart-v1.glb",
        adoptedHash: sha256Hex(visualVariant(1)),
      },
    ],
    entities: [
      {
        entityId: "hero-vehicle",
        label: "主角赛车",
        kind: "actor",
        assetSlotId: "hero-kart",
        editableProps: [
          { key: "color", label: "涂装色", group: "material", type: "color", defaultValue: "#2563eb", applyPolicy: "live" },
          { key: "scale", label: "缩放", group: "transform", type: "number", min: 0.6, max: 1.8, step: 0.1, defaultValue: 1, applyPolicy: "live" },
        ],
        props: { color: "#2563eb", scale: 1 },
      },
      {
        entityId: "main-camera",
        label: "追尾镜头",
        kind: "camera",
        tuningKeys: ["chaseDistance", "baseFov"],
        editableProps: [
          { key: "chaseDistance", label: "追尾距离", group: "camera", type: "number", min: 3, max: 14, step: 0.2, defaultValue: 5.8, applyPolicy: "live" },
          { key: "baseFov", label: "视野角", group: "camera", type: "number", min: 40, max: 85, step: 1, defaultValue: 60, applyPolicy: "live" },
        ],
        props: { chaseDistance: 5.8, baseFov: 60 },
      },
    ],
  };

  const session = createRuntimeSession({ projectSessionEpoch: 1 });
  session.load(doc, [driving.module, followCam.module, feedback, rule]);

  const driveEvents = Array.from({ length: 45 }, (_, i) => [
    { tick: i + 1, actionId: "throttle", value: 1, sourceDevice: "replay" as const },
    ...(i >= 15 && i <= 32 ? [{ tick: i + 1, actionId: "steer", value: 0.75, sourceDevice: "replay" as const }] : []),
    ...(i >= 16 && i <= 30 ? [{ tick: i + 1, actionId: "drift", value: 1, pressed: i === 16, sourceDevice: "replay" as const }] : []),
    ...(i === 10 ? [{ tick: i + 1, actionId: "nitro", value: 1, pressed: true, sourceDevice: "replay" as const }] : []),
  ]).flat();

  const suite: SharedVerificationSuite = {
    schemaVersion: 1,
    suiteId: "evo-driving-suite",
    suiteVersion: "1.0.0",
    projectId: doc.projectId,
    milestones: [
      {
        milestone: "first_impression",
        label: "Driving first frame ready",
        applicable: true,
        entityIds: ["hero-vehicle", "main-camera"],
        requirementIds: ["req-drive-start"],
        actionTrace: { schemaVersion: 1, seed: 101, fixedDt: 1 / 60, totalTicks: 3, events: [] },
        assertions: [
          {
            assertionId: "drv-start-tick",
            milestone: "first_impression",
            label: "Advances cleanly",
            requirementId: "req-drive-start",
            metricPath: "tick",
            operator: "gte",
            expected: 3,
            severity: "requirement",
          },
        ],
      },
      {
        milestone: "core_action",
        label: "Throttle + drift diverges from idle",
        applicable: true,
        entityIds: ["hero-vehicle"],
        requirementIds: ["req-drive-3c"],
        actionTrace: { schemaVersion: 1, seed: 101, fixedDt: 1 / 60, totalTicks: 46, events: driveEvents },
        assertions: [
          {
            assertionId: "drv-combo-diverge",
            milestone: "core_action",
            label: "Combo score diverges from idle",
            requirementId: "req-drive-3c",
            metricPath: "metrics.comboScore",
            operator: "changed_from_idle",
            severity: "requirement",
          },
        ],
      },
      {
        milestone: "intentional_error",
        label: "Intentional wall scrape triggers error event",
        applicable: true,
        entityIds: ["hero-vehicle"],
        requirementIds: ["req-drive-error"],
        actionTrace: {
          schemaVersion: 1,
          seed: 101,
          fixedDt: 1 / 60,
          totalTicks: 4,
          events: [{ tick: 1, actionId: "wrong_reverse_wall", value: 1, pressed: true, sourceDevice: "replay" }],
        },
        assertions: [
          {
            assertionId: "drv-err-event",
            milestone: "intentional_error",
            label: "Wall scrape error emitted",
            requirementId: "req-drive-error",
            metricPath: "events",
            operator: "contains_event",
            expected: "wall_scrape_error",
            severity: "requirement",
          },
        ],
      },
      {
        milestone: "success",
        label: "Reach circuit drift combo target",
        applicable: true,
        entityIds: ["hero-vehicle"],
        requirementIds: ["req-drive-goal"],
        actionTrace: { schemaVersion: 1, seed: 101, fixedDt: 1 / 60, totalTicks: 46, events: driveEvents },
        assertions: [
          {
            assertionId: "drv-goal-cleared",
            milestone: "success",
            label: "Circuit combo goal cleared",
            requirementId: "req-drive-goal",
            metricPath: "metrics.goalCleared",
            operator: "eq",
            expected: true,
            severity: "requirement",
          },
        ],
      },
      {
        milestone: "failure_recovery",
        label: "Recover onto centerline after wall scrape",
        applicable: true,
        entityIds: ["hero-vehicle"],
        requirementIds: ["req-drive-recover"],
        actionTrace: {
          schemaVersion: 1,
          seed: 101,
          fixedDt: 1 / 60,
          totalTicks: 6,
          events: [
            { tick: 1, actionId: "wrong_reverse_wall", value: 1, pressed: true, sourceDevice: "replay" },
            { tick: 3, actionId: "recover_centerline", value: 1, pressed: true, sourceDevice: "replay" },
          ],
        },
        assertions: [
          {
            assertionId: "drv-recover-ok",
            milestone: "failure_recovery",
            label: "Recovered onto centerline",
            requirementId: "req-drive-recover",
            metricPath: "metrics.recoveredFromWall",
            operator: "eq",
            expected: true,
            severity: "requirement",
          },
        ],
      },
      {
        milestone: "restart_continue",
        label: "Restart lap resets score cleanly",
        applicable: true,
        entityIds: ["hero-vehicle"],
        requirementIds: ["req-drive-restart"],
        actionTrace: {
          schemaVersion: 1,
          seed: 101,
          fixedDt: 1 / 60,
          totalTicks: 15,
          events: [
            ...driveEvents.filter((e) => e.tick <= 10),
            { tick: 12, actionId: "restart_lap", value: 1, pressed: true, sourceDevice: "replay" },
          ],
        },
        assertions: [
          {
            assertionId: "drv-restart-zero",
            milestone: "restart_continue",
            label: "Score reset on restart",
            requirementId: "req-drive-restart",
            metricPath: "metrics.restartedCount",
            operator: "gte",
            expected: 1,
            severity: "requirement",
          },
        ],
      },
    ],
  };

  return { session, doc, suite, rule, requirements: ["req-drive-start", "req-drive-3c", "req-drive-error", "req-drive-goal", "req-drive-recover", "req-drive-restart"] };
}

// ============================================================================
// WORK 2: Tactile Object Studio (Kiln & Wheel Ceramic Studio)
// ============================================================================

interface CeramicRuleState {
  readonly tick: number;
  readonly matchAccuracy: number;
  readonly kilnReady: boolean;
  readonly fired: boolean;
  readonly prematureAttempts: number;
  readonly restartedCount: number;
}

function createCeramicRuleModule(opts?: {
  version?: string;
  schemaVersion?: number;
  brokenKiln?: boolean;
}): RuntimeBehaviorModule<CeramicRuleState> {
  const id = "game.ceramic-studio.evolution-rule";
  const schemaVersion = opts?.schemaVersion ?? 1;
  const brokenKiln = opts?.brokenKiln ?? false;
  const targetProfile = [0.55, 0.55, 0.56, 0.58, 0.62, 0.64, 0.63, 0.58, 0.53, 0.52, 0.54, 0.55];

  return {
    contract: {
      id,
      version: opts?.version ?? "1.0.0",
      stateSchemaVersion: schemaVersion,
      capabilityMode: "controlled",
      declaredCapabilities: ["game.silhouette_match_scoring"],
      declaredEditableProps: [],
      declaredParameters: [],
    },
    init: () => ({
      tick: 0,
      matchAccuracy: 0,
      kilnReady: false,
      fired: false,
      prematureAttempts: 0,
      restartedCount: 0,
    }),
    step(state, actions, _dt, ctx) {
      const sculpt = ctx.getModuleState<SurfaceSculptPaintState>("cap.tactile-studio.sculpt-paint");
      const events: RuntimeSimulationEvent[] = [];
      if (actions.some((a) => a.actionId === "restart_wheel")) {
        events.push({ kind: "wheel_restarted", tick: ctx.tick, sourceModuleId: id, channel: "milestone" });
        return {
          state: {
            tick: ctx.tick,
            matchAccuracy: 0,
            kilnReady: false,
            fired: false,
            prematureAttempts: 0,
            restartedCount: state.restartedCount + 1,
          },
          events,
        };
      }
      if (!sculpt) return { state: { ...state, tick: ctx.tick }, events };
      let errSum = 0;
      const n = Math.min(sculpt.radii.length, targetProfile.length);
      for (let i = 0; i < n; i++) errSum += Math.abs(sculpt.radii[i]! - targetProfile[i]!);
      const matchAccuracy = Number(Math.max(0, 1 - (errSum / Math.max(1, n)) * 2.5).toFixed(4));
      const glazedCount = sculpt.glazeBands.filter((g) => g !== null).length;
      const kilnReady = !brokenKiln && matchAccuracy >= 0.7 && glazedCount >= 2;
      const fireRequested = actions.some((a) => a.actionId === "fire_kiln" && (a.pressed || a.value > 0));
      let prematureAttempts = state.prematureAttempts;
      let fired = state.fired;
      if (fireRequested && kilnReady) {
        fired = true;
        events.push({ kind: "ceramic_vessel_fired", tick: ctx.tick, sourceModuleId: id, channel: "milestone" });
      } else if (fireRequested && !kilnReady) {
        prematureAttempts += 1;
        ctx.recordMispress("kiln_not_ready");
        events.push({ kind: "kiln_not_ready", tick: ctx.tick, sourceModuleId: id, channel: "error" });
      }
      return {
        state: {
          tick: ctx.tick,
          matchAccuracy,
          kilnReady,
          fired,
          prematureAttempts,
          restartedCount: state.restartedCount,
        },
        events,
      };
    },
    snapshot: (s) => ({ moduleId: id, schemaVersion, tick: s.tick, data: { ...s } }),
    restore: (snap) => ({ ...(snap.data as CeramicRuleState) }),
    migrate: (old) => ({ ...(old.data as CeramicRuleState) }),
    present() {},
    getDiagnostics: (s) => ({
      matchAccuracy: s.matchAccuracy,
      kilnReady: s.kilnReady,
      vesselFired: s.fired,
      prematureAttempts: s.prematureAttempts,
      restartedCount: s.restartedCount,
    }),
  };
}

function buildCeramicWork() {
  const orbitCam = createOrbitShowcaseCameraCapability();
  const craftMat = createTactileMaterialCraftCapability();
  const sculpt = createSurfaceSculptPaintCapability({ initialRadius: 0.55 });
  const rule = createCeramicRuleModule();

  const doc: RuntimeGameDocument = {
    schemaVersion: 1,
    projectId: "evo-work-ceramic",
    seed: 202,
    artRecipeId: "sunlit-craft-ceramic",
    cameraEntityId: "turntable-camera",
    assetSlots: [
      {
        slotId: "hero-vessel-base",
        kind: "model3d",
        label: "Ceramic Pedestal",
        adoptedPath: "assets/pedestal-v1.glb",
        adoptedHash: sha256Hex(visualVariant(1)),
      },
    ],
    entities: [
      {
        entityId: "hero-vessel",
        label: "陶艺花瓶",
        kind: "craft_object",
        assetSlotId: "hero-vessel-base",
        tuningKeys: ["surfaceColor", "surfaceRoughness"],
        editableProps: [
          { key: "surfaceColor", label: "陶土颜色", group: "material", type: "color", defaultValue: "#d97a54", applyPolicy: "live" },
          { key: "surfaceRoughness", label: "釉面粗糙度", group: "material", type: "number", min: 0.08, max: 0.96, step: 0.02, defaultValue: 0.56, applyPolicy: "live" },
          { key: "posY", label: "高度", group: "transform", type: "number", min: -1, max: 3, step: 0.1, defaultValue: 0, applyPolicy: "live" },
        ],
        props: { surfaceColor: "#d97a54", surfaceRoughness: 0.56, posY: 0 },
      },
      {
        entityId: "turntable-camera",
        label: "展台镜头",
        kind: "camera",
        tuningKeys: ["orbitDistance"],
        editableProps: [
          { key: "orbitDistance", label: "镜头距离", group: "camera", type: "number", min: 1.8, max: 12, step: 0.1, defaultValue: 3.9, applyPolicy: "live" },
        ],
        props: { orbitDistance: 3.9 },
      },
    ],
  };

  const session = createRuntimeSession({ projectSessionEpoch: 1 });
  session.load(doc, [orbitCam, craftMat, sculpt, rule]);

  const sculptAndGlazeEvents = [
    { tick: 1, actionId: "sculpt_push", value: 0.4, x: 0.5, y: 0.45, sourceDevice: "replay" as const },
    { tick: 2, actionId: "paint_glaze", value: 1, x: 0.5, y: 0.35, sourceDevice: "replay" as const },
    { tick: 3, actionId: "paint_glaze", value: 1, x: 0.5, y: 0.55, sourceDevice: "replay" as const },
    { tick: 4, actionId: "paint_glaze", value: 1, x: 0.5, y: 0.72, sourceDevice: "replay" as const },
    { tick: 6, actionId: "fire_kiln", value: 1, pressed: true, sourceDevice: "replay" as const },
  ];

  const suite: SharedVerificationSuite = {
    schemaVersion: 1,
    suiteId: "evo-ceramic-suite",
    suiteVersion: "1.0.0",
    projectId: doc.projectId,
    milestones: [
      {
        milestone: "first_impression",
        label: "Ceramic turntable initial state",
        applicable: true,
        entityIds: ["hero-vessel", "turntable-camera"],
        requirementIds: ["req-cer-start"],
        actionTrace: { schemaVersion: 1, seed: 202, fixedDt: 1 / 60, totalTicks: 2, events: [] },
        assertions: [
          {
            assertionId: "cer-start",
            milestone: "first_impression",
            label: "Initial accuracy readable",
            requirementId: "req-cer-start",
            metricPath: "metrics.matchAccuracy",
            operator: "gt",
            expected: 0.5,
            severity: "requirement",
          },
        ],
      },
      {
        milestone: "core_action",
        label: "Sculpt + glaze diverges from idle",
        applicable: true,
        entityIds: ["hero-vessel"],
        requirementIds: ["req-cer-sculpt"],
        actionTrace: {
          schemaVersion: 1,
          seed: 202,
          fixedDt: 1 / 60,
          totalTicks: 5,
          events: sculptAndGlazeEvents.slice(0, 4),
        },
        assertions: [
          {
            assertionId: "cer-ready-diverge",
            milestone: "core_action",
            label: "Kiln readiness diverges from idle",
            requirementId: "req-cer-sculpt",
            metricPath: "metrics.kilnReady",
            operator: "changed_from_idle",
            severity: "requirement",
          },
        ],
      },
      {
        milestone: "intentional_error",
        label: "Premature kiln firing triggers error feedback",
        applicable: true,
        entityIds: ["hero-vessel"],
        requirementIds: ["req-cer-error"],
        actionTrace: {
          schemaVersion: 1,
          seed: 202,
          fixedDt: 1 / 60,
          totalTicks: 3,
          events: [{ tick: 1, actionId: "fire_kiln", value: 1, pressed: true, sourceDevice: "replay" }],
        },
        assertions: [
          {
            assertionId: "cer-premature-event",
            milestone: "intentional_error",
            label: "Emits kiln_not_ready",
            requirementId: "req-cer-error",
            metricPath: "events",
            operator: "contains_event",
            expected: "kiln_not_ready",
            severity: "requirement",
          },
        ],
      },
      {
        milestone: "success",
        label: "Firing glazed vessel succeeds",
        applicable: true,
        entityIds: ["hero-vessel"],
        requirementIds: ["req-cer-fire"],
        actionTrace: {
          schemaVersion: 1,
          seed: 202,
          fixedDt: 1 / 60,
          totalTicks: 8,
          events: sculptAndGlazeEvents,
        },
        assertions: [
          {
            assertionId: "cer-fired-ok",
            milestone: "success",
            label: "Vessel successfully fired",
            requirementId: "req-cer-fire",
            metricPath: "metrics.vesselFired",
            operator: "eq",
            expected: true,
            severity: "requirement",
          },
        ],
      },
      {
        milestone: "failure_recovery",
        label: "After premature fire, glazing recovers to successful fire",
        applicable: true,
        entityIds: ["hero-vessel"],
        requirementIds: ["req-cer-recover"],
        actionTrace: {
          schemaVersion: 1,
          seed: 202,
          fixedDt: 1 / 60,
          totalTicks: 10,
          events: [
            { tick: 1, actionId: "fire_kiln", value: 1, pressed: true, sourceDevice: "replay" },
            { tick: 2, actionId: "paint_glaze", value: 1, x: 0.5, y: 0.35, sourceDevice: "replay" },
            { tick: 3, actionId: "paint_glaze", value: 1, x: 0.5, y: 0.55, sourceDevice: "replay" },
            { tick: 4, actionId: "paint_glaze", value: 1, x: 0.5, y: 0.72, sourceDevice: "replay" },
            { tick: 6, actionId: "fire_kiln", value: 1, pressed: true, sourceDevice: "replay" },
          ],
        },
        assertions: [
          {
            assertionId: "cer-recover-fire",
            milestone: "failure_recovery",
            label: "Recovers and fires cleanly",
            requirementId: "req-cer-recover",
            metricPath: "metrics.vesselFired",
            operator: "eq",
            expected: true,
            severity: "requirement",
          },
        ],
      },
      {
        milestone: "restart_continue",
        label: "Restart resets wheel cleanly",
        applicable: true,
        entityIds: ["hero-vessel"],
        requirementIds: ["req-cer-restart"],
        actionTrace: {
          schemaVersion: 1,
          seed: 202,
          fixedDt: 1 / 60,
          totalTicks: 9,
          events: [
            ...sculptAndGlazeEvents,
            { tick: 8, actionId: "restart_wheel", value: 1, pressed: true, sourceDevice: "replay" },
          ],
        },
        assertions: [
          {
            assertionId: "cer-restart-ok",
            milestone: "restart_continue",
            label: "Wheel restarted cleanly",
            requirementId: "req-cer-restart",
            metricPath: "metrics.restartedCount",
            operator: "gte",
            expected: 1,
            severity: "requirement",
          },
        ],
      },
    ],
  };

  return { session, doc, suite, rule, requirements: ["req-cer-start", "req-cer-sculpt", "req-cer-error", "req-cer-fire", "req-cer-recover", "req-cer-restart"] };
}

// ============================================================================
// WORK 3: Rule Puzzle Mechanics (Brass Escapement Clockwork Box)
// ============================================================================

interface PuzzleRuleState {
  readonly tick: number;
  readonly alignedCount: number;
  readonly chimeSolved: boolean;
  readonly jamSeen: boolean;
  readonly recoveredFromJam: boolean;
  readonly restartedCount: number;
}

function createPuzzleRuleModule(opts?: {
  version?: string;
  schemaVersion?: number;
  brokenChime?: boolean;
}): RuntimeBehaviorModule<PuzzleRuleState> {
  const id = "game.clockwork-box.evolution-rule";
  const schemaVersion = opts?.schemaVersion ?? 1;
  const brokenChime = opts?.brokenChime ?? false;

  return {
    contract: {
      id,
      version: opts?.version ?? "1.0.0",
      stateSchemaVersion: schemaVersion,
      capabilityMode: "controlled",
      declaredCapabilities: ["game.harmonic_chime_feedback"],
      declaredEditableProps: [],
      declaredParameters: [],
    },
    init: () => ({
      tick: 0,
      alignedCount: 0,
      chimeSolved: false,
      jamSeen: false,
      recoveredFromJam: false,
      restartedCount: 0,
    }),
    step(state, actions, _dt, ctx) {
      const mech = ctx.getModuleState<MechanismGraphState>("cap.rule-puzzle.mechanism-graph");
      const events: RuntimeSimulationEvent[] = [];
      if (actions.some((a) => a.actionId === "restart_puzzle")) {
        events.push({ kind: "puzzle_restarted", tick: ctx.tick, sourceModuleId: id, channel: "milestone" });
        return {
          state: {
            tick: ctx.tick,
            alignedCount: 0,
            chimeSolved: false,
            jamSeen: false,
            recoveredFromJam: false,
            restartedCount: state.restartedCount + 1,
          },
          events,
        };
      }
      if (!mech) return { state: { ...state, tick: ctx.tick }, events };
      const targets: Record<string, number> = { gear_a: 1, gear_b: 2, relay_c: 2, lever_d: 2 };
      const alignedCount = Object.entries(targets).filter(([k, t]) => mech.steps[k] === t).length;
      const jamSeen = state.jamSeen || mech.jammed;
      const recoveredFromJam = state.recoveredFromJam || (jamSeen && !mech.jammed);
      const chimeSolved = !brokenChime && mech.solved;
      if (chimeSolved && !state.chimeSolved) {
        events.push({ kind: "clockwork_chime_unlocked", tick: ctx.tick, sourceModuleId: id, channel: "milestone" });
      }
      if (mech.jammed && !state.jamSeen) {
        events.push({ kind: "mechanism_jam_detected", tick: ctx.tick, sourceModuleId: id, channel: "error" });
      }
      if (recoveredFromJam && !state.recoveredFromJam) {
        events.push({ kind: "mechanism_jam_recovered", tick: ctx.tick, sourceModuleId: id, channel: "milestone" });
      }
      return {
        state: {
          tick: ctx.tick,
          alignedCount,
          chimeSolved,
          jamSeen,
          recoveredFromJam,
          restartedCount: state.restartedCount,
        },
        events,
      };
    },
    snapshot: (s) => ({ moduleId: id, schemaVersion, tick: s.tick, data: { ...s } }),
    restore: (snap) => ({ ...(snap.data as PuzzleRuleState) }),
    migrate: (old) => ({ ...(old.data as PuzzleRuleState) }),
    present() {},
    getDiagnostics: (s) => ({
      alignedCount: s.alignedCount,
      chimeSolved: s.chimeSolved,
      jamSeen: s.jamSeen,
      recoveredFromJam: s.recoveredFromJam,
      restartedCount: s.restartedCount,
    }),
  };
}

function buildPuzzleWork() {
  const mech = createMechanismGraphCapability({
    nodes: [
      { id: "gear_a", label: "主动黄铜轮 A", kind: "gear", initialStep: 0, targetStep: 1 },
      { id: "gear_b", label: "耦合传动轮 B", kind: "gear", initialStep: 0, targetStep: 2 },
      { id: "relay_c", label: "棘轮继电器 C", kind: "relay", initialStep: 0, targetStep: 2 },
      {
        id: "lever_d",
        label: "互锁音叉栓 D",
        kind: "lock",
        initialStep: 0,
        targetStep: 2,
        jamCondition: {
          otherNodeId: "gear_a",
          whenThisStep: 1,
          whenOtherStep: 2,
          reason: "gear_a=2 conflicts with lever_d=1",
        },
      },
    ],
    edges: [
      { from: "gear_a", to: "gear_b", stepDelta: 1 },
      { from: "gear_b", to: "relay_c", stepDelta: 1 },
    ],
  });
  const turnCtrl = createTurnOrTickPuzzleCapability({ mechanismModuleId: mech.module.contract.id });
  const rule = createPuzzleRuleModule();

  const doc: RuntimeGameDocument = {
    schemaVersion: 1,
    projectId: "evo-work-puzzle",
    seed: 303,
    artRecipeId: "tactile-clockwork-diorama",
    cameraEntityId: "diorama-camera",
    paramValues: { cascadeCooldownTicks: 0, moveBudget: 12, allowUndoRecovery: true },
    assetSlots: [
      {
        slotId: "hero-gear-a",
        kind: "model3d",
        label: "Brass Gear A",
        adoptedPath: "assets/gear-v1.glb",
        adoptedHash: sha256Hex(visualVariant(1)),
      },
    ],
    entities: [
      {
        entityId: "gear_a",
        label: "主动黄铜轮 A",
        kind: "mechanism",
        assetSlotId: "hero-gear-a",
        editableProps: [
          { key: "tint", label: "黄铜色", group: "material", type: "color", defaultValue: "#c69749", applyPolicy: "live" },
          { key: "scale", label: "比例", group: "transform", type: "number", min: 0.5, max: 2, step: 0.1, defaultValue: 1, applyPolicy: "live" },
        ],
        props: { tint: "#c69749", scale: 1 },
      },
      {
        entityId: "diorama-camera",
        label: "微缩箱镜头",
        kind: "camera",
        editableProps: [
          { key: "fov", label: "视角", group: "camera", type: "number", min: 26, max: 60, step: 1, defaultValue: 34, applyPolicy: "live" },
        ],
        props: { fov: 34 },
      },
    ],
  };

  const session = createRuntimeSession({ projectSessionEpoch: 1 });
  session.load(doc, [mech.module, turnCtrl, rule]);

  const solveEvents = [
    { tick: 1, actionId: "actuate:gear_a", value: 1, pressed: true, sourceDevice: "replay" as const },
    { tick: 2, actionId: "actuate:gear_b", value: 1, pressed: true, sourceDevice: "replay" as const },
    { tick: 3, actionId: "actuate:lever_d", value: 1, pressed: true, sourceDevice: "replay" as const },
    { tick: 4, actionId: "actuate:lever_d", value: 1, pressed: true, sourceDevice: "replay" as const },
  ];
  const jamEvents = [
    { tick: 1, actionId: "actuate:gear_a", value: 1, pressed: true, sourceDevice: "replay" as const },
    { tick: 2, actionId: "actuate:gear_a", value: 1, pressed: true, sourceDevice: "replay" as const },
    { tick: 3, actionId: "actuate:lever_d", value: 1, pressed: true, sourceDevice: "replay" as const },
  ];

  const suite: SharedVerificationSuite = {
    schemaVersion: 1,
    suiteId: "evo-puzzle-suite",
    suiteVersion: "1.0.0",
    projectId: doc.projectId,
    milestones: [
      {
        milestone: "first_impression",
        label: "Puzzle box starts unjammed",
        applicable: true,
        entityIds: ["gear_a"],
        requirementIds: ["req-puz-start"],
        actionTrace: { schemaVersion: 1, seed: 303, fixedDt: 1 / 60, totalTicks: 2, events: [] },
        assertions: [
          {
            assertionId: "puz-start-unjammed",
            milestone: "first_impression",
            label: "Starts without jam",
            requirementId: "req-puz-start",
            metricPath: "metrics.jamSeen",
            operator: "eq",
            expected: false,
            severity: "requirement",
          },
        ],
      },
      {
        milestone: "core_action",
        label: "Gear cascade advances alignment from idle",
        applicable: true,
        entityIds: ["gear_a"],
        requirementIds: ["req-puz-cascade"],
        actionTrace: { schemaVersion: 1, seed: 303, fixedDt: 1 / 60, totalTicks: 4, events: solveEvents.slice(0, 2) },
        assertions: [
          {
            assertionId: "puz-align-diverge",
            milestone: "core_action",
            label: "Aligned count diverges from idle",
            requirementId: "req-puz-cascade",
            metricPath: "metrics.alignedCount",
            operator: "changed_from_idle",
            severity: "requirement",
          },
        ],
      },
      {
        milestone: "intentional_error",
        label: "Conflicting gear+lever state jams cleanly",
        applicable: true,
        entityIds: ["gear_a"],
        requirementIds: ["req-puz-jam"],
        actionTrace: { schemaVersion: 1, seed: 303, fixedDt: 1 / 60, totalTicks: 5, events: jamEvents },
        assertions: [
          {
            assertionId: "puz-jam-detected",
            milestone: "intentional_error",
            label: "Jam detected cleanly",
            requirementId: "req-puz-jam",
            metricPath: "metrics.jamSeen",
            operator: "eq",
            expected: true,
            severity: "requirement",
          },
        ],
      },
      {
        milestone: "success",
        label: "Clean 4-move cascade solves clockwork chime",
        applicable: true,
        entityIds: ["gear_a"],
        requirementIds: ["req-puz-solve"],
        actionTrace: { schemaVersion: 1, seed: 303, fixedDt: 1 / 60, totalTicks: 6, events: solveEvents },
        assertions: [
          {
            assertionId: "puz-solved",
            milestone: "success",
            label: "Clockwork chime solved",
            requirementId: "req-puz-solve",
            metricPath: "metrics.chimeSolved",
            operator: "eq",
            expected: true,
            severity: "requirement",
          },
        ],
      },
      {
        milestone: "failure_recovery",
        label: "Undo clears jam cleanly in 1 step",
        applicable: true,
        entityIds: ["gear_a"],
        requirementIds: ["req-puz-recover"],
        actionTrace: {
          schemaVersion: 1,
          seed: 303,
          fixedDt: 1 / 60,
          totalTicks: 6,
          events: [
            ...jamEvents,
            { tick: 4, actionId: "undo_move", value: 1, pressed: true, sourceDevice: "replay" },
          ],
        },
        assertions: [
          {
            assertionId: "puz-jam-recovered",
            milestone: "failure_recovery",
            label: "Undo recovered from jam",
            requirementId: "req-puz-recover",
            metricPath: "metrics.recoveredFromJam",
            operator: "eq",
            expected: true,
            severity: "requirement",
          },
        ],
      },
      {
        milestone: "restart_continue",
        label: "Restart clears solved state cleanly",
        applicable: true,
        entityIds: ["gear_a"],
        requirementIds: ["req-puz-restart"],
        actionTrace: {
          schemaVersion: 1,
          seed: 303,
          fixedDt: 1 / 60,
          totalTicks: 8,
          events: [
            ...solveEvents,
            { tick: 6, actionId: "restart_puzzle", value: 1, pressed: true, sourceDevice: "replay" },
          ],
        },
        assertions: [
          {
            assertionId: "puz-restart-ok",
            milestone: "restart_continue",
            label: "Puzzle restarted cleanly",
            requirementId: "req-puz-restart",
            metricPath: "metrics.restartedCount",
            operator: "gte",
            expected: 1,
            severity: "requirement",
          },
        ],
      },
    ],
  };

  return { session, doc, suite, rule, requirements: ["req-puz-start", "req-puz-cascade", "req-puz-jam", "req-puz-solve", "req-puz-recover", "req-puz-restart"] };
}

// ============================================================================
// 25-ROUND MIXED-EDIT EVOLUTION RUNNER ACROSS ALL 3 DIFFERENTIATED WORKS
// ============================================================================

interface WorkEvolutionConfig {
  readonly name: string;
  readonly setup: () => {
    session: RuntimeSession;
    doc: RuntimeGameDocument;
    suite: SharedVerificationSuite;
    rule: RuntimeBehaviorModule<any>;
    requirements: readonly string[];
  };
  readonly paramSequence: readonly Record<string, number | boolean>[];
  readonly entityEditSequence: readonly {
    target:
      | { kind: "entity_prop"; entityId: string }
      | { kind: "camera"; entityId: string }
      | { kind: "material"; entityId: string }
      | { kind: "transform"; entityId: string };
    patch: Record<string, number | string | boolean>;
  }[];
  readonly artRecipes: readonly string[];
  readonly assetSlotId: string;
  readonly makeHotSwapRuleV2: () => RuntimeBehaviorModule<any>;
  readonly makeRegressedRuleV3: () => RuntimeBehaviorModule<any>;
  readonly ruleSource: (regressed: boolean) => string;
}

function moduleSource<T extends object>(factory: (options?: T) => RuntimeBehaviorModule<any>, options: T): string {
  return `export const behaviorModule = (${factory.toString()})(${JSON.stringify(options)});`;
}

const WORK_CONFIGS: readonly WorkEvolutionConfig[] = [
  {
    name: "Work 1 — 驾驶 3C (Action Driving)",
    setup: buildDrivingWork,
    paramSequence: [
      { topSpeed: 1.25 },
      { chaseDistance: 6.4 },
      { driftGrip: 0.75 },
      { baseFov: 64 },
      { nitroThrust: 1.35 },
      { cameraDamping: 8.0 },
    ],
    entityEditSequence: [
      { target: { kind: "material", entityId: "hero-vehicle" }, patch: { color: "#e11d48" } },
      { target: { kind: "transform", entityId: "hero-vehicle" }, patch: { scale: 1.2 } },
      { target: { kind: "camera", entityId: "main-camera" }, patch: { chaseDistance: 5.4, baseFov: 62 } },
      { target: { kind: "material", entityId: "hero-vehicle" }, patch: { color: "#0284c7" } },
    ],
    artRecipes: ["atmospheric-twilight-noir", "kinetic-arcade-coastal"],
    assetSlotId: "hero-kart",
    makeHotSwapRuleV2: () => createDrivingRuleModule({ version: "2.0.0", schemaVersion: 2, scoreScale: 1.15 }),
    makeRegressedRuleV3: () => createDrivingRuleModule({ version: "3.0.0-regressed", schemaVersion: 3, brokenScoring: true }),
    ruleSource: (regressed) => moduleSource(createDrivingRuleModule, regressed
      ? { version: "3.0.0-regressed", schemaVersion: 3, brokenScoring: true }
      : { version: "2.0.0", schemaVersion: 2, scoreScale: 1.15 }),
  },
  {
    name: "Work 2 — 手作陶艺静物 (Tactile Ceramic Studio)",
    setup: buildCeramicWork,
    paramSequence: [
      { orbitDistance: 4.3 },
      { surfaceRoughness: 0.42 },
      { glazeSheen: 0.65 },
      { showcaseFov: 42 },
      { turntableSpeed: 0.5 },
      { surfaceMetalness: 0.12 },
    ],
    entityEditSequence: [
      { target: { kind: "material", entityId: "hero-vessel" }, patch: { surfaceColor: "#3d6e70" } },
      { target: { kind: "transform", entityId: "hero-vessel" }, patch: { posY: 0.4 } },
      { target: { kind: "camera", entityId: "turntable-camera" }, patch: { orbitDistance: 3.5 } },
      { target: { kind: "material", entityId: "hero-vessel" }, patch: { surfaceColor: "#c86d4a" } },
    ],
    artRecipes: ["tactile-clockwork-diorama", "sunlit-craft-ceramic"],
    assetSlotId: "hero-vessel-base",
    makeHotSwapRuleV2: () => createCeramicRuleModule({ version: "2.0.0", schemaVersion: 2 }),
    makeRegressedRuleV3: () => createCeramicRuleModule({ version: "3.0.0-regressed", schemaVersion: 3, brokenKiln: true }),
    ruleSource: (regressed) => moduleSource(createCeramicRuleModule, regressed
      ? { version: "3.0.0-regressed", schemaVersion: 3, brokenKiln: true }
      : { version: "2.0.0", schemaVersion: 2 }),
  },
  {
    name: "Work 3 — 机关解谜 (Clockwork Puzzle Box)",
    setup: buildPuzzleWork,
    paramSequence: [
      { moveBudget: 16 },
      { parMoves: 6 },
      { hintGlowEnabled: false },
      { hintGlowEnabled: true },
      { moveBudget: 14 },
      { parMoves: 7 },
    ],
    entityEditSequence: [
      { target: { kind: "material", entityId: "gear_a" }, patch: { tint: "#d97706" } },
      { target: { kind: "transform", entityId: "gear_a" }, patch: { scale: 1.3 } },
      { target: { kind: "camera", entityId: "diorama-camera" }, patch: { fov: 38 } },
      { target: { kind: "material", entityId: "gear_a" }, patch: { tint: "#b45309" } },
    ],
    artRecipes: ["sunlit-craft-ceramic", "tactile-clockwork-diorama"],
    assetSlotId: "hero-gear-a",
    makeHotSwapRuleV2: () => createPuzzleRuleModule({ version: "2.0.0", schemaVersion: 2 }),
    makeRegressedRuleV3: () => createPuzzleRuleModule({ version: "3.0.0-regressed", schemaVersion: 3, brokenChime: true }),
    ruleSource: (regressed) => moduleSource(createPuzzleRuleModule, regressed
      ? { version: "3.0.0-regressed", schemaVersion: 3, brokenChime: true }
      : { version: "2.0.0", schemaVersion: 2 }),
  },
];

describe("Phase 3 — 25-Round Long-Evolution Mixed-Edit Regression Defense", () => {
  const workspaces: string[] = [];
  afterEach(async () => {
    await Promise.all(workspaces.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
  });

  for (const workCfg of WORK_CONFIGS) {
    it(`${workCfg.name}: survives 25 mixed edit rounds, pinpoints & recovers injected regression 100%, and produces honest 4-layer qualification`, async () => {
      const { session, doc, suite, rule: initialRule, requirements } = workCfg.setup();
      const scheduler = new VerificationScheduler();
      const compiler = new IncrementalModuleCompiler();
      const simDriver = createRuntimeSessionVerificationDriver({ session });
      const root = await mkdtemp(path.join(tmpdir(), "pm-evolution-"));
      workspaces.push(root);
      const workspaceDir = path.join(root, "work");
      const srcDir = path.join(workspaceDir, "src");
      const assetRoot = path.join(root, "runtime-assets");
      await mkdir(srcDir, { recursive: true });
      await mkdir(path.join(assetRoot, "assets"), { recursive: true });
      const initialSlot = session.getAssetSlot(workCfg.assetSlotId)!;
      await writeFile(path.join(assetRoot, initialSlot.adoptedPath), visualVariant(1));
      const specs = session.getDeclaredParameters().flatMap((spec) => {
        const tuning = TuningParamSpecSchema.safeParse({ ...spec, category: "feel" });
        return tuning.success ? [tuning.data] : [];
      });
      const values = Object.fromEntries(specs.map((spec) => [spec.key, session.getParam(spec.key)]));
      await writeFile(path.join(srcDir, "config.json"), canonicalJson({ schemaVersion: 1, specs, values }));
      const mediaJobJournal = new MediaJobJournal(path.join(root, "media-jobs.sqlite"));
      const assetAdoptionVerifier = createMediaJobAndIntakeAssetVerifier({
        projectId: doc.projectId,
        mediaJobJournal,
        assetRootDir: assetRoot,
      });
      const openCreator = () =>
        CreatorSession.open({
          workspaceDir,
          projectId: doc.projectId,
          projectSessionEpoch: 1,
          engineId: "three-3d",
          ...(doc.artRecipeId ? { initialArtRecipeId: doc.artRecipeId } : {}),
          initialAssetSlots: doc.assetSlots ?? [],
          initialEntities: (doc.entities ?? []).map((entity) => EditableEntityBindingSchema.parse(entity)),
          assetAdoptionVerifier,
        });
      const creator = await openCreator();
      const cas = new LocalCasStore(path.join(root, "cas"));
      await cas.init();
      try {

      let activeRule = initialRule;
      let activeCodeDigest = sha256Hex(`${activeRule.contract.id}@${activeRule.contract.version}`);
      let activeCompiledCode: string | null = null;
      const ledger: EvolutionRoundRecord[] = [];
      const checkpoints = new Map<string, SealedEvolutionCheckpoint>();

      const sealCheckpoint = async (round: number) => {
        const state = session.snapshot();
        const filename = "src/runtime-checkpoint.json";
        const sealed = await creator.createCheckpoint({ label: `Evolution round ${round}`, async persistToCas({ configDraft, documentView }) {
          const staging = path.join(root, `checkpoint-${round}`);
          await mkdir(path.join(staging, "src"), { recursive: true });
          await writeFile(path.join(staging, filename), canonicalJson({ state, configDraft, documentView, activeCodeDigest, activeCompiledCode }));
          for (const slot of state.assetSlots ?? []) {
            const bytes = await readFile(path.join(assetRoot, slot.adoptedPath));
            expect(sha256Hex(bytes)).toBe(slot.adoptedHash);
            const target = path.join(staging, slot.adoptedPath);
            await mkdir(path.dirname(target), { recursive: true });
            await writeFile(target, bytes);
          }
          const { sourceRev } = await cas.snapshotSource(staging);
          return { sourceRev, committedRevision: null };
        } });
        expect(sealed.ok).toBe(true);
        const record = await creator.getCheckpointRecord(sealed.checkpointId!);
        expect(record?.sourceRev).toMatch(/^[0-9a-f]{64}$/);
        checkpoints.set(sealed.checkpointId!, {
          checkpointId: sealed.checkpointId!, round, documentRevision: state.documentRevision,
          sourceRev: record!.sourceRev!, codeDigest: activeCodeDigest,
        });
        return sealed.checkpointId!;
      };

      const loadCompiledRule = async (regressed: boolean) => {
        const expected = regressed ? workCfg.makeRegressedRuleV3() : workCfg.makeHotSwapRuleV2();
        const { ok, receipt, diagnostics } = await compiler.compileModule({
          moduleId: expected.contract.id, sourcePath: `src/modules/${expected.contract.id}.ts`,
          sourceCode: workCfg.ruleSource(regressed), contract: expected.contract as any,
        });
        expect(ok, JSON.stringify(diagnostics)).toBe(true);
        // Execute the bundled fixture bytes that the receipt actually attests.
        const rule = new Function(`${receipt!.compiledCode}\nreturn __pmExports.behaviorModule;`)() as RuntimeBehaviorModule<any>;
        expect(rule.contract).toEqual(expected.contract);
        return { rule, receipt: receipt! };
      };

      const runRoundVerification = async (
        impactScope: EvolutionRoundRecord["impactScope"],
        forceFull = false,
      ) => {
        const contentIdentity = computeContentIdentityFromSession(session, activeCodeDigest);
        const slot = session.getAssetSlot(workCfg.assetSlotId)!;
        const bytes = await readFile(path.join(assetRoot, slot.adoptedPath));
        const result = await scheduler.executePlan({
          suite,
          contentIdentity,
          seed: doc.seed ?? 42,
          planInput: {
            impactScopes: [impactScope],
            moduleContracts: session.snapshot().moduleContracts ?? [activeRule.contract],
            affectedMilestones: [...VERIFICATION_MILESTONE_KINDS],
            forceFullIntegration: forceFull,
          },
          simulationDriver: simDriver,
          instantChecker: () => sha256Hex(bytes) === slot.adoptedHash
            ? { ok: true, hardDefects: [] }
            : { ok: false, hardDefects: ["Asset slot bytes differ from the document"] },
        });
        if (result.plan.requiresFullBrowserIntegration) {
          expect(result.passed).toBe(false);
          expect(result.missingCoverage).toContain("missing_browser_integration_driver");
        }
        return { ...result, simulationPassed: result.simulationEvidence?.passed === true };
      };

      const prepareAsset = async (version: number) => {
        const bytes = visualVariant(version);
        const inspection = inspectGlbBuffer(bytes);
        expect(inspection.triangleCount).toBe(inspectGlbBuffer(visualVariant(1)).triangleCount);
        const adoptedPath = `assets/${workCfg.assetSlotId}-v${version}.glb`;
        const absPath = path.join(assetRoot, adoptedPath);
        await writeFile(absPath, bytes);
        const adoptedHash = sha256Hex(bytes);
        const claim = mediaJobJournal.claimSubmission({
          projectId: doc.projectId,
          kind: "model3d",
          providerId: "procedural-test",
          model: "glb-variant",
          idempotencyKey: `${workCfg.assetSlotId}-v${version}`,
          requestFingerprint: sha256Hex(`${doc.projectId}:${workCfg.assetSlotId}:v${version}`),
        });
        const completed = mediaJobJournal.recordCompleted(claim.job.jobId, {
          localPath: absPath,
          contentHash: adoptedHash,
          mediaType: "model/gltf-binary",
        });
        return { assetId: completed.jobId, adoptedPath, adoptedHash };
      };

      const dispatchEdit = async (
        round: number,
        target: any,
        patch: Record<string, number | string | boolean>,
        source: "slider" | "inspector" | "stage_direct" | "chat" = "inspector",
        verifiedAsset?: { readonly assetId: string },
      ) => {
        const revBefore = session.getDocumentRevision();
        const opId = `evo-r${round}-${target.kind}`;
        const applyPolicy = target.kind === "param" && session.getDeclaredParameters().some((param) =>
          Object.hasOwn(patch, param.key) && param.applyPolicy === "next_restart") ? "next_restart" : "live";
        let normalizedPatch = patch;
        if (target.kind === "asset_slot") {
          // Raw unverified asset_slot path/hash patches MUST remain strictly rejected!
          const rawAttempt = await creator.dispatchEditCommand({
            operationId: `${opId}-raw-rejected`,
            projectSessionEpoch: 1,
            expectedDocumentRevision: creator.getDocumentRevision(),
            target,
            patch,
            applyPolicy,
            source,
          });
          expect(rawAttempt.result.status).toBe("rejected");
          expect(rawAttempt.result.reason).toContain("verified asset adoption");

          // Forged/unknown assetId MUST also be rejected by MediaJobJournal verifier!
          const forgedAttempt = await creator.dispatchVerifiedAssetAdoption({
            operationId: `${opId}-forged-rejected`,
            projectSessionEpoch: 1,
            expectedDocumentRevision: creator.getDocumentRevision(),
            slotId: target.slotId,
            assetId: "forged-unregistered-job",
            adoptedPath: String(patch.adoptedPath),
            contentHash: String(patch.adoptedHash),
            verificationSource: "media_job_journal",
            applyPolicy,
            source,
          });
          expect(forgedAttempt.result.status).toBe("rejected");

          const adopted = await creator.dispatchVerifiedAssetAdoption({
            operationId: opId,
            projectSessionEpoch: 1,
            expectedDocumentRevision: creator.getDocumentRevision(),
            slotId: target.slotId,
            assetId: verifiedAsset!.assetId,
            adoptedPath: String(patch.adoptedPath),
            contentHash: String(patch.adoptedHash),
            verificationSource: "media_job_journal",
            applyPolicy,
            source,
          });
          expect(adopted.result.status, `CreatorSession verified adoption round ${round}: ${adopted.result.reason}`).toBe("accepted");
          normalizedPatch = adopted.result.normalizedPatch as typeof patch;
          expect(
            creator.getSnapshot().documentView.assetSlots.find((s) => s.slotId === target.slotId)?.adoptedHash,
          ).toBe(patch.adoptedHash);
        } else {
          const { result } = await creator.dispatchEditCommand({
            operationId: opId,
            projectSessionEpoch: 1,
            expectedDocumentRevision: creator.getDocumentRevision(),
            target,
            patch,
            applyPolicy,
            source,
          });
          expect(result.status, `CreatorSession round ${round}: ${result.reason}`).toBe("accepted");
          normalizedPatch = result.normalizedPatch as typeof patch;
          if (target.kind === "param") {
            if (Object.hasOwn(patch, "artRecipeId")) {
              expect(creator.getSnapshot().documentView.artRecipeId).toBe(patch.artRecipeId);
            } else {
              expect(creator.getSnapshot().documentView.values).toMatchObject(result.normalizedPatch!);
            }
          }
        }
        const out = session.applyEditCommand({
          operationId: opId,
          projectSessionEpoch: 1,
          expectedDocumentRevision: revBefore,
          target,
          patch: normalizedPatch,
          applyPolicy,
          source,
        });
        expect(out.result.status, `Round ${round} edit rejected: ${out.result.reason}`).toBe("accepted");
        expect(out.ack.ok).toBe(true);
        const ack = await creator.ackStageRevision({
          projectSessionEpoch: 1,
          operationId: opId,
          ok: out.ack.ok,
          ...(out.ack.entityId ? { entityId: out.ack.entityId } : {}),
          appliedRevision: creator.getDocumentRevision(),
          appliedProps: out.ack.appliedProps,
          applyPolicy: out.ack.applyPolicy,
        });
        expect(
          ack.accepted,
          `Round ${round}: ${ack.reason} (${JSON.stringify(normalizedPatch)}, ${JSON.stringify(out.ack.appliedProps)})`,
        ).toBe(true);
        if (applyPolicy === "next_restart") session.restart();
        return { opId, revBefore, revAfter: session.getDocumentRevision() };
      };

      // Execute exactly 25 consecutive mixed-edit rounds!
      // Plan of 25 rounds:
      //  1: declared_param #0
      //  2: object_prop #0
      //  3: art_recipe_switch #0
      //  4: declared_param #1
      //  5: undo (reverts #4)
      //  6: redo (reapplies #4)
      //  7: asset_slot_adopt v2
      //  8: checkpoint_seal ("chk-r8")
      //  9: object_prop #1
      // 10: behavior_hot_swap (controlled v1 -> v2 via IncrementalModuleCompiler!)
      // 11: declared_param #2
      // 12: object_prop #2
      // 13: undo (reverts #12)
      // 14: art_recipe_switch #1
      // 15: declared_param #3
      // 16: checkpoint_seal ("chk-r16")
      // 17: asset_slot_adopt v3
      // 18: undo (reverts asset_slot v3 -> v2, confirming asset swap is undoable!)
      // 19: declared_param #4
      // 20: object_prop #3
      // 21: checkpoint_seal ("chk-r21-pre-regression")
      // 22: regression_inject (compile & hot-swap intentionally broken v3 rule!) -> MUST BE DETECTED & PINPOINTED!
      // 23: checkpoint_rollback ("chk-r21-pre-regression") -> MUST RECOVER 100%!
      // 24: declared_param #5
      // 25: checkpoint_seal ("chk-r25-final") + full integration verification

      let regressionDetectedRound: EvolutionRoundRecord | null = null;
      let assetHashBeforeRound17 = "";
      let preRegressionCheckpointId = "";

      for (let round = 1; round <= 25; round += 1) {
        const revBefore = session.getDocumentRevision();

        if (round === 1) {
          const { opId, revAfter } = await dispatchEdit(round, { kind: "param" }, workCfg.paramSequence[0]!, "slider");
          const ver = await runRoundVerification("declared_param");
          expect(ver.plan.routingMode).toBe("fast_controlled_replay");
          expect(ver.simulationPassed).toBe(true);
          ledger.push({ round, kind: "declared_param", operationId: opId, documentRevisionBefore: revBefore, documentRevisionAfter: revAfter, impactScope: "declared_param", verificationPassed: ver.simulationPassed, failedMilestones: [] });
        } else if (round === 2) {
          const edit = workCfg.entityEditSequence[0]!;
          const { opId, revAfter } = await dispatchEdit(round, edit.target, edit.patch, "stage_direct");
          const ver = await runRoundVerification("object_prop");
          expect(ver.plan.routingMode).toBe("fast_controlled_replay");
          expect(ver.simulationPassed).toBe(true);
          ledger.push({ round, kind: "object_prop", operationId: opId, documentRevisionBefore: revBefore, documentRevisionAfter: revAfter, impactScope: "object_prop", verificationPassed: ver.simulationPassed, failedMilestones: [] });
        } else if (round === 3) {
          const recipeId = workCfg.artRecipes[0]!;
          const { opId, revAfter } = await dispatchEdit(round, { kind: "param" }, { artRecipeId: recipeId }, "inspector");
          expect(session.getArtRecipe()?.id).toBe(recipeId);
          const ver = await runRoundVerification("declared_param");
          expect(ver.simulationPassed).toBe(true);
          ledger.push({ round, kind: "art_recipe_switch", operationId: opId, documentRevisionBefore: revBefore, documentRevisionAfter: revAfter, impactScope: "declared_param", verificationPassed: ver.simulationPassed, failedMilestones: [] });
        } else if (round === 4) {
          const { opId, revAfter } = await dispatchEdit(round, { kind: "param" }, workCfg.paramSequence[1]!, "slider");
          const ver = await runRoundVerification("declared_param");
          expect(ver.simulationPassed).toBe(true);
          ledger.push({ round, kind: "declared_param", operationId: opId, documentRevisionBefore: revBefore, documentRevisionAfter: revAfter, impactScope: "declared_param", verificationPassed: ver.simulationPassed, failedMilestones: [] });
        } else if (round === 5) {
          expect((await creator.undo()).result.status).toBe("accepted");
          const undone = session.undo();
          expect(undone?.result.status).toBe("accepted");
          const ver = await runRoundVerification("declared_param");
          expect(ver.simulationPassed).toBe(true);
          ledger.push({ round, kind: "undo", operationId: undone!.result.operationId, documentRevisionBefore: revBefore, documentRevisionAfter: session.getDocumentRevision(), impactScope: "declared_param", verificationPassed: ver.simulationPassed, failedMilestones: [] });
        } else if (round === 6) {
          expect((await creator.redo()).result.status).toBe("accepted");
          const redone = session.redo();
          expect(redone?.result.status).toBe("accepted");
          const ver = await runRoundVerification("declared_param");
          expect(ver.simulationPassed).toBe(true);
          ledger.push({ round, kind: "redo", operationId: redone!.result.operationId, documentRevisionBefore: revBefore, documentRevisionAfter: session.getDocumentRevision(), impactScope: "declared_param", verificationPassed: ver.simulationPassed, failedMilestones: [] });
        } else if (round === 7) {
          const { assetId, ...patch } = await prepareAsset(2);
          const trace = suite.milestones.find((milestone) => milestone.milestone === "core_action")!.actionTrace;
          const replay = async () => (await simDriver.runMilestones({ suite, milestones: suite.milestones.filter((milestone) => milestone.milestone === "core_action"), seed: trace.seed }))[0];
          const beforeVisualAdoption = await replay();
          const { opId, revAfter } = await dispatchEdit(
            round,
            { kind: "asset_slot", slotId: workCfg.assetSlotId },
            patch,
            "inspector",
            { assetId },
          );
          expect(session.getAssetSlot(workCfg.assetSlotId)?.adoptedHash).toBe(patch.adoptedHash);
          assetHashBeforeRound17 = patch.adoptedHash;
          const afterVisualAdoption = await replay();
          expect(afterVisualAdoption?.events).toEqual(beforeVisualAdoption?.events);
          expect(afterVisualAdoption?.metrics.moduleMetrics).toEqual(beforeVisualAdoption?.metrics.moduleMetrics);
          const ver = await runRoundVerification("asset_slot");
          expect(ver.plan.routingMode).toBe("controlled_asset_contract");
          expect(ver.simulationPassed).toBe(true);
          ledger.push({ round, kind: "asset_slot_adopt", operationId: opId, documentRevisionBefore: revBefore, documentRevisionAfter: revAfter, impactScope: "asset_slot", verificationPassed: ver.simulationPassed, failedMilestones: [] });
        } else if (round === 8) {
          const checkpointId = await sealCheckpoint(round);
          const ver = await runRoundVerification("declared_param");
          expect(ver.simulationPassed).toBe(true);
          ledger.push({ round, kind: "checkpoint_seal", operationId: checkpointId, documentRevisionBefore: revBefore, documentRevisionAfter: session.getDocumentRevision(), impactScope: "declared_param", checkpointId, verificationPassed: ver.simulationPassed, failedMilestones: [] });
        } else if (round === 9) {
          const edit = workCfg.entityEditSequence[1]!;
          const { opId, revAfter } = await dispatchEdit(round, edit.target, edit.patch, "stage_direct");
          const ver = await runRoundVerification("object_prop");
          expect(ver.simulationPassed).toBe(true);
          ledger.push({ round, kind: "object_prop", operationId: opId, documentRevisionBefore: revBefore, documentRevisionAfter: revAfter, impactScope: "object_prop", verificationPassed: ver.simulationPassed, failedMilestones: [] });
        } else if (round === 10) {
          const { rule: nextRule, receipt } = await loadCompiledRule(false);
          const swap = session.hotSwapModule(nextRule);
          expect(swap.status).toBe("migrated");
          activeRule = nextRule;
          activeCodeDigest = receipt.compiledCodeDigest;
          activeCompiledCode = receipt.compiledCode;
          const ver = await runRoundVerification("behavior_code");
          expect(ver.plan.routingMode).toBe("full_integration");
          expect(ver.simulationPassed).toBe(true);
          ledger.push({ round, kind: "behavior_hot_swap", operationId: `hotswap-r10`, documentRevisionBefore: revBefore, documentRevisionAfter: session.getDocumentRevision(), impactScope: "behavior_code", moduleReceiptId: receipt.receiptId, verificationPassed: ver.simulationPassed, failedMilestones: [] });
        } else if (round === 11) {
          const { opId, revAfter } = await dispatchEdit(round, { kind: "param" }, workCfg.paramSequence[2]!, "slider");
          const ver = await runRoundVerification("declared_param");
          expect(ver.simulationPassed).toBe(true);
          ledger.push({ round, kind: "declared_param", operationId: opId, documentRevisionBefore: revBefore, documentRevisionAfter: revAfter, impactScope: "declared_param", verificationPassed: ver.simulationPassed, failedMilestones: [] });
        } else if (round === 12) {
          const edit = workCfg.entityEditSequence[2]!;
          const { opId, revAfter } = await dispatchEdit(round, edit.target, edit.patch, "chat");
          const ver = await runRoundVerification("object_prop");
          expect(ver.simulationPassed).toBe(true);
          ledger.push({ round, kind: "object_prop", operationId: opId, documentRevisionBefore: revBefore, documentRevisionAfter: revAfter, impactScope: "object_prop", verificationPassed: ver.simulationPassed, failedMilestones: [] });
        } else if (round === 13) {
          expect((await creator.undo()).result.status).toBe("accepted");
          const undone = session.undo();
          expect(undone?.result.status).toBe("accepted");
          const ver = await runRoundVerification("object_prop");
          expect(ver.simulationPassed).toBe(true);
          ledger.push({ round, kind: "undo", operationId: undone!.result.operationId, documentRevisionBefore: revBefore, documentRevisionAfter: session.getDocumentRevision(), impactScope: "object_prop", verificationPassed: ver.simulationPassed, failedMilestones: [] });
        } else if (round === 14) {
          const recipeId = workCfg.artRecipes[1]!;
          const { opId, revAfter } = await dispatchEdit(round, { kind: "param" }, { artRecipeId: recipeId }, "inspector");
          expect(session.getArtRecipe()?.id).toBe(recipeId);
          const ver = await runRoundVerification("declared_param");
          expect(ver.simulationPassed).toBe(true);
          ledger.push({ round, kind: "art_recipe_switch", operationId: opId, documentRevisionBefore: revBefore, documentRevisionAfter: revAfter, impactScope: "declared_param", verificationPassed: ver.simulationPassed, failedMilestones: [] });
        } else if (round === 15) {
          const { opId, revAfter } = await dispatchEdit(round, { kind: "param" }, workCfg.paramSequence[3]!, "slider");
          const ver = await runRoundVerification("declared_param");
          expect(ver.simulationPassed).toBe(true);
          ledger.push({ round, kind: "declared_param", operationId: opId, documentRevisionBefore: revBefore, documentRevisionAfter: revAfter, impactScope: "declared_param", verificationPassed: ver.simulationPassed, failedMilestones: [] });
        } else if (round === 16) {
          const checkpointId = await sealCheckpoint(round);
          const ver = await runRoundVerification("declared_param");
          expect(ver.simulationPassed).toBe(true);
          ledger.push({ round, kind: "checkpoint_seal", operationId: checkpointId, documentRevisionBefore: revBefore, documentRevisionAfter: session.getDocumentRevision(), impactScope: "declared_param", checkpointId, verificationPassed: ver.simulationPassed, failedMilestones: [] });
        } else if (round === 17) {
          const { assetId, ...patch } = await prepareAsset(3);
          const { opId, revAfter } = await dispatchEdit(
            round,
            { kind: "asset_slot", slotId: workCfg.assetSlotId },
            patch,
            "inspector",
            { assetId },
          );
          expect(session.getAssetSlot(workCfg.assetSlotId)?.adoptedHash).toBe(patch.adoptedHash);
          const ver = await runRoundVerification("asset_slot");
          expect(ver.simulationPassed).toBe(true);
          ledger.push({ round, kind: "asset_slot_adopt", operationId: opId, documentRevisionBefore: revBefore, documentRevisionAfter: revAfter, impactScope: "asset_slot", verificationPassed: ver.simulationPassed, failedMilestones: [] });
        } else if (round === 18) {
          const creatorUndone = await creator.undo();
          expect(creatorUndone.result.status).toBe("accepted");
          expect(
            creator.getSnapshot().documentView.assetSlots.find((s) => s.slotId === workCfg.assetSlotId)?.adoptedHash,
          ).toBe(assetHashBeforeRound17);
          const undone = session.undo();
          expect(undone?.result.status).toBe("accepted");
          expect(session.getAssetSlot(workCfg.assetSlotId)?.adoptedHash).toBe(assetHashBeforeRound17);
          const ver = await runRoundVerification("asset_slot");
          expect(ver.simulationPassed).toBe(true);
          ledger.push({ round, kind: "undo", operationId: undone!.result.operationId, documentRevisionBefore: revBefore, documentRevisionAfter: session.getDocumentRevision(), impactScope: "asset_slot", verificationPassed: ver.simulationPassed, failedMilestones: [] });
        } else if (round === 19) {
          const { opId, revAfter } = await dispatchEdit(round, { kind: "param" }, workCfg.paramSequence[4]!, "slider");
          const ver = await runRoundVerification("declared_param");
          expect(ver.simulationPassed).toBe(true);
          ledger.push({ round, kind: "declared_param", operationId: opId, documentRevisionBefore: revBefore, documentRevisionAfter: revAfter, impactScope: "declared_param", verificationPassed: ver.simulationPassed, failedMilestones: [] });
        } else if (round === 20) {
          const edit = workCfg.entityEditSequence[3]!;
          const { opId, revAfter } = await dispatchEdit(round, edit.target, edit.patch, "stage_direct");
          const ver = await runRoundVerification("object_prop");
          expect(ver.simulationPassed).toBe(true);
          ledger.push({ round, kind: "object_prop", operationId: opId, documentRevisionBefore: revBefore, documentRevisionAfter: revAfter, impactScope: "object_prop", verificationPassed: ver.simulationPassed, failedMilestones: [] });
        } else if (round === 21) {
          const checkpointId = await sealCheckpoint(round);
          preRegressionCheckpointId = checkpointId;
          const ver = await runRoundVerification("declared_param");
          expect(ver.simulationPassed).toBe(true);
          ledger.push({ round, kind: "checkpoint_seal", operationId: checkpointId, documentRevisionBefore: revBefore, documentRevisionAfter: session.getDocumentRevision(), impactScope: "declared_param", checkpointId, verificationPassed: ver.simulationPassed, failedMilestones: [] });
        } else if (round === 22) {
          // Deliberate regression injection via behavior module hot-swap!
          const { rule: brokenRule, receipt } = await loadCompiledRule(true);
          const swap = session.hotSwapModule(brokenRule);
          expect(swap.status).toBe("migrated");
          activeRule = brokenRule;
          activeCodeDigest = receipt.compiledCodeDigest;
          activeCompiledCode = receipt.compiledCode;

          const ver = await runRoundVerification("behavior_code");
          const failedMilestones = (ver.simulationEvidence?.milestoneResults ?? [])
            .filter((m) => m.status === "failed")
            .map((m) => m.milestone);
          expect(ver.simulationPassed).toBe(false);
          expect(failedMilestones).toContain("success");

          const regressedReport = buildFourLayerQualificationReport({
            projectId: doc.projectId,
            contentIdentity: computeContentIdentityFromSession(session, activeCodeDigest),
            engineering: {
              buildSucceeded: true,
              assetIntegrityOk: true,
              offlineCompliant: true,
              evidenceRecords: ver.allEvidence,
            },
            explicitRequirements: {
              requirements: requirements.map((id) => ({ requirementId: id, text: id, mustPreserve: true })),
              evidenceRecords: ver.allEvidence,
            },
            targetDeviceBudget: { measurements: [] },
          });
          expect(regressedReport.layers.explicit_requirements.status).toBe("failed");

          const record: EvolutionRoundRecord = {
            round,
            kind: "regression_inject",
            operationId: "inject-regressed-rule-r22",
            documentRevisionBefore: revBefore,
            documentRevisionAfter: session.getDocumentRevision(),
            impactScope: "behavior_code",
            moduleReceiptId: receipt.receiptId,
            verificationPassed: ver.simulationPassed,
            failedMilestones,
          };
          regressionDetectedRound = record;
          ledger.push(record);
        } else if (round === 23) {
          // Roll back cleanly to the sealed pre-regression checkpoint!
          const safe = checkpoints.get(preRegressionCheckpointId)!;
          expect(safe).toBeDefined();
          session.step();
          await cas.verifySealedSource(safe.sourceRev);
          const checkpointBytes = await cas.readSourceFile(safe.sourceRev, "src/runtime-checkpoint.json");
          expect(checkpointBytes).not.toBeNull();
          const checkpoint = JSON.parse(checkpointBytes!) as {
            state: RuntimeSessionSnapshot;
            documentView: ReturnType<CreatorSession["getSnapshot"]>["documentView"];
            activeCodeDigest: string;
            activeCompiledCode: string;
          };
          expect(checkpoint.documentView.artRecipeId).toBe(checkpoint.state.artRecipeId);
          expect(checkpoint.documentView.assetSlots).toEqual(checkpoint.state.assetSlots);
          expect(checkpoint.activeCodeDigest).toBe(safe.codeDigest);
          expect(sha256Hex(checkpoint.activeCompiledCode)).toBe(safe.codeDigest);
          activeRule = new Function(`${checkpoint.activeCompiledCode}\nreturn __pmExports.behaviorModule;`)() as RuntimeBehaviorModule<any>;
          expect(session.hotSwapModule(activeRule).status).toBe("migrated");
          session.restore(checkpoint.state);
          const { documentRevision, activeRuntimeRevision, ...restored } = session.snapshot();
          expect({ ...restored, documentRevision: checkpoint.state.documentRevision, activeRuntimeRevision: checkpoint.state.activeRuntimeRevision }).toEqual(checkpoint.state);
          expect(documentRevision).toBeGreaterThan(revBefore);
          expect(activeRuntimeRevision).toBe(documentRevision);
          activeCodeDigest = safe.codeDigest;
          activeCompiledCode = checkpoint.activeCompiledCode;

          const ver = await runRoundVerification("behavior_code", true);
          expect(ver.simulationPassed).toBe(true);
          ledger.push({
            round,
            kind: "checkpoint_rollback",
            operationId: `rollback-${safe.checkpointId}`,
            documentRevisionBefore: revBefore,
            documentRevisionAfter: session.getDocumentRevision(),
            impactScope: "behavior_code",
            checkpointId: safe.checkpointId,
            verificationPassed: ver.simulationPassed,
            failedMilestones: [],
          });
        } else if (round === 24) {
          const { opId, revAfter } = await dispatchEdit(round, { kind: "param" }, workCfg.paramSequence[5]!, "slider");
          const ver = await runRoundVerification("declared_param");
          expect(ver.simulationPassed).toBe(true);
          ledger.push({ round, kind: "declared_param", operationId: opId, documentRevisionBefore: revBefore, documentRevisionAfter: revAfter, impactScope: "declared_param", verificationPassed: ver.simulationPassed, failedMilestones: [] });
        } else if (round === 25) {
          const checkpointId = await sealCheckpoint(round);
          const ver = await runRoundVerification("behavior_code", true);
          expect(ver.simulationPassed).toBe(true);
          ledger.push({ round, kind: "checkpoint_seal", operationId: checkpointId, documentRevisionBefore: revBefore, documentRevisionAfter: session.getDocumentRevision(), impactScope: "behavior_code", checkpointId, verificationPassed: ver.simulationPassed, failedMilestones: [] });
        }

        assertDocumentInvariants(session, 0);
      }

      // Assert full 25-round evolution invariants
      expect(ledger).toHaveLength(25);
      expect(regressionDetectedRound).not.toBeNull();
      expect(regressionDetectedRound!.round).toBe(22);
      expect(regressionDetectedRound!.operationId).toBe("inject-regressed-rule-r22");
      expect(regressionDetectedRound!.moduleReceiptId).toMatch(/^[0-9a-f]{64}$/);
      expect(regressionDetectedRound!.documentRevisionBefore).toBe(checkpoints.get(preRegressionCheckpointId)!.documentRevision);
      expect(regressionDetectedRound!.documentRevisionAfter).toBe(regressionDetectedRound!.documentRevisionBefore + 1);
      expect(regressionDetectedRound!.verificationPassed).toBe(false);
      // Every round other than the deliberate injection at Round 22 passed!
      expect(ledger.filter((r) => r.round !== 22).every((r) => r.verificationPassed)).toBe(true);

      // The fixture provides deterministic simulation evidence; browser and device coverage remain unverified.
      const finalIdentity = computeContentIdentityFromSession(session, activeCodeDigest);
      const finalVer = await scheduler.executePlan({
        suite,
        contentIdentity: finalIdentity,
        seed: doc.seed ?? 42,
        planInput: {
          impactScopes: ["behavior_code"],
          moduleContracts: session.snapshot().moduleContracts ?? [activeRule.contract],
          forceFullIntegration: true,
        },
        simulationDriver: simDriver,
      });
      expect(finalVer.passed).toBe(false);
      expect(finalVer.missingCoverage).toContain("missing_browser_integration_driver");
      expect(finalVer.simulationEvidence?.passed).toBe(true);
      const reopened = await openCreator();
      expect(reopened.getSnapshot().documentView).toEqual(creator.getSnapshot().documentView);
      expect(reopened.getSnapshot().documentView.artRecipeId).toBe(session.getArtRecipe()?.id);
      expect(reopened.getSnapshot().documentView.assetSlots).toEqual(session.snapshot().assetSlots);
      expect(reopened.getSnapshot().undoCount).toBe(creator.getSnapshot().undoCount);
      reopened.close();
      creator.close();
      // Identical inputs from Round 25 hit the content-addressed verification cache!
      expect(finalVer.cacheHits).toBeGreaterThanOrEqual(1);

      const finalQualification = buildFourLayerQualificationReport({
        projectId: doc.projectId,
        checkpointId: ledger.at(-1)!.checkpointId!,
        contentIdentity: finalIdentity,
        engineering: {
          buildSucceeded: true,
          assetIntegrityOk: true,
          offlineCompliant: true,
          evidenceRecords: finalVer.allEvidence,
        },
        explicitRequirements: {
          requirements: requirements.map((id) => ({ requirementId: id, text: id, mustPreserve: true })),
          evidenceRecords: finalVer.allEvidence,
        },
        targetDeviceBudget: {
          measurements: [
            {
              profileId: "desktop_baseline",
              captureEnvironment: "desktop_dual_viewport",
              isRealTargetDevice: false,
              rafCadence: { p95Ms: 16.4, frameOver50msRatio: 0, intervals: 600 },
              sustainedPlaytestMinutes: 10,
              memoryMonotonicLeakDetected: false,
              inputBlockedCount: 0,
              audioBlockedCount: 0,
              pauseResumeBlockedCount: 0,
            },
            {
              profileId: "ios_safari_min",
              captureEnvironment: "desktop_dual_viewport",
              isRealTargetDevice: false,
              rafCadence: { p95Ms: 17.1, frameOver50msRatio: 0, intervals: 600 },
              sustainedPlaytestMinutes: 10,
              memoryMonotonicLeakDetected: false,
              inputBlockedCount: 0,
              audioBlockedCount: 0,
              pauseResumeBlockedCount: 0,
            },
          ],
        },
        humanPreference: null,
      });

      expect(finalQualification.layers.engineering_runnable.coverageScope).toBe("simulation_only");
      expect(finalQualification.layers.engineering_runnable.fullBrowserIntegrationVerified).toBe(false);
      expect(finalQualification.layers.explicit_requirements.status).toBe("passed");
      expect(finalQualification.layers.target_device_budget.status).toBe("unverified_on_target_device");
      expect(finalQualification.layers.human_preference.status).toBe("unverified");
      expect(finalQualification.highQualityBadge.eligible).toBe(false);
      } finally {
        mediaJobJournal.close();
      }
    });
  }

  it("pinpoints a declared-parameter regression by exact revision/operationId and recovers 100% via undo", async () => {
    const { session, doc, suite, rule } = buildPuzzleWork();
    const scheduler = new VerificationScheduler();
    const simDriver = createRuntimeSessionVerificationDriver({ session });
    const codeDigest = sha256Hex(`${rule.contract.id}@${rule.contract.version}`);

    // Baseline passes all 6 milestones
    const baseVer = await scheduler.executePlan({
      suite,
      contentIdentity: computeContentIdentityFromSession(session, codeDigest),
      seed: doc.seed ?? 303,
      planInput: {
        impactScopes: ["declared_param"],
        moduleContracts: session.snapshot().moduleContracts ?? [rule.contract],
        affectedMilestones: [...VERIFICATION_MILESTONE_KINDS],
      },
      simulationDriver: simDriver,
    });
    expect(baseVer.passed).toBe(true);

    // Inject a deliberate parameter regression: disabling jamPenaltyEnabled breaks intentional_error & failure_recovery!
    const revBefore = session.getDocumentRevision();
    const badOpId = "op-bad-disable-jam";
    const badEdit = session.applyEditCommand({
      operationId: badOpId,
      projectSessionEpoch: 1,
      expectedDocumentRevision: revBefore,
      target: { kind: "param" },
      patch: { jamPenaltyEnabled: false },
      applyPolicy: "live",
      source: "inspector",
    });
    expect(badEdit.result.status).toBe("accepted");
    const regressedRev = session.getDocumentRevision();
    expect(regressedRev).toBe(revBefore + 1);

    const regressedVer = await scheduler.executePlan({
      suite,
      contentIdentity: computeContentIdentityFromSession(session, codeDigest),
      seed: doc.seed ?? 303,
      planInput: {
        impactScopes: ["declared_param"],
        moduleContracts: session.snapshot().moduleContracts ?? [rule.contract],
        affectedMilestones: [...VERIFICATION_MILESTONE_KINDS],
      },
      simulationDriver: simDriver,
    });
    expect(regressedVer.passed).toBe(false);
    const failedMilestones = (regressedVer.simulationEvidence?.milestoneResults ?? [])
      .filter((m) => m.status === "failed")
      .map((m) => m.milestone);
    expect(failedMilestones).toContain("intentional_error");
    expect(failedMilestones).toContain("failure_recovery");

    // Undo recovers 100% cleanly back to green!
    const undone = session.undo();
    expect(undone?.result.status).toBe("accepted");
    expect(session.getParam("jamPenaltyEnabled")).toBe(true);

    const recoveredVer = await scheduler.executePlan({
      suite,
      contentIdentity: computeContentIdentityFromSession(session, codeDigest),
      seed: doc.seed ?? 303,
      planInput: {
        impactScopes: ["declared_param"],
        moduleContracts: session.snapshot().moduleContracts ?? [rule.contract],
        affectedMilestones: [...VERIFICATION_MILESTONE_KINDS],
      },
      simulationDriver: simDriver,
    });
    expect(recoveredVer.passed).toBe(true);
  });

  it("persists ArtRecipe switches and verified asset adoptions through CreatorSession, StudioHost CAS checkpoint, GC, and reopen while rejecting tampered bytes", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "pm-gap3-cas-gc-"));
    workspaces.push(root);

    // 1. StudioHost ArtRecipe EditCommand -> draft checkpoint -> CAS GC -> reopen persistence
    const host = new StudioHost({
      playtest: {
        suiteVersion: "gap3-test",
        run: async () => {
          throw new Error("Draft checkpoint must not invoke browser gate");
        },
      },
    });
    try {
      const created = await host.createProject({
        targetDir: path.join(root, "art-recipe-game"),
        name: "ArtRecipe GC Persistence",
        engineId: "three-3d",
        skeletonId: "blank",
        autoBootstrapV1: false,
      });
      const req = { projectId: created.project.projectId, projectSessionId: created.projectSessionId };
      const initial = await host.getCreatorSessionState(req);
      const switched = await host.dispatchEditCommand({
        ...req,
        command: {
          operationId: "op-art-recipe-switch",
          projectSessionEpoch: initial.projectSessionEpoch,
          expectedDocumentRevision: initial.documentRevision,
          target: { kind: "param", key: "artRecipeId" },
          patch: { artRecipeId: "atmospheric-twilight-noir" },
          source: "inspector",
        },
      });
      expect(switched.result.status).toBe("accepted");
      expect(switched.snapshot.documentView.artRecipeId).toBe("atmospheric-twilight-noir");

      // Invalid ArtRecipe ID rejected cleanly
      const invalidSwitch = await host.dispatchEditCommand({
        ...req,
        command: {
          operationId: "op-art-recipe-invalid",
          projectSessionEpoch: initial.projectSessionEpoch,
          expectedDocumentRevision: switched.snapshot.documentRevision,
          target: { kind: "param", key: "artRecipeId" },
          patch: { artRecipeId: "non-existent-recipe" },
          source: "inspector",
        },
      });
      expect(invalidSwitch.result.status).toBe("rejected");

      const checkpoint = await host.createCreatorCheckpoint({ ...req, label: "art-recipe-chk" });
      expect(checkpoint.ok).toBe(true);
      await host.pruneProjectCache({ ...req, minAgeMs: 0 });

      const records = JSON.parse(
        await readFile(path.join(created.workspaceDir, ".pressmake/creator-session/checkpoints.json"), "utf8"),
      ) as Array<{ sourceRev: string }>;
      const cas = new LocalCasStore(path.join(created.workspaceDir, ".pressmake/cas"));
      await cas.init();
      const persistedDoc = JSON.parse((await cas.readSourceFile(records[0]!.sourceRev, "src/editable-document.json"))!);
      expect(persistedDoc.artRecipeId).toBe("atmospheric-twilight-noir");

      await host.closeProject();
      const reopened = await host.openProject({ projectDir: created.workspaceDir, autoBootstrapV1: false });
      const recovered = await host.getCreatorSessionState({
        projectId: reopened.project.projectId,
        projectSessionId: reopened.projectSessionId,
      });
      expect(recovered.documentView.artRecipeId).toBe("atmospheric-twilight-noir");
      expect(recovered.undoCount).toBe(1);
    } finally {
      await host.closeProject();
    }

    // 2. Verify adoption, undo/redo, and a cold start from the sealed source without a session journal.
    const intakeWs = path.join(root, "intake-ws");
    await mkdir(path.join(intakeWs, "src"), { recursive: true });
    await mkdir(path.join(intakeWs, "assets"), { recursive: true });
    await writeFile(path.join(intakeWs, "src", "config.json"), canonicalJson({ schemaVersion: 1, specs: [], values: {} }));

    const v1Bytes = visualVariant(1);
    const v2Bytes = visualVariant(2);
    const v1Hash = sha256Hex(v1Bytes);
    const v2Hash = sha256Hex(v2Bytes);
    await writeFile(path.join(intakeWs, "assets/prop-v1.glb"), v1Bytes);
    await writeFile(path.join(intakeWs, "assets/prop-v2.glb"), v2Bytes);
    await writeFile(path.join(intakeWs, "src/assets.manifest.json"), canonicalJson({
      schemaVersion: 1,
      slots: [{ slotId: "hero-prop", kind: "model3d", label: "Hero Prop", adoptedPath: "assets/prop-v1.glb", adoptedHash: v1Hash,
        provenance: { source: "procedural", license: "MIT" } }],
    }));

    const intakeRegistry = new Map([
      [
        "intake-prop-v2",
        {
          assetId: "intake-prop-v2",
          projectId: "proj-intake",
          adoptedPath: "assets/prop-v2.glb",
          contentHash: v2Hash,
        },
      ],
    ]);
    const verifier = createMediaJobAndIntakeAssetVerifier({
      projectId: "proj-intake",
      verifiedIntakeRegistry: intakeRegistry,
      assetRootDir: intakeWs,
    });
    const openIntakeSession = () =>
      CreatorSession.open({
        workspaceDir: intakeWs,
        projectId: "proj-intake",
        projectSessionEpoch: 1,
        engineId: "three-3d",
        assetAdoptionVerifier: verifier,
      });

    const cs1 = await openIntakeSession();
    // Tamper 1 byte on disk before adoption -> verifier MUST reject!
    const tamperedBytes = Buffer.from(v2Bytes);
    tamperedBytes[tamperedBytes.length - 1] = tamperedBytes[tamperedBytes.length - 1]! ^ 0xff;
    await writeFile(path.join(intakeWs, "assets/prop-v2.glb"), tamperedBytes);
    const tamperedAdopt = await cs1.dispatchVerifiedAssetAdoption({
      operationId: "op-adopt-tampered",
      projectSessionEpoch: 1,
      expectedDocumentRevision: 0,
      slotId: "hero-prop",
      assetId: "intake-prop-v2",
      adoptedPath: "assets/prop-v2.glb",
      contentHash: v2Hash,
      verificationSource: "asset_service_intake",
    });
    expect(tamperedAdopt.result.status).toBe("rejected");
    expect(tamperedAdopt.result.reason).toMatch(/SHA-256 mismatch/i);

    // Restore authentic bytes -> verified adoption succeeds!
    await writeFile(path.join(intakeWs, "assets/prop-v2.glb"), v2Bytes);
    const validAdopt = await cs1.dispatchVerifiedAssetAdoption({
      operationId: "op-adopt-valid",
      projectSessionEpoch: 1,
      expectedDocumentRevision: 0,
      slotId: "hero-prop",
      assetId: "intake-prop-v2",
      adoptedPath: "assets/prop-v2.glb",
      contentHash: v2Hash,
      verificationSource: "asset_service_intake",
    });
    expect(validAdopt.result.status).toBe("accepted");
    expect(validAdopt.snapshot.documentView.assetSlots[0]?.adoptedHash).toBe(v2Hash);
    cs1.close();

    // Reopen session from disk -> undo & redo verified adoption works across restart!
    const cs2 = await openIntakeSession();
    expect(cs2.getSnapshot().documentView.assetSlots[0]?.adoptedHash).toBe(v2Hash);
    const undone = await cs2.undo(1);
    expect(undone.result.status).toBe("accepted");
    expect(undone.snapshot.documentView.assetSlots[0]?.adoptedHash).toBe(v1Hash);
    await writeFile(path.join(intakeWs, "assets/prop-v2.glb"), tamperedBytes);
    const tamperedRedo = await cs2.redo(1);
    expect(tamperedRedo.result.status).toBe("rejected");
    expect(tamperedRedo.snapshot.documentView.assetSlots[0]?.adoptedHash).toBe(v1Hash);
    expect(tamperedRedo.snapshot.canRedo).toBe(true);
    await writeFile(path.join(intakeWs, "assets/prop-v2.glb"), v2Bytes);
    const redone = await cs2.redo(1);
    expect(redone.result.status).toBe("accepted");
    const assetSlots = redone.snapshot.documentView.assetSlots;
    expect(assetSlots[0]?.adoptedHash).toBe(v2Hash);
    cs2.close();

    const store = new LocalCasStore(path.join(root, "intake-cas"));
    await store.init();
    await writeFile(path.join(intakeWs, "src/editable-document.json"), canonicalJson({ schemaVersion: 1, entities: [], assetSlots }));
    const { sourceRev } = await store.snapshotSource(intakeWs);
    await verifyCheckpointAssetBindings({ store }, sourceRev, assetSlots, sourceRev);
    await expect(verifyCheckpointAssetBindings({ store }, sourceRev,
      [{ ...assetSlots[0]!, adoptedHash: v1Hash }], sourceRev)).rejects.toThrow(/digest differs/);
    const coldWorkspace = path.join(root, "intake-cold-ws");
    await store.restoreSource(sourceRev, coldWorkspace);
    const cold = await CreatorSession.open({ workspaceDir: coldWorkspace, projectId: "proj-intake", projectSessionEpoch: 2, engineId: "three-3d" });
    expect(cold.getSnapshot().documentView.assetSlots).toEqual(assetSlots);
    cold.close();
  });
});
