/*
 * Adapted from spellbound-labs/vfx.lab (https://github.com/spellbound-labs/vfx.lab)
 * Copyright (c) 2026 Spellbound Labs
 * Licensed under the MIT License. See THIRD_PARTY_NOTICES.md in the repository root.
 */

import * as THREE from "three";
import { clamp, lerp } from "./math.js";
import type { VfxPathSpec } from "./types.js";

export const PATH_SAMPLES = 256;

/**
 * Bakes a 3D centripetal Catmull-Rom spline into both CPU typed arrays
 * and a 256×3 RGBA32F DataTexture (row 0 = position, row 1 = tangent, row 2 = parallel-transport normal)
 * for zero-allocation GPU vertex-shader evaluation via `texelFetch`.
 */
export class PathData {
  readonly P: Float32Array;
  readonly Tn: Float32Array;
  readonly Nn: Float32Array;
  readonly tex: THREE.DataTexture;
  closed = false;
  length = 1;

  constructor() {
    this.P = new Float32Array(PATH_SAMPLES * 3);
    this.Tn = new Float32Array(PATH_SAMPLES * 3);
    this.Nn = new Float32Array(PATH_SAMPLES * 3);

    this.tex = new THREE.DataTexture(
      new Float32Array(PATH_SAMPLES * 3 * 4),
      PATH_SAMPLES,
      3,
      THREE.RGBAFormat,
      THREE.FloatType,
    );
    this.tex.colorSpace = THREE.NoColorSpace;
    this.tex.minFilter = THREE.NearestFilter;
    this.tex.magFilter = THREE.NearestFilter;
    this.tex.wrapS = THREE.ClampToEdgeWrapping;
    this.tex.wrapT = THREE.ClampToEdgeWrapping;
    this.tex.generateMipmaps = false;
  }

  update(path: VfxPathSpec): void {
    const pts: THREE.Vector3[] = [];
    for (const p of path.points) {
      const v = new THREE.Vector3(p[0], p[1], p[2]);
      if (pts.length === 0 || pts[pts.length - 1]!.distanceToSquared(v) > 1e-8) {
        pts.push(v);
      }
    }
    if (pts.length === 0) pts.push(new THREE.Vector3(0, 0, 0));
    if (pts.length < 2) pts.push(pts[0]!.clone().add(new THREE.Vector3(0, 0.001, 0)));

    this.closed = Boolean(path.closed) && pts.length > 2;
    const curve = new THREE.CatmullRomCurve3(pts, this.closed, "centripetal");
    curve.arcLengthDivisions = 600;
    const sp = curve.getSpacedPoints(PATH_SAMPLES - 1);
    this.length = curve.getLength();

    const { P, Tn, Nn } = this;
    const v = new THREE.Vector3();
    const n = new THREE.Vector3();
    const tv = new THREE.Vector3();

    for (let i = 0; i < PATH_SAMPLES; i++) {
      const pt = sp[i]!;
      P[i * 3] = pt.x;
      P[i * 3 + 1] = pt.y;
      P[i * 3 + 2] = pt.z;
    }

    for (let i = 0; i < PATH_SAMPLES; i++) {
      let a = i - 1;
      let b = i + 1;
      if (this.closed) {
        a = (a + PATH_SAMPLES - 1) % (PATH_SAMPLES - 1);
        b = b % (PATH_SAMPLES - 1);
      } else {
        a = Math.max(0, a);
        b = Math.min(PATH_SAMPLES - 1, b);
      }
      v.subVectors(sp[b]!, sp[a]!);
      if (v.lengthSq() < 1e-12) v.set(0, 1, 0);
      v.normalize();
      Tn[i * 3] = v.x;
      Tn[i * 3 + 1] = v.y;
      Tn[i * 3 + 2] = v.z;
    }

    tv.set(Tn[0]!, Tn[1]!, Tn[2]!);
    n.set(0, 1, 0);
    if (Math.abs(tv.y) > 0.95) n.set(1, 0, 0);
    n.addScaledVector(tv, -n.dot(tv)).normalize();

    for (let i = 0; i < PATH_SAMPLES; i++) {
      tv.set(Tn[i * 3]!, Tn[i * 3 + 1]!, Tn[i * 3 + 2]!);
      n.addScaledVector(tv, -n.dot(tv));
      if (n.lengthSq() < 1e-8) {
        n.set(1, 0, 0).addScaledVector(tv, -tv.x);
      }
      n.normalize();
      Nn[i * 3] = n.x;
      Nn[i * 3 + 1] = n.y;
      Nn[i * 3 + 2] = n.z;
    }

    const d = this.tex.image.data as Float32Array;
    for (let i = 0; i < PATH_SAMPLES; i++) {
      for (let k = 0; k < 3; k++) {
        d[i * 4 + k] = P[i * 3 + k]!;
        d[(PATH_SAMPLES + i) * 4 + k] = Tn[i * 3 + k]!;
        d[(2 * PATH_SAMPLES + i) * 4 + k] = Nn[i * 3 + k]!;
      }
      d[i * 4 + 3] = 1;
      d[(PATH_SAMPLES + i) * 4 + 3] = 1;
      d[(2 * PATH_SAMPLES + i) * 4 + 3] = 1;
    }
    this.tex.needsUpdate = true;
  }

  sample(
    uInput: number,
    outPos: THREE.Vector3,
    outTan?: THREE.Vector3,
    outNorm?: THREE.Vector3,
  ): void {
    const u = this.closed ? uInput - Math.floor(uInput) : clamp(uInput, 0, 1);
    const x = u * (PATH_SAMPLES - 1);
    const i = Math.min(Math.floor(x), PATH_SAMPLES - 2);
    const f = x - i;
    const a = i * 3;
    const b = a + 3;
    const { P, Tn, Nn } = this;

    outPos.set(
      lerp(P[a]!, P[b]!, f),
      lerp(P[a + 1]!, P[b + 1]!, f),
      lerp(P[a + 2]!, P[b + 2]!, f),
    );
    if (outTan) {
      outTan.set(
        lerp(Tn[a]!, Tn[b]!, f),
        lerp(Tn[a + 1]!, Tn[b + 1]!, f),
        lerp(Tn[a + 2]!, Tn[b + 2]!, f),
      );
      if (outTan.lengthSq() > 1e-12) outTan.normalize();
      else outTan.set(0, 1, 0);
    }
    if (outNorm) {
      outNorm.set(
        lerp(Nn[a]!, Nn[b]!, f),
        lerp(Nn[a + 1]!, Nn[b + 1]!, f),
        lerp(Nn[a + 2]!, Nn[b + 2]!, f),
      );
      if (outNorm.lengthSq() > 1e-12) outNorm.normalize();
      else outNorm.set(1, 0, 0);
    }
  }

  dispose(): void {
    this.tex.dispose();
  }
}
