import * as THREE from "three";
import * as SkeletonUtils from "three/addons/utils/SkeletonUtils.js";
import { loadActorWithContract, type ActorLoadStatus, type LoadedGlbAsset } from "./actor-loader.js";
import type { SplineRoadTrack } from "./arcade-car-physics.js";
import {
  attachSmoothOutline,
  createStylizedCelMaterial,
  getCelLightingController,
  type CelLightingController,
  type SmoothOutlineHandle,
} from "./cel-material.js";
import type { ContactBus, ContactEvent, Vec3Tuple } from "./contact-bus.js";
import { createSeededRng } from "./physics.js";
import type { CinemaLookPreset } from "./render-pipeline.js";
import { createStylizedArticulatedRig, type ActorContract } from "./rig-ik.js";
import {
  createDualTireSkidSystem,
  createNitroExhaustSystem,
  type DualSkidMarksHandle,
  type NitroExhaustHandle,
} from "./street-track.js";
import {
  createMergedCelSmoke,
  createUnboundGraffitiVfx,
  type MergedCelSmokeHandle,
  type UnboundGraffitiVfxHandle,
  type VfxVec3Like,
} from "./stylized-vfx.js";

export type HeroLookMode = CinemaLookPreset | "pbr";
export type HeroAssetKind = "vehicle" | "character" | "prop";
export type HeroRigStatus =
  | "articulated-wheels"
  | "skinned-rig"
  | "fused-single-mesh"
  | "static-prop";
export type HeroWheelFallbackMode = "none" | "accent-rims" | "auto";

export interface HeroActorContract extends ActorContract {
  readonly wheelNodes?: readonly string[];
  readonly wheelNodeIndices?: readonly number[];
  readonly meshCount?: number;
  readonly materialCount?: number;
  readonly rigStatus?: HeroRigStatus;
}

export interface HeroPresentationOptions {
  readonly glbUrl?: string;
  /** Supply the processed .actor.json URL to apply normalization and stable wheel metadata. */
  readonly contractUrl?: string;
  readonly contract?: HeroActorContract;
  /** Optional pre-built or already-loaded Object3D (adopted immediately without network fetch). */
  readonly model?: THREE.Object3D;
  readonly assetKind?: HeroAssetKind;
  readonly look?: HeroLookMode;
  /** Optional paint accent color applied to untextured verified body_paint slots or fallback hero. */
  readonly accentColor?: THREE.ColorRepresentation;
  /** Keep the artist's material colors/roles rather than applying the generic vehicle palette. */
  readonly preserveAuthoredMaterials?: boolean;
  readonly targetHeight?: number;
  readonly castShadow?: boolean;
  readonly receiveShadow?: boolean;
  /** Enable selective distance-compensated ink outlines (defaults true for stylized-cel). */
  readonly outline?: boolean;
  readonly outlineColor?: THREE.ColorRepresentation;
  readonly outlineThickness?: number;
  /** Attach a radial alpha-feathered surface-conforming contact shadow quad (default true). */
  readonly contactShadow?: boolean;
  readonly contactShadowOpacity?: number;
  /** Attach volumetric headlight haze cones & emissive brake/taillight glow (default true for vehicles). */
  readonly vehicleLights?: boolean;
  /** Behavior when a vehicle GLB is a fused single mesh with 0 separated wheel nodes. */
  readonly wheelFallback?: HeroWheelFallbackMode;
  /** Convenience flag: mount crisp rotating low-profile rim/tire accents on fused single-mesh vehicles. */
  readonly allowStaticBodyWithSpinningWheels?: boolean;
  readonly fallbackBuilder?: () => THREE.Group;
  readonly bindHumanoidPose?: boolean;
  /** Optional objectId tag applied to hero root/body so createSignatureEffects auto-filters ContactBus events. */
  readonly objectId?: string;
  /** Mount and animate a visible seated chibi driver (or custom GLB driver via SeatedDriverOptions). */
  readonly driver?: boolean | SeatedDriverOptions;
  readonly lighting?: CelLightingController;
  readonly onReady?: (handle: HeroPresentationHandle) => void;
}

export interface HeroWheelRigInfo {
  readonly rigStatus: HeroRigStatus;
  readonly articulated: boolean;
  readonly wheelCount: number;
  readonly frontWheelCount: number;
  readonly rearWheelCount: number;
  readonly wheelNodeNames: readonly string[];
  readonly usingFallbackAccents: boolean;
  readonly frontSteerPivots: readonly THREE.Group[];
  readonly wheelSpinPivots: readonly THREE.Group[];
  readonly wheelRadius: number;
}

export interface HeroMotionState {
  readonly speed: number;
  readonly steer?: number;
  readonly slip?: number;
  readonly brake?: number;
  readonly boost?: number;
  readonly dt: number;
  readonly groundNormal?: VfxVec3Like;
  readonly reducedMotion?: boolean;
}

export interface HeroPresentationInfo {
  readonly assetKind: HeroAssetKind;
  readonly rigStatus: HeroRigStatus;
  readonly triangleCount: number;
  readonly wheelCount: number;
  readonly texturesPreserved: number;
  readonly meshCount: number;
  readonly materialCount: number;
  readonly loadStatus: ActorLoadStatus;
  readonly articulatedWheels: boolean;
  readonly usingFallbackAccents: boolean;
  readonly outlineCount: number;
  readonly outlineThickness: number;
  readonly hasContactShadow: boolean;
  readonly hasHeadlightHaze: boolean;
  readonly hasTaillightGlow: boolean;
}

export interface HeroPresentationHandle {
  readonly root: THREE.Group;
  readonly body: THREE.Group;
  readonly wheelGroundGroup: THREE.Group;
  readonly contactShadow: THREE.Mesh | null;
  readonly headlightCones: THREE.Group | null;
  readonly taillightGlow: THREE.Group | null;
  readonly ready: Promise<HeroPresentationHandle>;
  readonly wheelRig: HeroWheelRigInfo;
  readonly driverHandle: SeatedDriverHandle | null;
  setMotion(motion: HeroMotionState): void;
  getHeroInfo(): HeroPresentationInfo;
  dispose(): void;
}

function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

function readVec3(src: VfxVec3Like, out: THREE.Vector3): THREE.Vector3 {
  if (src instanceof THREE.Vector3) return out.copy(src);
  return out.set(src[0], src[1], src[2]);
}

const WHEEL_EXCLUDE_SUBSTRINGS = [
  "steering",
  "wheel_well",
  "wheelwell",
  "wheel_arch",
  "wheelarch",
  "wheelhouse",
  "fender",
  "spoiler",
  "trim",
];
const WHEEL_TOKEN_PATTERN =
  /^(?:wheel|wheels|tire|tires|tyre|tyres|rim|rims|whl)(?:fl|fr|rl|rr|lf|rf|lr|l|r|\d+)?$/;

function isWheelName(name: string): boolean {
  const n = name.trim().toLowerCase();
  if (!n || WHEEL_EXCLUDE_SUBSTRINGS.some((bad) => n.includes(bad))) return false;
  return n.split(/[^a-z0-9]+/).some((tok) => tok.length > 0 && WHEEL_TOKEN_PATTERN.test(tok));
}

function isAuthoredOutline(mesh: THREE.Mesh): boolean {
  const materials = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
  return /outline|ink[_ -]?shell/i.test(mesh.name) ||
    mesh.userData.pressmakeOutline === true || mesh.userData.__pressmakeOutline === true ||
    materials.every(material => material.side === THREE.BackSide && !material.transparent);
}

function snapshotLocalTransform(node: THREE.Object3D) {
  return {
    node,
    parent: node.parent,
    siblingIndex: node.parent?.children.indexOf(node) ?? -1,
    position: node.position.clone(),
    rotation: node.rotation.clone(),
    scale: node.scale.clone(),
    matrix: node.matrix.clone(),
    matrixAutoUpdate: node.matrixAutoUpdate,
  };
}

function restoreLocalTransform(snapshot: ReturnType<typeof snapshotLocalTransform>): void {
  const { node, parent, siblingIndex, position, rotation, scale, matrix, matrixAutoUpdate } = snapshot;
  node.removeFromParent();
  if (parent) {
    parent.add(node);
    const addedIndex = parent.children.indexOf(node);
    if (addedIndex >= 0 && addedIndex !== siblingIndex) {
      parent.children.splice(addedIndex, 1);
      parent.children.splice(siblingIndex, 0, node);
    }
  }
  node.position.copy(position);
  node.rotation.copy(rotation);
  node.scale.copy(scale);
  node.matrix.copy(matrix);
  node.matrixAutoUpdate = matrixAutoUpdate;
  node.matrixWorldNeedsUpdate = true;
}

function collectHeroLocalBounds(model: THREE.Object3D) {
  const bounds = new Map<THREE.Object3D, THREE.Box3>();
  const matrices = new Map<THREE.Object3D, THREE.Matrix4>();
  const visit = (node: THREE.Object3D, parentMatrix: THREE.Matrix4): THREE.Box3 => {
    const box = new THREE.Box3();
    const mesh = node as THREE.Mesh;
    if ((mesh.isMesh && isAuthoredOutline(mesh)) || ["vfx", "effect", "contact-shadow"].includes(node.userData.pressmakeRole)) {
      return box;
    }
    if (node.matrixAutoUpdate) node.updateMatrix();
    const matrix = new THREE.Matrix4().multiplyMatrices(parentMatrix, node.matrix);
    matrices.set(node, matrix);
    if (mesh.isMesh && mesh.geometry) {
      const bounded = mesh as THREE.SkinnedMesh | THREE.InstancedMesh;
      if ((mesh as THREE.SkinnedMesh).isSkinnedMesh || (mesh as THREE.InstancedMesh).isInstancedMesh) {
        bounded.computeBoundingBox();
        if (bounded.boundingBox) box.copy(bounded.boundingBox).applyMatrix4(matrix);
      } else {
        if (!mesh.geometry.boundingBox) mesh.geometry.computeBoundingBox();
        if (mesh.geometry.boundingBox) box.copy(mesh.geometry.boundingBox).applyMatrix4(matrix);
      }
    }
    for (const child of node.children) box.union(visit(child, matrix));
    bounds.set(node, box);
    return box;
  };
  const modelBox = visit(model, new THREE.Matrix4());
  return { bounds, matrices, modelBox };
}

function findWheelHubs(
  model: THREE.Object3D, local: ReturnType<typeof collectHeroLocalBounds>,
  contract: HeroActorContract | null, allowGeometricFallback: boolean,
) {
  const { modelBox, bounds } = local;
  const fullSize = modelBox.getSize(new THREE.Vector3());
  const fullCenter = modelBox.getCenter(new THREE.Vector3());
  const names = new Set(Array.isArray(contract?.wheelNodes) ? contract.wheelNodes : []);
  const indices = new Set(Array.isArray(contract?.wheelNodeIndices) ? contract.wheelNodeIndices : []);
  const hasStableIndices = indices.size > 0;
  type Hub = { node: THREE.Object3D; center: THREE.Vector3; height: number; front: boolean; priority: number };
  const corners = new Map<number, Hub>();
  const find = (node: THREE.Object3D, parentHint: boolean, geometric: boolean) => {
    const box = bounds.get(node);
    if (!box || box.isEmpty()) return;
    const authoredName = typeof node.userData.pressmakeGlbNodeName === "string" ? node.userData.pressmakeGlbNodeName : node.name;
    const explicit = indices.has(node.userData.pressmakeGlbNodeIndex) ||
      (!hasStableIndices && (names.has(authoredName) || names.has(node.name)));
    const named = isWheelName(node.name) || isWheelName(authoredName);
    const hinted = explicit || named || parentHint;
    if (node !== model && (hinted || (geometric && (node as THREE.Mesh).isMesh))) {
      const size = box.getSize(new THREE.Vector3());
      const center = box.getCenter(new THREE.Vector3());
      const x = center.x - fullCenter.x;
      const z = center.z - fullCenter.z;
      if (size.x <= fullSize.x * 0.52 && size.z <= fullSize.z * 0.52 &&
          size.y >= fullSize.y * 0.10 && size.y <= fullSize.y * 0.75 &&
          box.min.y <= modelBox.min.y + fullSize.y * 0.32 && center.y < fullCenter.y &&
          Math.abs(x) >= fullSize.x * 0.12 && Math.abs(z) >= fullSize.z * 0.12) {
        const front = z < 0;
        const corner = (front ? 0 : 2) + (x < 0 ? 0 : 1);
        const previous = corners.get(corner);
        const priority = explicit ? 3 : named ? 2 : hinted ? 1 : 0;
        if (!previous || priority > previous.priority || (priority === previous.priority && size.y > previous.height)) {
          corners.set(corner, { node, center, height: size.y, front, priority });
        }
        // A wheel-sized group keeps its tire, rim and brake together on one hub.
        if (hinted && (!hasStableIndices || explicit)) return;
      }
    }
    for (const child of node.children) find(child, hinted, geometric);
  };
  find(model, false, false);
  if (corners.size < 4 && allowGeometricFallback) find(model, false, true);
  if (corners.size !== 4 ||
      Math.abs(corners.get(0)!.center.z - corners.get(1)!.center.z) > fullSize.z * 0.22 ||
      Math.abs(corners.get(2)!.center.z - corners.get(3)!.center.z) > fullSize.z * 0.22) return [];
  return [...corners].sort(([a], [b]) => a - b).map(([, hub]) => hub);
}

type VerifiedVehicleMaterialRole =
  | "body_paint"
  | "glass"
  | "carbon"
  | "wheel_rim"
  | "tire"
  | "caliper"
  | "brake_disc"
  | "taillight"
  | "headlight"
  | "exhaust_chrome"
  | "exhaust_bore"
  | "badge"
  | "interior_leather"
  | "interior_dark"
  | "generic";

function classifyVerifiedMaterialRole(matName: string, meshName: string): VerifiedVehicleMaterialRole {
  const n = matName.trim().toLowerCase();
  const mn = meshName.trim().toLowerCase();
  if (/(?:taillight|tail_light|brake_light|lights_red)/.test(n)) return "taillight";
  if (/(?:headlight|head_light|front_lamp|head_led)/.test(n)) return "headlight";
  if (/(?:body_paint|car_paint|paint_body|livery|chassis_paint)/.test(n)) return "body_paint";
  if (/(?:glass|windshield|window|canopy|visor)/.test(n)) return "glass";
  if (/(?:carbon|diffuser|splitter|aero_trim)/.test(n)) return "carbon";
  if (/(?:wheel_rim|alloy_rim)/.test(n) || /(?:^|[^a-z])rim(?:s)?(?:[^a-z]|$)/.test(n)) return "wheel_rim";
  if (/(?:tire|tyre|rubber|tread)/.test(n)) return "tire";
  if (n.includes("caliper")) return "caliper";
  if (/(?:brake_disc|rotor)/.test(n)) return "brake_disc";
  if (/(?:exhaust_bore|pipe_inner)/.test(n)) return "exhaust_bore";
  if (/(?:exhaust_chrome|chrome|muffler_tip)/.test(n)) return "exhaust_chrome";
  if (/(?:accent_badge|badge|emblem)/.test(n)) return "badge";
  if (n.includes("leather")) return "interior_leather";
  if (/(?:interior|wheel_well|carpet|plastic_gray)/.test(n) || mn.includes("wheel_well")) return "interior_dark";
  return "generic";
}

function collectMaterialPbrTextures(mat: THREE.Material): THREE.Texture[] {
  const std = mat as THREE.MeshStandardMaterial & THREE.MeshPhysicalMaterial;
  const candidates = [
    std.map,
    std.normalMap,
    std.roughnessMap,
    std.metalnessMap,
    std.emissiveMap,
    std.aoMap,
    std.alphaMap,
    std.bumpMap,
    std.clearcoatMap,
    std.clearcoatNormalMap,
    std.clearcoatRoughnessMap,
  ];
  const out: THREE.Texture[] = [];
  for (const t of candidates) {
    if (t instanceof THREE.Texture) out.push(t);
  }
  return out;
}

/**
 * Contrast-preserving stylized specular/rim upgrade for textured PBR assets (e.g. Voxa3D GLBs).
 * Preserves ALL existing PBR maps (albedo, normal, roughness, metalness, emissive, alphaTest/transparent),
 * deep darks, and albedo saturation while adding a crisp sunlit Fresnel rim kiss so textured heroes
 * never wash out into flat monochrome pastel paint!
 */
function applyContrastPreservingStylizedRim(
  mat: THREE.MeshStandardMaterial,
  lighting: CelLightingController,
): void {
  if (mat.userData.__pressmakeHeroStylized) return;
  mat.userData.__pressmakeHeroStylized = true;
  mat.envMapIntensity = Math.max(mat.envMapIntensity ?? 1, 1.22);
  if (!mat.roughnessMap && Number.isFinite(mat.roughness)) {
    mat.roughness = Math.min(mat.roughness, 0.54);
  }

  const prevCompile = mat.onBeforeCompile;
  const prevCacheKey = mat.customProgramCacheKey?.bind(mat);
  mat.customProgramCacheKey = () =>
    `${prevCacheKey ? prevCacheKey() : "std"}::pressmake-hero-contrast-cel-v1`;
  mat.onBeforeCompile = (shader, renderer) => {
    prevCompile?.(shader, renderer);
    shader.uniforms.uHeroSunDirWorld = lighting.uniforms.uSunDirWorld;
    shader.uniforms.uHeroRimColor = { value: new THREE.Color("#ffd682") };

    shader.vertexShader = shader.vertexShader
      .replace(
        "#include <common>",
        `#include <common>
varying vec3 vHeroWorldNormal;
varying vec3 vHeroWorldPos;`,
      )
      .replace(
        "#include <worldpos_vertex>",
        `#include <worldpos_vertex>
vHeroWorldNormal = normalize( mat3( modelMatrix ) * objectNormal );
vHeroWorldPos = ( modelMatrix * vec4( transformed, 1.0 ) ).xyz;`,
      );

    shader.fragmentShader = shader.fragmentShader
      .replace(
        "#include <common>",
        `#include <common>
uniform vec3 uHeroSunDirWorld;
uniform vec3 uHeroRimColor;
varying vec3 vHeroWorldNormal;
varying vec3 vHeroWorldPos;`,
      )
      .replace(
        "#include <dithering_fragment>",
        `{
  vec3 hN = normalize( vHeroWorldNormal + vec3( 1e-5 ) );
  vec3 hV = normalize( cameraPosition - vHeroWorldPos + vec3( 1e-5 ) );
  float hNdv = clamp( dot( hN, hV ), 0.0, 1.0 );
  float hNdl = dot( hN, normalize( uHeroSunDirWorld + vec3( 1e-5 ) ) );
  // Gentle contrast & saturation preserve deep shadows and baked paint detail without washing out.
  float luma = dot( gl_FragColor.rgb, vec3( 0.299, 0.587, 0.114 ) );
  vec3 sat = mix( vec3( luma ), gl_FragColor.rgb, 1.08 );
  gl_FragColor.rgb = max( vec3( 0.0 ), sat );
  float fres = pow( max( 1.0 - hNdv, 1e-4 ), 2.6 );
  float rimBand = smoothstep( 0.34, 0.62, fres ) * smoothstep( -0.25, 0.45, hNdl + 0.2 );
  gl_FragColor.rgb += uHeroRimColor * rimBand * 0.28;
}
#include <dithering_fragment>`,
      );
  };
  mat.needsUpdate = true;
}

function upgradeTexturedMaterialForUnboundNeon(
  orig: THREE.MeshStandardMaterial,
): THREE.MeshPhysicalMaterial {
  if (orig instanceof THREE.MeshPhysicalMaterial) {
    orig.clearcoat = Math.max(orig.clearcoat ?? 0, 0.85);
    orig.clearcoatRoughness = Math.min(orig.clearcoatRoughness ?? 0.12, 0.06);
    orig.envMapIntensity = Math.max(orig.envMapIntensity ?? 1, 1.55);
    orig.needsUpdate = true;
    return orig;
  }
  const phys = new THREE.MeshPhysicalMaterial({
    name: orig.name,
    color: orig.color.clone(),
    map: orig.map,
    normalMap: orig.normalMap,
    normalScale: orig.normalScale.clone(),
    roughnessMap: orig.roughnessMap,
    metalnessMap: orig.metalnessMap,
    emissive: orig.emissive.clone(),
    emissiveMap: orig.emissiveMap,
    emissiveIntensity: orig.emissiveIntensity,
    aoMap: orig.aoMap,
    aoMapIntensity: orig.aoMapIntensity,
    alphaMap: orig.alphaMap,
    bumpMap: orig.bumpMap,
    bumpScale: orig.bumpScale,
    alphaTest: orig.alphaTest,
    transparent: orig.transparent,
    opacity: orig.opacity,
    side: orig.side,
    roughness: orig.roughnessMap ? orig.roughness : Math.min(orig.roughness, 0.32),
    metalness: orig.metalnessMap ? orig.metalness : Math.max(orig.metalness, 0.35),
    clearcoat: 0.88,
    clearcoatRoughness: 0.06,
    envMapIntensity: Math.max(orig.envMapIntensity ?? 1, 1.55),
  });
  phys.userData.__pressmakeOwnedMaterial = true;
  return phys;
}

function createVerifiedRoleMaterial(
  role: VerifiedVehicleMaterialRole,
  look: HeroLookMode,
  scene: THREE.Scene,
  lighting: CelLightingController,
  accentColor?: THREE.ColorRepresentation,
): THREE.Material {
  if (look === "stylized-cel") {
    let mat: THREE.Material;
    switch (role) {
      case "body_paint":
        mat = createStylizedCelMaterial({
          color: accentColor ?? "#ff3d2e",
          scene,
          lighting,
          shadowTint: "#5c4d8f",
          midTint: "#fff6ee",
          highlightTint: "#ffebd0",
          sunWarmColor: "#ffe0a3",
          shadowThreshold: 0.04,
          highlightThreshold: 0.5,
          highlightLift: 0.3,
          specStrength: 0.78,
          specPower: 48,
          specThreshold: 0.46,
          specColor: "#fff6de",
          animeStreak: 0.72,
          rimColor: "#ffd682",
          rimStrength: 0.78,
          rimPower: 2.2,
          rimThreshold: 0.36,
          surfaceMode: 1,
        });
        break;
      case "glass":
        mat = createStylizedCelMaterial({
          color: "#1b2646",
          scene,
          lighting,
          shadowTint: "#232044",
          midTint: "#dde8ff",
          highlightTint: "#fff0d6",
          specStrength: 0.85,
          specPower: 68,
          specThreshold: 0.45,
          animeStreak: 0.74,
          rimColor: "#ffda96",
          rimStrength: 0.65,
          rimPower: 2.2,
          rimThreshold: 0.42,
          surfaceMode: 4,
          opacity: 0.92,
          transparent: true,
        });
        break;
      case "carbon":
        mat = createStylizedCelMaterial({
          color: "#3c4060",
          scene,
          lighting,
          shadowTint: "#36315e",
          specStrength: 0.54,
          specPower: 34,
          rimColor: "#ffd486",
          rimStrength: 0.64,
        });
        break;
      case "wheel_rim":
        mat = createStylizedCelMaterial({
          color: "#dec69a",
          scene,
          lighting,
          shadowTint: "#443b6c",
          specStrength: 0.86,
          specPower: 48,
          rimColor: "#ffdf9e",
          rimStrength: 0.55,
        });
        break;
      case "tire":
        mat = createStylizedCelMaterial({
          color: "#232234",
          scene,
          lighting,
          shadowTint: "#221f3c",
          rimColor: "#e8b67d",
          rimStrength: 0.28,
        });
        break;
      case "caliper":
        mat = createStylizedCelMaterial({
          color: "#ffb52e",
          scene,
          lighting,
          shadowTint: "#593654",
          rimStrength: 0.45,
        });
        break;
      case "brake_disc":
        mat = createStylizedCelMaterial({
          color: "#9ba0b5",
          scene,
          lighting,
          shadowTint: "#433e68",
          specStrength: 0.6,
        });
        break;
      case "exhaust_chrome":
        mat = createStylizedCelMaterial({
          color: "#eae2d4",
          scene,
          lighting,
          shadowTint: "#4e487a",
          specStrength: 0.92,
          specPower: 64,
          rimColor: "#ffe5ad",
          rimStrength: 0.62,
        });
        break;
      case "exhaust_bore":
        mat = new THREE.MeshBasicMaterial({ color: "#141222" });
        break;
      case "taillight":
        mat = new THREE.MeshStandardMaterial({
          color: "#ff182e",
          emissive: "#ff162a",
          emissiveIntensity: 2.8,
          roughness: 0.14,
          metalness: 0.1,
          toneMapped: false,
        });
        break;
      case "headlight":
        mat = new THREE.MeshStandardMaterial({
          color: "#fff5dc",
          emissive: "#ffe4a8",
          emissiveIntensity: 2.8,
          roughness: 0.12,
          metalness: 0.1,
          toneMapped: false,
        });
        break;
      case "badge":
        mat = createStylizedCelMaterial({
          color: "#ffc636",
          scene,
          lighting,
          shadowTint: "#5e3c54",
          specStrength: 0.7,
        });
        break;
      case "interior_leather":
        mat = createStylizedCelMaterial({
          color: "#8f3932",
          scene,
          lighting,
          shadowTint: "#3c2548",
          rimStrength: 0.22,
        });
        break;
      default:
        mat = createStylizedCelMaterial({
          color: "#26233a",
          scene,
          lighting,
          shadowTint: "#221e38",
          rimStrength: 0.14,
        });
        break;
    }
    mat.userData.__pressmakeOwnedMaterial = true;
    return mat;
  }

  // Unbound-neon / PBR automotive clearcoat slots (Route A car.ts)
  let mat: THREE.Material;
  switch (role) {
    case "body_paint":
      mat = new THREE.MeshPhysicalMaterial({
        color: new THREE.Color(accentColor ?? 0x3a4d6e),
        metalness: 0.86,
        roughness: 0.16,
        clearcoat: 1.0,
        clearcoatRoughness: 0.04,
        iridescence: 0.42,
        iridescenceIOR: 1.34,
        iridescenceThicknessRange: [180, 420],
        envMapIntensity: 1.9,
        reflectivity: 1.0,
      });
      break;
    case "glass":
      mat = new THREE.MeshPhysicalMaterial({
        color: new THREE.Color(0x050912),
        metalness: 0.14,
        roughness: 0.04,
        clearcoat: 1.0,
        clearcoatRoughness: 0.02,
        envMapIntensity: 1.85,
        transparent: true,
        opacity: 0.94,
      });
      break;
    case "carbon":
      mat = new THREE.MeshPhysicalMaterial({
        color: new THREE.Color(0x161b24),
        metalness: 0.42,
        roughness: 0.28,
        clearcoat: 0.82,
        clearcoatRoughness: 0.14,
        envMapIntensity: 1.55,
      });
      break;
    case "wheel_rim":
      mat = new THREE.MeshPhysicalMaterial({
        color: new THREE.Color(0x8c97a8),
        metalness: 0.92,
        roughness: 0.19,
        clearcoat: 0.45,
        envMapIntensity: 1.2,
      });
      break;
    case "tire":
      mat = new THREE.MeshPhysicalMaterial({
        color: new THREE.Color(0x0f1116),
        metalness: 0.06,
        roughness: 0.36,
        clearcoat: 0.42,
        clearcoatRoughness: 0.24,
        envMapIntensity: 0.85,
      });
      break;
    case "caliper":
      mat = new THREE.MeshPhysicalMaterial({
        color: new THREE.Color(0xea162b),
        emissive: new THREE.Color(0x220205),
        emissiveIntensity: 0.25,
        metalness: 0.45,
        roughness: 0.22,
        clearcoat: 0.88,
        envMapIntensity: 1.4,
      });
      break;
    case "brake_disc":
      mat = new THREE.MeshStandardMaterial({
        color: new THREE.Color(0x7c8696),
        metalness: 0.92,
        roughness: 0.27,
        envMapIntensity: 1.35,
      });
      break;
    case "exhaust_chrome":
      mat = new THREE.MeshStandardMaterial({
        color: new THREE.Color(0xc8d2df),
        metalness: 0.95,
        roughness: 0.14,
        envMapIntensity: 2.0,
      });
      break;
    case "exhaust_bore":
      mat = new THREE.MeshStandardMaterial({ color: 0x040508, metalness: 0.25, roughness: 0.92 });
      break;
    case "taillight":
      mat = new THREE.MeshStandardMaterial({
        color: 0xff1434,
        emissive: 0xff0b2c,
        emissiveIntensity: 3.3,
        roughness: 0.1,
        metalness: 0.1,
        toneMapped: false,
      });
      break;
    case "headlight":
      mat = new THREE.MeshStandardMaterial({
        color: 0xe6f4ff,
        emissive: 0xcce8ff,
        emissiveIntensity: 3.0,
        roughness: 0.08,
        metalness: 0.1,
        toneMapped: false,
      });
      break;
    case "badge":
      mat = new THREE.MeshStandardMaterial({
        color: 0xf5c838,
        metalness: 0.86,
        roughness: 0.18,
        envMapIntensity: 1.9,
      });
      break;
    case "interior_leather":
      mat = new THREE.MeshStandardMaterial({ color: 0x281a20, metalness: 0.08, roughness: 0.54 });
      break;
    default:
      mat = new THREE.MeshStandardMaterial({ color: 0x0b0e14, metalness: 0.08, roughness: 0.8 });
      break;
  }
  mat.userData.__pressmakeOwnedMaterial = true;
  return mat;
}

function createFeatheredContactShadowTexture(look: HeroLookMode): THREE.Texture {
  const isCel = look === "stylized-cel";
  if (typeof document !== "undefined") {
    const canvas = document.createElement("canvas");
    canvas.width = 256;
    canvas.height = 512;
    const ctx = canvas.getContext("2d");
    if (ctx) {
      ctx.clearRect(0, 0, 256, 512);
      const grad = ctx.createRadialGradient(128, 256, 22, 128, 256, 122);
      if (isCel) {
        grad.addColorStop(0.0, "rgba(18, 22, 42, 0.72)");
        grad.addColorStop(0.55, "rgba(22, 26, 48, 0.40)");
        grad.addColorStop(0.84, "rgba(24, 30, 52, 0.12)");
        grad.addColorStop(1.0, "rgba(24, 30, 52, 0.0)");
      } else {
        grad.addColorStop(0.0, "rgba(0, 0, 0, 0.96)");
        grad.addColorStop(0.58, "rgba(0, 0, 0, 0.88)");
        grad.addColorStop(0.84, "rgba(0, 0, 0, 0.38)");
        grad.addColorStop(1.0, "rgba(0, 0, 0, 0.0)");
      }
      ctx.save();
      ctx.translate(128, 256);
      ctx.scale(1.0, 1.88);
      ctx.translate(-128, -256);
      ctx.fillStyle = grad;
      ctx.fillRect(0, 0, 256, 512);
      ctx.restore();

      if (!isCel) {
        const tirePads: readonly [number, number][] = [
          [56, 134],
          [200, 134],
          [56, 376],
          [200, 376],
        ];
        for (const [tx, ty] of tirePads) {
          const tg = ctx.createRadialGradient(tx, ty, 6, tx, ty, 38);
          tg.addColorStop(0, "rgba(0, 0, 0, 1.0)");
          tg.addColorStop(0.65, "rgba(0, 0, 0, 0.82)");
          tg.addColorStop(1, "rgba(0, 0, 0, 0.0)");
          ctx.fillStyle = tg;
          ctx.beginPath();
          ctx.ellipse(tx, ty, 32, 46, 0, 0, Math.PI * 2);
          ctx.fill();
        }
      }
      const tex = new THREE.CanvasTexture(canvas);
      tex.needsUpdate = true;
      return tex;
    }
  }

  // Deterministic radial-feathered DataTexture fallback for headless/Node environments (zero hard edges!).
  const w = 64;
  const h = 128;
  const data = new Uint8Array(w * h * 4);
  const rCol = isCel ? 30 : 4;
  const gCol = isCel ? 25 : 5;
  const bCol = isCel ? 62 : 10;
  const peak = isCel ? 0.84 : 0.96;
  for (let y = 0; y < h; y++) {
    const ny = ((y + 0.5) / h) * 2 - 1;
    for (let x = 0; x < w; x++) {
      const nx = ((x + 0.5) / w) * 2 - 1;
      const d = Math.hypot(nx, ny);
      const alpha = d >= 1 ? 0 : peak * Math.pow(Math.max(0, 1 - d * d), 1.65);
      const idx = (y * w + x) * 4;
      data[idx] = rCol;
      data[idx + 1] = gCol;
      data[idx + 2] = bCol;
      data[idx + 3] = Math.round(clamp(alpha, 0, 1) * 255);
    }
  }
  const dt = new THREE.DataTexture(data, w, h, THREE.RGBAFormat);
  dt.needsUpdate = true;
  return dt;
}

function buildContactShadowMesh(look: HeroLookMode, opacity?: number): { mesh: THREE.Mesh; texture: THREE.Texture } {
  const texture = createFeatheredContactShadowTexture(look);
  const geo = new THREE.PlaneGeometry(1, 1);
  geo.rotateX(-Math.PI / 2);
  const mat = new THREE.MeshBasicMaterial({
    map: texture,
    transparent: true,
    opacity: opacity ?? (look === "stylized-cel" ? 0.92 : 0.96),
    depthWrite: false,
    polygonOffset: true,
    polygonOffsetFactor: -1,
  });
  const mesh = new THREE.Mesh(geo, mat);
  mesh.name = "HeroContactShadow";
  mesh.userData.pressmakeRole = "contact-shadow";
  mesh.position.set(0, 0.022, 0);
  mesh.renderOrder = 2;
  mesh.scale.set(2.55, 1, 4.9);
  return { mesh, texture };
}

function buildHeadlightHazeCones(look: HeroLookMode): {
  group: THREE.Group;
  leftCone: THREE.Mesh;
  rightCone: THREE.Mesh;
  geometry: THREE.BufferGeometry;
  material: THREE.ShaderMaterial;
} {
  const isCel = look === "stylized-cel";
  const length = isCel ? 3.4 : 12.0;
  const farRadius = isCel ? 0.72 : 2.15;
  const geometry = new THREE.ConeGeometry(farRadius, length, 16, 1, true);
  geometry.rotateX(-Math.PI / 2);
  geometry.translate(0, 0, -length * 0.5);

  const material = new THREE.ShaderMaterial({
    name: "PressMakeHeroHeadlightHaze",
    transparent: true,
    depthWrite: false,
    side: THREE.DoubleSide,
    blending: THREE.AdditiveBlending,
    uniforms: {
      uColor: { value: new THREE.Color(isCel ? "#ffe09e" : "#cce8ff") },
      uOpacity: { value: isCel ? 0.075 : 0.11 },
    },
    vertexShader: /* glsl */ `
      varying vec2 vUv;
      varying vec3 vNormalV;
      varying vec3 vViewPos;
      void main() {
        vUv = uv;
        vNormalV = normalize( normalMatrix * normal );
        vec4 mv = modelViewMatrix * vec4( position, 1.0 );
        vViewPos = -mv.xyz;
        gl_Position = projectionMatrix * mv;
      }
    `,
    fragmentShader: /* glsl */ `
      uniform vec3 uColor;
      uniform float uOpacity;
      varying vec2 vUv;
      varying vec3 vNormalV;
      varying vec3 vViewPos;
      void main() {
        float axial = pow( max( vUv.y, 1e-4 ), 1.7 ) * ( 1.0 - smoothstep( 0.86, 1.0, vUv.y ) );
        float edge = pow( max( abs( dot( normalize( vNormalV + vec3( 1e-5 ) ), normalize( vViewPos + vec3( 1e-5 ) ) ) ), 1e-4 ), 1.6 );
        float alpha = axial * edge * uOpacity;
        gl_FragColor = vec4( uColor, alpha );
      }
    `,
  });

  const group = new THREE.Group();
  group.name = "HeroHeadlightHazeCones";
  const leftCone = new THREE.Mesh(geometry, material);
  leftCone.name = "HeadlightHaze_L";
  leftCone.rotation.x = -0.055;
  leftCone.renderOrder = 9;

  const rightCone = new THREE.Mesh(geometry, material);
  rightCone.name = "HeadlightHaze_R";
  rightCone.rotation.x = -0.055;
  rightCone.renderOrder = 9;

  group.add(leftCone, rightCone);
  group.traverse(node => { node.userData.pressmakeRole = "vfx"; });
  return { group, leftCone, rightCone, geometry, material };
}

function buildTaillightGlowGroup(look: HeroLookMode): {
  group: THREE.Group;
  leftGlow: THREE.Mesh;
  rightGlow: THREE.Mesh;
  brakeLight: THREE.PointLight;
  geometry: THREE.BufferGeometry;
  material: THREE.MeshStandardMaterial;
} {
  const group = new THREE.Group();
  group.name = "HeroTaillightGlow";
  const geometry = new THREE.BoxGeometry(0.42, 0.11, 0.06);
  const material = new THREE.MeshStandardMaterial({
    name: "PressMakeHeroTaillightGlowMat",
    color: 0xff1430,
    emissive: 0xff122c,
    emissiveIntensity: look === "unbound-neon" ? 3.0 : 2.2,
    roughness: 0.14,
    metalness: 0.08,
    toneMapped: false,
  });
  const leftGlow = new THREE.Mesh(geometry, material);
  leftGlow.name = "TaillightGlow_L";
  const rightGlow = new THREE.Mesh(geometry, material);
  rightGlow.name = "TaillightGlow_R";

  const brakeLight = new THREE.PointLight(0xff1430, look === "unbound-neon" ? 4.2 : 0.0, 8.0, 2.0);
  brakeLight.name = "HeroBrakeLight";
  group.add(leftGlow, rightGlow, brakeLight);
  group.traverse(node => { node.userData.pressmakeRole = "vfx"; });
  return { group, leftGlow, rightGlow, brakeLight, geometry, material };
}

/**
 * Builds an immediate sculpted fallback sports coupe with 4 real named wheel nodes
 * so first-frame rendering never stalls and stays visually composed before GLB adoption.
 */
function buildFallbackVehicleModel(accentColor?: THREE.ColorRepresentation): THREE.Group {
  const group = new THREE.Group();
  group.name = "PressMakeFallbackVehicle";

  const paintMat = new THREE.MeshStandardMaterial({
    name: "body_paint",
    color: accentColor ?? 0xff3d2e,
    roughness: 0.28,
    metalness: 0.45,
  });
  const glassMat = new THREE.MeshStandardMaterial({
    name: "glass_tinted",
    color: 0x16223a,
    roughness: 0.08,
    metalness: 0.2,
    transparent: true,
    opacity: 0.9,
  });
  const carbonMat = new THREE.MeshStandardMaterial({
    name: "carbon_trim",
    color: 0x222634,
    roughness: 0.42,
    metalness: 0.35,
  });
  const tireMat = new THREE.MeshStandardMaterial({
    name: "tire_rubber",
    color: 0x1a1b24,
    roughness: 0.84,
    metalness: 0.05,
  });
  const rimMat = new THREE.MeshStandardMaterial({
    name: "wheel_rim",
    color: 0xd4be92,
    roughness: 0.24,
    metalness: 0.85,
  });
  const headMat = new THREE.MeshStandardMaterial({
    name: "headlight_led",
    color: 0xfff2d6,
    emissive: 0xffe4a8,
    emissiveIntensity: 2.2,
    roughness: 0.15,
  });
  const tailMat = new THREE.MeshStandardMaterial({
    name: "taillight_led",
    color: 0xff1630,
    emissive: 0xff142c,
    emissiveIntensity: 2.4,
    roughness: 0.15,
  });

  const lowerChassis = new THREE.Mesh(new THREE.BoxGeometry(1.86, 0.46, 4.15), paintMat);
  lowerChassis.name = "Fallback_Chassis";
  lowerChassis.position.set(0, 0.56, 0);
  group.add(lowerChassis);

  const noseWedge = new THREE.Mesh(new THREE.BoxGeometry(1.76, 0.26, 1.2), paintMat);
  noseWedge.name = "Fallback_Nose";
  noseWedge.position.set(0, 0.46, -1.55);
  noseWedge.rotation.x = 0.14;
  group.add(noseWedge);

  const cabin = new THREE.Mesh(new THREE.BoxGeometry(1.42, 0.42, 1.85), glassMat);
  cabin.name = "Fallback_Canopy";
  cabin.position.set(0, 0.98, 0.12);
  group.add(cabin);

  const wingBlade = new THREE.Mesh(new THREE.BoxGeometry(1.78, 0.06, 0.28), carbonMat);
  wingBlade.name = "Fallback_Wing";
  wingBlade.position.set(0, 1.06, 1.88);
  group.add(wingBlade);

  const splitter = new THREE.Mesh(new THREE.BoxGeometry(1.9, 0.08, 4.24), carbonMat);
  splitter.name = "Fallback_Splitter";
  splitter.position.set(0, 0.26, 0);
  group.add(splitter);

  for (const sx of [-0.66, 0.66]) {
    const hl = new THREE.Mesh(new THREE.BoxGeometry(0.36, 0.1, 0.08), headMat);
    hl.name = sx < 0 ? "Fallback_Headlight_L" : "Fallback_Headlight_R";
    hl.position.set(sx, 0.58, -2.08);
    group.add(hl);

    const tl = new THREE.Mesh(new THREE.BoxGeometry(0.42, 0.1, 0.08), tailMat);
    tl.name = sx < 0 ? "Fallback_Taillight_L" : "Fallback_Taillight_R";
    tl.position.set(sx, 0.68, 2.08);
    group.add(tl);
  }

  const tireGeo = new THREE.CylinderGeometry(0.34, 0.34, 0.26, 18);
  tireGeo.rotateZ(Math.PI / 2);
  const rimGeo = new THREE.CylinderGeometry(0.22, 0.22, 0.275, 10);
  rimGeo.rotateZ(Math.PI / 2);

  const wheelSpecs: readonly [string, number, number][] = [
    ["wheel_fl", -0.84, -1.24],
    ["wheel_fr", 0.84, -1.24],
    ["wheel_rl", -0.86, 1.32],
    ["wheel_rr", 0.86, 1.32],
  ];
  for (const [name, wx, wz] of wheelSpecs) {
    const wheel = new THREE.Group();
    wheel.name = name;
    wheel.position.set(wx, 0.34, wz);
    const tire = new THREE.Mesh(tireGeo, tireMat);
    const rim = new THREE.Mesh(rimGeo, rimMat);
    wheel.add(tire, rim);
    group.add(wheel);
  }

  return group;
}

function buildFallbackRimAccents(
  box: THREE.Box3,
  look: HeroLookMode,
  wheelGroundGroup: THREE.Group,
): {
  frontSteerPivots: THREE.Group[];
  wheelSpinPivots: THREE.Group[];
  wheelRadius: number;
  disposables: { geometries: THREE.BufferGeometry[]; materials: THREE.Material[] };
} {
  const size = box.getSize(new THREE.Vector3());
  const center = box.getCenter(new THREE.Vector3());
  const radius = clamp(size.y * 0.26, 0.22, 0.42);
  const halfW = Math.max(0.55, size.x * 0.49);
  const frontZ = center.z - size.z * 0.30;
  const rearZ = center.z + size.z * 0.30;

  const rimRingGeo = new THREE.TorusGeometry(radius * 0.72, radius * 0.11, 8, 18);
  rimRingGeo.rotateY(Math.PI / 2);
  const spokeGeo = new THREE.BoxGeometry(0.035, radius * 1.36, 0.045);
  const hubGeo = new THREE.CylinderGeometry(radius * 0.2, radius * 0.2, 0.06, 10);
  hubGeo.rotateZ(Math.PI / 2);

  const rimMat = new THREE.MeshStandardMaterial({
    color: look === "stylized-cel" ? 0xe6cfa0 : 0x9aa8bc,
    metalness: 0.85,
    roughness: 0.24,
  });
  const spokeMat = new THREE.MeshStandardMaterial({
    color: look === "stylized-cel" ? 0x26233c : 0x1e293b,
    metalness: 0.65,
    roughness: 0.34,
  });

  const frontSteerPivots: THREE.Group[] = [];
  const wheelSpinPivots: THREE.Group[] = [];
  const placements: readonly [string, number, number, boolean][] = [
    ["fallback_wheel_fl", -halfW, frontZ, true],
    ["fallback_wheel_fr", halfW, frontZ, true],
    ["fallback_wheel_rl", -halfW, rearZ, false],
    ["fallback_wheel_rr", halfW, rearZ, false],
  ];

  for (const [name, wx, wz, isFront] of placements) {
    const steerPivot = new THREE.Group();
    steerPivot.name = `${name}_steer_pivot`;
    steerPivot.position.set(wx, radius, wz);
    wheelGroundGroup.add(steerPivot);

    const spinPivot = new THREE.Group();
    spinPivot.name = `${name}_spin_pivot`;
    steerPivot.add(spinPivot);

    const ring = new THREE.Mesh(rimRingGeo, rimMat);
    const hub = new THREE.Mesh(hubGeo, rimMat);
    spinPivot.add(ring, hub);
    for (let s = 0; s < 3; s++) {
      const spoke = new THREE.Mesh(spokeGeo, spokeMat);
      spoke.rotation.x = (s * Math.PI) / 3;
      spinPivot.add(spoke);
    }
    if (isFront) frontSteerPivots.push(steerPivot);
    wheelSpinPivots.push(spinPivot);
  }

  return {
    frontSteerPivots,
    wheelSpinPivots,
    wheelRadius: radius,
    disposables: {
      geometries: [rimRingGeo, spokeGeo, hubGeo],
      materials: [rimMat, spokeMat],
    },
  };
}

function countMeshTriangles(mesh: THREE.Mesh): number {
  const geo = mesh.geometry;
  if (!geo) return 0;
  const idx = geo.getIndex();
  if (idx) return Math.floor(idx.count / 3);
  const pos = geo.getAttribute("position");
  return pos ? Math.floor(pos.count / 3) : 0;
}

/**
 * High-craft hero vehicle/character presentation wrapper:
 * - Immediately mounts a sculpted fallback root and cleanly adopts loaded GLB assets.
 * - Preserves Voxa3D / PBR image textures & deep contrast (NEVER washes out textured GLBs into flat pastel paint!).
 * - Articulated 4-wheel steer + spin pivots (grounded outside body roll), plus honest fused-single-mesh
 *   diagnostics & optional rotating rim accents when a GLB has 0 separated wheel nodes.
 * - Feathered surface-conforming contact shadow, volumetric headlight haze cones, emissive brake/taillight glow,
 *   real cast/receive shadows, and triangle-aware smooth ink outlines.
 */
export function createHeroPresentation(
  scene: THREE.Scene,
  opts: HeroPresentationOptions = {},
): HeroPresentationHandle {
  const look: HeroLookMode = opts.look ?? "stylized-cel";
  const assetKind: HeroAssetKind =
    opts.assetKind ??
    (opts.contract?.role === "humanoid_actor"
      ? "character"
      : opts.contract?.role === "environment_prop"
        ? "prop"
        : "vehicle");
  const lighting = opts.lighting ?? getCelLightingController(scene);
  const castShadow = opts.castShadow ?? true;
  const receiveShadow = opts.receiveShadow ?? true;
  const wantOutline = opts.outline ?? look === "stylized-cel";
  const wantContactShadow = opts.contactShadow ?? true;
  const wantVehicleLights = opts.vehicleLights ?? assetKind === "vehicle";
  const allowFallbackAccents =
    opts.allowStaticBodyWithSpinningWheels === true ||
    opts.wheelFallback === "accent-rims" ||
    opts.wheelFallback === "auto";

  const root = new THREE.Group();
  root.name = "PressMakeHeroRoot";
  root.userData.pressmakeHeroRoot = true;
  if (opts.objectId && opts.objectId.trim()) {
    root.userData.pressmakeObjectId = opts.objectId.trim();
  }
  const wheelGroundGroup = new THREE.Group();
  wheelGroundGroup.name = "PressMakeHeroWheels";
  wheelGroundGroup.userData.pressmakeWheelGroundGroup = true;
  const body = new THREE.Group();
  body.name = "PressMakeHeroBody";
  body.userData.pressmakeHeroBody = true;
  if (opts.objectId && opts.objectId.trim()) {
    body.userData.pressmakeObjectId = opts.objectId.trim();
  }
  root.add(wheelGroundGroup, body);
  scene.add(root);

  const contactShadowBundle = wantContactShadow
    ? buildContactShadowMesh(look, opts.contactShadowOpacity)
    : null;
  if (contactShadowBundle) {
    contactShadowBundle.mesh.userData.pressmakeHeroExtra = "contact-shadow";
    contactShadowBundle.mesh.userData.pressmakeRole = "contact-shadow";
    root.add(contactShadowBundle.mesh);
  }

  const headlightBundle = wantVehicleLights ? buildHeadlightHazeCones(look) : null;
  if (headlightBundle) {
    headlightBundle.group.userData.pressmakeHeroExtra = "headlights";
    headlightBundle.group.userData.pressmakeRole = "vfx";
    body.add(headlightBundle.group);
  }

  const taillightBundle = wantVehicleLights ? buildTaillightGlowGroup(look) : null;
  if (taillightBundle) {
    taillightBundle.group.userData.pressmakeHeroExtra = "taillights";
    taillightBundle.group.userData.pressmakeRole = "vfx";
    body.add(taillightBundle.group);
  }

  let activeOutline: SmoothOutlineHandle | null = null;
  let appliedOutlineThickness = 0;
  let ownedMaterials: THREE.Material[] = [];
  let ownedGeometries: THREE.BufferGeometry[] = [];
  let extractedWheels: ReturnType<typeof snapshotLocalTransform>[] = [];
  let borrowedModelTransform: ReturnType<typeof snapshotLocalTransform> | null = null;
  const originalMeshes = new Map<THREE.Mesh, Pick<THREE.Mesh, "material" | "castShadow" | "receiveShadow">>();
  let brakeTargetMaterials: Array<{ mat: THREE.MeshStandardMaterial; baseEmissive: number }> = [];
  let currentLoadStatus: ActorLoadStatus = opts.model ? "loaded" : opts.glbUrl ? "loading" : "fallback";
  let activeModelNode: THREE.Object3D | null = null;
  let ownsActiveModel = false;
  let driverHandle: SeatedDriverHandle | null = null;
  let disposed = false;

  let wheelSpinRad = 0;
  let curPitch = 0;
  let curRoll = 0;

  let wheelRigState: HeroWheelRigInfo = {
    rigStatus: "static-prop",
    articulated: false,
    wheelCount: 0,
    frontWheelCount: 0,
    rearWheelCount: 0,
    wheelNodeNames: [],
    usingFallbackAccents: false,
    frontSteerPivots: [],
    wheelSpinPivots: [],
    wheelRadius: 0.34,
  };

  let heroInfoState: HeroPresentationInfo = {
    assetKind,
    rigStatus: "static-prop",
    triangleCount: 0,
    wheelCount: 0,
    texturesPreserved: 0,
    meshCount: 0,
    materialCount: 0,
    loadStatus: currentLoadStatus,
    articulatedWheels: false,
    usingFallbackAccents: false,
    outlineCount: 0,
    outlineThickness: 0,
    hasContactShadow: Boolean(contactShadowBundle),
    hasHeadlightHaze: Boolean(headlightBundle),
    hasTaillightGlow: Boolean(taillightBundle),
  };

  function cleanupPresentationExtras(): void {
    activeOutline?.dispose();
    activeOutline = null;
    appliedOutlineThickness = 0;
    extractedWheels.sort((a, b) => a.siblingIndex - b.siblingIndex).forEach(restoreLocalTransform);
    extractedWheels = [];
    for (const [mesh, original] of originalMeshes) Object.assign(mesh, original);
    originalMeshes.clear();
    wheelGroundGroup.clear();
    for (const m of ownedMaterials) m.dispose();
    ownedMaterials = [];
    for (const g of ownedGeometries) g.dispose();
    ownedGeometries = [];
    brakeTargetMaterials = [];
  }

  function disposeObjectTree(node: THREE.Object3D): void {
    const geos = new Set<THREE.BufferGeometry>();
    const mats = new Set<THREE.Material>();
    node.traverse((obj) => {
      const m = obj as THREE.Mesh;
      if (m.geometry) geos.add(m.geometry);
      if (m.material) {
        for (const mat of Array.isArray(m.material) ? m.material : [m.material]) mats.add(mat);
      }
    });
    for (const g of geos) g.dispose();
    for (const mat of mats) mat.dispose();
  }

  function adoptHeroModel(
    modelRoot: THREE.Object3D,
    loadStatus: ActorLoadStatus,
    contract: HeroActorContract | null,
    owned: boolean,
  ): void {
    if (disposed) return;
    cleanupPresentationExtras();
    if (activeModelNode && activeModelNode !== modelRoot) {
      activeModelNode.removeFromParent();
      if (ownsActiveModel) disposeObjectTree(activeModelNode);
    }

    activeModelNode = modelRoot;
    borrowedModelTransform = modelRoot === opts.model ? snapshotLocalTransform(modelRoot) : null;
    ownsActiveModel = owned;
    currentLoadStatus = loadStatus;

    body.position.set(0, 0, 0);
    body.rotation.set(0, 0, 0);
    body.add(modelRoot);

    let local = collectHeroLocalBounds(modelRoot);
    if (opts.targetHeight && opts.targetHeight > 0 && !local.modelBox.isEmpty()) {
      const height = local.modelBox.max.y - local.modelBox.min.y;
      if (height > 1e-4 && Math.abs(height - opts.targetHeight) > 0.02) {
        modelRoot.scale.multiplyScalar(opts.targetHeight / height);
        local = collectHeroLocalBounds(modelRoot);
      }
    }
    if (!local.modelBox.isEmpty() && Math.abs(local.modelBox.min.y) > 0.001) {
      modelRoot.position.y -= local.modelBox.min.y;
      local = collectHeroLocalBounds(modelRoot);
    }
    root.updateWorldMatrix(true, true);

    // 1. Inspect meshes, upgrade materials while preserving ALL PBR textures, enable cast/receive shadows
    const preservedTextures = new Set<THREE.Texture>();
    const uniqueMaterials = new Set<THREE.Material>();
    const roleMatCache = new Map<VerifiedVehicleMaterialRole, THREE.Material>();
    const skipOutlineMeshes = new Set<THREE.Mesh>();
    let triangleCount = 0;
    let meshCount = 0;
    let boneCount = 0;
    let hasSkinnedMesh = false;
    let authoredOutlineCount = 0;
    const editableMaterials = new Map<THREE.MeshStandardMaterial, THREE.MeshStandardMaterial>();
    const editableMaterial = (original: THREE.MeshStandardMaterial) => {
      let copy = editableMaterials.get(original);
      if (!copy) {
        copy = original.clone();
        copy.onBeforeCompile = original.onBeforeCompile;
        copy.customProgramCacheKey = original.customProgramCacheKey;
        editableMaterials.set(original, copy);
        ownedMaterials.push(copy);
      }
      return copy;
    };

    const upgradeSingleMaterial = (orig: THREE.Material, mesh: THREE.Mesh): THREE.Material => {
      const pbrTextures = collectMaterialPbrTextures(orig);
      for (const tex of pbrTextures) preservedTextures.add(tex);
      const hasTextures = pbrTextures.length > 0;
      const role = classifyVerifiedMaterialRole(orig.name || "", mesh.name || "");

      if (role === "glass" || role === "headlight" || role === "taillight" || orig.transparent) {
        skipOutlineMeshes.add(mesh);
      }

      // CRITICAL: NEVER replace textured PBR materials (such as Voxa3D baked textures) with flat monochrome paint!
      if (hasTextures) {
        if (orig instanceof THREE.MeshStandardMaterial) {
          if (look === "stylized-cel") {
            const upgraded = editableMaterial(orig);
            applyContrastPreservingStylizedRim(upgraded, lighting);
            if (role === "taillight") {
              brakeTargetMaterials.push({ mat: upgraded, baseEmissive: upgraded.emissiveIntensity || 1.4 });
            }
            uniqueMaterials.add(upgraded);
            return upgraded;
          }
          if (look === "unbound-neon") {
            const input = orig instanceof THREE.MeshPhysicalMaterial ? editableMaterial(orig) : orig;
            const upgraded = upgradeTexturedMaterialForUnboundNeon(input);
            if (upgraded !== input) ownedMaterials.push(upgraded);
            if (role === "taillight") {
              brakeTargetMaterials.push({ mat: upgraded, baseEmissive: upgraded.emissiveIntensity || 1.8 });
            }
            uniqueMaterials.add(upgraded);
            return upgraded;
          }
          const upgraded = editableMaterial(orig);
          upgraded.envMapIntensity = Math.max(upgraded.envMapIntensity ?? 1, 1.15);
          uniqueMaterials.add(upgraded);
          return upgraded;
        }
        uniqueMaterials.add(orig);
        return orig;
      }

      // Untextured verified vehicle material role: apply curated Route B / Route A high-contrast role upgrade.
      if (assetKind === "vehicle" && role !== "generic" && !opts.preserveAuthoredMaterials) {
        let cached = roleMatCache.get(role);
        if (!cached) {
          cached = createVerifiedRoleMaterial(role, look, scene, lighting, opts.accentColor);
          roleMatCache.set(role, cached);
          ownedMaterials.push(cached);
        }
        if (role === "taillight" && cached instanceof THREE.MeshStandardMaterial) {
          if (!brakeTargetMaterials.some((entry) => entry.mat === cached)) {
            brakeTargetMaterials.push({ mat: cached, baseEmissive: cached.emissiveIntensity });
          }
        }
        uniqueMaterials.add(cached);
        return cached;
      }

      // Untextured generic material: preserve original color & enhance gently without washing out.
      if (orig instanceof THREE.MeshStandardMaterial) {
        if (look === "stylized-cel") {
          const upgraded = editableMaterial(orig);
          applyContrastPreservingStylizedRim(upgraded, lighting);
          uniqueMaterials.add(upgraded);
          return upgraded;
        } else if (look === "unbound-neon") {
          const input = orig instanceof THREE.MeshPhysicalMaterial ? editableMaterial(orig) : orig;
          const upgraded = upgradeTexturedMaterialForUnboundNeon(input);
          if (upgraded !== input) ownedMaterials.push(upgraded);
          uniqueMaterials.add(upgraded);
          return upgraded;
        }
      }
      uniqueMaterials.add(orig);
      return orig;
    };

    modelRoot.traverse((obj) => {
      if ((obj as THREE.Bone).isBone) boneCount += 1;
      const mesh = obj as THREE.Mesh;
      if (!mesh.isMesh) return;
      originalMeshes.set(mesh, { material: mesh.material, castShadow: mesh.castShadow, receiveShadow: mesh.receiveShadow });
      if (isAuthoredOutline(mesh)) {
        authoredOutlineCount++;
        mesh.castShadow = mesh.receiveShadow = false;
        return;
      }
      if ((mesh as THREE.SkinnedMesh).isSkinnedMesh) hasSkinnedMesh = true;
      meshCount += 1;
      triangleCount += countMeshTriangles(mesh);
      mesh.castShadow = castShadow;
      mesh.receiveShadow = receiveShadow;
      if (Array.isArray(mesh.material)) {
        mesh.material = mesh.material.map((m) => upgradeSingleMaterial(m, mesh));
      } else if (mesh.material) {
        mesh.material = upgradeSingleMaterial(mesh.material, mesh);
      }
    });

    // 2. Use hero-local hub positions and only articulate a complete two-axle layout.
    const wheelHubs = findWheelHubs(modelRoot, local, contract, assetKind === "vehicle");
    const fullBox = local.modelBox;
    const fullCenter = fullBox.getCenter(new THREE.Vector3());
    const fullSize = fullBox.isEmpty() ? new THREE.Vector3(1.85, 1.3, 4.2) : fullBox.getSize(new THREE.Vector3());

    const frontSteerPivots: THREE.Group[] = [];
    const wheelSpinPivots: THREE.Group[] = [];
    const wheelNodeNames: string[] = [];
    let wheelRadius = 0.34;
    let usingFallbackAccents = false;
    let rigStatus: HeroRigStatus;

    if (hasSkinnedMesh || boneCount >= 4) {
      rigStatus = "skinned-rig";
    } else if (wheelHubs.length === 4) {
      extractedWheels = wheelHubs.map(({ node }) => snapshotLocalTransform(node));
      for (const { node, center, front } of wheelHubs) {
        const name = node.name || "wheel";
        const steerPivot = new THREE.Group();
        steerPivot.name = `${name}_steer_pivot`;
        steerPivot.position.copy(center);
        wheelGroundGroup.add(steerPivot);

        const spinPivot = new THREE.Group();
        spinPivot.name = `${name}_spin_pivot`;
        steerPivot.add(spinPivot);

        // Preserve the complete local matrix, including shear from a scaled ancestor.
        spinPivot.add(node);
        node.matrix.makeTranslation(-center.x, -center.y, -center.z).multiply(local.matrices.get(node)!);
        node.matrix.decompose(node.position, node.quaternion, node.scale);
        node.matrixAutoUpdate = false;
        node.matrixWorldNeedsUpdate = true;

        if (front) frontSteerPivots.push(steerPivot);
        wheelSpinPivots.push(spinPivot);
        wheelNodeNames.push(name);
      }
      rigStatus = "articulated-wheels";
      wheelRadius = clamp(wheelHubs.reduce((sum, hub) => sum + hub.height * 0.5, 0) / wheelHubs.length, 0.18, 0.75);
    } else if (meshCount <= 1 && (assetKind === "vehicle" || assetKind === "character")) {
      rigStatus = "fused-single-mesh";
      if (assetKind === "vehicle" && allowFallbackAccents && !fullBox.isEmpty()) {
        const accents = buildFallbackRimAccents(fullBox, look, wheelGroundGroup);
        frontSteerPivots.push(...accents.frontSteerPivots);
        wheelSpinPivots.push(...accents.wheelSpinPivots);
        wheelRadius = accents.wheelRadius;
        ownedGeometries.push(...accents.disposables.geometries);
        ownedMaterials.push(...accents.disposables.materials);
        usingFallbackAccents = true;
      }
    } else {
      rigStatus = "static-prop";
    }

    // 2b. Optional visible seated chibi (or custom GLB) driver mounted cleanly inside normalized cockpit bounds
    if (opts.driver) {
      const driverOpts: SeatedDriverOptions = typeof opts.driver === "object" ? opts.driver : {};
      const { scale: _mountScale, ...chibiCreateOpts } = driverOpts;
      if (!driverHandle) {
        const driverObj =
          driverOpts.model ??
          createStylizedChibiDriver({
            look,
            lighting,
            scene,
            ...(opts.accentColor !== undefined ? { stripeColor: opts.accentColor } : {}),
            ...chibiCreateOpts,
          });
        driverHandle = mountSeatedDriver(body, driverObj, {
          ...driverOpts,
          fitBounds: fullBox,
        });
      } else {
        if (driverHandle.root.parent !== body) body.add(driverHandle.root);
        refitSeatedDriverRoot(driverHandle.root, driverHandle.driver, body, fullBox, driverOpts);
      }
    }

    // 3. Selective smooth ink outlines (adaptive thickness for high-poly Voxa3D meshes > 15k tris -> zero speckle!)
    if (wantOutline && authoredOutlineCount === 0) {
      const isHighPoly = triangleCount > 15_000;
      const thickness = isHighPoly
        ? clamp(opts.outlineThickness ?? 0.56, 0.48, 0.65)
        : opts.outlineThickness ?? 0.82;
      appliedOutlineThickness = thickness;
      activeOutline = attachSmoothOutline(root, {
        scene,
        lighting,
        thickness,
        minWidth: isHighPoly ? 0.005 : 0.0075,
        maxWidth: isHighPoly ? 0.020 : 0.030,
        color: opts.outlineColor ?? "#151326",
        maxDistance: isHighPoly ? 220 : 260,
        skipTransparent: true,
        filter: (mesh) =>
          mesh !== contactShadowBundle?.mesh &&
          mesh.parent !== headlightBundle?.group &&
          mesh.parent !== taillightBundle?.group &&
          !skipOutlineMeshes.has(mesh),
      });
    }

    // 4. Size & align feathered contact shadow, headlight haze cones, and brake/taillight glow from sockets or bounds
    if (contactShadowBundle) {
      const w = Math.max(1.1, fullSize.x * 1.38);
      const d = Math.max(1.1, fullSize.z * 1.18);
      contactShadowBundle.mesh.scale.set(w, 1, d);
      contactShadowBundle.mesh.position.set(fullCenter.x, 0.022, fullCenter.z);
    }

    const findSocketLocal = (pattern: RegExp): THREE.Vector3 | null => {
      let found: THREE.Object3D | null = null;
      modelRoot.traverse((obj) => {
        if (!found && obj.name && pattern.test(obj.name)) found = obj;
      });
      if (!found) return null;
      (found as THREE.Object3D).updateMatrixWorld(true);
      return body.worldToLocal((found as THREE.Object3D).getWorldPosition(new THREE.Vector3()));
    };

    if (headlightBundle) {
      const sockL = findSocketLocal(/^(?:Socket_|Mount_|Anchor_)?Headlight_?L$/i);
      const sockR = findSocketLocal(/^(?:Socket_|Mount_|Anchor_)?Headlight_?R$/i);
      const hlX = Math.max(0.32, fullSize.x * 0.36);
      const hlY = clamp(fullBox.min.y + fullSize.y * 0.46, 0.32, 1.1);
      const hlZ = fullBox.min.z - 0.02;
      headlightBundle.leftCone.position.copy(sockL ?? new THREE.Vector3(fullCenter.x - hlX, hlY, hlZ));
      headlightBundle.rightCone.position.copy(sockR ?? new THREE.Vector3(fullCenter.x + hlX, hlY, hlZ));
    }

    if (taillightBundle) {
      const sockL = findSocketLocal(/^(?:Socket_|Mount_|Anchor_)?Taillight_?L$/i);
      const sockR = findSocketLocal(/^(?:Socket_|Mount_|Anchor_)?Taillight_?R$/i);
      const tlX = Math.max(0.32, fullSize.x * 0.36);
      const tlY = clamp(fullBox.min.y + fullSize.y * 0.54, 0.36, 1.2);
      const tlZ = fullBox.max.z + 0.02;
      taillightBundle.leftGlow.position.copy(sockL ?? new THREE.Vector3(fullCenter.x - tlX, tlY, tlZ));
      taillightBundle.rightGlow.position.copy(sockR ?? new THREE.Vector3(fullCenter.x + tlX, tlY, tlZ));
      taillightBundle.brakeLight.position.set(fullCenter.x, tlY - 0.08, tlZ + 0.48);
    }

    const articulated = rigStatus === "articulated-wheels";
    root.updateWorldMatrix(true, true);
    wheelRigState = {
      rigStatus,
      articulated,
      wheelCount: articulated ? wheelSpinPivots.length : 0,
      frontWheelCount: frontSteerPivots.length,
      rearWheelCount: Math.max(0, wheelSpinPivots.length - frontSteerPivots.length),
      wheelNodeNames,
      usingFallbackAccents,
      frontSteerPivots,
      wheelSpinPivots,
      wheelRadius,
    };

    heroInfoState = {
      assetKind,
      rigStatus,
      triangleCount,
      wheelCount: wheelRigState.wheelCount,
      texturesPreserved: preservedTextures.size,
      meshCount,
      materialCount: uniqueMaterials.size,
      loadStatus,
      articulatedWheels: articulated,
      usingFallbackAccents,
      outlineCount: authoredOutlineCount + (activeOutline?.outlines.length ?? 0),
      outlineThickness: appliedOutlineThickness,
      hasContactShadow: Boolean(contactShadowBundle),
      hasHeadlightHaze: Boolean(headlightBundle),
      hasTaillightGlow: Boolean(taillightBundle),
    };
  }

  const createFallbackNode = (): THREE.Group => {
    if (opts.fallbackBuilder) return opts.fallbackBuilder();
    if (assetKind === "character") return createStylizedArticulatedRig();
    if (assetKind === "prop") {
      const g = new THREE.Group();
      g.name = "PressMakeFallbackProp";
      const m = new THREE.Mesh(
        new THREE.CapsuleGeometry(0.45, 0.7, 6, 12),
        new THREE.MeshStandardMaterial({ color: opts.accentColor ?? 0xd97706, roughness: 0.45 }),
      );
      m.position.y = 0.8;
      g.add(m);
      return g;
    }
    return buildFallbackVehicleModel(opts.accentColor);
  };

  let actorLoaderHandle: ReturnType<typeof loadActorWithContract> | null = null;
  let readyPromise: Promise<HeroPresentationHandle>;

  const upAxis = new THREE.Vector3(0, 1, 0);
  const tmpGroundNormal = new THREE.Vector3();
  const tmpLocalNormal = new THREE.Vector3();
  const tmpRootInvQuat = new THREE.Quaternion();
  const tmpShadowQuat = new THREE.Quaternion();

  const handle: HeroPresentationHandle = {
    root,
    body,
    wheelGroundGroup,
    contactShadow: contactShadowBundle?.mesh ?? null,
    headlightCones: headlightBundle?.group ?? null,
    taillightGlow: taillightBundle?.group ?? null,
    get ready() {
      return readyPromise;
    },
    get wheelRig() {
      return wheelRigState;
    },
    get driverHandle() {
      return driverHandle;
    },
    setMotion(motion: HeroMotionState): void {
      if (disposed) return;
      const dt = Math.max(0, Math.min(0.1, Number.isFinite(motion.dt) ? motion.dt : 0));
      const speed = Number.isFinite(motion.speed) ? motion.speed : 0;
      const steer = clamp(Number.isFinite(motion.steer) ? motion.steer! : 0, -0.65, 0.65);
      const slip = clamp(Number.isFinite(motion.slip) ? motion.slip! : 0, -1.25, 1.25);
      const brake = clamp(Number.isFinite(motion.brake) ? motion.brake! : 0, 0, 1);
      const boost = clamp(Number.isFinite(motion.boost) ? motion.boost! : 0, 0, 1);
      const reducedMotion = Boolean(motion.reducedMotion);

      // 1. Wheel articulation (spin + front steering)
      const r = Math.max(0.12, wheelRigState.wheelRadius);
      wheelSpinRad += (speed / r) * dt;
      for (const sp of wheelRigState.frontSteerPivots) {
        sp.rotation.y = steer;
      }
      for (const wp of wheelRigState.wheelSpinPivots) {
        wp.rotation.x = -wheelSpinRad;
      }

      // 2. Suspension body pitch (dive on brake, squat on boost) & drift roll (counter-steer safe)
      const targetPitch = reducedMotion ? 0 : clamp(boost * 0.032 - brake * 0.042, -0.06, 0.05);
      const slipWeight = clamp(Math.abs(slip) * 2.5, 0, 1);
      const rollInput = steer * (1 - slipWeight) + slip * (0.65 + 0.35 * slipWeight);
      const targetRoll = reducedMotion ? 0 : clamp(-rollInput * 0.085, -0.095, 0.095);
      const dampAlpha = dt > 0 ? 1 - Math.exp(-10 * dt) : 1;
      curPitch += (targetPitch - curPitch) * dampAlpha;
      curRoll += (targetRoll - curRoll) * dampAlpha;
      body.rotation.set(curPitch, 0, curRoll);
      body.position.y = Math.abs(curRoll) * 0.22 + Math.abs(curPitch) * 0.12;

      // 3. Brake & taillight glow intensity
      if (taillightBundle) {
        const baseEm = look === "unbound-neon" ? 3.0 : 2.2;
        taillightBundle.material.emissiveIntensity = baseEm + brake * 2.4;
        taillightBundle.brakeLight.intensity = look === "unbound-neon" ? 4.2 + brake * 4.5 : brake * 3.5;
      }
      for (const entry of brakeTargetMaterials) {
        entry.mat.emissiveIntensity = entry.baseEmissive + brake * 2.2;
      }

      // 4. Surface-conforming contact shadow alignment
      if (contactShadowBundle && motion.groundNormal) {
        readVec3(motion.groundNormal, tmpGroundNormal);
        if (tmpGroundNormal.lengthSq() > 1e-6) {
          tmpGroundNormal.normalize();
          root.updateMatrixWorld(true);
          root.getWorldQuaternion(tmpRootInvQuat).invert();
          tmpLocalNormal.copy(tmpGroundNormal).applyQuaternion(tmpRootInvQuat).normalize();
          tmpShadowQuat.setFromUnitVectors(upAxis, tmpLocalNormal);
          contactShadowBundle.mesh.quaternion.copy(tmpShadowQuat);
        }
      }

      // 5. Seated driver dynamic lean, head turn, and boost tuck
      if (driverHandle) {
        driverHandle.update(motion);
      }

      root.updateMatrixWorld(true);
      lighting.updateHeroMatrix(root.matrixWorld);
    },
    getHeroInfo(): HeroPresentationInfo {
      return { ...heroInfoState };
    },
    dispose(): void {
      if (disposed) return;
      disposed = true;
      cleanupPresentationExtras();
      if (actorLoaderHandle) {
        actorLoaderHandle.dispose();
        actorLoaderHandle = null;
      } else if (activeModelNode && ownsActiveModel) {
        disposeObjectTree(activeModelNode);
      }
      if (borrowedModelTransform) restoreLocalTransform(borrowedModelTransform);
      else activeModelNode?.removeFromParent();
      borrowedModelTransform = null;
      activeModelNode = null;

      if (contactShadowBundle) {
        contactShadowBundle.mesh.geometry.dispose();
        (contactShadowBundle.mesh.material as THREE.Material).dispose();
        contactShadowBundle.texture.dispose();
      }
      if (headlightBundle) {
        headlightBundle.geometry.dispose();
        headlightBundle.material.dispose();
      }
      if (driverHandle) {
        driverHandle.dispose();
        driverHandle = null;
      }
      if (taillightBundle) {
        taillightBundle.geometry.dispose();
        taillightBundle.material.dispose();
      }
      root.removeFromParent();
      root.clear();
    },
  };

  if (opts.model) {
    adoptHeroModel(opts.model, "loaded", opts.contract ?? null, false);
    readyPromise = Promise.resolve(handle);
    opts.onReady?.(handle);
  } else if (opts.glbUrl) {
    const initialFallback = createFallbackNode();
    adoptHeroModel(initialFallback, "loading", opts.contract ?? null, true);

    actorLoaderHandle = loadActorWithContract({
      glbUrl: opts.glbUrl,
      ...(opts.contractUrl ? { contractUrl: opts.contractUrl } : {}),
      ...(opts.contract ? { contract: opts.contract } : {}),
      castShadow,
      receiveShadow,
      bindHumanoidPose: opts.bindHumanoidPose ?? assetKind === "character",
      fallbackBuilder: () => ({ root: new THREE.Group() }),
    });

    readyPromise = actorLoaderHandle.ready.then((asset: LoadedGlbAsset) => {
      if (disposed) return handle;
      if (asset.status === "loaded") {
        const resolvedContract = (asset.contract as HeroActorContract | null) ?? opts.contract ?? null;
        adoptHeroModel(asset.root, "loaded", resolvedContract, false);
      } else {
        currentLoadStatus = "fallback";
        heroInfoState = { ...heroInfoState, loadStatus: "fallback" };
      }
      opts.onReady?.(handle);
      return handle;
    });
  } else {
    const fallbackNode = createFallbackNode();
    adoptHeroModel(fallbackNode, "fallback", opts.contract ?? null, true);
    readyPromise = Promise.resolve(handle);
    opts.onReady?.(handle);
  }

  return handle;
}

// ============================================================================
// Signature Action VFX Composer (Single ContactBus -> Smoke/Graffiti + Skids + Nitro + Shards)
// ============================================================================

export interface SignatureEffectsOptions {
  readonly look?: CinemaLookPreset;
  /** Optional objectId filter (defaults to heroMount.userData.pressmakeObjectId when present) so rival events never trigger player VFX. */
  readonly objectId?: string;
  /** Optional hero body mount for exhaust plumes & graffiti wings (auto-synced mount created if omitted). */
  readonly heroMount?: THREE.Object3D;
  /** Optional SplineRoadTrack to ground dual tire skid marks cleanly onto banked road decks. */
  readonly track?: SplineRoadTrack;
  /** Enable dual tire skid marks even when no track is provided (default true if track provided). */
  readonly enableSkids?: boolean;
  readonly wheelTrackHalf?: number;
  readonly tireWidth?: number;
  readonly exhaustOffsets?: readonly Vec3Tuple[];
  readonly sunDirection?: VfxVec3Like;
  readonly viewportAspect?: number;
  readonly intensity?: number;
  readonly reducedMotion?: boolean;
  readonly maxShards?: number;
  readonly seed?: number;
}

export interface SignatureEffectsHeroState {
  readonly position?: VfxVec3Like;
  readonly heading?: number;
  readonly speed?: number;
  readonly slip?: number;
  readonly drifting?: boolean;
  readonly driftIntensity?: number;
  readonly boosting?: boolean;
  readonly boost?: number;
  readonly bank?: number;
  readonly trackS?: number;
  readonly forward?: VfxVec3Like;
  readonly right?: VfxVec3Like;
  readonly viewportAspect?: number;
}

export interface SignatureEffectsStats {
  readonly activeSmokePuffs: number;
  readonly activeSparks: number;
  readonly activeShards: number;
  readonly skidPoints: number;
  readonly intensity: number;
  readonly reducedMotion: boolean;
}

export interface SignatureEffectsHandle {
  readonly group: THREE.Group;
  readonly look: CinemaLookPreset;
  readonly celSmoke: MergedCelSmokeHandle | null;
  readonly unboundVfx: UnboundGraffitiVfxHandle | null;
  readonly skids: (DualSkidMarksHandle & { breakTrack(): void }) | null;
  readonly exhaust: NitroExhaustHandle;
  readonly exhaustLight: THREE.PointLight;
  readonly impactShards: THREE.InstancedMesh;
  setTuning(intensity: number, reducedMotion?: boolean): void;
  update(dt: number, heroState?: SignatureEffectsHeroState): void;
  reset(seed?: number): void;
  getStats(): SignatureEffectsStats;
  dispose(): void;
}

interface ImpactShardSlot {
  active: boolean;
  age: number;
  life: number;
  px: number;
  py: number;
  pz: number;
  vx: number;
  vy: number;
  vz: number;
  rx: number;
  ry: number;
  rz: number;
  vrx: number;
  vry: number;
  vrz: number;
  scale: number;
  groundY: number;
}

/**
 * Composes all hero signature action VFX from ONE authoritative ContactBus:
 * - Bold ground-hugging merged-silhouette cel drift smoke (`stylized-cel`) OR Unbound calligraphic
 *   graffiti wings + cel plasma exhaust + parabolic drift sparks (`unbound-neon`)
 * - Bank-conforming dual tire skid marks (`createDualTireSkidSystem` when `track` or `enableSkids` set)
 * - Twin dynamic nitro exhaust plumes with road glow PointLight
 * - Pooled faceted impact burst shards on landings, hazards, and objective hits
 */
export function createSignatureEffects(
  scene: THREE.Scene,
  bus: ContactBus,
  opts: SignatureEffectsOptions = {},
): SignatureEffectsHandle {
  const look: CinemaLookPreset = opts.look ?? "stylized-cel";
  const initialSeed = opts.seed ?? 4242;
  let rng = createSeededRng(initialSeed);
  let intensity = clamp(opts.intensity ?? 1.0, 0, 2.0);
  let reducedMotion = Boolean(opts.reducedMotion);
  let disposed = false;
  let elapsed = 0;
  let smokeAccum = 0;
  let busBoostPulse = 0;
  let wasDrifting = false;

  const group = new THREE.Group();
  group.name = "PressMakeSignatureEffects";
  group.userData.pressmakeRole = "vfx";
  scene.add(group);

  const ownMount = !opts.heroMount;
  const mount = opts.heroMount ?? new THREE.Group();
  const mountObjectId =
    typeof opts.heroMount?.userData?.pressmakeObjectId === "string" &&
    opts.heroMount.userData.pressmakeObjectId.trim()
      ? opts.heroMount.userData.pressmakeObjectId.trim()
      : typeof opts.heroMount?.parent?.userData?.pressmakeObjectId === "string" &&
          opts.heroMount.parent.userData.pressmakeObjectId.trim()
        ? opts.heroMount.parent.userData.pressmakeObjectId.trim()
        : undefined;
  const expectedObjectId =
    typeof opts.objectId === "string" && opts.objectId.trim()
      ? opts.objectId.trim()
      : mountObjectId;
  if (ownMount) {
    mount.name = "PressMakeSignatureHeroMount";
    mount.userData.pressmakeRole = "vfx";
    group.add(mount);
  }

  const celSmoke =
    look === "stylized-cel"
      ? createMergedCelSmoke(scene, null, {
          style: "bold-drift-plume",
          groundHug: true,
          ...(opts.sunDirection ? { sunDirection: opts.sunDirection } : {}),
          ...(opts.viewportAspect !== undefined ? { viewportAspect: opts.viewportAspect } : {}),
          seed: initialSeed ^ 0x11a3,
        })
      : null;

  const unboundVfx =
    look === "unbound-neon"
      ? createUnboundGraffitiVfx(mount, null, {
          exhaustLayout: "dual",
          ...(opts.exhaustOffsets ? { exhaustOffsets: opts.exhaustOffsets } : {}),
          worldParent: scene,
          seed: initialSeed ^ 0x22b5,
        })
      : null;

  const skids =
    opts.track || opts.enableSkids
      ? createDualTireSkidSystem(scene, {
          ...(opts.track ? { track: opts.track } : {}),
          ...(opts.wheelTrackHalf !== undefined ? { wheelTrackHalf: opts.wheelTrackHalf } : {}),
          ...(opts.tireWidth !== undefined ? { tireWidth: opts.tireWidth } : {}),
        })
      : null;

  const leftExhaust: readonly [number, number, number] = opts.exhaustOffsets?.[0] ?? [-0.42, 0.32, 2.24];
  const rightExhaust: readonly [number, number, number] =
    opts.exhaustOffsets?.[1] ?? [-leftExhaust[0], leftExhaust[1], leftExhaust[2]];
  const exhaust = createNitroExhaustSystem(mount, {
    leftOffset: leftExhaust,
    rightOffset: rightExhaust,
  });

  const exhaustLight = new THREE.PointLight(look === "unbound-neon" ? 0x00d8ff : 0xff9f38, 0, 12, 1.8);
  exhaustLight.name = "SignatureNitroRoadGlow";
  exhaustLight.userData.pressmakeRole = "vfx";
  exhaustLight.position.set(0, 0.42, Math.max(leftExhaust[2], rightExhaust[2]) + 0.55);
  mount.add(exhaustLight);

  // Pooled impact burst shards (faceted tetrahedra)
  const maxShards = Math.max(12, Math.floor(opts.maxShards ?? 64));
  const shardGeo = new THREE.TetrahedronGeometry(0.14, 0);
  const shardMat = new THREE.MeshBasicMaterial({
    color: 0xffffff,
    toneMapped: false,
  });
  const impactShards = new THREE.InstancedMesh(shardGeo, shardMat, maxShards);
  impactShards.name = "SignatureImpactShards";
  impactShards.userData.pressmakeRole = "vfx";
  impactShards.frustumCulled = false;
  impactShards.count = 0;
  group.add(impactShards);

  const shardPalette =
    look === "unbound-neon"
      ? [new THREE.Color(0x00e5ff), new THREE.Color(0xb8ff2c), new THREE.Color(0xff1e84)]
      : [new THREE.Color(0xffd166), new THREE.Color(0xff6b35), new THREE.Color(0xfff4d6)];
  for (let i = 0; i < maxShards; i++) {
    impactShards.setColorAt(i, shardPalette[i % shardPalette.length]!);
  }
  if (impactShards.instanceColor) impactShards.instanceColor.needsUpdate = true;

  const shardSlots: ImpactShardSlot[] = Array.from({ length: maxShards }, () => ({
    active: false,
    age: 0,
    life: 0.5,
    px: 0,
    py: 0,
    pz: 0,
    vx: 0,
    vy: 0,
    vz: 0,
    rx: 0,
    ry: 0,
    rz: 0,
    vrx: 0,
    vry: 0,
    vrz: 0,
    scale: 1,
    groundY: 0,
  }));
  let shardCursor = 0;
  let activeShardCount = 0;
  const dummy = new THREE.Object3D();

  const syncShards = (): void => {
    let idx = 0;
    for (let i = 0; i < maxShards; i++) {
      const s = shardSlots[i]!;
      if (!s.active) continue;
      const t = clamp(s.age / Math.max(s.life, 0.001), 0, 1);
      const sc = Math.max(0.02, s.scale * (1 - t * 0.85));
      dummy.position.set(s.px, s.py, s.pz);
      dummy.rotation.set(s.rx, s.ry, s.rz);
      dummy.scale.set(sc * 1.4, sc * 0.65, sc);
      dummy.updateMatrix();
      impactShards.setMatrixAt(idx, dummy.matrix);
      idx += 1;
    }
    activeShardCount = idx;
    impactShards.count = idx;
    impactShards.instanceMatrix.needsUpdate = true;
  };

  const emitShardBurst = (origin: Vec3Tuple, count: number, power: number): void => {
    if (disposed || intensity <= 0.01) return;
    const scaledCount = Math.max(1, Math.round(count * intensity * (reducedMotion ? 0.35 : 1)));
    for (let i = 0; i < scaledCount; i++) {
      const s = shardSlots[shardCursor]!;
      shardCursor = (shardCursor + 1) % maxShards;
      const angle = (i / scaledCount) * Math.PI * 2 + (rng() - 0.5) * 0.65;
      const spd = (2.8 + rng() * 5.2) * power;
      s.active = true;
      s.age = 0;
      s.life = 0.34 + rng() * 0.36;
      s.groundY = origin[1];
      s.px = origin[0] + (rng() - 0.5) * 0.3;
      s.py = origin[1] + 0.18 + rng() * 0.25;
      s.pz = origin[2] + (rng() - 0.5) * 0.3;
      s.vx = Math.cos(angle) * spd;
      s.vy = (2.4 + rng() * 4.4) * power;
      s.vz = Math.sin(angle) * spd;
      s.rx = rng() * Math.PI * 2;
      s.ry = rng() * Math.PI * 2;
      s.rz = rng() * Math.PI * 2;
      s.vrx = (rng() - 0.5) * 14;
      s.vry = (rng() - 0.5) * 14;
      s.vrz = (rng() - 0.5) * 14;
      s.scale = (0.75 + rng() * 0.7) * Math.min(1.35, 0.7 + intensity * 0.45);
    }
    syncShards();
  };

  const onContactEvent = (ev: ContactEvent): void => {
    if (disposed || intensity <= 0.01) return;
    if (ev.objectId) {
      if (expectedObjectId) {
        if (ev.objectId !== expectedObjectId) return;
      } else if (/^(?:rival|opponent|ai[_-]?)/i.test(ev.objectId)) {
        return;
      }
    }
    if (ev.kind === "boost_ignite" || ev.kind === "boost_tick") {
      busBoostPulse = Math.max(busBoostPulse, clamp(ev.intensity, 0.45, 1.0));
    } else if (ev.kind === "ground_carve" && ev.intensity > 0.12) {
      if (celSmoke) {
        const count = reducedMotion ? 1 : ev.intensity > 0.55 ? 3 : 2;
        const scaledCount = Math.max(1, Math.round(count * Math.min(1.5, intensity)));
        for (let i = 0; i < scaledCount; i++) {
          celSmoke.emit(
            [
              ev.position[0] + (rng() - 0.5) * 0.5,
              ev.position[1] + 0.14,
              ev.position[2] + (rng() - 0.5) * 0.5,
            ],
            [
              ev.velocity[0] * -0.22 + (rng() - 0.5) * 2.6,
              0.38 + rng() * 0.42,
              ev.velocity[2] * -0.22 + (rng() - 0.5) * 2.6,
            ],
            (0.66 + ev.intensity * 0.46 + rng() * 0.2) * Math.min(1.3, 0.65 + intensity * 0.4),
            1.02 + rng() * 0.42,
          );
        }
      }
      if (unboundVfx && ev.intensity > 0.2) {
        const count = reducedMotion ? 1 : Math.max(1, Math.round(3 * Math.min(1.5, intensity)));
        for (let i = 0; i < count; i++) {
          unboundVfx.emitSpark(
            [ev.position[0], ev.position[1] + 0.04, ev.position[2]],
            [
              -ev.velocity[0] * 0.35 + (rng() - 0.5) * 6.0,
              2.4 + rng() * 3.8,
              -ev.velocity[2] * 0.35 + (rng() - 0.5) * 6.0,
            ],
            rng() > 0.72,
          );
        }
      }
    } else if (ev.kind === "hazard_hit") {
      emitShardBurst(ev.position, 14, 0.9 + ev.intensity * 0.6);
      if (unboundVfx) {
        const count = reducedMotion ? 2 : Math.max(2, Math.round(8 * Math.min(1.5, intensity)));
        for (let i = 0; i < count; i++) {
          unboundVfx.emitSpark(
            [ev.position[0], ev.position[1] + 0.06, ev.position[2]],
            [
              -ev.velocity[0] * 0.35 + (rng() - 0.5) * 7.2,
              2.8 + rng() * 4.6,
              -ev.velocity[2] * 0.35 + (rng() - 0.5) * 7.2,
            ],
            rng() > 0.68,
          );
        }
      }
    } else if (ev.kind === "land" && ev.intensity > 0.2) {
      if (celSmoke) {
        const count = reducedMotion ? 2 : 4;
        for (let i = 0; i < count; i++) {
          const angle = (i / count) * Math.PI * 2 + rng() * 0.5;
          celSmoke.emit(
            [ev.position[0] + Math.cos(angle) * 0.42, ev.position[1] + 0.14, ev.position[2] + Math.sin(angle) * 0.42],
            [Math.cos(angle) * 2.4, 0.5 + rng() * 0.4, Math.sin(angle) * 2.4],
            0.62 + ev.intensity * 0.35,
            0.78 + rng() * 0.32,
          );
        }
      }
      if (ev.intensity > 0.25) {
        emitShardBurst(ev.position, 8, 0.65 + ev.intensity * 0.5);
      }
    } else if (ev.kind === "objective_hit" || ev.kind === "rescue_complete") {
      emitShardBurst(ev.position, 12, 0.85 + ev.intensity * 0.4);
    }
  };

  const unsubscribe = bus.subscribe(onContactEvent);
  const tmpPos = new THREE.Vector3();
  const tmpFwd = new THREE.Vector3(0, 0, -1);
  const tmpRight = new THREE.Vector3(1, 0, 0);
  const tmpRearL = new THREE.Vector3();
  const tmpRearR = new THREE.Vector3();

  return {
    group,
    look,
    celSmoke,
    unboundVfx,
    skids,
    exhaust,
    exhaustLight,
    impactShards,
    setTuning(nextIntensity: number, nextReducedMotion?: boolean): void {
      if (disposed) return;
      if (Number.isFinite(nextIntensity)) {
        intensity = clamp(nextIntensity, 0, 2.0);
      }
      if (nextReducedMotion !== undefined) {
        reducedMotion = Boolean(nextReducedMotion);
      }
    },
    update(dt: number, heroState?: SignatureEffectsHeroState): void {
      if (disposed) return;
      const step = Math.max(0, Math.min(0.1, Number.isFinite(dt) ? dt : 0));
      if (!reducedMotion) elapsed += step;
      busBoostPulse = Math.max(0, busBoostPulse - step * 1.9);

      if (heroState?.viewportAspect !== undefined && celSmoke) {
        celSmoke.setViewportAspect(heroState.viewportAspect);
      }

      if (ownMount && heroState?.position) {
        readVec3(heroState.position, mount.position);
        if (typeof heroState.heading === "number" && Number.isFinite(heroState.heading)) {
          mount.rotation.set(0, heroState.heading, 0);
        }
      }

      const heading = heroState?.heading ?? mount.rotation.y;
      if (heroState?.forward) {
        readVec3(heroState.forward, tmpFwd).normalize();
      } else {
        tmpFwd.set(-Math.sin(heading), 0, -Math.cos(heading));
      }
      if (heroState?.right) {
        readVec3(heroState.right, tmpRight).normalize();
      } else {
        tmpRight.set(Math.cos(heading), 0, -Math.sin(heading));
      }
      if (heroState?.position) {
        readVec3(heroState.position, tmpPos);
      } else {
        mount.getWorldPosition(tmpPos);
      }

      const slipAbs = Math.abs(heroState?.slip ?? 0);
      const drifting = Boolean(heroState?.drifting) || slipAbs > 0.18;
      const driftStrength = clamp(heroState?.driftIntensity ?? (drifting ? Math.max(0.45, slipAbs) : 0), 0, 1);
      const boostStrength = clamp(
        Math.max(busBoostPulse, heroState?.boost ?? (heroState?.boosting ? 1 : 0)) * intensity,
        0,
        1.5,
      );

      // 1. Twin nitro exhaust plumes + dynamic road glow light
      const showExhaust = boostStrength > 0.05 && intensity > 0.01;
      exhaust.update(showExhaust, reducedMotion ? Math.min(0.65, boostStrength) : boostStrength, elapsed);
      const flicker = reducedMotion ? 1.0 : 0.88 + 0.14 * Math.sin(elapsed * 46);
      exhaustLight.intensity = showExhaust ? boostStrength * (look === "unbound-neon" ? 9.5 : 6.2) * flicker : 0;

      // 2. Ground-hugging bold cel drift smoke plumes (stylized-cel)
      if (celSmoke) {
        if (drifting && intensity > 0.01 && step > 0) {
          const rate = (reducedMotion ? 8 : 28) * clamp(intensity, 0.25, 1.8) * (0.55 + driftStrength * 0.65);
          smokeAccum += step * rate;
          const wheelHalf = opts.wheelTrackHalf ?? 0.82;
          while (smokeAccum >= 1) {
            smokeAccum -= 1;
            tmpRearL.copy(tmpPos).addScaledVector(tmpRight, -wheelHalf).addScaledVector(tmpFwd, -1.28);
            tmpRearR.copy(tmpPos).addScaledVector(tmpRight, wheelHalf).addScaledVector(tmpFwd, -1.28);
            const tire = rng() > 0.5 ? tmpRearR : tmpRearL;
            const sideSign = tire === tmpRearR ? 1 : -1;
            celSmoke.emit(
              [tire.x + (rng() - 0.5) * 0.24, tire.y + 0.16, tire.z + (rng() - 0.5) * 0.24],
              [
                -tmpFwd.x * (2.4 + rng() * 1.4) + tmpRight.x * sideSign * (0.9 + rng() * 1.4),
                0.35 + rng() * 0.42,
                -tmpFwd.z * (2.4 + rng() * 1.4) + tmpRight.z * sideSign * (0.9 + rng() * 1.4),
              ],
              (0.68 + driftStrength * 0.42 + rng() * 0.18) * Math.min(1.3, 0.65 + intensity * 0.4),
              0.95 + rng() * 0.42,
            );
          }
        }
        celSmoke.update(step);
      }

      // 3. Unbound graffiti wings + cel plasma + sparks (unbound-neon)
      if (unboundVfx) {
        unboundVfx.update(step, {
          nitro: boostStrength,
          drift: drifting ? driftStrength * Math.min(1, intensity) : 0,
          speedNorm: clamp((heroState?.speed ?? 0) / 45, 0, 1),
          reducedMotion,
          forward: tmpFwd,
          right: tmpRight,
        });
      }

      // 4. Dual tire skid marks
      if (skids) {
        if (drifting && heroState?.position && intensity > 0.01) {
          skids.stamp(
            tmpPos.x,
            tmpPos.y,
            tmpPos.z,
            heading,
            driftStrength,
            heroState.bank ?? 0,
            heroState.trackS,
          );
          wasDrifting = true;
        } else if (wasDrifting) {
          skids.breakTrack();
          wasDrifting = false;
        }
      }

      // 5. Impact burst shard physics
      if (step > 0 && activeShardCount > 0) {
        const drag = Math.pow(0.6, step);
        for (let i = 0; i < maxShards; i++) {
          const s = shardSlots[i]!;
          if (!s.active) continue;
          s.age += step;
          if (s.age >= s.life) {
            s.active = false;
            continue;
          }
          s.vy -= 14.5 * step;
          s.vx *= drag;
          s.vz *= drag;
          s.px += s.vx * step;
          s.py += s.vy * step;
          s.pz += s.vz * step;
          if (s.py < s.groundY + 0.04) {
            s.py = s.groundY + 0.04;
            s.vy = Math.abs(s.vy) * 0.38;
          }
          s.rx += s.vrx * step;
          s.ry += s.vry * step;
          s.rz += s.vrz * step;
        }
        syncShards();
      }
    },
    reset(seed?: number): void {
      if (disposed) return;
      rng = createSeededRng(seed ?? initialSeed);
      elapsed = 0;
      smokeAccum = 0;
      busBoostPulse = 0;
      wasDrifting = false;
      celSmoke?.reset(seed !== undefined ? seed ^ 0x11a3 : undefined);
      unboundVfx?.reset(seed !== undefined ? seed ^ 0x22b5 : undefined);
      skids?.reset();
      exhaust.update(false, 0, 0);
      exhaustLight.intensity = 0;
      shardCursor = 0;
      for (const s of shardSlots) {
        s.active = false;
        s.age = 0;
      }
      syncShards();
    },
    getStats(): SignatureEffectsStats {
      return {
        activeSmokePuffs: celSmoke?.activeCount() ?? 0,
        activeSparks: unboundVfx?.activeSparkCount() ?? 0,
        activeShards: activeShardCount,
        skidPoints: skids?.pointCount() ?? 0,
        intensity,
        reducedMotion,
      };
    },
    dispose(): void {
      if (disposed) return;
      disposed = true;
      unsubscribe();
      celSmoke?.dispose();
      unboundVfx?.dispose();
      skids?.dispose();
      exhaust.dispose();
      exhaustLight.removeFromParent();
      impactShards.removeFromParent();
      impactShards.dispose();
      shardGeo.dispose();
      shardMat.dispose();
      group.removeFromParent();
      group.clear();
      activeShardCount = 0;
    },
  };
}

// ============================================================================
// Visible Seated Chibi Human Driver & Cohesive Opponent Fleet Livery
// ============================================================================

export interface ChibiDriverOptions {
  readonly suitColor?: THREE.ColorRepresentation;
  readonly helmetColor?: THREE.ColorRepresentation;
  readonly stripeColor?: THREE.ColorRepresentation;
  readonly visorColor?: THREE.ColorRepresentation;
  readonly skinColor?: THREE.ColorRepresentation;
  readonly hairColor?: THREE.ColorRepresentation;
  readonly gloveColor?: THREE.ColorRepresentation;
  readonly scarfColor?: THREE.ColorRepresentation;
  /** Include playful trailing racing scarf behind collar (default true). */
  readonly scarf?: boolean;
  readonly scale?: number;
  readonly look?: HeroLookMode;
  readonly lighting?: CelLightingController;
  readonly scene?: THREE.Scene;
  readonly castShadow?: boolean;
  readonly receiveShadow?: boolean;
}

export interface SeatedDriverMountOptions {
  /** Explicit seat position in body-local coordinates (auto-fitted from cockpit bounds if omitted). */
  readonly seatOffset?: VfxVec3Like;
  /** Optional explicit driver scale multiplier. */
  readonly scale?: number;
  /** Optional yaw offset (radians) if a custom GLB driver faces +Z instead of -Z. */
  readonly yawOffset?: number;
  /** Subtle forward lean angle in radians (default 0.08). */
  readonly baseLean?: number;
  /** Auto-fit seat height & scale from vehicle bounds when seatOffset is omitted (default true). */
  readonly autoFit?: boolean;
  /** Pre-posed imported art leans as one body; never infer a head or turn the whole pelvis as a head. */
  readonly rigPolicy?: "named-pivots" | "whole-body";
  /** Internal/optional pre-computed local vehicle bounding box. */
  readonly fitBounds?: THREE.Box3;
}

export interface SeatedDriverOptions extends ChibiDriverOptions, SeatedDriverMountOptions {
  /** Optional pre-loaded custom GLB driver Object3D instead of the built-in stylized chibi driver. */
  readonly model?: THREE.Object3D;
}

export interface SeatedDriverHandle {
  readonly root: THREE.Group;
  readonly driver: THREE.Object3D;
  readonly headPivot: THREE.Object3D;
  readonly torsoPivot: THREE.Object3D;
  update(motion: Pick<HeroMotionState, "speed" | "steer" | "slip" | "boost" | "brake" | "dt" | "reducedMotion">): void;
  dispose(): void;
}

export interface OpponentLiveryOptions {
  /** Racing number displayed on crisp front & rear number plates (e.g. 2, 3, 7). */
  readonly number?: number | string;
  /** Rival accent color used on trim/plates/stripes and untextured body_paint/badge slots. */
  readonly accentColor?: THREE.ColorRepresentation;
  /** Optional rival helmet color (also auto-mounts a matching chibi driver if none present and driver !== false). */
  readonly helmetColor?: THREE.ColorRepresentation;
  /** Optional rival driver suit color (defaults to accentColor). */
  readonly suitColor?: THREE.ColorRepresentation;
  /** Optional explicit slot pattern allowing tinting of matching material/mesh names. */
  readonly paintSlotPattern?: RegExp;
  /** Optional objectId tag (e.g. "rival-1") applied to root.userData.pressmakeObjectId. */
  readonly objectId?: string;
  /** Mount a seated chibi driver inside the opponent kart (defaults true when helmetColor is set). */
  readonly driver?: boolean | SeatedDriverOptions;
  readonly look?: HeroLookMode;
  readonly lighting?: CelLightingController;
  readonly scene?: THREE.Scene;
  readonly targetHeight?: number;
  /** Mount front/rear racing number plates & aero livery trim badge (default true). */
  readonly liveryPlates?: boolean;
}

interface ChibiDriverPivots {
  readonly torsoPivot: THREE.Object3D;
  readonly headPivot: THREE.Object3D;
  readonly leftArmPivot: THREE.Object3D | null;
  readonly rightArmPivot: THREE.Object3D | null;
  readonly scarfPivot: THREE.Object3D | null;
}

const CHIBI_DRIVER_OWNED_DISPOSABLES = new WeakMap<
  THREE.Object3D,
  { geometries: THREE.BufferGeometry[]; materials: THREE.Material[] }
>();

const CLONED_OPPONENT_OWNED_DISPOSABLES = new WeakMap<
  THREE.Object3D,
  {
    geometries: THREE.BufferGeometry[];
    materials: THREE.Material[];
    textures: THREE.Texture[];
    driverHandle: SeatedDriverHandle | null;
  }
>();

/** Merges transformed geometry parts into ONE non-primitive THREE.BufferGeometry and disposes sources. */
function mergeSculptedGeometries(
  parts: ReadonlyArray<{ readonly geo: THREE.BufferGeometry; readonly matrix?: THREE.Matrix4 }>,
): THREE.BufferGeometry {
  const positions: number[] = [];
  const normals: number[] = [];
  const uvs: number[] = [];
  const v = new THREE.Vector3();
  const n = new THREE.Vector3();
  const nMat = new THREE.Matrix3();

  for (const part of parts) {
    const nonIdx = part.geo.index ? part.geo.toNonIndexed() : part.geo;
    if (!nonIdx.getAttribute("normal")) nonIdx.computeVertexNormals();
    const posAttr = nonIdx.getAttribute("position");
    const normAttr = nonIdx.getAttribute("normal");
    const uvAttr = nonIdx.getAttribute("uv");
    if (part.matrix) nMat.getNormalMatrix(part.matrix);

    for (let i = 0; i < posAttr.count; i++) {
      v.set(posAttr.getX(i), posAttr.getY(i), posAttr.getZ(i));
      n.set(normAttr.getX(i), normAttr.getY(i), normAttr.getZ(i));
      if (part.matrix) {
        v.applyMatrix4(part.matrix);
        n.applyMatrix3(nMat).normalize();
      }
      positions.push(v.x, v.y, v.z);
      normals.push(n.x, n.y, n.z);
      if (uvAttr) {
        uvs.push(uvAttr.getX(i), uvAttr.getY(i));
      } else {
        uvs.push(0, 0);
      }
    }
    if (nonIdx !== part.geo) nonIdx.dispose();
    part.geo.dispose();
  }

  const merged = new THREE.BufferGeometry();
  merged.setAttribute("position", new THREE.Float32BufferAttribute(positions, 3));
  merged.setAttribute("normal", new THREE.Float32BufferAttribute(normals, 3));
  merged.setAttribute("uv", new THREE.Float32BufferAttribute(uvs, 2));
  merged.computeBoundingBox();
  merged.computeBoundingSphere();
  return merged;
}

function makeTransform(
  tx = 0,
  ty = 0,
  tz = 0,
  rx = 0,
  ry = 0,
  rz = 0,
  sx = 1,
  sy = 1,
  sz = 1,
): THREE.Matrix4 {
  const m = new THREE.Matrix4();
  const q = new THREE.Quaternion().setFromEuler(new THREE.Euler(rx, ry, rz));
  m.compose(new THREE.Vector3(tx, ty, tz), q, new THREE.Vector3(sx, sy, sz));
  return m;
}

/** Smooth organic lathe profile sculpted into a raw BufferGeometry part for merging. */
function buildSculptedLathe(
  profile: ReadonlyArray<readonly [number, number]>,
  radialSegs: number,
  scaleX = 1,
  scaleZ = 1,
  phiStart = 0,
  phiLength = Math.PI * 2,
): THREE.BufferGeometry {
  const pts = profile.map(([r, y]) => new THREE.Vector2(Math.max(0, r), y));
  const geo = new THREE.LatheGeometry(pts, radialSegs, phiStart, phiLength);
  if (scaleX !== 1 || scaleZ !== 1) geo.scale(scaleX, 1, scaleZ);
  geo.computeVertexNormals();
  return geo;
}

function makeChibiMaterial(
  color: THREE.ColorRepresentation,
  look: HeroLookMode,
  opts: {
    readonly name: string;
    readonly lighting?: CelLightingController | undefined;
    readonly scene?: THREE.Scene | undefined;
    readonly roughness?: number;
    readonly metalness?: number;
    readonly shadowTint?: THREE.ColorRepresentation;
    readonly specStrength?: number;
    readonly rimStrength?: number;
  },
): THREE.Material {
  if (look === "stylized-cel") {
    const mat = createStylizedCelMaterial({
      color,
      ...(opts.scene ? { scene: opts.scene } : {}),
      ...(opts.lighting ? { lighting: opts.lighting } : {}),
      shadowTint: opts.shadowTint ?? "#4c3d75",
      midTint: "#fff7ee",
      highlightTint: "#fff1d8",
      shadowThreshold: 0.08,
      highlightThreshold: 0.52,
      specStrength: opts.specStrength ?? 0.34,
      specPower: 34,
      rimColor: "#ffd88a",
      rimStrength: opts.rimStrength ?? 0.44,
      rimPower: 2.5,
      rimThreshold: 0.42,
    });
    mat.name = opts.name;
    return mat;
  }
  return new THREE.MeshStandardMaterial({
    name: opts.name,
    color,
    roughness: opts.roughness ?? 0.34,
    metalness: opts.metalness ?? 0.14,
  });
}

/**
 * Builds a cohesive, expressive Q-version chibi human kart racer (~1:2.2 head-to-body ratio)
 * composed entirely of merged sculpted BufferGeometries (ZERO raw SphereGeometry/CylinderGeometry
 * primitive spam!). Features a glossy open-face racing helmet with twin stripes + aero rear fin,
 * raised front goggles + rear strap, cheerful anime face/eyes/bangs, colored racing suit with
 * harness & rear badge, articulated arms gripping the steering wheel, and a fluttering scarf.
 */
export function createStylizedChibiDriver(opts: ChibiDriverOptions = {}): THREE.Group {
  const look: HeroLookMode = opts.look ?? "stylized-cel";
  const lighting = opts.lighting ?? (opts.scene ? getCelLightingController(opts.scene) : undefined);
  const castShadow = opts.castShadow ?? true;
  const receiveShadow = opts.receiveShadow ?? true;
  const includeScarf = opts.scarf ?? true;

  const root = new THREE.Group();
  root.name = "PressMakeChibiDriver";
  root.userData.pressmakeRole = "driver";
  root.userData.pressmakeVisibleDriver = true;

  const ownedGeometries: THREE.BufferGeometry[] = [];
  const ownedMaterials: THREE.Material[] = [];

  const addMesh = (
    parent: THREE.Object3D,
    name: string,
    geo: THREE.BufferGeometry,
    mat: THREE.Material,
  ): THREE.Mesh => {
    ownedGeometries.push(geo);
    ownedMaterials.push(mat);
    const mesh = new THREE.Mesh(geo, mat);
    mesh.name = name;
    mesh.castShadow = castShadow;
    mesh.receiveShadow = receiveShadow;
    mesh.userData.pressmakeRole = "driver";
    parent.add(mesh);
    return mesh;
  };

  const suitMat = makeChibiMaterial(opts.suitColor ?? 0x2563eb, look, {
    name: "driver_suit",
    lighting,
    scene: opts.scene,
    roughness: 0.46,
    shadowTint: "#2c2d68",
  });
  const trimMat = makeChibiMaterial(opts.stripeColor ?? 0xef4444, look, {
    name: "driver_stripe",
    lighting,
    scene: opts.scene,
    roughness: 0.36,
    shadowTint: "#5b2448",
  });
  const helmetMat = makeChibiMaterial(opts.helmetColor ?? 0xf7f9ff, look, {
    name: "driver_helmet",
    lighting,
    scene: opts.scene,
    roughness: 0.18,
    metalness: 0.12,
    shadowTint: "#656294",
    specStrength: 0.56,
    rimStrength: 0.52,
  });
  const visorMat = makeChibiMaterial(opts.visorColor ?? 0x38bdf8, look, {
    name: "driver_visor",
    lighting,
    scene: opts.scene,
    roughness: 0.1,
    metalness: 0.35,
    shadowTint: "#1b4578",
    specStrength: 0.72,
    rimStrength: 0.6,
  });
  const skinMat = makeChibiMaterial(opts.skinColor ?? 0xffd7ba, look, {
    name: "driver_skin",
    lighting,
    scene: opts.scene,
    roughness: 0.62,
    shadowTint: "#9b5b67",
    specStrength: 0.12,
  });
  const hairMat = makeChibiMaterial(opts.hairColor ?? 0x3b261d, look, {
    name: "driver_hair",
    lighting,
    scene: opts.scene,
    roughness: 0.52,
    shadowTint: "#1e1424",
  });
  const eyeMat = makeChibiMaterial(0x161726, look, {
    name: "driver_eyes",
    lighting,
    scene: opts.scene,
    roughness: 0.15,
    shadowTint: "#0f101a",
    specStrength: 0.65,
  });
  const gloveMat = makeChibiMaterial(opts.gloveColor ?? 0xfacc15, look, {
    name: "driver_gloves",
    lighting,
    scene: opts.scene,
    roughness: 0.38,
    shadowTint: "#7a4c28",
  });

  // 1. Torso Pivot (origin at seat base y = 0)
  const torsoPivot = new THREE.Group();
  torsoPivot.name = "ChibiDriver_TorsoPivot";
  root.add(torsoPivot);

  const torsoSuitGeo = mergeSculptedGeometries([
    // Seated hips & lower jacket
    {
      geo: buildSculptedLathe(
        [
          [0.01, 0.0],
          [0.16, 0.03],
          [0.18, 0.12],
          [0.17, 0.24],
          [0.19, 0.34],
          [0.12, 0.40],
          [0.08, 0.42],
        ],
        18,
        1.14,
        0.86,
      ),
    },
    // Sculpted shoulder pads (L & R)
    {
      geo: buildSculptedLathe([[0.01, 0], [0.085, 0.03], [0.09, 0.08], [0.04, 0.12], [0.01, 0.13]], 12, 1.0, 1.1),
      matrix: makeTransform(-0.19, 0.28, 0.0, 0, 0, 0.32),
    },
    {
      geo: buildSculptedLathe([[0.01, 0], [0.085, 0.03], [0.09, 0.08], [0.04, 0.12], [0.01, 0.13]], 12, 1.0, 1.1),
      matrix: makeTransform(0.19, 0.28, 0.0, 0, 0, -0.32),
    },
    // Seated thighs tucked forward toward pedals
    {
      geo: buildSculptedLathe([[0.01, 0], [0.072, 0.04], [0.076, 0.16], [0.062, 0.25], [0.01, 0.27]], 12),
      matrix: makeTransform(-0.10, 0.06, -0.04, -Math.PI * 0.46, 0.12, 0),
    },
    {
      geo: buildSculptedLathe([[0.01, 0], [0.072, 0.04], [0.076, 0.16], [0.062, 0.25], [0.01, 0.27]], 12),
      matrix: makeTransform(0.10, 0.06, -0.04, -Math.PI * 0.46, -0.12, 0),
    },
  ]);
  addMesh(torsoPivot, "ChibiDriver_TorsoSuit", torsoSuitGeo, suitMat);

  const suitTrimGeo = mergeSculptedGeometries([
    // Chest V-yoke & twin racing harness straps
    { geo: new THREE.BoxGeometry(0.055, 0.26, 0.26), matrix: makeTransform(-0.085, 0.25, -0.01, 0.08, 0, -0.12) },
    { geo: new THREE.BoxGeometry(0.055, 0.26, 0.26), matrix: makeTransform(0.085, 0.25, -0.01, 0.08, 0, 0.12) },
    // Racing belt + rear back emblem pack (distinct from rear chase camera!)
    { geo: new THREE.BoxGeometry(0.36, 0.06, 0.28), matrix: makeTransform(0, 0.13, 0.0) },
    { geo: new THREE.BoxGeometry(0.22, 0.18, 0.065), matrix: makeTransform(0, 0.27, 0.155, -0.12, 0, 0) },
    // Collar ring
    { geo: new THREE.TorusGeometry(0.105, 0.028, 8, 16), matrix: makeTransform(0, 0.39, -0.01, Math.PI * 0.5, 0, 0) },
  ]);
  addMesh(torsoPivot, "ChibiDriver_SuitTrim", suitTrimGeo, trimMat);

  // 2. Articulated Arms reaching forward to grip the steering wheel
  const buildArmPivot = (side: -1 | 1): THREE.Group => {
    const pivot = new THREE.Group();
    pivot.name = side < 0 ? "ChibiDriver_ArmPivot_L" : "ChibiDriver_ArmPivot_R";
    pivot.position.set(side * 0.20, 0.31, -0.01);
    torsoPivot.add(pivot);

    const sleeveGeo = mergeSculptedGeometries([
      // Upper arm reaching down & forward
      {
        geo: buildSculptedLathe([[0.01, 0], [0.058, 0.03], [0.054, 0.15], [0.048, 0.20], [0.01, 0.21]], 12),
        matrix: makeTransform(0, 0, 0, -1.18, side * 0.18, side * -0.14),
      },
      // Forearm extending toward wheel rim
      {
        geo: buildSculptedLathe([[0.01, 0], [0.052, 0.03], [0.046, 0.15], [0.042, 0.19], [0.01, 0.20]], 12),
        matrix: makeTransform(side * -0.025, -0.055, -0.175, -1.42, side * 0.12, 0),
      },
    ]);
    addMesh(pivot, side < 0 ? "ChibiDriver_ArmSleeve_L" : "ChibiDriver_ArmSleeve_R", sleeveGeo, suitMat);

    const gloveGeo = mergeSculptedGeometries([
      // Wrist cuff + chunky cute racing glove gripping wheel
      { geo: new THREE.TorusGeometry(0.048, 0.014, 8, 14), matrix: makeTransform(side * -0.04, -0.068, -0.33, 0.1, 0, 0) },
      {
        geo: buildSculptedLathe([[0.01, 0], [0.058, 0.03], [0.064, 0.075], [0.048, 0.115], [0.01, 0.13]], 12, 1.08, 0.92),
        matrix: makeTransform(side * -0.042, -0.072, -0.355, -1.5, 0, 0),
      },
      // Thumb wrap
      {
        geo: buildSculptedLathe([[0.01, 0], [0.026, 0.02], [0.024, 0.055], [0.01, 0.07]], 8),
        matrix: makeTransform(side * -0.082, -0.058, -0.365, -0.8, 0, side * 0.6),
      },
    ]);
    addMesh(pivot, side < 0 ? "ChibiDriver_Glove_L" : "ChibiDriver_Glove_R", gloveGeo, gloveMat);
    return pivot;
  };
  const leftArmPivot = buildArmPivot(-1);
  const rightArmPivot = buildArmPivot(1);

  // 3. Playful trailing racing scarf (highly readable from rear chase view)
  let scarfPivot: THREE.Group | null = null;
  if (includeScarf) {
    scarfPivot = new THREE.Group();
    scarfPivot.name = "ChibiDriver_ScarfPivot";
    scarfPivot.position.set(0, 0.37, 0.08);
    torsoPivot.add(scarfPivot);

    const scarfMat = makeChibiMaterial(opts.scarfColor ?? opts.stripeColor ?? 0xef4444, look, {
      name: "driver_scarf",
      lighting,
      scene: opts.scene,
      roughness: 0.45,
      shadowTint: "#5e2040",
    });
    const scarfGeo = mergeSculptedGeometries([
      { geo: new THREE.BoxGeometry(0.11, 0.036, 0.26), matrix: makeTransform(-0.045, 0.0, 0.12, -0.18, -0.22, 0.12) },
      { geo: new THREE.BoxGeometry(0.095, 0.032, 0.22), matrix: makeTransform(-0.095, -0.045, 0.32, -0.32, -0.35, 0.18) },
      { geo: new THREE.BoxGeometry(0.10, 0.034, 0.24), matrix: makeTransform(0.055, -0.01, 0.11, -0.14, 0.26, -0.1) },
      { geo: new THREE.BoxGeometry(0.085, 0.030, 0.20), matrix: makeTransform(0.11, -0.05, 0.29, -0.28, 0.38, -0.16) },
    ]);
    addMesh(scarfPivot, "ChibiDriver_Scarf", scarfGeo, scarfMat);
  }

  // 4. Oversized Expressive Chibi Head + Open-Face Glossy Racing Helmet (~1:2.2 chibi ratio)
  const headPivot = new THREE.Group();
  headPivot.name = "ChibiDriver_HeadPivot";
  headPivot.position.set(0, 0.41, -0.02);
  torsoPivot.add(headPivot);

  // Cute chibi face with soft fuller cheeks
  const faceGeo = mergeSculptedGeometries([
    {
      geo: buildSculptedLathe(
        [
          [0.01, 0.02],
          [0.145, 0.06],
          [0.215, 0.14],
          [0.222, 0.23],
          [0.205, 0.32],
          [0.145, 0.40],
          [0.01, 0.44],
        ],
        22,
        1.04,
        0.96,
      ),
    },
    // Cute rounded chin/nose nuance
    {
      geo: buildSculptedLathe([[0.01, 0], [0.028, 0.015], [0.022, 0.032], [0.01, 0.042]], 10),
      matrix: makeTransform(0, 0.175, -0.208, -Math.PI * 0.5, 0, 0),
    },
  ]);
  addMesh(headPivot, "ChibiDriver_Face", faceGeo, skinMat);

  // Expressive anime eyes + cheerful brow details visible in menu 3/4 view
  const eyesGeo = mergeSculptedGeometries([
    // Left & right big glossy anime irises
    {
      geo: buildSculptedLathe([[0.01, 0], [0.038, 0.012], [0.040, 0.026], [0.01, 0.034]], 12, 0.85, 1.15),
      matrix: makeTransform(-0.078, 0.21, -0.196, -Math.PI * 0.48, -0.28, 0),
    },
    {
      geo: buildSculptedLathe([[0.01, 0], [0.038, 0.012], [0.040, 0.026], [0.01, 0.034]], 12, 0.85, 1.15),
      matrix: makeTransform(0.078, 0.21, -0.196, -Math.PI * 0.48, 0.28, 0),
    },
    // Cheerful curved smile arc
    { geo: new THREE.TorusGeometry(0.036, 0.008, 6, 12, Math.PI * 0.72), matrix: makeTransform(0, 0.142, -0.198, 0.2, 0, Math.PI * 1.14) },
  ]);
  addMesh(headPivot, "ChibiDriver_Eyes", eyesGeo, eyeMat);

  // Anime hair bangs peeking out under front helmet rim
  const hairGeo = mergeSculptedGeometries([
    { geo: new THREE.BoxGeometry(0.085, 0.085, 0.06), matrix: makeTransform(-0.085, 0.30, -0.192, 0.35, -0.25, 0.22) },
    { geo: new THREE.BoxGeometry(0.095, 0.095, 0.065), matrix: makeTransform(0.0, 0.315, -0.202, 0.4, 0, 0.08) },
    { geo: new THREE.BoxGeometry(0.085, 0.085, 0.06), matrix: makeTransform(0.085, 0.30, -0.192, 0.35, 0.25, -0.22) },
    { geo: new THREE.BoxGeometry(0.055, 0.11, 0.07), matrix: makeTransform(-0.175, 0.22, -0.13, 0.1, -0.55, 0.14) },
    { geo: new THREE.BoxGeometry(0.055, 0.11, 0.07), matrix: makeTransform(0.175, 0.22, -0.13, 0.1, 0.55, -0.14) },
  ]);
  addMesh(headPivot, "ChibiDriver_HairBangs", hairGeo, hairMat);

  // Glossy open-face racing helmet dome + aero cheek pods + rear winglet spoiler
  const helmetGeo = mergeSculptedGeometries([
    // Upper & rear open-face helmet shell (tilted slightly back to expose cheerful anime face!)
    {
      geo: buildSculptedLathe(
        [
          [0.242, 0.11],
          [0.264, 0.18],
          [0.268, 0.28],
          [0.242, 0.38],
          [0.175, 0.46],
          [0.08, 0.505],
          [0.01, 0.52],
        ],
        24,
        1.04,
        1.06,
      ),
      matrix: makeTransform(0, 0.015, 0.032, -0.22, 0, 0),
    },
    // Side aero cheek guards / ear pods
    {
      geo: buildSculptedLathe([[0.01, 0], [0.088, 0.02], [0.092, 0.065], [0.06, 0.095], [0.01, 0.105]], 14),
      matrix: makeTransform(-0.238, 0.20, 0.015, 0, 0, Math.PI * 0.5),
    },
    {
      geo: buildSculptedLathe([[0.01, 0], [0.088, 0.02], [0.092, 0.065], [0.06, 0.095], [0.01, 0.105]], 14),
      matrix: makeTransform(0.238, 0.20, 0.015, 0, 0, -Math.PI * 0.5),
    },
    // Rear helmet aero spoiler fin (crisp racing silhouette from chase camera)
    { geo: new THREE.BoxGeometry(0.24, 0.055, 0.11), matrix: makeTransform(0, 0.27, 0.255, 0.32, 0, 0) },
  ]);
  addMesh(headPivot, "ChibiDriver_Helmet", helmetGeo, helmetMat);

  // Twin colored racing stripes + goggle frame + wrap-around goggle strap
  const helmetAccentGeo = mergeSculptedGeometries([
    // Twin top-to-rear racing stripes
    { geo: new THREE.TorusGeometry(0.262, 0.022, 8, 22, Math.PI * 1.18), matrix: makeTransform(-0.048, 0.255, 0.028, 0, Math.PI * 0.5, -0.34) },
    { geo: new THREE.TorusGeometry(0.262, 0.022, 8, 22, Math.PI * 1.18), matrix: makeTransform(0.048, 0.255, 0.028, 0, Math.PI * 0.5, -0.34) },
    // Raised racing goggle rims sitting across helmet brow
    { geo: new THREE.TorusGeometry(0.074, 0.018, 8, 16), matrix: makeTransform(-0.092, 0.365, -0.195, -0.36, -0.28, 0) },
    { geo: new THREE.TorusGeometry(0.074, 0.018, 8, 16), matrix: makeTransform(0.092, 0.365, -0.195, -0.36, 0.28, 0) },
    // Goggle bridge + wrap-around rear helmet strap
    { geo: new THREE.BoxGeometry(0.07, 0.032, 0.032), matrix: makeTransform(0, 0.368, -0.215, -0.35, 0, 0) },
    { geo: new THREE.TorusGeometry(0.266, 0.024, 8, 24), matrix: makeTransform(0, 0.33, 0.035, Math.PI * 0.5 - 0.18, 0, 0) },
  ]);
  addMesh(headPivot, "ChibiDriver_HelmetStripe", helmetAccentGeo, trimMat);

  // Glossy tinted racing goggle lenses
  const goggleLensGeo = mergeSculptedGeometries([
    {
      geo: buildSculptedLathe([[0.01, 0], [0.064, 0.012], [0.062, 0.028], [0.01, 0.042]], 14, 1.05, 0.9),
      matrix: makeTransform(-0.092, 0.365, -0.20, -Math.PI * 0.5 - 0.36, -0.28, 0),
    },
    {
      geo: buildSculptedLathe([[0.01, 0], [0.064, 0.012], [0.062, 0.028], [0.01, 0.042]], 14, 1.05, 0.9),
      matrix: makeTransform(0.092, 0.365, -0.20, -Math.PI * 0.5 - 0.36, 0.28, 0),
    },
  ]);
  addMesh(headPivot, "ChibiDriver_Goggles", goggleLensGeo, visorMat);

  if (opts.scale !== undefined && Number.isFinite(opts.scale) && opts.scale > 0) {
    root.scale.setScalar(opts.scale);
  }

  const pivots: ChibiDriverPivots = {
    torsoPivot,
    headPivot,
    leftArmPivot,
    rightArmPivot,
    scarfPivot,
  };
  root.userData.pressmakeDriverPivots = pivots;
  CHIBI_DRIVER_OWNED_DISPOSABLES.set(root, {
    geometries: ownedGeometries,
    materials: ownedMaterials,
  });
  return root;
}

function isDescendantOf(node: THREE.Object3D | null | undefined, ancestor: THREE.Object3D): boolean {
  let cur: THREE.Object3D | null | undefined = node;
  while (cur) {
    if (cur === ancestor) return true;
    cur = cur.parent;
  }
  return false;
}

function resolveChibiDriverPivots(driver: THREE.Object3D): ChibiDriverPivots | null {
  const raw = driver.userData?.pressmakeDriverPivots as Partial<ChibiDriverPivots> | undefined;
  if (
    raw?.torsoPivot &&
    (raw.torsoPivot as THREE.Object3D).isObject3D &&
    raw.headPivot &&
    (raw.headPivot as THREE.Object3D).isObject3D &&
    isDescendantOf(raw.torsoPivot, driver) &&
    isDescendantOf(raw.headPivot, driver)
  ) {
    const leftArm =
      raw.leftArmPivot && (raw.leftArmPivot as THREE.Object3D).isObject3D && isDescendantOf(raw.leftArmPivot, driver)
        ? raw.leftArmPivot
        : null;
    const rightArm =
      raw.rightArmPivot && (raw.rightArmPivot as THREE.Object3D).isObject3D && isDescendantOf(raw.rightArmPivot, driver)
        ? raw.rightArmPivot
        : null;
    const scarf =
      raw.scarfPivot && (raw.scarfPivot as THREE.Object3D).isObject3D && isDescendantOf(raw.scarfPivot, driver)
        ? raw.scarfPivot
        : null;
    return {
      torsoPivot: raw.torsoPivot,
      headPivot: raw.headPivot,
      leftArmPivot: leftArm,
      rightArmPivot: rightArm,
      scarfPivot: scarf,
    };
  }

  const torsoPivot = driver.getObjectByName("ChibiDriver_TorsoPivot") ?? null;
  const headPivot = driver.getObjectByName("ChibiDriver_HeadPivot") ?? null;
  if (!torsoPivot || !headPivot) return null;
  const resolved: ChibiDriverPivots = {
    torsoPivot,
    headPivot,
    leftArmPivot: driver.getObjectByName("ChibiDriver_ArmPivot_L") ?? null,
    rightArmPivot: driver.getObjectByName("ChibiDriver_ArmPivot_R") ?? null,
    scarfPivot: driver.getObjectByName("ChibiDriver_ScarfPivot") ?? null,
  };
  driver.userData.pressmakeDriverPivots = resolved;
  return resolved;
}

function computeLocalObjectBounds(target: THREE.Object3D): THREE.Box3 {
  const box = new THREE.Box3();
  target.updateWorldMatrix(true, true);
  const invTarget = new THREE.Matrix4().copy(target.matrixWorld).invert();
  const rel = new THREE.Matrix4();
  const meshBox = new THREE.Box3();

  target.traverse((obj) => {
    const mesh = obj as THREE.Mesh;
    if (!mesh.isMesh || !mesh.geometry || isAuthoredOutline(mesh)) return;
    if (!mesh.geometry.boundingBox) mesh.geometry.computeBoundingBox();
    if (!mesh.geometry.boundingBox || mesh.geometry.boundingBox.isEmpty()) return;
    rel.multiplyMatrices(invTarget, mesh.matrixWorld);
    meshBox.copy(mesh.geometry.boundingBox).applyMatrix4(rel);
    box.union(meshBox);
  });
  return box;
}

function computeVehicleCockpitBounds(body: THREE.Object3D, excludeNode?: THREE.Object3D): THREE.Box3 {
  const box = new THREE.Box3();
  body.updateWorldMatrix(true, true);
  const invBody = new THREE.Matrix4().copy(body.matrixWorld).invert();
  const rel = new THREE.Matrix4();
  const meshBox = new THREE.Box3();

  body.traverse((obj) => {
    if (obj === body || obj === excludeNode) return;
    let cur: THREE.Object3D | null = obj;
    while (cur && cur !== body) {
      if (cur === excludeNode || cur.userData?.pressmakeRole === "driver" || cur.userData?.pressmakeRole === "vfx") {
        return;
      }
      cur = cur.parent;
    }
    const mesh = obj as THREE.Mesh;
    if (!mesh.isMesh || !mesh.geometry || isAuthoredOutline(mesh)) return;
    if (/headlight|taillight|contactshadow|glow|haze/i.test(mesh.name || "")) return;
    if (!mesh.geometry.boundingBox) mesh.geometry.computeBoundingBox();
    if (!mesh.geometry.boundingBox || mesh.geometry.boundingBox.isEmpty()) return;
    rel.multiplyMatrices(invBody, mesh.matrixWorld);
    meshBox.copy(mesh.geometry.boundingBox).applyMatrix4(rel);
    box.union(meshBox);
  });
  return box;
}

function refitSeatedDriverRoot(
  mountRoot: THREE.Group,
  driver: THREE.Object3D,
  body: THREE.Object3D,
  fitBounds: THREE.Box3 | undefined,
  opts: SeatedDriverMountOptions,
): void {
  const autoFit = opts.autoFit ?? true;
  const box = fitBounds && !fitBounds.isEmpty() ? fitBounds : computeVehicleCockpitBounds(body, mountRoot);

  if (opts.seatOffset) {
    readVec3(opts.seatOffset, mountRoot.position);
  } else {
    let seatSocket: THREE.Object3D | null = null;
    body.traverse((obj) => {
      if (seatSocket || obj === mountRoot) return;
      if (obj.name && /^(?:Socket_|Mount_|Anchor_)?Seat(?:_Socket)?$/i.test(obj.name)) {
        seatSocket = obj;
      }
    });
    if (seatSocket) {
      (seatSocket as THREE.Object3D).updateWorldMatrix(true, false);
      const worldPos = (seatSocket as THREE.Object3D).getWorldPosition(new THREE.Vector3());
      mountRoot.position.copy(body.worldToLocal(worldPos));
    } else if (!box.isEmpty()) {
      const size = box.getSize(new THREE.Vector3());
      const center = box.getCenter(new THREE.Vector3());
      const seatY = clamp(box.min.y + size.y * 0.46, 0.28, Math.max(0.42, box.max.y - 0.14));
      const seatZ = center.z + size.z * 0.05;
      mountRoot.position.set(center.x, seatY, seatZ);
    } else {
      mountRoot.position.set(0, 0.48, 0.08);
    }
  }

  if (opts.scale !== undefined && Number.isFinite(opts.scale) && opts.scale > 0) {
    mountRoot.scale.setScalar(opts.scale);
  } else if (autoFit && !box.isEmpty()) {
    const size = box.getSize(new THREE.Vector3());
    const isBuiltInChibi = Boolean(resolveChibiDriverPivots(driver));
    if (isBuiltInChibi) {
      // Keep the chibi driver generously proportioned relative to the kart hull for menu & rear-chase readability
      const targetScale = clamp(Math.max(size.y * 0.88, size.x * 0.62), 0.82, 1.32);
      mountRoot.scale.setScalar(targetScale);
    } else {
      const dBox = computeLocalObjectBounds(driver);
      const dH = dBox.isEmpty() ? 0 : dBox.max.y - dBox.min.y;
      if (dH > 1e-4) {
        const targetDriverH = clamp(size.y * 0.86, 0.72, 1.25);
        mountRoot.scale.setScalar(targetDriverH / dH);
      }
    }
  }

  mountRoot.rotation.set(opts.baseLean ?? 0.08, opts.yawOffset ?? 0, 0);
}

/**
 * Mounts either a custom GLB driver OR `createStylizedChibiDriver()` cleanly into the vehicle's
 * normalized `body` frame, tagging `pressmakeRole = "driver"` & `pressmakeVisibleDriver = true`,
 * and returning an animated `SeatedDriverHandle` that leans torso & turns head into corners/drifts
 * and tucks/bobs under boost.
 */
export function mountSeatedDriver(
  body: THREE.Object3D,
  driver: THREE.Object3D,
  opts: SeatedDriverMountOptions = {},
): SeatedDriverHandle {
  const root = new THREE.Group();
  root.name = "PressMakeSeatedDriverMount";
  root.userData.pressmakeRole = "driver";
  root.userData.pressmakeVisibleDriver = true;

  driver.userData.pressmakeRole = "driver";
  driver.userData.pressmakeVisibleDriver = true;

  const builtInPivots = opts.rigPolicy === "whole-body" ? null : resolveChibiDriverPivots(driver);
  let torsoPivot: THREE.Object3D;
  let headPivot: THREE.Object3D;
  let leftArmPivot: THREE.Object3D | null = null;
  let rightArmPivot: THREE.Object3D | null = null;
  let scarfPivot: THREE.Object3D | null = null;

  if (builtInPivots) {
    torsoPivot = builtInPivots.torsoPivot;
    headPivot = builtInPivots.headPivot;
    leftArmPivot = builtInPivots.leftArmPivot;
    rightArmPivot = builtInPivots.rightArmPivot;
    scarfPivot = builtInPivots.scarfPivot;
    root.add(driver);
  } else {
    const torsoWrapper = new THREE.Group();
    torsoWrapper.name = "SeatedDriver_TorsoPivot";
    torsoWrapper.userData.pressmakeRole = "driver";
    torsoWrapper.add(driver);
    root.add(torsoWrapper);

    let foundTorso: THREE.Object3D | null = null;
    let foundHead: THREE.Object3D | null = null;
    driver.traverse((obj) => {
      const mesh = obj as THREE.Mesh;
      if (mesh.isMesh && !isAuthoredOutline(mesh)) {
        mesh.castShadow = true;
        mesh.receiveShadow = true;
      }
      if (opts.rigPolicy === "whole-body") return;
      const n = (obj.name || "").toLowerCase();
      if (!foundTorso && /(?:spine|torso|chest|upperbody)/.test(n)) foundTorso = obj;
      if (!foundHead && /(?:head|helmet|neck)/.test(n)) foundHead = obj;
    });

    torsoPivot = foundTorso ?? torsoWrapper;
    headPivot = foundHead ?? torsoWrapper;
  }

  body.add(root);
  refitSeatedDriverRoot(root, driver, body, opts.fitBounds, opts);

  const baseTorsoRot = torsoPivot.rotation.clone();
  const baseHeadRot = headPivot.rotation.clone();
  const baseArmLRot = leftArmPivot ? leftArmPivot.rotation.clone() : null;
  const baseArmRRot = rightArmPivot ? rightArmPivot.rotation.clone() : null;
  const baseScarfRot = scarfPivot ? scarfPivot.rotation.clone() : null;

  let curTorsoRoll = 0;
  let curTorsoPitch = 0;
  let curHeadYaw = 0;
  let curHeadRoll = 0;
  let curHeadPitch = 0;
  let curSteerArm = 0;
  let animTime = 0;
  let disposed = false;

  return {
    root,
    driver,
    headPivot,
    torsoPivot,
    update(motion): void {
      if (disposed) return;
      const dt = Math.max(0, Math.min(0.1, Number.isFinite(motion.dt) ? motion.dt : 0));
      const speed = Number.isFinite(motion.speed) ? motion.speed : 0;
      const steer = clamp(Number.isFinite(motion.steer) ? motion.steer! : 0, -1, 1);
      const slip = clamp(Number.isFinite(motion.slip) ? motion.slip! : 0, -1.2, 1.2);
      const boost = clamp(Number.isFinite(motion.boost) ? motion.boost! : 0, 0, 1);
      const brake = clamp(Number.isFinite(motion.brake) ? motion.brake! : 0, 0, 1);
      const reducedMotion = Boolean(motion.reducedMotion);

      if (!reducedMotion) animTime += dt;
      const turnSignal = reducedMotion ? 0 : clamp(steer * 0.85 + slip * 0.55, -1.2, 1.2);
      const speedNorm = clamp(Math.abs(speed) / 30, 0, 1);
      const roadBob = reducedMotion ? 0 : Math.sin(animTime * 11.5) * 0.022 * speedNorm;

      // HeroMotionState uses Three.js yaw sign: steer < 0 turns front wheels RIGHT (+X), steer > 0 turns LEFT (-X).
      // Head yaw & torso lean match the steering/drift direction so turning right looks & leans right into the apex.
      const targetTorsoRoll = turnSignal * 0.24;
      const targetTorsoPitch = reducedMotion ? 0 : -boost * 0.16 + brake * 0.10 + roadBob;
      const targetHeadYaw = turnSignal * 0.36;
      const targetHeadRoll = turnSignal * 0.12;
      const targetHeadPitch = reducedMotion ? 0 : boost * 0.08 - brake * 0.05;
      const targetSteerArm = reducedMotion ? 0 : steer * 0.22;

      const alpha = dt > 0 ? 1 - Math.exp(-12 * dt) : 1;
      curTorsoRoll += (targetTorsoRoll - curTorsoRoll) * alpha;
      curTorsoPitch += (targetTorsoPitch - curTorsoPitch) * alpha;
      curHeadYaw += (targetHeadYaw - curHeadYaw) * alpha;
      curHeadRoll += (targetHeadRoll - curHeadRoll) * alpha;
      curHeadPitch += (targetHeadPitch - curHeadPitch) * alpha;
      curSteerArm += (targetSteerArm - curSteerArm) * alpha;

      if (headPivot === torsoPivot) {
        torsoPivot.rotation.set(
          baseTorsoRot.x + curTorsoPitch,
          baseTorsoRot.y + (opts.rigPolicy === "whole-body" ? 0 : curHeadYaw),
          baseTorsoRot.z + curTorsoRoll,
        );
      } else {
        torsoPivot.rotation.set(
          baseTorsoRot.x + curTorsoPitch,
          baseTorsoRot.y,
          baseTorsoRot.z + curTorsoRoll,
        );
        headPivot.rotation.set(
          baseHeadRot.x + curHeadPitch,
          baseHeadRot.y + curHeadYaw,
          baseHeadRot.z + curHeadRoll,
        );
      }

      if (leftArmPivot && baseArmLRot) {
        leftArmPivot.rotation.set(baseArmLRot.x + curSteerArm * 0.35, baseArmLRot.y, baseArmLRot.z - curSteerArm * 0.3);
      }
      if (rightArmPivot && baseArmRRot) {
        rightArmPivot.rotation.set(baseArmRRot.x - curSteerArm * 0.35, baseArmRRot.y, baseArmRRot.z - curSteerArm * 0.3);
      }
      if (scarfPivot && baseScarfRot) {
        const flutter = reducedMotion ? 0 : Math.sin(animTime * (12 + boost * 10)) * (0.08 + speedNorm * 0.14 + boost * 0.12);
        scarfPivot.rotation.set(
          baseScarfRot.x + speedNorm * 0.22 + boost * 0.16 + flutter * 0.5,
          baseScarfRot.y + flutter,
          baseScarfRot.z - turnSignal * 0.18,
        );
      }
    },
    dispose(): void {
      if (disposed) return;
      disposed = true;
      const owned = CHIBI_DRIVER_OWNED_DISPOSABLES.get(driver);
      if (owned) {
        CHIBI_DRIVER_OWNED_DISPOSABLES.delete(driver);
        for (const g of new Set(owned.geometries)) {
          if (typeof g?.dispose === "function") g.dispose();
        }
        for (const m of new Set(owned.materials)) {
          if (typeof m?.dispose === "function") m.dispose();
        }
      }
      driver.removeFromParent();
      root.removeFromParent();
      root.clear();
    },
  };
}

function createRacingNumberTexture(
  label: string,
  accentColor: THREE.ColorRepresentation,
): THREE.Texture {
  const accent = new THREE.Color(accentColor);
  const accentHex = `#${accent.getHexString()}`;
  if (typeof document !== "undefined") {
    const canvas = document.createElement("canvas");
    canvas.width = 128;
    canvas.height = 128;
    const ctx = canvas.getContext("2d");
    if (ctx) {
      ctx.fillStyle = "#ffffff";
      ctx.fillRect(0, 0, 128, 128);
      ctx.strokeStyle = accentHex;
      ctx.lineWidth = 14;
      ctx.strokeRect(7, 7, 114, 114);
      ctx.fillStyle = "#111827";
      ctx.font = "bold 74px sans-serif";
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      ctx.fillText(label.slice(0, 3), 64, 68);
      const tex = new THREE.CanvasTexture(canvas);
      tex.colorSpace = THREE.SRGBColorSpace;
      tex.needsUpdate = true;
      return tex;
    }
  }
  // Deterministic high-contrast 8x8 DataTexture fallback in headless Node
  const size = 8;
  const data = new Uint8Array(size * size * 4);
  const ar = Math.round(accent.r * 255);
  const ag = Math.round(accent.g * 255);
  const ab = Math.round(accent.b * 255);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const border = x === 0 || y === 0 || x === size - 1 || y === size - 1;
      const idx = (y * size + x) * 4;
      data[idx] = border ? ar : 250;
      data[idx + 1] = border ? ag : 250;
      data[idx + 2] = border ? ab : 252;
      data[idx + 3] = 255;
    }
  }
  const tex = new THREE.DataTexture(data, size, size, THREE.RGBAFormat);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.needsUpdate = true;
  return tex;
}

/**
 * Clones an already-loaded hero vehicle asset for an AI opponent so the entire racing fleet
 * shares the exact same GLB/material craft (zero primitive-blob rivals!).
 *
 * - Uses `SkeletonUtils.clone` when skinned meshes exist, otherwise deep-clones the node hierarchy.
 * - Clones mutable materials independently while strictly preserving EVERY baked PBR texture map.
 * - Optionally tints untextured paint/accent slots, mounts crisp front/rear racing number plates
 *   and colored aero trim badges, and tags `pressmakeRole = "opponent"` & `pressmakeAssetSource = "shared-glb"`.
 */
export function cloneHeroAssetForOpponent(
  source: THREE.Object3D,
  opts: OpponentLiveryOptions = {},
): THREE.Group {
  const look: HeroLookMode = opts.look ?? "stylized-cel";
  const lighting = opts.lighting ?? (opts.scene ? getCelLightingController(opts.scene) : undefined);
  const accentColor = opts.accentColor ?? 0x2563eb;

  const root = new THREE.Group();
  root.name = opts.objectId?.trim()
    ? `Opponent_${opts.objectId.trim()}`
    : opts.number !== undefined
      ? `Opponent_No${opts.number}`
      : "PressMakeOpponentVehicle";
  root.userData.pressmakeRole = "opponent";
  root.userData.pressmakeAssetSource = "shared-glb";
  if (opts.objectId?.trim()) {
    root.userData.pressmakeObjectId = opts.objectId.trim();
  }
  if (opts.number !== undefined) {
    root.userData.pressmakeRaceNumber = String(opts.number);
  }

  const cloneTree = (node: THREE.Object3D): THREE.Object3D => {
    let hasSkinned = false;
    node.traverse((obj) => {
      if ((obj as THREE.SkinnedMesh).isSkinnedMesh) hasSkinned = true;
    });
    return hasSkinned ? SkeletonUtils.clone(node) : node.clone(true);
  };

  const isHeroOnlyExtra = (obj: THREE.Object3D): boolean => {
    if (obj.userData?.pressmakeHeroExtra !== undefined) return true;
    const role = obj.userData?.pressmakeRole;
    if (role === "vfx" || role === "contact-shadow") return true;
    return (
      obj.name === "PressMakeContactShadow" ||
      obj.name === "PressMakeHeadlightHaze" ||
      obj.name === "PressMakeTaillightGlow"
    );
  };

  const stripHeroExtras = (branch: THREE.Object3D): void => {
    const toRemove: THREE.Object3D[] = [];
    branch.traverse((obj) => {
      if (obj !== branch && isHeroOnlyExtra(obj)) {
        toRemove.push(obj);
      }
    });
    for (const extra of toRemove) {
      extra.removeFromParent();
    }
  };

  const siblingWheelGroup =
    (source.userData?.pressmakeHeroBody === true || source.name === "PressMakeHeroBody") && source.parent
      ? source.parent.children.find(
          (child) =>
            child !== source &&
            (child.userData?.pressmakeWheelGroundGroup === true || child.name === "PressMakeHeroWheels") &&
            child.children.length > 0,
        ) ?? null
      : null;

  let cloned: THREE.Object3D;
  if (siblingWheelGroup) {
    const assembled = new THREE.Group();
    assembled.name = "ClonedHeroAssembly";
    const clonedBody = cloneTree(source);
    clonedBody.position.set(0, 0, 0);
    clonedBody.rotation.set(0, 0, 0);
    stripHeroExtras(clonedBody);
    const clonedWheels = cloneTree(siblingWheelGroup);
    stripHeroExtras(clonedWheels);
    assembled.add(clonedWheels, clonedBody);
    cloned = assembled;
  } else {
    cloned = cloneTree(source);
    cloned.position.set(0, 0, 0);
    cloned.rotation.set(0, 0, 0);
    stripHeroExtras(cloned);
    const nestedBody = cloned.children.find(
      (child) => child.userData?.pressmakeHeroBody === true || child.name === "PressMakeHeroBody",
    );
    if (nestedBody) {
      nestedBody.position.set(0, 0, 0);
      nestedBody.rotation.set(0, 0, 0);
    }
  }
  root.add(cloned);

  // Track owned rival resources (cloned materials + livery geometries/textures) so disposeClonedOpponent frees everything cleanly
  // without touching shared source hero geometries or baked PBR textures.
  const ownedGeometries: THREE.BufferGeometry[] = [];
  const ownedMaterials: THREE.Material[] = [];
  const ownedTextures: THREE.Texture[] = [];

  // Clone only mutable material instances (sharing within this rival, never mutating source) while preserving ALL PBR textures!
  const clonedMaterials = new Map<THREE.Material, THREE.Material>();
  let hasExistingDriver = false;

  const cloneSingleMaterial = (orig: THREE.Material, mesh: THREE.Mesh): THREE.Material => {
    let copy = clonedMaterials.get(orig);
    if (!copy) {
      copy = orig.clone();
      copy.onBeforeCompile = orig.onBeforeCompile;
      copy.customProgramCacheKey = orig.customProgramCacheKey;
      clonedMaterials.set(orig, copy);
      ownedMaterials.push(copy);

      if (copy instanceof THREE.MeshStandardMaterial || copy instanceof THREE.MeshToonMaterial) {
        const hasTextures =
          copy instanceof THREE.MeshStandardMaterial
            ? collectMaterialPbrTextures(copy).length > 0
            : Boolean(copy.map);
        const role = classifyVerifiedMaterialRole(copy.name || "", mesh.name || "");
        const matLower = (copy.name || "").toLowerCase();
        const meshLower = (mesh.name || "").toLowerCase();
        const matchesExplicitSlot = opts.paintSlotPattern
          ? opts.paintSlotPattern.test(copy.name || "") || opts.paintSlotPattern.test(mesh.name || "")
          : false;

        if (opts.helmetColor !== undefined && (matLower.includes("helmet") || meshLower === "chibidriver_helmet")) {
          if (!hasTextures) copy.color.set(opts.helmetColor);
        } else if (
          opts.suitColor !== undefined &&
          (matLower.includes("driver_suit") || meshLower.includes("chibidriver_torso") || meshLower.includes("armsleeve"))
        ) {
          if (!hasTextures) copy.color.set(opts.suitColor);
        } else if (
          opts.accentColor !== undefined &&
          (matLower.includes("driver_stripe") || matLower.includes("driver_scarf"))
        ) {
          if (!hasTextures) copy.color.set(opts.accentColor);
        } else if (opts.accentColor !== undefined) {
          if (!hasTextures && (role === "body_paint" || role === "badge" || matchesExplicitSlot)) {
            copy.color.set(opts.accentColor);
          } else if (hasTextures && matchesExplicitSlot) {
            // Gentle tint only when caller explicitly targets a named slot; baked PBR map stays 100% intact
            copy.color.lerp(new THREE.Color(opts.accentColor), 0.35);
          }
        }
      }
    }
    return copy;
  };

  cloned.traverse((obj) => {
    if (obj.userData?.pressmakeVisibleDriver === true || obj.userData?.pressmakeRole === "driver") {
      hasExistingDriver = true;
      resolveChibiDriverPivots(obj);
    }
    const mesh = obj as THREE.Mesh;
    if (!mesh.isMesh) return;
    if (isAuthoredOutline(mesh)) {
      mesh.castShadow = false;
      mesh.receiveShadow = false;
      return;
    }
    if (Array.isArray(mesh.material)) {
      mesh.material = mesh.material.map((m) => cloneSingleMaterial(m, mesh));
    } else if (mesh.material) {
      mesh.material = cloneSingleMaterial(mesh.material, mesh);
    }
    const mats = Array.isArray(mesh.material) ? mesh.material : mesh.material ? [mesh.material] : [];
    const isTransparent = mats.length > 0 && mats.every((m) => m.transparent);
    if (!isTransparent) {
      mesh.castShadow = true;
      mesh.receiveShadow = true;
    }
  });

  // Normalize optional targetHeight & floor grounding
  let local = collectHeroLocalBounds(cloned);
  if (opts.targetHeight && opts.targetHeight > 0 && !local.modelBox.isEmpty()) {
    const h = local.modelBox.max.y - local.modelBox.min.y;
    if (h > 1e-4 && Math.abs(h - opts.targetHeight) > 0.02) {
      cloned.scale.multiplyScalar(opts.targetHeight / h);
      local = collectHeroLocalBounds(cloned);
    }
  }
  if (!local.modelBox.isEmpty() && Math.abs(local.modelBox.min.y) > 0.001) {
    cloned.position.y -= local.modelBox.min.y;
    local = collectHeroLocalBounds(cloned);
  }

  const box = local.modelBox;
  const size = box.isEmpty() ? new THREE.Vector3(1.6, 1.0, 2.6) : box.getSize(new THREE.Vector3());
  const center = box.isEmpty() ? new THREE.Vector3(0, 0.5, 0) : box.getCenter(new THREE.Vector3());

  // Mount crisp front/rear racing number plates + sculpted colored livery trim badge
  const wantPlates = opts.liveryPlates ?? (opts.number !== undefined || opts.accentColor !== undefined);
  if (wantPlates) {
    const liveryGroup = new THREE.Group();
    liveryGroup.name = "OpponentLiveryKit";
    root.add(liveryGroup);

    const trimGeo = mergeSculptedGeometries([
      // Rear wing/spoiler color accent bar
      {
        geo: new THREE.BoxGeometry(Math.max(0.55, size.x * 0.58), 0.055, 0.14),
        matrix: makeTransform(center.x, box.min.y + size.y * 0.78, box.max.z - size.z * 0.06, 0.18, 0, 0),
      },
      // Twin side-pod accent fins
      {
        geo: new THREE.BoxGeometry(0.05, 0.09, Math.max(0.45, size.z * 0.34)),
        matrix: makeTransform(center.x - size.x * 0.48, box.min.y + size.y * 0.38, center.z),
      },
      {
        geo: new THREE.BoxGeometry(0.05, 0.09, Math.max(0.45, size.z * 0.34)),
        matrix: makeTransform(center.x + size.x * 0.48, box.min.y + size.y * 0.38, center.z),
      },
    ]);
    const trimMat = makeChibiMaterial(accentColor, look, {
      name: "opponent_livery_trim",
      lighting,
      scene: opts.scene,
      roughness: 0.3,
      metalness: 0.18,
    });
    ownedGeometries.push(trimGeo);
    ownedMaterials.push(trimMat);
    const trimMesh = new THREE.Mesh(trimGeo, trimMat);
    trimMesh.name = "OpponentLiveryTrim";
    trimMesh.castShadow = true;
    trimMesh.receiveShadow = true;
    liveryGroup.add(trimMesh);

    if (opts.number !== undefined) {
      const plateTex = createRacingNumberTexture(String(opts.number), accentColor);
      const plateMat = new THREE.MeshStandardMaterial({
        name: "opponent_number_plate",
        color: 0xffffff,
        map: plateTex,
        roughness: 0.32,
        metalness: 0.06,
      });
      const plateW = clamp(size.x * 0.24, 0.28, 0.48);
      const plateH = plateW * 0.85;
      const plateGeo = mergeSculptedGeometries([
        // Front nose racing plate
        {
          geo: new THREE.BoxGeometry(plateW, plateH, 0.024),
          matrix: makeTransform(center.x, box.min.y + size.y * 0.56, box.min.z - 0.015, -0.32, 0, 0),
        },
        // Rear racing plate (legible from chase camera)
        {
          geo: new THREE.BoxGeometry(plateW, plateH, 0.024),
          matrix: makeTransform(center.x, box.min.y + size.y * 0.58, box.max.z + 0.015, 0.14, Math.PI, 0),
        },
      ]);
      ownedGeometries.push(plateGeo);
      ownedMaterials.push(plateMat);
      ownedTextures.push(plateTex);
      const plateMesh = new THREE.Mesh(plateGeo, plateMat);
      plateMesh.name = "OpponentNumberPlates";
      plateMesh.castShadow = true;
      plateMesh.receiveShadow = true;
      liveryGroup.add(plateMesh);
    }
  }

  // Optional matching seated chibi driver for rivals when helmetColor or driver option is requested
  let rivalDriverHandle: SeatedDriverHandle | null = null;
  const wantDriver =
    opts.driver !== false && (Boolean(opts.driver) || (opts.helmetColor !== undefined && !hasExistingDriver));
  if (wantDriver && !hasExistingDriver) {
    const dOpts: SeatedDriverOptions = typeof opts.driver === "object" ? opts.driver : {};
    const { scale: _mountScale, ...chibiCreateOpts } = dOpts;
    const driverObj =
      dOpts.model ??
      createStylizedChibiDriver({
        look,
        ...(lighting ? { lighting } : {}),
        ...(opts.scene ? { scene: opts.scene } : {}),
        suitColor: opts.suitColor ?? accentColor,
        stripeColor: accentColor,
        ...(opts.helmetColor !== undefined ? { helmetColor: opts.helmetColor } : {}),
        ...chibiCreateOpts,
      });
    rivalDriverHandle = mountSeatedDriver(root, driverObj, {
      ...dOpts,
      fitBounds: box,
    });
    root.userData.pressmakeDriverHandle = rivalDriverHandle;
  }

  CLONED_OPPONENT_OWNED_DISPOSABLES.set(root, {
    geometries: ownedGeometries,
    materials: ownedMaterials,
    textures: ownedTextures,
    driverHandle: rivalDriverHandle,
  });

  root.updateWorldMatrix(true, true);
  return root;
}

/**
 * Cleanly disposes all rival-owned cloned materials, number-plate textures, livery geometries,
 * and optional mounted driver created by `cloneHeroAssetForOpponent`, without touching the source
 * hero's shared geometries or baked PBR textures.
 */
export function disposeClonedOpponent(opponent: THREE.Object3D): void {
  const owned = CLONED_OPPONENT_OWNED_DISPOSABLES.get(opponent);
  if (owned) {
    CLONED_OPPONENT_OWNED_DISPOSABLES.delete(opponent);
    owned.driverHandle?.dispose();
    for (const g of new Set(owned.geometries)) {
      if (typeof g?.dispose === "function") g.dispose();
    }
    for (const m of new Set(owned.materials)) {
      if (typeof m?.dispose === "function") m.dispose();
    }
    for (const t of new Set(owned.textures)) {
      if (typeof t?.dispose === "function") t.dispose();
    }
    delete opponent.userData.pressmakeDriverHandle;
  }
  opponent.removeFromParent();
  opponent.clear();
}
