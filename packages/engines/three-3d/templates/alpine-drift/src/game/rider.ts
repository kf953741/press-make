import * as THREE from "three";
import { GLTFLoader } from "three/addons/loaders/GLTFLoader.js";
import { createInlineDracoLoader } from "@pressmake/three-runtime";
import { DEFAULT_RIDERS, type Phase, type RiderId, type RiderManifestEntry } from "./types.js";

export interface NozzlePose {
  position: THREE.Vector3;
  direction: THREE.Vector3;
  exitRadius: number;
}

interface NozzleSpecEntry {
  parent?: string;
  position?: number[];
  direction?: number[];
  exit_radius?: number;
  model_position?: number[];
  model_direction?: number[];
}

interface RiderSpec {
  id?: string;
  name?: string;
  palette?: Record<string, { srgb?: string; linear?: number[] }>;
  nozzles?: {
    L?: NozzleSpecEntry;
    R?: NozzleSpecEntry;
  };
  heights?: {
    helmet_top?: number;
    total?: number;
  };
}

export interface RiderPoseInput {
  speed: number;
  carveAngle: number;
  yaw: number;
  pitch: number;
  grounded: boolean;
  boosting: boolean;
  airTime: number;
  spinAngle: number;
  landingImpact: number;
  boostCharge: number;
  phase: Phase;
  time: number;
  reducedMotion: boolean;
}

interface BoneRest {
  bone: THREE.Bone;
  pos: THREE.Vector3;
  quat: THREE.Quaternion;
  invWorldQuat: THREE.Quaternion;
}

interface IkLockOffset {
  ikBone: THREE.Bone;
  parentBone: THREE.Object3D;
  driverBone: THREE.Bone;
  offsetInDriver: THREE.Matrix4;
}

interface CelUniforms {
  uSunDir: { value: THREE.Vector3 };
  uTime: { value: number };
  uWindStrength: { value: number };
  uFuel: { value: number };
  uBoosting: { value: number };
  uAccentColor: { value: THREE.Color };
  uRimColor: { value: THREE.Color };
  uFogColor: { value: THREE.Color };
  uFogNear: { value: number };
  uFogFar: { value: number };
}

interface OutlineUniforms {
  uTime: { value: number };
  uWindStrength: { value: number };
  uOutlineWidth: { value: number };
  uInkColor: { value: THREE.Color };
  uFogColor: { value: THREE.Color };
  uFogNear: { value: number };
  uFogFar: { value: number };
}

interface LoadedHeroAssets {
  id: RiderId;
  bodyGroup: THREE.Group;
  boardGroup: THREE.Group;
  bodyBones: Map<string, BoneRest>;
  boardBones: Map<string, BoneRest>;
  chestBone: THREE.Bone | null;
  handLocks: IkLockOffset[];
  footLocks: IkLockOffset[];
  restFootY: number;
  nozzles: {
    L: { localPos: THREE.Vector3; localDir: THREE.Vector3; exitRadius: number };
    R: { localPos: THREE.Vector3; localDir: THREE.Vector3; exitRadius: number };
  };
  celUniforms: CelUniforms;
  outlineUniforms: OutlineUniforms;
}

const SUN_DIR = new THREE.Vector3(0.54, 0.78, 0.31).normalize();
const ALPINE_FOG = new THREE.Color("#D8EEFF");
const RIM_COLOR = new THREE.Color("#E4F4FF");
const AXIS_X = new THREE.Vector3(1, 0, 0);
const AXIS_Y = new THREE.Vector3(0, 1, 0);
const AXIS_Z = new THREE.Vector3(0, 0, 1);

const CEL_VERT = /* glsl */ `
#include <common>
#include <skinning_pars_vertex>

#ifndef USE_UV1
attribute vec2 uv1;
#endif
#if !defined(USE_COLOR_ALPHA) && !defined(USE_COLOR)
attribute vec4 color;
#endif

uniform float uTime;
uniform float uWindStrength;

varying vec3 vWorldNormal;
varying vec3 vWorldPos;
varying vec3 vBaseColor;
varying vec2 vUv;
varying vec2 vUv1;
varying float vFogDepth;

void main() {
  #if defined(USE_COLOR_ALPHA)
    vec4 vtxCol = color;
  #elif defined(USE_COLOR)
    vec4 vtxCol = vec4(color, 0.0);
  #else
    vec4 vtxCol = color;
  #endif

  vec3 objectNormal = vec3(normal);
  vec3 transformed = vec3(position);

  float scarfWeight = vtxCol.a;
  if (scarfWeight > 0.03) {
    float phase = uTime * 11.5 - transformed.z * 9.0 + transformed.y * 5.0;
    float flutter = sin(phase) * 0.032 + cos(phase * 1.7 + 1.1) * 0.015;
    transformed.x += flutter * scarfWeight * uWindStrength;
    transformed.y += sin(phase * 1.3) * 0.014 * scarfWeight * uWindStrength;
    transformed.z -= (0.025 + 0.018 * sin(phase * 0.9)) * scarfWeight * uWindStrength;
  }

  #include <skinbase_vertex>
  #include <skinnormal_vertex>
  #include <skinning_vertex>

  vec4 worldPosition = modelMatrix * vec4(transformed, 1.0);
  vec4 mvPosition = viewMatrix * worldPosition;
  gl_Position = projectionMatrix * mvPosition;

  vWorldPos = worldPosition.xyz;
  vWorldNormal = normalize(mat3(modelMatrix) * objectNormal + vec3(0.0, 0.0001, 0.0));
  vBaseColor = vtxCol.rgb;
  vUv = uv;
  vUv1 = uv1;
  vFogDepth = -mvPosition.z;
}
`;

const CEL_FRAG = /* glsl */ `
uniform vec3 uSunDir;
uniform float uTime;
uniform float uFuel;
uniform float uBoosting;
uniform vec3 uAccentColor;
uniform vec3 uRimColor;
uniform vec3 uFogColor;
uniform float uFogNear;
uniform float uFogFar;

varying vec3 vWorldNormal;
varying vec3 vWorldPos;
varying vec3 vBaseColor;
varying vec2 vUv;
varying vec2 vUv1;
varying float vFogDepth;

vec3 boostSaturation(vec3 c, float sat) {
  float luma = dot(c, vec3(0.2126, 0.7152, 0.0722));
  return max(vec3(0.0), mix(vec3(luma), c, sat));
}

void main() {
  vec3 N = normalize(vWorldNormal);
  vec3 V = normalize(cameraPosition - vWorldPos);
  vec3 L = normalize(uSunDir);

  float matId = vUv1.x * 255.0;
  float fuelThreshold = vUv1.y;
  float emissiveMask = vUv.y;

  vec3 outColor;

  if (fuelThreshold > 0.05) {
    float lit = smoothstep(fuelThreshold - 0.10, fuelThreshold - 0.04, uFuel);
    float lowPulse = uFuel < 0.28 ? (0.72 + 0.28 * sin(uTime * 14.0)) : 1.0;
    vec3 cellLit = max(vBaseColor, uAccentColor * 0.78) * (1.75 + 0.45 * uBoosting) * lowPulse;
    vec3 cellOff = vec3(0.028, 0.036, 0.055);
    outColor = mix(cellOff, cellLit, lit);
  } else if (emissiveMask > 0.42) {
    float fresnel = pow(1.0 - max(dot(N, V), 0.0), 2.2);
    vec3 glowBase = max(vBaseColor, uAccentColor * 0.42);
    outColor = glowBase * (1.42 + 0.48 * uBoosting + 0.25 * fresnel) + vec3(0.14) * fresnel;
  } else {
    vec3 base = boostSaturation(vBaseColor, 1.18);
    // Gentle dark-tone lift so sculpted obsidian armor facets pop cleanly over sunlit snow
    base = mix(base, base * 1.16 + vec3(0.012, 0.015, 0.024), 0.36);

    float ndotl = dot(N, L);
    float celStep = smoothstep(-0.06, 0.14, ndotl);
    float midHighlight = smoothstep(0.45, 0.72, ndotl);

    vec3 warmSun = vec3(1.16, 1.13, 1.06);
    vec3 coolShadow = vec3(0.52, 0.64, 0.84);
    vec3 litTint = mix(coolShadow, warmSun, celStep);
    litTint += vec3(0.10, 0.10, 0.08) * midHighlight;

    outColor = base * litTint;

    // Crisp anime specular accent band on armor metal (matId ~1) and ride deck (matId ~5)
    bool isGlossy = (matId > 0.5 && matId < 1.5) || (matId > 4.5 && matId < 5.5);
    if (isGlossy) {
      vec3 H = normalize(L + V);
      float spec = smoothstep(0.68, 0.78, max(dot(N, H), 0.0));
      outColor += mix(vec3(0.28), base * 0.65 + vec3(0.22), 0.5) * spec * 0.62;
    }

    // Upward alpine snow bounce + cool sky Fresnel rim light
    float snowBounce = max(0.0, -N.y) * 0.24;
    outColor += base * vec3(0.55, 0.78, 1.0) * snowBounce + vec3(0.025, 0.042, 0.068) * snowBounce;

    float rim = pow(1.0 - max(dot(N, V), 0.0), 3.0) * smoothstep(-0.2, 0.6, ndotl + 0.35);
    outColor += uRimColor * rim * 0.34;
  }

  float fogFactor = smoothstep(uFogNear, uFogFar, vFogDepth) * 0.55;
  outColor = mix(outColor, uFogColor, fogFactor);

  gl_FragColor = vec4(outColor, 1.0);
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
}
`;

const OUTLINE_VERT = /* glsl */ `
#include <common>
#include <skinning_pars_vertex>

attribute vec3 _smoothnormal;
#if !defined(USE_COLOR_ALPHA) && !defined(USE_COLOR)
attribute vec4 color;
#endif

uniform float uTime;
uniform float uWindStrength;
uniform float uOutlineWidth;

varying float vInkWeight;
varying float vFogDepth;

void main() {
  #if defined(USE_COLOR_ALPHA)
    vec4 vtxCol = color;
  #elif defined(USE_COLOR)
    vec4 vtxCol = vec4(color, 0.0);
  #else
    vec4 vtxCol = color;
  #endif

  vec3 objectNormal = length(_smoothnormal) > 0.001 ? _smoothnormal : vec3(normal);
  vec3 transformed = vec3(position);

  float scarfWeight = vtxCol.a;
  if (scarfWeight > 0.03) {
    float phase = uTime * 11.5 - transformed.z * 9.0 + transformed.y * 5.0;
    float flutter = sin(phase) * 0.032 + cos(phase * 1.7 + 1.1) * 0.015;
    transformed.x += flutter * scarfWeight * uWindStrength;
    transformed.y += sin(phase * 1.3) * 0.014 * scarfWeight * uWindStrength;
    transformed.z -= (0.025 + 0.018 * sin(phase * 0.9)) * scarfWeight * uWindStrength;
  }

  #include <skinbase_vertex>
  #include <skinnormal_vertex>
  #include <skinning_vertex>

  float inkWeight = uv.x;
  vec3 worldBase = (modelMatrix * vec4(transformed, 1.0)).xyz;
  float camDist = length(cameraPosition - worldBase);
  float width = inkWeight * (uOutlineWidth + clamp((camDist - 3.5) * 0.00055, 0.0, 0.0065));
  transformed += normalize(objectNormal + vec3(0.0, 0.0001, 0.0)) * width;

  vec4 mvPosition = modelViewMatrix * vec4(transformed, 1.0);
  gl_Position = projectionMatrix * mvPosition;
  vInkWeight = inkWeight;
  vFogDepth = -mvPosition.z;
}
`;

const OUTLINE_FRAG = /* glsl */ `
uniform vec3 uInkColor;
uniform vec3 uFogColor;
uniform float uFogNear;
uniform float uFogFar;

varying float vInkWeight;
varying float vFogDepth;

void main() {
  if (vInkWeight < 0.04) discard;
  float fogFactor = smoothstep(uFogNear, uFogFar, vFogDepth) * 0.55;
  vec3 col = mix(uInkColor, uFogColor, fogFactor);
  gl_FragColor = vec4(col, 1.0);
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
}
`;

function entryFor(id: RiderId): RiderManifestEntry {
  return DEFAULT_RIDERS.find((r) => r.id === id) ?? DEFAULT_RIDERS[0]!;
}

function ensureCustomAttributes(geometry: THREE.BufferGeometry): void {
  const pos = geometry.getAttribute("position");
  if (!pos) return;
  const count = pos.count;
  if (!geometry.getAttribute("uv")) {
    const uvArr = new Float32Array(count * 2);
    for (let i = 0; i < count; i++) {
      uvArr[i * 2] = 0.85;
      uvArr[i * 2 + 1] = 0;
    }
    geometry.setAttribute("uv", new THREE.BufferAttribute(uvArr, 2));
  }
  if (!geometry.getAttribute("uv1")) {
    geometry.setAttribute("uv1", new THREE.BufferAttribute(new Float32Array(count * 2), 2));
  }
  if (!geometry.getAttribute("color")) {
    const colArr = new Float32Array(count * 4);
    for (let i = 0; i < count; i++) {
      colArr[i * 4] = 0.8;
      colArr[i * 4 + 1] = 0.85;
      colArr[i * 4 + 2] = 0.92;
      colArr[i * 4 + 3] = 0;
    }
    geometry.setAttribute("color", new THREE.BufferAttribute(colArr, 4));
  }
  if (!geometry.getAttribute("_smoothnormal")) {
    const norm = geometry.getAttribute("normal");
    if (norm) {
      geometry.setAttribute("_smoothnormal", norm);
    }
  }
}

function applyCelAndOutlines(
  group: THREE.Group,
  celMat: THREE.ShaderMaterial,
  outlineMat: THREE.ShaderMaterial,
): void {
  const skinnedMeshes: THREE.SkinnedMesh[] = [];
  const staticMeshes: THREE.Mesh[] = [];

  group.traverse((obj) => {
    if (obj instanceof THREE.SkinnedMesh) {
      skinnedMeshes.push(obj);
    } else if (obj instanceof THREE.Mesh) {
      staticMeshes.push(obj);
    }
  });

  for (const mesh of skinnedMeshes) {
    ensureCustomAttributes(mesh.geometry);
    mesh.material = celMat;
    mesh.castShadow = true;
    mesh.receiveShadow = true;
    mesh.frustumCulled = false;

    const outline = new THREE.SkinnedMesh(mesh.geometry, outlineMat);
    outline.name = `${mesh.name}_outline`;
    outline.position.copy(mesh.position);
    outline.quaternion.copy(mesh.quaternion);
    outline.scale.copy(mesh.scale);
    outline.bind(mesh.skeleton, mesh.bindMatrix);
    outline.frustumCulled = false;
    outline.castShadow = false;
    outline.receiveShadow = false;
    mesh.parent?.add(outline);
  }

  for (const mesh of staticMeshes) {
    ensureCustomAttributes(mesh.geometry);
    mesh.material = celMat;
    mesh.castShadow = true;
    mesh.receiveShadow = true;
    mesh.frustumCulled = false;

    const outline = new THREE.Mesh(mesh.geometry, outlineMat);
    outline.name = `${mesh.name}_outline`;
    outline.position.copy(mesh.position);
    outline.quaternion.copy(mesh.quaternion);
    outline.scale.copy(mesh.scale);
    outline.frustumCulled = false;
    outline.castShadow = false;
    outline.receiveShadow = false;
    mesh.parent?.add(outline);
  }
}

function collectBones(group: THREE.Group): Map<string, BoneRest> {
  const map = new Map<string, BoneRest>();
  group.updateMatrixWorld(true);
  const worldQ = new THREE.Quaternion();
  group.traverse((obj) => {
    if (obj instanceof THREE.Bone) {
      obj.getWorldQuaternion(worldQ);
      map.set(obj.name, {
        bone: obj,
        pos: obj.position.clone(),
        quat: obj.quaternion.clone(),
        invWorldQuat: worldQ.clone().invert(),
      });
    }
  });
  return map;
}

function buildIkLocks(bones: Map<string, BoneRest>, pairs: readonly [string, string][]): IkLockOffset[] {
  const locks: IkLockOffset[] = [];
  const invDriver = new THREE.Matrix4();
  for (const [ikName, driverName] of pairs) {
    const ik = bones.get(ikName)?.bone;
    const driver = bones.get(driverName)?.bone;
    if (!ik || !driver || !ik.parent) continue;
    invDriver.copy(driver.matrixWorld).invert();
    const offsetInDriver = invDriver.clone().multiply(ik.matrixWorld);
    locks.push({
      ikBone: ik,
      parentBone: ik.parent,
      driverBone: driver,
      offsetInDriver,
    });
  }
  return locks;
}

function buildPlaceholderSilhouette(): {
  group: THREE.Group;
  setColors: (accent: string, secondary: string, ink: string) => void;
} {
  const group = new THREE.Group();
  group.name = "rider-placeholder";

  const suitMat = new THREE.MeshToonMaterial({ color: "#252B3B" });
  const accentMat = new THREE.MeshToonMaterial({ color: "#FF2244" });
  const inkMat = new THREE.MeshBasicMaterial({ color: "#160712" });

  const board = new THREE.Mesh(new THREE.BoxGeometry(0.32, 0.05, 1.48), accentMat);
  board.position.set(0, 0.04, 0);
  board.castShadow = true;
  group.add(board);

  const torso = new THREE.Mesh(new THREE.CapsuleGeometry(0.18, 0.42, 6, 12), suitMat);
  torso.position.set(0, 0.96, 0);
  torso.castShadow = true;
  group.add(torso);

  const head = new THREE.Mesh(new THREE.SphereGeometry(0.16, 14, 10), suitMat);
  head.position.set(0, 1.38, 0.02);
  head.castShadow = true;
  group.add(head);

  const visor = new THREE.Mesh(new THREE.BoxGeometry(0.24, 0.08, 0.14), accentMat);
  visor.position.set(0, 1.38, 0.11);
  group.add(visor);

  const pack = new THREE.Mesh(new THREE.BoxGeometry(0.34, 0.34, 0.18), inkMat);
  pack.position.set(0, 1.04, -0.22);
  group.add(pack);

  const legGeo = new THREE.CapsuleGeometry(0.08, 0.42, 4, 8);
  const legL = new THREE.Mesh(legGeo, inkMat);
  legL.position.set(0.11, 0.44, 0.14);
  legL.rotation.x = 0.22;
  group.add(legL);
  const legR = new THREE.Mesh(legGeo, inkMat);
  legR.position.set(-0.11, 0.44, -0.14);
  legR.rotation.x = -0.22;
  group.add(legR);

  return {
    group,
    setColors(accent: string, secondary: string, ink: string) {
      accentMat.color.set(accent);
      suitMat.color.set(secondary);
      inkMat.color.set(ink);
    },
  };
}

export interface RiderController {
  readonly root: THREE.Group;
  readonly ready: Promise<void>;
  getRiderId(): RiderId;
  getEntry(): RiderManifestEntry;
  isModelLoaded(): boolean;
  setRider(id: RiderId): Promise<void>;
  update(pose: RiderPoseInput, dt: number): void;
  getNozzleWorldPoses(): { L: NozzlePose; R: NozzlePose };
  getBoardEdgeWorldPos(carveSide: number, target: THREE.Vector3): THREE.Vector3;
  dispose(): void;
}

export function createRiderController(initialId: RiderId): RiderController {
  const root = new THREE.Group();
  root.name = "player-rider";

  // Model GLB faces +Z; rotating pivot by PI aligns nose downhill (-Z) when rider yaw == 0.
  const modelPivot = new THREE.Group();
  modelPivot.name = "rider-model-pivot";
  modelPivot.rotation.y = Math.PI;
  root.add(modelPivot);

  const placeholder = buildPlaceholderSilhouette();
  const initialEntry = entryFor(initialId);
  placeholder.setColors(initialEntry.accent, initialEntry.secondary, initialEntry.ink);
  modelPivot.add(placeholder.group);

  const loader = new GLTFLoader();
  loader.setDRACOLoader(createInlineDracoLoader() as unknown as Parameters<GLTFLoader["setDRACOLoader"]>[0]);
  const cache = new Map<RiderId, LoadedHeroAssets>();
  const inflight = new Map<RiderId, Promise<LoadedHeroAssets | null>>();

  let activeId: RiderId = initialId;
  let activeHero: LoadedHeroAssets | null = null;
  let loadSeq = 0;
  let smoothCarve = 0;
  let smoothBoost = 0;
  let smoothAir = 0;
  let smoothLanding = 0;

  const tmpAxis = new THREE.Vector3();
  const tmpQuat = new THREE.Quaternion();
  const tmpMat = new THREE.Matrix4();
  const tmpInvParent = new THREE.Matrix4();
  const tmpPos = new THREE.Vector3();
  const tmpScale = new THREE.Vector3();
  const tmpFootL = new THREE.Vector3();
  const tmpFootR = new THREE.Vector3();

  const nozzleOutL: NozzlePose = {
    position: new THREE.Vector3(),
    direction: new THREE.Vector3(0.3, -0.6, 0.7).normalize(),
    exitRadius: 0.056,
  };
  const nozzleOutR: NozzlePose = {
    position: new THREE.Vector3(),
    direction: new THREE.Vector3(-0.3, -0.6, 0.7).normalize(),
    exitRadius: 0.056,
  };

  function applyModelDelta(rest: BoneRest | undefined, axis: THREE.Vector3, angle: number): void {
    if (!rest || Math.abs(angle) < 1e-5) return;
    tmpAxis.copy(axis).applyQuaternion(rest.invWorldQuat).normalize();
    tmpQuat.setFromAxisAngle(tmpAxis, angle);
    rest.bone.quaternion.multiply(tmpQuat);
  }

  function applyIkLocks(locks: readonly IkLockOffset[]): void {
    for (const lock of locks) {
      lock.driverBone.updateWorldMatrix(true, false);
      lock.parentBone.updateWorldMatrix(true, false);
      tmpInvParent.copy(lock.parentBone.matrixWorld).invert();
      tmpMat.multiplyMatrices(tmpInvParent, lock.driverBone.matrixWorld).multiply(lock.offsetInDriver);
      tmpMat.decompose(tmpPos, tmpQuat, tmpScale);
      lock.ikBone.position.copy(tmpPos);
      lock.ikBone.quaternion.copy(tmpQuat);
    }
  }

  async function fetchSpec(id: RiderId): Promise<RiderSpec | null> {
    try {
      const res = await fetch(`./assets/fb/riders/${id}/drifter.json`);
      return res.ok ? (await res.json()) as RiderSpec : null;
    } catch {
      return null;
    }
  }

  async function loadHeroAssets(id: RiderId): Promise<LoadedHeroAssets | null> {
    const existing = cache.get(id);
    if (existing) return existing;
    const pending = inflight.get(id);
    if (pending) return pending;

    const task = (async (): Promise<LoadedHeroAssets | null> => {
      try {
        const [bodyGltf, boardGltf, spec] = await Promise.all([
          loader.loadAsync(`./assets/fb/riders/${id}/drifter.glb`),
          loader.loadAsync(`./assets/fb/riders/${id}/board.glb`),
          fetchSpec(id),
        ]);

        const entry = entryFor(id);
        const celUniforms: CelUniforms = {
          uSunDir: { value: SUN_DIR.clone() },
          uTime: { value: 0 },
          uWindStrength: { value: 0.5 },
          uFuel: { value: 1 },
          uBoosting: { value: 0 },
          uAccentColor: { value: new THREE.Color(entry.accent) },
          uRimColor: { value: RIM_COLOR.clone() },
          uFogColor: { value: ALPINE_FOG.clone() },
          uFogNear: { value: 95 },
          uFogFar: { value: 380 },
        };
        const outlineUniforms: OutlineUniforms = {
          uTime: { value: 0 },
          uWindStrength: { value: 0.5 },
          uOutlineWidth: { value: 0.0085 },
          uInkColor: { value: new THREE.Color(entry.ink) },
          uFogColor: { value: ALPINE_FOG.clone() },
          uFogNear: { value: 95 },
          uFogFar: { value: 380 },
        };

        const celMat = new THREE.ShaderMaterial({
          vertexShader: CEL_VERT,
          fragmentShader: CEL_FRAG,
          uniforms: celUniforms as unknown as Record<string, THREE.IUniform>,
          vertexColors: true,
        });
        const outlineMat = new THREE.ShaderMaterial({
          vertexShader: OUTLINE_VERT,
          fragmentShader: OUTLINE_FRAG,
          uniforms: outlineUniforms as unknown as Record<string, THREE.IUniform>,
          side: THREE.BackSide,
          vertexColors: true,
        });

        const bodyGroup = bodyGltf.scene;
        bodyGroup.name = `hero-body-${id}`;
        applyCelAndOutlines(bodyGroup, celMat, outlineMat);

        const boardGroup = boardGltf.scene;
        boardGroup.name = `hero-board-${id}`;
        applyCelAndOutlines(boardGroup, celMat, outlineMat);

        const bodyBones = collectBones(bodyGroup);
        const boardBones = collectBones(boardGroup);
        const chestBone = bodyBones.get("Chest")?.bone ?? null;

        const handLocks = buildIkLocks(bodyBones, [
          ["Hand_IK.L", "Arm_Lower.L"],
          ["Hand_IK.R", "Arm_Lower.R"],
        ]);
        const footLocks = buildIkLocks(bodyBones, [
          ["Leg_IK.L", "Leg_Lower.L"],
          ["Leg_IK.R", "Leg_Lower.R"],
        ]);

        const footL = bodyBones.get("foot.L")?.bone;
        const footR = bodyBones.get("foot.R")?.bone;
        bodyGroup.updateMatrixWorld(true);
        let restFootY = 0.145;
        if (footL && footR) {
          footL.getWorldPosition(tmpFootL);
          footR.getWorldPosition(tmpFootR);
          restFootY = (tmpFootL.y + tmpFootR.y) * 0.5;
        }

        const parseNozzle = (n: NozzleSpecEntry | undefined, sideSign: number) => {
          const p = n?.position;
          const d = n?.direction;
          const localPos =
            Array.isArray(p) && p.length >= 3
              ? new THREE.Vector3(p[0] ?? 0, p[1] ?? 0, p[2] ?? 0)
              : new THREE.Vector3(sideSign * 0.19, -0.14, -0.32);
          const localDir =
            Array.isArray(d) && d.length >= 3
              ? new THREE.Vector3(d[0] ?? 0, d[1] ?? -0.6, d[2] ?? -0.7).normalize()
              : new THREE.Vector3(sideSign * 0.32, -0.64, -0.7).normalize();
          const exitRadius = typeof n?.exit_radius === "number" && n.exit_radius > 0.01 ? n.exit_radius : 0.056;
          return { localPos, localDir, exitRadius };
        };

        const loaded: LoadedHeroAssets = {
          id,
          bodyGroup,
          boardGroup,
          bodyBones,
          boardBones,
          chestBone,
          handLocks,
          footLocks,
          restFootY,
          nozzles: {
            L: parseNozzle(spec?.nozzles?.L, 1),
            R: parseNozzle(spec?.nozzles?.R, -1),
          },
          celUniforms,
          outlineUniforms,
        };
        cache.set(id, loaded);
        return loaded;
      } catch {
        return null;
      } finally {
        inflight.delete(id);
      }
    })();

    inflight.set(id, task);
    return task;
  }

  function mountHero(hero: LoadedHeroAssets): void {
    if (activeHero && activeHero !== hero) {
      modelPivot.remove(activeHero.bodyGroup);
      modelPivot.remove(activeHero.boardGroup);
    }
    if (hero.bodyGroup.parent !== modelPivot) modelPivot.add(hero.bodyGroup);
    if (hero.boardGroup.parent !== modelPivot) modelPivot.add(hero.boardGroup);
    placeholder.group.visible = false;
    activeHero = hero;
  }

  async function setRider(id: RiderId): Promise<void> {
    activeId = id;
    const entry = entryFor(id);
    placeholder.setColors(entry.accent, entry.secondary, entry.ink);

    const mySeq = ++loadSeq;
    const cached = cache.get(id);
    if (cached) {
      mountHero(cached);
      return;
    }

    const loaded = await loadHeroAssets(id);
    if (loaded && mySeq === loadSeq) {
      mountHero(loaded);
    }
  }

  const ready = setRider(initialId).then(() => {});

  function update(pose: RiderPoseInput, dt: number): void {
    const clampDt = Math.min(Math.max(dt, 0), 0.08);
    const blend = 1 - Math.exp(-11 * clampDt);
    smoothCarve += (pose.carveAngle - smoothCarve) * blend;
    smoothBoost += ((pose.boosting ? 1 : 0) - smoothBoost) * (1 - Math.exp(-13 * clampDt));
    smoothAir += ((pose.grounded ? 0 : 1) - smoothAir) * (1 - Math.exp(-10 * clampDt));
    smoothLanding = Math.max(smoothLanding * Math.exp(-9.5 * clampDt), pose.landingImpact);

    const carveRoll = THREE.MathUtils.clamp(smoothCarve * 0.42, -0.52, 0.52);
    const spin = pose.grounded ? 0 : pose.spinAngle;
    modelPivot.rotation.set(0, Math.PI + spin, 0);
    modelPivot.rotation.z = -carveRoll;

    if (!activeHero) {
      placeholder.group.position.y = pose.phase === "menu" ? Math.sin(pose.time * 2.2) * 0.025 : 0;
      return;
    }

    const { bodyGroup, bodyBones, boardBones, handLocks, footLocks, celUniforms, outlineUniforms } = activeHero;
    const isMenu = pose.phase === "menu";
    const isCleared = pose.phase === "cleared";
    const speedNorm = THREE.MathUtils.clamp(pose.speed / 38, 0, 1.3);
    const breathe = Math.sin(pose.time * (isMenu ? 2.1 : 3.8));
    const windStrength = isMenu ? 0.42 : 0.45 + speedNorm * 0.95 + smoothBoost * 0.65;

    celUniforms.uTime.value = pose.time;
    celUniforms.uWindStrength.value = windStrength;
    celUniforms.uFuel.value = THREE.MathUtils.clamp(pose.boostCharge, 0, 1);
    celUniforms.uBoosting.value = smoothBoost;
    outlineUniforms.uTime.value = pose.time;
    outlineUniforms.uWindStrength.value = windStrength;

    for (const rest of bodyBones.values()) {
      rest.bone.position.copy(rest.pos);
      rest.bone.quaternion.copy(rest.quat);
    }
    for (const rest of boardBones.values()) {
      rest.bone.position.copy(rest.pos);
      rest.bone.quaternion.copy(rest.quat);
    }

    const stanceYaw = isMenu
      ? -0.28 + Math.sin(pose.time * 0.7) * 0.04
      : isCleared
        ? -0.30
        : -0.92 + smoothCarve * 0.18;
    bodyGroup.rotation.set(0, stanceYaw, 0);
    bodyGroup.position.set(0, 0, 0);

    const kneeBend = isMenu
      ? 0.24 + breathe * 0.025
      : 0.56 + speedNorm * 0.16 + Math.abs(smoothCarve) * 0.22 + smoothBoost * 0.28 + smoothLanding * 0.46 + smoothAir * 0.30;
    const torsoPitch = isMenu
      ? 0.07 + breathe * 0.02
      : 0.34 + Math.abs(smoothCarve) * 0.14 + smoothBoost * 0.38 + smoothLanding * 0.22 + smoothAir * 0.18;
    const counterYaw = -stanceYaw * (isMenu ? 0.52 : 0.48);
    const headCounterYaw = -stanceYaw * (isMenu ? 0.48 : 0.52) + smoothCarve * 0.26;
    const leanRoll = isMenu ? 0.03 * Math.sin(pose.time * 1.1) : -smoothCarve * 0.32;

    const hip = bodyBones.get("Hip");
    if (hip) {
      hip.bone.position.y = hip.pos.y - kneeBend * 0.24;
      applyModelDelta(hip, AXIS_X, torsoPitch * 0.25);
      applyModelDelta(hip, AXIS_Z, leanRoll * 0.45);
    }

    const legUL = bodyBones.get("Leg_Upper.L");
    const legLL = bodyBones.get("Leg_Lower.L");
    const legUR = bodyBones.get("Leg_Upper.R");
    const legLR = bodyBones.get("Leg_Lower.R");

    const stanceSpread = isMenu ? 0.07 : 0.14;
    applyModelDelta(legUL, AXIS_Z, stanceSpread);
    applyModelDelta(legUR, AXIS_Z, -stanceSpread);
    applyModelDelta(legUL, AXIS_X, -kneeBend * 0.65 - smoothAir * 0.22);
    applyModelDelta(legUR, AXIS_X, -kneeBend * 0.58 - smoothAir * 0.22);
    applyModelDelta(legLL, AXIS_X, kneeBend * 1.25 + smoothAir * 0.36);
    applyModelDelta(legLR, AXIS_X, kneeBend * 1.18 + smoothAir * 0.36);

    applyModelDelta(bodyBones.get("Spine1"), AXIS_Y, counterYaw * 0.45);
    applyModelDelta(bodyBones.get("Spine1"), AXIS_X, torsoPitch * 0.38);
    applyModelDelta(bodyBones.get("Spine2"), AXIS_Y, counterYaw * 0.32);
    applyModelDelta(bodyBones.get("Spine2"), AXIS_X, torsoPitch * 0.32);
    applyModelDelta(bodyBones.get("Spine2"), AXIS_Z, leanRoll * 0.42);
    applyModelDelta(bodyBones.get("Chest"), AXIS_Y, counterYaw * 0.23);
    applyModelDelta(bodyBones.get("Chest"), AXIS_X, torsoPitch * 0.24);
    applyModelDelta(bodyBones.get("Chest"), AXIS_Z, leanRoll * 0.35);

    applyModelDelta(bodyBones.get("Neck"), AXIS_Y, headCounterYaw * 0.42);
    applyModelDelta(bodyBones.get("Neck"), AXIS_X, -torsoPitch * 0.36);
    applyModelDelta(bodyBones.get("Head"), AXIS_Y, headCounterYaw * 0.58);
    applyModelDelta(bodyBones.get("Head"), AXIS_X, -torsoPitch * 0.38 + (isMenu ? 0.02 * breathe : 0));

    const armUL = bodyBones.get("Arm_Upper.L");
    const armLL = bodyBones.get("Arm_Lower.L");
    const armUR = bodyBones.get("Arm_Upper.R");
    const armLR = bodyBones.get("Arm_Lower.R");

    const armRaise = isMenu ? 0.10 + breathe * 0.03 : 0.34 - smoothBoost * 0.26 + smoothAir * 0.28;
    const armSweep = isMenu ? -0.06 : -0.14 - smoothBoost * 0.36;
    const carveArmBias = isMenu ? 0 : smoothCarve * 0.26;

    applyModelDelta(armUL, AXIS_Z, armRaise + carveArmBias);
    applyModelDelta(armUL, AXIS_Y, armSweep + 0.18);
    applyModelDelta(armLL, AXIS_X, -0.35 - smoothAir * 0.35 - smoothBoost * 0.25);

    applyModelDelta(armUR, AXIS_Z, -armRaise + carveArmBias);
    applyModelDelta(armUR, AXIS_Y, -armSweep - 0.16);
    applyModelDelta(armLR, AXIS_X, -0.32 - smoothAir * 0.48 - smoothBoost * 0.22);

    root.updateMatrixWorld(true);
    applyIkLocks(handLocks);
    applyIkLocks(footLocks);
    root.updateMatrixWorld(true);

    const footL = bodyBones.get("foot.L")?.bone;
    const footR = bodyBones.get("foot.R")?.bone;
    if (footL && footR) {
      tmpFootL.set(0, 0, 0).applyMatrix4(footL.matrixWorld);
      tmpFootR.set(0, 0, 0).applyMatrix4(footR.matrixWorld);
      modelPivot.worldToLocal(tmpFootL);
      modelPivot.worldToLocal(tmpFootR);
      const avgFootY = (tmpFootL.y + tmpFootR.y) * 0.5;
      const yCorrection = THREE.MathUtils.clamp(activeHero.restFootY - avgFootY, -0.22, 0.42);
      bodyGroup.position.y = yCorrection;
    }

    const flex = smoothLanding * 0.16 - smoothAir * 0.08;
    applyModelDelta(boardBones.get("Front_Bend"), AXIS_X, -flex);
    applyModelDelta(boardBones.get("Back_Bend"), AXIS_X, flex);

    root.updateMatrixWorld(true);
  }

  function getNozzleWorldPoses(): { L: NozzlePose; R: NozzlePose } {
    if (activeHero && activeHero.chestBone) {
      activeHero.chestBone.updateWorldMatrix(true, false);
      const mat = activeHero.chestBone.matrixWorld;
      nozzleOutL.position.copy(activeHero.nozzles.L.localPos).applyMatrix4(mat);
      nozzleOutL.direction.copy(activeHero.nozzles.L.localDir).transformDirection(mat).normalize();
      nozzleOutL.exitRadius = activeHero.nozzles.L.exitRadius;

      nozzleOutR.position.copy(activeHero.nozzles.R.localPos).applyMatrix4(mat);
      nozzleOutR.direction.copy(activeHero.nozzles.R.localDir).transformDirection(mat).normalize();
      nozzleOutR.exitRadius = activeHero.nozzles.R.exitRadius;
      return { L: nozzleOutL, R: nozzleOutR };
    }

    modelPivot.updateWorldMatrix(true, false);
    const mat = modelPivot.matrixWorld;
    nozzleOutL.position.set(0.18, 0.92, -0.32).applyMatrix4(mat);
    nozzleOutL.direction.set(0.28, -0.58, -0.76).transformDirection(mat).normalize();
    nozzleOutL.exitRadius = 0.056;

    nozzleOutR.position.set(-0.18, 0.92, -0.32).applyMatrix4(mat);
    nozzleOutR.direction.set(-0.28, -0.58, -0.76).transformDirection(mat).normalize();
    nozzleOutR.exitRadius = 0.056;
    return { L: nozzleOutL, R: nozzleOutR };
  }

  function getBoardEdgeWorldPos(carveSide: number, target: THREE.Vector3): THREE.Vector3 {
    modelPivot.updateWorldMatrix(true, false);
    const side = carveSide >= 0 ? 1 : -1;
    return target.set(side * 0.17, 0.05, -0.34).applyMatrix4(modelPivot.matrixWorld);
  }

  function dispose(): void {
    for (const hero of cache.values()) {
      hero.bodyGroup.traverse((obj) => {
        if (obj instanceof THREE.Mesh) {
          obj.geometry.dispose();
          if (Array.isArray(obj.material)) obj.material.forEach((m) => m.dispose());
          else obj.material.dispose();
        }
      });
      hero.boardGroup.traverse((obj) => {
        if (obj instanceof THREE.Mesh) {
          obj.geometry.dispose();
          if (Array.isArray(obj.material)) obj.material.forEach((m) => m.dispose());
          else obj.material.dispose();
        }
      });
    }
    cache.clear();
  }

  return {
    root,
    ready,
    getRiderId: () => activeId,
    getEntry: () => entryFor(activeId),
    isModelLoaded: () => activeHero !== null,
    setRider,
    update,
    getNozzleWorldPoses,
    getBoardEdgeWorldPos,
    dispose,
  };
}
