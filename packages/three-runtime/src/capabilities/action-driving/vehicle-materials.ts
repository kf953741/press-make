import * as THREE from "three";
import {
  createStylizedCelMaterial,
  type CelLightingController,
} from "../../cel-material.js";
import {
  clamp,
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
  readonly extractedWheels: HeroLocalTransformSnapshot[];
  readonly ownedGeometries: THREE.BufferGeometry[];
  readonly ownedMaterials: THREE.Material[];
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
  } = opts;
  const wheelHubs =
    assetKind === "vehicle" ||
    (contract?.wheelNodes?.length ?? 0) > 0 ||
    (contract?.wheelNodeIndices?.length ?? 0) > 0
      ? findWheelHubs(modelRoot, local, contract, assetKind === "vehicle")
      : [];
  const fullBox = local.modelBox;

  const frontSteerPivots: THREE.Group[] = [];
  const wheelSpinPivots: THREE.Group[] = [];
  const wheelNodeNames: string[] = [];
  const ownedGeometries: THREE.BufferGeometry[] = [];
  const ownedMaterials: THREE.Material[] = [];
  let extractedWheels: HeroLocalTransformSnapshot[] = [];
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

  const articulated = rigStatus === "articulated-wheels";
  return {
    rigStatus,
    extractedWheels,
    ownedGeometries,
    ownedMaterials,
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
