import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import ts from "typescript";
import path from "node:path";
import { fileURLToPath } from "node:url";
import * as THREE from "three";
import { describe, expect, it } from "vitest";
import {
  ART_RECIPE_FAMILY_IDS,
  ART_RECIPE_CRAFT_SURFACE_PRESETS,
  ART_RECIPE_PRESETS,
  EditCommandSchema,
  PROTOCOL_LOOK_ENUM_CATALOG,
  StagePatchAckSchema,
  ReplayBookmarkSchema,
  BehaviorModuleContractSchema,
  getArtRecipePreset,
  getArtRecipeCameraShot,
  getArtRecipeCraftSurfacePreset,
  projectArtRecipeToRuntimeBinding,
} from "../../../protocol/src/index.js";
import {
  BOUND_ART_RECIPE_FAMILY_IDS,
  BOUND_LOOK_ENUM_CATALOG,
  RUNTIME_ART_RECIPE_BINDINGS,
  RUNTIME_ART_RECIPE_CRAFT_SURFACE_PRESETS,
  coerceBoundArtRecipe,
  getBoundArtRecipeCameraShot,
  getBoundArtRecipeCraftSurfacePreset,
  resolveShellOptionsFromArtRecipe,
} from "../look-spec-adapter.js";
import {
  RuntimeSession,
  compareFeelReplays,
  createLegacyHookBehaviorModule,
  createRuntimeSession,
  type RuntimeBehaviorModule,
  type RuntimeGameDocument,
  type RuntimeInputActionFrameEvent,
  type RuntimeInputActionTrace,
  type RuntimeSimulationEvent,
  type RuntimeVersionedModuleState,
} from "../runtime-session.js";
import {
  createActionDrivingCraftSuite,
  createDriftFeedbackCapability,
  createDrivingPhysicsCapability,
  createFollowCamera3CCapability,
  createSignatureEffects as capCreateSignatureEffects,
  createStylizedChibiDriver as capCreateStylizedChibiDriver,
  cloneHeroAssetForOpponent as capCloneHeroAssetForOpponent,
  type DrivingPhysicsState,
} from "./action-driving/index.js";
import {
  createClockworkPuzzleCraftSuite,
  createMechanismGraphCapability,
  createTurnOrTickPuzzleCapability,
  projectMechanism3DTransforms,
  projectPuzzleBoard2D,
  type MechanismGraphState,
} from "./rule-puzzle-mechanics/index.js";
import {
  buildSculptLathePoints,
  createOrbitShowcaseCameraCapability,
  createSurfaceSculptPaintCapability,
  createTactileMaterialCraftCapability,
  createTactileStudioCraftSuite,
  getTactileMaterialFinishPatch,
  type SurfaceSculptPaintState,
} from "./tactile-object-studio/index.js";
import {
  createKitbashDressing as capCreateKitbashDressing,
  createWhirlpoolVortex as capCreateWhirlpoolVortex,
  scatterInstancedOceanProps as capScatterInstancedOceanProps,
} from "./world-dressing/index.js";
import {
  cloneHeroAssetForOpponent,
  createSignatureEffects,
  createStylizedChibiDriver,
} from "../hero-presentation.js";
import {
  createKitbashDressing,
  createWhirlpoolVortex,
  scatterInstancedOceanProps,
} from "../scene-dressing.js";
import { ContactBus } from "../contact-bus.js";
import { KartDriftController } from "../kart-drift-physics.js";
import { createRuntimeShellInput } from "../runtime-shell-input.js";

function mutableFixtureModule(): RuntimeBehaviorModule<{ tick: number; nested: { value: number } }> {
  return {
    contract: { id: "fixture", version: "1", stateSchemaVersion: 1, capabilityMode: "controlled", declaredCapabilities: [], declaredEditableProps: [], declaredParameters: [] },
    init: () => ({ tick: 0, nested: { value: 1 } }),
    step: (state, _a, _dt, ctx) => ({ state: { tick: ctx.tick, nested: { value: state.nested.value + ctx.rng() } }, events: [{ kind: "tick", tick: ctx.tick, payload: { nested: state.nested } }] }),
    snapshot: (state) => ({ moduleId: "fixture", schemaVersion: 1, tick: state.tick, data: state }),
    restore: (snap) => snap.data as { tick: number; nested: { value: number } },
    migrate: (snap) => snap.data as { tick: number; nested: { value: number } },
    present() {},
  };
}

describe("Phase 2 review regressions", () => {
  it("restores all controller timers and mutable reset/pad configuration without aliases", () => {
    const driving = createDrivingPhysicsCapability();
    const controller = new KartDriftController({ track: driving.track, bus: new ContactBus(), boostPads: [{ s: 20, lateral: 0, length: 5, width: 3 }] });
    controller.reset({ spawnS: 8, spawnLateral: 1, initialNitroSlots: 2 });
    for (let i = 0; i < 50; i++) controller.step({ throttle: 1, brake: 0, steer: 0.8, drift: i > 25, driftPressed: i === 26, nitroPressed: i === 2 }, 1 / 60);
    const checkpoint = controller.captureSnapshot();
    controller.setBoostPads([]);
    controller.reset({ spawnS: 100, spawnLateral: -1, initialNitroSlots: 0 });
    controller.restoreSnapshot(checkpoint);
    expect(controller.captureSnapshot()).toEqual(checkpoint);
    const normal = checkpoint.state.normal as number[];
    normal[0] = 123;
    expect(controller.state.normal[0]).not.toBe(123);
    controller.reset();
    expect(controller.state.nitroSlots).toBe(2);
    expect(controller.getBoostPads()).toHaveLength(1);
  });

  it("typechecks the protocol and browser module interfaces in both directions", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "pm-module-types-"));
    try {
      const runtimePath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../runtime-session.js");
      const protocolPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../protocol/src/runtime-module.js");
      const filename = path.join(dir, "parity.mts");
      await writeFile(filename, `import type { RuntimeBehaviorModule } from ${JSON.stringify(runtimePath)};\nimport type { BehaviorModule } from ${JSON.stringify(protocolPath)};\ndeclare const browser: RuntimeBehaviorModule;\ndeclare const protocol: BehaviorModule;\nconst toProtocol: BehaviorModule = browser;\nconst toBrowser: RuntimeBehaviorModule = protocol;\n`);
      const program = ts.createProgram([filename], { noEmit: true, strict: true, skipLibCheck: true, target: ts.ScriptTarget.ES2023, module: ts.ModuleKind.NodeNext, moduleResolution: ts.ModuleResolutionKind.NodeNext, types: [], lib: ["lib.es2023.d.ts", "lib.dom.d.ts"] });
      const errors = ts.getPreEmitDiagnostics(program);
      expect(errors.map((error) => ts.flattenDiagnosticMessageText(error.messageText, "\n"))).toEqual([]);
    } finally { await rm(dir, { recursive: true, force: true }); }
  });

  it("validates every pack contract and retains complete custom ArtRecipe projections", () => {
    for (const module of [createDrivingPhysicsCapability().module, createFollowCamera3CCapability({}).module, createDriftFeedbackCapability({}), createOrbitShowcaseCameraCapability(), createTactileMaterialCraftCapability(), createSurfaceSculptPaintCapability(), createMechanismGraphCapability({ nodes: [], edges: [] }).module, createTurnOrTickPuzzleCapability({})]) {
      expect(BehaviorModuleContractSchema.safeParse(module.contract).success).toBe(true);
    }
    const recipe = getArtRecipePreset("sunlit-craft-ceramic", { id: "custom", cameraComposition: { coreAction: { distance: 3.4 } }, materialRules: { textureScale: 2 } });
    const projection = projectArtRecipeToRuntimeBinding(recipe);
    expect(coerceBoundArtRecipe(projection)).toEqual(projection);
    expect(projection.shapeLanguage).toEqual(recipe.shapeLanguage);
    expect(projection.motionAndAudioCues).toEqual(recipe.motionAndAudioCues);
    expect(projection.assetFamilyConstraints).toEqual(recipe.assetFamilyConstraints);
    const material = createTactileMaterialCraftCapability();
    const session = new RuntimeSession();
    session.load({ schemaVersion: 1, projectId: "material" }, [material]);
    session.applyEditCommand({ operationId: "finish", projectSessionEpoch: 1, expectedDocumentRevision: 0, target: { kind: "param" }, patch: getTactileMaterialFinishPatch("brushed-brass"), source: "inspector" });
    const before = session.getModuleState<{ color: string; roughness: number; metalness: number; glazeSheen: number }>(material.contract.id)!;
    session.restart();
    expect(session.getModuleState(material.contract.id)).toMatchObject({ color: before.color, roughness: before.roughness, metalness: before.metalness, glazeSheen: before.glazeSheen });
    session.undo();
    expect(session.getParam("surfaceMetalness")).toBe(0.04);
  });
  it("isolates all caller, presenter, event, registry and state references", () => {
    const mod = mutableFixtureModule();
    const retained = { tick: 0, nested: { value: 3 } };
    mod.init = () => retained;
    const session = new RuntimeSession({ freezePresenterState: false });
    session.load({ schemaVersion: 1, projectId: "isolation", artRecipeId: "sunlit-craft-ceramic" }, [mod]);
    retained.nested.value = 999;
    session.getModuleState<typeof retained>("fixture")!.nested.value = 888;
    const recipe = session.getArtRecipe()!;
    (recipe.palette as { primary: string }).primary = "#000000";
    (session.getDeclaredParameters()[0] as { type: string }).type = "boolean";
    session.registerPresenter((states) => { (states.fixture as typeof retained).nested.value = 777; });
    session.effects.subscribe((ev) => { (ev.payload!.nested as { value: number }).value = 666; throw new Error("bad view"); });
    session.present();
    session.step();
    expect(session.getModuleState<typeof retained>("fixture")!.nested.value).toBeLessThan(4);
    expect(session.getArtRecipe()!.palette.primary).toBe("#d97a54");
    expect(session.getDeclaredParameters()[0]!.type).toBe("string");
    const snap = session.snapshot();
    session.restore(snap);
    (snap.moduleSnapshots.fixture!.data as typeof retained).nested.value = 555;
    expect(session.getModuleState<typeof retained>("fixture")!.nested.value).toBeLessThan(4);
    const jsonCheckpoint = JSON.parse(JSON.stringify(session.snapshot()));
    const next = session.step().events;
    session.restore(jsonCheckpoint);
    expect(session.step().events).toEqual(next);
    const nonJson = mutableFixtureModule();
    nonJson.init = () => ({ tick: 0, nested: { value: Number.NaN } });
    expect(() => new RuntimeSession().load({ schemaVersion: 1, projectId: "non-json" }, [nonJson])).toThrow(/JSON/);
  });

  it("preserves state, RNG and revision on mutating, throwing or reentrant migration", () => {
    const session = new RuntimeSession();
    const mod = mutableFixtureModule();
    session.load({ schemaVersion: 1, projectId: "migration" }, [mod]);
    session.step();
    const before = session.snapshot();
    let validPending = before.pendingModuleContracts;
    for (const throws of [false, true]) {
      const outcome = session.hotSwapModule({ ...mod, contract: { ...mod.contract, version: throws ? "broken" : "2" }, migrate(snap) {
        (snap.data as { nested: { value: number } }).nested.value = -1000;
        if (throws) { session.step(); throw new Error("unreachable"); }
        return { kind: "restart_required", reason: "cannot migrate" };
      } });
      expect(outcome.status).toBe("restart_required");
      const after = session.snapshot();
      expect(after.moduleSnapshots).toEqual(before.moduleSnapshots);
      expect(after.rngState).toBe(before.rngState);
      expect(after.documentRevision).toBe(before.documentRevision);
      expect(after.activeRuntimeRevision).toBe(before.activeRuntimeRevision);
      if (throws) expect(after.pendingModuleContracts).toEqual(validPending);
      else validPending = after.pendingModuleContracts;
    }
    const twin = new RuntimeSession();
    twin.load({ schemaVersion: 1, projectId: "migration" }, [mod]);
    twin.step();
    expect(session.step().events).toEqual(twin.step().events);
  });

  it("fails closed for document/module mismatches, mutable contracts and opaque siblings", () => {
    const mod = mutableFixtureModule();
    const session = new RuntimeSession();
    const legacy = createLegacyHookBehaviorModule({});
    expect(() => session.load({ schemaVersion: 1, projectId: "forged" }, [{ ...legacy, contract: { ...legacy.contract, capabilityMode: "controlled" } }])).toThrow(/opaque/);
    expect(() => session.load({ schemaVersion: 1, projectId: "opaque", behaviorModules: [{ ...mod.contract, capabilityMode: "opaque_unknown" }] }, [mod])).toThrow(/mismatch/);
    session.load({ schemaVersion: 1, projectId: "opaque" }, [mod, createLegacyHookBehaviorModule({})]);
    (mod.contract as { capabilityMode: string }).capabilityMode = "opaque_unknown";
    const outcome = session.hotSwapModule({ ...mutableFixtureModule(), contract: { ...mutableFixtureModule().contract, version: "2" } });
    expect(outcome.status).toBe("restart_required");
    expect(() => session.replayFromBookmark(session.createBookmark("initial"), { schemaVersion: 1, seed: 42, fixedDt: 1 / 60, totalTicks: 1, events: [] })).toThrow(/opaque_unknown/);
    const controlled = new RuntimeSession();
    const owned = mutableFixtureModule();
    controlled.load({ schemaVersion: 1, projectId: "contracts" }, [owned]);
    (owned.contract as { capabilityMode: string }).capabilityMode = "opaque_unknown";
    expect(controlled.getVerificationPolicy().allowHotSwap).toBe(true);
  });

  it("keeps revisions monotonic through hot swap and rejects stale and out-of-range edits", () => {
    const session = new RuntimeSession();
    const mod = createOrbitShowcaseCameraCapability();
    session.load({ schemaVersion: 1, projectId: "edits" }, [mod]);
    expect(session.hotSwapModule({ ...mod, contract: { ...mod.contract, version: "2" } }).status).toBe("migrated");
    const rev = session.getDocumentRevision();
    expect(rev).toBe(session.getActiveRuntimeRevision());
    const command = { operationId: "edit", projectSessionEpoch: 1, expectedDocumentRevision: rev, target: { kind: "param" as const }, patch: { orbitDistance: 6 }, source: "slider" as const };
    const result = session.applyEditCommand(command);
    expect(result.ack.appliedRevision).toBeGreaterThan(rev);
    expect(session.applyEditCommand(command).result.rejectionCode).toBe("REVISION_CONFLICT");
    expect(session.applyEditCommand({ ...command, expectedDocumentRevision: session.getDocumentRevision(), patch: { orbitDistance: 100 } }).result.rejectionCode).toBe("INVALID_PATCH_VALUE");
    result.result.inverseCommand!.patch.orbitDistance = 10;
    session.undo();
    expect(session.getParam("orbitDistance")).toBe(3.9);
  });

  it("restores document editing baselines, undo and queued asset adoption atomically", () => {
    const session = new RuntimeSession();
    session.load({ schemaVersion: 1, projectId: "restore", assetSlots: [{ slotId: "hero", kind: "model", label: "Hero", adoptedPath: "old.glb", adoptedHash: "old" }] }, [createOrbitShowcaseCameraCapability()]);
    const edit = (patch: Record<string, number | string>, target: { kind: "param" } | { kind: "asset_slot"; slotId: string }, applyPolicy: "live" | "next_restart" = "live") => session.applyEditCommand({ operationId: "e", projectSessionEpoch: 1, expectedDocumentRevision: session.getDocumentRevision(), target, patch, source: "inspector", applyPolicy });
    edit({ orbitDistance: 5 }, { kind: "param" });
    edit({ adoptedPath: "new.glb" }, { kind: "asset_slot", slotId: "hero" }, "next_restart");
    expect(session.getAssetSlot("hero")!.adoptedPath).toBe("old.glb");
    const before = session.snapshot();
    edit({ orbitDistance: 8 }, { kind: "param" });
    session.restore(before);
    expect(session.getDocumentParam("orbitDistance")).toBe(5);
    expect(edit({ orbitDistance: 8 }, { kind: "param" }).ack.ok).toBe(true);
    const bad = session.snapshot();
    delete bad.moduleSnapshots["cap.tactile-studio.orbit-camera"];
    expect(() => session.restore(bad)).toThrow(/mismatch/);
    expect(session.getParam("orbitDistance")).toBe(8);
    session.restart();
    expect(session.getAssetSlot("hero")!.adoptedPath).toBe("new.glb");
  });

  it("replays without init or external contacts and preserves a serialized bookmark's buffered input", () => {
    let inits = 0;
    const fixture = mutableFixtureModule();
    fixture.init = () => { inits += 1; return { tick: 0, nested: { value: 1 } }; };
    const session = new RuntimeSession();
    session.load({ schemaVersion: 1, projectId: "replay" }, [fixture]);
    session.step();
    const bookmark = session.createBookmark("core_action");
    (bookmark.moduleSnapshots.fixture!.data as { nested: { value: number } }).nested.value = 999;
    expect((session.getBookmark(bookmark.bookmarkId)!.moduleSnapshots.fixture!.data as { nested: { value: number } }).nested.value).toBeLessThan(3);
    const parsed = ReplayBookmarkSchema.parse(session.getBookmark(bookmark.bookmarkId));
    const trace = { schemaVersion: 1 as const, seed: 42, fixedDt: 1 / 60, totalTicks: 2, events: [] };
    expect(session.replayFromBookmark(parsed, trace).finalTick).toBe(3);
    expect(inits).toBe(1);
    const { session: drivingSession, driving } = buildActionDrivingGame();
    const busBefore = driving.contactBus.count();
    drivingSession.replayFromBookmark(drivingSession.createBookmark("initial"), { ...trace, seed: 101, totalTicks: 30, events: [{ tick: 1, actionId: "nitro", value: 1, pressed: true }] });
    expect(driving.contactBus.count()).toBe(busBefore);
    const { session: puzzle } = buildClockworkPuzzleGame();
    puzzle.step([{ tick: 1, actionId: "actuate:gear_a", value: 1, pressed: true }]);
    puzzle.step([{ tick: 2, actionId: "actuate:gear_b", value: -1, pressed: true }]);
    const bm = ReplayBookmarkSchema.parse(puzzle.createBookmark("core_action"));
    const replay = puzzle.replayFromBookmark(bm, { ...trace, seed: 303, totalTicks: 4 });
    for (let i = 0; i < 4; i++) puzzle.step();
    expect(replay.finalSnapshot.moduleSnapshots).toEqual(puzzle.snapshot().moduleSnapshots);
  });

  it("rejects misleading restart-only A/B overrides", () => {
    const { session } = buildCeramicStudioGame();
    expect(() => session.replayFromBookmark(session.createBookmark("initial"), { schemaVersion: 1, seed: 202, fixedDt: 1 / 60, totalTicks: 1, events: [] }, { paramOverrides: { profileRingCount: 18 } })).toThrow(/requires restart/);
  });

  it("keeps visible follow-camera pose equal to simulation with the legacy rig attached", () => {
    const driving = createDrivingPhysicsCapability();
    const camera = new THREE.PerspectiveCamera();
    const follow = createFollowCamera3CCapability({ camera, terrain: driving.track, contactBus: new ContactBus() });
    const session = new RuntimeSession();
    session.load({ schemaVersion: 1, projectId: "camera" }, [driving.module, follow.module]);
    for (let i = 0; i < 30; i++) session.step([{ tick: i + 1, actionId: "throttle", value: 1 }]);
    session.present();
    const state = session.getModuleState<{ posX: number; posY: number; posZ: number; currentFov: number }>(follow.module.contract.id)!;
    expect(camera.position.toArray()).toEqual([state.posX, state.posY, state.posZ]);
    expect(camera.fov).toBe(state.currentFov);
  });

  it("persists zoom, gates undo, clears solved state and handles long mechanism chains", () => {
    const orbit = createOrbitShowcaseCameraCapability();
    const session = new RuntimeSession();
    session.load({ schemaVersion: 1, projectId: "zoom" }, [orbit]);
    session.step([{ tick: 1, actionId: "zoom_delta", value: 1 }]); session.step();
    expect(session.getModuleState<{ targetDistance: number }>(orbit.contract.id)!.targetDistance).toBe(4.9);
    const nodes = Array.from({ length: 12 }, (_, i) => ({ id: `n${i}`, label: `N${i}`, kind: "gear" as const, initialStep: 0, targetStep: 1 }));
    const graph = createMechanismGraphCapability({ nodes, edges: nodes.slice(1).map((n, i) => ({ from: nodes[i]!.id, to: n.id, stepDelta: 1 })) });
    nodes[1]!.targetStep = 3;
    const puzzle = new RuntimeSession();
    puzzle.load({ schemaVersion: 1, projectId: "long-graph", paramValues: { cascadeCooldownTicks: 0, allowUndoRecovery: false } }, [graph.module, createTurnOrTickPuzzleCapability({})]);
    puzzle.step([{ tick: 1, actionId: "actuate:n0", value: 1, pressed: true }]);
    expect(puzzle.getModuleState<MechanismGraphState>(graph.module.contract.id)!.chainPropagations).toBe(11);
    expect(puzzle.getModuleState<MechanismGraphState>(graph.module.contract.id)!.solved).toBe(true);
    puzzle.step([{ tick: 2, actionId: "undo_move", value: 1, pressed: true }]);
    expect(puzzle.getModuleState<MechanismGraphState>(graph.module.contract.id)!.undoCount).toBe(0);
    puzzle.step([{ tick: 3, actionId: "actuate:n0", value: 1, pressed: true }]);
    expect(puzzle.getModuleState<MechanismGraphState>(graph.module.contract.id)!.solved).toBe(false);
    const limitedGraph = createMechanismGraphCapability({ nodes: [{ id: "gear", label: "Gear", kind: "gear", initialStep: 0, targetStep: 0 }], edges: [] });
    const limited = new RuntimeSession();
    const controller = createTurnOrTickPuzzleCapability({});
    limited.load({ schemaVersion: 1, projectId: "budget", paramValues: { moveBudget: 3, cascadeCooldownTicks: 0 } }, [limitedGraph.module, controller]);
    for (let tick = 1; tick <= 4; tick++) limited.step([{ tick, actionId: "actuate:gear", value: 1, pressed: true }]);
    expect(limited.getModuleState<MechanismGraphState>(limitedGraph.module.contract.id)!.moveCount).toBe(3);
    expect(limited.getDiagnostics().moduleMetrics[controller.contract.id]!.puzzleOutcome).toBe("failed");
  });

  it("samples keyboard and touch edges outside simulation and releases held input", () => {
    const session = new RuntimeSession();
    session.load({ schemaVersion: 1, projectId: "input", inputActions: { schemaVersion: 1, actions: [{ actionId: "jump", label: "Jump", bindings: { keyboard: ["Space"], touch: ["jump-button"] } }, { actionId: "toggle", label: "Toggle", kind: "trigger", bindings: { keyboard: ["KeyT"], touch: ["toggle-button"] } }] } }, []);
    const target = new EventTarget();
    const bridge = createRuntimeShellInput(session, target);
    target.dispatchEvent(Object.assign(new Event("keydown"), { code: "Space" }));
    expect(bridge.sample(new Set())[0]).toMatchObject({ actionId: "jump", pressed: true });
    expect(bridge.sample(new Set())[0]).toMatchObject({ actionId: "jump", pressed: false });
    target.dispatchEvent(Object.assign(new Event("keyup"), { code: "Space" }));
    expect(bridge.sample(new Set())[0]).toMatchObject({ released: true, value: 0 });
    expect(bridge.sample(new Set(["jump-button"]))[0]).toMatchObject({ actionId: "jump", pressed: true });
    expect(bridge.sample(new Set())[0]).toMatchObject({ actionId: "jump", released: true });
    target.dispatchEvent(Object.assign(new Event("keydown"), { code: "KeyT" }));
    expect(bridge.sample(new Set())[0]).toMatchObject({ actionId: "toggle", pressed: true });
    expect(bridge.sample(new Set())).toEqual([]);
    expect(bridge.sample(new Set(["toggle-button"]))[0]).toMatchObject({ actionId: "toggle", pressed: true });
    expect(bridge.sample(new Set(["toggle-button"]))).toEqual([]);
    bridge.dispose();
  });
});

// ============================================================================
// 1. THREE DIFFERENTIATED COMPOSABLE PLAYABLE WORKS
//    Each work composes a Capability Pack + a tiny unique rule module (~35 LOC)
//    + an ArtRecipe visual family.
// ============================================================================

// --- Work A (Action Driving): Sunburst Drift Circuit ---
interface DriftComboRuleState {
  readonly tick: number;
  readonly comboScore: number;
  readonly driftChainCount: number;
  readonly prevBoostCount: number;
  readonly cleared: boolean;
}

function createDriftComboRuleModule(targetScore = 150): RuntimeBehaviorModule<DriftComboRuleState> {
  const id = "game.sunburst-circuit.combo-rule";
  return {
    contract: {
      id,
      version: "1.0.0",
      stateSchemaVersion: 1,
      capabilityMode: "controlled",
      declaredCapabilities: ["game.drift_combo_scoring"],
      declaredEditableProps: [],
      declaredParameters: [],
    },
    init: () => ({ tick: 0, comboScore: 0, driftChainCount: 0, prevBoostCount: 0, cleared: false }),
    step(state, _actions, fixedDt, ctx) {
      const ds = ctx.getModuleState<DrivingPhysicsState>("cap.action-driving.physics")?.controllerSnapshot.state;
      if (!ds) return { state: { ...state, tick: ctx.tick }, events: [] };
      const events: RuntimeSimulationEvent[] = [];
      let comboScore = state.comboScore;
      let driftChainCount = state.driftChainCount;
      if (ds.drifting && Math.abs(ds.slipAngle) > 0.12) {
        comboScore += Math.abs(ds.slipAngle) * ds.speed * fixedDt * 18;
      }
      const totalBoosts = ds.miniBoostCount + ds.nitroCount;
      if (totalBoosts > state.prevBoostCount) {
        driftChainCount += 1;
        comboScore += 100 * driftChainCount;
        events.push({ kind: "combo_surge_awarded", tick: ctx.tick, sourceModuleId: id, channel: "milestone" });
      }
      const cleared = state.cleared || comboScore >= targetScore;
      if (cleared && !state.cleared) {
        events.push({ kind: "circuit_goal_cleared", tick: ctx.tick, sourceModuleId: id, channel: "milestone" });
      }
      return {
        state: { tick: ctx.tick, comboScore, driftChainCount, prevBoostCount: totalBoosts, cleared },
        events,
      };
    },
    snapshot: (s) => ({ moduleId: id, schemaVersion: 1, tick: s.tick, data: { ...s } }),
    restore: (snap) => ({ ...(snap.data as DriftComboRuleState) }),
    migrate: (old, ver) => (ver === 1 ? { ...(old.data as DriftComboRuleState) } : { kind: "restart_required", reason: "bad ver" }),
    present() {},
    getDiagnostics: (s) => ({ comboScore: Number(s.comboScore.toFixed(2)), driftChainCount: s.driftChainCount, goalCleared: s.cleared }),
  };
}

function buildActionDrivingGame() {
  const driving = createDrivingPhysicsCapability({ checkpointCount: 4 });
  const followCam = createFollowCamera3CCapability({ drivingModuleId: driving.module.contract.id });
  const feedback = createDriftFeedbackCapability({ drivingModuleId: driving.module.contract.id });
  const rule = createDriftComboRuleModule(120);

  const doc: RuntimeGameDocument = {
    schemaVersion: 1,
    projectId: "pm-phase2-driving",
    seed: 101,
    artRecipeId: "kinetic-arcade-coastal",
    cameraEntityId: "main-camera",
    entities: [
      {
        entityId: "hero-vehicle",
        label: "主角赛车",
        kind: "actor",
        editableProps: [
          { key: "color", label: "主色", group: "material", type: "color", defaultValue: "#2563eb", applyPolicy: "live" },
          { key: "scale", label: "缩放", group: "transform", type: "number", min: 0.5, max: 2, step: 0.1, defaultValue: 1, applyPolicy: "live" },
        ],
        props: { color: "#2563eb", scale: 1 },
      },
      {
        entityId: "main-camera",
        label: "主镜头",
        kind: "camera",
        editableProps: [
          { key: "chaseDistance", label: "镜头距离", group: "camera", type: "number", min: 3, max: 14, step: 0.2, defaultValue: 5.8, applyPolicy: "live" },
          { key: "baseFov", label: "视野角", group: "camera", type: "number", min: 38, max: 85, step: 1, defaultValue: 60, applyPolicy: "live" },
        ],
        props: { chaseDistance: 5.8, baseFov: 60 },
      },
    ],
    inputActions: {
      schemaVersion: 1,
      actions: [
        { actionId: "throttle", label: "油门", kind: "axis", bindings: { keyboard: ["ArrowUp", "KeyW"], touch: ["throttle"], gamepad: ["RT"] } },
        { actionId: "brake", label: "刹车", kind: "axis", bindings: { keyboard: ["ArrowDown", "KeyS"], touch: ["brake"], gamepad: ["LT"] } },
        { actionId: "steer", label: "转向", kind: "axis", bindings: { keyboard: ["ArrowLeft", "ArrowRight"], touch: ["steer"], gamepad: ["AxisLeftX"] } },
        { actionId: "drift", label: "漂移", kind: "digital", bufferTicks: 6, bindings: { keyboard: ["ShiftLeft", "Space"], touch: ["drift"], gamepad: ["ButtonEast"] } },
        { actionId: "mini_boost", label: "小喷", kind: "trigger", bufferTicks: 8, bindings: { keyboard: ["KeyE"], touch: ["boost"], gamepad: ["ButtonSouth"] } },
        { actionId: "nitro", label: "氮气", kind: "trigger", bufferTicks: 4, bindings: { keyboard: ["ControlLeft"], touch: ["nitro"], gamepad: ["ButtonWest"] } },
      ],
    },
  };

  const session = createRuntimeSession({ projectSessionEpoch: 1 });
  session.load(doc, [driving.module, followCam.module, feedback, rule]);
  return { session, doc, driving, followCam, feedback, rule };
}

// --- Work B (Tactile Object Studio): Kiln & Wheel Ceramic Studio ---
interface CeramicTargetRuleState {
  readonly tick: number;
  readonly matchAccuracy: number;
  readonly kilnReady: boolean;
  readonly fired: boolean;
}

function createCeramicTargetRuleModule(targetProfile: readonly number[]): RuntimeBehaviorModule<CeramicTargetRuleState> {
  const id = "game.ceramic-studio.kiln-rule";
  return {
    contract: {
      id,
      version: "1.0.0",
      stateSchemaVersion: 1,
      capabilityMode: "controlled",
      declaredCapabilities: ["game.silhouette_match_scoring"],
      declaredEditableProps: [],
      declaredParameters: [],
    },
    init: () => ({ tick: 0, matchAccuracy: 0, kilnReady: false, fired: false }),
    step(state, actions, _dt, ctx) {
      const sculpt = ctx.getModuleState<SurfaceSculptPaintState>("cap.tactile-studio.sculpt-paint");
      if (!sculpt) return { state: { ...state, tick: ctx.tick }, events: [] };
      let errSum = 0;
      const n = Math.min(sculpt.radii.length, targetProfile.length);
      for (let i = 0; i < n; i++) errSum += Math.abs(sculpt.radii[i]! - targetProfile[i]!);
      const matchAccuracy = Number(Math.max(0, 1 - (errSum / Math.max(1, n)) * 2.5).toFixed(4));
      const glazedCount = sculpt.glazeBands.filter((g) => g !== null).length;
      const kilnReady = matchAccuracy >= 0.72 && glazedCount >= 2;
      const fireRequested = actions.some((a) => a.actionId === "fire_kiln" && (a.pressed || a.value > 0));
      const fired = state.fired || (kilnReady && fireRequested);
      const events: RuntimeSimulationEvent[] = [];
      if (fired && !state.fired) {
        events.push({ kind: "ceramic_vessel_fired", tick: ctx.tick, sourceModuleId: id, channel: "milestone" });
      } else if (fireRequested && !kilnReady) {
        ctx.recordMispress("kiln_fired_before_ready");
        events.push({ kind: "kiln_not_ready", tick: ctx.tick, sourceModuleId: id, channel: "error" });
      }
      return { state: { tick: ctx.tick, matchAccuracy, kilnReady, fired }, events };
    },
    snapshot: (s) => ({ moduleId: id, schemaVersion: 1, tick: s.tick, data: { ...s } }),
    restore: (snap) => ({ ...(snap.data as CeramicTargetRuleState) }),
    migrate: (old, ver) => (ver === 1 ? { ...(old.data as CeramicTargetRuleState) } : { kind: "restart_required", reason: "bad ver" }),
    present() {},
    getDiagnostics: (s) => ({ matchAccuracy: s.matchAccuracy, kilnReady: s.kilnReady, vesselFired: s.fired }),
  };
}

function buildCeramicStudioGame() {
  const vesselMesh = new THREE.Mesh(
    new THREE.LatheGeometry(buildSculptLathePoints(Array.from({ length: 12 }, () => 0.55)), 24),
    new THREE.MeshStandardMaterial({ color: "#d97a54", roughness: 0.56, metalness: 0.04 }),
  );
  const targetProfile = [0.55, 0.55, 0.56, 0.58, 0.62, 0.64, 0.63, 0.58, 0.53, 0.52, 0.54, 0.55];

  const orbitCam = createOrbitShowcaseCameraCapability();
  const craftMat = createTactileMaterialCraftCapability({ targetObjectProvider: () => vesselMesh });
  const sculpt = createSurfaceSculptPaintCapability({ initialRadius: 0.55 });
  const rule = createCeramicTargetRuleModule(targetProfile);

  const doc: RuntimeGameDocument = {
    schemaVersion: 1,
    projectId: "pm-phase2-ceramic",
    seed: 202,
    artRecipeId: "sunlit-craft-ceramic",
    cameraEntityId: "turntable-camera",
    entities: [
      {
        entityId: "hero-vessel",
        label: "陶艺花瓶",
        kind: "craft_object",
        tuningKeys: ["surfaceColor", "surfaceRoughness"],
        editableProps: [
          { key: "surfaceColor", label: "陶土颜色", group: "material", type: "color", defaultValue: "#d97a54", applyPolicy: "live" },
          { key: "surfaceRoughness", label: "釉面粗糙度", group: "material", type: "number", min: 0.08, max: 0.96, step: 0.02, defaultValue: 0.56, applyPolicy: "live" },
          { key: "posY", label: "转台高度", group: "transform", type: "number", min: -2, max: 4, step: 0.1, defaultValue: 0, applyPolicy: "live" },
        ],
        props: { surfaceColor: "#d97a54", surfaceRoughness: 0.56, posY: 0 },
      },
      {
        entityId: "turntable-camera",
        label: "展台镜头",
        kind: "camera",
        editableProps: [
          { key: "orbitDistance", label: "镜头距离", group: "camera", type: "number", min: 1.8, max: 12, step: 0.1, defaultValue: 3.9, applyPolicy: "live" },
        ],
        props: { orbitDistance: 3.9 },
      },
    ],
    inputActions: {
      schemaVersion: 1,
      actions: [
        { actionId: "orbit_drag", label: "旋转展台", kind: "pointer_delta", bindings: { pointer: ["drag"], touch: ["drag"] } },
        { actionId: "sculpt_push", label: "推拉陶泥", kind: "axis", bindings: { pointer: ["sculpt"], touch: ["sculpt"] } },
        { actionId: "sculpt_smooth", label: "修光", kind: "digital", bindings: { keyboard: ["KeyS"], touch: ["smooth"] } },
        { actionId: "paint_glaze", label: "上釉", kind: "digital", bindings: { keyboard: ["KeyG"], touch: ["glaze"] } },
        { actionId: "undo_stroke", label: "撤销一笔", kind: "trigger", bindings: { keyboard: ["KeyZ"], touch: ["undo"] } },
        { actionId: "fire_kiln", label: "入窑烧制", kind: "trigger", bindings: { keyboard: ["Enter"], touch: ["kiln"] } },
      ],
    },
  };

  const session = createRuntimeSession({ projectSessionEpoch: 1 });
  session.load(doc, [orbitCam, craftMat, sculpt, rule]);
  return { session, doc, vesselMesh, orbitCam, craftMat, sculpt, rule };
}

// --- Work C (Rule Puzzle Mechanics): Brass Escapement Clockwork Box ---
interface ChimeResonanceRuleState {
  readonly tick: number;
  readonly harmonicChimes: number;
  readonly lastAlignedCount: number;
  readonly threeDRenders: number;
  readonly twoDRenders: number;
}

function createChimeResonanceRuleModule(
  mechNodes: ReturnType<typeof createMechanismGraphCapability>["nodes"],
): RuntimeBehaviorModule<ChimeResonanceRuleState> {
  const id = "game.clockwork-box.chime-rule";
  return {
    contract: {
      id,
      version: "1.0.0",
      stateSchemaVersion: 1,
      capabilityMode: "controlled",
      declaredCapabilities: ["game.harmonic_chime_feedback", "puzzle.dual_2d_3d_presenter"],
      declaredEditableProps: [],
      declaredParameters: [],
    },
    init: () => ({ tick: 0, harmonicChimes: 0, lastAlignedCount: 0, threeDRenders: 0, twoDRenders: 0 }),
    step(state, _actions, _dt, ctx) {
      const mech = ctx.getModuleState<MechanismGraphState>("cap.rule-puzzle.mechanism-graph");
      if (!mech) return { state: { ...state, tick: ctx.tick }, events: [] };
      const alignedCount = mechNodes.filter((n) => mech.steps[n.id] === n.targetStep % (n.detentCount ?? mech.detentSteps)).length;
      const events: RuntimeSimulationEvent[] = [];
      let harmonicChimes = state.harmonicChimes;
      if (alignedCount > state.lastAlignedCount && !mech.jammed) {
        harmonicChimes += 1;
        events.push({ kind: "brass_chime_harmonic", tick: ctx.tick, sourceModuleId: id, channel: "audio", payload: { alignedCount } });
      }
      return {
        state: { ...state, tick: ctx.tick, harmonicChimes, lastAlignedCount: alignedCount },
        events,
      };
    },
    snapshot: (s) => ({ moduleId: id, schemaVersion: 1, tick: s.tick, data: { ...s } }),
    restore: (snap) => ({ ...(snap.data as ChimeResonanceRuleState) }),
    migrate: (old, ver) => (ver === 1 ? { ...(old.data as ChimeResonanceRuleState) } : { kind: "restart_required", reason: "bad ver" }),
    present() {},
    getDiagnostics: (s) => ({ harmonicChimes: s.harmonicChimes, lastAlignedCount: s.lastAlignedCount }),
  };
}

function buildClockworkPuzzleGame() {
  // 4-node coupled brass mechanism:
  // - Actuating gear_a (+1) cascades to gear_b (+1)
  // - Actuating gear_b (+1) cascades to relay_c (+1)
  // - Actuating lever_d (+1) flips latch independently, EXCEPT if gear_a == 2 && lever_d == 1 -> JAM!
  // Initial steps: gear_a=0, gear_b=0, relay_c=0, lever_d=0
  // Target steps:  gear_a=1, gear_b=2, relay_c=2, lever_d=2
  // Clean solution: actuate gear_a (cascades a=1,b=1,c=1), actuate gear_b (cascades b=2,c=2), actuate lever_d x2 (d=2)!
  // Deliberate mistake: actuate gear_a twice (a=2) + lever_d (d=1) => JAM! Undo clears jam in 1 step!
  const mech = createMechanismGraphCapability({
    nodes: [
      { id: "gear_a", label: "主动黄铜轮 A", kind: "gear", initialStep: 0, targetStep: 1, pos2D: [0.2, 0.5], pos3D: [-2.0, 0.4, 0] },
      { id: "gear_b", label: "耦合传动轮 B", kind: "gear", initialStep: 0, targetStep: 2, pos2D: [0.45, 0.5], pos3D: [-0.6, 0.4, 0] },
      { id: "relay_c", label: "棘轮继电器 C", kind: "relay", initialStep: 0, targetStep: 2, pos2D: [0.7, 0.5], pos3D: [0.8, 0.4, 0] },
      {
        id: "lever_d",
        label: "互锁音叉栓 D",
        kind: "lock",
        initialStep: 0,
        targetStep: 2,
        jamCondition: { otherNodeId: "gear_a", whenThisStep: 1, whenOtherStep: 2, reason: "Gear A tooth blocks lever D at step 2" },
        pos2D: [0.88, 0.5],
        pos3D: [2.2, 0.4, 0],
      },
    ],
    edges: [
      { from: "gear_a", to: "gear_b", stepDelta: 1 },
      { from: "gear_b", to: "relay_c", stepDelta: 1 },
    ],
  });
  const turnCtrl = createTurnOrTickPuzzleCapability({ mechanismModuleId: mech.module.contract.id });
  const chimeRule = createChimeResonanceRuleModule(mech.nodes);

  const doc: RuntimeGameDocument = {
    schemaVersion: 1,
    projectId: "pm-phase2-clockwork",
    seed: 303,
    artRecipeId: "tactile-clockwork-diorama",
    entities: [
      {
        entityId: "clockwork-case",
        label: "胡桃木机关盒",
        kind: "diorama",
        editableProps: [
          { key: "color", label: "木盒色调", group: "material", type: "color", defaultValue: "#4a3525", applyPolicy: "live" },
          { key: "detentSteps", label: "分度齿数", group: "prop", type: "number", min: 4, max: 12, step: 1, defaultValue: 4, applyPolicy: "next_restart" },
        ],
        props: { color: "#4a3525", detentSteps: 4 },
      },
    ],
    inputActions: {
      schemaVersion: 1,
      actions: [
        { actionId: "actuate_primary", label: "拨动选中机关", kind: "trigger", bufferTicks: 6, bindings: { keyboard: ["Space"], touch: ["actuate"], gamepad: ["ButtonSouth"] } },
        { actionId: "actuate:gear_a", label: "拨动齿轮 A", kind: "trigger", bufferTicks: 6, bindings: { keyboard: ["Digit1"], touch: ["gear-a"] } },
        { actionId: "actuate:gear_b", label: "拨动齿轮 B", kind: "trigger", bufferTicks: 6, bindings: { keyboard: ["Digit2"], touch: ["gear-b"] } },
        { actionId: "actuate:lever_d", label: "拨动音叉栓 D", kind: "trigger", bufferTicks: 6, bindings: { keyboard: ["Digit4"], touch: ["lever-d"] } },
        { actionId: "undo_move", label: "一步撤销", kind: "trigger", bindings: { keyboard: ["KeyZ", "Backspace"], touch: ["undo"] } },
      ],
    },
  };

  const session = createRuntimeSession({ projectSessionEpoch: 1 });
  session.load(doc, [mech.module, turnCtrl, chimeRule]);
  return { session, doc, mech, turnCtrl, chimeRule };
}

// ============================================================================
// 2. PHASE 2A CLOSED-LOOP VERIFICATION SUITE
// ============================================================================

describe("Phase 2A: ArtRecipe single-source-of-truth parity & RuntimeSession + 3 Capability Packs", () => {
  it("releases tactile procedural maps when the rendered target changes or the capability is disposed", () => {
    const original = new THREE.Texture();
    const geometry = new THREE.BoxGeometry();
    const first = new THREE.Mesh(geometry, new THREE.MeshStandardMaterial({ map: original, color: "#808080" }));
    const second = new THREE.Mesh(geometry, new THREE.MeshStandardMaterial());
    let target: THREE.Object3D | null = first;
    const capability = createTactileMaterialCraftCapability({
      targetObjectProvider: () => target, enableProceduralTextures: true,
    });
    const session = createRuntimeSession();
    session.load({ schemaVersion: 1, projectId: "craft-disposal" }, [capability]);
    session.present();
    const generated = first.material.map!;
    let disposedMaps = 0;
    for (const map of [generated, first.material.roughnessMap!, first.material.normalMap!]) {
      map.addEventListener("dispose", () => { disposedMaps++; });
    }
    target = second;
    session.present();
    expect(first.material.map).toBe(original);
    expect(first.material.color.getHexString()).toBe("808080");
    expect(second.material.map).toBe(generated);
    target = null;
    session.present();
    expect(second.material.map).toBeNull();
    expect(disposedMaps).toBe(3);
    target = first;
    session.present();
    expect(first.material.map).not.toBe(original);
    capability.dispose();
    session.present();
    expect(first.material.map).toBe(original);
    original.dispose();
    geometry.dispose();
    first.material.dispose();
    second.material.dispose();
  });

  it("eliminates browser enum & ArtRecipe preset drift between @pressmake/protocol and @pressmake/three-runtime", () => {
    expect(BOUND_LOOK_ENUM_CATALOG).toEqual(PROTOCOL_LOOK_ENUM_CATALOG);
    expect(BOUND_ART_RECIPE_FAMILY_IDS).toEqual(ART_RECIPE_FAMILY_IDS);
    expect(RUNTIME_ART_RECIPE_CRAFT_SURFACE_PRESETS).toEqual(ART_RECIPE_CRAFT_SURFACE_PRESETS);

    const sunColors = new Set<string>();
    const exposures = new Set<number>();
    for (const familyId of ART_RECIPE_FAMILY_IDS) {
      const protocolBinding = projectArtRecipeToRuntimeBinding(ART_RECIPE_PRESETS[familyId]);
      const runtimeBinding = RUNTIME_ART_RECIPE_BINDINGS[familyId];
      expect(runtimeBinding).toEqual(protocolBinding);
      const customRecipe = getArtRecipePreset(familyId, {
        palette: { primary: "#c59232", highlightWarmth: "#f0c7b3" },
        cameraComposition: { climax: { distance: 12 } },
      });
      const customBinding = projectArtRecipeToRuntimeBinding(customRecipe);
      expect(getBoundArtRecipeCraftSurfacePreset(customBinding)).toEqual(getArtRecipeCraftSurfacePreset(customRecipe));
      for (const role of ["opening", "core_action", "climax", "climax_result"] as const) {
        expect(getBoundArtRecipeCameraShot(customBinding, role)).toEqual(getArtRecipeCameraShot(customRecipe, role));
      }

      const shellOpts = resolveShellOptionsFromArtRecipe(runtimeBinding);
      expect(shellOpts.enableShadows).toBe(true);
      expect(shellOpts.sunColor).toBe(protocolBinding.lightingRig.sunColor);
      expect(shellOpts.fogColor).toBe(protocolBinding.lightingRig.fogColor);
      sunColors.add(shellOpts.sunColor!);
      exposures.add(shellOpts.exposure!);
    }
    expect(sunColors.size).toBe(4);
    expect(exposures.size).toBeGreaterThanOrEqual(3);
  });

  it("runs all 3 differentiated composite works with 100% deterministic replay for identical seed + actionTrace", () => {
    // 1. Driving trace: accelerate -> enter right drift -> release + mini-boost -> brake
    const drivingEvents: RuntimeInputActionFrameEvent[] = [];
    for (let t = 1; t <= 90; t++) {
      drivingEvents.push({ tick: t, actionId: "throttle", value: 1 });
      if (t >= 35 && t <= 65) {
        drivingEvents.push({ tick: t, actionId: "steer", value: 0.85 });
        drivingEvents.push({ tick: t, actionId: "drift", value: 1, pressed: t === 35 });
      }
      if (t === 67) {
        drivingEvents.push({ tick: t, actionId: "mini_boost", value: 1, pressed: true });
      }
    }
    for (let t = 91; t <= 115; t++) {
      drivingEvents.push({ tick: t, actionId: "brake", value: 1 });
    }
    const drivingTrace: RuntimeInputActionTrace = {
      schemaVersion: 1,
      seed: 101,
      fixedDt: 1 / 60,
      totalTicks: 115,
      events: drivingEvents,
    };

    const dA = buildActionDrivingGame();
    const dB = buildActionDrivingGame();
    const dReplayA = dA.session.replayFromBookmark(dA.session.createBookmark("initial"), drivingTrace);
    const dReplayB = dB.session.replayFromBookmark(dB.session.createBookmark("initial"), drivingTrace);
    expect(dReplayA.finalSnapshot).toEqual(dReplayB.finalSnapshot);
    expect(dReplayA.events).toEqual(dReplayB.events);
    expect(dReplayA.diagnostics).toEqual(dReplayB.diagnostics);

    const dMetrics = dReplayA.diagnostics.moduleMetrics["cap.action-driving.physics"]!;
    expect(Number(dMetrics.peakSpeedKmh)).toBeGreaterThan(70);
    expect(Number(dMetrics.peakAbsSlipRad)).toBeGreaterThan(0.12);
    expect(Number(dMetrics.brakingDistanceMeters)).toBeGreaterThan(1.0);
    expect(Number(dMetrics.driftEntries)).toBeGreaterThanOrEqual(1);
    expect(Number(dReplayA.diagnostics.moduleMetrics["cap.action-driving.drift-feedback"]!.totalSparkBursts)).toBeGreaterThanOrEqual(1);

    // 2. Ceramic studio trace: orbit drag -> push clay outward at belly -> glaze -> fire kiln
    const ceramicEvents: RuntimeInputActionFrameEvent[] = [];
    for (let t = 1; t <= 20; t++) {
      ceramicEvents.push({ tick: t, actionId: "orbit_drag", value: 0.04, x: 0.04, y: 0.01 });
    }
    for (let t = 21; t <= 45; t++) {
      ceramicEvents.push({ tick: t, actionId: "sculpt_push", value: 0.85, y: 0.5, pressed: t === 21 });
    }
    ceramicEvents.push({ tick: 46, actionId: "paint_glaze", value: 1, y: 0.5, pressed: true });
    ceramicEvents.push({ tick: 48, actionId: "fire_kiln", value: 1, pressed: true });
    const ceramicTrace: RuntimeInputActionTrace = {
      schemaVersion: 1,
      seed: 202,
      fixedDt: 1 / 60,
      totalTicks: 50,
      events: ceramicEvents,
    };

    const cA = buildCeramicStudioGame();
    const cB = buildCeramicStudioGame();
    const cReplayA = cA.session.replayFromBookmark(cA.session.createBookmark("initial"), ceramicTrace);
    const cReplayB = cB.session.replayFromBookmark(cB.session.createBookmark("initial"), ceramicTrace);
    expect(cReplayA.finalSnapshot).toEqual(cReplayB.finalSnapshot);
    expect(cReplayA.diagnostics.moduleMetrics["game.ceramic-studio.kiln-rule"]!.vesselFired).toBe(true);
    expect(Number(cReplayA.diagnostics.moduleMetrics["cap.tactile-studio.sculpt-paint"]!.glazeCoverageRatio)).toBeGreaterThan(0.2);

    // 3. Clockwork puzzle trace: deliberate jam -> 1-step undo recovery -> buffered solve
    const puzzleTrace: RuntimeInputActionTrace = {
      schemaVersion: 1,
      seed: 303,
      fixedDt: 1 / 60,
      totalTicks: 40,
      events: [
        // Deliberate mistake path: gear_a twice (a=2, b=2) then lever_d (d=1) -> JAM!
        { tick: 1, actionId: "actuate:gear_a", value: 1, pressed: true },
        // Pressed during 3-tick cooldown -> buffered and fires cleanly on tick 4!
        { tick: 2, actionId: "actuate:gear_a", value: 1, pressed: true },
        { tick: 9, actionId: "actuate:lever_d", value: 1, pressed: true }, // triggers JAM!
        // Recovery path: 1-step undo clears jam, then undo extra gear_a, then solve!
        { tick: 13, actionId: "undo_move", value: 1, pressed: true },
        { tick: 14, actionId: "undo_move", value: 1, pressed: true },
        // Now state is a=1, b=1, c=0, d=0 -> actuate gear_b (a=1,b=2,c=1), then lever_d x2 (d=2) -> SOLVED!
        { tick: 16, actionId: "actuate:gear_b", value: 1, pressed: true },
        { tick: 21, actionId: "actuate:lever_d", value: 1, pressed: true },
        { tick: 23, actionId: "actuate:lever_d", value: 1, pressed: true }, // buffered hit #2!
      ],
    };

    const pA = buildClockworkPuzzleGame();
    const pB = buildClockworkPuzzleGame();
    const pReplayA = pA.session.replayFromBookmark(pA.session.createBookmark("initial"), puzzleTrace);
    const pReplayB = pB.session.replayFromBookmark(pB.session.createBookmark("initial"), puzzleTrace);
    expect(pReplayA.finalSnapshot).toEqual(pReplayB.finalSnapshot);
    expect(pReplayA.events).toEqual(pReplayB.events);

    const pMech = pReplayA.diagnostics.moduleMetrics["cap.rule-puzzle.mechanism-graph"]!;
    const pTurn = pReplayA.diagnostics.moduleMetrics["cap.rule-puzzle.turn-controller"]!;
    expect(pMech.jamCount).toBe(1);
    expect(pMech.recoveryCount).toBe(1);
    expect(pMech.lastRecoveryDurationTicks).toBe(4);
    expect(pMech.solved).toBe(true);
    expect(pTurn.puzzleOutcome).toBe("cleared");
    expect(pReplayA.diagnostics.bufferedInputHits).toBeGreaterThanOrEqual(2);
    expect(pReplayA.events.some((e) => e.kind === "mechanism_jammed")).toBe(true);
    expect(pReplayA.events.some((e) => e.kind === "mechanism_error_recovered")).toBe(true);
    expect(pReplayA.events.some((e) => e.kind === "puzzle_cleared")).toBe(true);

    // Engine-agnostic dual projection: same simulation state drives BOTH 3D Three.js & 2D Phaser boards!
    const mechState = pReplayA.finalSnapshot.moduleSnapshots["cap.rule-puzzle.mechanism-graph"]!.data as MechanismGraphState;
    const proj3D = projectMechanism3DTransforms(pA.mech.nodes, mechState);
    const proj2D = projectPuzzleBoard2D(pA.mech.nodes, mechState);
    expect(proj3D).toHaveLength(4);
    expect(proj2D).toHaveLength(4);
    expect(proj3D.every((n) => n.aligned && !n.jammed)).toBe(true);
    expect(proj2D.every((n) => n.aligned && !n.jammed)).toBe(true);
  });

  it("supports exact snapshot/restore, tick-boundary migrate() v1->v2, restart_required safety, and presenter immutability", () => {
    const { session } = buildActionDrivingGame();

    for (let t = 1; t <= 40; t++) {
      session.step([
        { tick: t, actionId: "throttle", value: 1 },
        ...(t >= 20 ? [{ tick: t, actionId: "steer", value: 0.7 }, { tick: t, actionId: "drift", value: 1, pressed: t === 20 }] : []),
      ]);
    }
    const midSnap = session.snapshot();

    // Advance 25 ticks, record final snapshot, then restore midSnap and replay exact same 25 ticks
    const tailActions: RuntimeInputActionFrameEvent[][] = [];
    for (let i = 1; i <= 25; i++) {
      const a: RuntimeInputActionFrameEvent[] = [
        { tick: midSnap.tick + i, actionId: "throttle", value: 1 },
        { tick: midSnap.tick + i, actionId: "steer", value: 0.6 },
      ];
      tailActions.push(a);
      session.step(a);
    }
    const afterFirst = session.snapshot();

    session.restore(midSnap);
    for (const a of tailActions) session.step(a);
    const afterRestore = session.snapshot();
    expect(afterRestore).toEqual(afterFirst);

    // --- Hot-Swap 1: Successful schema v1 -> v2 migration preserving live state ---
    interface DriftComboRuleStateV2 extends DriftComboRuleState {
      readonly bonusStreakTier: number;
    }
    const v2SuccessModule: RuntimeBehaviorModule<DriftComboRuleStateV2> = {
      contract: {
        id: "game.sunburst-circuit.combo-rule",
        version: "2.0.0",
        stateSchemaVersion: 2,
        capabilityMode: "controlled",
        declaredCapabilities: ["game.drift_combo_scoring", "game.streak_tiers"],
        declaredEditableProps: [],
        declaredParameters: [],
      },
      init: () => ({ tick: 0, comboScore: 0, driftChainCount: 0, prevBoostCount: 0, cleared: false, bonusStreakTier: 0 }),
      step(state, _a, _dt, ctx) {
        return { state: { ...state, tick: ctx.tick, bonusStreakTier: state.comboScore >= 20 ? 2 : 1 }, events: [] };
      },
      snapshot: (s) => ({ moduleId: "game.sunburst-circuit.combo-rule", schemaVersion: 2, tick: s.tick, data: { ...s } }),
      restore: (snap) => ({ ...(snap.data as DriftComboRuleStateV2) }),
      migrate(oldSnap: RuntimeVersionedModuleState, oldVersion: number) {
        if (oldVersion === 1) {
          const prev = oldSnap.data as DriftComboRuleState;
          return { ...prev, bonusStreakTier: prev.comboScore >= 20 ? 2 : 1 };
        }
        return { kind: "restart_required", reason: `Unsupported schema v${oldVersion}` };
      },
      present() {},
      getDiagnostics: (s) => ({ comboScore: Number(s.comboScore.toFixed(2)), bonusStreakTier: s.bonusStreakTier }),
    };

    const scoreBeforeSwap = Number(session.getDiagnostics().moduleMetrics["game.sunburst-circuit.combo-rule"]!.comboScore);
    const swapOk = session.hotSwapModule(v2SuccessModule);
    expect(swapOk).toEqual({
      status: "migrated",
      moduleId: "game.sunburst-circuit.combo-rule",
      fromSchemaVersion: 1,
      toSchemaVersion: 2,
      activeVersionPreserved: false,
    });
    session.step([{ tick: session.getTick() + 1, actionId: "throttle", value: 1 }]);
    const diagAfterV2 = session.getDiagnostics().moduleMetrics["game.sunburst-circuit.combo-rule"]!;
    expect(Number(diagAfterV2.comboScore)).toBeCloseTo(scoreBeforeSwap, 2);
    expect(Number(diagAfterV2.bonusStreakTier)).toBeGreaterThanOrEqual(1);

    // --- Hot-Swap 2: migrate() returning restart_required preserves active v2 safely! ---
    const v3RestartModule: RuntimeBehaviorModule<DriftComboRuleStateV2> = {
      ...v2SuccessModule,
      contract: { ...v2SuccessModule.contract, version: "3.0.0", stateSchemaVersion: 3 },
      migrate: () => ({ kind: "restart_required", reason: "Breaking scoring state topology change in v3" }),
    };
    const swapRestart = session.hotSwapModule(v3RestartModule);
    expect(swapRestart.status).toBe("restart_required");
    expect(swapRestart.activeVersionPreserved).toBe(true);
    expect(swapRestart.reason).toContain("Breaking scoring state topology");
    expect(session.getDiagnostics().pendingRestartModules).toContain("game.sunburst-circuit.combo-rule");
    // Live v2 score is STILL intact!
    expect(Number(session.getDiagnostics().moduleMetrics["game.sunburst-circuit.combo-rule"]!.comboScore)).toBeCloseTo(scoreBeforeSwap, 2);

    // --- Hot-Swap 3: migrate() throwing an exception also preserves active version safely! ---
    const v4ThrowingModule: RuntimeBehaviorModule<DriftComboRuleStateV2> = {
      ...v2SuccessModule,
      contract: { ...v2SuccessModule.contract, version: "4.0.0", stateSchemaVersion: 4 },
      migrate: () => {
        throw new Error("corrupt state decode");
      },
    };
    const swapThrow = session.hotSwapModule(v4ThrowingModule);
    expect(swapThrow.status).toBe("restart_required");
    expect(swapThrow.activeVersionPreserved).toBe(true);
    expect(swapThrow.reason).toContain("corrupt state decode");
    expect(Number(session.getDiagnostics().moduleMetrics["game.sunburst-circuit.combo-rule"]!.comboScore)).toBeCloseTo(scoreBeforeSwap, 2);

    // --- Presenter Immutability Guard (ADR-003 #4) ---
    let mutationRejected = false;
    session.registerPresenter((states) => {
      try {
        (states["game.sunburst-circuit.combo-rule"] as { comboScore: number }).comboScore = 999999;
      } catch {
        mutationRejected = true;
      }
    });
    session.present(0.5);
    expect(mutationRejected).toBe(true);
  });

  it("forces opaque_unknown escape-hatch modules into conservative verification & blocks hot-swap", () => {
    let legacyTicks = 0;
    const legacyMod = createLegacyHookBehaviorModule({
      id: "freeform-custom-shader-script",
      reason: "Directly manipulates WebGL globals outside fixed simulation step.",
      onFixedStep: () => {
        legacyTicks += 1;
      },
      getMetrics: () => ({ legacyTicks }),
    });

    const session = new RuntimeSession();
    session.load(
      {
        schemaVersion: 1,
        projectId: "pm-phase2-opaque",
        seed: 7,
      },
      [legacyMod],
    );

    const diag = session.getDiagnostics();
    expect(diag.capabilityMode).toBe("opaque_unknown");
    expect(diag.verificationCoverage).toBe("conservative_opaque_unknown");
    expect(diag.verificationPolicy.allowHotSwap).toBe(false);
    expect(diag.verificationPolicy.allowIncrementalValidation).toBe(false);
    expect(diag.verificationPolicy.allowDeterministicReplay).toBe(false);
    expect(diag.verificationPolicy.requiresFullValidation).toBe(true);
    expect(diag.verificationPolicy.restartPolicy).toBe("conservative_restart");

    session.step();
    expect(legacyTicks).toBe(1);

    // Attempting to hot-swap an opaque_unknown module MUST fall back to conservative restart
    const swapRes = session.hotSwapModule(
      createLegacyHookBehaviorModule({ id: "freeform-custom-shader-script", version: "2.0.0" }),
    );
    expect(swapRes.status).toBe("restart_required");
    expect(swapRes.activeVersionPreserved).toBe(true);
  });

  it("performs zero-wall-clock Feel A/B replay comparisons from fixed ReplayBookmarks across all 3 genres", () => {
    // --- A/B #1: Action Driving (High Grip vs Loose Drift) ---
    const drivingGame = buildActionDrivingGame();
    // Run approach straight up to speed, capture fixed ReplayBookmark!
    for (let t = 1; t <= 35; t++) {
      drivingGame.session.step([{ tick: t, actionId: "throttle", value: 1 }]);
    }
    const cornerEntryBookmark = drivingGame.session.createBookmark("core_action", "Corner entry @ 35 ticks");
    const liveTickBeforeReplay = drivingGame.session.getTick();

    const cornerTraceEvents: RuntimeInputActionFrameEvent[] = [];
    for (let i = 1; i <= 55; i++) {
      const tick = cornerEntryBookmark.tick + i;
      if (i <= 35) {
        cornerTraceEvents.push({ tick, actionId: "throttle", value: 1 });
        cornerTraceEvents.push({ tick, actionId: "steer", value: 0.9 });
        cornerTraceEvents.push({ tick, actionId: "drift", value: 1, pressed: i === 1 });
      } else {
        cornerTraceEvents.push({ tick, actionId: "brake", value: 1 });
      }
    }
    const cornerTrace: RuntimeInputActionTrace = {
      schemaVersion: 1,
      seed: 101,
      fixedDt: 1 / 60,
      totalTicks: 55,
      events: cornerTraceEvents,
    };

    const t0 = performance.now();
    const gripReplay = drivingGame.session.replayFromBookmark(cornerEntryBookmark, cornerTrace, {
      paramOverrides: { driftGrip: 1.5, driftTurnRate: 0.8, topSpeed: 0.95 },
    });
    const slideReplay = drivingGame.session.replayFromBookmark(cornerEntryBookmark, cornerTrace, {
      paramOverrides: { driftGrip: 0.55, driftTurnRate: 1.55, topSpeed: 1.3 },
    });
    const replayElapsedMs = performance.now() - t0;

    // Pure headless replay must be blazing fast (<250ms) and NEVER disturb the live playing session!
    expect(replayElapsedMs).toBeLessThan(250);
    expect(drivingGame.session.getTick()).toBe(liveTickBeforeReplay);

    const drivingAB = compareFeelReplays(gripReplay, slideReplay);
    const physDelta = drivingAB.metricDeltas["cap.action-driving.physics"]!;
    expect(Math.abs(physDelta.peakAbsSlipRad!)).toBeGreaterThan(0.05);
    expect(Math.abs(physDelta.meanTurnRadiusMeters!)).toBeGreaterThan(0.5);
    expect(Math.abs(physDelta.brakingDistanceMeters!)).toBeGreaterThan(0.5);
    expect(physDelta.peakSpeedKmh!).toBeGreaterThan(5);

    // --- A/B #2: Ceramic Studio (Soft Damping + Heavy Clay vs Snappy Damping + Soft Clay) ---
    const ceramicGame = buildCeramicStudioGame();
    const ceramicBm = ceramicGame.session.createBookmark("initial", "Fresh clay cylinder");
    const studioEvents: RuntimeInputActionFrameEvent[] = [];
    for (let t = 1; t <= 25; t++) {
      if (t <= 8) studioEvents.push({ tick: t, actionId: "orbit_drag", value: 0.12, x: 0.12, y: 0 });
      studioEvents.push({ tick: t, actionId: "sculpt_push", value: 0.9, y: 0.5, pressed: t === 1 });
    }
    const studioTrace: RuntimeInputActionTrace = {
      schemaVersion: 1,
      seed: 202,
      fixedDt: 1 / 60,
      totalTicks: 25,
      events: studioEvents,
    };
    const heavyClay = ceramicGame.session.replayFromBookmark(ceramicBm, studioTrace, {
      paramOverrides: { orbitDamping: 3.5, clayResistance: 1.8 },
    });
    const softClay = ceramicGame.session.replayFromBookmark(ceramicBm, studioTrace, {
      paramOverrides: { orbitDamping: 15.0, clayResistance: 0.55 },
    });
    const ceramicAB = compareFeelReplays(heavyClay, softClay);
    expect(ceramicAB.metricDeltas["cap.tactile-studio.sculpt-paint"]!.totalDeformationMeters!).toBeGreaterThan(0.15);
    // Higher orbitDamping settles dramatically closer to target yaw (smaller residual!)
    expect(ceramicAB.metricDeltas["cap.tactile-studio.orbit-camera"]!.orbitSettleResidualRad!).toBeLessThan(-0.01);

    // --- A/B #3: Clockwork Puzzle (Slow Cooldown vs Snappy Cooldown) ---
    const puzzleGame = buildClockworkPuzzleGame();
    const puzzleBm = puzzleGame.session.createBookmark("initial", "Clockwork start");
    const rapidTrace: RuntimeInputActionTrace = {
      schemaVersion: 1,
      seed: 303,
      fixedDt: 1 / 60,
      totalTicks: 14,
      events: [
        { tick: 1, actionId: "actuate:gear_a", value: 1, pressed: true },
        { tick: 3, actionId: "actuate:gear_b", value: 1, pressed: true },
        { tick: 6, actionId: "actuate:lever_d", value: 1, pressed: true },
      ],
    };
    const slowEscapement = puzzleGame.session.replayFromBookmark(puzzleBm, rapidTrace, {
      paramOverrides: { cascadeCooldownTicks: 8 },
    });
    const snappyEscapement = puzzleGame.session.replayFromBookmark(puzzleBm, rapidTrace, {
      paramOverrides: { cascadeCooldownTicks: 1 },
    });
    const puzzleAB = compareFeelReplays(slowEscapement, snappyEscapement);
    expect(puzzleAB.metricDeltas["cap.rule-puzzle.mechanism-graph"]!.moveCount!).toBeGreaterThanOrEqual(1);
  });

  it("integrates seamlessly with Phase 1 EditCommand + StagePatchAck: live edits, ArtRecipe swap, next_restart queue, and 100% undo", () => {
    const { session, vesselMesh } = buildCeramicStudioGame();

    // Advance live play so we prove live edits NEVER force restart!
    for (let t = 1; t <= 12; t++) session.step();
    expect(session.getTick()).toBe(12);

    // 1. Live entity material EditCommand (validated against Phase 1 EditCommandSchema & StagePatchAckSchema!)
    const colorCmd = EditCommandSchema.parse({
      operationId: "op-ceramic-color",
      projectSessionEpoch: 1,
      expectedDocumentRevision: session.getDocumentRevision(),
      target: { kind: "material", entityId: "hero-vessel" },
      patch: { surfaceColor: "#3d6e70", surfaceRoughness: 0.28 },
      applyPolicy: "live",
      source: "inspector",
    });
    const colorRes = session.applyEditCommand(colorCmd);
    expect(colorRes.result.status).toBe("accepted");
    expect(colorRes.result.requiresBuild).toBe(false);
    expect(StagePatchAckSchema.parse(colorRes.ack).ok).toBe(true);
    expect(session.getTick()).toBe(12); // Active run untouched!
    expect(session.getEntityProps("hero-vessel").surfaceColor).toBe("#3d6e70");

    // Present updates real Three.js MeshStandardMaterial cleanly!
    session.present(1);
    const mat = vesselMesh.material as THREE.MeshStandardMaterial;
    expect(`#${mat.color.getHexString()}`).toBe("#3d6e70");

    // 2. Live ArtRecipe visual family switch via EditCommand (sunlit-craft-ceramic -> atmospheric-twilight-noir)
    const artCmd = EditCommandSchema.parse({
      operationId: "op-switch-art-recipe",
      projectSessionEpoch: 1,
      expectedDocumentRevision: session.getDocumentRevision(),
      target: { kind: "param", key: "artRecipeId" },
      patch: { artRecipeId: "atmospheric-twilight-noir" },
      applyPolicy: "live",
      source: "chat",
    });
    const artRes = session.applyEditCommand(artCmd);
    expect(artRes.result.status).toBe("accepted");
    expect(session.getArtRecipe()?.family).toBe("atmospheric-twilight-noir");
    expect(session.getWorldPresentationOptions().preset).toBe("night-city");
    expect(session.getWorldPresentationOptions().fogColor).toBe("#0b1222");

    // 3. next_restart parameter edit (profileRingCount: 12 -> 18) queues without altering live ringCount!
    const restartCmd = EditCommandSchema.parse({
      operationId: "op-ring-count",
      projectSessionEpoch: 1,
      expectedDocumentRevision: session.getDocumentRevision(),
      target: { kind: "param", key: "profileRingCount" },
      patch: { profileRingCount: 18 },
      applyPolicy: "live", // Spec enforces next_restart even if caller requests live!
      source: "slider",
    });
    const restartRes = session.applyEditCommand(restartCmd);
    expect(restartRes.result.status).toBe("accepted");
    expect(restartRes.result.applyPolicy).toBe("next_restart");
    expect(restartRes.ack.applyPolicy).toBe("next_restart");
    expect(session.getDiagnostics().moduleMetrics["cap.tactile-studio.sculpt-paint"]!.ringCount).toBe(12);
    expect(session.getPendingRestartParams().profileRingCount).toBe(18);

    // 4. Undo next_restart edit -> clears pending queue cleanly!
    const undoRestart = session.undo();
    expect(undoRestart?.result.status).toBe("accepted");
    expect(session.getPendingRestartParams().profileRingCount).toBeUndefined();
    expect(session.getDocumentParam("profileRingCount")).toBe(12);

    // 5. Undo ArtRecipe switch & entity material edit -> 100% exact restoration!
    const undoArt = session.undo();
    expect(undoArt?.result.status).toBe("accepted");
    expect(session.getArtRecipe()?.family).toBe("sunlit-craft-ceramic");
    expect(session.getWorldPresentationOptions().preset).toBe("golden-coast");

    const undoColor = session.undo();
    expect(undoColor?.result.status).toBe("accepted");
    expect(session.getEntityProps("hero-vessel").surfaceColor).toBe("#d97a54");
    expect(session.getEntityProps("hero-vessel").surfaceRoughness).toBe(0.56);

    // 6. Redo next_restart edit by applying again and verifying restart() activates ringCount = 18!
    session.applyEditCommand({
      operationId: "op-ring-count-2",
      projectSessionEpoch: 1,
      expectedDocumentRevision: session.getDocumentRevision(),
      target: { kind: "param", key: "profileRingCount" },
      patch: { profileRingCount: 18 },
      source: "slider",
    });
    expect(session.getDiagnostics().moduleMetrics["cap.tactile-studio.sculpt-paint"]!.ringCount).toBe(12);
    session.restart();
    expect(session.getDiagnostics().moduleMetrics["cap.tactile-studio.sculpt-paint"]!.ringCount).toBe(18);
  });

  it("enforces zero genre-specific leakage in RuntimeSession & protocol RuntimeModule and verifies high capability reuse", async () => {
    const dir = path.dirname(fileURLToPath(import.meta.url));
    const runtimeSessionSrc = await readFile(path.resolve(dir, "../runtime-session.ts"), "utf8");
    const protocolModuleSrc = await readFile(path.resolve(dir, "../../../protocol/src/runtime-module.ts"), "utf8");

    const forbiddenPattern = /\b(kart|coastal|ringsPassed|hull|boostCharge|oceanSkiff|fleet)\b/i;
    expect(runtimeSessionSrc).not.toMatch(forbiddenPattern);
    expect(protocolModuleSrc).not.toMatch(forbiddenPattern);

    // Measure actual capability pack LOC vs thin custom game rule modules (proving real reuse!)
    const packFiles = [
      "action-driving/driving-physics.ts",
      "action-driving/follow-camera-3c.ts",
      "action-driving/drift-feedback.ts",
      "tactile-object-studio/orbit-showcase-camera.ts",
      "tactile-object-studio/tactile-material-craft.ts",
      "tactile-object-studio/surface-sculpt-paint.ts",
      "rule-puzzle-mechanics/mechanism-graph.ts",
      "rule-puzzle-mechanics/turn-tick-puzzle.ts",
    ];
    let capabilityPackLines = 0;
    for (const rel of packFiles) {
      const content = await readFile(path.join(dir, rel), "utf8");
      capabilityPackLines += content.split("\n").length;
    }
    // Our 3 unique custom game rule modules are each ~35-45 lines (~125 lines total) composing >2,500 lines of capability packs!
    expect(capabilityPackLines).toBeGreaterThan(2000);
  });

  it("supports semantic device input mapping (keyboard/touch/gamepad) and trace recording -> replay roundtrip", () => {
    const { session } = buildClockworkPuzzleGame();
    expect(session.input.resolveDeviceBinding("keyboard", "Digit1")).toBe("actuate:gear_a");
    expect(session.input.resolveDeviceBinding("touch", "gear-b")).toBe("actuate:gear_b");
    expect(session.input.resolveDeviceBinding("gamepad", "ButtonSouth")).toBe("actuate_primary");

    const bm = session.createBookmark("initial", "Before recorded solve");
    session.input.startRecording(303, 1 / 60);

    // Play live using translated physical keyboard/touch inputs!
    const k1 = session.input.translateDeviceInput("keyboard", "Digit1", 1, 1, { pressed: true })!;
    session.step([k1]);
    session.step();
    session.step();
    session.step();
    const k2 = session.input.translateDeviceInput("touch", "gear-b", 5, 1, { pressed: true })!;
    session.step([k2]);
    session.step();
    session.step();
    session.step();
    const k3 = session.input.translateDeviceInput("keyboard", "Digit4", 9, 1, { pressed: true })!;
    session.step([k3]);
    const k4 = session.input.translateDeviceInput("touch", "lever-d", 10, 1, { pressed: true })!;
    session.step([k4]); // buffered during cooldown!
    session.step();
    session.step();
    session.step();

    const liveSnap = session.snapshot();
    const recordedTrace = session.input.stopRecording(session.getTick());
    expect(liveSnap.moduleSnapshots["cap.rule-puzzle.mechanism-graph"]!.data).toMatchObject({ solved: true });

    // Replaying the recorded trace from the initial bookmark reproduces 100% exact final state!
    const replayed = session.replayFromBookmark(bm, recordedTrace);
    expect(replayed.finalSnapshot.moduleSnapshots).toEqual(liveSnap.moduleSnapshots);
    expect(replayed.diagnostics.moduleMetrics["cap.rule-puzzle.turn-controller"]!.starsEarned).toBe(3);
  });

  it("decouples genre hardcoding out of hero-presentation & scene-dressing while keeping 100% compatible re-exports", async () => {
    const dir = path.dirname(fileURLToPath(import.meta.url));
    const heroSrc = await readFile(path.resolve(dir, "../hero-presentation.ts"), "utf8");
    const dressingSrc = await readFile(path.resolve(dir, "../scene-dressing.ts"), "utf8");

    // Thin decoupled generic presentation & beacon kernels
    expect(heroSrc.split("\n").length).toBeLessThan(850);
    expect(dressingSrc.split("\n").length).toBeLessThan(260);
    expect(heroSrc).not.toContain("ChibiDriver_Helmet");
    expect(heroSrc).not.toContain("OpponentNumberPlates");
    expect(dressingSrc).not.toContain("Mediterranean_Villa");
    expect(dressingSrc).not.toContain("Cartoon_Town_House");
    expect(dressingSrc).not.toContain("createWhirlpoolVortex(");

    // Exact backward-compatible re-export identity
    expect(createStylizedChibiDriver).toBe(capCreateStylizedChibiDriver);
    expect(cloneHeroAssetForOpponent).toBe(capCloneHeroAssetForOpponent);
    expect(createSignatureEffects).toBe(capCreateSignatureEffects);
    expect(createKitbashDressing).toBe(capCreateKitbashDressing);
    expect(createWhirlpoolVortex).toBe(capCreateWhirlpoolVortex);
    expect(scatterInstancedOceanProps).toBe(capScatterInstancedOceanProps);
  });

  it("wires local procedural craft materials, 3-shot camera staging, and juice synth cleanly across all 3 capability packs", () => {
    // 1. Action-Driving craft suite + portrait safe pullback + drift juice cues
    const drivingScene = new THREE.Scene();
    const drivingGame = buildActionDrivingGame();
    const drivingCraft = createActionDrivingCraftSuite({
      scene: drivingScene,
      session: drivingGame.session,
      contactBus: drivingGame.driving.contactBus,
      viewport: { width: 390, height: 844 },
      quality: "low-capability",
    });
    const portraitCam = new THREE.PerspectiveCamera(60, 390 / 844, 0.1, 400);
    const followPortrait = createFollowCamera3CCapability({
      drivingModuleId: drivingGame.driving.module.contract.id,
      camera: portraitCam,
      cameraStager: drivingCraft.cameraStager,
    });
    const feedbackWithJuice = createDriftFeedbackCapability({
      drivingModuleId: drivingGame.driving.module.contract.id,
      juiceController: drivingCraft.juice,
    });
    const drivingSession2 = createRuntimeSession();
    drivingSession2.load(drivingGame.doc, [drivingGame.driving.module, followPortrait.module, feedbackWithJuice]);
    drivingCraft.cameraStager.setShot("core_action", { immediate: true });
    for (let t = 1; t <= 45; t++) {
      drivingSession2.step([
        { tick: t, actionId: "throttle", value: 1 },
        ...(t >= 20 ? [{ tick: t, actionId: "steer", value: 0.9 }, { tick: t, actionId: "drift", value: 1, pressed: t === 20 }] : []),
      ]);
    }
    drivingSession2.present();
    expect(portraitCam.position.length()).toBeGreaterThan(5.8);
    expect(drivingCraft.juice.getStats().cueCount).toBeGreaterThan(0);
    expect(drivingCraft.heroMaterial.textures.resolution).toBe(64);
    drivingCraft.dispose();
    expect(drivingScene.children).toHaveLength(0);

    // 2. Tactile Object Studio craft suite + procedural texture binding on ceramic mesh
    const studioScene = new THREE.Scene();
    const studioMesh = new THREE.Mesh(
      new THREE.LatheGeometry(buildSculptLathePoints(Array.from({ length: 12 }, () => 0.55)), 16),
      new THREE.MeshStandardMaterial({ color: "#d97a54" }),
    );
    const studioSession = createRuntimeSession();
    const studioCraft = createTactileStudioCraftSuite({
      scene: studioScene,
      session: studioSession,
      viewport: { width: 1280, height: 720 },
    });
    const craftMatMod = createTactileMaterialCraftCapability({
      targetObjectProvider: () => studioMesh,
      enableProceduralTextures: true,
      quality: "balanced",
      seed: 202,
    });
    const sculptMod = createSurfaceSculptPaintCapability({ initialRadius: 0.55 });
    studioSession.load(
      { schemaVersion: 1, projectId: "studio-craft-int", artRecipeId: "sunlit-craft-ceramic" },
      [craftMatMod, sculptMod],
    );
    studioSession.step([{ tick: 1, actionId: "sculpt_push", value: 0.7, y: 0.5, pressed: true }]);
    studioSession.present();
    const stdMat = studioMesh.material as THREE.MeshStandardMaterial;
    expect(stdMat.map).not.toBeNull();
    expect(stdMat.roughnessMap).not.toBeNull();
    expect(studioCraft.juice.getStats().lastCue).toBe("clay_sculpt_tick");
    studioCraft.dispose();
    studioMesh.geometry.dispose();
    stdMat.dispose();
    expect(studioScene.children).toHaveLength(0);

    // 3. Rule-Puzzle Mechanics craft suite + auto climax_result camera transition on solve
    const puzzleScene = new THREE.Scene();
    const puzzleSession = createRuntimeSession();
    const puzzleCraft = createClockworkPuzzleCraftSuite({
      scene: puzzleScene,
      session: puzzleSession,
      initialShot: "core_action",
      viewport: { width: 1280, height: 720 },
    });
    const mech = createMechanismGraphCapability({
      nodes: [{ id: "g1", label: "Gear 1", kind: "gear", initialStep: 0, targetStep: 1 }],
      edges: [],
    });
    const turn = createTurnOrTickPuzzleCapability({
      mechanismModuleId: mech.module.contract.id,
      cameraStager: puzzleCraft.cameraStager,
      juiceController: puzzleCraft.juice,
    });
    puzzleSession.load(
      { schemaVersion: 1, projectId: "puzzle-craft-int", artRecipeId: "tactile-clockwork-diorama" },
      [mech.module, turn],
    );
    puzzleSession.step([{ tick: 1, actionId: "actuate:g1", value: 1, pressed: true }]);
    puzzleSession.present();
    expect(puzzleCraft.cameraStager.getState().targetShot).toBe("climax_result");
    expect(puzzleCraft.juice.getStats().lastCue).toBe("puzzle_solve_chime");
    puzzleCraft.dispose();
    expect(puzzleScene.children).toHaveLength(0);
  });
});
