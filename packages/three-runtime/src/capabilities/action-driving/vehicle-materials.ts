import * as THREE from "three";
import {
  createStylizedCelMaterial,
  type CelLightingController,
} from "../../cel-material.js";
import {
  clamp,
  collectHeroLocalBounds,
  restoreLocalTransform,
  snapshotLocalTransform,
  type HeroActorContract,
  type HeroAssetKind,
  type HeroLocalBoundsResult,
  type HeroLocalTransformSnapshot,
  type HeroLookMode,
  type HeroRigStatus,
  type HeroWheelRigInfo,
} from "../../hero-presentation-utils.js";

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

export function isWheelName(name: string): boolean {
  const n = name.trim().toLowerCase();
  if (!n || WHEEL_EXCLUDE_SUBSTRINGS.some((bad) => n.includes(bad))) return false;
  return n.split(/[^a-z0-9]+/).some((tok) => tok.length > 0 && WHEEL_TOKEN_PATTERN.test(tok));
}

export interface VehicleWheelHub {
  readonly node: THREE.Object3D;
  readonly center: THREE.Vector3;
  readonly height: number;
  readonly front: boolean;
  readonly priority: number;
}

export function findWheelHubs(
  model: THREE.Object3D,
  local: HeroLocalBoundsResult,
  contract: HeroActorContract | null,
  allowGeometricFallback: boolean,
): VehicleWheelHub[] {
  const { modelBox, bounds } = local;
  const fullSize = modelBox.getSize(new THREE.Vector3());
  const fullCenter = modelBox.getCenter(new THREE.Vector3());
  const names = new Set(Array.isArray(contract?.wheelNodes) ? contract.wheelNodes : []);
  const indices = new Set(Array.isArray(contract?.wheelNodeIndices) ? contract.wheelNodeIndices : []);
  const hasStableIndices = indices.size > 0;
  const corners = new Map<number, VehicleWheelHub>();
  const find = (node: THREE.Object3D, parentHint: boolean, geometric: boolean) => {
    const box = bounds.get(node);
    if (!box || box.isEmpty()) return;
    const authoredName =
      typeof node.userData.pressmakeGlbNodeName === "string" ? node.userData.pressmakeGlbNodeName : node.name;
    const explicit =
      indices.has(node.userData.pressmakeGlbNodeIndex) ||
      (!hasStableIndices && (names.has(authoredName) || names.has(node.name)));
    const named = isWheelName(node.name) || isWheelName(authoredName);
    const hinted = explicit || named || parentHint;
    if (node !== model && (hinted || (geometric && (node as THREE.Mesh).isMesh))) {
      const size = box.getSize(new THREE.Vector3());
      const center = box.getCenter(new THREE.Vector3());
      const x = center.x - fullCenter.x;
      const z = center.z - fullCenter.z;
      if (
        size.x <= fullSize.x * 0.52 &&
        size.z <= fullSize.z * 0.52 &&
        size.y >= fullSize.y * 0.1 &&
        size.y <= fullSize.y * 0.75 &&
        box.min.y <= modelBox.min.y + fullSize.y * 0.32 &&
        center.y < fullCenter.y &&
        Math.abs(x) >= fullSize.x * 0.12 &&
        Math.abs(z) >= fullSize.z * 0.12
      ) {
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
  if (
    corners.size !== 4 ||
    Math.abs(corners.get(0)!.center.z - corners.get(1)!.center.z) > fullSize.z * 0.22 ||
    Math.abs(corners.get(2)!.center.z - corners.get(3)!.center.z) > fullSize.z * 0.22
  ) {
    return [];
  }
  return [...corners].sort(([a], [b]) => a - b).map(([, hub]) => hub);
}

export type VerifiedVehicleMaterialRole =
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

export function classifyVerifiedMaterialRole(matName: string, meshName: string): VerifiedVehicleMaterialRole {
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

export function createVerifiedRoleMaterial(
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

export interface VehicleHeadlightBundle {
  readonly group: THREE.Group;
  readonly leftCone: THREE.Mesh;
  readonly rightCone: THREE.Mesh;
  readonly geometry: THREE.BufferGeometry;
  readonly material: THREE.ShaderMaterial;
}

export function buildHeadlightHazeCones(look: HeroLookMode): VehicleHeadlightBundle {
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
  group.traverse((node) => {
    node.userData.pressmakeRole = "vfx";
  });
  return { group, leftCone, rightCone, geometry, material };
}

export interface VehicleTaillightBundle {
  readonly group: THREE.Group;
  readonly leftGlow: THREE.Mesh;
  readonly rightGlow: THREE.Mesh;
  readonly brakeLight: THREE.PointLight;
  readonly geometry: THREE.BufferGeometry;
  readonly material: THREE.MeshStandardMaterial;
}

export function buildTaillightGlowGroup(look: HeroLookMode): VehicleTaillightBundle {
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
  group.traverse((node) => {
    node.userData.pressmakeRole = "vfx";
  });
  return { group, leftGlow, rightGlow, brakeLight, geometry, material };
}

/**
 * Builds an immediate sculpted fallback sports coupe with 4 real named wheel nodes
 * so first-frame rendering never stalls and stays visually composed before GLB adoption.
 */
export function buildFallbackVehicleModel(accentColor?: THREE.ColorRepresentation): THREE.Group {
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

export type VehicleWheelSlot = "FL" | "FR" | "RL" | "RR";

export type VehicleWheelFitSource =
  | "separated-wheel-nodes"
  | "glb-wheel-nodes"
  | "connected-component-analysis"
  | "lower-quadrant-estimate";

export interface VehicleWheelFitEntry {
  readonly slot: VehicleWheelSlot | string;
  readonly front: boolean;
  readonly side: "left" | "right" | "center";
  readonly center: readonly [number, number, number];
  readonly radius: number;
  readonly width: number;
  readonly axis: readonly [number, number, number];
  readonly aabb: {
    readonly min: readonly [number, number, number];
    readonly max: readonly [number, number, number];
  };
  readonly confidence: number;
  readonly source: VehicleWheelFitSource;
  readonly nodeName?: string;
}

export interface VehicleWheelFitContract {
  readonly coordinateSpace: "actor-local";
  readonly glbSha256: string;
  readonly articulated: boolean;
  readonly source: VehicleWheelFitSource;
  readonly confidence: number;
  readonly wheels: readonly VehicleWheelFitEntry[];
  readonly notes?: readonly string[];
}

export type VehicleWheelRigMode =
  | "glb-wheels"
  | "pbr-replacement"
  | "rim-accent-only"
  | "unmounted";

export interface RegisteredVehicleWheelEntry {
  readonly slot: VehicleWheelSlot;
  readonly name: string;
  readonly isFront: boolean;
  readonly radius: number;
  readonly width: number;
  readonly steerPivot: THREE.Group;
  readonly spinPivot: THREE.Group;
  readonly caliperGroup: THREE.Object3D | null;
  readonly wheelObject: THREE.Object3D;
}

export interface RegisteredVehicleWheelRig {
  readonly id: string;
  readonly mode: VehicleWheelRigMode;
  readonly rigStatus: HeroRigStatus;
  readonly articulated: boolean;
  readonly wheelGroundGroup: THREE.Group;
  readonly modelRoot: THREE.Object3D | null;
  readonly wheelRadius: number;
  readonly wheels: readonly RegisteredVehicleWheelEntry[];
  readonly getAngles: () => {
    readonly steerRad: readonly number[];
    readonly spinRad: readonly number[];
    readonly caliperSpinRad: readonly number[];
  };
}

const WHEEL_SLOTS_ORDERED: readonly VehicleWheelSlot[] = ["FL", "FR", "RL", "RR"];
let nextWheelRigSeq = 1;
const registeredWheelRigs = new Map<THREE.Group, RegisteredVehicleWheelRig>();

function syncGlobalWheelRigRegistry(): void {
  for (const [group, entry] of registeredWheelRigs) {
    if (entry.wheels.some(wheel => wheel.steerPivot.parent !== group ||
        wheel.spinPivot.parent !== wheel.steerPivot || !isDescendantOf(wheel.wheelObject, group))) {
      registeredWheelRigs.delete(group);
      group.removeEventListener("childremoved", syncGlobalWheelRigRegistry);
      if (group.userData.pressmakeWheelRig === entry) {
        delete group.userData.pressmakeWheelRig;
      }
    }
  }
  const g = globalThis as { __PRESSMAKE_VEHICLE_WHEEL_RIGS__?: RegisteredVehicleWheelRig[] };
  g.__PRESSMAKE_VEHICLE_WHEEL_RIGS__ = [...registeredWheelRigs.values()];
}

function registerVehicleWheelRig(entry: RegisteredVehicleWheelRig): RegisteredVehicleWheelRig {
  // Three clones userData through JSON. Expose the live handle without serializing scene references.
  Object.defineProperty(entry.wheelGroundGroup.userData, "pressmakeWheelRig", {
    value: entry, configurable: true,
  });
  registeredWheelRigs.set(entry.wheelGroundGroup, entry);
  entry.wheelGroundGroup.addEventListener("childremoved", syncGlobalWheelRigRegistry);
  syncGlobalWheelRigRegistry();
  return entry;
}

export function unregisterVehicleWheelRig(wheelGroundGroup: THREE.Group): void {
  delete wheelGroundGroup.userData.pressmakeWheelRig;
  wheelGroundGroup.removeEventListener("childremoved", syncGlobalWheelRigRegistry);
  registeredWheelRigs.delete(wheelGroundGroup);
  syncGlobalWheelRigRegistry();
}

export function getRegisteredVehicleWheelRigs(): readonly RegisteredVehicleWheelRig[] {
  syncGlobalWheelRigRegistry();
  return [...registeredWheelRigs.values()];
}

function isWheelNodeCurrentlyMounted(node: THREE.Object3D): boolean {
  return node.parent?.userData?.pressmakeWheelRole === "spin-pivot";
}

function isDescendantOf(node: THREE.Object3D, ancestor: THREE.Object3D): boolean {
  let cur: THREE.Object3D | null = node.parent;
  while (cur) {
    if (cur === ancestor) return true;
    cur = cur.parent;
  }
  return false;
}

export interface StationaryBrakeCaliperOptions {
  readonly slot: VehicleWheelSlot;
  readonly radius: number;
  readonly width: number;
  readonly isFront: boolean;
  readonly caliperColor?: THREE.ColorRepresentation;
  readonly look?: HeroLookMode;
}

export interface StationaryBrakeCaliperResult {
  readonly group: THREE.Group;
  readonly geometries: THREE.BufferGeometry[];
  readonly materials: THREE.Material[];
}

/**
 * Builds a stationary painted racing brake caliper attached directly to `steerPivot` (NOT `spinPivot`)
 * so front calipers track steering without spinning and rear calipers stay fixed in the hub.
 */
export function buildStationaryBrakeCaliper(opts: StationaryBrakeCaliperOptions): StationaryBrakeCaliperResult {
  const { slot, radius, width, isFront, look = "pbr" } = opts;
  const sideSign = slot === "FL" || slot === "RL" ? -1 : 1;
  const rimR = radius * 0.56;
  const caliperThickness = width * 0.30;
  const caliperHeight = rimR * 0.86;
  const caliperDepth = rimR * 0.42;

  const bodyGeo = new THREE.BoxGeometry(caliperThickness, caliperHeight, caliperDepth);
  const bridgeGeo = new THREE.BoxGeometry(caliperThickness * 1.12, caliperHeight * 0.36, caliperDepth * 0.72);
  const padGeo = new THREE.BoxGeometry(caliperThickness * 1.18, caliperHeight * 0.52, caliperDepth * 0.44);

  const caliperMat = new THREE.MeshPhysicalMaterial({
    name: `pressmake_caliper_${slot.toLowerCase()}`,
    color: new THREE.Color(opts.caliperColor ?? (look === "stylized-cel" ? 0xf59e0b : 0xdc2626)),
    emissive: new THREE.Color(0x280406),
    emissiveIntensity: 0.18,
    metalness: 0.42,
    roughness: 0.22,
    clearcoat: 0.85,
    clearcoatRoughness: 0.14,
  });
  const hardwareMat = new THREE.MeshStandardMaterial({
    name: `pressmake_caliper_pad_${slot.toLowerCase()}`,
    color: 0x1e2430,
    metalness: 0.65,
    roughness: 0.36,
  });

  const group = new THREE.Group();
  group.name = `Wheel_${slot}_caliper`;
  group.userData.pressmakeWheelRole = "caliper";
  group.userData.pressmakeWheelSlot = slot;
  group.userData.pressmakeWheelFront = isFront;
  group.userData.pressmakeWheelStationary = true;

  // Position inboard/trailing inside the rim barrel (front calipers trail rearward +Z; rear calipers lead -Z)
  const zOffset = (isFront ? 1 : -1) * rimR * 0.50;
  const yOffset = rimR * 0.14;
  const xOffset = -sideSign * (width * 0.08);
  group.position.set(xOffset, yOffset, zOffset);

  const bodyMesh = new THREE.Mesh(bodyGeo, caliperMat);
  bodyMesh.name = `Wheel_${slot}_caliper_housing`;
  bodyMesh.castShadow = true;
  bodyMesh.receiveShadow = true;

  const bridgeMesh = new THREE.Mesh(bridgeGeo, caliperMat);
  bridgeMesh.name = `Wheel_${slot}_caliper_bridge`;
  bridgeMesh.position.set(sideSign * caliperThickness * 0.08, 0, (isFront ? -1 : 1) * caliperDepth * 0.14);

  const padMesh = new THREE.Mesh(padGeo, hardwareMat);
  padMesh.name = `Wheel_${slot}_caliper_pad`;
  padMesh.position.set(-sideSign * caliperThickness * 0.08, 0, 0);

  group.add(bodyMesh, bridgeMesh, padMesh);
  return {
    group,
    geometries: [bodyGeo, bridgeGeo, padGeo],
    materials: [caliperMat, hardwareMat],
  };
}

export interface PbrWheelAssemblyOptions {
  readonly slot: VehicleWheelSlot;
  readonly radius: number;
  readonly width: number;
  readonly isFront: boolean;
  readonly look?: HeroLookMode;
  readonly rimColor?: THREE.ColorRepresentation;
  readonly tireColor?: THREE.ColorRepresentation;
  readonly sidewallAccentColor?: THREE.ColorRepresentation;
  readonly caliperColor?: THREE.ColorRepresentation;
  readonly attachCaliper?: boolean;
}

export interface PbrWheelAssemblyResult {
  readonly steerPivot: THREE.Group;
  readonly spinPivot: THREE.Group;
  readonly caliperGroup: THREE.Group | null;
  readonly radius: number;
  readonly width: number;
  readonly disposables: {
    readonly geometries: THREE.BufferGeometry[];
    readonly materials: THREE.Material[];
  };
}

/**
 * Builds a high-detail rounded-shoulder PBR motorsport wheel assembly with wide tire tread,
 * metallic deep-dish rim barrel, sculpted 5-twin-spoke alloy star, directional sidewall compound
 * ring & rotation markers, ventilated brake disc, and a stationary racing brake caliper on `steerPivot`.
 */
export function buildPbrWheelAssembly(opts: PbrWheelAssemblyOptions): PbrWheelAssemblyResult {
  const { slot, isFront, look = "pbr", attachCaliper = true } = opts;
  const { radius, width } = opts;
  if (![radius, width].every(value => Number.isFinite(value) && value > 0)) {
    throw new RangeError("Wheel radius and width must be finite and positive");
  }
  const halfW = width * 0.5;
  const rimR = radius * 0.58;
  const sideSign = slot === "FL" || slot === "RL" ? -1 : 1;

  const geometries: THREE.BufferGeometry[] = [];
  const materials: THREE.Material[] = [];

  // Rounded-shoulder motorsport tire profile revolved around Y then rotated so spin axis = X
  const tireProfile: THREE.Vector2[] = [
    new THREE.Vector2(rimR * 0.98, -halfW * 0.84),
    new THREE.Vector2(rimR + (radius - rimR) * 0.30, -halfW * 0.96),
    new THREE.Vector2(rimR + (radius - rimR) * 0.68, -halfW * 1.0),
    new THREE.Vector2(radius * 0.965, -halfW * 0.92),
    new THREE.Vector2(radius * 0.996, -halfW * 0.74),
    new THREE.Vector2(radius, -halfW * 0.42),
    new THREE.Vector2(radius, halfW * 0.42),
    new THREE.Vector2(radius * 0.996, halfW * 0.74),
    new THREE.Vector2(radius * 0.965, halfW * 0.92),
    new THREE.Vector2(rimR + (radius - rimR) * 0.68, halfW * 1.0),
    new THREE.Vector2(rimR + (radius - rimR) * 0.30, halfW * 0.96),
    new THREE.Vector2(rimR * 0.98, halfW * 0.84),
  ];
  const tireGeo = new THREE.LatheGeometry(tireProfile, 36);
  tireGeo.rotateZ(Math.PI / 2);
  tireGeo.computeVertexNormals();
  geometries.push(tireGeo);

  // Metallic deep-dish rim barrel
  const barrelProfile: THREE.Vector2[] = [
    new THREE.Vector2(rimR * 0.86, -halfW * 0.78),
    new THREE.Vector2(rimR * 1.01, -halfW * 0.86),
    new THREE.Vector2(rimR * 1.01, -halfW * 0.70),
    new THREE.Vector2(rimR * 0.88, -halfW * 0.58),
    new THREE.Vector2(rimR * 0.88, halfW * 0.58),
    new THREE.Vector2(rimR * 1.01, halfW * 0.70),
    new THREE.Vector2(rimR * 1.01, halfW * 0.86),
    new THREE.Vector2(rimR * 0.86, halfW * 0.78),
  ];
  const barrelGeo = new THREE.LatheGeometry(barrelProfile, 30);
  barrelGeo.rotateZ(Math.PI / 2);
  barrelGeo.computeVertexNormals();
  geometries.push(barrelGeo);

  const hubGeo = new THREE.CylinderGeometry(rimR * 0.30, rimR * 0.33, width * 0.44, 18);
  hubGeo.rotateZ(Math.PI / 2);
  const nutGeo = new THREE.CylinderGeometry(rimR * 0.14, rimR * 0.16, width * 0.14, 6);
  nutGeo.rotateZ(Math.PI / 2);
  const spokeLen = rimR * 0.82;
  const spokeGeo = new THREE.BoxGeometry(width * 0.11, spokeLen, Math.max(0.022, rimR * 0.13));
  const rotorGeo = new THREE.CylinderGeometry(rimR * 0.78, rimR * 0.78, Math.max(0.022, width * 0.10), 24);
  rotorGeo.rotateZ(Math.PI / 2);
  const sidewallStripeGeo = new THREE.RingGeometry(radius * 0.70, radius * 0.77, 36);
  sidewallStripeGeo.rotateY(sideSign < 0 ? -Math.PI / 2 : Math.PI / 2);
  const markerGeo = new THREE.BoxGeometry(0.012, radius * 0.22, Math.max(0.026, radius * 0.085));
  geometries.push(hubGeo, nutGeo, spokeGeo, rotorGeo, sidewallStripeGeo, markerGeo);

  const tireMat = new THREE.MeshPhysicalMaterial({
    name: `pressmake_pbr_tire_${slot.toLowerCase()}`,
    color: new THREE.Color(opts.tireColor ?? 0x15171e),
    metalness: 0.04,
    roughness: 0.66,
    clearcoat: 0.14,
    clearcoatRoughness: 0.52,
    envMapIntensity: 0.9,
  });
  const rimMat = new THREE.MeshPhysicalMaterial({
    name: `pressmake_pbr_rim_${slot.toLowerCase()}`,
    color: new THREE.Color(opts.rimColor ?? (look === "stylized-cel" ? 0xdac398 : 0x454f5e)),
    metalness: 0.9,
    roughness: 0.2,
    clearcoat: 0.45,
    envMapIntensity: 1.35,
  });
  const lipMat = new THREE.MeshPhysicalMaterial({
    name: `pressmake_pbr_rim_lip_${slot.toLowerCase()}`,
    color: 0xcbd5e1,
    metalness: 0.95,
    roughness: 0.14,
    clearcoat: 0.5,
    envMapIntensity: 1.5,
  });
  const rotorMat = new THREE.MeshStandardMaterial({
    name: `pressmake_pbr_rotor_${slot.toLowerCase()}`,
    color: 0x8994a4,
    metalness: 0.92,
    roughness: 0.28,
    envMapIntensity: 1.3,
  });
  const sidewallAccentMat = new THREE.MeshStandardMaterial({
    name: `pressmake_pbr_sidewall_stripe_${slot.toLowerCase()}`,
    color: new THREE.Color(opts.sidewallAccentColor ?? 0xe11d48),
    emissive: new THREE.Color(opts.sidewallAccentColor ?? 0xe11d48),
    emissiveIntensity: 0.32,
    roughness: 0.42,
    metalness: 0.08,
    side: THREE.DoubleSide,
  });
  const markerMat = new THREE.MeshStandardMaterial({
    name: `pressmake_pbr_sidewall_marker_${slot.toLowerCase()}`,
    color: 0xf8fafc,
    emissive: 0xe2e8f0,
    emissiveIntensity: 0.28,
    roughness: 0.35,
    metalness: 0.1,
  });
  materials.push(tireMat, rimMat, lipMat, rotorMat, sidewallAccentMat, markerMat);

  const steerPivot = new THREE.Group();
  steerPivot.name = `Wheel_${slot}_steer_pivot`;
  steerPivot.userData.pressmakeWheelRole = "steer-pivot";
  steerPivot.userData.pressmakeWheelSlot = slot;
  steerPivot.userData.pressmakeWheelFront = isFront;
  steerPivot.userData.pressmakeWheelRadius = radius;

  const spinPivot = new THREE.Group();
  spinPivot.name = `Wheel_${slot}_spin_pivot`;
  spinPivot.userData.pressmakeWheelRole = "spin-pivot";
  spinPivot.userData.pressmakeWheelSlot = slot;
  spinPivot.userData.pressmakeWheelFront = isFront;
  spinPivot.userData.pressmakeWheelRadius = radius;
  steerPivot.add(spinPivot);

  const tireMesh = new THREE.Mesh(tireGeo, tireMat);
  tireMesh.name = `Wheel_${slot}_tire`;
  tireMesh.castShadow = true;
  tireMesh.receiveShadow = true;

  const barrelMesh = new THREE.Mesh(barrelGeo, rimMat);
  barrelMesh.name = `Wheel_${slot}_barrel`;
  barrelMesh.castShadow = true;
  barrelMesh.receiveShadow = true;

  const hubMesh = new THREE.Mesh(hubGeo, rimMat);
  hubMesh.name = `Wheel_${slot}_hub`;
  hubMesh.position.set(sideSign * (halfW * 0.22), 0, 0);

  const nutMesh = new THREE.Mesh(nutGeo, lipMat);
  nutMesh.name = `Wheel_${slot}_center_lock`;
  nutMesh.position.set(sideSign * (halfW * 0.56), 0, 0);

  const rotorMesh = new THREE.Mesh(rotorGeo, rotorMat);
  rotorMesh.name = `Wheel_${slot}_brake_rotor`;
  rotorMesh.position.set(-sideSign * (halfW * 0.16), 0, 0);

  const sidewallStripe = new THREE.Mesh(sidewallStripeGeo, sidewallAccentMat);
  sidewallStripe.name = `Wheel_${slot}_sidewall_stripe`;
  sidewallStripe.position.set(sideSign * (halfW * 0.995), 0, 0);

  // Asymmetric directional rotation markers on the outer sidewall so spin is crisp in visual audits
  const markerTop = new THREE.Mesh(markerGeo, markerMat);
  markerTop.name = `Wheel_${slot}_rotation_marker_a`;
  markerTop.position.set(sideSign * (halfW * 1.005), radius * 0.80, 0);

  const markerQuarter = new THREE.Mesh(markerGeo, markerMat);
  markerQuarter.name = `Wheel_${slot}_rotation_marker_b`;
  markerQuarter.position.set(sideSign * (halfW * 1.005), 0, radius * 0.80);
  markerQuarter.rotation.x = Math.PI / 2;

  spinPivot.add(tireMesh, barrelMesh, hubMesh, nutMesh, rotorMesh, sidewallStripe, markerTop, markerQuarter);

  // 5-twin-spoke open alloy star (10 spokes leaving clear windows to view rotor + stationary caliper)
  const spokeFaceX = sideSign * (halfW * 0.42);
  for (let i = 0; i < 5; i++) {
    const baseAngle = (i * Math.PI * 2) / 5;
    for (const pairOffset of [-0.14, 0.14]) {
      const angle = baseAngle + pairOffset;
      const spoke = new THREE.Mesh(spokeGeo, i === 0 && pairOffset < 0 ? lipMat : rimMat);
      spoke.name = `Wheel_${slot}_spoke_${i}_${pairOffset < 0 ? "a" : "b"}`;
      const midR = rimR * 0.48;
      spoke.position.set(spokeFaceX, Math.cos(angle) * midR, Math.sin(angle) * midR);
      spoke.rotation.x = angle;
      spinPivot.add(spoke);
    }
  }

  let caliperGroup: THREE.Group | null = null;
  if (attachCaliper) {
    const caliper = buildStationaryBrakeCaliper({
      slot,
      radius,
      width,
      isFront,
      look,
      ...(opts.caliperColor !== undefined ? { caliperColor: opts.caliperColor } : {}),
    });
    caliperGroup = caliper.group;
    geometries.push(...caliper.geometries);
    materials.push(...caliper.materials);
    // Attach directly to steerPivot (NEVER spinPivot) so caliper steers without spinning
    steerPivot.add(caliperGroup);
  }

  return {
    steerPivot,
    spinPivot,
    caliperGroup,
    radius,
    width,
    disposables: { geometries, materials },
  };
}

export function mountReplacementPbrWheels(opts: {
  readonly box: THREE.Box3;
  readonly wheelGroundGroup: THREE.Group;
  readonly wheelFit?: VehicleWheelFitContract | null;
  readonly look?: HeroLookMode;
  readonly rimColor?: THREE.ColorRepresentation;
  readonly tireColor?: THREE.ColorRepresentation;
  readonly sidewallAccentColor?: THREE.ColorRepresentation;
  readonly caliperColor?: THREE.ColorRepresentation;
  readonly attachCaliper?: boolean;
}): {
  readonly frontSteerPivots: THREE.Group[];
  readonly wheelSpinPivots: THREE.Group[];
  readonly caliperGroups: THREE.Group[];
  readonly wheelEntries: RegisteredVehicleWheelEntry[];
  readonly wheelRadius: number;
  readonly disposables: { geometries: THREE.BufferGeometry[]; materials: THREE.Material[] };
} {
  const { box, wheelGroundGroup, wheelFit, look = "pbr" } = opts;
  const size = box.getSize(new THREE.Vector3());
  const center = box.getCenter(new THREE.Vector3());
  const defaultRadius = clamp(size.y * 0.28, 0.24, 0.44);
  const defaultFrontWidth = clamp(size.x * 0.16, 0.20, 0.36);
  const defaultRearWidth = clamp(size.x * 0.20, 0.24, 0.44);
  const halfTrack = Math.max(0.55, size.x * 0.46);
  const frontZ = center.z - size.z * 0.31;
  const rearZ = center.z + size.z * 0.31;

  const fitBySlot = new Map<VehicleWheelSlot, VehicleWheelFitEntry>();
  if (wheelFit && Array.isArray(wheelFit.wheels)) {
    for (const entry of wheelFit.wheels) {
      if (entry.slot === "FL" || entry.slot === "FR" || entry.slot === "RL" || entry.slot === "RR") {
        fitBySlot.set(entry.slot, entry);
      }
    }
  }

  const specs: ReadonlyArray<{
    slot: VehicleWheelSlot;
    center: THREE.Vector3;
    radius: number;
    width: number;
    isFront: boolean;
  }> = WHEEL_SLOTS_ORDERED.map((slot) => {
    const fit = fitBySlot.get(slot);
    if (fit && [fit.radius, fit.width].every(value => Number.isFinite(value) && value > 0)) {
      return {
        slot,
        center: new THREE.Vector3(fit.center[0], fit.center[1], fit.center[2]),
        radius: fit.radius,
        width: fit.width,
        isFront: slot === "FL" || slot === "FR",
      };
    }
    const isFront = slot === "FL" || slot === "FR";
    const isLeft = slot === "FL" || slot === "RL";
    return {
      slot,
      center: new THREE.Vector3(
        center.x + (isLeft ? -halfTrack : halfTrack),
        box.min.y + defaultRadius,
        isFront ? frontZ : rearZ,
      ),
      radius: defaultRadius,
      width: isFront ? defaultFrontWidth : defaultRearWidth,
      isFront,
    };
  });

  const frontSteerPivots: THREE.Group[] = [];
  const wheelSpinPivots: THREE.Group[] = [];
  const caliperGroups: THREE.Group[] = [];
  const wheelEntries: RegisteredVehicleWheelEntry[] = [];
  const geometries: THREE.BufferGeometry[] = [];
  const materials: THREE.Material[] = [];

  for (const spec of specs) {
    const assembly = buildPbrWheelAssembly({
      slot: spec.slot,
      radius: spec.radius,
      width: spec.width,
      isFront: spec.isFront,
      look,
      ...(opts.rimColor !== undefined ? { rimColor: opts.rimColor } : {}),
      ...(opts.tireColor !== undefined ? { tireColor: opts.tireColor } : {}),
      ...(opts.sidewallAccentColor !== undefined ? { sidewallAccentColor: opts.sidewallAccentColor } : {}),
      ...(opts.caliperColor !== undefined ? { caliperColor: opts.caliperColor } : {}),
      ...(opts.attachCaliper !== undefined ? { attachCaliper: opts.attachCaliper } : {}),
    });
    assembly.steerPivot.position.copy(spec.center);
    wheelGroundGroup.add(assembly.steerPivot);

    if (spec.isFront) frontSteerPivots.push(assembly.steerPivot);
    wheelSpinPivots.push(assembly.spinPivot);
    if (assembly.caliperGroup) caliperGroups.push(assembly.caliperGroup);
    geometries.push(...assembly.disposables.geometries);
    materials.push(...assembly.disposables.materials);
    wheelEntries.push({
      slot: spec.slot,
      name: `Wheel_${spec.slot}`,
      isFront: spec.isFront,
      radius: assembly.radius,
      width: assembly.width,
      steerPivot: assembly.steerPivot,
      spinPivot: assembly.spinPivot,
      caliperGroup: assembly.caliperGroup,
      wheelObject: assembly.spinPivot,
    });
  }

  const avgRadius = specs.reduce((acc, item) => acc + item.radius, 0) / specs.length;
  return {
    frontSteerPivots,
    wheelSpinPivots,
    caliperGroups,
    wheelEntries,
    wheelRadius: avgRadius,
    disposables: { geometries, materials },
  };
}

export function buildFallbackRimAccents(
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
  const frontZ = center.z - size.z * 0.3;
  const rearZ = center.z + size.z * 0.3;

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

export interface VehicleWheelRigMountResult {
  readonly wheelRig: HeroWheelRigInfo;
  readonly rigStatus: HeroRigStatus;
  readonly mode: VehicleWheelRigMode;
  readonly extractedWheels: HeroLocalTransformSnapshot[];
  readonly ownedGeometries: THREE.BufferGeometry[];
  readonly ownedMaterials: THREE.Material[];
  readonly caliperGroups: readonly THREE.Object3D[];
  readonly registryEntry: RegisteredVehicleWheelRig | null;
}

export function mountVehicleWheelRig(opts: {
  readonly modelRoot: THREE.Object3D;
  readonly local: HeroLocalBoundsResult;
  readonly contract: HeroActorContract | null;
  readonly assetKind: HeroAssetKind;
  readonly look: HeroLookMode;
  readonly hasSkinnedMesh: boolean;
  readonly boneCount: number;
  readonly meshCount: number;
  readonly allowFallbackAccents: boolean;
  readonly wheelGroundGroup: THREE.Group;
  readonly wheelMode?: "auto" | "glb-only" | "pbr-replacement";
  readonly wheelFit?: VehicleWheelFitContract | null;
  readonly attachStationaryCalipers?: boolean;
  readonly rimColor?: THREE.ColorRepresentation;
  readonly tireColor?: THREE.ColorRepresentation;
  readonly sidewallAccentColor?: THREE.ColorRepresentation;
  readonly caliperColor?: THREE.ColorRepresentation;
}): VehicleWheelRigMountResult {
  const {
    modelRoot,
    local,
    contract,
    assetKind,
    look,
    hasSkinnedMesh,
    boneCount,
    meshCount,
    allowFallbackAccents,
    wheelGroundGroup,
    wheelMode = "auto",
    attachStationaryCalipers = false,
  } = opts;
  const resolvedWheelFit =
    opts.wheelFit ??
    ((contract as (HeroActorContract & { readonly wheelFit?: VehicleWheelFitContract }) | null)?.wheelFit ?? null);
  syncGlobalWheelRigRegistry();
  for (const [existingGroup, existingRig] of registeredWheelRigs) {
    if (existingGroup === wheelGroundGroup || existingRig.modelRoot === modelRoot) {
      throw new Error("Vehicle wheel nodes are already mounted on another wheel rig; dispose the previous rig first");
    }
  }
  const wheelHubs = findWheelHubs(modelRoot, local, contract, assetKind === "vehicle");
  // collectHeroLocalBounds includes modelRoot.matrix, but starts at its parent's coordinates.
  modelRoot.updateWorldMatrix(true, false);
  wheelGroundGroup.updateWorldMatrix(true, false);
  const modelParentToWheels = wheelGroundGroup.matrixWorld.clone().invert();
  if (modelRoot.parent) modelParentToWheels.multiply(modelRoot.parent.matrixWorld);
  const fullBox = local.modelBox;

  const frontSteerPivots: THREE.Group[] = [];
  const wheelSpinPivots: THREE.Group[] = [];
  const wheelNodeNames: string[] = [];
  const ownedGeometries: THREE.BufferGeometry[] = [];
  const ownedMaterials: THREE.Material[] = [];
  const caliperGroups: THREE.Object3D[] = [];
  const wheelEntries: RegisteredVehicleWheelEntry[] = [];
  let extractedWheels: HeroLocalTransformSnapshot[] = [];
  let wheelRadius = 0.34;
  let usingFallbackAccents = false;
  let rigStatus: HeroRigStatus;
  let mode: VehicleWheelRigMode = "unmounted";

  if (hasSkinnedMesh || boneCount >= 4) {
    rigStatus = "skinned-rig";
  } else if (wheelHubs.length === 4) {
    // Prevent duplicate mounting of already-extracted GLB wheel nodes
    const alreadyMountedElsewhere = wheelHubs.some(
      ({ node }) => isWheelNodeCurrentlyMounted(node) && !isDescendantOf(node, wheelGroundGroup),
    );
    if (alreadyMountedElsewhere) {
      throw new Error("Vehicle wheel nodes are already mounted on another wheel rig; dispose the previous rig first");
    }
    extractedWheels = wheelHubs.map(({ node }) => snapshotLocalTransform(node));
    for (let idx = 0; idx < wheelHubs.length; idx++) {
      const { node, center, front } = wheelHubs[idx]!;
      const slot = WHEEL_SLOTS_ORDERED[idx]!;
      const name = node.name || `Wheel_${slot}`;
      const nodeBox = local.bounds.get(node);
      const nodeSize = nodeBox!.clone().applyMatrix4(modelParentToWheels).getSize(new THREE.Vector3());
      const radius = nodeSize.y * 0.5;
      const width = nodeSize.x;

      const steerPivot = new THREE.Group();
      steerPivot.name = `${name}_steer_pivot`;
      steerPivot.position.copy(center).applyMatrix4(modelParentToWheels);
      steerPivot.userData.pressmakeWheelRole = "steer-pivot";
      steerPivot.userData.pressmakeWheelSlot = slot;
      steerPivot.userData.pressmakeWheelFront = front;
      steerPivot.userData.pressmakeWheelRadius = radius;
      wheelGroundGroup.add(steerPivot);

      const spinPivot = new THREE.Group();
      spinPivot.name = `${name}_spin_pivot`;
      spinPivot.userData.pressmakeWheelRole = "spin-pivot";
      spinPivot.userData.pressmakeWheelSlot = slot;
      spinPivot.userData.pressmakeWheelFront = front;
      spinPivot.userData.pressmakeWheelRadius = radius;
      steerPivot.add(spinPivot);

      spinPivot.add(node);
      node.matrix.makeTranslation(-steerPivot.position.x, -steerPivot.position.y, -steerPivot.position.z)
        .multiply(modelParentToWheels).multiply(local.matrices.get(node)!);
      node.matrix.decompose(node.position, node.quaternion, node.scale);
      node.matrixAutoUpdate = false;
      node.matrixWorldNeedsUpdate = true;

      const authoredCalipers: THREE.Object3D[] = [];
      const collectCalipers = (parent: THREE.Object3D) => {
        for (const child of parent.children) {
          if (!local.matrices.has(child)) continue;
          const name = child.userData.pressmakeGlbNodeName ?? child.name;
          if (typeof name === "string" && /caliper/i.test(name)) authoredCalipers.push(child);
          else collectCalipers(child);
        }
      };
      collectCalipers(node);
      let caliperGroup: THREE.Group | null = null;
      if (authoredCalipers.length > 0) {
        caliperGroup = new THREE.Group();
        caliperGroup.name = `${name}_stationary_calipers`;
        steerPivot.add(caliperGroup);
        extractedWheels.push(...authoredCalipers.map(snapshotLocalTransform));
        for (const caliper of authoredCalipers) {
          caliperGroup.add(caliper);
          caliper.matrix.makeTranslation(-steerPivot.position.x, -steerPivot.position.y, -steerPivot.position.z)
            .multiply(modelParentToWheels).multiply(local.matrices.get(caliper)!);
          caliper.matrix.decompose(caliper.position, caliper.quaternion, caliper.scale);
          caliper.matrixAutoUpdate = false;
          caliper.matrixWorldNeedsUpdate = true;
        }
        caliperGroups.push(caliperGroup);
      } else if (attachStationaryCalipers) {
        const caliper = buildStationaryBrakeCaliper({
          slot,
          radius,
          width,
          isFront: front,
          look,
          ...(opts.caliperColor !== undefined ? { caliperColor: opts.caliperColor } : {}),
        });
        caliperGroup = caliper.group;
        ownedGeometries.push(...caliper.geometries);
        ownedMaterials.push(...caliper.materials);
        caliperGroups.push(caliperGroup);
        steerPivot.add(caliperGroup);
      }

      if (front) frontSteerPivots.push(steerPivot);
      wheelSpinPivots.push(spinPivot);
      wheelNodeNames.push(name);
      wheelEntries.push({
        slot,
        name,
        isFront: front,
        radius,
        width,
        steerPivot,
        spinPivot,
        caliperGroup,
        wheelObject: node,
      });
    }
    rigStatus = "articulated-wheels";
    mode = "glb-wheels";
    wheelRadius = wheelEntries.reduce((sum, wheel) => sum + wheel.radius, 0) / wheelEntries.length;
  } else if (wheelMode === "pbr-replacement" && !fullBox.isEmpty() &&
      contract?.rigStatus !== "fused-single-mesh" && !resolvedWheelFit?.articulated) {
    const actorToWheels = modelParentToWheels.clone().multiply(modelRoot.matrix);
    const axisScale = new THREE.Vector3().setFromMatrixScale(actorToWheels);
    const fitInWheelSpace = resolvedWheelFit && {
      ...resolvedWheelFit,
      wheels: resolvedWheelFit.wheels.map(wheel => ({
        ...wheel,
        center: new THREE.Vector3(...wheel.center).applyMatrix4(actorToWheels).toArray(),
        radius: wheel.radius * axisScale.y,
        width: wheel.width * axisScale.x,
      })),
    };
    const replacement = mountReplacementPbrWheels({
      box: fullBox.clone().applyMatrix4(modelParentToWheels),
      wheelGroundGroup,
      wheelFit: fitInWheelSpace,
      look,
      ...(opts.rimColor !== undefined ? { rimColor: opts.rimColor } : {}),
      ...(opts.tireColor !== undefined ? { tireColor: opts.tireColor } : {}),
      ...(opts.sidewallAccentColor !== undefined ? { sidewallAccentColor: opts.sidewallAccentColor } : {}),
      ...(opts.caliperColor !== undefined ? { caliperColor: opts.caliperColor } : {}),
      attachCaliper: opts.attachStationaryCalipers ?? true,
    });
    frontSteerPivots.push(...replacement.frontSteerPivots);
    wheelSpinPivots.push(...replacement.wheelSpinPivots);
    caliperGroups.push(...replacement.caliperGroups);
    wheelEntries.push(...replacement.wheelEntries);
    wheelNodeNames.push(...replacement.wheelEntries.map((entry) => entry.name));
    ownedGeometries.push(...replacement.disposables.geometries);
    ownedMaterials.push(...replacement.disposables.materials);
    wheelRadius = replacement.wheelRadius;
    rigStatus = "articulated-wheels";
    mode = "pbr-replacement";
  } else if (meshCount <= 1 && (assetKind === "vehicle" || assetKind === "character")) {
    rigStatus = "fused-single-mesh";
    if (assetKind === "vehicle" && allowFallbackAccents && !fullBox.isEmpty()) {
      const accents = buildFallbackRimAccents(fullBox, look, wheelGroundGroup);
      wheelRadius = accents.wheelRadius;
      ownedGeometries.push(...accents.disposables.geometries);
      ownedMaterials.push(...accents.disposables.materials);
      usingFallbackAccents = true;
      mode = "rim-accent-only";
      for (let idx = 0; idx < accents.wheelSpinPivots.length; idx++) {
        const spinPivot = accents.wheelSpinPivots[idx]!;
        const steerPivot = (spinPivot.parent as THREE.Group) ?? spinPivot;
        const slot = WHEEL_SLOTS_ORDERED[idx]!;
        const isFront = idx < 2;
        steerPivot.userData.pressmakeWheelRole = "steer-pivot";
        steerPivot.userData.pressmakeWheelSlot = slot;
        steerPivot.userData.pressmakeWheelFront = isFront;
        spinPivot.userData.pressmakeWheelRole = "spin-pivot";
        spinPivot.userData.pressmakeWheelSlot = slot;
        spinPivot.userData.pressmakeWheelFront = isFront;
        wheelEntries.push({
          slot,
          name: spinPivot.name,
          isFront,
          radius: accents.wheelRadius,
          width: 0.08,
          steerPivot,
          spinPivot,
          caliperGroup: null,
          wheelObject: spinPivot,
        });
      }
    }
  } else {
    rigStatus = "static-prop";
  }

  const articulated = rigStatus === "articulated-wheels";
  let registryEntry: RegisteredVehicleWheelRig | null = null;
  if (wheelEntries.length > 0) {
    registryEntry = registerVehicleWheelRig({
      id: `wheel-rig-${nextWheelRigSeq++}`,
      mode,
      rigStatus,
      articulated,
      wheelGroundGroup,
      modelRoot,
      wheelRadius,
      wheels: wheelEntries,
      getAngles: () => ({
        steerRad: wheelEntries.map((w) => w.steerPivot.rotation.y),
        spinRad: wheelEntries.map((w) => -w.spinPivot.rotation.x),
        caliperSpinRad: wheelEntries.map((w) => (w.caliperGroup ? w.caliperGroup.rotation.x : 0)),
      }),
    });
  } else {
    unregisterVehicleWheelRig(wheelGroundGroup);
  }

  return {
    rigStatus,
    mode,
    extractedWheels,
    ownedGeometries,
    ownedMaterials,
    caliperGroups,
    registryEntry,
    wheelRig: {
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
    },
  };
}

export interface VehicleWheelRigControllerOptions {
  readonly modelRoot: THREE.Object3D;
  readonly wheelGroundGroup?: THREE.Group;
  readonly contract?: HeroActorContract | null;
  readonly wheelFit?: VehicleWheelFitContract | null;
  readonly look?: HeroLookMode;
  readonly wheelMode?: "auto" | "glb-only" | "pbr-replacement";
  readonly attachStationaryCalipers?: boolean;
  readonly maxSteerRad?: number;
  readonly rimColor?: THREE.ColorRepresentation;
  readonly tireColor?: THREE.ColorRepresentation;
  readonly sidewallAccentColor?: THREE.ColorRepresentation;
  readonly caliperColor?: THREE.ColorRepresentation;
}

export interface VehicleWheelStepInput {
  /** Signed travel distance along vehicle forward axis in meters (positive = forward, negative = reverse). */
  readonly deltaDistance?: number;
  /** Signed forward speed in m/s (used with `dt` when `deltaDistance` is omitted). */
  readonly speed?: number;
  /** Fixed timestep in seconds (used with `speed` when `deltaDistance` is omitted). */
  readonly dt?: number;
  /** Front wheel steering angle in radians. */
  readonly steerAngle?: number;
}

export interface VehicleWheelRigSnapshot {
  readonly enabled: boolean;
  readonly disposed: boolean;
  readonly mode: VehicleWheelRigMode;
  readonly rigStatus: HeroRigStatus;
  readonly articulated: boolean;
  readonly wheelCount: number;
  readonly steerAngleRad: number;
  readonly spinAngleRad: number;
  readonly wheels: ReadonlyArray<{
    readonly slot: VehicleWheelSlot;
    readonly isFront: boolean;
    readonly radius: number;
    readonly steerRad: number;
    readonly spinRad: number;
    readonly hasStationaryCaliper: boolean;
    readonly caliperSpinRad: number;
  }>;
}

export interface VehicleWheelRigController {
  readonly wheelGroundGroup: THREE.Group;
  readonly mount: VehicleWheelRigMountResult;
  readonly wheelRig: HeroWheelRigInfo;
  readonly mode: VehicleWheelRigMode;
  readonly articulated: boolean;
  step(input: VehicleWheelStepInput): VehicleWheelRigSnapshot;
  reset(): VehicleWheelRigSnapshot;
  setEnabled(enabled: boolean): void;
  isEnabled(): boolean;
  getSnapshot(): VehicleWheelRigSnapshot;
  dispose(): void;
}

/**
 * High-level runtime controller that binds either GLB wheel nodes or high-detail PBR replacement
 * wheels onto a vehicle root, drives exact `deltaDistance / radius` rolling and front-only steering,
 * keeps brake calipers stationary on `steerPivot`, and registers observable Playtest wheel handles.
 */
export function createVehicleWheelRigController(
  opts: VehicleWheelRigControllerOptions,
): VehicleWheelRigController {
  const { modelRoot, contract = null, look = "pbr", wheelMode = "auto" } = opts;
  const maxSteerRad = clamp(opts.maxSteerRad ?? 0.62, 0.05, 1.05);
  const ownsWheelGroundGroup = !opts.wheelGroundGroup;
  const wheelGroundGroup = opts.wheelGroundGroup ?? new THREE.Group();
  if (ownsWheelGroundGroup) {
    wheelGroundGroup.name = "PressMakeVehicleWheelGroundGroup";
    modelRoot.add(wheelGroundGroup);
  }

  let hasSkinnedMesh = false;
  let boneCount = 0;
  let meshCount = 0;
  modelRoot.traverse((obj) => {
    if (obj === wheelGroundGroup || isDescendantOf(obj, wheelGroundGroup)) return;
    if ((obj as THREE.SkinnedMesh).isSkinnedMesh) hasSkinnedMesh = true;
    if ((obj as THREE.Bone).isBone) boneCount += 1;
    if ((obj as THREE.Mesh).isMesh) meshCount += 1;
  });

  const local = collectHeroLocalBounds(modelRoot);
  let mount: VehicleWheelRigMountResult;
  try {
    mount = mountVehicleWheelRig({
      modelRoot,
      local,
      contract,
      assetKind: "vehicle",
      look,
      hasSkinnedMesh,
      boneCount,
      meshCount,
      allowFallbackAccents: false,
      wheelGroundGroup,
      wheelMode,
      ...(opts.wheelFit !== undefined ? { wheelFit: opts.wheelFit } : {}),
      attachStationaryCalipers: opts.attachStationaryCalipers ?? true,
      ...(opts.rimColor !== undefined ? { rimColor: opts.rimColor } : {}),
      ...(opts.tireColor !== undefined ? { tireColor: opts.tireColor } : {}),
      ...(opts.sidewallAccentColor !== undefined ? { sidewallAccentColor: opts.sidewallAccentColor } : {}),
      ...(opts.caliperColor !== undefined ? { caliperColor: opts.caliperColor } : {}),
    });
  } catch (error) {
    if (ownsWheelGroundGroup) wheelGroundGroup.removeFromParent();
    throw error;
  }

  const wheels = mount.registryEntry?.wheels ?? [];
  const groupScale = new THREE.Vector3();
  const wheelSpinAngles = wheels.map(() => 0);
  let currentSteerRad = 0;
  let avgSpinRad = 0;
  let enabled = true;
  let disposed = false;

  const getRadiusScale = () => Math.abs(wheelGroundGroup.getWorldScale(groupScale).y);
  const buildSnapshot = (radiusScale = getRadiusScale()): VehicleWheelRigSnapshot => ({
    enabled,
    disposed,
    mode: mount.mode,
    rigStatus: mount.rigStatus,
    articulated: mount.wheelRig.articulated,
    wheelCount: mount.wheelRig.wheelCount,
    steerAngleRad: currentSteerRad,
    spinAngleRad: avgSpinRad,
    wheels: wheels.map((w, idx) => ({
      slot: w.slot,
      isFront: w.isFront,
      radius: w.radius * radiusScale,
      steerRad: w.steerPivot.rotation.y,
      spinRad: wheelSpinAngles[idx] ?? 0,
      hasStationaryCaliper: w.caliperGroup !== null,
      caliperSpinRad: w.caliperGroup ? w.caliperGroup.rotation.x : 0,
    })),
  });

  return {
    wheelGroundGroup,
    mount,
    wheelRig: mount.wheelRig,
    mode: mount.mode,
    articulated: mount.wheelRig.articulated,
    step(input: VehicleWheelStepInput): VehicleWheelRigSnapshot {
      if (disposed || !enabled || wheels.length === 0) return buildSnapshot();
      const dist =
        typeof input.deltaDistance === "number" && Number.isFinite(input.deltaDistance)
          ? input.deltaDistance
          : typeof input.speed === "number" && Number.isFinite(input.speed) &&
              typeof input.dt === "number" && Number.isFinite(input.dt)
            ? input.speed * Math.max(0, input.dt)
            : 0;
      if (typeof input.steerAngle === "number" && Number.isFinite(input.steerAngle)) {
        currentSteerRad = clamp(input.steerAngle, -maxSteerRad, maxSteerRad);
      }
      let spinSum = 0;
      const radiusScale = getRadiusScale();
      for (let i = 0; i < wheels.length; i++) {
        const w = wheels[i]!;
        const rollingRadius = w.radius * radiusScale;
        wheelSpinAngles[i] = (wheelSpinAngles[i] ?? 0) + (rollingRadius > 0 ? dist / rollingRadius : 0);
        spinSum += wheelSpinAngles[i]!;
        w.steerPivot.rotation.y = w.isFront ? currentSteerRad : 0;
        w.spinPivot.rotation.x = -wheelSpinAngles[i]!;
        if (w.caliperGroup) {
          // Stationary caliper stays locked to steerPivot with zero rolling spin
          w.caliperGroup.rotation.x = 0;
        }
      }
      avgSpinRad = spinSum / wheels.length;
      wheelGroundGroup.updateMatrixWorld(true);
      return buildSnapshot(radiusScale);
    },
    reset(): VehicleWheelRigSnapshot {
      if (disposed) return buildSnapshot();
      currentSteerRad = 0;
      avgSpinRad = 0;
      for (let i = 0; i < wheels.length; i++) {
        const w = wheels[i]!;
        wheelSpinAngles[i] = 0;
        w.steerPivot.rotation.y = 0;
        w.spinPivot.rotation.x = 0;
        if (w.caliperGroup) w.caliperGroup.rotation.x = 0;
      }
      wheelGroundGroup.updateMatrixWorld(true);
      return buildSnapshot();
    },
    setEnabled(next: boolean): void {
      enabled = Boolean(next);
    },
    isEnabled(): boolean {
      return enabled;
    },
    getSnapshot: () => buildSnapshot(),
    dispose(): void {
      if (disposed) return;
      disposed = true;
      enabled = false;
      for (const snap of [...mount.extractedWheels].sort((a, b) => a.siblingIndex - b.siblingIndex)) {
        restoreLocalTransform(snap);
      }
      for (const wheel of wheels) wheel.steerPivot.removeFromParent();
      unregisterVehicleWheelRig(wheelGroundGroup);
      for (const geo of mount.ownedGeometries) geo.dispose();
      for (const mat of mount.ownedMaterials) mat.dispose();
      if (ownsWheelGroundGroup) {
        wheelGroundGroup.removeFromParent();
      }
    },
  };
}

export function alignVehicleLightBundles(opts: {
  readonly modelRoot: THREE.Object3D;
  readonly body: THREE.Group;
  readonly fullBox: THREE.Box3;
  readonly fullCenter: THREE.Vector3;
  readonly fullSize: THREE.Vector3;
  readonly headlightBundle: VehicleHeadlightBundle | null;
  readonly taillightBundle: VehicleTaillightBundle | null;
}): void {
  const { modelRoot, body, fullBox, fullCenter, fullSize, headlightBundle, taillightBundle } = opts;
  if (!headlightBundle && !taillightBundle) return;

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
}
