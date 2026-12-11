import * as THREE from 'three';
import type { BoostPadDef, CheckpointDef, TrackProjection, TrackSample } from './types';

export const ROAD_HALF_WIDTH = 11.4;
export const SIDEWALK_OUTER_WIDTH = 15.6;
export const LAMP_SPACING = 34.0;

// Lookup field covers the full closed circuit with generous margin
export const FIELD_RES = 512;
export const FIELD_MIN_X = -150;
export const FIELD_MAX_X = 610;
export const FIELD_MIN_Z = -520;
export const FIELD_MAX_Z = 440;
export const FIELD_SIZE_X = FIELD_MAX_X - FIELD_MIN_X; // 760m
export const FIELD_SIZE_Z = FIELD_MAX_Z - FIELD_MIN_Z; // 960m

const SAMPLE_COUNT = 1600;

export interface CornerChevronMarker {
  s: number;
  pos: THREE.Vector3;
  heading: number;
  turnSign: number; // +1 = curves right, -1 = curves left
}

export interface ClosedCircuitTrack {
  curve: THREE.CatmullRomCurve3;
  totalLength: number;
  samples: TrackSample[];
  checkpoints: CheckpointDef[];
  boostPads: BoostPadDef[];
  cornerChevrons: CornerChevronMarker[];
  tunnelRange: { startS: number; endS: number };
  fieldTexture: THREE.DataTexture;
  sampleAtS: (s: number, outPos?: THREE.Vector3, outTan?: THREE.Vector3, outRight?: THREE.Vector3) => TrackSample;
  projectWorld: (x: number, z: number, hintS?: number) => TrackProjection;
  distanceToTrack: (x: number, z: number) => number;
  wrapS: (s: number) => number;
  signedDeltaS: (fromS: number, toS: number) => number;
}

let cachedTrack: ClosedCircuitTrack | null = null;

export function getCircuitTrack(): ClosedCircuitTrack {
  if (cachedTrack) return cachedTrack;

  // Closed ~2.26 km street circuit:
  // - Start/Finish straight along x=0 heading -Z (s=0 at z=40)
  // - Turn 1: high-speed sweeping right arc
  // - Section 2: flowing S-bend chicane
  // - Turn 3: wide drift hairpin
  // - Section 4: Neon light tunnel sweep back onto Start/Finish straight
  const controlPoints = [
    new THREE.Vector3(0, 0, 40),
    new THREE.Vector3(0, 0, -180),
    new THREE.Vector3(55, 0, -335),
    new THREE.Vector3(215, 0, -405),
    new THREE.Vector3(385, 0, -345),
    new THREE.Vector3(450, 0, -200),
    new THREE.Vector3(340, 0, -65),
    new THREE.Vector3(450, 0, 80),
    new THREE.Vector3(430, 0, 245),
    new THREE.Vector3(305, 0, 325),
    new THREE.Vector3(175, 0, 275),
    new THREE.Vector3(110, 0, 355),
    new THREE.Vector3(12, 0, 345),
    new THREE.Vector3(0, 0, 210),
  ];

  const curve = new THREE.CatmullRomCurve3(controlPoints, true, 'centripetal', 0.5);
  const totalLength = curve.getLength();

  const rawPoints: THREE.Vector3[] = [];
  for (let i = 0; i < SAMPLE_COUNT; i++) {
    rawPoints.push(curve.getPointAt(i / SAMPLE_COUNT));
  }

  const samples: TrackSample[] = [];
  const stepLen = totalLength / SAMPLE_COUNT;

  for (let i = 0; i < SAMPLE_COUNT; i++) {
    const prev = rawPoints[(i - 1 + SAMPLE_COUNT) % SAMPLE_COUNT];
    const curr = rawPoints[i];
    const next = rawPoints[(i + 1) % SAMPLE_COUNT];

    const tangent = new THREE.Vector3().subVectors(next, prev).setY(0).normalize();
    const right = new THREE.Vector3(-tangent.z, 0, tangent.x).normalize();
    const heading = Math.atan2(-tangent.x, -tangent.z);

    // Signed curvature: positive = turning right (+right dot dT/ds), negative = turning left
    const prev2 = rawPoints[(i - 4 + SAMPLE_COUNT) % SAMPLE_COUNT];
    const next2 = rawPoints[(i + 4) % SAMPLE_COUNT];
    const tPrev = new THREE.Vector3().subVectors(curr, prev2).setY(0).normalize();
    const tNext = new THREE.Vector3().subVectors(next2, curr).setY(0).normalize();
    const dTan = new THREE.Vector3().subVectors(tNext, tPrev);
    const curvature = dTan.dot(right) / (8 * stepLen);

    samples.push({
      s: i * stepLen,
      pos: curr.clone(),
      tangent,
      right,
      heading,
      curvature,
    });
  }

  const wrapS = (s: number): number => {
    const m = s % totalLength;
    return m < 0 ? m + totalLength : m;
  };

  const signedDeltaS = (fromS: number, toS: number): number => {
    let d = wrapS(toS) - wrapS(fromS);
    if (d > totalLength * 0.5) d -= totalLength;
    if (d < -totalLength * 0.5) d += totalLength;
    return d;
  };

  const sampleAtS = (
    s: number,
    outPos?: THREE.Vector3,
    outTan?: THREE.Vector3,
    outRight?: THREE.Vector3,
  ): TrackSample => {
    const ws = wrapS(s);
    const exactIdx = (ws / totalLength) * SAMPLE_COUNT;
    const i0 = Math.floor(exactIdx) % SAMPLE_COUNT;
    const i1 = (i0 + 1) % SAMPLE_COUNT;
    const f = exactIdx - Math.floor(exactIdx);

    const a = samples[i0];
    const b = samples[i1];

    const pos = outPos ?? new THREE.Vector3();
    pos.lerpVectors(a.pos, b.pos, f);

    const tangent = outTan ?? new THREE.Vector3();
    tangent.lerpVectors(a.tangent, b.tangent, f).normalize();

    const right = outRight ?? new THREE.Vector3();
    right.set(-tangent.z, 0, tangent.x);

    const heading = Math.atan2(-tangent.x, -tangent.z);
    const curvature = a.curvature + (b.curvature - a.curvature) * f;

    return { s: ws, pos, tangent, right, heading, curvature };
  };

  const projectWorld = (x: number, z: number, hintS?: number): TrackProjection => {
    let bestIdx = 0;
    let bestDistSq = Infinity;

    if (hintS !== undefined && Number.isFinite(hintS)) {
      const centerIdx = Math.round((wrapS(hintS) / totalLength) * SAMPLE_COUNT) % SAMPLE_COUNT;
      const windowSpan = 48; // ~68m ahead/behind
      for (let offset = -windowSpan; offset <= windowSpan; offset++) {
        const idx = (centerIdx + offset + SAMPLE_COUNT) % SAMPLE_COUNT;
        const p = samples[idx].pos;
        const dx = x - p.x;
        const dz = z - p.z;
        const d2 = dx * dx + dz * dz;
        if (d2 < bestDistSq) {
          bestDistSq = d2;
          bestIdx = idx;
        }
      }
      // Fallback to full scan if far off hint
      if (bestDistSq > 45 * 45) {
        for (let i = 0; i < SAMPLE_COUNT; i += 2) {
          const p = samples[i].pos;
          const dx = x - p.x;
          const dz = z - p.z;
          const d2 = dx * dx + dz * dz;
          if (d2 < bestDistSq) {
            bestDistSq = d2;
            bestIdx = i;
          }
        }
      }
    } else {
      for (let i = 0; i < SAMPLE_COUNT; i += 2) {
        const p = samples[i].pos;
        const dx = x - p.x;
        const dz = z - p.z;
        const d2 = dx * dx + dz * dz;
        if (d2 < bestDistSq) {
          bestDistSq = d2;
          bestIdx = i;
        }
      }
    }

    // Sub-segment refinement using tangent projection
    const sp = samples[bestIdx];
    const relX = x - sp.pos.x;
    const relZ = z - sp.pos.z;
    const along = relX * sp.tangent.x + relZ * sp.tangent.z;
    const refinedS = wrapS(sp.s + along);
    const exact = sampleAtS(refinedS);
    const exRelX = x - exact.pos.x;
    const exRelZ = z - exact.pos.z;
    const lateral = exRelX * exact.right.x + exRelZ * exact.right.z;

    return {
      s: refinedS,
      lateral,
      heading: exact.heading,
      curvature: exact.curvature,
      pos: exact.pos,
      tangent: exact.tangent,
      right: exact.right,
      distSq: exRelX * exRelX + exRelZ * exRelZ,
    };
  };

  const distanceToTrack = (x: number, z: number): number => {
    let bestD2 = Infinity;
    // Coarse step 4 (~5.6m) then refine
    let bestI = 0;
    for (let i = 0; i < SAMPLE_COUNT; i += 4) {
      const p = samples[i].pos;
      const dx = x - p.x;
      const dz = z - p.z;
      const d2 = dx * dx + dz * dz;
      if (d2 < bestD2) {
        bestD2 = d2;
        bestI = i;
      }
    }
    for (let off = -4; off <= 4; off++) {
      const idx = (bestI + off + SAMPLE_COUNT) % SAMPLE_COUNT;
      const p = samples[idx].pos;
      const dx = x - p.x;
      const dz = z - p.z;
      const d2 = dx * dx + dz * dz;
      if (d2 < bestD2) bestD2 = d2;
    }
    return Math.sqrt(bestD2);
  };

  // Ordered checkpoints around the loop
  const checkpoints: CheckpointDef[] = [
    { index: 0, s: totalLength * 0.25, label: 'SECTOR 01 // APEX BAY', pos: new THREE.Vector3(), heading: 0 },
    { index: 1, s: totalLength * 0.50, label: 'SECTOR 02 // NEON CHICANE', pos: new THREE.Vector3(), heading: 0 },
    { index: 2, s: totalLength * 0.75, label: 'SECTOR 03 // HAIRPIN EXIT', pos: new THREE.Vector3(), heading: 0 },
  ];
  for (const cp of checkpoints) {
    const smp = sampleAtS(cp.s);
    cp.pos.copy(smp.pos);
    cp.heading = smp.heading;
  }

  // 4 Boost Pads on key straights & corner exits
  const boostPadSpecs: Array<{ sFrac: number; lateral: number }> = [
    { sFrac: 0.14, lateral: -3.2 },
    { sFrac: 0.39, lateral: 3.1 },
    { sFrac: 0.66, lateral: -2.4 },
    { sFrac: 0.89, lateral: 0.0 },
  ];
  const boostPads: BoostPadDef[] = boostPadSpecs.map((spec, id) => {
    const s = totalLength * spec.sFrac;
    const smp = sampleAtS(s);
    const pos = smp.pos.clone().addScaledVector(smp.right, spec.lateral);
    return {
      id,
      s,
      lateral: spec.lateral,
      width: 3.6,
      length: 9.0,
      pos,
      heading: smp.heading,
    };
  });

  // Corner warning chevron boards placed on the OUTSIDE of curved segments
  const cornerChevrons: CornerChevronMarker[] = [];
  for (let s = 24; s < totalLength - 24; s += 22) {
    const smp = sampleAtS(s);
    if (Math.abs(smp.curvature) > 0.0085) {
      const turnSign = Math.sign(smp.curvature); // +1 turning right -> outside is left (-right)
      const outsideSide = -turnSign;
      const pos = smp.pos.clone().addScaledVector(smp.right, outsideSide * (ROAD_HALF_WIDTH + 1.35));
      cornerChevrons.push({
        s,
        pos,
        heading: smp.heading,
        turnSign,
      });
    }
  }

  // Neon light tunnel section on final sprint return
  const tunnelRange = {
    startS: totalLength * 0.83,
    endS: totalLength * 0.93,
  };

  // Build 512x512 Float32 RGBA Track Field Texture for WetAsphaltShader
  // R: signed lateral distance (m)
  // G: cos(2*pi*s/L)
  // B: sin(2*pi*s/L)
  // A: curvature
  const fieldData = new Float32Array(FIELD_RES * FIELD_RES * 4);
  for (let py = 0; py < FIELD_RES; py++) {
    const worldZ = FIELD_MIN_Z + ((py + 0.5) / FIELD_RES) * FIELD_SIZE_Z;
    for (let px = 0; px < FIELD_RES; px++) {
      const worldX = FIELD_MIN_X + ((px + 0.5) / FIELD_RES) * FIELD_SIZE_X;

      // Fast nearest sample search (coarse stride 8 + local refinement)
      let bestI = 0;
      let bestD2 = Infinity;
      for (let i = 0; i < SAMPLE_COUNT; i += 8) {
        const sp = samples[i].pos;
        const dx = worldX - sp.x;
        const dz = worldZ - sp.z;
        const d2 = dx * dx + dz * dz;
        if (d2 < bestD2) {
          bestD2 = d2;
          bestI = i;
        }
      }
      for (let off = -7; off <= 7; off++) {
        const idx = (bestI + off + SAMPLE_COUNT) % SAMPLE_COUNT;
        const sp = samples[idx].pos;
        const dx = worldX - sp.x;
        const dz = worldZ - sp.z;
        const d2 = dx * dx + dz * dz;
        if (d2 < bestD2) {
          bestD2 = d2;
          bestI = idx;
        }
      }

      const sp = samples[bestI];
      const relX = worldX - sp.pos.x;
      const relZ = worldZ - sp.pos.z;
      const along = relX * sp.tangent.x + relZ * sp.tangent.z;
      const exactS = wrapS(sp.s + along);
      const lat = relX * sp.right.x + relZ * sp.right.z;
      const theta = (exactS / totalLength) * Math.PI * 2;

      const idx4 = (py * FIELD_RES + px) * 4;
      fieldData[idx4] = lat;
      fieldData[idx4 + 1] = Math.cos(theta);
      fieldData[idx4 + 2] = Math.sin(theta);
      fieldData[idx4 + 3] = sp.curvature;
    }
  }

  const fieldTexture = new THREE.DataTexture(fieldData, FIELD_RES, FIELD_RES, THREE.RGBAFormat, THREE.FloatType);
  fieldTexture.minFilter = THREE.NearestFilter;
  fieldTexture.magFilter = THREE.NearestFilter;
  fieldTexture.wrapS = THREE.ClampToEdgeWrapping;
  fieldTexture.wrapT = THREE.ClampToEdgeWrapping;
  fieldTexture.generateMipmaps = false;
  fieldTexture.needsUpdate = true;

  cachedTrack = {
    curve,
    totalLength,
    samples,
    checkpoints,
    boostPads,
    cornerChevrons,
    tunnelRange,
    fieldTexture,
    sampleAtS,
    projectWorld,
    distanceToTrack,
    wrapS,
    signedDeltaS,
  };
  return cachedTrack;
}
