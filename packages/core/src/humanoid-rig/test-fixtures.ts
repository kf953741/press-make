/**
 * Deterministic procedural static humanoid GLB fixture generator for adversarial auto-rigging tests.
 * Supports configurable triangle budgets (1k..100k+), A-pose/T-pose, UV seams, mirrored transforms,
 * open shells, double-wall shells, detached helmet/cloak/sword, fused hands-to-thighs, fused weapon,
 * asymmetric arms, rotated orientations, zero-area faces, huge skinny triangles, and Draco encoding.
 */

import { Document, Logger, NodeIO } from "@gltf-transform/core";
import { ALL_EXTENSIONS } from "@gltf-transform/extensions";
import { draco } from "@gltf-transform/functions";
import { getDracoDecoderModule, getDracoEncoderModule } from "../glb.js";

export interface StaticHumanoidFixtureOptions {
  /** Choose a supported stance or a geometry variant for rejection tests. Defaults to A-pose. */
  readonly variant?:
    | "a-pose"
    | "t-pose"
    | "low-armpit-a-pose"
    | "wide-stance-t-pose"
    | "fused-forearms"
    | "t-pose-fused-props"
    | "fused-hands"
    | "fused-weapon"
    | "fused-legs"
    | "asymmetric";
  /** Approximate target triangle count (e.g. 2000, 50000, 100000). */
  readonly targetTriangles?: number;
  /** Add UV seam duplicated vertices along vertical midline of torso & limbs. */
  readonly uvSeams?: boolean;
  /** Apply negative-scale reflection transform on mesh node (`scale: [-1, 1, 1]`). */
  readonly mirroredTransform?: boolean;
  /** Rotate mesh node by given yaw in degrees around +Y (e.g. 90 for sideways orientation test). */
  readonly yawDeg?: number;
  /** Omit top/bottom cylinder caps to produce open shells. */
  readonly openShell?: boolean;
  /** Duplicate an inner offset wall to create a double-wall shell. */
  readonly doubleWall?: boolean;
  /** Attach detached helmet (rigid-small), rear cloak (draped-cloth), and right-hand sword (detached-weapon). */
  readonly includeDetachedPieces?: boolean;
  /** Add a disconnected plate whose bounds straddle the arm-to-torso gap. */
  readonly includeGapPlate?: boolean;
  /** Include explicit zero-area degenerate triangles. */
  readonly includeZeroAreaFaces?: boolean;
  /** Include a giant skinny triangle spanning huge voxel AABB. */
  readonly includeHugeSkinnyTriangle?: boolean;
  /** Include a second scene in the GLB. */
  readonly multiScene?: boolean;
  /** Share one mesh across two translated nodes. */
  readonly instancedMirror?: boolean;
  /** Encode output with Draco compression. */
  readonly dracoCompress?: boolean;
  /** Optional raw height multiplier (default 1.75 m). */
  readonly heightMeters?: number;
  /** Optional non-identity root offset `[x, y, z]`. */
  readonly rootOffset?: readonly [number, number, number];
}

interface MeshBuilder {
  positions: number[];
  normals: number[];
  uvs: number[];
  tangents: number[];
  indices: number[];
}

function addCapsuleSegment(
  mb: MeshBuilder,
  ax: number, ay: number, az: number,
  bx: number, by: number, bz: number,
  rA: number, rB: number,
  radialSegs: number,
  heightSegs: number,
  opts: { openEnds?: boolean; uvSeam?: boolean; scaleInner?: number },
): void {
  const dx = bx - ax, dy = by - ay, dz = bz - az;
  const len = Math.hypot(dx, dy, dz) || 1;
  const ux = dx / len, uy = dy / len, uz = dz / len;
  // Build orthonormal basis (t1, t2) perpendicular to u
  let rx = 0, ry = 0, rz = 1;
  if (Math.abs(uz) > 0.9) { rx = 1; ry = 0; rz = 0; }
  // t1 = normalize(cross(r, u))
  let t1x = ry * uz - rz * uy;
  let t1y = rz * ux - rx * uz;
  let t1z = rx * uy - ry * ux;
  const t1Len = Math.hypot(t1x, t1y, t1z) || 1;
  t1x /= t1Len; t1y /= t1Len; t1z /= t1Len;
  // t2 = cross(u, t1)
  const t2x = uy * t1z - uz * t1y;
  const t2y = uz * t1x - ux * t1z;
  const t2z = ux * t1y - uy * t1x;

  const rings = Math.max(2, heightSegs);
  const cols = Math.max(6, radialSegs);
  const seamCols = opts.uvSeam ? cols + 1 : cols;
  const baseVert = mb.positions.length / 3;
  const wallScale = opts.scaleInner ?? 1;

  for (let r = 0; r <= rings; r++) {
    const v = r / rings;
    // Slight tapered rounding at tips if closed
    const capTaper = !opts.openEnds && (r === 0 || r === rings) ? 0.12 : 1.0;
    const rad = (rA + (rB - rA) * v) * capTaper * wallScale;
    const cx = ax + dx * v;
    const cy = ay + dy * v;
    const cz = az + dz * v;
    for (let c = 0; c < seamCols; c++) {
      const ang = (c % cols) * ((2 * Math.PI) / cols);
      const ca = Math.cos(ang);
      const sa = Math.sin(ang);
      const nx = t1x * ca + t2x * sa;
      const ny = t1y * ca + t2y * sa;
      const nz = t1z * ca + t2z * sa;
      mb.positions.push(cx + nx * rad, cy + ny * rad, cz + nz * rad);
      const nSign = wallScale < 1 ? -1 : 1;
      mb.normals.push(nx * nSign, ny * nSign, nz * nSign);
      mb.uvs.push(c / cols, v);
      // Tangent perpendicular to normal along circumference
      const tx = -t1x * sa + t2x * ca;
      const ty = -t1y * sa + t2y * ca;
      const tz = -t1z * sa + t2z * ca;
      mb.tangents.push(tx, ty, tz, 1);
    }
  }

  for (let r = 0; r < rings; r++) {
    for (let c = 0; c < cols; c++) {
      const cNext = opts.uvSeam ? c + 1 : (c + 1) % cols;
      const i00 = baseVert + r * seamCols + c;
      const i01 = baseVert + r * seamCols + cNext;
      const i10 = baseVert + (r + 1) * seamCols + c;
      const i11 = baseVert + (r + 1) * seamCols + cNext;
      if (wallScale < 1) {
        mb.indices.push(i00, i01, i10, i01, i11, i10);
      } else {
        mb.indices.push(i00, i10, i01, i01, i10, i11);
      }
    }
  }
}

function addBoxMesh(
  mb: MeshBuilder,
  x0: number, y0: number, z0: number,
  x1: number, y1: number, z1: number,
  subdiv = 1,
): void {
  const pushQuad = (
    p0: [number, number, number], p1: [number, number, number],
    p2: [number, number, number], p3: [number, number, number],
    n: [number, number, number],
  ) => {
    const s = Math.max(1, subdiv);
    const base = mb.positions.length / 3;
    for (let iy = 0; iy <= s; iy++) {
      const fy = iy / s;
      for (let ix = 0; ix <= s; ix++) {
        const fx = ix / s;
        const x = (1 - fx) * (1 - fy) * p0[0] + fx * (1 - fy) * p1[0] + fx * fy * p2[0] + (1 - fx) * fy * p3[0];
        const y = (1 - fx) * (1 - fy) * p0[1] + fx * (1 - fy) * p1[1] + fx * fy * p2[1] + (1 - fx) * fy * p3[1];
        const z = (1 - fx) * (1 - fy) * p0[2] + fx * (1 - fy) * p1[2] + fx * fy * p2[2] + (1 - fx) * fy * p3[2];
        mb.positions.push(x, y, z);
        mb.normals.push(n[0], n[1], n[2]);
        mb.uvs.push(fx, fy);
        mb.tangents.push(1, 0, 0, 1);
      }
    }
    const stride = s + 1;
    for (let iy = 0; iy < s; iy++) {
      for (let ix = 0; ix < s; ix++) {
        const a = base + iy * stride + ix;
        const b = a + 1;
        const c = a + stride;
        const d = c + 1;
        mb.indices.push(a, b, d, a, d, c);
      }
    }
  };
  pushQuad([x0, y0, z1], [x1, y0, z1], [x1, y1, z1], [x0, y1, z1], [0, 0, 1]);
  pushQuad([x1, y0, z0], [x0, y0, z0], [x0, y1, z0], [x1, y1, z0], [0, 0, -1]);
  pushQuad([x0, y0, z0], [x0, y0, z1], [x0, y1, z1], [x0, y1, z0], [-1, 0, 0]);
  pushQuad([x1, y0, z1], [x1, y0, z0], [x1, y1, z0], [x1, y1, z1], [1, 0, 0]);
  pushQuad([x0, y1, z1], [x1, y1, z1], [x1, y1, z0], [x0, y1, z0], [0, 1, 0]);
  pushQuad([x0, y0, z0], [x1, y0, z0], [x1, y0, z1], [x0, y0, z1], [0, -1, 0]);
}

/**
 * Generate a realistic static humanoid GLB (clean A-pose, T-pose, or adversarial variant)
 * with exact scalable triangle count up to 100k+.
 */
export async function buildStaticHumanoidGlb(opts: StaticHumanoidFixtureOptions = {}): Promise<Buffer> {
  const variant = opts.variant ?? "a-pose";
  const lowArmpit = variant === "low-armpit-a-pose" || variant === "fused-forearms";
  const wideStance = variant === "wide-stance-t-pose" || variant === "t-pose-fused-props";
  const H = opts.heightMeters ?? 1.75;
  const targetTris = Math.max(400, opts.targetTriangles ?? 2_400);
  // 14 capsule segments in the humanoid body; each produces `2 * radial * heightSegs` tris.
  const trisPerPart = targetTris / (opts.doubleWall ? 28 : 14);
  const radial = Math.max(8, Math.min(96, Math.round(Math.sqrt(trisPerPart * 0.7))));
  const heightSegs = Math.max(4, Math.min(120, Math.round(trisPerPart / (2 * radial))));

  const mb: MeshBuilder = { positions: [], normals: [], uvs: [], tangents: [], indices: [] };
  const sOpts = { openEnds: opts.openShell === true, uvSeam: opts.uvSeams === true };

  const addPart = (
    ax: number, ay: number, az: number,
    bx: number, by: number, bz: number,
    rA: number, rB: number,
  ) => {
    addCapsuleSegment(mb, ax * H, ay * H, az * H, bx * H, by * H, bz * H, rA * H, rB * H, radial, heightSegs, sOpts);
    if (opts.doubleWall) {
      addCapsuleSegment(mb, ax * H, ay * H, az * H, bx * H, by * H, bz * H, rA * H, rB * H, radial, heightSegs, {
        ...sOpts,
        scaleInner: 0.78,
      });
    }
  };

  // Pelvis & torso & neck & head (core midline)
  addPart(0, 0.48, 0, 0, 0.64, 0, 0.115, 0.105); // pelvis -> waist
  addPart(0, 0.62, 0, 0, 0.80, 0, 0.11, 0.13);   // waist -> chest
  addPart(0, 0.79, 0, 0, 0.855, 0, 0.055, 0.045); // neck
  addPart(0, 0.855, 0, 0, 1.0, 0, 0.075, 0.085); // head

  // Legs
  if (variant === "fused-legs") {
    // Solid fused skirt/pillar legs with ZERO inter-leg air channel
    addPart(0, 0.0, 0, 0, 0.50, 0, 0.14, 0.13);
    addPart(0, 0.0, 0, 0, 0.25, 0, 0.15, 0.14);
    addPart(0.05, 0.0, 0, 0.05, 0.48, 0, 0.09, 0.10);
    addPart(-0.05, 0.0, 0, -0.05, 0.48, 0, 0.09, 0.10);
  } else if (wideStance || lowArmpit) {
    // Straight-legged wide stance (ankles at ±0.19 H, virtually zero rest knee slack!)
    addPart(0.10, 0.49, 0, 0.145, 0.27, 0, 0.062, 0.050);   // left thigh
    addPart(0.145, 0.27, 0, 0.19, 0.04, 0, 0.048, 0.038);   // left calf
    addPart(0.19, 0.03, -0.01, 0.19, 0.03, 0.09, 0.034, 0.030); // left foot
    addPart(-0.10, 0.49, 0, -0.145, 0.27, 0, 0.062, 0.050); // right thigh
    addPart(-0.145, 0.27, 0, -0.19, 0.04, 0, 0.048, 0.038); // right calf
    addPart(-0.19, 0.03, -0.01, -0.19, 0.03, 0.09, 0.034, 0.030); // right foot
  } else {
    // Cleanly separated standing legs (foot separation ~0.22 H)
    addPart(0.095, 0.49, 0, 0.105, 0.27, 0, 0.068, 0.055);  // left thigh
    addPart(0.105, 0.27, 0, 0.11, 0.04, 0, 0.052, 0.040);   // left calf
    addPart(0.11, 0.03, -0.01, 0.11, 0.03, 0.09, 0.035, 0.032); // left foot
    addPart(-0.095, 0.49, 0, -0.105, 0.27, 0, 0.068, 0.055); // right thigh
    addPart(-0.105, 0.27, 0, -0.11, 0.04, 0, 0.052, 0.040);  // right calf
    addPart(-0.11, 0.03, -0.01, -0.11, 0.03, 0.09, 0.035, 0.032); // right foot
  }

  // Arms according to variant
  if (variant === "t-pose" || wideStance) {
    // Symmetric T-pose (~5° below horizontal)
    addPart(0.12, 0.785, 0, 0.29, 0.775, 0, 0.050, 0.042);  // left upperarm
    addPart(0.29, 0.775, 0, 0.46, 0.76, 0, 0.040, 0.034);   // left forearm+hand
    addPart(-0.12, 0.785, 0, -0.29, 0.775, 0, 0.050, 0.042); // right upperarm
    addPart(-0.29, 0.775, 0, -0.46, 0.76, 0, 0.040, 0.034);  // right forearm+hand
    if (variant === "t-pose-fused-props") {
      addPart(0.41, 0.758, 0, 0.425, 0.48, 0, 0.039, 0.032);
      addPart(-0.41, 0.758, 0, -0.425, 0.48, 0, 0.039, 0.032);
    }
  } else if (lowArmpit) {
    // Broad shoulder armor / low-armpit A-pose (~65° below horizontal, armpit separates near 0.66 H,
    // hands descend cleanly outside thighs to 0.43 H with crisp air gap — reproduces real Voxa3D A-pose!)
    addPart(0, 0.67, 0, 0, 0.79, 0, 0.145, 0.155);          // broad chest/pauldron upper torso
    addPart(0.125, 0.78, 0, 0.20, 0.62, -0.01, 0.056, 0.044); // left upperarm
    addPart(0.20, 0.62, -0.01, 0.27, 0.44, 0.03, 0.042, 0.034); // left forearm+hand
    addPart(-0.125, 0.78, 0, -0.20, 0.62, -0.01, 0.056, 0.044); // right upperarm
    addPart(-0.20, 0.62, -0.01, -0.27, 0.44, 0.03, 0.042, 0.034); // right forearm+hand
    if (variant === "fused-forearms") {
      // Bridge elbows to the torso while leaving both wrists and fingertips visibly separate.
      addBoxMesh(mb, 0.05 * H, 0.58 * H, -0.035 * H, 0.235 * H, 0.64 * H, 0.035 * H, 2);
      addBoxMesh(mb, -0.235 * H, 0.58 * H, -0.035 * H, -0.05 * H, 0.64 * H, 0.035 * H, 2);
    }
  } else if (variant === "fused-hands") {
    // Apparent A-pose upper arms, but forearms bend inward so hands FUSE solidly into thighs!
    addPart(0.12, 0.78, 0, 0.23, 0.63, 0, 0.050, 0.042);
    addPart(0.23, 0.63, 0, 0.11, 0.44, 0, 0.044, 0.046);    // hand fused into left thigh!
    addPart(-0.12, 0.78, 0, -0.23, 0.63, 0, 0.050, 0.042);
    addPart(-0.23, 0.63, 0, -0.11, 0.44, 0, 0.044, 0.046);  // hand fused into right thigh!
  } else if (variant === "fused-weapon") {
    // A-pose arms, PLUS a long sword fused directly from right wrist all the way down past ankle!
    addPart(0.12, 0.78, 0, 0.26, 0.65, 0, 0.048, 0.040);
    addPart(0.26, 0.65, 0, 0.39, 0.52, 0, 0.038, 0.032);
    addPart(-0.12, 0.78, 0, -0.26, 0.65, 0, 0.048, 0.040);
    addPart(-0.26, 0.65, 0, -0.39, 0.52, 0, 0.038, 0.032);
    addPart(-0.39, 0.52, 0, -0.46, 0.06, 0, 0.028, 0.022);  // fused sword blade reaching ground!
  } else if (variant === "asymmetric") {
    // Left arm normal A-pose, right arm severely shortened stub (>45% shorter)
    addPart(0.12, 0.78, 0, 0.26, 0.65, 0, 0.048, 0.040);
    addPart(0.26, 0.65, 0, 0.40, 0.52, 0, 0.038, 0.032);
    addPart(-0.12, 0.78, 0, -0.20, 0.70, 0, 0.048, 0.040);
    addPart(-0.20, 0.70, 0, -0.22, 0.68, 0, 0.038, 0.032);
  } else {
    // Clean symmetric A-pose (~39° below horizontal, clear arm-torso & inter-leg gaps)
    addPart(0.12, 0.78, 0, 0.26, 0.65, 0, 0.048, 0.040);   // left upperarm
    addPart(0.26, 0.65, 0, 0.39, 0.52, 0, 0.038, 0.032);   // left forearm+hand
    addPart(-0.12, 0.78, 0, -0.26, 0.65, 0, 0.048, 0.040); // right upperarm
    addPart(-0.26, 0.65, 0, -0.39, 0.52, 0, 0.038, 0.032); // right forearm+hand
  }

  // Optional detached pieces (helmet + rear cloak + detached right-hand sword)
  if (opts.includeDetachedPieces) {
    // Detached helmet crown sitting cleanly above head with positive air gap (0.014 H)
    addBoxMesh(mb, -0.085 * H, 1.014 * H, -0.085 * H, 0.085 * H, 1.075 * H, 0.085 * H, 2);
    // Detached rear cloak hanging behind torso (z = [-0.21 H .. -0.16 H], y = [0.22 H .. 0.77 H])
    addBoxMesh(mb, -0.15 * H, 0.22 * H, -0.21 * H, 0.15 * H, 0.77 * H, -0.16 * H, 3);
    // Detached rigid sword floating cleanly beside right hand (x = [-0.52 H .. -0.48 H], y = [0.46 H .. 0.86 H])
    addBoxMesh(mb, -0.515 * H, 0.46 * H, -0.015 * H, -0.485 * H, 0.86 * H, 0.015 * H, 2);
  }

  if (opts.includeGapPlate) {
    addBoxMesh(mb, 0.10 * H, 0.55 * H, -0.008 * H, 0.35 * H, 0.62 * H, 0.008 * H, 2);
  }

  if (opts.includeZeroAreaFaces) {
    const v0 = mb.positions.length / 3;
    for (let k = 0; k < 3; k++) {
      mb.positions.push(0, 0.5 * H, 0);
      mb.normals.push(0, 1, 0);
      mb.uvs.push(0, 0);
      mb.tangents.push(1, 0, 0, 1);
    }
    mb.indices.push(v0, v0 + 1, v0 + 2);
  }

  if (opts.includeHugeSkinnyTriangle) {
    const v0 = mb.positions.length / 3;
    mb.positions.push(-0.4 * H, 0.01 * H, -0.2 * H, 0.4 * H, 0.99 * H, 0.2 * H, -0.399 * H, 0.011 * H, -0.199 * H);
    for (let k = 0; k < 3; k++) {
      mb.normals.push(0, 0, 1);
      mb.uvs.push(0, 0);
      mb.tangents.push(1, 0, 0, 1);
    }
    mb.indices.push(v0, v0 + 1, v0 + 2);
  }

  const doc = new Document();
  doc.setLogger(new Logger(Logger.Verbosity.SILENT));
  const buf = doc.createBuffer("mesh");
  const posArr = new Float32Array(mb.positions);
  const normArr = new Float32Array(mb.normals);
  const uvArr = new Float32Array(mb.uvs);
  const tanArr = new Float32Array(mb.tangents);
  const idxArr = posArr.length / 3 <= 65_535 ? new Uint16Array(mb.indices) : new Uint32Array(mb.indices);

  const prim = doc.createPrimitive()
    .setAttribute("POSITION", doc.createAccessor("POSITION").setType("VEC3").setArray(posArr).setBuffer(buf))
    .setAttribute("NORMAL", doc.createAccessor("NORMAL").setType("VEC3").setArray(normArr).setBuffer(buf))
    .setAttribute("TEXCOORD_0", doc.createAccessor("TEXCOORD_0").setType("VEC2").setArray(uvArr).setBuffer(buf))
    .setAttribute("TANGENT", doc.createAccessor("TANGENT").setType("VEC4").setArray(tanArr).setBuffer(buf))
    .setIndices(doc.createAccessor("indices").setType("SCALAR").setArray(idxArr).setBuffer(buf));

  const mat = doc.createMaterial("HeroArmor").setBaseColorFactor([0.28, 0.42, 0.72, 1]).setRoughnessFactor(0.45);
  prim.setMaterial(mat);
  const mesh = doc.createMesh("StaticHumanoid").addPrimitive(prim);

  const scene = doc.createScene("MainScene");
  doc.getRoot().setDefaultScene(scene);

  const yawRad = ((opts.yawDeg ?? 0) * Math.PI) / 180;
  const node = doc.createNode("HumanoidRoot").setMesh(mesh);
  if (opts.rootOffset) {
    node.setTranslation([opts.rootOffset[0], opts.rootOffset[1], opts.rootOffset[2]]);
  }
  if (Math.abs(yawRad) > 1e-6) {
    node.setRotation([0, Math.sin(yawRad * 0.5), 0, Math.cos(yawRad * 0.5)]);
  }
  if (opts.mirroredTransform) {
    node.setScale([-1, 1, 1]);
  }
  scene.addChild(node);

  if (opts.instancedMirror) {
    const inst2 = doc.createNode("SecondInstance").setMesh(mesh).setTranslation([0, 0, 0]);
    scene.addChild(inst2);
  }
  if (opts.multiScene) {
    const extraScene = doc.createScene("AuxScene");
    const auxNode = doc.createNode("AuxEmpty").setTranslation([5, 0, 0]);
    extraScene.addChild(auxNode);
  }

  const io = new NodeIO().registerExtensions(ALL_EXTENSIONS);
  if (opts.dracoCompress) {
    const [dec, enc] = await Promise.all([getDracoDecoderModule(), getDracoEncoderModule()]);
    if (dec && enc) {
      io.registerDependencies({ "draco3d.decoder": dec, "draco3d.encoder": enc });
      await doc.transform(draco());
    }
  }
  const out = await io.writeBinary(doc);
  return Buffer.from(out.buffer, out.byteOffset, out.byteLength);
}
