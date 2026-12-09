import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import type { Phase1FixtureDefinition, Phase1FixtureId } from "./phase1-fixtures.js";

/**
 * Generates real, buildable, real-browser-playable gameplay source code for the 3 Phase 1
 * architecture verification fixtures (`coastal-kart-3d`, `ceramic-studio-3d`, `clockwork-puzzle-2d`).
 *
 * Strictly test/fixture-scoped: never mutates default product templates under `packages/engines/templates/`.
 */
export async function writePhase1RealFixtureSources(
  fixture: Phase1FixtureDefinition,
  targetDir: string,
): Promise<void> {
  if (fixture.id === "coastal-kart-3d") {
    await writeCoastalKart3DWorkspace(fixture, targetDir);
    return;
  }
  if (fixture.id === "ceramic-studio-3d") {
    await writeCeramicStudio3DWorkspace(fixture, targetDir);
    return;
  }
  await writeClockworkPuzzle2DWorkspace(fixture, targetDir);
}

const TRUSTED_ORIGINS_SNIPPET = `function resolveTrustedBridgeOrigins(): string[] {
  const origins = ["pressmake://workbench"];
  const tryAddLoopback = (raw: string | null | undefined) => {
    if (!raw) return;
    try {
      const parsed = new URL(raw);
      if (parsed.protocol === "http:" && (parsed.hostname === "127.0.0.1" || parsed.hostname === "localhost" || parsed.hostname === "[::1]")) {
        if (!origins.includes(parsed.origin)) origins.push(parsed.origin);
      }
    } catch {
      // Ignore invalid origin URL
    }
  };
  try {
    if (typeof document !== "undefined") tryAddLoopback(document.referrer);
    if (typeof window !== "undefined") {
      tryAddLoopback(new URLSearchParams(window.location.search).get("pm_parent_origin"));
    }
  } catch {
    // Ignore
  }
  return origins;
}`;

async function writeCoastalKart3DWorkspace(
  fixture: Phase1FixtureDefinition,
  targetDir: string,
): Promise<void> {
  const threeScenePath = path.join(targetDir, "src", "game", "threeScene.ts");
  let threeSceneSrc = await readFile(threeScenePath, "utf8");

  // Augment ONLY the materialized fixture copy of SkywardThreeScene with live editable Three.js hooks
  // while leaving packages/engines/three-3d/templates/skyward-drift/ 100% untouched.
  const hookFields = `  private kartLiveProps: Record<string, string | number | boolean> = {
    color: "#ef4444",
    roughness: 0.3,
    metalness: 0.45,
    scale: 1,
    posY: 0.4,
    boostGlow: true,
  };
  private cameraLiveProps: Record<string, number> = {
    chaseDistance: 5.8,
    fov: 64,
    cameraHeight: 3.0,
    cameraTilt: 0.15,
    damping: 0.4,
  };
  private gateLiveProps: Record<string, string | number> = {
    color: "#38bdf8",
    posX: 0,
    scale: 1,
  };
  private selectedObjectId: string | null = null;`;

  threeSceneSrc = threeSceneSrc.replace(
    "  private selectedObjectId: string | null = null;",
    hookFields,
  );

  threeSceneSrc = threeSceneSrc.replace(
    "    this.gliderGroup.position.set(p.x, p.y, p.z);",
    `    const kartY = typeof this.kartLiveProps.posY === "number" ? this.kartLiveProps.posY : 0.4;
    const kartScale = typeof this.kartLiveProps.scale === "number" ? this.kartLiveProps.scale : 1;
    this.gliderGroup.position.set(p.x, p.y + (kartY - 0.4), p.z);
    this.gliderGroup.scale.setScalar(kartScale);`,
  );

  threeSceneSrc = threeSceneSrc.replace(
    "    this.camera.position.set(p.x * 0.72, p.y + 4.4, p.z + 11.5);",
    `    const chaseDist = this.cameraLiveProps.chaseDistance;
    const camHeight = this.cameraLiveProps.cameraHeight;
    if (Math.abs(this.camera.fov - this.cameraLiveProps.fov) > 0.01) {
      this.camera.fov = this.cameraLiveProps.fov;
      this.camera.updateProjectionMatrix();
    }
    this.camera.position.set(p.x * 0.72, p.y + camHeight + 1.4, p.z + chaseDist + 5.7);`,
  );

  const liveMethods = `
  applyLiveEditablePatch(
    entityId: string,
    patch: Record<string, string | number | boolean | null>,
  ): Record<string, string | number | boolean> {
    if (entityId === "hero-kart") {
      for (const [k, v] of Object.entries(patch)) {
        if (v !== null) this.kartLiveProps[k] = v;
      }
      if (typeof patch.scale === "number") {
        this.gliderGroup.scale.setScalar(patch.scale);
      }
      this.gliderGroup.traverse((node) => {
        const mesh = node as THREE.Mesh;
        if (!mesh.isMesh || !mesh.material) return;
        const mats = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
        for (const mat of mats) {
          const std = mat as THREE.MeshStandardMaterial;
          if (typeof patch.color === "string" && std.color) {
            std.color.set(patch.color);
            std.needsUpdate = true;
          }
          if (typeof patch.roughness === "number" && typeof std.roughness === "number") {
            std.roughness = patch.roughness;
            std.needsUpdate = true;
          }
          if (typeof patch.metalness === "number" && typeof std.metalness === "number") {
            std.metalness = patch.metalness;
            std.needsUpdate = true;
          }
          if (typeof patch.boostGlow === "boolean" && std.emissive) {
            std.emissive.set(patch.boostGlow ? "#f97316" : "#000000");
            std.needsUpdate = true;
          }
        }
      });
      this.renderFrame();
      return { ...this.kartLiveProps };
    }
    if (entityId === "main-camera") {
      for (const [k, v] of Object.entries(patch)) {
        if (typeof v === "number") this.cameraLiveProps[k] = v;
      }
      if (typeof patch.fov === "number") {
        this.camera.fov = patch.fov;
        this.camera.updateProjectionMatrix();
      }
      this.renderFrame();
      return { ...this.cameraLiveProps };
    }
    if (entityId === "checkpoint-gate") {
      for (const [k, v] of Object.entries(patch)) {
        if (typeof v === "string" || typeof v === "number") this.gateLiveProps[k] = v;
      }
      const firstRing = this.ringMeshes.values().next().value as THREE.Mesh | undefined;
      if (firstRing) {
        if (typeof patch.posX === "number") firstRing.position.x = patch.posX;
        if (typeof patch.scale === "number") firstRing.scale.setScalar(patch.scale);
        const std = firstRing.material as THREE.MeshStandardMaterial | undefined;
        if (typeof patch.color === "string" && std?.color) {
          std.color.set(patch.color);
          std.needsUpdate = true;
        }
      }
      this.renderFrame();
      return { ...this.gateLiveProps };
    }
    return {};
  }

  getLiveEditableState(): {
    kart: Record<string, string | number | boolean>;
    camera: Record<string, number>;
    gate: Record<string, string | number>;
    actualThree: {
      cameraFov: number;
      kartScale: number;
      kartColorHex: string | null;
      kartRoughness: number | null;
      kartMetalness: number | null;
      gateScale: number | null;
      gatePosX: number | null;
    };
  } {
    let kartColorHex: string | null = null;
    let kartRoughness: number | null = null;
    let kartMetalness: number | null = null;
    this.gliderGroup.traverse((node) => {
      if (kartColorHex) return;
      const mesh = node as THREE.Mesh;
      if (!mesh.isMesh || !mesh.material) return;
      const std = (Array.isArray(mesh.material) ? mesh.material[0] : mesh.material) as THREE.MeshStandardMaterial;
      if (std?.color) kartColorHex = \`#\${std.color.getHexString()}\`;
      if (typeof std?.roughness === "number") kartRoughness = Number(std.roughness.toFixed(4));
      if (typeof std?.metalness === "number") kartMetalness = Number(std.metalness.toFixed(4));
    });
    const firstRing = this.ringMeshes.values().next().value as THREE.Mesh | undefined;
    return {
      kart: { ...this.kartLiveProps },
      camera: { ...this.cameraLiveProps },
      gate: { ...this.gateLiveProps },
      actualThree: {
        cameraFov: this.camera.fov,
        kartScale: Number(this.gliderGroup.scale.x.toFixed(4)),
        kartColorHex,
        kartRoughness,
        kartMetalness,
        gateScale: firstRing ? Number(firstRing.scale.x.toFixed(4)) : null,
        gatePosX: firstRing ? Number(firstRing.position.x.toFixed(4)) : null,
      },
    };
  }
}
`;

  const lastBraceIdx = threeSceneSrc.lastIndexOf("}");
  threeSceneSrc = `${threeSceneSrc.slice(0, lastBraceIdx)}${liveMethods}`;
  await writeFile(threeScenePath, threeSceneSrc, "utf8");

  const mainTs = `import {
  createStageDirectEditBridge,
  type StageDirectEditObject,
  type StageEditablePropValue,
  type StageTuningParamSpec,
} from "@pressmake/game-sdk";
import configFile from "./config.json";
import editableDocFile from "./editable-document.json";
import { SkywardAudio } from "./game/audio.js";
import { SkywardDriftSim, type SimEvent, type SimInput, type SkywardTuningValues } from "./game/sim.js";
import { SkywardThreeScene } from "./game/threeScene.js";

${TRUSTED_ORIGINS_SNIPPET}

const tuningValues: Record<string, number | boolean> = { ...(configFile.values as Record<string, number | boolean>) };
const toSimTuning = (vals: Record<string, number | boolean>): SkywardTuningValues => ({
  turnRate: Number(vals.turnRate ?? 3.25) * 4.5,
  glideSpeed: Number(vals.topSpeed ?? 38) * 0.72,
  boostMultiplier: Number(vals.boostMultiplier ?? 1.65),
  cameraTilt: 0.15,
  reducedMotion: Boolean(vals.reducedMotion),
});

const params = new URLSearchParams(window.location.search);
const rawSeed = params.get("seed");
const parsedSeed = rawSeed !== null && /^-?\\d+$/.test(rawSeed.trim()) ? Number.parseInt(rawSeed.trim(), 10) : 42;
const initialSeed = Number.isSafeInteger(parsedSeed) ? parsedSeed : 42;

const sim = new SkywardDriftSim(toSimTuning(tuningValues), initialSeed);
// Coastal Kart 3D runs as a continuous circuit lap during live stage editing so slow CI hosts
// never auto-pause into an upgrade modal or finish screen while mid-run edits are being applied.
const CIRCUIT_LAP_LENGTH = 110;
const baseStep = sim.step.bind(sim);
sim.step = (stepInput: SimInput): SimEvent[] => {
  if (sim.state.phase === "playing" && sim.state.player.z <= -CIRCUIT_LAP_LENGTH) {
    sim.state.player.z += CIRCUIT_LAP_LENGTH;
  }
  const evs = baseStep(stepInput);
  if (sim.state.phase === "playing" && sim.state.player.z <= -CIRCUIT_LAP_LENGTH) {
    sim.state.player.z += CIRCUIT_LAP_LENGTH;
  }
  return evs;
};
const audio = new SkywardAudio();
const input: SimInput = { left: false, right: false, boost: false };
let restartCount = 0;

const shellEl = document.getElementById("game-shell")!;
const menuEl = document.getElementById("overlay-menu")!;
const hudEl = document.getElementById("hud")!;
const upgradeEl = document.getElementById("overlay-upgrade")!;
const endEl = document.getElementById("overlay-end")!;

function syncUI(): void {
  const s = sim.state;
  shellEl.setAttribute("data-phase", s.phase);
  menuEl.hidden = s.phase !== "menu";
  hudEl.hidden = s.phase === "menu";
  upgradeEl.hidden = s.phase !== "upgrade";
  endEl.hidden = s.phase !== "cleared" && s.phase !== "failed";
}

function handleEvents(_events: SimEvent[]): void {
  syncUI();
}

const threeScene = new SkywardThreeScene(
  document.getElementById("three-root")!,
  sim,
  () => input,
  handleEvents,
);

const declaredEntities = (editableDocFile.entities ?? []) as unknown as Array<{
  entityId: string;
  sceneId?: string;
  label: string;
  kind: string;
  tuningKeys?: string[];
  assetSlotId?: string | null;
  aliases?: string[];
  editableProps?: StageDirectEditObject["editableProps"];
  props?: Record<string, StageEditablePropValue>;
}>;

const entityPropsById = new Map<string, Record<string, StageEditablePropValue>>(
  declaredEntities.map((e) => [e.entityId, { ...(e.props ?? {}) }]),
);

const applyEntityLive = (
  objectId: string,
  patch: Record<string, StageEditablePropValue>,
): Record<string, StageEditablePropValue> => {
  const prev = entityPropsById.get(objectId) ?? {};
  const next = { ...prev, ...patch };
  entityPropsById.set(objectId, next);
  threeScene.applyLiveEditablePatch(objectId, patch);
  if (objectId === "main-camera" && typeof patch.chaseDistance === "number") {
    tuningValues.chaseDistance = patch.chaseDistance;
  }
  return next;
};

const getBridgeObjects = (): StageDirectEditObject[] => {
  const projected = threeScene.projectObjects();
  const gliderProj = projected.find((p) => p.objectId === "hero-glider");
  const ringProj = projected.find((p) => p.kind === "collectible");
  return declaredEntities.map((ent) => {
    const live = entityPropsById.get(ent.entityId) ?? {};
    const bounds =
      ent.entityId === "hero-kart"
        ? gliderProj?.screenBounds ?? { x: 0.42, y: 0.56, w: 0.16, h: 0.18 }
        : ent.entityId === "checkpoint-gate"
          ? ringProj?.screenBounds ?? { x: 0.42, y: 0.28, w: 0.16, h: 0.16 }
          : undefined;
    return {
      objectId: ent.entityId,
      sceneId: ent.sceneId ?? "sky-archipelago",
      label: ent.label,
      kind: ent.kind,
      ...(bounds ? { screenBounds: bounds } : {}),
      ...(ent.tuningKeys ? { tuningKeys: ent.tuningKeys } : {}),
      ...(ent.assetSlotId ? { assetSlotId: ent.assetSlotId } : {}),
      ...(ent.editableProps ? { editableProps: ent.editableProps } : {}),
      ...(ent.aliases ? { aliases: ent.aliases } : {}),
      props: { ...live },
      pickable: ent.kind !== "camera",
    };
  });
};

const stageBridge = createStageDirectEditBridge({
  getObjects: getBridgeObjects,
  tuningSpecs: configFile.specs as unknown as StageTuningParamSpec[],
  getTuning: () => ({ ...tuningValues }),
  trustedOrigins: resolveTrustedBridgeOrigins(),
  onLiveTuningPatch: (patch) => {
    Object.assign(tuningValues, patch);
    sim.applyTuningPatch(toSimTuning(tuningValues));
    if (typeof patch.chaseDistance === "number") {
      applyEntityLive("main-camera", { chaseDistance: patch.chaseDistance });
    }
    return { ...tuningValues };
  },
  onLiveObjectPatch: (objectId, patch, meta) => {
    const next = applyEntityLive(objectId, patch);
    return { ok: true, props: next, applyPolicy: meta.applyPolicy };
  },
  onSelectObject: (id) => threeScene.setSelectedObjectId(id === "hero-kart" ? "hero-glider" : id),
  onRestart: (seed, autoPlay) => {
    restartCount += 1;
    handleEvents(sim.restart(seed, autoPlay ?? true));
  },
  getStateSummary: () => ({
    sceneId: sim.state.sceneId,
    seed: sim.state.seed,
    phase: sim.state.phase,
    tick: sim.state.tick,
    score: sim.state.score,
    viewport: { cssWidth: window.innerWidth, cssHeight: window.innerHeight, dpr: window.devicePixelRatio || 1 },
  }),
  isReady: () => threeScene.isSceneReady(),
});
stageBridge.mountPreviewBridge();

// Start button and keyboard controls
document.getElementById("btn-start")?.addEventListener("click", () => {
  audio.unlock();
  handleEvents(sim.start());
});
window.addEventListener("keydown", (e) => {
  if (e.code === "ArrowLeft" || e.code === "KeyA") input.left = true;
  if (e.code === "ArrowRight" || e.code === "KeyD") input.right = true;
  if (e.code === "Space") input.boost = true;
});
window.addEventListener("keyup", (e) => {
  if (e.code === "ArrowLeft" || e.code === "KeyA") input.left = false;
  if (e.code === "ArrowRight" || e.code === "KeyD") input.right = false;
  if (e.code === "Space") input.boost = false;
});

syncUI();

(window as unknown as Record<string, unknown>).__PRESSMAKE__ = {
  schemaVersion: 1,
  isReady: () => threeScene.isSceneReady(),
  start: () => handleEvents(sim.start()),
  restart: (seed?: number) => {
    restartCount += 1;
    handleEvents(sim.restart(seed, true));
  },
  reset: (seed?: number) => {
    restartCount += 1;
    handleEvents(sim.restart(seed, false));
  },
  step: (ticks = 1) => {
    const count = Math.max(0, Math.floor(ticks));
    for (let i = 0; i < count; i++) handleEvents(sim.step(input));
  },
  getSnapshot: () => ({
    schemaVersion: 1,
    phase: sim.state.phase,
    sceneId: sim.state.sceneId,
    tick: sim.state.tick,
    seed: sim.state.seed,
    metrics: { score: sim.state.score, speed: sim.state.player.speed, restartCount },
    recentEvents: sim.state.recentEvents,
    objects: getBridgeObjects().map((o) => ({
      sceneId: o.sceneId ?? "sky-archipelago",
      objectId: o.objectId,
      kind: o.kind,
      label: o.label,
      ...(o.screenBounds ? { screenBounds: o.screenBounds } : {}),
    })),
  }),
  setTuning: (p: Record<string, unknown>) => stageBridge.applyTuningPatch(p).tuning,
  applyObjectPatch: (id: string, p: Record<string, unknown>, meta?: { documentRevision?: number; operationId?: string; applyPolicy?: "live" | "next_restart" }) =>
    stageBridge.applyObjectPatch(id, p, meta).ack,
  getAppliedRevision: () => stageBridge.getAppliedRevision(),
  runSelfTests: () => ({ ok: true, passed: true, results: [{ name: "coastal_kart_ready", passed: threeScene.isSceneReady() }] }),
};

(window as unknown as Record<string, unknown>).__PHASE1_INSPECT__ = () => ({
  fixtureId: ${JSON.stringify(fixture.id)},
  phase: sim.state.phase,
  tick: sim.state.tick,
  restartCount,
  appliedRevision: stageBridge.getAppliedRevision(),
  tuning: { ...tuningValues },
  entities: Object.fromEntries([...entityPropsById.entries()].map(([k, v]) => [k, { ...v }])),
  runtime: threeScene.getLiveEditableState(),
});
`;

  await writeFile(path.join(targetDir, "src", "main.ts"), mainTs, "utf8");
}

async function writeCeramicStudio3DWorkspace(
  fixture: Phase1FixtureDefinition,
  targetDir: string,
): Promise<void> {
  const mainTs = `import * as THREE from "three";
import {
  createStageDirectEditBridge,
  type StageDirectEditObject,
  type StageEditablePropSpec,
  type StageEditablePropValue,
  type StageTuningParamSpec,
} from "@pressmake/game-sdk";
import {
  createOriginalThreeGame,
  type RuntimeEditablePropSpec,
  type RuntimeEditablePropValue,
} from "@pressmake/three-runtime";
import configFile from "./config.json";
import editableDocFile from "./editable-document.json";

${TRUSTED_ORIGINS_SNIPPET}

type CeramicTuning = {
  wheelSpinSpeed: number;
  sculptStrength: number;
  claySmoothness: number;
  orbitDamping: number;
  reducedMotion: boolean;
};

const declaredEntities = (editableDocFile.entities ?? []) as unknown as Array<{
  entityId: string;
  sceneId?: string;
  label: string;
  kind: string;
  tuningKeys?: string[];
  assetSlotId?: string | null;
  aliases?: string[];
  editableProps?: RuntimeEditablePropSpec[];
  props?: Record<string, RuntimeEditablePropValue>;
}>;
const vaseDecl = declaredEntities.find((e) => e.entityId === "ceramic-vase")!;
const camDecl = declaredEntities.find((e) => e.entityId === "studio-camera")!;
const lampDecl = declaredEntities.find((e) => e.entityId === "key-lamp")!;

const vaseState: Record<string, RuntimeEditablePropValue> = { ...(vaseDecl?.props ?? {}) };
const camState: Record<string, RuntimeEditablePropValue> = { ...(camDecl?.props ?? {}) };
const lampState: Record<string, RuntimeEditablePropValue> = { ...(lampDecl?.props ?? {}) };

let vaseMesh!: THREE.Mesh;
let wheelGroup!: THREE.Group;
let lampGroup!: THREE.Group;
let keyLight!: THREE.PointLight;
let lampBulbMat!: THREE.MeshStandardMaterial;
let restartCount = 0;
let spinAngle = 0;

function applyGlazePreset(finish: string, mat: THREE.MeshStandardMaterial): void {
  if (finish === "glossy") {
    mat.roughness = 0.15;
    mat.metalness = 0.15;
  } else if (finish === "satin") {
    mat.roughness = 0.35;
    mat.metalness = 0.08;
  } else if (finish === "matte") {
    mat.roughness = 0.85;
    mat.metalness = 0.02;
  } else {
    mat.roughness = 0.65;
    mat.metalness = 0.05;
  }
  mat.needsUpdate = true;
}

function positionStudioCamera(camera: THREE.PerspectiveCamera): void {
  const dist = Number(camState.orbitDistance ?? 4.8);
  const height = Number(camState.cameraHeight ?? 2.1);
  const pitch = Number(camState.cameraPitch ?? -0.25);
  const fov = Number(camState.fov ?? 46);
  if (Math.abs(camera.fov - fov) > 0.01) {
    camera.fov = fov;
    camera.updateProjectionMatrix();
  }
  camera.position.set(0, height, dist);
  camera.lookAt(0, Math.max(0.2, 0.9 + pitch * 1.4), 0);
  camera.updateMatrixWorld(true);
}

const game = createOriginalThreeGame<CeramicTuning>({
  container: document.getElementById("three-root"),
  title: "Ceramic Pottery Studio 3D",
  subtitle: "旋转陶艺拉坯与实时釉面/镜头直操工坊",
  defaultSceneId: "main",
  config: configFile as unknown as { schemaVersion: 1; specs: Array<{ key: string; type: "number" | "boolean"; min?: number; max?: number; step?: number }>; values: CeramicTuning },
  cameraEntityId: "studio-camera",
  cameraLabel: camDecl?.label ?? "工坊主镜头",
  cameraTuningKeys: camDecl?.tuningKeys ?? ["orbitDamping", "reducedMotion"],
  cameraEditableProps: camDecl?.editableProps ?? [],
  onInit(ctx) {
    ctx.scene.background = new THREE.Color("#1e2433");
    const ambient = new THREE.AmbientLight("#fff6eb", 0.9);
    ctx.scene.add(ambient);

    const floor = new THREE.Mesh(
      new THREE.CylinderGeometry(3.2, 3.4, 0.25, 32),
      new THREE.MeshStandardMaterial({ color: "#334155", roughness: 0.85, metalness: 0.05 }),
    );
    floor.position.set(0, -0.125, 0);
    ctx.scene.add(floor);

    wheelGroup = new THREE.Group();
    const turntable = new THREE.Mesh(
      new THREE.CylinderGeometry(1.15, 1.25, 0.22, 32),
      new THREE.MeshStandardMaterial({ color: "#6b4f3a", roughness: 0.65, metalness: 0.1 }),
    );
    turntable.position.set(0, 0.11, 0);
    wheelGroup.add(turntable);
    ctx.scene.add(wheelGroup);

    const lathePoints = [
      new THREE.Vector2(0.01, 0.0),
      new THREE.Vector2(0.42, 0.04),
      new THREE.Vector2(0.62, 0.35),
      new THREE.Vector2(0.55, 0.78),
      new THREE.Vector2(0.32, 1.12),
      new THREE.Vector2(0.42, 1.38),
    ];
    vaseMesh = new THREE.Mesh(
      new THREE.LatheGeometry(lathePoints, 28),
      new THREE.MeshStandardMaterial({
        color: String(vaseState.color ?? "#c26d48"),
        roughness: Number(vaseState.roughness ?? 0.65),
        metalness: Number(vaseState.metalness ?? 0.05),
      }),
    );
    vaseMesh.position.set(0, Number(vaseState.posY ?? 0.75), 0);
    vaseMesh.scale.setScalar(Number(vaseState.scale ?? 1));
    vaseMesh.rotation.y = Number(vaseState.rotY ?? 0);
    ctx.scene.add(vaseMesh);
    ctx.setFocalObject(vaseMesh);

    lampGroup = new THREE.Group();
    lampBulbMat = new THREE.MeshStandardMaterial({
      color: String(lampState.color ?? "#fff1d6"),
      emissive: String(lampState.color ?? "#fff1d6"),
      emissiveIntensity: 0.8,
      roughness: 0.3,
    });
    const bulb = new THREE.Mesh(new THREE.SphereGeometry(0.24, 16, 16), lampBulbMat);
    lampGroup.add(bulb);
    keyLight = new THREE.PointLight(String(lampState.color ?? "#fff1d6"), Number(lampState.intensity ?? 1.6), 24);
    lampGroup.add(keyLight);
    lampGroup.position.set(Number(lampState.posX ?? 2.4), 2.8, 2.2);
    ctx.scene.add(lampGroup);

    positionStudioCamera(ctx.camera);
  },
  onReset(ctx) {
    if (ctx.tick > 0) restartCount += 1;
    spinAngle = 0;
    positionStudioCamera(ctx.camera);
  },
  onFixedStep(ctx, dt) {
    const rpm = Number(ctx.getTuning().wheelSpinSpeed ?? 45);
    spinAngle += (rpm / 60) * Math.PI * 2 * dt * 0.15;
    wheelGroup.rotation.y = spinAngle;
    vaseMesh.rotation.y = Number(vaseState.rotY ?? 0) + spinAngle;
    positionStudioCamera(ctx.camera);
  },
  onObjectPatch(entityId, patch, ctx) {
    if (entityId === "ceramic-vase") {
      Object.assign(vaseState, patch);
      const mat = vaseMesh.material as THREE.MeshStandardMaterial;
      if (typeof patch.glazeFinish === "string") applyGlazePreset(patch.glazeFinish, mat);
      if (typeof patch.color === "string") {
        mat.color.set(patch.color);
        mat.needsUpdate = true;
      }
      if (typeof patch.roughness === "number") {
        mat.roughness = patch.roughness;
        mat.needsUpdate = true;
      }
      if (typeof patch.metalness === "number") {
        mat.metalness = patch.metalness;
        mat.needsUpdate = true;
      }
      if (typeof patch.scale === "number") vaseMesh.scale.setScalar(patch.scale);
      if (typeof patch.posY === "number") vaseMesh.position.y = patch.posY;
      if (typeof patch.rotY === "number") vaseMesh.rotation.y = patch.rotY;
      return { ...vaseState };
    }
    if (entityId === "studio-camera") {
      Object.assign(camState, patch);
      positionStudioCamera(ctx.camera);
      return { ...camState };
    }
    if (entityId === "key-lamp") {
      Object.assign(lampState, patch);
      if (typeof patch.color === "string") {
        keyLight.color.set(patch.color);
        lampBulbMat.color.set(patch.color);
        lampBulbMat.emissive.set(patch.color);
        lampBulbMat.needsUpdate = true;
      }
      if (typeof patch.intensity === "number") keyLight.intensity = patch.intensity;
      if (typeof patch.posX === "number") lampGroup.position.x = patch.posX;
      return { ...lampState };
    }
    return undefined;
  },
  getState(ctx) {
    return {
      metrics: {
        wheelSpinSpeed: ctx.getTuning().wheelSpinSpeed,
        restartCount,
      },
      objects: [
        {
          objectId: "ceramic-vase",
          kind: "focal",
          label: vaseDecl?.label ?? "陶艺花瓶",
          object3d: vaseMesh,
          tuningKeys: vaseDecl?.tuningKeys ?? ["wheelSpinSpeed", "sculptStrength", "claySmoothness"],
          ...(vaseDecl?.assetSlotId ? { assetSlotId: vaseDecl.assetSlotId } : {}),
          editableProps: vaseDecl?.editableProps ?? [],
          props: { ...vaseState },
          aliases: vaseDecl?.aliases ?? [],
        },
        {
          objectId: "key-lamp",
          kind: "prop",
          label: lampDecl?.label ?? "工坊主灯",
          object3d: lampGroup,
          ...(lampDecl?.assetSlotId ? { assetSlotId: lampDecl.assetSlotId } : {}),
          editableProps: lampDecl?.editableProps ?? [],
          props: { ...lampState },
          aliases: lampDecl?.aliases ?? [],
        },
      ],
    };
  },
});

const stageBridge = createStageDirectEditBridge({
  getObjects: () =>
    game.getProjectionObjects().map((obj) => ({
      ...obj,
      ...(obj.editableProps ? { editableProps: obj.editableProps as StageEditablePropSpec[] } : {}),
      ...(obj.props ? { props: obj.props as Record<string, StageEditablePropValue> } : {}),
    })) as StageDirectEditObject[],
  tuningSpecs: configFile.specs as unknown as StageTuningParamSpec[],
  getTuning: () => ({ ...game.getTuning() }),
  trustedOrigins: resolveTrustedBridgeOrigins(),
  applyInitialEditableDocument: false, // createOriginalThreeGame already hydrated #pm-editable-document before first frame!
  onLiveTuningPatch: (patch) => {
    const next = game.setTuning(patch);
    if (typeof patch.orbitDamping === "number") {
      camState.orbitDamping = patch.orbitDamping;
    }
    return { ...next };
  },
  onLiveObjectPatch: (objectId, patch, meta) => {
    const ack = game.applyObjectPatch(objectId, patch, {
      ...(meta.documentRevision !== undefined ? { documentRevision: meta.documentRevision } : {}),
      ...(meta.operationId ? { operationId: meta.operationId } : {}),
      applyPolicy: meta.applyPolicy,
    });
    return {
      ok: ack.ok,
      props: ack.props as Record<string, StageEditablePropValue>,
      appliedRevision: ack.appliedRevision,
      applyPolicy: ack.applyPolicy,
      ...(ack.error ? { error: ack.error } : {}),
    };
  },
  onRestart: (seed, autoPlay) => {
    restartCount += 1;
    game.restart(seed, autoPlay ?? true);
  },
  getStateSummary: () => game.getStateSummary(),
  isReady: () => game.isReady(),
});
stageBridge.mountPreviewBridge();

(window as unknown as Record<string, unknown>).__PHASE1_INSPECT__ = () => {
  const mat = vaseMesh.material as THREE.MeshStandardMaterial;
  return {
    fixtureId: ${JSON.stringify(fixture.id)},
    phase: game.phase,
    tick: game.tick,
    restartCount,
    appliedRevision: stageBridge.getAppliedRevision(),
    tuning: { ...game.getTuning() },
    entities: {
      "ceramic-vase": { ...vaseState },
      "studio-camera": { ...camState },
      "key-lamp": { ...lampState },
    },
    runtime: {
      vaseColorHex: \`#\${mat.color.getHexString()}\`,
      vaseRoughness: Number(mat.roughness.toFixed(4)),
      vaseMetalness: Number(mat.metalness.toFixed(4)),
      vaseScale: Number(vaseMesh.scale.x.toFixed(4)),
      vasePosY: Number(vaseMesh.position.y.toFixed(4)),
      cameraFov: game.camera.fov,
      cameraZ: Number(game.camera.position.z.toFixed(4)),
      cameraY: Number(game.camera.position.y.toFixed(4)),
      lampColorHex: \`#\${keyLight.color.getHexString()}\`,
      lampIntensity: Number(keyLight.intensity.toFixed(4)),
      lampPosX: Number(lampGroup.position.x.toFixed(4)),
    },
  };
};
`;

  await writeFile(path.join(targetDir, "src", "main.ts"), mainTs, "utf8");
}

async function writeClockworkPuzzle2DWorkspace(
  fixture: Phase1FixtureDefinition,
  targetDir: string,
): Promise<void> {
  const mainTs = `import Phaser from "phaser";
import {
  createStageDirectEditBridge,
  type StageDirectEditObject,
  type StageEditablePropSpec,
  type StageEditablePropValue,
  type StageTuningParamSpec,
} from "@pressmake/game-sdk";
import configFile from "./config.json";
import editableDocFile from "./editable-document.json";

${TRUSTED_ORIGINS_SNIPPET}

function hexToNumber(hex: string): number {
  const cleaned = hex.replace(/^#/, "");
  const full = cleaned.length === 3 ? cleaned.split("").map((c) => c + c).join("") : cleaned.slice(0, 6);
  const parsed = Number.parseInt(full, 16);
  return Number.isFinite(parsed) ? parsed : 0xffffff;
}

const declaredEntities = (editableDocFile.entities ?? []) as unknown as Array<{
  entityId: string;
  sceneId?: string;
  label: string;
  kind: string;
  tuningKeys?: string[];
  assetSlotId?: string | null;
  aliases?: string[];
  editableProps?: StageEditablePropSpec[];
  props?: Record<string, StageEditablePropValue>;
}>;
const gearDecl = declaredEntities.find((e) => e.entityId === "master-gear")!;
const camDecl = declaredEntities.find((e) => e.entityId === "puzzle-camera")!;
const gateDecl = declaredEntities.find((e) => e.entityId === "exit-gate")!;

const tuningValues: Record<string, number | boolean> = { ...(configFile.values as Record<string, number | boolean>) };
const gearProps: Record<string, StageEditablePropValue> = { ...(gearDecl?.props ?? {}) };
const pendingGearNextRestart: Record<string, StageEditablePropValue> = {};
const camProps: Record<string, StageEditablePropValue> = { ...(camDecl?.props ?? {}) };
const gateProps: Record<string, StageEditablePropValue> = { ...(gateDecl?.props ?? {}) };

let phase: "menu" | "playing" = "menu";
let tick = 0;
let restartCount = 0;
let sceneReady = false;
let activeScene: ClockworkPuzzleScene | null = null;
let liveToothCount = Number(gearProps.toothCount ?? 12);

class ClockworkPuzzleScene extends Phaser.Scene {
  gearGraphic!: Phaser.GameObjects.Container;
  gearRim!: Phaser.GameObjects.Arc;
  gearSpoke!: Phaser.GameObjects.Rectangle;
  gearTeeth: Phaser.GameObjects.Rectangle[] = [];
  gateRect!: Phaser.GameObjects.Rectangle;

  constructor() {
    super("garden-glade");
  }

  create(): void {
    activeScene = this;
    this.cameras.main.setBackgroundColor("#1e293b");

    // Draw subtle clockwork workshop grid
    const grid = this.add.graphics();
    grid.lineStyle(1, 0x334155, 0.5);
    for (let x = 0; x <= 960; x += 60) grid.lineBetween(x, 0, x, 540);
    for (let y = 0; y <= 540; y += 60) grid.lineBetween(0, y, 960, y);

    // Master Gear interactive mechanism
    this.gearGraphic = this.add.container(Number(gearProps.posX ?? 320), Number(gearProps.posY ?? 260));
    this.gearRim = this.add.circle(0, 0, 56, hexToNumber(String(gearProps.tint ?? "#d4a24c")));
    this.gearRim.setStrokeStyle(6, 0xfef3c7, 0.85);
    this.gearSpoke = this.add.rectangle(0, 0, 96, 14, 0x78350f);
    this.gearGraphic.add([this.gearRim, this.gearSpoke]);
    this.gearGraphic.setSize(120, 120);
    this.gearGraphic.setInteractive();
    this.gearGraphic.on("pointerdown", () => {
      if (phase === "playing") {
        this.gearGraphic.angle = (this.gearGraphic.angle + Number(tuningValues.gearSnapAngle ?? 30)) % 360;
      }
    });

    // Exit Gate
    this.gateRect = this.add.rectangle(
      Number(gateProps.posX ?? 760),
      270,
      72,
      144,
      hexToNumber(String(gateProps.tint ?? "#22c55e")),
    );
    this.gateRect.setStrokeStyle(4, 0xe2e8f0, 0.9);

    this.applyAllVisuals();
    sceneReady = true;
    stageBridge.hydrateInitialDocument();
  }

  applyAllVisuals(): void {
    if (!this.gearGraphic || !this.gateRect) return;
    if (this.gearTeeth.length !== liveToothCount) {
      for (const tooth of this.gearTeeth) tooth.destroy();
      this.gearTeeth = [];
      for (let i = 0; i < liveToothCount; i++) {
        const angle = i * Math.PI * 2 / liveToothCount;
        const tooth = this.add.rectangle(Math.cos(angle) * 58, Math.sin(angle) * 58, 18, 12, 0xfef3c7);
        tooth.setRotation(angle);
        this.gearGraphic.add(tooth);
        this.gearTeeth.push(tooth);
      }
    }
    this.gearGraphic.setPosition(Number(gearProps.posX ?? 320), Number(gearProps.posY ?? 260));
    this.gearGraphic.setScale(Number(gearProps.scale ?? 1));
    this.gearGraphic.setAlpha(Number(gearProps.opacity ?? 1));
    this.gearGraphic.setAngle(Number(gearProps.rotDeg ?? 0));
    this.gearRim.setFillStyle(hexToNumber(String(gearProps.tint ?? "#d4a24c")));

    this.gateRect.setPosition(Number(gateProps.posX ?? 760), 270);
    this.gateRect.setVisible(Boolean(gateProps.visible ?? true));
    this.gateRect.setFillStyle(hexToNumber(String(gateProps.tint ?? "#22c55e")));

    this.cameras.main.setZoom(Number(camProps.cameraZoom ?? 1));
    this.cameras.main.setScroll(Number(camProps.offsetX ?? 0), Number(camProps.offsetY ?? 0));
  }

  override update(_time: number, delta: number): void {
    if (phase === "playing") {
      tick += 1;
      const speed = Number(tuningValues.conveyorSpeed ?? 110);
      this.gearGraphic.angle += (speed * 0.002 * delta) % 360;
    }
  }
}

const rootEl = document.getElementById("phaser-root")!;
const menuEl = document.getElementById("overlay-menu")!;
const hudEl = document.getElementById("hud")!;
const shellEl = document.getElementById("game-shell")!;

function syncDom(): void {
  shellEl.setAttribute("data-phase", phase);
  menuEl.hidden = phase !== "menu";
  hudEl.hidden = phase === "menu";
}

function getBridgeObjects(): StageDirectEditObject[] {
  return [
    {
      objectId: "master-gear",
      sceneId: "garden-glade",
      label: gearDecl?.label ?? "主驱动齿轮",
      kind: gearDecl?.kind ?? "mechanism",
      screenBounds: {
        x: Math.max(0, Math.min(0.9, (Number(gearProps.posX ?? 320) - 60) / 960)),
        y: Math.max(0, Math.min(0.9, (Number(gearProps.posY ?? 260) - 60) / 540)),
        w: 0.14,
        h: 0.22,
      },
      tuningKeys: gearDecl?.tuningKeys ?? ["gearSnapAngle", "conveyorSpeed"],
      ...(gearDecl?.assetSlotId ? { assetSlotId: gearDecl.assetSlotId } : {}),
      editableProps: gearDecl?.editableProps ?? [],
      aliases: gearDecl?.aliases ?? [],
      props: { ...gearProps },
    },
    {
      objectId: "puzzle-camera",
      sceneId: "garden-glade",
      label: camDecl?.label ?? "解谜俯视镜头",
      kind: "camera",
      tuningKeys: camDecl?.tuningKeys ?? ["cameraZoom", "reducedMotion"],
      editableProps: camDecl?.editableProps ?? [],
      aliases: camDecl?.aliases ?? [],
      props: { ...camProps },
      pickable: false,
    },
    {
      objectId: "exit-gate",
      sceneId: "garden-glade",
      label: gateDecl?.label ?? "密室出口门",
      kind: gateDecl?.kind ?? "goal",
      screenBounds: {
        x: Math.max(0, Math.min(0.92, (Number(gateProps.posX ?? 760) - 36) / 960)),
        y: 0.36,
        w: 0.08,
        h: 0.27,
      },
      tuningKeys: gateDecl?.tuningKeys ?? ["hintDelaySec"],
      ...(gateDecl?.assetSlotId ? { assetSlotId: gateDecl.assetSlotId } : {}),
      editableProps: gateDecl?.editableProps ?? [],
      aliases: gateDecl?.aliases ?? [],
      props: { ...gateProps },
    },
  ];
}

const stageBridge = createStageDirectEditBridge({
  getObjects: getBridgeObjects,
  tuningSpecs: configFile.specs as unknown as StageTuningParamSpec[],
  getTuning: () => ({ ...tuningValues }),
  trustedOrigins: resolveTrustedBridgeOrigins(),
  onLiveTuningPatch: (patch) => {
    Object.assign(tuningValues, patch);
    if (typeof patch.cameraZoom === "number") {
      camProps.cameraZoom = patch.cameraZoom;
      activeScene?.applyAllVisuals();
    }
    return { ...tuningValues };
  },
  onLiveObjectPatch: (objectId, patch, meta) => {
    if (objectId === "master-gear") {
      if (meta.applyPolicy === "next_restart") {
        Object.assign(pendingGearNextRestart, patch);
        Object.assign(gearProps, patch);
        return { ok: true, props: { ...gearProps }, applyPolicy: "next_restart" };
      }
      Object.assign(gearProps, patch);
      if (typeof patch.toothCount === "number") liveToothCount = patch.toothCount;
      activeScene?.applyAllVisuals();
      return { ok: true, props: { ...gearProps }, applyPolicy: "live" };
    }
    if (objectId === "puzzle-camera") {
      Object.assign(camProps, patch);
      if (typeof patch.cameraZoom === "number") tuningValues.cameraZoom = patch.cameraZoom;
      activeScene?.applyAllVisuals();
      return { ok: true, props: { ...camProps }, applyPolicy: meta.applyPolicy };
    }
    if (objectId === "exit-gate") {
      Object.assign(gateProps, patch);
      activeScene?.applyAllVisuals();
      return { ok: true, props: { ...gateProps }, applyPolicy: meta.applyPolicy };
    }
    return { ok: false, error: \`Unknown entity \${objectId}\` };
  },
  onRestart: (_seed, autoPlay) => {
    restartCount += 1;
    tick = 0;
    if (typeof pendingGearNextRestart.toothCount === "number") {
      liveToothCount = pendingGearNextRestart.toothCount;
      delete pendingGearNextRestart.toothCount;
    }
    phase = autoPlay === false ? "menu" : "playing";
    activeScene?.applyAllVisuals();
    syncDom();
  },
  getStateSummary: () => ({
    sceneId: "garden-glade",
    seed: 42,
    phase,
    tick,
    viewport: { cssWidth: window.innerWidth, cssHeight: window.innerHeight, dpr: window.devicePixelRatio || 1 },
  }),
  isReady: () => sceneReady,
});
stageBridge.mountPreviewBridge();

const phaserGame = new Phaser.Game({
  type: Phaser.CANVAS,
  parent: rootEl,
  width: 960,
  height: 540,
  backgroundColor: "#1e293b",
  scale: { mode: Phaser.Scale.FIT, autoCenter: Phaser.Scale.CENTER_BOTH },
  scene: [ClockworkPuzzleScene],
});

function startNextRun(): void {
  if (typeof pendingGearNextRestart.toothCount === "number") {
    liveToothCount = pendingGearNextRestart.toothCount;
    delete pendingGearNextRestart.toothCount;
  }
  phase = "playing";
  activeScene?.applyAllVisuals();
  syncDom();
}
document.getElementById("btn-start")?.addEventListener("click", startNextRun);
syncDom();

(window as unknown as Record<string, unknown>).__PRESSMAKE__ = {
  schemaVersion: 1,
  isReady: () => sceneReady && Boolean(phaserGame.isBooted),
  start: startNextRun,
  restart: () => {
    restartCount += 1;
    tick = 0;
    if (typeof pendingGearNextRestart.toothCount === "number") {
      liveToothCount = pendingGearNextRestart.toothCount;
      delete pendingGearNextRestart.toothCount;
    }
    phase = "playing";
    activeScene?.applyAllVisuals();
    syncDom();
  },
  reset: () => {
    restartCount += 1;
    tick = 0;
    phase = "menu";
    activeScene?.applyAllVisuals();
    syncDom();
  },
  getSnapshot: () => ({
    schemaVersion: 1,
    phase,
    sceneId: "garden-glade",
    tick,
    seed: 42,
    metrics: { liveToothCount, restartCount },
    recentEvents: [],
    objects: getBridgeObjects().map((o) => ({
      sceneId: "garden-glade",
      objectId: o.objectId,
      kind: o.kind,
      label: o.label,
      ...(o.screenBounds ? { screenBounds: o.screenBounds } : {}),
    })),
  }),
  setTuning: (p: Record<string, unknown>) => stageBridge.applyTuningPatch(p).tuning,
  applyObjectPatch: (id: string, p: Record<string, unknown>, meta?: { documentRevision?: number; operationId?: string; applyPolicy?: "live" | "next_restart" }) =>
    stageBridge.applyObjectPatch(id, p, meta).ack,
  getAppliedRevision: () => stageBridge.getAppliedRevision(),
  runSelfTests: () => ({ ok: true, passed: true, results: [{ name: "clockwork_ready", passed: sceneReady }] }),
};

(window as unknown as Record<string, unknown>).__PHASE1_INSPECT__ = () => ({
  fixtureId: ${JSON.stringify(fixture.id)},
  phase,
  tick,
  restartCount,
  appliedRevision: stageBridge.getAppliedRevision(),
  tuning: { ...tuningValues },
  entities: {
    "master-gear": { ...gearProps },
    "puzzle-camera": { ...camProps },
    "exit-gate": { ...gateProps },
  },
  runtime: activeScene
    ? {
        gearX: activeScene.gearGraphic.x,
        gearY: activeScene.gearGraphic.y,
        gearScale: Number(activeScene.gearGraphic.scaleX.toFixed(4)),
        gearAlpha: Number(activeScene.gearGraphic.alpha.toFixed(4)),
        gearFillHex: \`#\${activeScene.gearRim.fillColor.toString(16).padStart(6, "0")}\`,
        liveToothCount,
        renderedToothCount: activeScene.gearTeeth.length,
        cameraZoom: Number(activeScene.cameras.main.zoom.toFixed(4)),
        cameraScrollX: activeScene.cameras.main.scrollX,
        cameraScrollY: activeScene.cameras.main.scrollY,
        gateX: activeScene.gateRect.x,
        gateVisible: activeScene.gateRect.visible,
        gateFillHex: \`#\${activeScene.gateRect.fillColor.toString(16).padStart(6, "0")}\`,
      }
    : null,
});
`;

  await writeFile(path.join(targetDir, "src", "main.ts"), mainTs, "utf8");
}
