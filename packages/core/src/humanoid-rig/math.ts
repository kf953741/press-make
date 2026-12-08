/**
 * Pure-TS right-handed 3D linear algebra for bind-space skinning, anatomical joint bases,
 * active Hamilton unit quaternions (`ab` applies `b` first), and column-major glTF matrices.
 */

import type { Mat4, Quat, Vec3 } from "./types.js";

export const VEC3_ZERO: Vec3 = [0, 0, 0];
export const VEC3_X: Vec3 = [1, 0, 0];
export const VEC3_Y: Vec3 = [0, 1, 0];
export const VEC3_Z: Vec3 = [0, 0, 1];
export const QUAT_IDENTITY: Quat = [0, 0, 0, 1];
export const MAT4_IDENTITY: Mat4 = [
  1, 0, 0, 0,
  0, 1, 0, 0,
  0, 0, 1, 0,
  0, 0, 0, 1,
];

export function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

export function lerp(a: number, b: number, t: number): number {
  return a + (b - a) * t;
}

export function smoothstep(edge0: number, edge1: number, x: number): number {
  const t = clamp((x - edge0) / (edge1 - edge0 || 1), 0, 1);
  return t * t * (3 - 2 * t);
}

// --- Vec3 ---

export function v3Add(a: Vec3, b: Vec3): Vec3 {
  return [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
}

export function v3Sub(a: Vec3, b: Vec3): Vec3 {
  return [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
}

export function v3Scale(a: Vec3, s: number): Vec3 {
  return [a[0] * s, a[1] * s, a[2] * s];
}

export function v3Lerp(a: Vec3, b: Vec3, t: number): Vec3 {
  return [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t];
}

export function v3Dot(a: Vec3, b: Vec3): number {
  return a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
}

export function v3Cross(a: Vec3, b: Vec3): Vec3 {
  return [
    a[1] * b[2] - a[2] * b[1],
    a[2] * b[0] - a[0] * b[2],
    a[0] * b[1] - a[1] * b[0],
  ];
}

export function v3Len(a: Vec3): number {
  return Math.hypot(a[0], a[1], a[2]);
}

export function v3Dist(a: Vec3, b: Vec3): number {
  return Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);
}

export function v3Normalize(a: Vec3, fallback: Vec3 = VEC3_Y): Vec3 {
  const len = Math.hypot(a[0], a[1], a[2]);
  if (!Number.isFinite(len) || len < 1e-10) return fallback;
  return [a[0] / len, a[1] / len, a[2] / len];
}

export function v3Neg(a: Vec3): Vec3 {
  return [-a[0], -a[1], -a[2]];
}

export function v3IsFinite(a: Vec3): boolean {
  return Number.isFinite(a[0]) && Number.isFinite(a[1]) && Number.isFinite(a[2]);
}

// --- Active Hamilton Unit Quaternions ([x, y, z, w], `ab` applies `b` first) ---

export function qNormalize(q: Quat): Quat {
  const len = Math.hypot(q[0], q[1], q[2], q[3]);
  if (!Number.isFinite(len) || len < 1e-12) return QUAT_IDENTITY;
  return [q[0] / len, q[1] / len, q[2] / len, q[3] / len];
}

export function qDot(a: Quat, b: Quat): number {
  return a[0] * b[0] + a[1] * b[1] + a[2] * b[2] + a[3] * b[3];
}

export function qNeg(q: Quat): Quat {
  return [-q[0], -q[1], -q[2], -q[3]];
}

/** Active Hamilton conjugate / inverse for a unit quaternion. */
export function qInv(q: Quat): Quat {
  const lenSq = q[0] * q[0] + q[1] * q[1] + q[2] * q[2] + q[3] * q[3];
  if (!Number.isFinite(lenSq) || lenSq < 1e-12) return QUAT_IDENTITY;
  const inv = 1 / lenSq;
  return [-q[0] * inv, -q[1] * inv, -q[2] * inv, q[3] * inv];
}

/** Active Hamilton product `a * b`: rotates vector `v` by `b` first, then `a`. */
export function qMul(a: Quat, b: Quat): Quat {
  const ax = a[0], ay = a[1], az = a[2], aw = a[3];
  const bx = b[0], by = b[1], bz = b[2], bw = b[3];
  return [
    aw * bx + ax * bw + ay * bz - az * by,
    aw * by - ax * bz + ay * bw + az * bx,
    aw * bz + ax * by - ay * bx + az * bw,
    aw * bw - ax * bx - ay * by - az * bz,
  ];
}

/** Rotate vector `v` by active unit quaternion `q`: `q * (v, 0) * conj(q)`. */
export function qRotateVec3(q: Quat, v: Vec3): Vec3 {
  const qx = q[0], qy = q[1], qz = q[2], qw = q[3];
  const vx = v[0], vy = v[1], vz = v[2];
  // t = 2 * cross(q.xyz, v)
  const tx = 2 * (qy * vz - qz * vy);
  const ty = 2 * (qz * vx - qx * vz);
  const tz = 2 * (qx * vy - qy * vx);
  // v' = v + qw * t + cross(q.xyz, t)
  return [
    vx + qw * tx + (qy * tz - qz * ty),
    vy + qw * ty + (qz * tx - qx * tz),
    vz + qw * tz + (qx * ty - qy * tx),
  ];
}

export function qFromAxisAngle(axis: Vec3, radians: number): Quat {
  if (!Number.isFinite(radians) || Math.abs(radians) < 1e-12) return QUAT_IDENTITY;
  const u = v3Normalize(axis, VEC3_Y);
  const half = radians * 0.5;
  const s = Math.sin(half);
  return qNormalize([u[0] * s, u[1] * s, u[2] * s, Math.cos(half)]);
}

/** Shortest-arc rotation mapping unit vector `from` onto unit vector `to`. */
export function qFromTwoVectors(from: Vec3, to: Vec3, fallbackAxis: Vec3 = VEC3_Z): Quat {
  const f = v3Normalize(from, VEC3_Y);
  const t = v3Normalize(to, VEC3_Y);
  const dot = clamp(v3Dot(f, t), -1, 1);
  if (dot > 0.9999995) return QUAT_IDENTITY;
  if (dot < -0.9999995) {
    let ortho = v3Cross(fallbackAxis, f);
    if (v3Len(ortho) < 1e-4) {
      ortho = v3Cross(Math.abs(f[0]) < 0.9 ? VEC3_X : VEC3_Y, f);
    }
    return qFromAxisAngle(ortho, Math.PI);
  }
  const c = v3Cross(f, t);
  return qNormalize([c[0], c[1], c[2], 1 + dot]);
}

/**
 * Construct a proper right-handed unit quaternion whose rotated axes are columns `(xAxis, yAxis, zAxis)`.
 * Columns must form an orthonormal right-handed basis (`det = +1`).
 */
export function qFromBasisColumns(xAxis: Vec3, yAxis: Vec3, zAxis: Vec3): Quat {
  const m00 = xAxis[0], m01 = yAxis[0], m02 = zAxis[0];
  const m10 = xAxis[1], m11 = yAxis[1], m12 = zAxis[1];
  const m20 = xAxis[2], m21 = yAxis[2], m22 = zAxis[2];
  const trace = m00 + m11 + m22;
  let x = 0, y = 0, z = 0, w = 1;
  if (trace > 0) {
    const s = 0.5 / Math.sqrt(trace + 1);
    w = 0.25 / s;
    x = (m21 - m12) * s;
    y = (m02 - m20) * s;
    z = (m10 - m01) * s;
  } else if (m00 > m11 && m00 > m22) {
    const s = 2 * Math.sqrt(Math.max(1e-12, 1 + m00 - m11 - m22));
    w = (m21 - m12) / s;
    x = 0.25 * s;
    y = (m01 + m10) / s;
    z = (m02 + m20) / s;
  } else if (m11 > m22) {
    const s = 2 * Math.sqrt(Math.max(1e-12, 1 + m11 - m00 - m22));
    w = (m02 - m20) / s;
    x = (m01 + m10) / s;
    y = 0.25 * s;
    z = (m12 + m21) / s;
  } else {
    const s = 2 * Math.sqrt(Math.max(1e-12, 1 + m22 - m00 - m11));
    w = (m10 - m01) / s;
    x = (m02 + m20) / s;
    y = (m12 + m21) / s;
    z = 0.25 * s;
  }
  return qNormalize([x, y, z, w]);
}

/**
 * Orthonormalize a right-handed anatomical frame with:
 * - primary bone direction along local `+Y` (`boneDir`)
 * - secondary reference direction projected perpendicular to `+Y` along local `+Z` (`frontOrPoleHint`)
 * - `+X = Y x Z` completing a proper right-handed basis (`det = +1`).
 */
export function buildAnatomicalBasisQuat(boneDir: Vec3, secondaryZHint: Vec3, fallbackZHint: Vec3 = VEC3_Z): Quat {
  const y = v3Normalize(boneDir, VEC3_Y);
  let projZ = v3Sub(secondaryZHint, v3Scale(y, v3Dot(secondaryZHint, y)));
  if (v3Len(projZ) < 1e-4) {
    projZ = v3Sub(fallbackZHint, v3Scale(y, v3Dot(fallbackZHint, y)));
  }
  if (v3Len(projZ) < 1e-4) {
    const alt: Vec3 = Math.abs(y[0]) < 0.9 ? VEC3_X : VEC3_Z;
    projZ = v3Sub(alt, v3Scale(y, v3Dot(alt, y)));
  }
  const z = v3Normalize(projZ, VEC3_Z);
  const x = v3Normalize(v3Cross(y, z), VEC3_X);
  const zOrtho = v3Normalize(v3Cross(x, y), z);
  return qFromBasisColumns(x, y, zOrtho);
}

/** Spherical linear interpolation with shortest-path hemisphere selection. */
export function qSlerp(a: Quat, b: Quat, t: number): Quat {
  let bx = b[0], by = b[1], bz = b[2], bw = b[3];
  let cosHalf = a[0] * bx + a[1] * by + a[2] * bz + a[3] * bw;
  if (cosHalf < 0) {
    cosHalf = -cosHalf;
    bx = -bx; by = -by; bz = -bz; bw = -bw;
  }
  if (cosHalf >= 0.9995) {
    return qNormalize([
      a[0] + (bx - a[0]) * t,
      a[1] + (by - a[1]) * t,
      a[2] + (bz - a[2]) * t,
      a[3] + (bw - a[3]) * t,
    ]);
  }
  const halfAngle = Math.acos(clamp(cosHalf, -1, 1));
  const sinHalf = Math.sin(halfAngle);
  const ratioA = Math.sin((1 - t) * halfAngle) / sinHalf;
  const ratioB = Math.sin(t * halfAngle) / sinHalf;
  return qNormalize([
    a[0] * ratioA + bx * ratioB,
    a[1] * ratioA + by * ratioB,
    a[2] * ratioA + bz * ratioB,
    a[3] * ratioA + bw * ratioB,
  ]);
}

/** Enforce hemisphere sign continuity (`dot(prev, curr) >= 0`) for smooth glTF LINEAR interpolation. */
export function qAlignHemisphere(prev: Quat, curr: Quat): Quat {
  const n = qNormalize(curr);
  return qDot(prev, n) < 0 ? qNeg(n) : n;
}

/** Swing-twist decomposition of `q` around unit `twistAxis` (`q = swing * twist`). */
export function qSwingTwist(q: Quat, twistAxis: Vec3): { swing: Quat; twist: Quat; twistAngleRad: number } {
  const nq = qNormalize(q);
  const axis = v3Normalize(twistAxis, VEC3_Y);
  const proj = nq[0] * axis[0] + nq[1] * axis[1] + nq[2] * axis[2];
  let twist: Quat = qNormalize([axis[0] * proj, axis[1] * proj, axis[2] * proj, nq[3]]);
  if (twist[3] < 0) twist = qNeg(twist);
  const swing = qNormalize(qMul(nq, qInv(twist)));
  const sinHalf = twist[0] * axis[0] + twist[1] * axis[1] + twist[2] * axis[2];
  const twistAngleRad = 2 * Math.atan2(sinHalf, twist[3]);
  return { swing, twist, twistAngleRad };
}

/** Clamp swing cone angle and twist angle of rotation `q` in anatomical space (bone along +Y). */
export function qClampSwingTwist(
  q: Quat,
  twistAxis: Vec3,
  maxSwingRad: number,
  minTwistRad: number,
  maxTwistRad: number,
): Quat {
  const { swing, twistAngleRad } = qSwingTwist(q, twistAxis);
  const clampedTwistRad = clamp(twistAngleRad, minTwistRad, maxTwistRad);
  const clampedTwist = qFromAxisAngle(twistAxis, clampedTwistRad);

  const swingPos: Quat = swing[3] < 0 ? qNeg(swing) : swing;
  const sinHalf = Math.hypot(swingPos[0], swingPos[1], swingPos[2]);
  const swingAngle = 2 * Math.atan2(sinHalf, swingPos[3]);
  let clampedSwing = swingPos;
  if (swingAngle > maxSwingRad && sinHalf > 1e-8) {
    const axis: Vec3 = [swingPos[0] / sinHalf, swingPos[1] / sinHalf, swingPos[2] / sinHalf];
    clampedSwing = qFromAxisAngle(axis, maxSwingRad);
  }
  return qNormalize(qMul(clampedSwing, clampedTwist));
}

/** Compose intrinsic XYZ Euler angles (radians): `Rz * Ry * Rx`. */
export function qFromEulerXYZ(rx: number, ry: number, rz: number): Quat {
  const qx = qFromAxisAngle(VEC3_X, rx);
  const qy = qFromAxisAngle(VEC3_Y, ry);
  const qz = qFromAxisAngle(VEC3_Z, rz);
  return qNormalize(qMul(qz, qMul(qy, qx)));
}

// --- Column-Major 4x4 Matrices (glTF 2.0 convention) ---

export function m4FromTRS(t: Vec3, r: Quat, s: Vec3 = [1, 1, 1]): Mat4 {
  const x = r[0], y = r[1], z = r[2], w = r[3];
  const x2 = x + x, y2 = y + y, z2 = z + z;
  const xx = x * x2, xy = x * y2, xz = x * z2;
  const yy = y * y2, yz = y * z2, zz = z * z2;
  const wx = w * x2, wy = w * y2, wz = w * z2;
  const sx = s[0], sy = s[1], sz = s[2];
  return [
    (1 - (yy + zz)) * sx, (xy + wz) * sx, (xz - wy) * sx, 0,
    (xy - wz) * sy, (1 - (xx + zz)) * sy, (yz + wx) * sy, 0,
    (xz + wy) * sz, (yz - wx) * sz, (1 - (xx + yy)) * sz, 0,
    t[0], t[1], t[2], 1,
  ];
}

export function m4Mul(a: Mat4, b: Mat4): Mat4 {
  const out = new Array<number>(16);
  for (let col = 0; col < 4; col++) {
    const b0 = b[col * 4]!, b1 = b[col * 4 + 1]!, b2 = b[col * 4 + 2]!, b3 = b[col * 4 + 3]!;
    out[col * 4] = a[0] * b0 + a[4] * b1 + a[8] * b2 + a[12] * b3;
    out[col * 4 + 1] = a[1] * b0 + a[5] * b1 + a[9] * b2 + a[13] * b3;
    out[col * 4 + 2] = a[2] * b0 + a[6] * b1 + a[10] * b2 + a[14] * b3;
    out[col * 4 + 3] = a[3] * b0 + a[7] * b1 + a[11] * b2 + a[15] * b3;
  }
  return out as unknown as Mat4;
}

export function m4TransformPoint(m: Mat4, p: Vec3): Vec3 {
  const x = p[0], y = p[1], z = p[2];
  return [
    m[0] * x + m[4] * y + m[8] * z + m[12],
    m[1] * x + m[5] * y + m[9] * z + m[13],
    m[2] * x + m[6] * y + m[10] * z + m[14],
  ];
}

export function m4TransformDirection(m: Mat4, d: Vec3): Vec3 {
  const x = d[0], y = d[1], z = d[2];
  return [
    m[0] * x + m[4] * y + m[8] * z,
    m[1] * x + m[5] * y + m[9] * z,
    m[2] * x + m[6] * y + m[10] * z,
  ];
}

/** Upper-left 3x3 determinant (negative indicates a reflection / mirrored transform). */
export function m4LinearDet(m: Mat4): number {
  return (
    m[0] * (m[5] * m[10] - m[9] * m[6]) -
    m[4] * (m[1] * m[10] - m[9] * m[2]) +
    m[8] * (m[1] * m[6] - m[5] * m[2])
  );
}

/** Inverse-transpose upper-left 3x3 for transforming surface normals under arbitrary invertible transforms. */
export function m4NormalMatrix3(m: Mat4): readonly [number, number, number, number, number, number, number, number, number] {
  const a00 = m[0], a01 = m[4], a02 = m[8];
  const a10 = m[1], a11 = m[5], a12 = m[9];
  const a20 = m[2], a21 = m[6], a22 = m[10];
  const c00 = a11 * a22 - a12 * a21;
  const c01 = -(a10 * a22 - a12 * a20);
  const c02 = a10 * a21 - a11 * a20;
  const c10 = -(a01 * a22 - a02 * a21);
  const c11 = a00 * a22 - a02 * a20;
  const c12 = -(a00 * a21 - a01 * a20);
  const c20 = a01 * a12 - a02 * a11;
  const c21 = -(a00 * a12 - a02 * a10);
  const c22 = a00 * a11 - a01 * a10;
  const det = a00 * c00 + a01 * c01 + a02 * c02;
  if (!Number.isFinite(det) || Math.abs(det) < 1e-12) {
    return [1, 0, 0, 0, 1, 0, 0, 0, 1];
  }
  const inv = 1 / det;
  // Column-major storage of (M^-1)^T = cofactor(M) / det
  return [
    c00 * inv, c10 * inv, c20 * inv,
    c01 * inv, c11 * inv, c21 * inv,
    c02 * inv, c12 * inv, c22 * inv,
  ];
}

export function m4Invert(m: Mat4): Mat4 | null {
  const a00 = m[0], a01 = m[1], a02 = m[2], a03 = m[3];
  const a10 = m[4], a11 = m[5], a12 = m[6], a13 = m[7];
  const a20 = m[8], a21 = m[9], a22 = m[10], a23 = m[11];
  const a30 = m[12], a31 = m[13], a32 = m[14], a33 = m[15];

  const b00 = a00 * a11 - a01 * a10;
  const b01 = a00 * a12 - a02 * a10;
  const b02 = a00 * a13 - a03 * a10;
  const b03 = a01 * a12 - a02 * a11;
  const b04 = a01 * a13 - a03 * a11;
  const b05 = a02 * a13 - a03 * a12;
  const b06 = a20 * a31 - a21 * a30;
  const b07 = a20 * a32 - a22 * a30;
  const b08 = a20 * a33 - a23 * a30;
  const b09 = a21 * a32 - a22 * a31;
  const b10 = a21 * a33 - a23 * a31;
  const b11 = a22 * a33 - a23 * a32;

  const det = b00 * b11 - b01 * b10 + b02 * b09 + b03 * b08 - b04 * b07 + b05 * b06;
  if (!Number.isFinite(det) || Math.abs(det) < 1e-14) return null;
  const inv = 1 / det;
  return [
    (a11 * b11 - a12 * b10 + a13 * b09) * inv,
    (a02 * b10 - a01 * b11 - a03 * b09) * inv,
    (a31 * b05 - a32 * b04 + a33 * b03) * inv,
    (a22 * b04 - a21 * b05 - a23 * b03) * inv,
    (a12 * b08 - a10 * b11 - a13 * b07) * inv,
    (a00 * b11 - a02 * b08 + a03 * b07) * inv,
    (a32 * b02 - a30 * b05 - a33 * b01) * inv,
    (a20 * b05 - a22 * b02 + a23 * b01) * inv,
    (a10 * b10 - a11 * b08 + a13 * b06) * inv,
    (a01 * b08 - a00 * b10 - a03 * b06) * inv,
    (a30 * b04 - a31 * b02 + a33 * b00) * inv,
    (a21 * b02 - a20 * b04 - a23 * b00) * inv,
    (a11 * b07 - a10 * b09 - a12 * b06) * inv,
    (a00 * b09 - a01 * b07 + a02 * b06) * inv,
    (a31 * b01 - a30 * b03 - a32 * b00) * inv,
    (a20 * b03 - a21 * b01 + a22 * b00) * inv,
  ];
}

/**
 * Exact inverse-bind matrix for a joint with world rest matrix `jointWorld` and mesh world rest matrix `meshWorld`:
 * `IBM_j = inv(M_j^0) * M_m^0` (column-vector convention).
 */
export function computeInverseBindMatrix(jointWorld: Mat4, meshWorld: Mat4 = MAT4_IDENTITY): Mat4 {
  const invJoint = m4Invert(jointWorld);
  if (!invJoint) throw new Error("Singular joint rest transform while computing IBM");
  return m4Mul(invJoint, meshWorld);
}
