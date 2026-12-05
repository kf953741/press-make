import * as THREE from "three";
import * as SkeletonUtils from "three/addons/utils/SkeletonUtils.js";
import {
  createStylizedCelMaterial,
  getCelLightingController,
  type CelLightingController,
} from "../../cel-material.js";
import {
  clamp,
  collectHeroLocalBounds,
  collectMaterialPbrTextures,
  isAuthoredOutline,
  readVec3,
  type HeroLookMode,
  type HeroMotionState,
} from "../../hero-presentation-utils.js";
import type { VfxVec3Like } from "../../stylized-vfx.js";
import { classifyVerifiedMaterialRole } from "./vehicle-materials.js";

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
 * Builds an expressive Q-version chibi human kart racer (~1:2.2 head-to-body ratio)
 * composed entirely of merged sculpted BufferGeometries.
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

  const torsoPivot = new THREE.Group();
  torsoPivot.name = "ChibiDriver_TorsoPivot";
  root.add(torsoPivot);

  const torsoSuitGeo = mergeSculptedGeometries([
    {
      geo: buildSculptedLathe(
        [
          [0.01, 0.0],
          [0.16, 0.03],
          [0.18, 0.12],
          [0.17, 0.24],
          [0.19, 0.34],
          [0.12, 0.4],
          [0.08, 0.42],
        ],
        18,
        1.14,
        0.86,
      ),
    },
    {
      geo: buildSculptedLathe([[0.01, 0], [0.085, 0.03], [0.09, 0.08], [0.04, 0.12], [0.01, 0.13]], 12, 1.0, 1.1),
      matrix: makeTransform(-0.19, 0.28, 0.0, 0, 0, 0.32),
    },
    {
      geo: buildSculptedLathe([[0.01, 0], [0.085, 0.03], [0.09, 0.08], [0.04, 0.12], [0.01, 0.13]], 12, 1.0, 1.1),
      matrix: makeTransform(0.19, 0.28, 0.0, 0, 0, -0.32),
    },
    {
      geo: buildSculptedLathe([[0.01, 0], [0.072, 0.04], [0.076, 0.16], [0.062, 0.25], [0.01, 0.27]], 12),
      matrix: makeTransform(-0.1, 0.06, -0.04, -Math.PI * 0.46, 0.12, 0),
    },
    {
      geo: buildSculptedLathe([[0.01, 0], [0.072, 0.04], [0.076, 0.16], [0.062, 0.25], [0.01, 0.27]], 12),
      matrix: makeTransform(0.1, 0.06, -0.04, -Math.PI * 0.46, -0.12, 0),
    },
  ]);
  addMesh(torsoPivot, "ChibiDriver_TorsoSuit", torsoSuitGeo, suitMat);

  const suitTrimGeo = mergeSculptedGeometries([
    { geo: new THREE.BoxGeometry(0.055, 0.26, 0.26), matrix: makeTransform(-0.085, 0.25, -0.01, 0.08, 0, -0.12) },
    { geo: new THREE.BoxGeometry(0.055, 0.26, 0.26), matrix: makeTransform(0.085, 0.25, -0.01, 0.08, 0, 0.12) },
    { geo: new THREE.BoxGeometry(0.36, 0.06, 0.28), matrix: makeTransform(0, 0.13, 0.0) },
    { geo: new THREE.BoxGeometry(0.22, 0.18, 0.065), matrix: makeTransform(0, 0.27, 0.155, -0.12, 0, 0) },
    { geo: new THREE.TorusGeometry(0.105, 0.028, 8, 16), matrix: makeTransform(0, 0.39, -0.01, Math.PI * 0.5, 0, 0) },
  ]);
  addMesh(torsoPivot, "ChibiDriver_SuitTrim", suitTrimGeo, trimMat);

  const buildArmPivot = (side: -1 | 1): THREE.Group => {
    const pivot = new THREE.Group();
    pivot.name = side < 0 ? "ChibiDriver_ArmPivot_L" : "ChibiDriver_ArmPivot_R";
    pivot.position.set(side * 0.2, 0.31, -0.01);
    torsoPivot.add(pivot);

    const sleeveGeo = mergeSculptedGeometries([
      {
        geo: buildSculptedLathe([[0.01, 0], [0.058, 0.03], [0.054, 0.15], [0.048, 0.2], [0.01, 0.21]], 12),
        matrix: makeTransform(0, 0, 0, -1.18, side * 0.18, side * -0.14),
      },
      {
        geo: buildSculptedLathe([[0.01, 0], [0.052, 0.03], [0.046, 0.15], [0.042, 0.19], [0.01, 0.2]], 12),
        matrix: makeTransform(side * -0.025, -0.055, -0.175, -1.42, side * 0.12, 0),
      },
    ]);
    addMesh(pivot, side < 0 ? "ChibiDriver_ArmSleeve_L" : "ChibiDriver_ArmSleeve_R", sleeveGeo, suitMat);

    const gloveGeo = mergeSculptedGeometries([
      { geo: new THREE.TorusGeometry(0.048, 0.014, 8, 14), matrix: makeTransform(side * -0.04, -0.068, -0.33, 0.1, 0, 0) },
      {
        geo: buildSculptedLathe([[0.01, 0], [0.058, 0.03], [0.064, 0.075], [0.048, 0.115], [0.01, 0.13]], 12, 1.08, 0.92),
        matrix: makeTransform(side * -0.042, -0.072, -0.355, -1.5, 0, 0),
      },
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
      { geo: new THREE.BoxGeometry(0.1, 0.034, 0.24), matrix: makeTransform(0.055, -0.01, 0.11, -0.14, 0.26, -0.1) },
      { geo: new THREE.BoxGeometry(0.085, 0.03, 0.2), matrix: makeTransform(0.11, -0.05, 0.29, -0.28, 0.38, -0.16) },
    ]);
    addMesh(scarfPivot, "ChibiDriver_Scarf", scarfGeo, scarfMat);
  }

  const headPivot = new THREE.Group();
  headPivot.name = "ChibiDriver_HeadPivot";
  headPivot.position.set(0, 0.41, -0.02);
  torsoPivot.add(headPivot);

  const faceGeo = mergeSculptedGeometries([
    {
      geo: buildSculptedLathe(
        [
          [0.01, 0.02],
          [0.145, 0.06],
          [0.215, 0.14],
          [0.222, 0.23],
          [0.205, 0.32],
          [0.145, 0.4],
          [0.01, 0.44],
        ],
        22,
        1.04,
        0.96,
      ),
    },
    {
      geo: buildSculptedLathe([[0.01, 0], [0.028, 0.015], [0.022, 0.032], [0.01, 0.042]], 10),
      matrix: makeTransform(0, 0.175, -0.208, -Math.PI * 0.5, 0, 0),
    },
  ]);
  addMesh(headPivot, "ChibiDriver_Face", faceGeo, skinMat);

  const eyesGeo = mergeSculptedGeometries([
    {
      geo: buildSculptedLathe([[0.01, 0], [0.038, 0.012], [0.04, 0.026], [0.01, 0.034]], 12, 0.85, 1.15),
      matrix: makeTransform(-0.078, 0.21, -0.196, -Math.PI * 0.48, -0.28, 0),
    },
    {
      geo: buildSculptedLathe([[0.01, 0], [0.038, 0.012], [0.04, 0.026], [0.01, 0.034]], 12, 0.85, 1.15),
      matrix: makeTransform(0.078, 0.21, -0.196, -Math.PI * 0.48, 0.28, 0),
    },
    { geo: new THREE.TorusGeometry(0.036, 0.008, 6, 12, Math.PI * 0.72), matrix: makeTransform(0, 0.142, -0.198, 0.2, 0, Math.PI * 1.14) },
  ]);
  addMesh(headPivot, "ChibiDriver_Eyes", eyesGeo, eyeMat);

  const hairGeo = mergeSculptedGeometries([
    { geo: new THREE.BoxGeometry(0.085, 0.085, 0.06), matrix: makeTransform(-0.085, 0.3, -0.192, 0.35, -0.25, 0.22) },
    { geo: new THREE.BoxGeometry(0.095, 0.095, 0.065), matrix: makeTransform(0.0, 0.315, -0.202, 0.4, 0, 0.08) },
    { geo: new THREE.BoxGeometry(0.085, 0.085, 0.06), matrix: makeTransform(0.085, 0.3, -0.192, 0.35, 0.25, -0.22) },
    { geo: new THREE.BoxGeometry(0.055, 0.11, 0.07), matrix: makeTransform(-0.175, 0.22, -0.13, 0.1, -0.55, 0.14) },
    { geo: new THREE.BoxGeometry(0.055, 0.11, 0.07), matrix: makeTransform(0.175, 0.22, -0.13, 0.1, 0.55, -0.14) },
  ]);
  addMesh(headPivot, "ChibiDriver_HairBangs", hairGeo, hairMat);

  const helmetGeo = mergeSculptedGeometries([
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
    {
      geo: buildSculptedLathe([[0.01, 0], [0.088, 0.02], [0.092, 0.065], [0.06, 0.095], [0.01, 0.105]], 14),
      matrix: makeTransform(-0.238, 0.2, 0.015, 0, 0, Math.PI * 0.5),
    },
    {
      geo: buildSculptedLathe([[0.01, 0], [0.088, 0.02], [0.092, 0.065], [0.06, 0.095], [0.01, 0.105]], 14),
      matrix: makeTransform(0.238, 0.2, 0.015, 0, 0, -Math.PI * 0.5),
    },
    { geo: new THREE.BoxGeometry(0.24, 0.055, 0.11), matrix: makeTransform(0, 0.27, 0.255, 0.32, 0, 0) },
  ]);
  addMesh(headPivot, "ChibiDriver_Helmet", helmetGeo, helmetMat);

  const helmetAccentGeo = mergeSculptedGeometries([
    { geo: new THREE.TorusGeometry(0.262, 0.022, 8, 22, Math.PI * 1.18), matrix: makeTransform(-0.048, 0.255, 0.028, 0, Math.PI * 0.5, -0.34) },
    { geo: new THREE.TorusGeometry(0.262, 0.022, 8, 22, Math.PI * 1.18), matrix: makeTransform(0.048, 0.255, 0.028, 0, Math.PI * 0.5, -0.34) },
    { geo: new THREE.TorusGeometry(0.074, 0.018, 8, 16), matrix: makeTransform(-0.092, 0.365, -0.195, -0.36, -0.28, 0) },
    { geo: new THREE.TorusGeometry(0.074, 0.018, 8, 16), matrix: makeTransform(0.092, 0.365, -0.195, -0.36, 0.28, 0) },
    { geo: new THREE.BoxGeometry(0.07, 0.032, 0.032), matrix: makeTransform(0, 0.368, -0.215, -0.35, 0, 0) },
    { geo: new THREE.TorusGeometry(0.266, 0.024, 8, 24), matrix: makeTransform(0, 0.33, 0.035, Math.PI * 0.5 - 0.18, 0, 0) },
  ]);
  addMesh(headPivot, "ChibiDriver_HelmetStripe", helmetAccentGeo, trimMat);

  const goggleLensGeo = mergeSculptedGeometries([
    {
      geo: buildSculptedLathe([[0.01, 0], [0.064, 0.012], [0.062, 0.028], [0.01, 0.042]], 14, 1.05, 0.9),
      matrix: makeTransform(-0.092, 0.365, -0.2, -Math.PI * 0.5 - 0.36, -0.28, 0),
    },
    {
      geo: buildSculptedLathe([[0.01, 0], [0.064, 0.012], [0.062, 0.028], [0.01, 0.042]], 14, 1.05, 0.9),
      matrix: makeTransform(0.092, 0.365, -0.2, -Math.PI * 0.5 - 0.36, 0.28, 0),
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

export function refitSeatedDriverRoot(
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
 * normalized `body` frame, returning an animated `SeatedDriverHandle`.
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

      const targetTorsoRoll = turnSignal * 0.24;
      const targetTorsoPitch = reducedMotion ? 0 : -boost * 0.16 + brake * 0.1 + roadBob;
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
 * shares the exact same GLB/material craft with distinct racing number plates, trim, and helmet livery.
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

  const ownedGeometries: THREE.BufferGeometry[] = [];
  const ownedMaterials: THREE.Material[] = [];
  const ownedTextures: THREE.Texture[] = [];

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

  const wantPlates = opts.liveryPlates ?? (opts.number !== undefined || opts.accentColor !== undefined);
  if (wantPlates) {
    const liveryGroup = new THREE.Group();
    liveryGroup.name = "OpponentLiveryKit";
    root.add(liveryGroup);

    const trimGeo = mergeSculptedGeometries([
      {
        geo: new THREE.BoxGeometry(Math.max(0.55, size.x * 0.58), 0.055, 0.14),
        matrix: makeTransform(center.x, box.min.y + size.y * 0.78, box.max.z - size.z * 0.06, 0.18, 0, 0),
      },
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
        {
          geo: new THREE.BoxGeometry(plateW, plateH, 0.024),
          matrix: makeTransform(center.x, box.min.y + size.y * 0.56, box.min.z - 0.015, -0.32, 0, 0),
        },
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
