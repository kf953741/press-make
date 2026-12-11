// Deterministic 36-bone & Voxa3D 52-bone skinned humanoid test meshes (height 1.75m, >100 tris).
// Includes both the lightweight legacy fixture (`buildSkinnedHumanoidGlb`), a genuine
// multi-joint weighted, multi-clip TRS animated + morph-target fixture (`buildAnimatedSkinnedHumanoidGlb`),
// and a strict Voxa3D 52-bone (`bone_0..bone_51`) humanoid fixture (`buildVoxa52BoneHumanoidGlb`).
// Does not depend on any shipped game, art kit, or external provider.

import { VOXA_HUMANOID_52_EXPECTED_PARENT } from "./voxa-humanoid-skeleton.js";

const HUMANOID_36_JOINTS = [
  "root", "hips", "spine", "spine1", "spine2", "neck", "head",
  "shoulder_l", "upperarm_l", "lowerarm_l", "hand_l", "hand_item_l", "thumb_l", "index_l", "middle_l",
  "shoulder_r", "upperarm_r", "lowerarm_r", "hand_r", "hand_item_r", "thumb_r", "index_r", "middle_r",
  "thigh_l", "calf_l", "foot_l", "toe_l",
  "thigh_r", "calf_r", "foot_r", "toe_r",
  "eye_l", "eye_r", "jaw", "cape_01", "cape_02",
] as const;

export function buildSkinnedHumanoidGlb(radial = 12, rings = 6): Buffer {
  const positions: number[] = [];
  const indices: number[] = [];
  const joints0: number[] = [];
  const weights0: number[] = [];
  const height = 1.75;
  const radius = 0.25;

  for (let r = 0; r <= rings; r++) {
    const y = (r / rings) * height;
    for (let s = 0; s < radial; s++) {
      const a = (2 * Math.PI * s) / radial;
      positions.push(Math.cos(a) * radius, y, Math.sin(a) * radius);
      joints0.push(1, 0, 0, 0);
      weights0.push(1, 0, 0, 0);
    }
  }
  for (let r = 0; r < rings; r++) {
    for (let s = 0; s < radial; s++) {
      const next = (s + 1) % radial;
      const a = r * radial + s;
      const b = r * radial + next;
      const c = (r + 1) * radial + s;
      const d = (r + 1) * radial + next;
      indices.push(a, c, b, b, c, d);
    }
  }

  const ibm: number[] = [];
  for (let i = 0; i < HUMANOID_36_JOINTS.length; i++) {
    ibm.push(1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1);
  }

  const chunks: Buffer[] = [];
  let offset = 0;
  const bufferViews: { buffer: number; byteOffset: number; byteLength: number; target?: number }[] = [];
  const accessors: { bufferView: number; type: string; count: number; componentType: number; min?: number[]; max?: number[] }[] = [];

  const pushView = (raw: Buffer, target?: number) => {
    const pad = (4 - (offset % 4)) % 4;
    if (pad) { chunks.push(Buffer.alloc(pad)); offset += pad; }
    const bufferView = bufferViews.push({ buffer: 0, byteOffset: offset, byteLength: raw.length, ...(target ? { target } : {}) }) - 1;
    chunks.push(raw);
    offset += raw.length;
    return bufferView;
  };

  const posBuf = Buffer.from(new Float32Array(positions).buffer);
  const idxBuf = Buffer.from(new Uint16Array(indices).buffer);
  const jntBuf = Buffer.from(new Uint16Array(joints0).buffer);
  const wgtBuf = Buffer.from(new Float32Array(weights0).buffer);
  const ibmBuf = Buffer.from(new Float32Array(ibm).buffer);

  const vertCount = positions.length / 3;
  const posAcc = accessors.push({
    bufferView: pushView(posBuf, 34962),
    componentType: 5126, count: vertCount, type: "VEC3",
    min: [-radius, 0, -radius], max: [radius, height, radius],
  }) - 1;
  const idxAcc = accessors.push({
    bufferView: pushView(idxBuf, 34963),
    componentType: 5123, count: indices.length, type: "SCALAR",
  }) - 1;
  const jntAcc = accessors.push({
    bufferView: pushView(jntBuf, 34962),
    componentType: 5123, count: vertCount, type: "VEC4",
  }) - 1;
  const wgtAcc = accessors.push({
    bufferView: pushView(wgtBuf, 34962),
    componentType: 5126, count: vertCount, type: "VEC4",
  }) - 1;
  const ibmAcc = accessors.push({
    bufferView: pushView(ibmBuf),
    componentType: 5126, count: HUMANOID_36_JOINTS.length, type: "MAT4",
  }) - 1;

  const binPad = (4 - (offset % 4)) % 4;
  if (binPad) { chunks.push(Buffer.alloc(binPad)); offset += binPad; }
  const bin = Buffer.concat(chunks);

  const jointNodeIndices = HUMANOID_36_JOINTS.map((_, i) => i + 1);
  const nodes: Array<Record<string, unknown>> = [
    { name: "HumanoidHero", mesh: 0, skin: 0 },
    ...HUMANOID_36_JOINTS.map((name, i) => (
      i === 0 ? { name, children: jointNodeIndices.slice(1) } : { name }
    )),
  ];

  const doc = {
    asset: { version: "2.0" },
    scene: 0,
    scenes: [{ nodes: [0, 1] }],
    nodes,
    meshes: [{
      name: "HumanoidHero",
      primitives: [{ attributes: { POSITION: posAcc, JOINTS_0: jntAcc, WEIGHTS_0: wgtAcc }, indices: idxAcc }],
    }],
    skins: [{
      name: "HumanoidRig",
      skeleton: 1,
      joints: jointNodeIndices,
      inverseBindMatrices: ibmAcc,
    }],
    buffers: [{ byteLength: bin.length }],
    bufferViews,
    accessors,
  };

  const jsonRaw = Buffer.from(JSON.stringify(doc), "utf8");
  const json = Buffer.concat([jsonRaw, Buffer.alloc((4 - (jsonRaw.length % 4)) % 4, 0x20)]);
  const header = Buffer.alloc(20);
  header.write("glTF", 0, "ascii");
  header.writeUInt32LE(2, 4);
  header.writeUInt32LE(28 + json.length + bin.length, 8);
  header.writeUInt32LE(json.length, 12);
  header.writeUInt32LE(0x4e4f534a, 16);
  const binHeader = Buffer.alloc(8);
  binHeader.writeUInt32LE(bin.length, 0);
  binHeader.writeUInt32LE(0x004e4942, 4);
  return Buffer.concat([header, json, binHeader, bin]);
}

export interface AnimatedSkinnedHumanoidOptions {
  /** Radial cylinder subdivisions (default 16). */
  radial?: number;
  /** Vertical rings (default 10). */
  rings?: number;
  /** Include a real morph target + default weights + morph animation track (default true). */
  includeMorphTarget?: boolean;
  /** Scene root layout for testing normalization wrappers (default "sibling-roots"). */
  layout?: "sibling-roots" | "nested-wrappers";
  /** Optional world-space offset applied to root/wrapper nodes for grounding tests. */
  offset?: readonly [number, number, number];
  /** Optional uniform scale applied to root/wrapper nodes for height scaling tests. */
  scale?: number;
}

interface JointDef {
  readonly name: (typeof HUMANOID_36_JOINTS)[number];
  readonly parent: number; // -1 for root
  readonly pos: readonly [number, number, number]; // world bind position in meters (glTF Y-up, +Z forward, +X left)
}

const ANIMATED_HUMANOID_SKELETON: readonly JointDef[] = [
  { name: "root", parent: -1, pos: [0, 0, 0] },
  { name: "hips", parent: 0, pos: [0, 0.90, 0] },
  { name: "spine", parent: 1, pos: [0, 1.05, 0] },
  { name: "spine1", parent: 2, pos: [0, 1.22, 0] },
  { name: "spine2", parent: 3, pos: [0, 1.38, 0] },
  { name: "neck", parent: 4, pos: [0, 1.50, 0] },
  { name: "head", parent: 5, pos: [0, 1.62, 0] },
  // Left arm (+X)
  { name: "shoulder_l", parent: 4, pos: [0.14, 1.42, 0] },
  { name: "upperarm_l", parent: 7, pos: [0.24, 1.40, 0] },
  { name: "lowerarm_l", parent: 8, pos: [0.42, 1.18, 0] },
  { name: "hand_l", parent: 9, pos: [0.54, 0.96, 0] },
  { name: "hand_item_l", parent: 10, pos: [0.58, 0.92, 0.04] },
  { name: "thumb_l", parent: 10, pos: [0.55, 0.93, 0.04] },
  { name: "index_l", parent: 10, pos: [0.58, 0.91, 0.02] },
  { name: "middle_l", parent: 10, pos: [0.59, 0.90, 0] },
  // Right arm (-X)
  { name: "shoulder_r", parent: 4, pos: [-0.14, 1.42, 0] },
  { name: "upperarm_r", parent: 15, pos: [-0.24, 1.40, 0] },
  { name: "lowerarm_r", parent: 16, pos: [-0.42, 1.18, 0] },
  { name: "hand_r", parent: 17, pos: [-0.54, 0.96, 0] },
  { name: "hand_item_r", parent: 18, pos: [-0.58, 0.92, 0.04] },
  { name: "thumb_r", parent: 18, pos: [-0.55, 0.93, 0.04] },
  { name: "index_r", parent: 18, pos: [-0.58, 0.91, 0.02] },
  { name: "middle_r", parent: 18, pos: [-0.59, 0.90, 0] },
  // Left leg (+X)
  { name: "thigh_l", parent: 1, pos: [0.11, 0.86, 0] },
  { name: "calf_l", parent: 23, pos: [0.11, 0.45, 0] },
  { name: "foot_l", parent: 24, pos: [0.11, 0.08, 0.02] },
  { name: "toe_l", parent: 25, pos: [0.11, 0.02, 0.14] },
  // Right leg (-X)
  { name: "thigh_r", parent: 1, pos: [-0.11, 0.86, 0] },
  { name: "calf_r", parent: 27, pos: [-0.11, 0.45, 0] },
  { name: "foot_r", parent: 28, pos: [-0.11, 0.08, 0.02] },
  { name: "toe_r", parent: 29, pos: [-0.11, 0.02, 0.14] },
  // Face & cape
  { name: "eye_l", parent: 6, pos: [0.04, 1.66, 0.09] },
  { name: "eye_r", parent: 6, pos: [-0.04, 1.66, 0.09] },
  { name: "jaw", parent: 6, pos: [0, 1.56, 0.06] },
  { name: "cape_01", parent: 4, pos: [0, 1.32, -0.14] },
  { name: "cape_02", parent: 34, pos: [0, 0.72, -0.20] },
];

function axisAngleQuat(ax: number, ay: number, az: number, rad: number): [number, number, number, number] {
  const len = Math.hypot(ax, ay, az) || 1;
  const half = rad * 0.5;
  const s = Math.sin(half) / len;
  return [ax * s, ay * s, az * s, Math.cos(half)];
}

/**
 * Builds a genuine multi-joint weighted (`>= 2` bone influences per vertex across `JOINTS_0`/`WEIGHTS_0`),
 * hierarchically rigged (exact inverse-bind matrices), multi-clip TRS animated (`Idle` + `Attack`),
 * and optional morph-target humanoid GLB fixture for rigorous WASM/Draco equivalence testing.
 */
export function buildAnimatedSkinnedHumanoidGlb(opts: AnimatedSkinnedHumanoidOptions = {}): Buffer {
  const radial = Math.max(8, opts.radial ?? 16);
  const rings = Math.max(6, opts.rings ?? 10);
  const includeMorph = opts.includeMorphTarget !== false;
  const layout = opts.layout ?? "sibling-roots";
  const offset = opts.offset ?? [0, 0, 0];
  const uniformScale = opts.scale ?? 1;

  const height = 1.75;
  const radius = 0.24;

  const positions: number[] = [];
  const normals: number[] = [];
  const morphPosDeltas: number[] = [];
  const indices: number[] = [];
  const joints0: number[] = [];
  const weights0: number[] = [];

  // Spine/body joint indices in ANIMATED_HUMANOID_SKELETON:
  // 1=hips, 2=spine, 3=spine1, 4=spine2, 5=neck, 6=head, 8=upperarm_l, 16=upperarm_r, 23=thigh_l, 24=calf_l, 25=foot_l, 27=thigh_r, 28=calf_r, 29=foot_r
  for (let r = 0; r <= rings; r++) {
    const t = r / rings;
    const y = t * height;
    for (let s = 0; s < radial; s++) {
      const a = (2 * Math.PI * s) / radial;
      const nx = Math.cos(a);
      const nz = Math.sin(a);
      const x = nx * radius;
      const z = nz * radius;
      positions.push(x, y, z);
      normals.push(nx, 0, nz);

      // Subtle breathing/chest puff morph delta (non-zero across upper torso & head)
      const morphAmp = y >= 0.9 ? 0.035 * Math.sin(((y - 0.9) / 0.85) * Math.PI) : 0.005;
      morphPosDeltas.push(nx * morphAmp, 0.01 * t, nz * morphAmp);

      // Every vertex receives >= 2 genuine normalized bone influences (sum = 1.0)!
      const isLeft = x >= 0;
      let j0: number, j1: number, j2: number;
      let w0: number, w1: number, w2: number;
      if (y < 0.45) {
        j0 = isLeft ? 25 : 29; // foot
        j1 = isLeft ? 24 : 28; // calf
        j2 = isLeft ? 23 : 27; // thigh
        const u = y / 0.45;
        w0 = (1 - u) * 0.65 + 0.10;
        w1 = u * 0.65 + 0.15;
        w2 = 1 - w0 - w1;
      } else if (y < 0.90) {
        j0 = isLeft ? 24 : 28; // calf
        j1 = isLeft ? 23 : 27; // thigh
        j2 = 1; // hips
        const u = (y - 0.45) / 0.45;
        w0 = (1 - u) * 0.40 + 0.05;
        w1 = 0.50;
        w2 = 1 - w0 - w1;
      } else if (y < 1.25) {
        j0 = 1; // hips
        j1 = 2; // spine
        j2 = 3; // spine1
        const u = (y - 0.90) / 0.35;
        w0 = (1 - u) * 0.45 + 0.10;
        w1 = 0.45;
        w2 = 1 - w0 - w1;
      } else if (y < 1.50) {
        j0 = 3; // spine1
        j1 = 4; // spine2
        j2 = isLeft ? 8 : 16; // upperarm_l / upperarm_r
        const armBlend = Math.abs(nx) * 0.35;
        w2 = Math.max(0.10, armBlend);
        w1 = 0.55;
        w0 = 1 - w1 - w2;
      } else {
        j0 = 4; // spine2
        j1 = 5; // neck
        j2 = 6; // head
        const u = Math.min(1, (y - 1.50) / 0.25);
        w0 = (1 - u) * 0.25 + 0.05;
        w1 = 0.30;
        w2 = 1 - w0 - w1;
      }
      const sum = w0 + w1 + w2;
      joints0.push(j0, j1, j2, 0);
      weights0.push(w0 / sum, w1 / sum, w2 / sum, 0);
    }
  }

  for (let r = 0; r < rings; r++) {
    for (let s = 0; s < radial; s++) {
      const next = (s + 1) % radial;
      const a = r * radial + s;
      const b = r * radial + next;
      const c = (r + 1) * radial + s;
      const d = (r + 1) * radial + next;
      indices.push(a, c, b, b, c, d);
    }
  }

  // Exact column-major inverse bind matrices: IBM[i] = inverse(worldBind[i]).
  // Note: when layout === "nested-wrappers" or offset/scale are set on the outer root wrapper,
  // joints in local space have bind positions at `def.pos`, and mesh local positions match them,
  // so inverse(localBind_from_root) = T(-def.pos)!
  // In glTF, if BOTH mesh and skeleton sit under the same wrapper scale/offset OR sibling wrappers
  // with identical transform T, world[j] = T * bind[j] and skinned = T * bind[j] * inv(bind[j]) * v = T * v!
  const ibm: number[] = [];
  for (const def of ANIMATED_HUMANOID_SKELETON) {
    ibm.push(
      1, 0, 0, 0,
      0, 1, 0, 0,
      0, 0, 1, 0,
      -def.pos[0], -def.pos[1], -def.pos[2], 1,
    );
  }

  const chunks: Buffer[] = [];
  let binOffset = 0;
  const bufferViews: { buffer: number; byteOffset: number; byteLength: number; target?: number }[] = [];
  const accessors: {
    bufferView: number;
    type: string;
    count: number;
    componentType: number;
    min?: number[];
    max?: number[];
  }[] = [];

  const pushView = (raw: Buffer, target?: number): number => {
    const pad = (4 - (binOffset % 4)) % 4;
    if (pad) { chunks.push(Buffer.alloc(pad)); binOffset += pad; }
    const idx = bufferViews.push({ buffer: 0, byteOffset: binOffset, byteLength: raw.length, ...(target ? { target } : {}) }) - 1;
    chunks.push(raw);
    binOffset += raw.length;
    return idx;
  };

  const pushFloatAcc = (
    data: readonly number[],
    type: "SCALAR" | "VEC3" | "VEC4" | "MAT4",
    target?: number,
    includeMinMax = false,
  ): number => {
    const f32 = new Float32Array(data);
    const comps = type === "SCALAR" ? 1 : type === "VEC3" ? 3 : type === "VEC4" ? 4 : 16;
    const count = data.length / comps;
    let min: number[] | undefined;
    let max: number[] | undefined;
    if (includeMinMax && count > 0) {
      min = Array.from({ length: comps }, () => Infinity);
      max = Array.from({ length: comps }, () => -Infinity);
      for (let i = 0; i < count; i++) {
        for (let c = 0; c < comps; c++) {
          const val = f32[i * comps + c]!;
          if (val < min[c]!) min[c] = val;
          if (val > max[c]!) max[c] = val;
        }
      }
    }
    return accessors.push({
      bufferView: pushView(Buffer.from(f32.buffer), target),
      componentType: 5126,
      count,
      type,
      ...(min && max ? { min, max } : {}),
    }) - 1;
  };

  const vertCount = positions.length / 3;
  const posAcc = pushFloatAcc(positions, "VEC3", 34962, true);
  const nrmAcc = pushFloatAcc(normals, "VEC3", 34962, false);
  const idxAcc = accessors.push({
    bufferView: pushView(Buffer.from(new Uint16Array(indices).buffer), 34963),
    componentType: 5123,
    count: indices.length,
    type: "SCALAR",
  }) - 1;
  const jntAcc = accessors.push({
    bufferView: pushView(Buffer.from(new Uint16Array(joints0).buffer), 34962),
    componentType: 5123,
    count: vertCount,
    type: "VEC4",
  }) - 1;
  const wgtAcc = pushFloatAcc(weights0, "VEC4", 34962, false);
  const ibmAcc = pushFloatAcc(ibm, "MAT4");
  const morphPosAcc = includeMorph ? pushFloatAcc(morphPosDeltas, "VEC3", 34962, true) : undefined;

  // Build node graph
  const nodes: Array<Record<string, unknown>> = [];
  const hasRootTransform =
    offset[0] !== 0 || offset[1] !== 0 || offset[2] !== 0 || uniformScale !== 1;
  const rootTransformProps: Record<string, unknown> = {
    ...(offset[0] !== 0 || offset[1] !== 0 || offset[2] !== 0 ? { translation: [...offset] } : {}),
    ...(uniformScale !== 1 ? { scale: [uniformScale, uniformScale, uniformScale] } : {}),
  };

  let meshNodeIndex: number;
  let jointNodeBase: number;
  let sceneNodes: number[];

  if (layout === "nested-wrappers") {
    // 0: MeshOuterWrapper -> 1: HumanoidHero (mesh:0, skin:0)
    // 2: RigOuterWrapper -> 3..38: joint hierarchy
    nodes.push({ name: "MeshOuterWrapper", ...rootTransformProps, children: [1] });
    meshNodeIndex = nodes.push({ name: "HumanoidHero", mesh: 0, skin: 0 }) - 1;
    nodes.push({ name: "RigOuterWrapper", ...rootTransformProps, children: [3] });
    jointNodeBase = 3;
    sceneNodes = [0, 2];
  } else {
    // 0: HumanoidHero (mesh:0, skin:0)
    // 1..36: joint hierarchy (root carries optional offset/scale if set)
    meshNodeIndex = nodes.push({ name: "HumanoidHero", mesh: 0, skin: 0, ...(hasRootTransform ? rootTransformProps : {}) }) - 1;
    jointNodeBase = 1;
    sceneNodes = [0, 1];
  }

  const jointNodeIndices = ANIMATED_HUMANOID_SKELETON.map((_, i) => jointNodeBase + i);
  const childrenByJoint = new Map<number, number[]>();
  ANIMATED_HUMANOID_SKELETON.forEach((def, i) => {
    if (def.parent >= 0) {
      const list = childrenByJoint.get(def.parent);
      if (list) list.push(jointNodeIndices[i]!);
      else childrenByJoint.set(def.parent, [jointNodeIndices[i]!]);
    }
  });

  ANIMATED_HUMANOID_SKELETON.forEach((def, i) => {
    const parentPos = def.parent >= 0 ? ANIMATED_HUMANOID_SKELETON[def.parent]!.pos : [0, 0, 0] as const;
    const tx = Number((def.pos[0] - parentPos[0]).toFixed(5));
    const ty = Number((def.pos[1] - parentPos[1]).toFixed(5));
    const tz = Number((def.pos[2] - parentPos[2]).toFixed(5));
    const children = childrenByJoint.get(i);
    const node: Record<string, unknown> = { name: def.name };
    if (i === 0 && layout === "sibling-roots" && hasRootTransform) {
      if (offset[0] !== 0 || offset[1] !== 0 || offset[2] !== 0) {
        node.translation = [tx + offset[0], ty + offset[1], tz + offset[2]];
      } else if (tx !== 0 || ty !== 0 || tz !== 0) {
        node.translation = [tx, ty, tz];
      }
      if (uniformScale !== 1) node.scale = [uniformScale, uniformScale, uniformScale];
    } else if (tx !== 0 || ty !== 0 || tz !== 0) {
      node.translation = [tx, ty, tz];
    }
    if (children && children.length > 0) node.children = children;
    nodes.push(node);
  });

  // Build >= 2 real TRS AnimationClips ("Idle" + "Attack")
  const jointNode = (jointIdx: number) => jointNodeIndices[jointIdx]!;

  // Clip 1: Idle (1.0s): hips translation bob, spine1 & spine2 & head rotation, optional morph weights track
  const idleTimes = pushFloatAcc([0, 0.5, 1.0], "SCALAR", undefined, true);
  const hipsBaseY = ANIMATED_HUMANOID_SKELETON[1]!.pos[1];
  const idleHipsTrans = pushFloatAcc([0, hipsBaseY, 0, 0, hipsBaseY + 0.025, 0, 0, hipsBaseY, 0], "VEC3");
  const idleSpine2Rot = pushFloatAcc([
    ...axisAngleQuat(1, 0, 0, 0),
    ...axisAngleQuat(1, 0, 0, 0.06),
    ...axisAngleQuat(1, 0, 0, 0),
  ], "VEC4");
  const idleHeadRot = pushFloatAcc([
    ...axisAngleQuat(0, 1, 0, -0.05),
    ...axisAngleQuat(0, 1, 0, 0.05),
    ...axisAngleQuat(0, 1, 0, -0.05),
  ], "VEC4");

  const idleSamplers: Array<Record<string, unknown>> = [
    { input: idleTimes, output: idleHipsTrans, interpolation: "LINEAR" },
    { input: idleTimes, output: idleSpine2Rot, interpolation: "LINEAR" },
    { input: idleTimes, output: idleHeadRot, interpolation: "LINEAR" },
  ];
  const idleChannels: Array<Record<string, unknown>> = [
    { sampler: 0, target: { node: jointNode(1), path: "translation" } },
    { sampler: 1, target: { node: jointNode(4), path: "rotation" } },
    { sampler: 2, target: { node: jointNode(6), path: "rotation" } },
  ];
  if (includeMorph) {
    const idleMorphWeights = pushFloatAcc([0.15, 0.85, 0.15], "SCALAR");
    idleSamplers.push({ input: idleTimes, output: idleMorphWeights, interpolation: "LINEAR" });
    idleChannels.push({ sampler: 3, target: { node: meshNodeIndex, path: "weights" } });
  }

  // Clip 2: Attack (0.6s): spine2 twist, upperarm_r swing, lowerarm_r bend, hand_r STEP scale punch
  const atkTimes = pushFloatAcc([0, 0.18, 0.36, 0.6], "SCALAR", undefined, true);
  const atkSpine2Rot = pushFloatAcc([
    ...axisAngleQuat(0, 1, 0, 0),
    ...axisAngleQuat(0, 1, 0, -0.45),
    ...axisAngleQuat(0, 1, 0, 0.65),
    ...axisAngleQuat(0, 1, 0, 0),
  ], "VEC4");
  const atkArmRRot = pushFloatAcc([
    ...axisAngleQuat(1, 0, 0, 0),
    ...axisAngleQuat(1, 0, 0, -0.8),
    ...axisAngleQuat(1, 0, 0, 1.25),
    ...axisAngleQuat(1, 0, 0, 0),
  ], "VEC4");
  const atkForearmRRot = pushFloatAcc([
    ...axisAngleQuat(1, 0, 0, 0.2),
    ...axisAngleQuat(1, 0, 0, 0.9),
    ...axisAngleQuat(1, 0, 0, 0.15),
    ...axisAngleQuat(1, 0, 0, 0.2),
  ], "VEC4");
  const atkHandScale = pushFloatAcc([
    1, 1, 1,
    1.05, 1.05, 1.05,
    1.15, 1.15, 1.15,
    1, 1, 1,
  ], "VEC3");

  const animations = [
    { name: "Idle", samplers: idleSamplers, channels: idleChannels },
    {
      name: "Attack",
      samplers: [
        { input: atkTimes, output: atkSpine2Rot, interpolation: "LINEAR" },
        { input: atkTimes, output: atkArmRRot, interpolation: "LINEAR" },
        { input: atkTimes, output: atkForearmRRot, interpolation: "LINEAR" },
        { input: atkTimes, output: atkHandScale, interpolation: "STEP" },
      ],
      channels: [
        { sampler: 0, target: { node: jointNode(4), path: "rotation" } },
        { sampler: 1, target: { node: jointNode(16), path: "rotation" } },
        { sampler: 2, target: { node: jointNode(17), path: "rotation" } },
        { sampler: 3, target: { node: jointNode(18), path: "scale" } },
      ],
    },
  ];

  const binPad = (4 - (binOffset % 4)) % 4;
  if (binPad) { chunks.push(Buffer.alloc(binPad)); binOffset += binPad; }
  const bin = Buffer.concat(chunks);

  const primitive: Record<string, unknown> = {
    attributes: {
      POSITION: posAcc,
      NORMAL: nrmAcc,
      JOINTS_0: jntAcc,
      WEIGHTS_0: wgtAcc,
    },
    indices: idxAcc,
    ...(includeMorph && morphPosAcc !== undefined ? { targets: [{ POSITION: morphPosAcc }] } : {}),
  };

  const doc = {
    asset: { version: "2.0" },
    scene: 0,
    scenes: [{ nodes: sceneNodes }],
    nodes,
    meshes: [{
      name: "HumanoidHero",
      primitives: [primitive],
      ...(includeMorph ? { weights: [0.25] } : {}),
    }],
    skins: [{
      name: "HumanoidRig",
      skeleton: jointNodeIndices[0],
      joints: jointNodeIndices,
      inverseBindMatrices: ibmAcc,
    }],
    animations,
    buffers: [{ byteLength: bin.length }],
    bufferViews,
    accessors,
  };

  const jsonRaw = Buffer.from(JSON.stringify(doc), "utf8");
  const json = Buffer.concat([jsonRaw, Buffer.alloc((4 - (jsonRaw.length % 4)) % 4, 0x20)]);
  const header = Buffer.alloc(20);
  header.write("glTF", 0, "ascii");
  header.writeUInt32LE(2, 4);
  header.writeUInt32LE(28 + json.length + bin.length, 8);
  header.writeUInt32LE(json.length, 12);
  header.writeUInt32LE(0x4e4f534a, 16);
  const binHeader = Buffer.alloc(8);
  binHeader.writeUInt32LE(bin.length, 0);
  binHeader.writeUInt32LE(0x004e4942, 4);
  return Buffer.concat([header, json, binHeader, bin]);
}

export interface Voxa52BoneFixtureOptions {
  /** Swap Side A (-X) and Side B (+X) bind coordinates while keeping +Z facing. */
  mirrorSides?: boolean;
  /** Rotate whole Armature 180deg around Y so character faces -Z. */
  rotateArmature180Y?: boolean;
  /** Reparent `bone_6` under `bone_0` instead of `bone_3` to test fail-closed topology validation. */
  corruptParentEdge?: boolean;
  /** Include playable animations (`idle` and `drive`). Default true. */
  includeAnimations?: boolean;
  /** Horizontal Z drift in meters over the `drive` clip (e.g. 2.94). Default 0. */
  horizontalDriftMeters?: number;
  /** Horizontal X drift in meters over the `drive` clip. Default 0. */
  horizontalDriftXMeters?: number;
  /** Include coincident UV + TANGENT seam vertices to exercise Draco equivalence correspondence. */
  includeUvTangentSeams?: boolean;
  /** Rest horizontal XZ offset on `bone_0` (default `[0.002, -0.004]`). */
  rootRestXZ?: readonly [number, number];
}

/**
 * Builds a deterministic Voxa3D-style 52-bone (`bone_0..bone_51`) skinned humanoid GLB
 * with exact Voxa3D parent-child hierarchy, realistic T-pose coordinates (+Y up, +Z forward),
 * normalized multi-joint skinning weights, optional UV/tangent seam vertices, and optional clips.
 */
export function buildVoxa52BoneHumanoidGlb(opts: Voxa52BoneFixtureOptions = {}): Buffer {
  const sideSign = opts.mirrorSides ? -1 : 1;
  const [restX, restZ] = opts.rootRestXZ ?? [0.002, -0.004];
  const worldPos: Array<[number, number, number]> = new Array(52);

  // Spine / Head: 0..5
  worldPos[0] = [restX, 0.92, restZ];
  worldPos[1] = [restX, 1.05, restZ];
  worldPos[2] = [restX, 1.20, restZ];
  worldPos[3] = [restX, 1.36, restZ];
  worldPos[4] = [restX, 1.50, restZ];
  worldPos[5] = [restX, 1.64, restZ + 0.01];

  const fillArm = (base: number, sx: number) => {
    worldPos[base] = [restX + sx * 0.09, 1.42, restZ]; // shoulder
    worldPos[base + 1] = [restX + sx * 0.19, 1.40, restZ]; // upperarm
    worldPos[base + 2] = [restX + sx * 0.44, 1.38, restZ]; // lowerarm
    worldPos[base + 3] = [restX + sx * 0.68, 1.36, restZ + 0.01]; // hand
    for (let f = 0; f < 5; f++) {
      const fBase = base + 4 + f * 3;
      const fz = restZ + 0.03 - f * 0.014;
      worldPos[fBase] = [restX + sx * 0.72, 1.36, fz];
      worldPos[fBase + 1] = [restX + sx * 0.75, 1.355, fz];
      worldPos[fBase + 2] = [restX + sx * 0.78, 1.35, fz];
    }
  };
  fillArm(6, sideSign);
  fillArm(25, -sideSign);

  const fillLeg = (base: number, sx: number) => {
    worldPos[base] = [restX + sx * 0.11, 0.88, restZ]; // upleg
    worldPos[base + 1] = [restX + sx * 0.11, 0.48, restZ]; // leg
    worldPos[base + 2] = [restX + sx * 0.11, 0.08, restZ - 0.02]; // foot
    worldPos[base + 3] = [restX + sx * 0.11, 0.02, restZ + 0.12]; // toe (+Z forward!)
  };
  fillLeg(44, sideSign);
  fillLeg(48, -sideSign);

  const parents = [...VOXA_HUMANOID_52_EXPECTED_PARENT];
  if (opts.corruptParentEdge) {
    parents[6] = 0;
  }

  // Build skinned cylinder mesh (1.75m tall) with optional coincident UV/tangent seam vertices
  const radial = 14;
  const rings = 10;
  const height = 1.75;
  const radius = 0.20;
  const positions: number[] = [];
  const normals: number[] = [];
  const uvs: number[] = [];
  const tangents: number[] = [];
  const joints0: number[] = [];
  const weights0: number[] = [];
  const indices: number[] = [];

  const cols = opts.includeUvTangentSeams ? radial + 1 : radial;
  for (let r = 0; r <= rings; r++) {
    const t = r / rings;
    const y = t * height;
    for (let s = 0; s < cols; s++) {
      const a = (2 * Math.PI * (s % radial)) / radial;
      const nx = Math.cos(a);
      const nz = Math.sin(a);
      positions.push(restX + nx * radius, y, restZ + nz * radius);
      normals.push(nx, 0, nz);
      // At s === radial (coincident seam vertex), slightly different UV & tangent just like real Voxa3D meshes!
      const u = opts.includeUvTangentSeams && s === radial ? 0.00025 : s / radial;
      uvs.push(u, t);
      const tx = -nz + (opts.includeUvTangentSeams && s === radial ? 0.0004 : 0);
      const tz = nx;
      const tLen = Math.hypot(tx, tz) || 1;
      tangents.push(tx / tLen, 0, tz / tLen, 1);

      const isSideA = nx * sideSign >= 0;
      let j0: number, j1: number;
      if (y < 0.45) {
        j0 = isSideA ? 46 : 50;
        j1 = isSideA ? 45 : 49;
      } else if (y < 0.90) {
        j0 = isSideA ? 44 : 48;
        j1 = 0;
      } else if (y < 1.35) {
        j0 = 2;
        j1 = 3;
      } else if (y < 1.52) {
        j0 = 3;
        j1 = isSideA ? 7 : 26;
      } else {
        j0 = 4;
        j1 = 5;
      }
      joints0.push(j0, j1, 0, 0);
      weights0.push(0.65, 0.35, 0, 0);
    }
  }
  for (let r = 0; r < rings; r++) {
    for (let s = 0; s < radial; s++) {
      const next = opts.includeUvTangentSeams ? s + 1 : (s + 1) % radial;
      const a = r * cols + s;
      const b = r * cols + next;
      const c = (r + 1) * cols + s;
      const d = (r + 1) * cols + next;
      indices.push(a, c, b, b, c, d);
    }
  }

  const ibm: number[] = [];
  for (let i = 0; i < 52; i++) {
    const [bx, by, bz] = worldPos[i]!;
    ibm.push(1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, -bx, -by, -bz, 1);
  }

  const chunks: Buffer[] = [];
  let binOffset = 0;
  const bufferViews: Array<{ buffer: number; byteOffset: number; byteLength: number; target?: number }> = [];
  const accessors: Array<Record<string, unknown>> = [];

  const pushView = (raw: Buffer, target?: number) => {
    const pad = (4 - (binOffset % 4)) % 4;
    if (pad) { chunks.push(Buffer.alloc(pad)); binOffset += pad; }
    const bv = bufferViews.push({ buffer: 0, byteOffset: binOffset, byteLength: raw.length, ...(target ? { target } : {}) }) - 1;
    chunks.push(raw);
    binOffset += raw.length;
    return bv;
  };
  const pushFloatAcc = (values: number[], type: "SCALAR" | "VEC2" | "VEC3" | "VEC4" | "MAT4", target?: number, withBounds = false) => {
    const comp = type === "SCALAR" ? 1 : type === "VEC2" ? 2 : type === "VEC3" ? 3 : type === "VEC4" ? 4 : 16;
    const count = values.length / comp;
    const acc: Record<string, unknown> = {
      bufferView: pushView(Buffer.from(new Float32Array(values).buffer), target),
      componentType: 5126,
      count,
      type,
    };
    if (withBounds) {
      const min = new Array<number>(comp).fill(Infinity);
      const max = new Array<number>(comp).fill(-Infinity);
      for (let i = 0; i < count; i++) {
        for (let k = 0; k < comp; k++) {
          const v = values[i * comp + k]!;
          if (v < min[k]!) min[k] = v;
          if (v > max[k]!) max[k] = v;
        }
      }
      acc.min = min;
      acc.max = max;
    }
    return accessors.push(acc) - 1;
  };

  const posAcc = pushFloatAcc(positions, "VEC3", 34962, true);
  const nrmAcc = pushFloatAcc(normals, "VEC3", 34962);
  const uvAcc = opts.includeUvTangentSeams ? pushFloatAcc(uvs, "VEC2", 34962) : undefined;
  const tanAcc = opts.includeUvTangentSeams ? pushFloatAcc(tangents, "VEC4", 34962) : undefined;
  const idxAcc = accessors.push({
    bufferView: pushView(Buffer.from(new Uint16Array(indices).buffer), 34963),
    componentType: 5123,
    count: indices.length,
    type: "SCALAR",
  }) - 1;
  const jntAcc = accessors.push({
    bufferView: pushView(Buffer.from(new Uint16Array(joints0).buffer), 34962),
    componentType: 5123,
    count: positions.length / 3,
    type: "VEC4",
  }) - 1;
  const wgtAcc = pushFloatAcc(weights0, "VEC4", 34962);
  const ibmAcc = pushFloatAcc(ibm, "MAT4");

  // Node layout: 0 = Armature, 1 = mesh.001, 2..53 = bone_0..bone_51
  const jointNodeIndices = Array.from({ length: 52 }, (_, i) => i + 2);
  const childrenByBone = Array.from({ length: 52 }, () => [] as number[]);
  for (let b = 0; b < 52; b++) {
    const p = parents[b]!;
    if (p >= 0) childrenByBone[p]!.push(jointNodeIndices[b]!);
  }

  const armatureNode: Record<string, unknown> = {
    name: "Armature",
    children: [1, jointNodeIndices[0]!],
    ...(opts.rotateArmature180Y ? { rotation: [0, 1, 0, 0] } : {}),
  };
  const nodes: Array<Record<string, unknown>> = [
    armatureNode,
    { name: "mesh.001", mesh: 0, skin: 0 },
  ];
  for (let b = 0; b < 52; b++) {
    const p = parents[b]!;
    const pos = worldPos[b]!;
    const parentPos = p >= 0 ? worldPos[p]! : [0, 0, 0];
    const tx = pos[0] - parentPos[0]!;
    const ty = pos[1] - parentPos[1]!;
    const tz = pos[2] - parentPos[2]!;
    const node: Record<string, unknown> = { name: `bone_${b}` };
    if (tx !== 0 || ty !== 0 || tz !== 0) node.translation = [tx, ty, tz];
    if (childrenByBone[b]!.length > 0) node.children = childrenByBone[b]!;
    nodes.push(node);
  }

  const animations: Array<Record<string, unknown>> = [];
  if (opts.includeAnimations !== false) {
    const driftZ = opts.horizontalDriftMeters ?? 0;
    const driftX = opts.horizontalDriftXMeters ?? 0;
    const times = pushFloatAcc([0, 1.0, 2.0], "SCALAR", undefined, true);
    const driveRootTrans = pushFloatAcc([
      restX, 0.92, restZ,
      restX + driftX * 0.5, 0.84, restZ + driftZ * 0.5,
      restX + driftX, 0.96, restZ + driftZ,
    ], "VEC3", undefined, true);
    const driveArmRot = pushFloatAcc([
      ...axisAngleQuat(1, 0, 0, 0),
      ...axisAngleQuat(1, 0, 0, -0.65),
      ...axisAngleQuat(1, 0, 0, -0.25),
    ], "VEC4");
    const idleRootTrans = pushFloatAcc([
      restX, 0.92, restZ,
      restX, 0.94, restZ,
      restX, 0.92, restZ,
    ], "VEC3", undefined, true);
    const idleHeadRot = pushFloatAcc([
      ...axisAngleQuat(0, 1, 0, -0.08),
      ...axisAngleQuat(0, 1, 0, 0.08),
      ...axisAngleQuat(0, 1, 0, -0.08),
    ], "VEC4");

    animations.push(
      {
        name: "drive",
        samplers: [
          { input: times, output: driveRootTrans, interpolation: "LINEAR" },
          { input: times, output: driveArmRot, interpolation: "LINEAR" },
        ],
        channels: [
          { sampler: 0, target: { node: jointNodeIndices[0]!, path: "translation" } },
          { sampler: 1, target: { node: jointNodeIndices[7]!, path: "rotation" } },
        ],
      },
      {
        name: "idle",
        samplers: [
          { input: times, output: idleRootTrans, interpolation: "LINEAR" },
          { input: times, output: idleHeadRot, interpolation: "LINEAR" },
        ],
        channels: [
          { sampler: 0, target: { node: jointNodeIndices[0]!, path: "translation" } },
          { sampler: 1, target: { node: jointNodeIndices[5]!, path: "rotation" } },
        ],
      },
    );
  }

  const binPad = (4 - (binOffset % 4)) % 4;
  if (binPad) { chunks.push(Buffer.alloc(binPad)); binOffset += binPad; }
  const bin = Buffer.concat(chunks);

  const attributes: Record<string, number> = {
    POSITION: posAcc,
    NORMAL: nrmAcc,
    ...(uvAcc !== undefined ? { TEXCOORD_0: uvAcc } : {}),
    ...(tanAcc !== undefined ? { TANGENT: tanAcc } : {}),
    JOINTS_0: jntAcc,
    WEIGHTS_0: wgtAcc,
  };

  const doc = {
    asset: { version: "2.0" },
    scene: 0,
    scenes: [{ name: "Scene", nodes: [0] }],
    nodes,
    meshes: [{ name: "VoxaDriverMesh", primitives: [{ attributes, indices: idxAcc }] }],
    skins: [{ name: "VoxaSkin52", joints: jointNodeIndices, inverseBindMatrices: ibmAcc }],
    ...(animations.length > 0 ? { animations } : {}),
    buffers: [{ byteLength: bin.length }],
    bufferViews,
    accessors,
  };

  const jsonRaw = Buffer.from(JSON.stringify(doc), "utf8");
  const json = Buffer.concat([jsonRaw, Buffer.alloc((4 - (jsonRaw.length % 4)) % 4, 0x20)]);
  const header = Buffer.alloc(20);
  header.write("glTF", 0, "ascii");
  header.writeUInt32LE(2, 4);
  header.writeUInt32LE(28 + json.length + bin.length, 8);
  header.writeUInt32LE(json.length, 12);
  header.writeUInt32LE(0x4e4f534a, 16);
  const binHeader = Buffer.alloc(8);
  binHeader.writeUInt32LE(bin.length, 0);
  binHeader.writeUInt32LE(0x004e4942, 4);
  return Buffer.concat([header, json, binHeader, bin]);
}
