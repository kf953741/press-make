import * as THREE from "three";
import { attachPressMakeSceneProbe, isSoftwareWebGlContext } from "@pressmake/three-runtime";
import {
  createStageDirectEditBridge,
  samplePlaytestSimulationTick,
  type StageDirectEditObject,
  type StageEditablePropSpec,
  type StageEditablePropValue,
  type StageNormalizedRect,
  type StageTuningParamSpec,
} from "@pressmake/game-sdk";
import {
  createRuntimeSession,
  type RuntimeGameDocument,
  type RuntimeInputActionFrameEvent,
} from "@pressmake/three-runtime/runtime-session";
import {
  createClockworkPuzzleCraftSuite,
  createMechanismGraphCapability,
  createTurnOrTickPuzzleCapability,
  projectMechanism3DTransforms,
  type MechanismGraphState,
  type TurnOrTickPuzzleState,
} from "@pressmake/three-runtime/capabilities/rule-puzzle-mechanics";
import {
  applyObject3dEditablePatch,
  extractInitialEntityOverrides,
  readInitialEditableDocument,
  sanitizeRuntimePropPatch,
  type RuntimeEditablePropSpec,
  type RuntimeEditablePropValue,
} from "@pressmake/three-runtime/editable-props";
import {
  applyStarterHudTheme,
  resolveStarterCraftQuality,
  resolveStarterHudStyle,
  type CraftAudioContextLike,
  type CraftAudioNodeLike,
  type CraftBiquadFilterNodeLike,
  type CraftBufferSourceNodeLike,
  type CraftGainNodeLike,
  type CraftOscillatorNodeLike,
} from "@pressmake/three-runtime/craft";
import { coerceBoundArtRecipe } from "@pressmake/three-runtime/look-spec-adapter";
import artRecipeData from "./art-recipe.json";
import configData from "./config.json";
import editableDocData from "./editable-document.json";
import designConstraintsData from "../design-constraints.json";
import { getActiveClockworkPreset, type ClockworkPresetBoardConfig } from "./board.js";

const FIXED_DT = 1 / 60;
const PRESET: ClockworkPresetBoardConfig = getActiveClockworkPreset();
const GAME_TITLE =
  typeof designConstraintsData?.gameTitle === "string" && designConstraintsData.gameTitle.trim()
    ? designConstraintsData.gameTitle.trim()
    : PRESET.defaultTitle;

type GamePhase = "menu" | "playing" | "cleared" | "failed";

interface TuningValues {
  cascadeCooldownTicks: number;
  jamPenaltyEnabled: boolean;
  hintGlowEnabled: boolean;
  allowUndoRecovery: boolean;
  reducedMotion: boolean;
}

interface ManagedEntityRecord {
  readonly entityId: string;
  readonly label: string;
  readonly kind: string;
  readonly aliases: readonly string[];
  readonly tuningKeys: readonly string[];
  readonly editableProps: readonly StageEditablePropSpec[];
  readonly object3D?: THREE.Object3D;
  readonly primaryMaterials?: readonly THREE.MeshStandardMaterial[];
  props: Record<string, StageEditablePropValue>;
}

interface GearVisualRig {
  readonly nodeId: string;
  readonly root: THREE.Group;
  readonly rotor: THREE.Group;
  readonly brassMaterial: THREE.MeshStandardMaterial;
  readonly haloMaterial: THREE.MeshStandardMaterial;
  readonly pointerMaterial: THREE.MeshStandardMaterial;
  readonly clickableMeshes: THREE.Object3D[];
  currentAngleRad: number;
}

function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

function parseQueryStart(): { seed: number; sceneId: string } {
  const params = new URLSearchParams(window.location.search);
  const rawSeed = Number(params.get("seed")?.trim() || NaN);
  const seed = Number.isSafeInteger(rawSeed) && rawSeed >= 0 ? rawSeed : 42;
  const sceneId = params.get("scene")?.trim() || "main";
  return { seed, sceneId };
}

function createClockFaceTexture(): THREE.CanvasTexture {
  const canvas = document.createElement("canvas");
  canvas.width = 256;
  canvas.height = 256;
  const ctx = canvas.getContext("2d")!;

  ctx.fillStyle = "#f4ecd8";
  ctx.beginPath();
  ctx.arc(128, 128, 122, 0, Math.PI * 2);
  ctx.fill();

  ctx.strokeStyle = "#8a642c";
  ctx.lineWidth = 6;
  ctx.beginPath();
  ctx.arc(128, 128, 114, 0, Math.PI * 2);
  ctx.stroke();

  ctx.strokeStyle = "#3a281d";
  ctx.lineWidth = 2;
  ctx.beginPath();
  ctx.arc(128, 128, 98, 0, Math.PI * 2);
  ctx.stroke();

  for (let i = 0; i < 12; i += 1) {
    const angle = (i / 12) * Math.PI * 2 - Math.PI / 2;
    const inner = i % 3 === 0 ? 80 : 88;
    ctx.strokeStyle = i % 3 === 0 ? "#2b1d14" : "#6c5236";
    ctx.lineWidth = i % 3 === 0 ? 4 : 2;
    ctx.beginPath();
    ctx.moveTo(128 + Math.cos(angle) * inner, 128 + Math.sin(angle) * inner);
    ctx.lineTo(128 + Math.cos(angle) * 98, 128 + Math.sin(angle) * 98);
    ctx.stroke();
  }

  ctx.fillStyle = "#2b1d14";
  ctx.font = "bold 20px Georgia, serif";
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  ctx.fillText("XII", 128, 52);
  ctx.fillText("III", 202, 128);
  ctx.fillText("VI", 128, 204);
  ctx.fillText("IX", 54, 128);

  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}

function createCogGeometry(outerRadius: number, toothCount: number, depth: number): THREE.ExtrudeGeometry {
  const innerRadius = outerRadius * 0.78;
  const shape = new THREE.Shape();
  const step = (Math.PI * 2) / (toothCount * 4);
  for (let i = 0; i < toothCount * 4; i += 1) {
    const phase = i % 4;
    const radius = phase === 1 || phase === 2 ? outerRadius : innerRadius;
    const angle = i * step;
    const x = Math.cos(angle) * radius;
    const y = Math.sin(angle) * radius;
    if (i === 0) shape.moveTo(x, y);
    else shape.lineTo(x, y);
  }
  shape.closePath();

  const hole = new THREE.Path();
  hole.absarc(0, 0, outerRadius * 0.28, 0, Math.PI * 2, true);
  shape.holes.push(hole);

  const geo = new THREE.ExtrudeGeometry(shape, {
    depth,
    bevelEnabled: true,
    bevelThickness: 0.025,
    bevelSize: 0.02,
    bevelSegments: 2,
    curveSegments: 16,
  });
  geo.rotateX(-Math.PI / 2);
  geo.translate(0, -depth * 0.5, 0);
  return geo;
}

function projectObjectBounds(
  camera: THREE.PerspectiveCamera,
  object: THREE.Object3D,
): StageNormalizedRect | undefined {
  const box = new THREE.Box3().setFromObject(object);
  if (box.isEmpty()) return undefined;
  const corner = new THREE.Vector3();
  let minX = 1;
  let maxX = 0;
  let minY = 1;
  let maxY = 0;
  let anyInFrustum = false;
  for (const x of [box.min.x, box.max.x]) {
    for (const y of [box.min.y, box.max.y]) {
      for (const z of [box.min.z, box.max.z]) {
        corner.set(x, y, z).project(camera);
        if (corner.z < -1 || corner.z > 1) continue;
        anyInFrustum = true;
        const nx = (corner.x + 1) * 0.5;
        const ny = (1 - corner.y) * 0.5;
        minX = Math.min(minX, nx);
        maxX = Math.max(maxX, nx);
        minY = Math.min(minY, ny);
        maxY = Math.max(maxY, ny);
      }
    }
  }
  if (!anyInFrustum) return undefined;
  minX = clamp(minX, 0, 1);
  maxX = clamp(maxX, 0, 1);
  minY = clamp(minY, 0, 1);
  maxY = clamp(maxY, 0, 1);
  if (maxX <= minX || maxY <= minY) return undefined;
  return {
    x: Number(minX.toFixed(4)),
    y: Number(minY.toFixed(4)),
    w: Number((maxX - minX).toFixed(4)),
    h: Number((maxY - minY).toFixed(4)),
  };
}

function byId<T extends HTMLElement = HTMLElement>(id: string): T {
  const node = document.getElementById(id);
  if (!node) throw new Error(`Missing required DOM node #${id}`);
  return node as T;
}

function updateText(node: HTMLElement, text: string): void {
  if (node.textContent !== text) node.textContent = text;
}

function updateHidden(node: HTMLElement, hidden: boolean): void {
  if (node.hidden !== hidden) node.hidden = hidden;
}

function bootClockworkPilot(): void {
  const shellEl = byId<HTMLElement>("game-shell");
  const rootEl = byId<HTMLElement>("three-root");
  const hudTitleEl = byId<HTMLElement>("hud-title");
  const dialReadoutEl = byId<HTMLElement>("dial-readout");
  const hudMovesEl = byId<HTMLElement>("hud-moves");
  const hudStepsEl = byId<HTMLElement>("hud-steps");
  const hudTargetEl = byId<HTMLElement>("hud-target");
  const btnMute = byId<HTMLButtonElement>("btn-mute");
  const btnHudRestart = byId<HTMLButtonElement>("btn-hud-restart");
  const menuEl = byId<HTMLElement>("menu");
  const menuEyebrowEl = byId<HTMLElement>("menu-eyebrow");
  const menuTitleEl = byId<HTMLElement>("menu-title");
  const menuSubtitleEl = byId<HTMLElement>("menu-subtitle");
  const menuRuleEl = byId<HTMLElement>("menu-rule-summary");
  const btnStart = byId<HTMLButtonElement>("btn-start");
  const statusBannerEl = byId<HTMLElement>("status-banner");
  const statusTextEl = byId<HTMLElement>("status-text");
  const controlBarEl = byId<HTMLElement>("control-bar");
  const btnGearA = byId<HTMLButtonElement>("btn-gear-a");
  const btnGearB = byId<HTMLButtonElement>("btn-gear-b");
  const btnUndo = byId<HTMLButtonElement>("btn-undo");
  const resultEl = byId<HTMLElement>("result");
  const resultEyebrowEl = byId<HTMLElement>("result-eyebrow");
  const resultTitleEl = byId<HTMLElement>("result-title");
  const resultDetailEl = byId<HTMLElement>("result-detail");
  const btnRestart = byId<HTMLButtonElement>("btn-restart");
  const unavailableEl = byId<HTMLElement>("unavailable");
  const feedback = document.createElement("div");
  feedback.className = "game-feedback";
  shellEl.insertBefore(feedback, statusBannerEl);
  feedback.append(statusBannerEl, controlBarEl);

  document.title = GAME_TITLE;
  shellEl.dataset.preset = PRESET.presetId;
  hudTitleEl.textContent = GAME_TITLE;
  menuEyebrowEl.textContent = PRESET.eyebrow;
  menuTitleEl.textContent = GAME_TITLE;
  menuSubtitleEl.textContent = PRESET.subtitle;
  menuRuleEl.textContent = PRESET.ruleSummary;
  resultEyebrowEl.textContent = PRESET.eyebrow;

  const targetSummary = PRESET.nodes.map((node) => String(node.targetStep)).join("·");
  hudTargetEl.textContent = targetSummary;

  // Resolve bound ArtRecipe (saved live choice in editable-document takes precedence over scaffold art-recipe.json).
  const embeddedDoc = readInitialEditableDocument();
  const initialOverrides = extractInitialEntityOverrides(embeddedDoc ?? editableDocData);
  const scaffoldArtRecipe =
    coerceBoundArtRecipe(artRecipeData) ?? coerceBoundArtRecipe("tactile-clockwork-diorama")!;
  const declaredRecipeId = typeof embeddedDoc?.artRecipeId === "string" ? embeddedDoc.artRecipeId.trim() : undefined;
  const persistedArtRecipe = declaredRecipeId === "original"
    ? null
    : coerceBoundArtRecipe(declaredRecipeId) ?? coerceBoundArtRecipe(initialOverrides.get("world-art-recipe")?.artRecipeId);
  const activeArtRecipe =
    persistedArtRecipe && persistedArtRecipe.family !== scaffoldArtRecipe.family
      ? persistedArtRecipe
      : scaffoldArtRecipe;
  const hudStyle = resolveStarterHudStyle(activeArtRecipe);
  applyStarterHudTheme(shellEl, hudStyle);
  applyStarterHudTheme(document.documentElement, hudStyle);
  const themeColorMeta = document.querySelector<HTMLMetaElement>('meta[name="theme-color"]');
  if (themeColorMeta) themeColorMeta.content = hudStyle.pageBackgroundHex;

  const motionPreference = window.matchMedia?.("(prefers-reduced-motion: reduce)");

  const lowCore =
    typeof navigator !== "undefined" &&
    typeof navigator.hardwareConcurrency === "number" &&
    navigator.hardwareConcurrency <= 2;

  let renderer: THREE.WebGLRenderer;
  try {
    const canvas = document.createElement("canvas");
    canvas.setAttribute("aria-label", GAME_TITLE);
    const attrs: THREE.WebGLRendererParameters = {
      antialias: !lowCore,
      alpha: false,
      powerPreference: "high-performance",
      preserveDrawingBuffer: true,
      failIfMajorPerformanceCaveat: false,
    };
    const gl2 = canvas.getContext("webgl2", attrs as WebGLContextAttributes) as WebGL2RenderingContext | null;
    if (!gl2) {
      throw new Error("WebGL2 context unavailable");
    }
    renderer = new THREE.WebGLRenderer({ canvas, context: gl2, ...attrs });
  } catch {
    menuEl.hidden = true;
    unavailableEl.hidden = false;
    return;
  }

  const softwareRasterizer = isSoftwareWebGlContext(renderer.getContext());
  const craftQuality = resolveStarterCraftQuality(renderer);
  renderer.toneMapping = THREE.ACESFilmicToneMapping;
  renderer.toneMappingExposure = activeArtRecipe.lightingRig.exposure;
  renderer.outputColorSpace = THREE.SRGBColorSpace;
  renderer.shadowMap.enabled = true;
  renderer.shadowMap.type = softwareRasterizer ? THREE.BasicShadowMap : THREE.PCFSoftShadowMap;
  renderer.setPixelRatio(softwareRasterizer ? 0.5 : Math.min(window.devicePixelRatio || 1, 2));
  rootEl.appendChild(renderer.domElement);

  const queryStart = parseQueryStart();
  let currentSeed = queryStart.seed;
  let currentSceneId = queryStart.sceneId;
  let phase: GamePhase = "menu";
  let simTick = 0;
  let automaticStep = true;
  let accumulator = 0;
  let lastFrameMs = performance.now();
  // The preview server owns pm_muted and can lift it with an authenticated parent message.
  // Keep the game's mute button independent so a muted Stage load can later be unmuted.
  let muted = false;
  let cameraZoom = 1;
  let lidOpenProgress = 0;
  let clockRepairProgress = 0;
  let pendulumPhase = 0;
  let recentEvents: string[] = [];

  const tuning: TuningValues = {
    cascadeCooldownTicks: Number(configData.values.cascadeCooldownTicks ?? 4),
    jamPenaltyEnabled: Boolean(configData.values.jamPenaltyEnabled ?? true),
    hintGlowEnabled: Boolean(configData.values.hintGlowEnabled ?? true),
    allowUndoRecovery: Boolean(configData.values.allowUndoRecovery ?? true),
    reducedMotion: Boolean(configData.values.reducedMotion ?? false),
  };
  const isReducedMotion = () => tuning.reducedMotion || Boolean(motionPreference?.matches);
  shellEl.setAttribute("data-reduced-motion", String(isReducedMotion()));

  // --- Audio Context Tap (real WebAudio AnalyserNode + zero-asset Craft Audio Synth) ---
  const CLOCKWORK_SYNTH_VOLUME = 0.62;
  const AUDIO_ANALYSER_FFT_SIZE = 2048;
  let ownedAudioCtx: AudioContext | null = null;
  let audioTapGain: GainNode | null = null;
  let audioAnalyser: AnalyserNode | null = null;
  const audioSampleBuffer = new Float32Array(AUDIO_ANALYSER_FFT_SIZE);

  const nativeAudioNodes = new WeakMap<CraftAudioNodeLike, AudioNode>();
  const wrapAudioNode = (node: AudioNode): CraftAudioNodeLike => {
    const wrapped: CraftAudioNodeLike = {
      connect(destination: CraftAudioNodeLike) {
        const target = nativeAudioNodes.get(destination);
        if (target) node.connect(target);
        return destination;
      },
      disconnect() {
        node.disconnect();
      },
    };
    nativeAudioNodes.set(wrapped, node);
    return wrapped;
  };
  const wrapGainNode = (node: GainNode): CraftGainNodeLike => {
    const base = wrapAudioNode(node);
    const wrapped: CraftGainNodeLike = {
      gain: node.gain,
      connect: base.connect,
      disconnect: base.disconnect,
    };
    nativeAudioNodes.set(wrapped, node);
    return wrapped;
  };
  const wrapFilterNode = (node: BiquadFilterNode): CraftBiquadFilterNodeLike => {
    const base = wrapAudioNode(node);
    const wrapped: CraftBiquadFilterNodeLike = {
      get type() {
        return node.type;
      },
      set type(next: BiquadFilterType) {
        node.type = next;
      },
      frequency: node.frequency,
      Q: node.Q,
      connect: base.connect,
      disconnect: base.disconnect,
    };
    nativeAudioNodes.set(wrapped, node);
    return wrapped;
  };
  const wrapOscillatorNode = (node: OscillatorNode): CraftOscillatorNodeLike => {
    const base = wrapAudioNode(node);
    let endedHandler: (() => void) | null = null;
    const wrapped: CraftOscillatorNodeLike = {
      get type() {
        return node.type;
      },
      set type(next: OscillatorType) {
        node.type = next;
      },
      frequency: node.frequency,
      get onended() {
        return endedHandler;
      },
      set onended(fn: (() => void) | null) {
        endedHandler = fn;
        node.onended = fn ? () => fn() : null;
      },
      start: (when?: number) => node.start(when),
      stop: (when?: number) => node.stop(when),
      connect: base.connect,
      disconnect: base.disconnect,
    };
    nativeAudioNodes.set(wrapped, node);
    return wrapped;
  };
  const wrapBufferSourceNode = (node: AudioBufferSourceNode): CraftBufferSourceNodeLike => {
    const base = wrapAudioNode(node);
    let endedHandler: (() => void) | null = null;
    const wrapped: CraftBufferSourceNodeLike = {
      get buffer() {
        return node.buffer;
      },
      set buffer(next: AudioBuffer | null) {
        node.buffer = next;
      },
      get onended() {
        return endedHandler;
      },
      set onended(fn: (() => void) | null) {
        endedHandler = fn;
        node.onended = fn ? () => fn() : null;
      },
      start: (when?: number) => node.start(when),
      stop: (when?: number) => node.stop(when),
      connect: base.connect,
      disconnect: base.disconnect,
    };
    nativeAudioNodes.set(wrapped, node);
    return wrapped;
  };

  let wrappedTapDestination: CraftAudioNodeLike | null = null;
  const audioContextFactory = (): CraftAudioContextLike | null => {
    const AudioCtor =
      window.AudioContext ??
      (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!AudioCtor) return null;
    if (!ownedAudioCtx || ownedAudioCtx.state === "closed") {
      const ctx = new AudioCtor();
      const tapGain = ctx.createGain();
      tapGain.gain.value = muted ? 0 : 1;
      tapGain.connect(ctx.destination);
      const analyser = ctx.createAnalyser();
      analyser.fftSize = AUDIO_ANALYSER_FFT_SIZE;
      tapGain.connect(analyser);
      ownedAudioCtx = ctx;
      audioTapGain = tapGain;
      audioAnalyser = analyser;
      wrappedTapDestination = wrapAudioNode(tapGain);
    }
    const ctx = ownedAudioCtx;
    const tap = wrappedTapDestination ?? wrapAudioNode(audioTapGain!);
    return {
      get currentTime() {
        return ctx.currentTime;
      },
      get sampleRate() {
        return ctx.sampleRate;
      },
      get state() {
        return ctx.state;
      },
      get destination() {
        return tap;
      },
      resume: () => ctx.resume(),
      close: () => ctx.close(),
      createOscillator: () => wrapOscillatorNode(ctx.createOscillator()),
      createGain: () => wrapGainNode(ctx.createGain()),
      createBiquadFilter: () => wrapFilterNode(ctx.createBiquadFilter()),
      createBuffer: (channels: number, length: number, sampleRate: number) =>
        ctx.createBuffer(channels, length, sampleRate),
      createBufferSource: () => wrapBufferSourceNode(ctx.createBufferSource()),
      createDynamicsCompressor: () => wrapAudioNode(ctx.createDynamicsCompressor()),
    };
  };

  // --- Scene, Lighting & Clockwork Craft Suite (bound to activeArtRecipe) ---
  const scene = new THREE.Scene();
  scene.background = new THREE.Color(activeArtRecipe.palette.skyZenith);

  const width = Math.max(320, rootEl.clientWidth || window.innerWidth || 1280);
  const height = Math.max(240, rootEl.clientHeight || window.innerHeight || 720);
  const camera = new THREE.PerspectiveCamera(
    activeArtRecipe.cameraComposition.opening.fov,
    width / height,
    0.1,
    120,
  );
  renderer.setSize(width, height, false);

  const rig = activeArtRecipe.lightingRig;
  const hemiLight = new THREE.HemisphereLight(rig.hemiSkyColor, rig.hemiGroundColor, rig.hemiIntensity);
  scene.add(hemiLight);

  const keyLight = new THREE.DirectionalLight(rig.sunColor, rig.sunIntensity);
  const sunDir = new THREE.Vector3(rig.sunDirection[0], rig.sunDirection[1], rig.sunDirection[2]);
  if (sunDir.lengthSq() > 1e-4) sunDir.normalize();
  else sunDir.set(0.55, 0.76, 0.34).normalize();
  keyLight.position.copy(sunDir).multiplyScalar(11);
  keyLight.castShadow = true;
  const shadowMapSize = softwareRasterizer || lowCore ? 512 : 1024;
  keyLight.shadow.mapSize.set(shadowMapSize, shadowMapSize);
  keyLight.shadow.camera.near = 1;
  keyLight.shadow.camera.far = 24;
  keyLight.shadow.camera.left = -5;
  keyLight.shadow.camera.right = 5;
  keyLight.shadow.camera.top = 5;
  keyLight.shadow.camera.bottom = -5;
  keyLight.shadow.bias = -0.0005;
  scene.add(keyLight);

  const rimHex =
    activeArtRecipe.family === "atmospheric-twilight-noir"
      ? activeArtRecipe.palette.primary
      : activeArtRecipe.palette.highlightWarmth;
  const rimLight = new THREE.PointLight(rimHex, 1.15, 16);
  rimLight.position.set(-4.2, 3.8, -3.5);
  scene.add(rimLight);

  const session = createRuntimeSession({ projectSessionEpoch: 1 });
  const craftSuite = createClockworkPuzzleCraftSuite({
    scene,
    recipe: activeArtRecipe,
    quality: craftQuality,
    seed: currentSeed,
    initialShot: "opening",
    viewport: { width, height },
    session,
    reducedMotion: isReducedMotion(),
    audioContextFactory,
  });
  craftSuite.cameraStager.setAnchor({ position: [0, 0.48, 0.05], subjectRadius: 2.35 });
  craftSuite.juice.synth.setVolume(CLOCKWORK_SYNTH_VOLUME);
  craftSuite.juice.setMuted(muted);

  const mechCap = createMechanismGraphCapability({
    nodes: PRESET.nodes,
    edges: PRESET.edges,
  });
  const turnCtrl = createTurnOrTickPuzzleCapability({
    mechanismModuleId: mechCap.module.contract.id,
    cameraStager: craftSuite.cameraStager,
    juiceController: craftSuite.juice,
  });

  function buildRuntimeDocument(seed: number): RuntimeGameDocument {
    return {
      schemaVersion: 1,
      projectId: `clockwork-pilot-${PRESET.presetId}`,
      seed,
      artRecipeId: activeArtRecipe.family,
      cameraEntityId: "main-camera",
      paramValues: {
        detentSteps: PRESET.detentSteps,
        cascadeCooldownTicks: tuning.cascadeCooldownTicks,
        jamPenaltyEnabled: tuning.jamPenaltyEnabled,
        hintGlowEnabled: tuning.hintGlowEnabled,
        moveBudget: PRESET.moveBudget,
        allowUndoRecovery: tuning.allowUndoRecovery,
        parMoves: PRESET.parMoves,
      },
      inputActions: {
        schemaVersion: 1,
        actions: [
          { actionId: "select_prev", label: "选择上一齿轮", kind: "trigger", bindings: { keyboard: ["ArrowLeft", "KeyA"] } },
          { actionId: "select_next", label: "选择下一齿轮", kind: "trigger", bindings: { keyboard: ["ArrowRight", "KeyD"] } },
          { actionId: "actuate_primary", label: "拨动选中齿轮", kind: "trigger", bufferTicks: 2, bindings: { keyboard: ["Space", "Enter"] } },
          { actionId: "actuate:gear-a", label: "拨动齿轮 A", kind: "trigger", bufferTicks: 2, bindings: { keyboard: ["Digit1"], touch: ["gear-a"] } },
          { actionId: "actuate:gear-b", label: "拨动齿轮 B", kind: "trigger", bufferTicks: 2, bindings: { keyboard: ["Digit2"], touch: ["gear-b"] } },
          { actionId: "undo_move", label: "撤回一步", kind: "trigger", bindings: { keyboard: ["KeyZ", "Backspace"], touch: ["undo"] } },
        ],
      },
    };
  }

  session.load(buildRuntimeDocument(currentSeed), [mechCap.module, turnCtrl]);

  // --- Procedural Workbench & Preset-Specific Hero Case ---
  const dioramaRoot = new THREE.Group();
  scene.add(dioramaRoot);

  // Separate hero assembly (case + interlocking gears) from wide tabletop desk so scene-audit hero bounds stay crisp
  const heroAssembly = new THREE.Group();
  heroAssembly.name = "clockwork-hero";
  dioramaRoot.add(heroAssembly);

  // Warm horologist desk surface beneath diorama (textured procedural oak finish)
  const deskMat = craftSuite.caseMaterial.material.clone();
  deskMat.color.set("#b8a388");
  deskMat.roughness = 0.82;
  deskMat.metalness = 0.04;
  const deskMesh = new THREE.Mesh(new THREE.CylinderGeometry(8.5, 8.8, 0.36, 48), deskMat);
  deskMesh.position.set(0, -0.42, 0);
  deskMesh.receiveShadow = true;
  dioramaRoot.add(deskMesh);

  // Case body group (editable `case-body`)
  const caseBodyGroup = new THREE.Group();
  caseBodyGroup.name = "case-body";
  heroAssembly.add(caseBodyGroup);

  const caseMaterial = craftSuite.caseMaterial.material.clone();
  caseMaterial.color.set(PRESET.defaultColors.caseBody);
  caseMaterial.roughness = 0.56;
  caseMaterial.metalness = 0.14;

  const trimBrassMaterial = craftSuite.brassMaterial.material.clone();
  trimBrassMaterial.color.set("#b9893d");
  trimBrassMaterial.roughness = 0.34;
  trimBrassMaterial.metalness = 0.78;

  const feltBedMat = new THREE.MeshStandardMaterial({
    color: PRESET.caseVariant === "puzzle-box" ? "#1e4238" : "#2f2421",
    roughness: 0.88,
    metalness: 0.04,
  });

  // Base plinth & mechanism recess
  const plinth = new THREE.Mesh(new THREE.BoxGeometry(5.15, 0.52, 2.7), caseMaterial);
  plinth.position.set(0, -0.02, 0.04);
  plinth.castShadow = true;
  plinth.receiveShadow = true;
  caseBodyGroup.add(plinth);

  const feltBed = new THREE.Mesh(new THREE.BoxGeometry(4.65, 0.08, 2.2), feltBedMat);
  feltBed.position.set(0, 0.24, 0.06);
  feltBed.receiveShadow = true;
  caseBodyGroup.add(feltBed);

  // Brass corner brackets
  for (const sx of [-1, 1]) {
    for (const sz of [-1, 1]) {
      const bracket = new THREE.Mesh(new THREE.BoxGeometry(0.28, 0.56, 0.28), trimBrassMaterial);
      bracket.position.set(sx * 2.52, -0.01, 0.04 + sz * 1.28);
      bracket.castShadow = true;
      caseBodyGroup.add(bracket);
    }
  }

  let puzzleLidPivot: THREE.Group | null = null;
  let puzzleCoreGlow: THREE.MeshStandardMaterial | null = null;
  let clockHourHand: THREE.Mesh | null = null;
  let clockMinuteHand: THREE.Mesh | null = null;
  let clockPendulumPivot: THREE.Group | null = null;
  let clockFaceTex: THREE.CanvasTexture | null = null;

  if (PRESET.caseVariant === "puzzle-box") {
    // Puzzle Box: dovetail walnut collar, front brass keyhole, hinged lid with inner emerald treasury core
    const backRail = new THREE.Mesh(new THREE.BoxGeometry(5.05, 0.44, 0.32), caseMaterial);
    backRail.position.set(0, 0.34, -1.16);
    backRail.castShadow = true;
    caseBodyGroup.add(backRail);

    const keyholePlate = new THREE.Mesh(new THREE.BoxGeometry(0.62, 0.26, 0.08), trimBrassMaterial);
    keyholePlate.position.set(0, 0.02, 1.4);
    caseBodyGroup.add(keyholePlate);

    puzzleCoreGlow = new THREE.MeshStandardMaterial({
      color: "#2a9d8f",
      emissive: "#1b7a6f",
      emissiveIntensity: 0.35,
      roughness: 0.22,
      metalness: 0.4,
    });
    const innerGem = new THREE.Mesh(new THREE.OctahedronGeometry(0.24, 0), puzzleCoreGlow);
    innerGem.position.set(0, 0.48, -0.82);
    caseBodyGroup.add(innerGem);

    puzzleLidPivot = new THREE.Group();
    puzzleLidPivot.position.set(0, 0.56, -1.24);
    const lidPanel = new THREE.Mesh(new THREE.BoxGeometry(4.92, 0.14, 0.92), caseMaterial);
    lidPanel.position.set(0, 0.07, 0.42);
    lidPanel.castShadow = true;
    puzzleLidPivot.add(lidPanel);

    const lidCrest = new THREE.Mesh(new THREE.BoxGeometry(1.4, 0.05, 0.32), trimBrassMaterial);
    lidCrest.position.set(0, 0.16, 0.44);
    puzzleLidPivot.add(lidCrest);
    caseBodyGroup.add(puzzleLidPivot);
  } else {
    // Brass Clock: cathedral mahogany arch housing, Roman-numeral dial, animated brass hands & pendulum
    const archBack = new THREE.Mesh(new THREE.BoxGeometry(3.15, 2.2, 0.54), caseMaterial);
    archBack.position.set(0, 1.12, -1.02);
    archBack.castShadow = true;
    archBack.receiveShadow = true;
    caseBodyGroup.add(archBack);

    const archCrown = new THREE.Mesh(new THREE.CylinderGeometry(1.58, 1.58, 0.54, 32), caseMaterial);
    archCrown.rotation.x = Math.PI / 2;
    archCrown.position.set(0, 2.2, -1.02);
    archCrown.castShadow = true;
    caseBodyGroup.add(archCrown);

    for (const sx of [-1.52, 1.52]) {
      const pillar = new THREE.Mesh(new THREE.CylinderGeometry(0.11, 0.13, 2.1, 16), trimBrassMaterial);
      pillar.position.set(sx, 1.18, -0.76);
      pillar.castShadow = true;
      caseBodyGroup.add(pillar);
    }

    const bezel = new THREE.Mesh(new THREE.TorusGeometry(0.92, 0.08, 16, 40), trimBrassMaterial);
    bezel.position.set(0, 2.02, -0.72);
    caseBodyGroup.add(bezel);

    clockFaceTex = createClockFaceTexture();
    const dialFace = new THREE.Mesh(
      new THREE.CircleGeometry(0.88, 36),
      new THREE.MeshStandardMaterial({ map: clockFaceTex, roughness: 0.45, metalness: 0.05 }),
    );
    dialFace.position.set(0, 2.02, -0.72);
    caseBodyGroup.add(dialFace);

    const handMat = new THREE.MeshStandardMaterial({ color: "#21160e", roughness: 0.3, metalness: 0.72 });
    clockHourHand = new THREE.Mesh(new THREE.BoxGeometry(0.06, 0.46, 0.03), handMat);
    clockHourHand.geometry.translate(0, 0.18, 0);
    clockHourHand.position.set(0, 2.02, -0.69);
    caseBodyGroup.add(clockHourHand);

    clockMinuteHand = new THREE.Mesh(new THREE.BoxGeometry(0.04, 0.66, 0.03), handMat);
    clockMinuteHand.geometry.translate(0, 0.27, 0);
    clockMinuteHand.position.set(0, 2.02, -0.68);
    caseBodyGroup.add(clockMinuteHand);

    clockPendulumPivot = new THREE.Group();
    clockPendulumPivot.position.set(0, 1.24, -0.72);
    const rod = new THREE.Mesh(new THREE.CylinderGeometry(0.025, 0.025, 0.62, 10), trimBrassMaterial);
    rod.position.set(0, -0.31, 0);
    clockPendulumPivot.add(rod);
    const bob = new THREE.Mesh(new THREE.CylinderGeometry(0.18, 0.18, 0.06, 24), trimBrassMaterial);
    bob.rotation.x = Math.PI / 2;
    bob.position.set(0, -0.64, 0);
    clockPendulumPivot.add(bob);
    caseBodyGroup.add(clockPendulumPivot);
  }

  // Coupling shafts & escapement latch bar
  const shaftMat = new THREE.MeshStandardMaterial({ color: "#8c6d3b", roughness: 0.38, metalness: 0.75 });
  const shaftAB = new THREE.Mesh(new THREE.BoxGeometry(1.42, 0.07, 0.12), shaftMat);
  shaftAB.position.set(-0.72, 0.33, 0.04);
  heroAssembly.add(shaftAB);

  const latchBar = new THREE.Mesh(new THREE.BoxGeometry(1.4, 0.08, 0.12), shaftMat);
  latchBar.position.set(0.76, 0.34, 0.04);
  heroAssembly.add(latchBar);

  // --- Procedural Interlocking Brass Gears & Lock ---
  const gearRigs = new Map<string, GearVisualRig>();
  const clickableTargets: Array<{ mesh: THREE.Object3D; nodeId: string }> = [];

  const gearGeoLarge = createCogGeometry(0.68, 12, 0.18);
  const gearGeoMid = createCogGeometry(0.64, 12, 0.18);
  const lockGeo = createCogGeometry(0.56, 8, 0.2);

  for (const node of PRESET.nodes) {
    const isLock = node.kind === "lock";
    const defaultHex =
      node.id === "gear-a"
        ? PRESET.defaultColors.gearA
        : node.id === "gear-b"
          ? PRESET.defaultColors.gearB
          : PRESET.defaultColors.lockL;
    const defaultRoughness = node.id === "gear-a" ? 0.28 : node.id === "gear-b" ? 0.32 : 0.24;

    const root = new THREE.Group();
    root.name = node.id;
    const pos = node.pos3D ?? [0, 0.42, 0];
    root.position.set(pos[0], pos[1], pos[2]);

    // Fixed dial base ring + 4 detent notches + glowing emerald target pip
    const dialPlate = new THREE.Mesh(
      new THREE.CylinderGeometry(isLock ? 0.72 : 0.84, isLock ? 0.75 : 0.88, 0.05, 32),
      new THREE.MeshStandardMaterial({ color: "#2d231c", roughness: 0.72, metalness: 0.22 }),
    );
    dialPlate.position.set(0, -0.14, 0);
    dialPlate.receiveShadow = true;
    root.add(dialPlate);

    const detents = node.detentCount ?? PRESET.detentSteps;
    for (let s = 0; s < detents; s += 1) {
      const pipAngle = (s / detents) * Math.PI * 2;
      const isTarget = s === node.targetStep % detents;
      const pipMat = new THREE.MeshStandardMaterial({
        color: isTarget ? "#38c6b2" : "#9c8767",
        emissive: isTarget ? "#1d8c7d" : "#000000",
        emissiveIntensity: isTarget ? 0.85 : 0,
        roughness: 0.3,
        metalness: 0.35,
      });
      const pip = new THREE.Mesh(
        new THREE.CylinderGeometry(isTarget ? 0.08 : 0.045, isTarget ? 0.08 : 0.045, 0.06, 14),
        pipMat,
      );
      const ringRadius = isLock ? 0.62 : 0.74;
      pip.position.set(Math.sin(pipAngle) * ringRadius, -0.1, Math.cos(pipAngle) * ringRadius);
      root.add(pip);
    }

    // Separate halo ring for alignment / jam / selection cues (never overwrites user-edited gear color!)
    const haloMaterial = new THREE.MeshStandardMaterial({
      color: "#d4a24c",
      emissive: "#d4a24c",
      emissiveIntensity: 0.2,
      roughness: 0.3,
      metalness: 0.3,
    });
    const haloMesh = new THREE.Mesh(
      new THREE.TorusGeometry(isLock ? 0.71 : 0.83, 0.032, 12, 36),
      haloMaterial,
    );
    haloMesh.rotation.x = Math.PI / 2;
    haloMesh.position.set(0, -0.1, 0);
    root.add(haloMesh);

    // Rotor assembly (rotates to detent step angle)
    const rotor = new THREE.Group();
    root.add(rotor);

    const baseTemplateMat = isLock
      ? craftSuite.enamelAccentMaterial.material
      : craftSuite.brassMaterial.material;
    const brassMaterial = baseTemplateMat.clone();
    brassMaterial.color.set(defaultHex);
    brassMaterial.roughness = defaultRoughness;
    brassMaterial.metalness = isLock ? 0.42 : 0.78;

    const cogGeo = node.id === "gear-a" ? gearGeoLarge : node.id === "gear-b" ? gearGeoMid : lockGeo;
    const cogMesh = new THREE.Mesh(cogGeo, brassMaterial);
    cogMesh.castShadow = true;
    cogMesh.receiveShadow = true;
    rotor.add(cogMesh);

    // Spokes & center axle boss
    for (let k = 0; k < 2; k += 1) {
      const spoke = new THREE.Mesh(
        new THREE.BoxGeometry(isLock ? 0.68 : 0.84, 0.09, 0.1),
        brassMaterial,
      );
      spoke.rotation.y = (k * Math.PI) / 2;
      spoke.castShadow = true;
      rotor.add(spoke);
    }
    const hub = new THREE.Mesh(new THREE.CylinderGeometry(0.16, 0.19, 0.28, 20), brassMaterial);
    hub.position.set(0, 0.04, 0);
    hub.castShadow = true;
    rotor.add(hub);

    // High-contrast pointer needle + asymmetric inlaid enamel counterweight sector so every 90° turn reads clearly
    const pointerMaterial = new THREE.MeshStandardMaterial({
      color: "#fff8e8",
      emissive: "#b3873a",
      emissiveIntensity: 0.35,
      roughness: 0.22,
      metalness: 0.25,
    });
    const pointer = new THREE.Mesh(
      new THREE.BoxGeometry(0.18, 0.11, isLock ? 0.56 : 0.66),
      pointerMaterial,
    );
    pointer.position.set(0, 0.13, isLock ? 0.24 : 0.28);
    pointer.castShadow = true;
    rotor.add(pointer);

    const jewelTip = new THREE.Mesh(
      new THREE.CylinderGeometry(0.11, 0.12, 0.12, 16),
      new THREE.MeshStandardMaterial({
        color: isLock ? "#2ec4b6" : "#c83e37",
        emissive: isLock ? "#157a6e" : "#7d1d18",
        emissiveIntensity: 0.45,
        roughness: 0.2,
        metalness: 0.3,
      }),
    );
    jewelTip.position.set(0, 0.14, isLock ? 0.44 : 0.54);
    jewelTip.castShadow = true;
    rotor.add(jewelTip);

    const sectorPlate = new THREE.Mesh(
      new THREE.CylinderGeometry(isLock ? 0.42 : 0.52, isLock ? 0.42 : 0.52, 0.07, 16, 1, false, -0.55, 1.1),
      new THREE.MeshStandardMaterial({
        color: "#22303c",
        roughness: 0.34,
        metalness: 0.48,
      }),
    );
    sectorPlate.position.set(0, 0.11, 0);
    sectorPlate.castShadow = true;
    rotor.add(sectorPlate);

    const initialAngleRad = (node.initialStep / detents) * Math.PI * 2;
    rotor.rotation.y = initialAngleRad;

    heroAssembly.add(root);

    const clickableMeshes: THREE.Object3D[] = [cogMesh, hub, pointer, jewelTip, sectorPlate];
    if (node.id === "gear-a" || node.id === "gear-b") {
      for (const mesh of clickableMeshes) clickableTargets.push({ mesh, nodeId: node.id });
    }

    gearRigs.set(node.id, {
      nodeId: node.id,
      root,
      rotor,
      brassMaterial,
      haloMaterial,
      pointerMaterial,
      clickableMeshes,
      currentAngleRad: initialAngleRad,
    });
  }

  // --- Editable Entity Registry (hydrated from embedded `#pm-editable-document` or `src/editable-document.json`) ---
  const baseEditableDoc =
    embeddedDoc && Array.isArray(embeddedDoc.entities) && embeddedDoc.entities.length > 0
      ? embeddedDoc
      : editableDocData;

  const entityMap = new Map<string, ManagedEntityRecord>();
  const rawEntities = Array.isArray(editableDocData.entities) ? editableDocData.entities : [];
  for (const raw of rawEntities) {
    const entityId = raw.entityId;
    const gearRig = gearRigs.get(entityId);
    const object3D = gearRig ? gearRig.root : entityId === "case-body" ? caseBodyGroup : undefined;
    const primaryMaterials = gearRig
      ? [gearRig.brassMaterial]
      : entityId === "case-body"
        ? [caseMaterial]
        : undefined;
    const editableProps = (raw.editableProps ?? []) as StageEditablePropSpec[];
    const initialProps: Record<string, StageEditablePropValue> = {};
    const mergePropRecord = (source: Readonly<Record<string, unknown>> | undefined) => {
      if (!source) return;
      for (const [key, value] of Object.entries(source)) {
        if (typeof value === "string" || typeof value === "boolean" || (typeof value === "number" && Number.isFinite(value))) {
          initialProps[key] = value;
        }
      }
    };
    mergePropRecord(raw.props);
    mergePropRecord(initialOverrides.get(entityId));
    const rec: ManagedEntityRecord = {
      entityId,
      label: raw.label,
      kind: raw.kind,
      aliases: raw.aliases ?? [],
      tuningKeys: raw.tuningKeys ?? [],
      editableProps,
      ...(object3D ? { object3D } : {}),
      ...(primaryMaterials ? { primaryMaterials } : {}),
      props: initialProps,
    };
    entityMap.set(entityId, rec);
  }

  function applyEntityPropsDirect(
    rec: ManagedEntityRecord,
    patch: Readonly<Record<string, RuntimeEditablePropValue>>,
  ): string[] {
    if (rec.entityId === "main-camera") {
      const applied: string[] = [];
      if (typeof patch.zoom === "number" && Number.isFinite(patch.zoom)) {
        cameraZoom = clamp(patch.zoom, 0.65, 1.75);
        rec.props.zoom = cameraZoom;
        camera.zoom = cameraZoom;
        camera.updateProjectionMatrix();
        applied.push("zoom");
      }
      return applied;
    }

    const applied: string[] = [];
    if (rec.object3D && typeof patch.scale === "number" && Number.isFinite(patch.scale)) {
      rec.object3D.scale.setScalar(patch.scale);
      rec.object3D.updateMatrixWorld(true);
      rec.props.scale = patch.scale;
      applied.push("scale");
    }
    if (rec.primaryMaterials && rec.primaryMaterials.length > 0) {
      if (typeof patch.color === "string") {
        for (const mat of rec.primaryMaterials) {
          mat.color.set(patch.color);
          mat.needsUpdate = true;
        }
        rec.props.color = patch.color.toLowerCase();
        applied.push("color");
      }
      if (typeof patch.roughness === "number" && Number.isFinite(patch.roughness)) {
        for (const mat of rec.primaryMaterials) {
          mat.roughness = clamp(patch.roughness, 0.08, 0.96);
          mat.needsUpdate = true;
        }
        rec.props.roughness = clamp(patch.roughness, 0.08, 0.96);
        applied.push("roughness");
      }
    } else if (rec.object3D) {
      const fallback = applyObject3dEditablePatch(rec.object3D, patch);
      for (const k of fallback) {
        rec.props[k] = patch[k] ?? null;
        applied.push(k);
      }
    }
    return applied;
  }

  // Hydrate persisted editable-document properties on cold boot BEFORE first frame!
  for (const rec of entityMap.values()) {
    const override = initialOverrides.get(rec.entityId);
    const seedPatch = { ...rec.props, ...(override ?? {}) };
    if (Object.keys(seedPatch).length > 0) {
      const sanitized = sanitizeRuntimePropPatch(
        seedPatch,
        rec.editableProps as readonly RuntimeEditablePropSpec[],
      );
      if (Object.keys(sanitized.clean).length > 0) {
        applyEntityPropsDirect(rec, sanitized.clean);
      }
    }
  }

  // --- Audio Helpers ---
  function syncAudioTapGain(): void {
    if (!audioTapGain) return;
    const targetGain = muted ? 0 : 1;
    if (ownedAudioCtx && Number.isFinite(ownedAudioCtx.currentTime)) {
      const t = ownedAudioCtx.currentTime;
      audioTapGain.gain.cancelScheduledValues(t);
      audioTapGain.gain.setValueAtTime(targetGain, t);
    }
    audioTapGain.gain.value = targetGain;
  }

  function setMuted(nextMuted: boolean): void {
    muted = Boolean(nextMuted);
    craftSuite.juice.setMuted(muted);
    syncAudioTapGain();
    btnMute.setAttribute("aria-pressed", String(muted));
    btnMute.textContent = muted ? "×" : "♪";
  }
  setMuted(muted);

  function unlockAudioFromTrustedInput(ev?: Event): void {
    if (ev && ev.isTrusted === false) return;
    craftSuite.juice.unlockAudio();
    if (ownedAudioCtx && ownedAudioCtx.state === "suspended") {
      void ownedAudioCtx.resume().catch(() => {});
    }
  }

  function readAudioTelemetry() {
    const stats = craftSuite.juice.synth.getStats();
    const state = ownedAudioCtx ? ownedAudioCtx.state : "unavailable";
    let peak = 0;
    if (!muted && state === "running" && audioAnalyser) {
      audioAnalyser.getFloatTimeDomainData(audioSampleBuffer);
      for (let i = 0; i < audioSampleBuffer.length; i += 1) {
        const a = Math.abs(audioSampleBuffer[i]!);
        if (a > peak) peak = a;
      }
    }
    return {
      audioContextState: state,
      audioUnlocked: state === "running",
      audioMuted: muted,
      audioCueCount: stats.cueCount,
      audioOutputPeak: Number(clamp(peak, 0, 2).toFixed(6)),
    };
  }

  // --- Simulation State Helpers ---
  function getMechState(): MechanismGraphState {
    return session.getModuleState<MechanismGraphState>(mechCap.module.contract.id)!;
  }

  function getTurnState(): TurnOrTickPuzzleState {
    return session.getModuleState<TurnOrTickPuzzleState>(turnCtrl.contract.id)!;
  }

  const pendingActions: RuntimeInputActionFrameEvent[] = [];

  function queueAction(actionId: string): void {
    if (phase !== "playing") return;
    pendingActions.push({
      tick: simTick + 1,
      actionId,
      pressed: true,
      value: 1,
    });
  }

  function syncCameraToViewport(): void {
    const pose = craftSuite.cameraStager.evaluatePose();
    craftSuite.cameraStager.applyToCamera(camera, pose);
    if (camera.zoom !== cameraZoom) {
      camera.zoom = cameraZoom;
      camera.updateProjectionMatrix();
    }
  }

  function applyVisualPresentation(immediateSnap: boolean, animDt: number): void {
    const mech = getMechState();
    const turn = getTurnState();
    const projections = projectMechanism3DTransforms(PRESET.nodes, mech, tuning.hintGlowEnabled);
    const byId = new Map(projections.map((p) => [p.nodeId, p]));

    const snapMotion = immediateSnap || isReducedMotion();
    const blend = snapMotion ? 1 : Math.min(1, animDt * 18);

    for (const node of PRESET.nodes) {
      const rig = gearRigs.get(node.id);
      const proj = byId.get(node.id);
      if (!rig || !proj) continue;
      if (snapMotion) {
        rig.currentAngleRad = proj.rotationRad;
      } else {
        // Shortest-arc angular interpolation with crisp detent feel
        let diff = proj.rotationRad - rig.currentAngleRad;
        while (diff > Math.PI) diff -= Math.PI * 2;
        while (diff < -Math.PI) diff += Math.PI * 2;
        rig.currentAngleRad += diff * blend;
      }
      rig.rotor.rotation.y = rig.currentAngleRad;

      // Halo feedback color (jammed = red, aligned = jade, selected = warm gold, idle = muted bronze)
      if (proj.jammed) {
        rig.haloMaterial.color.set("#e04f47");
        rig.haloMaterial.emissive.set("#c92a2a");
        rig.haloMaterial.emissiveIntensity = 0.95;
        rig.pointerMaterial.emissive.set("#c92a2a");
        rig.pointerMaterial.emissiveIntensity = 0.65;
      } else if (proj.aligned) {
        rig.haloMaterial.color.set("#2ec4b6");
        rig.haloMaterial.emissive.set("#1a9387");
        rig.haloMaterial.emissiveIntensity = tuning.hintGlowEnabled ? 0.72 : 0.2;
        rig.pointerMaterial.emissive.set("#2ec4b6");
        rig.pointerMaterial.emissiveIntensity = 0.45;
      } else if (proj.selected && phase === "playing") {
        rig.haloMaterial.color.set("#f2c86b");
        rig.haloMaterial.emissive.set("#c69749");
        rig.haloMaterial.emissiveIntensity = tuning.hintGlowEnabled ? 0.48 : 0.14;
        rig.pointerMaterial.emissive.set("#8a6d3b");
        rig.pointerMaterial.emissiveIntensity = 0.25;
      } else {
        rig.haloMaterial.color.set("#6b563a");
        rig.haloMaterial.emissive.set("#000000");
        rig.haloMaterial.emissiveIntensity = 0;
        rig.pointerMaterial.emissive.set("#40311d");
        rig.pointerMaterial.emissiveIntensity = 0.12;
      }
    }

    // Lock latch bar physically slides when Lock L is aligned
    const lockStep = mech.steps["lock-l"] ?? 0;
    latchBar.position.x = lockStep === 1 ? 0.94 : 0.76;

    // Preset-specific victory payoff animations
    const targetSolved = turn.outcome === "cleared" ? 1 : 0;
    if (snapMotion) {
      lidOpenProgress = targetSolved;
      clockRepairProgress = targetSolved;
      pendulumPhase = 0;
    } else {
      lidOpenProgress += (targetSolved - lidOpenProgress) * Math.min(1, animDt * 5.2);
      clockRepairProgress += (targetSolved - clockRepairProgress) * Math.min(1, animDt * 5.2);
      if (targetSolved > 0.5) {
        pendulumPhase += animDt * 3.6;
      }
    }

    if (puzzleLidPivot) {
      puzzleLidPivot.rotation.x = -1.16 * lidOpenProgress;
    }
    if (puzzleCoreGlow) {
      puzzleCoreGlow.emissiveIntensity = 0.3 + lidOpenProgress * 1.1;
    }
    if (clockHourHand && clockMinuteHand) {
      // Unsolved: hands crooked (~4:20); solved: smoothly align upright to 12:00!
      clockHourHand.rotation.z = -2.15 * (1 - clockRepairProgress);
      clockMinuteHand.rotation.z = 1.9 * (1 - clockRepairProgress);
    }
    if (clockPendulumPivot) {
      clockPendulumPivot.rotation.z =
        clockRepairProgress > 0.2 ? Math.sin(pendulumPhase) * 0.28 * clockRepairProgress : -0.18;
    }

    craftSuite.skyBackdrop?.update(camera.position);
  }

  function syncHud(): void {
    const mech = getMechState();
    const turn = getTurnState();
    if (shellEl.dataset.phase !== phase) shellEl.dataset.phase = phase;

    const menuHidden = phase !== "menu";
    updateHidden(menuEl, menuHidden);
    updateHidden(dialReadoutEl, !menuHidden);
    const playControlsHidden = phase !== "playing";
    updateHidden(btnHudRestart, playControlsHidden);
    updateHidden(controlBarEl, playControlsHidden);
    updateHidden(resultEl, phase !== "cleared" && phase !== "failed");

    updateText(hudMovesEl, `${turn.movesUsed}/${turn.moveBudget}`);
    const stepA = mech.steps["gear-a"] ?? 0;
    const stepB = mech.steps["gear-b"] ?? 0;
    const stepL = mech.steps["lock-l"] ?? 0;
    updateText(hudStepsEl, `${stepA}·${stepB}·${stepL}`);

    const onCooldown = mech.cooldownTicksRemaining > 0;
    btnGearA.classList.toggle("is-cooldown", onCooldown);
    btnGearB.classList.toggle("is-cooldown", onCooldown);
    btnUndo.classList.toggle("is-urgent", mech.jammed);
    const undoDisabled = String(mech.undoHistory.length === 0);
    if (btnUndo.getAttribute("aria-disabled") !== undoDisabled) btnUndo.setAttribute("aria-disabled", undoDisabled);

    if (phase === "playing" && mech.jammed) {
      updateHidden(statusBannerEl, false);
      statusBannerEl.className = "status-banner is-jammed";
      updateText(statusTextEl, PRESET.jammedBanner);
    } else if (phase === "playing" && mech.recoveryCount > 0 && mech.moveCount > 0 && !mech.jammed) {
      updateHidden(statusBannerEl, false);
      statusBannerEl.className = "status-banner";
      updateText(statusTextEl, `已撤回解除卡死 · 剩余 ${turn.movesRemaining} 步，对齐目标 (${targetSummary})`);
    } else if (phase === "cleared") {
      updateHidden(statusBannerEl, false);
      statusBannerEl.className = "status-banner is-cleared";
      updateText(statusTextEl, `${PRESET.solvedHeadline} · 用步 ${turn.movesUsed}/${turn.moveBudget}`);
      updateText(resultTitleEl, PRESET.solvedHeadline);
      updateText(resultDetailEl, `${PRESET.solvedDetail}（${turn.movesUsed} 步 · ${"★".repeat(turn.starsEarned)}）`);
    } else if (phase === "failed") {
      updateHidden(statusBannerEl, true);
      updateText(resultTitleEl, PRESET.failedHeadline);
      updateText(resultDetailEl, PRESET.failedDetail);
    } else {
      updateHidden(statusBannerEl, true);
    }
  }

  function stepSimulationOnce(extraActions?: readonly RuntimeInputActionFrameEvent[]): void {
    if (phase !== "playing") return;
    const actionsForTick = pendingActions.splice(0, pendingActions.length);
    if (extraActions && extraActions.length > 0) {
      for (const act of extraActions) {
        actionsForTick.push({ ...act, tick: simTick + 1 });
      }
    }

    const stepResult = session.step(actionsForTick, FIXED_DT);
    simTick += 1;

    for (const ev of stepResult.events) {
      recentEvents.push(ev.kind);
      if (recentEvents.length > 24) recentEvents.shift();
    }

    craftSuite.cameraStager.step(FIXED_DT);
    craftSuite.juice.update(FIXED_DT);
    session.present(1);

    const turn = getTurnState();
    if (turn.outcome === "cleared") {
      phase = "cleared";
      recentEvents.push("run_clear");
      if (recentEvents.length > 24) recentEvents.shift();
    } else if (turn.outcome === "failed") {
      phase = "failed";
      recentEvents.push("run_fail");
      if (recentEvents.length > 24) recentEvents.shift();
    }

    syncCameraToViewport();
    applyVisualPresentation(false, FIXED_DT);
    syncHud();
    samplePlaytestSimulationTick();
  }

  function resetRun(
    startArg?: number | { seed?: number; sceneId?: string },
    autoPlay = true,
  ): void {
    if (typeof startArg === "number" && Number.isSafeInteger(startArg) && startArg >= 0) {
      currentSeed = startArg;
    } else if (startArg && typeof startArg === "object") {
      if (typeof startArg.seed === "number" && Number.isSafeInteger(startArg.seed) && startArg.seed >= 0) {
        currentSeed = startArg.seed;
      }
      if (typeof startArg.sceneId === "string" && startArg.sceneId.trim()) {
        currentSceneId = startArg.sceneId.trim();
      }
    }

    pendingActions.length = 0;
    simTick = 0;
    accumulator = 0;
    recentEvents = [];
    phase = autoPlay ? "playing" : "menu";

    craftSuite.juice.reset(currentSeed);
    craftSuite.juice.synth.setVolume(CLOCKWORK_SYNTH_VOLUME);
    craftSuite.juice.setMuted(muted);
    syncAudioTapGain();
    craftSuite.cameraStager.setShot(autoPlay ? "core_action" : "opening", { immediate: true });
    session.load(buildRuntimeDocument(currentSeed), [mechCap.module, turnCtrl]);
    session.present(1);

    syncCameraToViewport();
    applyVisualPresentation(true, 0);
    syncHud();
    renderer.render(scene, camera);
  }

  function applyTuningPatch(rawPatch: Readonly<Record<string, unknown>>): Record<string, number | boolean> {
    const sessionPatch: Record<string, number | boolean> = {};
    if (typeof rawPatch.cascadeCooldownTicks === "number" && Number.isFinite(rawPatch.cascadeCooldownTicks)) {
      const next = Math.round(clamp(rawPatch.cascadeCooldownTicks, 0, 12));
      tuning.cascadeCooldownTicks = next;
      sessionPatch.cascadeCooldownTicks = next;
    }
    if (typeof rawPatch.jamPenaltyEnabled === "boolean") {
      tuning.jamPenaltyEnabled = rawPatch.jamPenaltyEnabled;
      sessionPatch.jamPenaltyEnabled = rawPatch.jamPenaltyEnabled;
    }
    if (typeof rawPatch.hintGlowEnabled === "boolean") {
      tuning.hintGlowEnabled = rawPatch.hintGlowEnabled;
      sessionPatch.hintGlowEnabled = rawPatch.hintGlowEnabled;
    }
    if (typeof rawPatch.allowUndoRecovery === "boolean") {
      tuning.allowUndoRecovery = rawPatch.allowUndoRecovery;
      sessionPatch.allowUndoRecovery = rawPatch.allowUndoRecovery;
    }
    if (typeof rawPatch.reducedMotion === "boolean") {
      tuning.reducedMotion = rawPatch.reducedMotion;
      syncReducedMotion();
    }
    if (Object.keys(sessionPatch).length > 0) {
      session.applyEditCommand({
        operationId: `tune-${Date.now().toString(36)}`,
        projectSessionEpoch: 1,
        expectedDocumentRevision: session.getDocumentRevision(),
        target: { kind: "param" },
        patch: sessionPatch,
        applyPolicy: "live",
        source: "slider",
      });
    }
    applyVisualPresentation(false, FIXED_DT);
    renderer.render(scene, camera);
    return { ...tuning };
  }

  function buildSceneObjects(includeCamera: boolean): StageDirectEditObject[] {
    syncCameraToViewport();
    camera.updateMatrixWorld();
    const out: StageDirectEditObject[] = [];
    for (const rec of entityMap.values()) {
      if (!includeCamera && rec.kind === "camera") continue;
      const bounds = rec.object3D ? projectObjectBounds(camera, rec.object3D) : undefined;
      const worldPos = rec.object3D
        ? {
            x: Number(rec.object3D.position.x.toFixed(3)),
            y: Number(rec.object3D.position.y.toFixed(3)),
            z: Number(rec.object3D.position.z.toFixed(3)),
          }
        : undefined;
      out.push({
        objectId: rec.entityId,
        sceneId: currentSceneId,
        label: rec.label,
        kind: rec.kind,
        ...(bounds ? { screenBounds: bounds } : {}),
        ...(worldPos ? { worldPos } : {}),
        visible: rec.object3D ? rec.object3D.visible : true,
        pickable: rec.kind !== "camera",
        zIndex: rec.entityId === "case-body" ? 1 : 5,
        tuningKeys: [...rec.tuningKeys],
        editableProps: rec.editableProps.map((p) => ({ ...p })),
        props: { ...rec.props },
        aliases: [...rec.aliases],
      });
    }
    return out;
  }

  let appliedEntityRevision = 0;

  function applyEntityObjectPatch(
    objectId: string,
    rawPatch: Readonly<Record<string, unknown>>,
    meta?: { documentRevision?: number; operationId?: string; applyPolicy?: "live" | "next_restart" },
  ) {
    const rec = entityMap.get(objectId);
    const applyPolicy = meta?.applyPolicy ?? "live";
    if (!rec) {
      return {
        ok: false,
        objectId,
        appliedKeys: [] as string[],
        rejectedKeys: Object.keys(rawPatch ?? {}),
        props: {} as Record<string, StageEditablePropValue>,
        appliedRevision: appliedEntityRevision,
        applyPolicy,
        error: `Unknown entity "${objectId}"`,
        ack: {
          ok: false,
          ...(meta?.operationId ? { operationId: meta.operationId } : {}),
          appliedRevision: appliedEntityRevision,
          entityId: objectId,
          appliedProps: {} as Record<string, StageEditablePropValue>,
          applyPolicy,
          error: `Unknown entity "${objectId}"`,
        },
      };
    }

    const sanitized = sanitizeRuntimePropPatch(
      rawPatch,
      rec.editableProps as readonly RuntimeEditablePropSpec[],
    );
    if (sanitized.rejectedKeys.length > 0 || Object.keys(sanitized.clean).length === 0) {
      return {
        ok: false,
        objectId,
        appliedKeys: [] as string[],
        rejectedKeys: sanitized.rejectedKeys,
        props: { ...rec.props },
        appliedRevision: appliedEntityRevision,
        applyPolicy,
        error: `Invalid or undeclared prop(s) for "${objectId}": ${sanitized.rejectedKeys.join(", ") || "empty patch"}`,
        ack: {
          ok: false,
          ...(meta?.operationId ? { operationId: meta.operationId } : {}),
          appliedRevision: appliedEntityRevision,
          entityId: objectId,
          appliedProps: {} as Record<string, StageEditablePropValue>,
          applyPolicy,
          error: `Invalid or undeclared prop(s) for "${objectId}"`,
        },
      };
    }

    const appliedKeys = applyEntityPropsDirect(rec, sanitized.clean);
    if (typeof meta?.documentRevision === "number" && Number.isSafeInteger(meta.documentRevision)) {
      appliedEntityRevision = Math.max(appliedEntityRevision, meta.documentRevision);
    }
    syncCameraToViewport();
    renderer.render(scene, camera);

    const appliedProps: Record<string, StageEditablePropValue> = {};
    for (const k of appliedKeys) {
      appliedProps[k] = rec.props[k] ?? null;
    }

    return {
      ok: true,
      objectId,
      appliedKeys,
      rejectedKeys: [] as string[],
      props: { ...rec.props },
      appliedRevision: appliedEntityRevision,
      applyPolicy: sanitized.effectivePolicy,
      ...(meta?.operationId ? { operationId: meta.operationId } : {}),
      ack: {
        ok: true,
        ...(meta?.operationId ? { operationId: meta.operationId } : {}),
        appliedRevision: appliedEntityRevision,
        entityId: objectId,
        appliedProps,
        applyPolicy: sanitized.effectivePolicy,
      },
    };
  }

  function scoreForRun(solved: boolean, movesRemaining: number, alignedRatio: number): number {
    return solved ? 100 + movesRemaining * 25 : Math.round(alignedRatio * 60);
  }

  function getSnapshot() {
    const mech = getMechState();
    const turn = getTurnState();
    const audio = readAudioTelemetry();
    const gearAStep = mech.steps["gear-a"] ?? 0;
    const gearBStep = mech.steps["gear-b"] ?? 0;
    const lockLStep = mech.steps["lock-l"] ?? 0;
    const alignedRatio = mechCap.computeAlignedRatio(mech);

    return {
      schemaVersion: 1 as const,
      sceneId: currentSceneId,
      seed: currentSeed,
      phase,
      tick: simTick,
      metrics: {
        presetId: PRESET.presetId,
        puzzleOutcome: turn.outcome,
        gearAStep,
        gearBStep,
        lockLStep,
        movesUsed: turn.movesUsed,
        movesRemaining: turn.movesRemaining,
        moveBudget: turn.moveBudget,
        cooldownTicksRemaining: mech.cooldownTicksRemaining,
        jammed: mech.jammed,
        jamCount: mech.jamCount,
        undoCount: mech.undoCount,
        recoveryCount: mech.recoveryCount,
        solved: mech.solved,
        alignedRatio,
        starsEarned: turn.starsEarned,
        score: scoreForRun(mech.solved, turn.movesRemaining, alignedRatio),
        cameraZoom,
        rendererBackend: "webgl2",
        degraded: false,
        ...audio,
      },
      recentEvents: [...recentEvents],
      objects: buildSceneObjects(false).map((obj) => ({
        sceneId: obj.sceneId,
        objectId: obj.objectId,
        kind: obj.kind,
        label: obj.label,
        ...(obj.screenBounds ? { screenBounds: obj.screenBounds } : {}),
      })),
    };
  }

  // --- Stage Direct-Edit Bridge & Window Hook ---
  const tuningSpecs: StageTuningParamSpec[] = configData.specs.map((spec) => ({
    key: spec.key,
    type: spec.type as "number" | "boolean",
    ...("min" in spec && typeof spec.min === "number" ? { min: spec.min } : {}),
    ...("max" in spec && typeof spec.max === "number" ? { max: spec.max } : {}),
    ...("step" in spec && typeof spec.step === "number" ? { step: spec.step } : {}),
  }));

  const stageBridge = createStageDirectEditBridge({
    getObjects: () => buildSceneObjects(true),
    tuningSpecs,
    getTuning: () => ({ ...tuning }),
    initialEditableDocument: baseEditableDoc,
    onLiveTuningPatch: (patch) => applyTuningPatch(patch),
    onLiveObjectPatch: (objectId, patch, meta) => {
      const res = applyEntityObjectPatch(objectId, patch, {
        ...(meta.documentRevision !== undefined ? { documentRevision: meta.documentRevision } : {}),
        ...(meta.operationId ? { operationId: meta.operationId } : {}),
        applyPolicy: meta.applyPolicy,
      });
      return {
        ok: res.ok,
        appliedRevision: res.appliedRevision,
        applyPolicy: res.applyPolicy,
        props: res.props,
        ...(res.error ? { error: res.error } : {}),
      };
    },
    onRestart: (seed, autoPlay) => {
      resetRun(seed, autoPlay ?? true);
    },
    getStateSummary: () => {
      const mech = getMechState();
      const turn = getTurnState();
      return {
        sceneId: currentSceneId,
        seed: currentSeed,
        phase,
        tick: simTick,
        score: scoreForRun(mech.solved, turn.movesRemaining, mechCap.computeAlignedRatio(mech)),
        viewport: {
          cssWidth: renderer.domElement.clientWidth || window.innerWidth || 1280,
          cssHeight: renderer.domElement.clientHeight || window.innerHeight || 720,
          dpr: window.devicePixelRatio || 1,
        },
      };
    },
    isReady: () => true,
    clearInputs: () => {
      pendingActions.length = 0;
    },
    suspendAudio: () => {
      void ownedAudioCtx?.suspend().catch(() => {});
    },
  });
  const cleanupStageBridge = stageBridge.mountPreviewBridge();

  const pressmakeHook = {
    schemaVersion: 1 as const,
    isReady: () => true,
    getSnapshot,
    getState: getSnapshot,
    getProjectionObjects: () => buildSceneObjects(true),
    applyObjectPatch: applyEntityObjectPatch,
    applyConfigPatch: applyTuningPatch,
    setConfig: (next: Record<string, unknown>) =>
      applyTuningPatch(
        next.values && typeof next.values === "object"
          ? (next.values as Record<string, unknown>)
          : next,
      ),
    restart: (seed?: number | { seed?: number; sceneId?: string }, autoPlay = true) => {
      resetRun(seed, autoPlay);
      return getSnapshot();
    },
    start: (seed?: number | { seed?: number; sceneId?: string }) => {
      resetRun(seed, true);
      return getSnapshot();
    },
    reset: (seed?: number | { seed?: number; sceneId?: string }) => {
      resetRun(seed, false);
      return getSnapshot();
    },
    setStartConfig: (start: { seed?: number; sceneId?: string }) => {
      resetRun(start, false);
      return getSnapshot();
    },
    setSeed: (seed: number) => {
      resetRun(seed, phase === "playing");
      return getSnapshot();
    },
    setSceneId: (sceneId: string) => {
      resetRun({ sceneId }, phase === "playing");
      return getSnapshot();
    },
    setAutomaticStep: (enabled: boolean) => {
      automaticStep = Boolean(enabled);
      accumulator = 0;
    },
    step: (ticks = 1, actionId?: string) => {
      const count = Number.isFinite(ticks) ? clamp(Math.floor(ticks), 0, 600) : 0;
      for (let i = 0; i < count; i += 1) {
        if (i === 0 && typeof actionId === "string" && actionId.trim()) {
          stepSimulationOnce([{ tick: simTick + 1, actionId: actionId.trim(), pressed: true, value: 1 }]);
        } else {
          stepSimulationOnce();
        }
      }
      renderer.render(scene, camera);
      return getSnapshot();
    },
  };
  (window as unknown as { __PRESSMAKE__?: typeof pressmakeHook }).__PRESSMAKE__ = pressmakeHook;

  // --- Trusted Input Bindings (Keyboard, Mouse, Touch, Direct 3D Raycast) ---
  const inputBindings = new AbortController();
  const listenerOptions = { signal: inputBindings.signal };
  function syncReducedMotion(): void {
    const reduced = isReducedMotion();
    craftSuite.setReducedMotion(reduced);
    shellEl.setAttribute("data-reduced-motion", String(reduced));
  }
  motionPreference?.addEventListener("change", syncReducedMotion, listenerOptions);

  btnStart.addEventListener("click", (ev) => {
    unlockAudioFromTrustedInput(ev);
    resetRun(currentSeed, true);
  }, listenerOptions);

  btnRestart.addEventListener("click", (ev) => {
    unlockAudioFromTrustedInput(ev);
    resetRun(currentSeed, true);
  }, listenerOptions);

  btnHudRestart.addEventListener("click", (ev) => {
    unlockAudioFromTrustedInput(ev);
    resetRun(currentSeed, true);
  }, listenerOptions);

  btnMute.addEventListener("click", (ev) => {
    unlockAudioFromTrustedInput(ev);
    setMuted(!muted);
  }, listenerOptions);

  const bindActionButton = (button: HTMLButtonElement, actionId: string) => {
    let lastTouchMs = -Infinity;
    button.addEventListener("touchend", (ev) => {
      lastTouchMs = performance.now();
      unlockAudioFromTrustedInput(ev);
      ev.preventDefault();
      queueAction(actionId);
    }, listenerOptions);
    button.addEventListener("click", (ev) => {
      if (performance.now() - lastTouchMs < 350) return;
      unlockAudioFromTrustedInput(ev);
      queueAction(actionId);
    }, listenerOptions);
  };
  bindActionButton(btnGearA, "actuate:gear-a");
  bindActionButton(btnGearB, "actuate:gear-b");
  bindActionButton(btnUndo, "undo_move");

  // Direct 3D gear clicking / tapping on the WebGL canvas
  const raycaster = new THREE.Raycaster();
  const pointerNdc = new THREE.Vector2();
  renderer.domElement.addEventListener("pointerdown", (ev) => {
    unlockAudioFromTrustedInput(ev);
    if (phase !== "playing") return;
    const rect = renderer.domElement.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return;
    pointerNdc.x = ((ev.clientX - rect.left) / rect.width) * 2 - 1;
    pointerNdc.y = -((ev.clientY - rect.top) / rect.height) * 2 + 1;
    raycaster.setFromCamera(pointerNdc, camera);
    const hits = raycaster.intersectObjects(
      clickableTargets.map((item) => item.mesh),
      false,
    );
    if (hits.length === 0) return;
    const hitMesh = hits[0]!.object;
    const target = clickableTargets.find((item) => item.mesh === hitMesh);
    if (target) {
      queueAction(`actuate:${target.nodeId}`);
    }
  }, listenerOptions);

  window.addEventListener("keydown", (ev) => {
    if (ev.repeat) return;
    if (ev.target instanceof Element && (
      ev.target.closest("input, textarea, select, [contenteditable]") ||
      ((ev.code === "Space" || ev.code === "Enter") && ev.target.closest("button"))
    )) return;
    unlockAudioFromTrustedInput(ev);
    if (ev.code === "KeyM") {
      setMuted(!muted);
      return;
    }
    if (ev.code === "KeyR" && phase !== "menu") {
      ev.preventDefault();
      resetRun(currentSeed, true);
      return;
    }
    if (phase === "menu") {
      if (ev.code === "Enter" || ev.code === "Space") {
        ev.preventDefault();
        resetRun(currentSeed, true);
      }
      return;
    }
    if (phase !== "playing") return;

    if (ev.code === "Digit1" || ev.code === "Numpad1") {
      ev.preventDefault();
      queueAction("actuate:gear-a");
    } else if (ev.code === "Digit2" || ev.code === "Numpad2") {
      ev.preventDefault();
      queueAction("actuate:gear-b");
    } else if (ev.code === "KeyZ" || ev.code === "Backspace") {
      ev.preventDefault();
      queueAction("undo_move");
    } else if (ev.code === "ArrowLeft" || ev.code === "KeyA") {
      ev.preventDefault();
      queueAction("select_prev");
    } else if (ev.code === "ArrowRight" || ev.code === "KeyD") {
      ev.preventDefault();
      queueAction("select_next");
    } else if (ev.code === "Space" || ev.code === "Enter") {
      ev.preventDefault();
      queueAction("actuate_primary");
    }
  }, listenerOptions);

  function handleResize(): void {
    const w = Math.max(320, rootEl.clientWidth || window.innerWidth || 1280);
    const h = Math.max(240, rootEl.clientHeight || window.innerHeight || 720);
    renderer.setSize(w, h, false);
    craftSuite.setViewport(w, h);
    syncCameraToViewport();
    renderer.render(scene, camera);
  }
  window.addEventListener("resize", handleResize, listenerOptions);

  const detachSceneProbe = attachPressMakeSceneProbe({
    renderer,
    scene,
    camera,
    sunLight: keyLight,
    look: activeArtRecipe.family,
    getHeroObject: () => heroAssembly,
  });

  // Initial cold-boot frame on menu
  resetRun(currentSeed, false);
  btnStart.disabled = false;

  let rafId = 0;
  function animate(nowMs: number): void {
    rafId = requestAnimationFrame(animate);
    const rawDt = clamp((nowMs - lastFrameMs) / 1000, 0, 0.1);
    lastFrameMs = nowMs;

    if (phase === "playing" && automaticStep) {
      accumulator = Math.min(accumulator + rawDt, FIXED_DT * 5);
      while (accumulator >= FIXED_DT) {
        accumulator -= FIXED_DT;
        stepSimulationOnce();
        if (phase !== "playing") {
          accumulator = 0;
          break;
        }
      }
    } else if (phase !== "playing") {
      craftSuite.cameraStager.step(rawDt);
      craftSuite.juice.update(rawDt);
      syncCameraToViewport();
      applyVisualPresentation(false, rawDt);
    }

    renderer.render(scene, camera);
  }
  rafId = requestAnimationFrame(animate);

  const dispose = (ev: PageTransitionEvent) => {
    if (ev.persisted) return;
    window.removeEventListener("pagehide", dispose);
    inputBindings.abort();
    cancelAnimationFrame(rafId);
    detachSceneProbe();
    cleanupStageBridge();
    const hookHost = window as unknown as { __PRESSMAKE__?: typeof pressmakeHook };
    if (hookHost.__PRESSMAKE__ === pressmakeHook) delete hookHost.__PRESSMAKE__;
    for (const node of [audioTapGain, audioAnalyser]) {
      try {
        node?.disconnect();
      } catch {
        // Another output node may still need cleanup.
      }
    }
    audioTapGain = null;
    audioAnalyser = null;
    ownedAudioCtx = null;
    craftSuite.dispose();
    const geometries = new Set<THREE.BufferGeometry>([gearGeoLarge, gearGeoMid, lockGeo]);
    const materials = new Set<THREE.Material>();
    dioramaRoot.traverse((object) => {
      const mesh = object as THREE.Mesh;
      if (!mesh.isMesh) return;
      geometries.add(mesh.geometry);
      for (const material of Array.isArray(mesh.material) ? mesh.material : [mesh.material]) materials.add(material);
    });
    for (const geometry of geometries) geometry.dispose();
    for (const material of materials) material.dispose();
    clockFaceTex?.dispose();
    keyLight.shadow.dispose();
    renderer.dispose();
  };
  window.addEventListener("pagehide", dispose);
}

bootClockworkPilot();
