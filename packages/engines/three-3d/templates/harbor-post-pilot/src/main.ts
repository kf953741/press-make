import * as THREE from "three";
import { attachPressMakeSceneProbe, isSoftwareWebGlContext } from "@pressmake/three-runtime";
import { createReactiveWater } from "@pressmake/three-runtime/reactive-water";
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
  applyObject3dEditablePatch,
  extractInitialEntityOverrides,
  readInitialEditableDocument,
  sanitizeRuntimePropPatch,
  type RuntimeEditablePropSpec,
  type RuntimeEditablePropValue,
} from "@pressmake/three-runtime/editable-props";
import {
  applyStarterHudTheme,
  createStarterCameraStager,
  createStarterCraftStageMaterials,
  createStarterEventAudio,
  resolveStarterCraftQuality,
  resolveStarterHudStyle,
} from "@pressmake/three-runtime/craft";
import { coerceBoundArtRecipe, type BoundArtRecipe } from "@pressmake/three-runtime/look-spec-adapter";
import artRecipeData from "./art-recipe.json";
import configData from "./config.json";
import editableDocData from "./editable-document.json";
import designConstraintsData from "../design-constraints.json";
import {
  HARBOR_BUOY_GATES,
  HARBOR_FIXED_DT,
  HARBOR_HEADLAND,
  HARBOR_NAV_BOUNDS,
  HARBOR_START_PIER,
  HARBOR_TARGET_DOCK,
  HARBOR_TARGET_PIER,
  HARBOR_WATER_BOUNDS,
  createHarborRunState,
  harborWaterDepth,
  isHarborWet,
  stepHarborRun,
  type HarborControlInput,
  type HarborRunEvent,
  type HarborRunState,
} from "./harbor-run.js";

const GAME_TITLE =
  typeof designConstraintsData?.gameTitle === "string" && designConstraintsData.gameTitle.trim()
    ? designConstraintsData.gameTitle.trim()
    : "港湾送信";

type GamePhase = "menu" | "playing" | "cleared";
type ControlKey = "throttle" | "reverse" | "left" | "right";

interface TuningValues {
  boatTopSpeed: number;
  rudderTurnRate: number;
  chaseDistance: number;
  waterWaveStrength: number;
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

interface BuoyGateVisual {
  readonly id: "buoy-gate-1" | "buoy-gate-2";
  readonly root: THREE.Group;
  readonly bodyMaterials: THREE.MeshStandardMaterial[];
  readonly lampMaterials: THREE.MeshStandardMaterial[];
  readonly arrowMesh: THREE.Mesh;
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

function byId<T extends HTMLElement = HTMLElement>(id: string): T {
  const node = document.getElementById(id);
  if (!node) throw new Error(`Missing required DOM node #${id}`);
  return node as T;
}

function projectObjectBounds(
  camera: THREE.PerspectiveCamera,
  object: THREE.Object3D,
): StageNormalizedRect | undefined {
  camera.updateMatrixWorld();
  object.updateMatrixWorld(true);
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

function withChaseDistanceRecipe(base: BoundArtRecipe, chaseDistance: number): BoundArtRecipe {
  const d = clamp(chaseDistance, 6, 20);
  return {
    ...base,
    cameraComposition: {
      opening: {
        ...base.cameraComposition.opening,
        distance: Number(clamp(d + 1.5, 7, 22).toFixed(2)),
      },
      coreAction: {
        ...base.cameraComposition.coreAction,
        distance: Number(d.toFixed(2)),
      },
      climax: {
        ...base.cameraComposition.climax,
        distance: Number(clamp(d - 1.3, 5.5, 18).toFixed(2)),
      },
    },
  };
}

function createSkyDome(zenithHex: string, horizonHex: string): THREE.Mesh {
  const geo = new THREE.SphereGeometry(95, 24, 16);
  const pos = geo.attributes.position!;
  const colors = new Float32Array(pos.count * 3);
  const zenith = new THREE.Color(zenithHex);
  const horizon = new THREE.Color(horizonHex);
  const tmp = new THREE.Color();
  for (let i = 0; i < pos.count; i += 1) {
    const y = clamp(pos.getY(i) / 95, 0, 1);
    tmp.copy(horizon).lerp(zenith, Math.pow(y, 0.65));
    colors[i * 3] = tmp.r;
    colors[i * 3 + 1] = tmp.g;
    colors[i * 3 + 2] = tmp.b;
  }
  geo.setAttribute("color", new THREE.BufferAttribute(colors, 3));
  const mat = new THREE.MeshBasicMaterial({
    vertexColors: true,
    side: THREE.BackSide,
    depthWrite: false,
    fog: false,
  });
  const mesh = new THREE.Mesh(geo, mat);
  mesh.name = "harbor-sky-dome";
  mesh.renderOrder = -10;
  return mesh;
}

function createHullGeometry(): THREE.ExtrudeGeometry {
  const shape = new THREE.Shape();
  shape.moveTo(0, 1.55); // Pointed bow (+Y -> rotated to -Z)
  shape.quadraticCurveTo(0.76, 0.82, 0.72, -0.35);
  shape.lineTo(0.62, -1.35);
  shape.lineTo(-0.62, -1.35);
  shape.lineTo(-0.72, -0.35);
  shape.quadraticCurveTo(-0.76, 0.82, 0, 1.55);
  const geo = new THREE.ExtrudeGeometry(shape, {
    depth: 0.56,
    bevelEnabled: true,
    bevelThickness: 0.08,
    bevelSize: 0.06,
    bevelSegments: 2,
    curveSegments: 12,
  });
  // Rotate so shape +Y points along -Z (forward) and extrusion goes up along +Y
  geo.rotateX(-Math.PI / 2);
  geo.translate(0, -0.1, 0);
  return geo;
}

function bootHarborPostPilot(): void {
  const shellEl = byId<HTMLElement>("game-shell");
  const rootEl = byId<HTMLElement>("three-root");
  const hudTitleEl = byId<HTMLElement>("hud-title");
  const readoutEl = byId<HTMLElement>("harbor-readout");
  const hudBuoysEl = byId<HTMLElement>("hud-buoys");
  const hudSpeedEl = byId<HTMLElement>("hud-speed");
  const hudTimeEl = byId<HTMLElement>("hud-time");
  const btnMute = byId<HTMLButtonElement>("btn-mute");
  const btnHudRestart = byId<HTMLButtonElement>("btn-hud-restart");
  const menuEl = byId<HTMLElement>("menu");
  const menuTitleEl = byId<HTMLElement>("menu-title");
  const btnStart = byId<HTMLButtonElement>("btn-start");
  const statusBannerEl = byId<HTMLElement>("status-banner");
  const statusTextEl = byId<HTMLElement>("status-text");
  const controlBarEl = byId<HTMLElement>("control-bar");
  const btnLeft = byId<HTMLButtonElement>("btn-left");
  const btnRight = byId<HTMLButtonElement>("btn-right");
  const btnBrake = byId<HTMLButtonElement>("btn-brake");
  const btnThrottle = byId<HTMLButtonElement>("btn-throttle");
  const resultEl = byId<HTMLElement>("result");
  const resultTitleEl = byId<HTMLElement>("result-title");
  const resultDetailEl = byId<HTMLElement>("result-detail");
  const btnRestart = byId<HTMLButtonElement>("btn-restart");
  const unavailableEl = byId<HTMLElement>("unavailable");

  document.title = GAME_TITLE;
  hudTitleEl.textContent = GAME_TITLE;
  menuTitleEl.textContent = GAME_TITLE;

  // Hydrate persisted editable document & ArtRecipe binding
  const embeddedDoc = readInitialEditableDocument();
  const initialOverrides = extractInitialEntityOverrides(embeddedDoc ?? editableDocData);
  const activeArtRecipe =
    coerceBoundArtRecipe(artRecipeData) ?? coerceBoundArtRecipe("kinetic-arcade-coastal")!;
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
    if (!gl2) throw new Error("WebGL2 context unavailable");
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
  renderer.setPixelRatio(softwareRasterizer ? 0.55 : Math.min(window.devicePixelRatio || 1, 2));
  rootEl.appendChild(renderer.domElement);

  const queryStart = parseQueryStart();
  let currentSeed = queryStart.seed;
  let currentSceneId = queryStart.sceneId;
  let phase: GamePhase = "menu";
  let automaticStep = true;
  let accumulator = 0;
  let lastFrameMs = performance.now();
  let muted = false;
  let recentEvents: string[] = [];
  let statusMessage = "";
  let statusKind: "normal" | "warn" | "cleared" = "normal";
  let statusHoldTicks = 0;

  const tuning: TuningValues = {
    boatTopSpeed: Number(configData.values.boatTopSpeed ?? 8.5),
    rudderTurnRate: Number(configData.values.rudderTurnRate ?? 2.2),
    chaseDistance: Number(configData.values.chaseDistance ?? 9.5),
    waterWaveStrength: Number(configData.values.waterWaveStrength ?? 0.85),
    reducedMotion: Boolean(configData.values.reducedMotion ?? false),
  };
  const isReducedMotion = () => tuning.reducedMotion || Boolean(motionPreference?.matches);
  shellEl.setAttribute("data-reduced-motion", String(isReducedMotion()));

  // --- Scene, Sky, Lighting & Bounded Reactive Water ---
  const scene = new THREE.Scene();
  scene.background = new THREE.Color(activeArtRecipe.palette.skyHorizon);
  scene.fog = new THREE.FogExp2(
    activeArtRecipe.lightingRig.fogColor,
    activeArtRecipe.lightingRig.fogDensity,
  );

  const width = Math.max(320, rootEl.clientWidth || window.innerWidth || 1280);
  const height = Math.max(240, rootEl.clientHeight || window.innerHeight || 720);
  const camera = new THREE.PerspectiveCamera(
    activeArtRecipe.cameraComposition.opening.fov,
    width / height,
    0.1,
    180,
  );
  renderer.setSize(width, height, false);

  const skyDome = createSkyDome(activeArtRecipe.palette.skyZenith, activeArtRecipe.palette.skyHorizon);
  scene.add(skyDome);

  const rig = activeArtRecipe.lightingRig;
  const hemiLight = new THREE.HemisphereLight(rig.hemiSkyColor, rig.hemiGroundColor, rig.hemiIntensity);
  scene.add(hemiLight);

  const keyLight = new THREE.DirectionalLight(rig.sunColor, rig.sunIntensity);
  const sunDir = new THREE.Vector3(rig.sunDirection[0], rig.sunDirection[1], rig.sunDirection[2]);
  if (sunDir.lengthSq() > 1e-4) sunDir.normalize();
  else sunDir.set(0.48, 0.65, -0.58).normalize();
  keyLight.position.copy(sunDir).multiplyScalar(32);
  keyLight.castShadow = true;
  const shadowMapSize = softwareRasterizer || lowCore ? 512 : 1024;
  keyLight.shadow.mapSize.set(shadowMapSize, shadowMapSize);
  keyLight.shadow.camera.near = 2;
  keyLight.shadow.camera.far = 90;
  keyLight.shadow.camera.left = -28;
  keyLight.shadow.camera.right = 28;
  keyLight.shadow.camera.top = 28;
  keyLight.shadow.camera.bottom = -28;
  keyLight.shadow.bias = -0.0006;
  scene.add(keyLight);

  const worldRoot = new THREE.Group();
  worldRoot.name = "harbor-world";
  scene.add(worldRoot);

  const stageMaterials = createStarterCraftStageMaterials(activeArtRecipe, {
    quality: craftQuality,
    seed: currentSeed,
    groundRepeat: [4, 4],
  });

  // Shallow sandy harbor seabed under water
  const seabedMesh = new THREE.Mesh(
    new THREE.PlaneGeometry(76, 70),
    new THREE.MeshStandardMaterial({ color: "#cbb78f", roughness: 0.92, metalness: 0.02 }),
  );
  seabedMesh.rotation.x = -Math.PI / 2;
  seabedMesh.position.set(0, -1.65, -1);
  seabedMesh.receiveShadow = true;
  worldRoot.add(seabedMesh);

  // Bounded Reactive Water (compact bounds, zero Reedlight multi-pass post-processing!)
  const reactiveWater = createReactiveWater(scene, {
    renderer,
    bounds: HARBOR_WATER_BOUNDS,
    y: 0,
    depth: harborWaterDepth,
    isWet: isHarborWet,
    surface: {
      bounds: HARBOR_WATER_BOUNDS,
      segments: softwareRasterizer ? [1, 1] : [36, 36],
      clipDry: false,
    },
    wave: {
      resolution: softwareRasterizer ? [96, 96] : [160, 160],
      heightScale: 0.085,
    },
    tier: softwareRasterizer ? "low-capability" : "balanced-laptop",
    optics: { reflection: false },
    palette: {
      shallow: "#38b2c4",
      deep: "#175e8a",
      sand: "#dfc99d",
      sky: "#a8d8f0",
      foam: "#f4fbff",
    },
    sunDirection: sunDir,
    caustics: { intensity: 0.14, turbidity: 0.35 },
  });

  // --- Starter Event Audio (unlocked ONLY on trusted user input) ---
  let ownedAudioCtx: AudioContext | null = null;
  const eventAudio = createStarterEventAudio({
    recipe: activeArtRecipe,
    seed: currentSeed,
    masterVolume: 0.58,
    muted,
    audioContextFactory: () => {
      const AudioCtor =
        window.AudioContext ??
        (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
      if (!AudioCtor) return null;
      if (!ownedAudioCtx || ownedAudioCtx.state === "closed") {
        ownedAudioCtx = new AudioCtor();
      }
      return ownedAudioCtx;
    },
  });

  // --- Starter 3-Shot Camera Stager ---
  let activeCameraRecipe = withChaseDistanceRecipe(activeArtRecipe, tuning.chaseDistance);
  const cameraStager = createStarterCameraStager(activeCameraRecipe, {
    initialShot: "opening",
    viewport: { width, height },
    anchorPosition: [-12, 0.55, 14],
    subjectRadius: 1.45,
    reducedMotion: isReducedMotion(),
  });

  // --- Harbor Architecture: Breakwaters, Lighthouse Cape, Piers & Buoy Gates ---
  const stoneMat = stageMaterials.ground.material.clone();
  stoneMat.color.set("#b5afa3");
  stoneMat.roughness = 0.84;
  stoneMat.metalness = 0.04;

  const grassMat = new THREE.MeshStandardMaterial({ color: "#58935c", roughness: 0.86, metalness: 0.02 });
  const woodMat = stageMaterials.ground.material.clone();
  woodMat.color.set("#b07d4f");
  woodMat.roughness = 0.78;
  woodMat.metalness = 0.05;

  const targetDockMat = woodMat.clone();
  targetDockMat.color.set("#c89b6e");

  const pilingMat = new THREE.MeshStandardMaterial({ color: "#5e432c", roughness: 0.88, metalness: 0.04 });
  const whitePaintMat = new THREE.MeshStandardMaterial({ color: "#f6f4ef", roughness: 0.48, metalness: 0.05 });
  const redAccentMat = new THREE.MeshStandardMaterial({ color: "#d64538", roughness: 0.42, metalness: 0.1 });
  const lanternGlowMat = new THREE.MeshStandardMaterial({
    color: "#fde68a",
    emissive: "#f59e0b",
    emissiveIntensity: 0.95,
    roughness: 0.2,
    metalness: 0.1,
  });

  // Outer harbor breakwaters surrounding the navigable basin
  const breakwaters: ReadonlyArray<readonly [number, number, number, number, number]> = [
    [0, -23.0, 52, 2.2, 3.0], // North breakwater
    [0, 21.2, 52, 2.0, 3.0], // South breakwater
    [-25.2, -1.0, 3.2, 2.2, 46], // West breakwater
    [25.2, -1.0, 3.2, 2.2, 46], // East breakwater
  ];
  for (const [bx, bz, bw, bh, bd] of breakwaters) {
    const wall = new THREE.Mesh(new THREE.BoxGeometry(bw, bh, bd), stoneMat);
    wall.position.set(bx, bh * 0.5 - 0.55, bz);
    wall.castShadow = true;
    wall.receiveShadow = true;
    worldRoot.add(wall);
  }
  // Harbor corner marker beacons
  for (const [cx, cz] of [
    [-23.6, -21.5],
    [23.6, -21.5],
    [-23.6, 19.6],
    [23.6, 19.6],
  ] as const) {
    const post = new THREE.Mesh(new THREE.CylinderGeometry(0.42, 0.55, 2.4, 12), whitePaintMat);
    post.position.set(cx, 1.3, cz);
    post.castShadow = true;
    worldRoot.add(post);
    const cap = new THREE.Mesh(new THREE.CylinderGeometry(0.45, 0.45, 0.42, 12), redAccentMat);
    cap.position.set(cx, 2.35, cz);
    worldRoot.add(cap);
  }

  // Coastal Headland & Red-White Lighthouse (centerpiece bend landmark!)
  const headlandGroup = new THREE.Group();
  headlandGroup.name = "lighthouse-headland";
  headlandGroup.position.set(HARBOR_HEADLAND.x, 0, HARBOR_HEADLAND.z);
  worldRoot.add(headlandGroup);

  const rockBase = new THREE.Mesh(
    new THREE.CylinderGeometry(HARBOR_HEADLAND.radius - 0.5, HARBOR_HEADLAND.radius + 0.3, 1.6, 16),
    stoneMat,
  );
  rockBase.position.set(0, 0.25, 0);
  rockBase.castShadow = true;
  rockBase.receiveShadow = true;
  headlandGroup.add(rockBase);

  const grassCap = new THREE.Mesh(
    new THREE.CylinderGeometry(HARBOR_HEADLAND.radius - 1.1, HARBOR_HEADLAND.radius - 0.55, 0.55, 16),
    grassMat,
  );
  grassCap.position.set(0, 1.22, 0);
  grassCap.receiveShadow = true;
  headlandGroup.add(grassCap);

  const lhLower = new THREE.Mesh(new THREE.CylinderGeometry(0.95, 1.28, 3.0, 16), whitePaintMat);
  lhLower.position.set(0, 2.9, 0);
  lhLower.castShadow = true;
  headlandGroup.add(lhLower);

  const lhStripe = new THREE.Mesh(new THREE.CylinderGeometry(0.84, 0.95, 1.25, 16), redAccentMat);
  lhStripe.position.set(0, 5.0, 0);
  lhStripe.castShadow = true;
  headlandGroup.add(lhStripe);

  const lhUpper = new THREE.Mesh(new THREE.CylinderGeometry(0.75, 0.84, 1.1, 16), whitePaintMat);
  lhUpper.position.set(0, 6.15, 0);
  lhUpper.castShadow = true;
  headlandGroup.add(lhUpper);

  const lhLantern = new THREE.Mesh(new THREE.CylinderGeometry(0.62, 0.62, 0.85, 14), lanternGlowMat);
  lhLantern.position.set(0, 7.1, 0);
  headlandGroup.add(lhLantern);

  const lhRoof = new THREE.Mesh(new THREE.ConeGeometry(0.88, 1.05, 14), redAccentMat);
  lhRoof.position.set(0, 8.0, 0);
  lhRoof.castShadow = true;
  headlandGroup.add(lhRoof);

  // Start Origin Mail Pier (port side of starting berth)
  const startPierGroup = new THREE.Group();
  startPierGroup.name = "start-pier";
  worldRoot.add(startPierGroup);
  const spW = HARBOR_START_PIER.maxX - HARBOR_START_PIER.minX;
  const spD = HARBOR_START_PIER.maxZ - HARBOR_START_PIER.minZ;
  const spCx = (HARBOR_START_PIER.minX + HARBOR_START_PIER.maxX) * 0.5;
  const spCz = (HARBOR_START_PIER.minZ + HARBOR_START_PIER.maxZ) * 0.5;
  const spDeck = new THREE.Mesh(new THREE.BoxGeometry(spW, 0.42, spD), woodMat);
  spDeck.position.set(spCx, 0.62, spCz);
  spDeck.castShadow = true;
  spDeck.receiveShadow = true;
  startPierGroup.add(spDeck);
  for (const sx of [-1, 1]) {
    for (const sz of [-1, 1]) {
      const pile = new THREE.Mesh(new THREE.CylinderGeometry(0.2, 0.22, 2.2, 10), pilingMat);
      pile.position.set(spCx + sx * (spW * 0.42), 0.1, spCz + sz * (spD * 0.42));
      startPierGroup.add(pile);
    }
  }
  const startMailbox = new THREE.Mesh(new THREE.BoxGeometry(0.55, 1.15, 0.55), redAccentMat);
  startMailbox.position.set(HARBOR_START_PIER.maxX - 0.65, 1.4, spCz);
  startMailbox.castShadow = true;
  startPierGroup.add(startMailbox);

  // Target Post Office Dock (editable `target-dock`)
  const targetDockGroup = new THREE.Group();
  targetDockGroup.name = "target-dock";
  const tpW = HARBOR_TARGET_PIER.maxX - HARBOR_TARGET_PIER.minX;
  const tpD = HARBOR_TARGET_PIER.maxZ - HARBOR_TARGET_PIER.minZ;
  const tpCx = (HARBOR_TARGET_PIER.minX + HARBOR_TARGET_PIER.maxX) * 0.5;
  const tpCz = (HARBOR_TARGET_PIER.minZ + HARBOR_TARGET_PIER.maxZ) * 0.5;
  targetDockGroup.position.set(tpCx, 0, tpCz);
  worldRoot.add(targetDockGroup);

  const tpDeck = new THREE.Mesh(new THREE.BoxGeometry(tpW, 0.46, tpD), targetDockMat);
  tpDeck.position.set(0, 0.65, 0);
  tpDeck.castShadow = true;
  tpDeck.receiveShadow = true;
  targetDockGroup.add(tpDeck);

  for (const sx of [-1, 1]) {
    for (const sz of [-1, 1]) {
      const pile = new THREE.Mesh(new THREE.CylinderGeometry(0.22, 0.24, 2.4, 10), pilingMat);
      pile.position.set(sx * (tpW * 0.42), 0.12, sz * (tpD * 0.42));
      targetDockGroup.add(pile);
    }
  }
  const postHouse = new THREE.Mesh(new THREE.BoxGeometry(2.6, 2.0, 3.2), whitePaintMat);
  postHouse.position.set(0.65, 1.85, 0);
  postHouse.castShadow = true;
  postHouse.receiveShadow = true;
  targetDockGroup.add(postHouse);

  const postRoof = new THREE.Mesh(new THREE.ConeGeometry(2.4, 1.35, 4), redAccentMat);
  postRoof.rotation.y = Math.PI / 4;
  postRoof.position.set(0.65, 3.45, 0);
  postRoof.castShadow = true;
  targetDockGroup.add(postRoof);

  const dockLamp = new THREE.Mesh(new THREE.SphereGeometry(0.32, 12, 10), lanternGlowMat);
  dockLamp.position.set(-tpW * 0.42, 2.35, 0);
  targetDockGroup.add(dockLamp);

  // Illuminated berth zone ring on the water beside the Target Post Dock
  const berthRingMat = new THREE.MeshStandardMaterial({
    color: "#14b8a6",
    emissive: "#0d9488",
    emissiveIntensity: 0.45,
    roughness: 0.3,
    metalness: 0.1,
    transparent: true,
    opacity: 0.85,
  });
  const berthRingMesh = new THREE.Mesh(
    new THREE.TorusGeometry(HARBOR_TARGET_DOCK.radius - 0.3, 0.16, 10, 40),
    berthRingMat,
  );
  berthRingMesh.rotation.x = Math.PI / 2;
  berthRingMesh.position.set(HARBOR_TARGET_DOCK.x, 0.08, HARBOR_TARGET_DOCK.z);
  worldRoot.add(berthRingMesh);

  // --- Twin Buoy Gates (editable `buoy-gate-1` & `buoy-gate-2`) ---
  const buoyVisuals: BuoyGateVisual[] = [];
  for (const gate of HARBOR_BUOY_GATES) {
    const root = new THREE.Group();
    root.name = gate.id;
    root.position.set(gate.centerX, 0, gate.centerZ);
    worldRoot.add(root);

    const bodyMaterials: THREE.MeshStandardMaterial[] = [];
    const lampMaterials: THREE.MeshStandardMaterial[] = [];

    for (const post of [gate.leftPost, gate.rightPost] as const) {
      const buoy = new THREE.Group();
      buoy.position.set(post[0] - gate.centerX, 0, post[1] - gate.centerZ);

      const bodyMat = stageMaterials.heroAccent.material.clone();
      bodyMat.color.set("#f59e0b");
      bodyMat.roughness = 0.36;
      bodyMat.metalness = 0.12;
      bodyMaterials.push(bodyMat);

      const collar = new THREE.Mesh(new THREE.CylinderGeometry(0.68, 0.76, 0.38, 16), whitePaintMat);
      collar.position.set(0, 0.14, 0);
      collar.castShadow = true;
      buoy.add(collar);

      const cone = new THREE.Mesh(new THREE.ConeGeometry(0.56, 1.38, 14), bodyMat);
      cone.position.set(0, 0.98, 0);
      cone.castShadow = true;
      buoy.add(cone);

      const lampMat = new THREE.MeshStandardMaterial({
        color: "#fde68a",
        emissive: "#f59e0b",
        emissiveIntensity: 0.9,
        roughness: 0.2,
        metalness: 0.1,
      });
      lampMaterials.push(lampMat);

      const lamp = new THREE.Mesh(new THREE.SphereGeometry(0.24, 12, 10), lampMat);
      lamp.position.set(0, 1.82, 0);
      buoy.add(lamp);

      root.add(buoy);
    }

    // Floating directional chevron marker hovering above the active gate opening (kept in worldRoot so buoy screenBounds stay rock-steady)
    const arrowMat = new THREE.MeshStandardMaterial({
      color: "#fbbf24",
      emissive: "#d97706",
      emissiveIntensity: 0.75,
      roughness: 0.25,
      metalness: 0.15,
    });
    const arrowMesh = new THREE.Mesh(new THREE.OctahedronGeometry(0.42, 0), arrowMat);
    arrowMesh.position.set(gate.centerX, 2.75, gate.centerZ);
    worldRoot.add(arrowMesh);

    buoyVisuals.push({ id: gate.id, root, bodyMaterials, lampMaterials, arrowMesh });
  }

  // --- Hero Mail Boat (`boat-hull` — Editable Entity!) ---
  const boatRoot = new THREE.Group();
  boatRoot.name = "boat-hull";
  worldRoot.add(boatRoot);

  const hullMaterial = stageMaterials.heroPrimary.material.clone();
  hullMaterial.color.set("#e0533c");
  hullMaterial.roughness = 0.4;
  hullMaterial.metalness = 0.12;

  const hullGeo = createHullGeometry();
  const hullMesh = new THREE.Mesh(hullGeo, hullMaterial);
  hullMesh.castShadow = true;
  hullMesh.receiveShadow = true;
  boatRoot.add(hullMesh);

  const deckMesh = new THREE.Mesh(
    new THREE.BoxGeometry(1.12, 0.12, 2.05),
    new THREE.MeshStandardMaterial({ color: "#f6efe2", roughness: 0.55, metalness: 0.04 }),
  );
  deckMesh.position.set(0, 0.5, 0.1);
  deckMesh.receiveShadow = true;
  boatRoot.add(deckMesh);

  // Cozy coastal wheelhouse cabin
  const cabinMesh = new THREE.Mesh(new THREE.BoxGeometry(0.96, 0.68, 0.92), whitePaintMat);
  cabinMesh.position.set(0, 0.88, 0.35);
  cabinMesh.castShadow = true;
  boatRoot.add(cabinMesh);

  const cabinRoof = new THREE.Mesh(new THREE.BoxGeometry(1.06, 0.1, 1.06), hullMaterial);
  cabinRoof.position.set(0, 1.26, 0.33);
  cabinRoof.castShadow = true;
  boatRoot.add(cabinRoof);

  const windshieldMat = new THREE.MeshStandardMaterial({
    color: "#1e3a5f",
    roughness: 0.18,
    metalness: 0.45,
  });
  const windshield = new THREE.Mesh(new THREE.BoxGeometry(0.84, 0.32, 0.08), windshieldMat);
  windshield.position.set(0, 0.94, -0.1);
  boatRoot.add(windshield);

  // Visible sealed mail letter parcel on foredeck
  const parcelMat = new THREE.MeshStandardMaterial({
    color: "#fef3c7",
    emissive: "#d97706",
    emissiveIntensity: 0.18,
    roughness: 0.4,
    metalness: 0.05,
  });
  const mailParcel = new THREE.Mesh(new THREE.BoxGeometry(0.54, 0.24, 0.44), parcelMat);
  mailParcel.position.set(0, 0.68, -0.66);
  mailParcel.castShadow = true;
  boatRoot.add(mailParcel);

  const sealStamp = new THREE.Mesh(new THREE.CylinderGeometry(0.08, 0.08, 0.04, 12), redAccentMat);
  sealStamp.position.set(0, 0.81, -0.66);
  boatRoot.add(sealStamp);

  // Stern mast & fluttering postal flag
  const mast = new THREE.Mesh(new THREE.CylinderGeometry(0.035, 0.04, 1.25, 8), pilingMat);
  mast.position.set(0, 1.48, 0.98);
  boatRoot.add(mast);

  const pennant = new THREE.Mesh(
    new THREE.BoxGeometry(0.05, 0.28, 0.46),
    new THREE.MeshStandardMaterial({ color: "#fbbf24", roughness: 0.38, metalness: 0.1 }),
  );
  pennant.position.set(0, 1.94, 1.2);
  boatRoot.add(pennant);

  // --- Editable Entity Registry (hydrated BEFORE first frame!) ---
  const baseEditableDoc =
    embeddedDoc && Array.isArray(embeddedDoc.entities) && embeddedDoc.entities.length > 0
      ? embeddedDoc
      : editableDocData;

  const entityMap = new Map<string, ManagedEntityRecord>();
  const rawEntities = Array.isArray(editableDocData.entities) ? editableDocData.entities : [];
  for (const raw of rawEntities) {
    const entityId = raw.entityId;
    const buoyVis = buoyVisuals.find((b) => b.id === entityId);
    const object3D =
      entityId === "boat-hull"
        ? boatRoot
        : entityId === "target-dock"
          ? targetDockGroup
          : buoyVis?.root;
    const primaryMaterials =
      entityId === "boat-hull"
        ? [hullMaterial]
        : entityId === "target-dock"
          ? [targetDockMat]
          : buoyVis?.bodyMaterials;
    const editableProps = (raw.editableProps ?? []) as StageEditablePropSpec[];
    const initialProps: Record<string, StageEditablePropValue> = {
      ...((raw.props ?? {}) as Record<string, StageEditablePropValue>),
      ...((initialOverrides.get(entityId) ?? {}) as Record<string, StageEditablePropValue>),
    };
    entityMap.set(entityId, {
      entityId,
      label: raw.label,
      kind: raw.kind,
      aliases: raw.aliases ?? [],
      tuningKeys: raw.tuningKeys ?? [],
      editableProps,
      ...(object3D ? { object3D } : {}),
      ...(primaryMaterials ? { primaryMaterials } : {}),
      props: initialProps,
    });
  }

  let simState: HarborRunState = createHarborRunState(currentSeed);
  let cameraHeading = simState.heading;
  let appliedEntityRevision = 0;

  function applyChaseDistance(nextDistance: number, snapCamera: boolean): number {
    const clamped = Number(clamp(nextDistance, 6, 20).toFixed(2));
    tuning.chaseDistance = clamped;
    activeCameraRecipe = withChaseDistanceRecipe(activeArtRecipe, clamped);
    cameraStager.setRecipe(activeCameraRecipe);
    const camRec = entityMap.get("main-camera");
    if (camRec) camRec.props.chaseDistance = clamped;
    if (snapCamera) {
      const shot = phase === "menu" ? "opening" : phase === "cleared" ? "climax_result" : "core_action";
      cameraStager.setShot(shot, { immediate: true });
    }
    return clamped;
  }

  function applyEntityPropsDirect(
    rec: ManagedEntityRecord,
    patch: Readonly<Record<string, RuntimeEditablePropValue>>,
  ): string[] {
    if (rec.entityId === "main-camera") {
      const applied: string[] = [];
      if (typeof patch.chaseDistance === "number" && Number.isFinite(patch.chaseDistance)) {
        applyChaseDistance(patch.chaseDistance, true);
        applied.push("chaseDistance");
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
        const clampedRough = clamp(patch.roughness, 0.12, 0.92);
        for (const mat of rec.primaryMaterials) {
          mat.roughness = clampedRough;
          mat.needsUpdate = true;
        }
        rec.props.roughness = clampedRough;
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

  // --- Unified Input State (Keyboard + Multi-Touch + Pointer) ---
  const keyHeld = new Set<string>();
  const pointerButtonsHeld = new Map<number, ControlKey>();
  const touchButtonsHeld = new Map<number, ControlKey>();

  function computeLiveControlInput(): HarborControlInput {
    let throttle = keyHeld.has("ArrowUp") || keyHeld.has("KeyW");
    let reverse = keyHeld.has("ArrowDown") || keyHeld.has("KeyS") || keyHeld.has("Space");
    let left = keyHeld.has("ArrowLeft") || keyHeld.has("KeyA");
    let right = keyHeld.has("ArrowRight") || keyHeld.has("KeyD");
    for (const key of pointerButtonsHeld.values()) {
      if (key === "throttle") throttle = true;
      if (key === "reverse") reverse = true;
      if (key === "left") left = true;
      if (key === "right") right = true;
    }
    for (const key of touchButtonsHeld.values()) {
      if (key === "throttle") throttle = true;
      if (key === "reverse") reverse = true;
      if (key === "left") left = true;
      if (key === "right") right = true;
    }
    return { throttle, reverse, left, right };
  }

  function syncControlButtonHighlights(): void {
    const ctrl = computeLiveControlInput();
    btnLeft.classList.toggle("is-active", ctrl.left);
    btnRight.classList.toggle("is-active", ctrl.right);
    btnBrake.classList.toggle("is-active", ctrl.reverse);
    btnThrottle.classList.toggle("is-active", ctrl.throttle);
  }

  function clearAllInputs(): void {
    keyHeld.clear();
    pointerButtonsHeld.clear();
    touchButtonsHeld.clear();
    syncControlButtonHighlights();
  }

  // --- Audio Helpers ---
  function setMuted(nextMuted: boolean): void {
    muted = Boolean(nextMuted);
    eventAudio.setMuted(muted);
    btnMute.setAttribute("aria-pressed", String(muted));
    btnMute.textContent = muted ? "×" : "♪";
  }
  setMuted(muted);

  function unlockAudioFromTrustedInput(ev?: Event): void {
    if (ev && ev.isTrusted === false) return;
    eventAudio.unlock();
    if (ownedAudioCtx && ownedAudioCtx.state === "suspended") {
      void ownedAudioCtx.resume().catch(() => {});
    }
  }

  function handleSimEvents(events: readonly HarborRunEvent[]): void {
    for (const ev of events) {
      recentEvents.push(ev.kind);
      if (recentEvents.length > 24) recentEvents.shift();

      if (ev.kind === "throttle_pulse") {
        eventAudio.triggerEvent("first_action", { intensity: 0.9, pitchScale: 1.0 });
        reactiveWater.addImpulse(ev.x, ev.z, 0.22, 0.65, { ring: true, time: simState.elapsedSec });
      } else if (ev.kind === "depart_berth") {
        eventAudio.triggerEvent("action", { intensity: 0.85, pitchScale: 1.08 });
        statusMessage = "已启航 · 依次穿过 2 座金色浮标门";
        statusKind = "normal";
        statusHoldTicks = 120;
      } else if (ev.kind === "buoy_cleared") {
        eventAudio.triggerEvent("collect", { intensity: 1.0, pitchScale: simState.buoysPassed >= 2 ? 1.28 : 1.12 });
        reactiveWater.addImpulse(ev.x, ev.z, 0.35, 1.1, { ring: true, time: simState.elapsedSec });
        statusMessage =
          simState.buoysPassed >= 2
            ? "两座浮标已全部通过 · 减速驶入目标码头泊位送信！"
            : "已通过一号浮标门 · 减速切弯绕过灯塔驶向二号浮标门";
        statusKind = "cleared";
        statusHoldTicks = 160;
      } else if (ev.kind === "buoy_missed") {
        eventAudio.triggerEvent("failure", { intensity: 0.85, pitchScale: 0.95 });
        statusMessage =
          simState.buoysPassed === 0
            ? "错过一号浮标门 · 减速掉头即可补过"
            : "错过二号浮标门 · 减速掉头即可补过";
        statusKind = "warn";
        statusHoldTicks = 180;
      } else if (ev.kind === "hull_bump") {
        eventAudio.triggerEvent("failure", { intensity: 0.9, pitchScale: 0.82 });
        reactiveWater.addImpulse(ev.x, ev.z, 0.32, 0.9, { ring: true, time: simState.elapsedSec });
        statusMessage = "擦碰护舷 · 减速转向回到航道";
        statusKind = "warn";
        statusHoldTicks = 110;
      } else if (ev.kind === "dock_delivered") {
        phase = "cleared";
        clearAllInputs();
        cameraStager.setShot("climax_result", { durationSec: 0.75 });
        eventAudio.triggerEvent("success", { intensity: 1.0, pitchScale: 1.05 });
        reactiveWater.addImpulse(ev.x, ev.z, 0.4, 1.4, { ring: true, time: simState.elapsedSec });
        statusMessage = `信件已送达码头 · 用时 ${simState.elapsedSec.toFixed(1)}s`;
        statusKind = "cleared";
        statusHoldTicks = 300;
      }
    }
  }

  function syncCameraAndVisuals(immediateSnap: boolean, animDt: number): void {
    const moving = Math.abs(simState.speed) > 0.04;
    if (immediateSnap || isReducedMotion() || !moving) {
      if (immediateSnap || !moving) {
        // Keep camera heading rock-steady when moored at berth or snapped!
        if (immediateSnap) cameraHeading = simState.heading;
      }
    }
    if (moving) {
      let diff = simState.heading - cameraHeading;
      while (diff > Math.PI) diff -= Math.PI * 2;
      while (diff < -Math.PI) diff += Math.PI * 2;
      cameraHeading += diff * (immediateSnap || isReducedMotion() ? 1 : Math.min(1, animDt * 5.5));
    }

    // Boat visual transform (strictly stationary when moored at berth!)
    const bob =
      moving && !isReducedMotion()
        ? Math.sin(simState.elapsedSec * 3.1 + simState.swellPhase0) * 0.04
        : 0;
    boatRoot.position.set(simState.x, 0.06 + bob, simState.z);
    boatRoot.rotation.set(simState.pitchRad, -simState.heading, simState.rollRad);
    pennant.rotation.y = moving && !isReducedMotion() ? Math.sin(simState.elapsedSec * 9) * 0.25 : 0;

    // Update Buoy Gate active/cleared beacon lights
    const pulse = isReducedMotion() ? 0.75 : 0.65 + 0.35 * Math.sin(simState.elapsedSec * 4.5);
    for (let i = 0; i < buoyVisuals.length; i += 1) {
      const vis = buoyVisuals[i]!;
      const cleared = i < simState.buoysPassed;
      const isNext = i === simState.buoysPassed && !simState.delivered;
      for (const lamp of vis.lampMaterials) {
        if (cleared) {
          lamp.color.set("#6ee7b7");
          lamp.emissive.set("#10b981");
          lamp.emissiveIntensity = 0.85;
        } else if (isNext) {
          lamp.color.set("#fde68a");
          lamp.emissive.set("#f59e0b");
          lamp.emissiveIntensity = 0.65 + pulse * 0.55;
        } else {
          lamp.color.set("#cbd5e1");
          lamp.emissive.set("#64748b");
          lamp.emissiveIntensity = 0.25;
        }
      }
      vis.arrowMesh.visible = isNext;
      if (isNext) {
        vis.arrowMesh.position.y = 2.75 + (isReducedMotion() ? 0 : Math.sin(simState.elapsedSec * 4) * 0.22);
        vis.arrowMesh.rotation.y = simState.elapsedSec * 1.4;
      }
    }

    // Berth ring glow brightens once both buoys are cleared
    const dockReady = simState.buoysPassed >= HARBOR_BUOY_GATES.length && !simState.delivered;
    berthRingMat.color.set(simState.delivered ? "#34d399" : dockReady ? "#fbbf24" : "#14b8a6");
    berthRingMat.emissive.set(simState.delivered ? "#059669" : dockReady ? "#d97706" : "#0d9488");
    berthRingMat.emissiveIntensity = dockReady ? 0.6 + pulse * 0.5 : 0.45;

    // Anchor starter camera stager behind the boat's heading (`yaw = -cameraHeading`)
    cameraStager.setAnchor({
      position: [simState.x, 0.55, simState.z],
      headingRad: -cameraHeading,
      subjectRadius: 1.45,
    });
    const pose = cameraStager.evaluatePose();
    cameraStager.applyToCamera(camera, pose);
    skyDome.position.copy(camera.position);
  }

  function syncHud(): void {
    shellEl.dataset.phase = phase;
    menuEl.hidden = phase !== "menu";
    readoutEl.hidden = phase === "menu";
    btnHudRestart.hidden = phase !== "playing";
    controlBarEl.hidden = phase !== "playing";
    resultEl.hidden = phase !== "cleared";

    hudBuoysEl.textContent = `${simState.buoysPassed}/${HARBOR_BUOY_GATES.length}`;
    const knots = Math.abs(simState.speed) * 1.94;
    hudSpeedEl.textContent = `${knots.toFixed(1)} kn`;
    hudTimeEl.textContent = `${simState.elapsedSec.toFixed(1).padStart(4, "0")}s`;

    if (phase === "cleared") {
      statusBannerEl.hidden = false;
      statusBannerEl.className = "status-banner is-cleared";
      statusTextEl.textContent = `送达成功 · ${simState.elapsedSec.toFixed(1)}s · ${"★".repeat(simState.starsEarned)}`;
      resultTitleEl.textContent = "信件已送达码头";
      resultDetailEl.textContent = `穿过全部 ${HARBOR_BUOY_GATES.length} 座浮标门 · 用时 ${simState.elapsedSec.toFixed(1)} 秒 · 擦碰 ${simState.bumpCount} 次 · ${"★".repeat(simState.starsEarned)}`;
    } else if (phase === "playing") {
      if (simState.dockNeedsBuoys) {
        statusBannerEl.hidden = false;
        statusBannerEl.className = "status-banner is-warn";
        statusTextEl.textContent = `请先穿过剩余 ${HARBOR_BUOY_GATES.length - simState.buoysPassed} 座浮标门再靠岸送信`;
      } else if (simState.dockTooFast) {
        statusBannerEl.hidden = false;
        statusBannerEl.className = "status-banner is-warn";
        statusTextEl.textContent = "航速过快 · 松开油门或按减速稳停靠泊";
      } else if (statusHoldTicks > 0 && statusMessage) {
        statusBannerEl.hidden = false;
        statusBannerEl.className =
          statusKind === "warn"
            ? "status-banner is-warn"
            : statusKind === "cleared"
              ? "status-banner is-cleared"
              : "status-banner";
        statusTextEl.textContent = statusMessage;
      } else if (simState.missedCurrentGate) {
        statusBannerEl.hidden = false;
        statusBannerEl.className = "status-banner is-warn";
        statusTextEl.textContent = `错过${HARBOR_BUOY_GATES[simState.buoysPassed]?.label ?? "浮标门"} · 减速掉头即可补过`;
      } else {
        statusBannerEl.hidden = true;
      }
    } else {
      statusBannerEl.hidden = true;
    }

    syncControlButtonHighlights();
  }

  function stepSimulationOnce(overrideInput?: HarborControlInput): void {
    if (phase !== "playing") return;
    const ctrl = overrideInput ?? computeLiveControlInput();
    const events = stepHarborRun(simState, ctrl, {
      boatTopSpeed: tuning.boatTopSpeed,
      rudderTurnRate: tuning.rudderTurnRate,
    });
    if (statusHoldTicks > 0) statusHoldTicks -= 1;

    // Emit wake points behind stern when moving
    if (Math.abs(simState.speed) > 0.45) {
      const sternOffset = simState.speed >= 0 ? -1.45 : 1.45;
      const sternX = simState.x + Math.sin(simState.heading) * sternOffset;
      const sternZ = simState.z - Math.cos(simState.heading) * sternOffset;
      reactiveWater.recordWakePoint(sternX, sternZ, simState.speed, {
        foamOnly: true,
        time: simState.elapsedSec,
      });
    }
    reactiveWater.stepFixed(simState.tick);
    handleSimEvents(events);

    cameraStager.step(HARBOR_FIXED_DT);
    syncCameraAndVisuals(false, HARBOR_FIXED_DT);
    syncHud();
    samplePlaytestSimulationTick();
  }

  function renderFrame(): void {
    reactiveWater.prepare(camera, {
      time: simState.elapsedSec,
      waves: tuning.waterWaveStrength,
      reducedMotion: isReducedMotion(),
    });
    renderer.render(scene, camera);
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

    clearAllInputs();
    accumulator = 0;
    recentEvents = [];
    statusMessage = "";
    statusKind = "normal";
    statusHoldTicks = 0;
    phase = autoPlay ? "playing" : "menu";

    simState = createHarborRunState(currentSeed);
    cameraHeading = simState.heading;
    reactiveWater.reset();
    eventAudio.reset(currentSeed);
    eventAudio.setMuted(muted);

    cameraStager.setShot(autoPlay ? "core_action" : "opening", { immediate: true });
    syncCameraAndVisuals(true, 0);
    syncHud();
    renderFrame();
  }

  function applyTuningPatch(rawPatch: Readonly<Record<string, unknown>>): Record<string, number | boolean> {
    if (typeof rawPatch.boatTopSpeed === "number" && Number.isFinite(rawPatch.boatTopSpeed)) {
      tuning.boatTopSpeed = Number(clamp(rawPatch.boatTopSpeed, 5.5, 12.5).toFixed(2));
    }
    if (typeof rawPatch.rudderTurnRate === "number" && Number.isFinite(rawPatch.rudderTurnRate)) {
      tuning.rudderTurnRate = Number(clamp(rawPatch.rudderTurnRate, 1.4, 3.4).toFixed(2));
    }
    if (typeof rawPatch.chaseDistance === "number" && Number.isFinite(rawPatch.chaseDistance)) {
      applyChaseDistance(rawPatch.chaseDistance, true);
    }
    if (typeof rawPatch.waterWaveStrength === "number" && Number.isFinite(rawPatch.waterWaveStrength)) {
      tuning.waterWaveStrength = Number(clamp(rawPatch.waterWaveStrength, 0, 1.5).toFixed(2));
    }
    if (typeof rawPatch.reducedMotion === "boolean") {
      tuning.reducedMotion = rawPatch.reducedMotion;
      syncReducedMotion();
    }
    syncCameraAndVisuals(false, HARBOR_FIXED_DT);
    renderFrame();
    return { ...tuning };
  }

  function buildSceneObjects(includeCamera: boolean): StageDirectEditObject[] {
    syncCameraAndVisuals(false, 0);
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
        zIndex: rec.entityId === "boat-hull" ? 10 : 5,
        tuningKeys: [...rec.tuningKeys],
        editableProps: rec.editableProps.map((p) => ({ ...p })),
        props: { ...rec.props },
        aliases: [...rec.aliases],
      });
    }
    return out;
  }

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

    // Apply actual Three.js setter BEFORE updating revision & emitting ACK!
    const appliedKeys = applyEntityPropsDirect(rec, sanitized.clean);
    if (appliedKeys.length === 0) {
      return {
        ok: false,
        objectId,
        appliedKeys: [] as string[],
        rejectedKeys: Object.keys(sanitized.clean),
        props: { ...rec.props },
        appliedRevision: appliedEntityRevision,
        applyPolicy,
        error: `No live setter applied for "${objectId}"`,
        ack: {
          ok: false,
          ...(meta?.operationId ? { operationId: meta.operationId } : {}),
          appliedRevision: appliedEntityRevision,
          entityId: objectId,
          appliedProps: {} as Record<string, StageEditablePropValue>,
          applyPolicy,
          error: `No live setter applied for "${objectId}"`,
        },
      };
    }

    if (typeof meta?.documentRevision === "number" && Number.isSafeInteger(meta.documentRevision)) {
      appliedEntityRevision = Math.max(appliedEntityRevision, meta.documentRevision);
    }
    syncCameraAndVisuals(false, 0);
    renderFrame();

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

  function getSnapshot() {
    const audio = eventAudio.getAudioTelemetry();
    const waterStatus = reactiveWater.getStatus();
    const boatProps = entityMap.get("boat-hull")?.props;
    return {
      schemaVersion: 1 as const,
      sceneId: currentSceneId,
      seed: currentSeed,
      phase,
      tick: simState.tick,
      metrics: {
        presetId: "harbor-delivery",
        boatX: Number(simState.x.toFixed(3)),
        boatZ: Number(simState.z.toFixed(3)),
        boatHeading: Number(simState.heading.toFixed(4)),
        speed: Number(simState.speed.toFixed(3)),
        speedKnots: Number((Math.abs(simState.speed) * 1.94).toFixed(2)),
        departedBerth: simState.departedBerth,
        gate1Cleared: simState.gate1Cleared,
        gate2Cleared: simState.gate2Cleared,
        buoysPassed: simState.buoysPassed,
        buoysTotal: HARBOR_BUOY_GATES.length,
        gateMissedCount: simState.gateMissedCount,
        gateRecoveryCount: simState.gateRecoveryCount,
        bumpCount: simState.bumpCount,
        inDockZone: simState.inDockZone,
        delivered: simState.delivered,
        elapsedSec: Number(simState.elapsedSec.toFixed(2)),
        starsEarned: simState.starsEarned,
        score: simState.score,
        chaseDistance: tuning.chaseDistance,
        boatColor: String(boatProps?.color ?? "#e0533c"),
        rendererBackend: "webgl2",
        waterBackend: waterStatus.backend,
        waterTier: waterStatus.tier,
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
      const snap = getSnapshot();
      return {
        sceneId: snap.sceneId,
        seed: snap.seed,
        phase: snap.phase,
        tick: snap.tick,
        score: snap.metrics.score,
        viewport: {
          cssWidth: renderer.domElement.clientWidth || window.innerWidth || 1280,
          cssHeight: renderer.domElement.clientHeight || window.innerHeight || 720,
          dpr: window.devicePixelRatio || 1,
        },
      };
    },
    isReady: () => true,
    clearInputs: clearAllInputs,
    suspendAudio: () => {
      void ownedAudioCtx?.suspend().catch(() => {});
    },
  });
  const cleanupStageBridge = stageBridge.mountPreviewBridge();

  function coerceStepInput(raw?: string | Partial<HarborControlInput> | Record<string, unknown>): HarborControlInput | undefined {
    if (!raw) return undefined;
    if (typeof raw === "string") {
      return {
        throttle: raw === "throttle",
        reverse: raw === "brake" || raw === "reverse",
        left: raw === "steer-left" || raw === "left",
        right: raw === "steer-right" || raw === "right",
      };
    }
    if (typeof raw === "object") {
      return {
        throttle: Boolean(raw.throttle),
        reverse: Boolean(raw.reverse || raw.brake),
        left: Boolean(raw.left),
        right: Boolean(raw.right),
      };
    }
    return undefined;
  }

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
    step: (ticks = 1, rawInput?: string | Partial<HarborControlInput> | Record<string, unknown>) => {
      const count = Number.isFinite(ticks) ? clamp(Math.floor(ticks), 0, 1200) : 0;
      const override = coerceStepInput(rawInput);
      for (let i = 0; i < count; i += 1) {
        stepSimulationOnce(override);
      }
      renderFrame();
      return getSnapshot();
    },
  };
  (window as unknown as { __PRESSMAKE__?: typeof pressmakeHook }).__PRESSMAKE__ = pressmakeHook;

  // --- Trusted Input Bindings (Keyboard + Multi-Touch + Pointer + Blur/Visibility Release) ---
  const inputBindings = new AbortController();
  const listenerOptions = { signal: inputBindings.signal };

  function syncReducedMotion(): void {
    const reduced = isReducedMotion();
    cameraStager.setReducedMotion(reduced);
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

  const bindHoldControl = (button: HTMLButtonElement, key: ControlKey) => {
    button.addEventListener(
      "touchstart",
      (ev) => {
        unlockAudioFromTrustedInput(ev);
        ev.preventDefault();
        for (let i = 0; i < ev.changedTouches.length; i += 1) {
          touchButtonsHeld.set(ev.changedTouches[i]!.identifier, key);
        }
        syncControlButtonHighlights();
      },
      { signal: inputBindings.signal, passive: false },
    );
    const releaseTouches = (ev: TouchEvent) => {
      for (let i = 0; i < ev.changedTouches.length; i += 1) {
        touchButtonsHeld.delete(ev.changedTouches[i]!.identifier);
      }
      syncControlButtonHighlights();
    };
    button.addEventListener("touchend", releaseTouches, listenerOptions);
    button.addEventListener("touchcancel", releaseTouches, listenerOptions);

    button.addEventListener("pointerdown", (ev) => {
      if (ev.pointerType === "touch") return;
      unlockAudioFromTrustedInput(ev);
      ev.preventDefault();
      pointerButtonsHeld.set(ev.pointerId, key);
      try {
        button.setPointerCapture(ev.pointerId);
      } catch {
        // Ignore capture failures on synthetic/detached pointers
      }
      syncControlButtonHighlights();
    }, listenerOptions);

    const releasePointer = (ev: PointerEvent) => {
      if (pointerButtonsHeld.delete(ev.pointerId)) {
        syncControlButtonHighlights();
      }
    };
    button.addEventListener("pointerup", releasePointer, listenerOptions);
    button.addEventListener("pointercancel", releasePointer, listenerOptions);
    button.addEventListener("lostpointercapture", releasePointer, listenerOptions);
  };

  bindHoldControl(btnLeft, "left");
  bindHoldControl(btnRight, "right");
  bindHoldControl(btnBrake, "reverse");
  bindHoldControl(btnThrottle, "throttle");

  window.addEventListener("keydown", (ev) => {
    if (
      ev.target instanceof Element &&
      (ev.target.closest("input, textarea, select, [contenteditable]") ||
        ((ev.code === "Space" || ev.code === "Enter") && ev.target.closest("button")))
    ) {
      return;
    }
    unlockAudioFromTrustedInput(ev);
    if (!ev.repeat && ev.code === "KeyM") {
      setMuted(!muted);
      return;
    }
    if (!ev.repeat && ev.code === "KeyR" && phase !== "menu") {
      ev.preventDefault();
      resetRun(currentSeed, true);
      return;
    }
    if (phase === "menu") {
      if (!ev.repeat && (ev.code === "Enter" || ev.code === "Space")) {
        ev.preventDefault();
        resetRun(currentSeed, true);
      }
      return;
    }
    if (phase !== "playing") return;
    if (
      ev.code === "ArrowUp" ||
      ev.code === "ArrowDown" ||
      ev.code === "ArrowLeft" ||
      ev.code === "ArrowRight" ||
      ev.code === "KeyW" ||
      ev.code === "KeyA" ||
      ev.code === "KeyS" ||
      ev.code === "KeyD" ||
      ev.code === "Space"
    ) {
      ev.preventDefault();
      keyHeld.add(ev.code);
      syncControlButtonHighlights();
    }
  }, listenerOptions);

  window.addEventListener("keyup", (ev) => {
    if (keyHeld.delete(ev.code)) {
      syncControlButtonHighlights();
    }
  }, listenerOptions);

  // Release ALL inputs immediately on focus loss / visibility switch
  window.addEventListener("blur", clearAllInputs, listenerOptions);
  document.addEventListener(
    "visibilitychange",
    () => {
      if (document.hidden) clearAllInputs();
    },
    listenerOptions,
  );

  function handleResize(): void {
    const w = Math.max(320, rootEl.clientWidth || window.innerWidth || 1280);
    const h = Math.max(240, rootEl.clientHeight || window.innerHeight || 720);
    renderer.setSize(w, h, false);
    reactiveWater.resize(w, h, renderer.getPixelRatio());
    cameraStager.setViewport(w, h);
    syncCameraAndVisuals(false, 0);
    renderFrame();
  }
  window.addEventListener("resize", handleResize, listenerOptions);

  const detachSceneProbe = attachPressMakeSceneProbe({
    renderer,
    scene,
    camera,
    sunLight: keyLight,
    look: activeArtRecipe.family,
    getHeroObject: () => boatRoot,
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
      accumulator = Math.min(accumulator + rawDt, HARBOR_FIXED_DT * 5);
      while (accumulator >= HARBOR_FIXED_DT) {
        accumulator -= HARBOR_FIXED_DT;
        stepSimulationOnce();
        if (phase !== "playing") {
          accumulator = 0;
          break;
        }
      }
    } else if (phase !== "playing") {
      cameraStager.step(rawDt);
      syncCameraAndVisuals(false, rawDt);
    }

    renderFrame();
  }
  rafId = requestAnimationFrame(animate);

  const dispose = (ev: PageTransitionEvent) => {
    if (ev.persisted) return;
    window.removeEventListener("pagehide", dispose);
    inputBindings.abort();
    clearAllInputs();
    cancelAnimationFrame(rafId);
    detachSceneProbe();
    cleanupStageBridge();
    const hookHost = window as unknown as { __PRESSMAKE__?: typeof pressmakeHook };
    if (hookHost.__PRESSMAKE__ === pressmakeHook) delete hookHost.__PRESSMAKE__;
    eventAudio.dispose();
    ownedAudioCtx = null;
    reactiveWater.dispose();
    stageMaterials.dispose();
    const geometries = new Set<THREE.BufferGeometry>([hullGeo]);
    const materials = new Set<THREE.Material>();
    worldRoot.traverse((obj) => {
      const mesh = obj as THREE.Mesh;
      if (!mesh.isMesh) return;
      geometries.add(mesh.geometry);
      for (const m of Array.isArray(mesh.material) ? mesh.material : [mesh.material]) materials.add(m);
    });
    skyDome.geometry.dispose();
    (skyDome.material as THREE.Material).dispose();
    for (const g of geometries) g.dispose();
    for (const m of materials) m.dispose();
    keyLight.shadow.dispose();
    renderer.dispose();
  };
  window.addEventListener("pagehide", dispose);
}

bootHarborPostPilot();
