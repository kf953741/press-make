import {
  WATER_MAX_CAUSTIC_GAIN,
  WATER_MAX_SHIMMER_GAIN,
  clampNumber,
  type ReactiveWaterCausticsOptions,
} from "./types.js";

export type CausticsShaderMode = "off" | "full" | "lite" | "software";

export interface ResolvedCausticsConfig {
  readonly enabled: boolean;
  readonly intensity: number;
  readonly turbidity: number;
}

export function resolveCausticsConfig(
  input: false | ReactiveWaterCausticsOptions | undefined,
): ResolvedCausticsConfig {
  if (!input || !Number.isFinite(input.intensity) || input.intensity <= 0) {
    return { enabled: false, intensity: 0, turbidity: 0 };
  }
  const intensity = clampNumber(input.intensity, 0, 2);
  const turbidity = Number.isFinite(input.turbidity) ? clampNumber(input.turbidity!, 0, 1) : 0;
  return { enabled: true, intensity, turbidity };
}

export const WATER_ETA = 1.0 / 1.333;
export const WATER_SCHLICK_R0 = 0.0204;

export interface CpuCausticsInput {
  /** Water surface height field stencil values in metres (rendered height = heightScale * waves * raw). */
  readonly hC: number;
  readonly hE: number;
  readonly hW: number;
  readonly hS: number;
  readonly hN: number;
  readonly hPP?: number;
  readonly hPM?: number;
  readonly hMP?: number;
  readonly hMM?: number;
  /** World-space grid cell sizes in metres. */
  readonly dx: number;
  readonly dz: number;
  /** Receiver depth below waterY in metres (`waterY - P.y`). */
  readonly depth: number;
  /** Unit vector pointing toward the sun (`L.y > 0`). */
  readonly sunDir: readonly [number, number, number];
  /** Caustic opt-in parameters. */
  readonly intensity: number;
  readonly turbidity?: number;
  /** Linear maxRGB of the receiver bottom color. */
  readonly receiverMaxRgb: number;
  /** Active renderer toneMappingExposure. */
  readonly exposure?: number;
  /** Evaluation mode: "full" (9-tap Jacobian determinant) or "lite" (5-tap trace). */
  readonly mode?: "full" | "lite";
  /** Optional receiver upward facing weight [0..1] (default 1). */
  readonly receiverFacing?: number;
  /** Optional projected texel footprint in wave-field cells (default 0). */
  readonly texelFootprint?: number;
  /** Optional depth discontinuity gradient magnitude (default 0). */
  readonly depthDiscontinuity?: number;
  /** Optional wet entry gate [0..1] (default 1). */
  readonly wetGate?: number;
  /** Optional shimmer ridge value [0..1] (default 0 for pure focusing check). */
  readonly shimmer?: number;
}

export interface CpuCausticsResult {
  readonly j: number;
  readonly focus: number;
  readonly focusGain: number;
  readonly shimmerGain: number;
  readonly totalGain: number;
  readonly headroomCap: number;
  readonly A0: readonly [number, number];
}

function smoothstep(edge0: number, edge1: number, x: number): number {
  const t = clampNumber((x - edge0) / (edge1 - edge0), 0, 1);
  return t * t * (3 - 2 * t);
}

/**
 * Pure TypeScript reference implementation of Option A analytical shallow-water caustics.
 * Matches the GLSL shader math term-for-term for deterministic unit & adversarial testing.
 */
export function evaluateAnalyticalCausticsCpu(input: CpuCausticsInput): CpuCausticsResult {
  const len = Math.hypot(input.sunDir[0], input.sunDir[1], input.sunDir[2]) || 1;
  const lx = input.sunDir[0] / len;
  const ly = input.sunDir[1] / len;
  const lz = input.sunDir[2] / len;

  const eta = WATER_ETA;
  const mu = Math.max(ly, 0);
  const s = Math.sqrt(Math.max(1 - eta * eta * (1 - mu * mu), 1e-4));
  const A0x = (-eta * lx) / s;
  const A0z = (-eta * lz) / s;

  const dx = Math.max(input.dx, 1e-5);
  const dz = Math.max(input.dz, 1e-5);
  const gx = (input.hE - input.hW) / (2 * dx);
  const gz = (input.hS - input.hN) / (2 * dz);
  const Hxx = (input.hE - 2 * input.hC + input.hW) / (dx * dx);
  const Hzz = (input.hS - 2 * input.hC + input.hN) / (dz * dz);

  const kScale = 1 - (eta * mu) / s;
  const llFactor = (eta * eta) / (s * s);
  const Kxx = kScale * (1 + llFactor * lx * lx);
  const Kzz = kScale * (1 + llFactor * lz * lz);
  const Kxz = kScale * (llFactor * lx * lz);

  const d = Math.max(0, input.depth);
  const effD = Math.max(0, d + input.hC);

  let j: number;
  if ((input.mode ?? "full") === "full") {
    const hPP = input.hPP ?? input.hC;
    const hPM = input.hPM ?? input.hC;
    const hMP = input.hMP ?? input.hC;
    const hMM = input.hMM ?? input.hC;
    const Hxz = (hPP - hPM - hMP + hMM) / (4 * dx * dz);
    const KH00 = Kxx * Hxx + Kxz * Hxz;
    const KH01 = Kxx * Hxz + Kxz * Hzz;
    const KH10 = Kxz * Hxx + Kzz * Hxz;
    const KH11 = Kxz * Hxz + Kzz * Hzz;
    const J00 = 1 + A0x * gx + effD * KH00;
    const J01 = A0x * gz + effD * KH01;
    const J10 = A0z * gx + effD * KH10;
    const J11 = 1 + A0z * gz + effD * KH11;
    j = J00 * J11 - J01 * J10;
  } else {
    j = 1 + (A0x * gx + A0z * gz) + effD * (Kxx * Hxx + Kzz * Hzz);
  }

  const focus = clampNumber(1 / Math.max(Math.abs(j), 0.35) - 1, 0, 1);
  const turbidity = clampNumber(input.turbidity ?? 0, 0, 1);
  const depthBand = smoothstep(0.08, 0.24, d) * (1 - smoothstep(1.35, 2.5, d));
  const waterAtten = (1 - turbidity) * (1 - turbidity) * Math.exp((-0.45 * d) / s);
  const sunGate = smoothstep(0.06, 0.3, mu);
  const fresnelSun = WATER_SCHLICK_R0 + (1 - WATER_SCHLICK_R0) * Math.pow(1 - clampNumber(mu, 0, 1), 5);
  const trans = 1 - fresnelSun;
  const facing = clampNumber(input.receiverFacing ?? 1, 0, 1);
  const commonGate = depthBand * waterAtten * sunGate * trans * facing;

  const slopeMag = Math.hypot(gx, gz);
  const slopeFade = 1 - smoothstep(0.35, 0.95, slopeMag);
  const footprintFade = 1 - smoothstep(0.75, 1.75, input.texelFootprint ?? 0);
  const discFade = 1 - smoothstep(0.18, 0.55, input.depthDiscontinuity ?? 0);
  const wetGate = clampNumber(input.wetGate ?? 1, 0, 1);
  const intensity = clampNumber(input.intensity, 0, 2);

  const focusGain = focus * intensity * commonGate * wetGate * slopeFade * footprintFade * discFade;
  const shimmerVal = clampNumber(input.shimmer ?? 0, 0, 1);
  const shimmerGain =
    Math.min(WATER_MAX_SHIMMER_GAIN, shimmerVal * WATER_MAX_SHIMMER_GAIN * Math.min(1, intensity)) *
    commonGate *
    discFade;

  const exposure = Math.max(input.exposure ?? 1, 1e-4);
  const C = Math.max(input.receiverMaxRgb, 0);
  const headroomCap = Math.max(0, 0.9 / exposure - C) / Math.max(C, 1e-4);
  const totalGain = Math.min(Math.min(focusGain + shimmerGain, WATER_MAX_CAUSTIC_GAIN), headroomCap);

  return {
    j,
    focus,
    focusGain,
    shimmerGain,
    totalGain,
    headroomCap,
    A0: [A0x, A0z],
  };
}

/**
 * Generates GLSL uniforms & helper functions for Option A analytical caustics.
 * Returns an empty string when `mode === "off"` so disabled games compile zero caustic instructions.
 */
export function buildCausticsGlsl(mode: CausticsShaderMode): string {
  if (mode === "off") return "";

  const baseUniforms = `
  uniform float uCausticsIntensity;
  uniform float uCausticsTurbidity;
  uniform float uCausticsTime;
  uniform float uExposure;
`;

  if (mode === "software") {
    return `${baseUniforms}
  uniform vec3 uLight;

  float evalCausticShimmerOnly(vec2 worldXZ, float d, vec3 receiverColor) {
    // Compute derivatives in coherent flow before any gating.
    float phi1 = dot(worldXZ, vec2(0.8660254, 0.5)) * 3.6959914 - uCausticsTime * 1.35;
    float phi2 = dot(worldXZ, vec2(-0.5, 0.8660254)) * 7.3919827 + uCausticsTime * 1.85;
    float fw1 = fwidth(phi1);
    float fw2 = fwidth(phi2);

    vec3 L = normalize(uLight);
    float eta = 0.7501875;
    float mu = max(L.y, 0.0);
    float s = sqrt(max(1.0 - eta * eta * (1.0 - mu * mu), 0.0001));
    float depthBand = smoothstep(0.08, 0.24, d) * (1.0 - smoothstep(1.35, 2.5, d));
    float turb = 1.0 - uCausticsTurbidity;
    float waterAtten = turb * turb * exp(-0.45 * d / s);
    float sunGate = smoothstep(0.06, 0.30, mu);
    float fresnelSun = 0.0204 + 0.9796 * pow(1.0 - clamp(mu, 0.0, 1.0), 5.0);
    float trans = 1.0 - fresnelSun;
    float commonGate = depthBand * waterAtten * sunGate * trans;

    float r1 = (1.0 - smoothstep(0.06, 0.20 + min(0.35, fw1), abs(sin(phi1))))
      * (1.0 - smoothstep(1.5707963, 3.1415926, fw1));
    float r2 = (1.0 - smoothstep(0.06, 0.20 + min(0.35, fw2), abs(sin(phi2))))
      * (1.0 - smoothstep(1.5707963, 3.1415926, fw2));
    float shimmer = 0.5 * (r1 + r2);
    float shimmerGain = min(0.02, shimmer * 0.02 * min(1.0, uCausticsIntensity)) * commonGate;

    float maxRgb = max(receiverColor.r, max(receiverColor.g, receiverColor.b));
    float headroom = max(0.0, 0.9 / max(uExposure, 0.0001) - maxRgb) / max(maxRgb, 0.0001);
    return min(min(shimmerGain, 0.25), headroom);
  }
`;
  }

  const jacobianBlock =
    mode === "full"
      ? `
    float hPP = texture2D(uHeight, qUvClamped + vec2( uTexel.x,  uTexel.y)).r * scaleH;
    float hPM = texture2D(uHeight, qUvClamped + vec2( uTexel.x, -uTexel.y)).r * scaleH;
    float hMP = texture2D(uHeight, qUvClamped + vec2(-uTexel.x,  uTexel.y)).r * scaleH;
    float hMM = texture2D(uHeight, qUvClamped + vec2(-uTexel.x, -uTexel.y)).r * scaleH;
    float Hxz = (hPP - hPM - hMP + hMM) / (4.0 * dx * dz);
    float KH00 = Kxx * Hxx + Kxz * Hxz;
    float KH01 = Kxx * Hxz + Kxz * Hzz;
    float KH10 = Kxz * Hxx + Kzz * Hxz;
    float KH11 = Kxz * Hxz + Kzz * Hzz;
    float J00 = 1.0 + A0.x * g.x + effD * KH00;
    float J01 =       A0.x * g.y + effD * KH01;
    float J10 =       A0.y * g.x + effD * KH10;
    float J11 = 1.0 + A0.y * g.y + effD * KH11;
    float j = J00 * J11 - J01 * J10;
`
      : `
    float j = 1.0 + dot(A0, g) + effD * (Kxx * Hxx + Kzz * Hzz);
`;

  return `${baseUniforms}
  uniform float uHeightScale;
  uniform vec2 uFieldCell;
  uniform mat4 uInvViewProj;

  float evalAnalyticalCaustics(
    vec3 receiverP,
    float d,
    float validHit,
    float facingWeight,
    float depthDiscontinuity,
    vec3 receiverColor
  ) {
    // All screen-space derivatives run in coherent flow BEFORE divergent gating.
    vec3 L = normalize(uLight);
    float eta = 0.7501875;
    float mu = max(L.y, 0.0);
    vec2 l = L.xz;
    float s = sqrt(max(1.0 - eta * eta * (1.0 - mu * mu), 0.0001));
    vec2 A0 = -eta * l / s;

    float safeD = max(0.0, d);
    vec2 q = receiverP.xz - safeD * A0;
    vec2 qUv = fieldUV(q);
    vec2 fwQUv = max(abs(dFdx(qUv)), abs(dFdy(qUv)));
    float texelFootprint = max(fwQUv.x / max(uTexel.x, 1e-5), fwQUv.y / max(uTexel.y, 1e-5));
    float fwDepth = max(fwidth(safeD), depthDiscontinuity);

    float phi1 = dot(receiverP.xz, vec2(0.8660254, 0.5)) * 3.6959914 - uCausticsTime * 1.35;
    float phi2 = dot(receiverP.xz, vec2(-0.5, 0.8660254)) * 7.3919827 + uCausticsTime * 1.85;
    float fw1 = fwidth(phi1);
    float fw2 = fwidth(phi2);

    float depthBand = smoothstep(0.08, 0.24, safeD) * (1.0 - smoothstep(1.35, 2.5, safeD));
    float turb = 1.0 - uCausticsTurbidity;
    float waterAtten = turb * turb * exp(-0.45 * safeD / s);
    float sunGate = smoothstep(0.06, 0.30, mu);
    float fresnelSun = 0.0204 + 0.9796 * pow(1.0 - clamp(mu, 0.0, 1.0), 5.0);
    float trans = 1.0 - fresnelSun;
    float discFade = 1.0 - smoothstep(0.18, 0.55, fwDepth);
    float commonGate = validHit * depthBand * waterAtten * sunGate * trans * facingWeight * discFade;

    float r1 = (1.0 - smoothstep(0.06, 0.20 + min(0.35, fw1), abs(sin(phi1))))
      * (1.0 - smoothstep(1.5707963, 3.1415926, fw1));
    float r2 = (1.0 - smoothstep(0.06, 0.20 + min(0.35, fw2), abs(sin(phi2))))
      * (1.0 - smoothstep(1.5707963, 3.1415926, fw2));
    float shimmer = 0.5 * (r1 + r2);
    float shimmerGain = min(0.02, shimmer * 0.02 * min(1.0, uCausticsIntensity)) * commonGate;

    // One-cell stencil margin inside wet wave field.
    vec2 margin = uTexel * 1.5;
    float inField = step(margin.x, qUv.x) * step(qUv.x, 1.0 - margin.x)
      * step(margin.y, qUv.y) * step(qUv.y, 1.0 - margin.y);
    vec2 qUvClamped = clamp(qUv, margin, 1.0 - margin);
    float entryDepth = sampleBathymetry(qUvClamped);
    float wetGate = inField * smoothstep(0.02, 0.14, entryDepth);

    float scaleH = uHeightScale * uWaves;
    float hC = texture2D(uHeight, qUvClamped).r * scaleH;
    float hE = texture2D(uHeight, qUvClamped + vec2(uTexel.x, 0.0)).r * scaleH;
    float hW = texture2D(uHeight, qUvClamped - vec2(uTexel.x, 0.0)).r * scaleH;
    float hS = texture2D(uHeight, qUvClamped + vec2(0.0, uTexel.y)).r * scaleH;
    float hN = texture2D(uHeight, qUvClamped - vec2(0.0, uTexel.y)).r * scaleH;

    float dx = uFieldCell.x;
    float dz = uFieldCell.y;
    vec2 g = vec2((hE - hW) / (2.0 * dx), (hS - hN) / (2.0 * dz));
    float Hxx = (hE - 2.0 * hC + hW) / (dx * dx);
    float Hzz = (hS - 2.0 * hC + hN) / (dz * dz);

    float kScale = 1.0 - eta * mu / s;
    float llFactor = (eta * eta) / (s * s);
    float Kxx = kScale * (1.0 + llFactor * l.x * l.x);
    float Kzz = kScale * (1.0 + llFactor * l.y * l.y);
    float Kxz = kScale * (llFactor * l.x * l.y);
    float effD = max(0.0, safeD + hC);
${jacobianBlock}
    float focus = clamp(1.0 / max(abs(j), 0.35) - 1.0, 0.0, 1.0);
    float slopeFade = 1.0 - smoothstep(0.35, 0.95, length(g));
    float footprintFade = 1.0 - smoothstep(0.75, 1.75, texelFootprint);
    float focusGain = focus * uCausticsIntensity * commonGate * wetGate * slopeFade * footprintFade;

    float maxRgb = max(receiverColor.r, max(receiverColor.g, receiverColor.b));
    float headroom = max(0.0, 0.9 / max(uExposure, 0.0001) - maxRgb) / max(maxRgb, 0.0001);
    return min(min(focusGain + shimmerGain, 0.25), headroom);
  }
`;
}
