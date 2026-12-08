/**
 * First-Party Original CC0-1.0 Humanoid Fighting & Locomotion Motion Pack.
 *
 * Dedication: All animation definitions, keyframe curves, combat IK targets, and authored poses
 * in this file are original first-party works dedicated to the public domain under CC0 1.0 Universal
 * (https://creativecommons.org/publicdomain/zero/1.0/). Zero Mixamo or third-party proprietary motion data.
 *
 * Combat timing alignment with `DEFAULT_CHARACTER_MOVES` (60 Hz fixed sim ticks):
 * - `light_attack`:  4 startup / 4 active / 8 recovery  (16 ticks = 0.2667s)
 * - `heavy_attack`:  9 startup / 5 active / 14 recovery (28 ticks = 0.4667s)
 * - `special_attack`: 12 startup / 8 active / 18 recovery (38 ticks = 0.6333s)
 * - `hit`:           0 startup / 0 active / 14 recovery (14 ticks = 0.2333s)
 * - `ko`:            0 startup / 0 active / 30 recovery + hold (42 ticks = 0.7000s)
 */

import {
  clamp,
  lerp,
  qFromAxisAngle,
  qFromEulerXYZ,
  qMul,
  qNormalize,
  QUAT_IDENTITY,
  smoothstep,
  VEC3_X,
  VEC3_Y,
  VEC3_Z,
} from "./math.js";
import { buildFittedSkeletonFromLandmarks } from "./pose-fitter.js";
import {
  CANONICAL_22_JOINT_INDEX,
  CANONICAL_22_JOINTS,
  CC0_MOTION_PACK_VERSION,
  type Canonical22JointName,
  type CanonicalClipName,
  type FittedSkeleton,
  type HumanoidLandmarks,
  type Quat,
  type Vec3,
} from "./types.js";

export interface CombatIkHandTarget {
  /** Target wrist/grip position in normalized character space (fractions of actor height H; +X left, +Y up, +Z front). */
  readonly wristPosH: Vec3;
  /** Elbow pole direction in character space. */
  readonly poleDir: Vec3;
  /** Blend weight in [0, 1]. */
  readonly weight: number;
  /** Clavicle assist fraction in [0, 0.5]. */
  readonly clavicleAssist?: number;
  /** Optional explicit terminal hand/blade roll angle (radians) around forearm axis. */
  readonly wristRollRad?: number;
  /** Optional desired forward aim direction of blade/palm in character space. */
  readonly aimDir?: Vec3;
}

export interface MotionFrameSpec {
  readonly timeSec: number;
  /** Canonical local rotation overrides `L_s(t)` per joint (default `QUAT_IDENTITY` on canonical source rest). */
  readonly jointRotations: Readonly<Partial<Record<Canonical22JointName, Quat>>>;
  /** Source hip model-space displacement in fractions of canonical height `H` (`d_s / H_s`). */
  readonly hipOffsetH: Vec3;
  /** Whether left/right feet should be IK-planted to rest ground anchors on this frame. */
  readonly plantLeftFoot: boolean;
  readonly plantRightFoot: boolean;
  /** Optional character-space 2-bone combat IK targets for arms (eliminates A-pose vs T-pose combat drift). */
  readonly leftHandIk?: CombatIkHandTarget;
  readonly rightHandIk?: CombatIkHandTarget;
  /** Optional model-space head aim rotation (retains gaze direction via world-frame retargeting). */
  readonly headWorldAim?: Quat;
}

export interface MotionClipDefinition {
  readonly name: CanonicalClipName;
  readonly runtimeSlot: string;
  readonly durationSec: number;
  readonly loop: boolean;
  readonly clampLastFrame: boolean;
  readonly inPlace: boolean;
  readonly referenceSpeedMps: number;
  readonly sampleRateHz: 30 | 60;
  readonly airbornePhases?: readonly [takeoff: number, landing: number];
  readonly markers?: {
    readonly startupTicks: number;
    readonly activeTicks: number;
    readonly recoveryTicks: number;
  };
  readonly sampleFrame: (timeSec: number, durationSec: number) => MotionFrameSpec;
}

export const CC0_PACK_LICENSE = "CC0-1.0";
export const CC0_PACK_REFERENCE_HEIGHT = 1.75;

/** Canonical neutral standing source skeleton (`H = 1.75 m`, straight symmetric T-pose rest for clean basis authoring). */
export function createCanonicalSourceSkeleton(): FittedSkeleton {
  const H = CC0_PACK_REFERENCE_HEIGHT;
  const landmarks: HumanoidLandmarks = {
    head: [0, 0.905 * H, 0],
    neck: [0, 0.835 * H, 0],
    pelvis: [0, 0.52 * H, 0],
    shoulderL: [0.125 * H, 0.80 * H, 0],
    elbowL: [0.285 * H, 0.80 * H, 0],
    wristL: [0.435 * H, 0.80 * H, 0],
    kneeL: [0.095 * H, 0.28 * H, 0],
    ankleL: [0.095 * H, 0.055 * H, 0],
    shoulderR: [-0.125 * H, 0.80 * H, 0],
    elbowR: [-0.285 * H, 0.80 * H, 0],
    wristR: [-0.435 * H, 0.80 * H, 0],
    kneeR: [-0.095 * H, 0.28 * H, 0],
    ankleR: [-0.095 * H, 0.055 * H, 0],
  };
  return buildFittedSkeletonFromLandmarks(landmarks, H, 0, "t-pose");
}

function v3Mix(a: Vec3, b: Vec3, t: number): Vec3 {
  return [lerp(a[0], b[0], t), lerp(a[1], b[1], t), lerp(a[2], b[2], t)];
}

/** Piecewise smooth keyframe interpolation over `[0..1]` phase points. */
function evalCurve1(phase: number, keys: readonly (readonly [number, number])[]): number {
  if (phase <= keys[0]![0]) return keys[0]![1];
  for (let i = 1; i < keys.length; i++) {
    const [t0, v0] = keys[i - 1]!;
    const [t1, v1] = keys[i]!;
    if (phase <= t1) {
      const u = smoothstep(t0, t1, phase);
      return lerp(v0, v1, u);
    }
  }
  return keys[keys.length - 1]![1];
}

function evalCurveVec3(phase: number, keys: readonly (readonly [number, Vec3])[]): Vec3 {
  if (phase <= keys[0]![0]) return keys[0]![1];
  for (let i = 1; i < keys.length; i++) {
    const [t0, v0] = keys[i - 1]!;
    const [t1, v1] = keys[i]!;
    if (phase <= t1) {
      const u = smoothstep(t0, t1, phase);
      return v3Mix(v0, v1, u);
    }
  }
  return keys[keys.length - 1]![1];
}

const TAU = Math.PI * 2;
const TICK = 1 / 60;

// --- 1. IDLE (2.0s loop, fighting stance with breathing & subtle guard poise) ---
const IDLE_CLIP: MotionClipDefinition = {
  name: "idle",
  runtimeSlot: "idle",
  durationSec: 2.0,
  loop: true,
  clampLastFrame: false,
  inPlace: true,
  referenceSpeedMps: 0,
  sampleRateHz: 30,
  sampleFrame(timeSec, durationSec) {
    const p = (timeSec % durationSec) / durationSec;
    const breath = Math.sin(p * TAU);
    const sway = Math.sin(p * TAU + 0.4);
    const bob = -0.022 + 0.009 * breath;

    return {
      timeSec,
      hipOffsetH: [0.004 * sway, bob, 0],
      plantLeftFoot: true,
      plantRightFoot: true,
      jointRotations: {
        hips: qFromEulerXYZ(0.05, 0.14 + 0.02 * sway, 0),
        spine: qFromEulerXYZ(0.04 + 0.015 * breath, -0.05, 0),
        spine1: qFromEulerXYZ(0.03 + 0.02 * breath, -0.05, 0),
        spine2: qFromEulerXYZ(-0.02 - 0.02 * breath, -0.04, 0),
        neck: qFromEulerXYZ(-0.03, -0.02, 0),
        head: qFromEulerXYZ(-0.02, -0.03, 0),
        // Slight athletic knee flex (refined cleanly by planted foot IK)
        thigh_l: qFromEulerXYZ(-0.18, 0.08, 0.04),
        calf_l: qFromEulerXYZ(0.32, 0, 0),
        thigh_r: qFromEulerXYZ(-0.20, -0.08, -0.04),
        calf_r: qFromEulerXYZ(0.34, 0, 0),
      },
      leftHandIk: {
        wristPosH: [0.13, 0.70 + 0.014 * breath, 0.24],
        poleDir: [0.55, -0.65, -0.50],
        weight: 1,
        clavicleAssist: 0.15,
      },
      rightHandIk: {
        wristPosH: [-0.15, 0.65 + 0.012 * breath, 0.20],
        poleDir: [-0.55, -0.65, -0.50],
        weight: 1,
        clavicleAssist: 0.15,
        wristRollRad: 0.22,
      },
    };
  },
};

// --- 2. WALK (1.0s loop, crisp martial stride with opposing arm/torso swing) ---
const WALK_CLIP: MotionClipDefinition = {
  name: "walk",
  runtimeSlot: "move",
  durationSec: 1.0,
  loop: true,
  clampLastFrame: false,
  inPlace: true,
  referenceSpeedMps: 1.55,
  sampleRateHz: 30,
  sampleFrame(timeSec, durationSec) {
    const p = (timeSec % durationSec) / durationSec;
    const th = p * TAU;
    const s = Math.sin(th);
    const c = Math.cos(th);
    const hipBob = -0.026 + 0.022 * Math.abs(Math.sin(th));

    const lThighPitch = -0.44 * s - 0.05;
    const rThighPitch = 0.44 * s - 0.05;
    const lKneeFlex = 0.10 + 0.65 * Math.max(0, Math.sin(th + 0.65));
    const rKneeFlex = 0.10 + 0.65 * Math.max(0, Math.sin(th + Math.PI + 0.65));
    const lFootPitch = -0.22 * c;
    const rFootPitch = 0.22 * c;

    return {
      timeSec,
      hipOffsetH: [0, hipBob, 0],
      plantLeftFoot: false,
      plantRightFoot: false,
      jointRotations: {
        hips: qFromEulerXYZ(0.06, 0.12 * s, -0.04 * c),
        spine: qFromEulerXYZ(0.05, -0.07 * s, 0.02 * c),
        spine1: qFromEulerXYZ(0.04, -0.08 * s, 0.02 * c),
        spine2: qFromEulerXYZ(0.02, -0.06 * s, 0),
        neck: qFromEulerXYZ(-0.04, 0.05 * s, 0),
        head: qFromEulerXYZ(-0.03, 0.04 * s, 0),
        thigh_l: qFromEulerXYZ(lThighPitch, 0, 0.02),
        calf_l: qFromEulerXYZ(lKneeFlex, 0, 0),
        foot_l: qFromEulerXYZ(lFootPitch, 0, 0),
        toe_l: qFromEulerXYZ(Math.max(0, -lFootPitch * 0.5), 0, 0),
        thigh_r: qFromEulerXYZ(rThighPitch, 0, -0.02),
        calf_r: qFromEulerXYZ(rKneeFlex, 0, 0),
        foot_r: qFromEulerXYZ(rFootPitch, 0, 0),
        toe_r: qFromEulerXYZ(Math.max(0, -rFootPitch * 0.5), 0, 0),
      },
      // Opposing natural arm swing via IK so both A-pose and T-pose arms drop cleanly to sides and swing!
      leftHandIk: {
        wristPosH: [0.19, 0.53 + 0.04 * Math.max(0, -s), -0.15 * s + 0.04],
        poleDir: [0.35, -0.35, -0.85],
        weight: 1,
        clavicleAssist: 0.12,
      },
      rightHandIk: {
        wristPosH: [-0.19, 0.53 + 0.04 * Math.max(0, s), 0.15 * s + 0.04],
        poleDir: [-0.35, -0.35, -0.85],
        weight: 1,
        clavicleAssist: 0.12,
      },
    };
  },
};

// --- 3. RUN (0.7s loop, athletic sprint with forward lean & deep knee/arm drive) ---
const RUN_CLIP: MotionClipDefinition = {
  name: "run",
  runtimeSlot: "run",
  durationSec: 0.7,
  loop: true,
  clampLastFrame: false,
  inPlace: true,
  referenceSpeedMps: 4.8,
  sampleRateHz: 30,
  sampleFrame(timeSec, durationSec) {
    const p = (timeSec % durationSec) / durationSec;
    const th = p * TAU;
    const s = Math.sin(th);
    const c = Math.cos(th);
    const hipBob = -0.045 + 0.045 * Math.abs(Math.sin(th));

    const lThigh = -0.88 * s - 0.14;
    const rThigh = 0.88 * s - 0.14;
    const lKnee = 0.22 + 1.25 * Math.max(0, Math.sin(th + 0.7));
    const rKnee = 0.22 + 1.25 * Math.max(0, Math.sin(th + Math.PI + 0.7));

    return {
      timeSec,
      hipOffsetH: [0, hipBob, 0],
      plantLeftFoot: false,
      plantRightFoot: false,
      jointRotations: {
        hips: qFromEulerXYZ(0.18, 0.20 * s, -0.06 * c),
        spine: qFromEulerXYZ(0.12, -0.11 * s, 0.03 * c),
        spine1: qFromEulerXYZ(0.10, -0.12 * s, 0.03 * c),
        spine2: qFromEulerXYZ(0.06, -0.10 * s, 0),
        neck: qFromEulerXYZ(-0.16, 0.08 * s, 0),
        head: qFromEulerXYZ(-0.10, 0.06 * s, 0),
        thigh_l: qFromEulerXYZ(lThigh, 0, 0.03),
        calf_l: qFromEulerXYZ(lKnee, 0, 0),
        foot_l: qFromEulerXYZ(-0.35 * c, 0, 0),
        toe_l: qFromEulerXYZ(0.25 * Math.max(0, c), 0, 0),
        thigh_r: qFromEulerXYZ(rThigh, 0, -0.03),
        calf_r: qFromEulerXYZ(rKnee, 0, 0),
        foot_r: qFromEulerXYZ(0.35 * c, 0, 0),
        toe_r: qFromEulerXYZ(0.25 * Math.max(0, -c), 0, 0),
      },
      leftHandIk: {
        wristPosH: [0.16, 0.62 + 0.09 * (-s), -0.22 * s + 0.08],
        poleDir: [0.30, -0.45, -0.85],
        weight: 1,
        clavicleAssist: 0.20,
      },
      rightHandIk: {
        wristPosH: [-0.16, 0.62 + 0.09 * s, 0.22 * s + 0.08],
        poleDir: [-0.30, -0.45, -0.85],
        weight: 1,
        clavicleAssist: 0.20,
      },
    };
  },
};

function isAirborne(timeSec: number, durationSec: number, [takeoff, landing]: readonly [number, number]): boolean {
  // Compare at the stored timeline's precision so the transition keys remain planted.
  const time = Math.fround(timeSec);
  return time > Math.fround(takeoff * durationSec) && time < Math.fround(landing * durationSec);
}

// --- 4. JUMP (0.9s non-loop, crouch -> launch -> airborne tuck -> landing) ---
const JUMP_AIRBORNE_PHASES = [0.22, 0.80] as const;
const JUMP_CLIP: MotionClipDefinition = {
  name: "jump",
  runtimeSlot: "jump",
  durationSec: 0.9,
  loop: false,
  clampLastFrame: false,
  inPlace: true,
  referenceSpeedMps: 0,
  sampleRateHz: 30,
  airbornePhases: JUMP_AIRBORNE_PHASES,
  sampleFrame(timeSec, durationSec) {
    const p = clamp(timeSec / durationSec, 0, 1);
    const hipY = evalCurve1(p, [
      [0.0, -0.02],
      [0.20, -0.14],
      [0.44, 0.16],
      [0.64, 0.12],
      [0.82, -0.11],
      [1.0, -0.02],
    ]);
    const spinePitch = evalCurve1(p, [
      [0.0, 0.06],
      [0.20, 0.28],
      [0.44, -0.08],
      [0.66, 0.12],
      [0.82, 0.24],
      [1.0, 0.06],
    ]);
    const thighPitch = evalCurve1(p, [
      [0.0, -0.18],
      [0.20, -0.78],
      [0.45, -0.42],
      [0.62, -0.95],
      [0.82, -0.68],
      [1.0, -0.18],
    ]);
    const kneeFlex = evalCurve1(p, [
      [0.0, 0.30],
      [0.20, 1.32],
      [0.45, 0.55],
      [0.62, 1.48],
      [0.82, 1.15],
      [1.0, 0.30],
    ]);
    const armY = evalCurve1(p, [
      [0.0, 0.66],
      [0.20, 0.50],
      [0.46, 0.94],
      [0.66, 0.86],
      [0.82, 0.56],
      [1.0, 0.66],
    ]);
    const armZ = evalCurve1(p, [
      [0.0, 0.20],
      [0.20, -0.14],
      [0.46, 0.22],
      [0.66, 0.18],
      [0.82, 0.14],
      [1.0, 0.20],
    ]);
    const planted = !isAirborne(timeSec, durationSec, JUMP_AIRBORNE_PHASES);

    return {
      timeSec,
      hipOffsetH: [0, hipY, 0],
      plantLeftFoot: planted,
      plantRightFoot: planted,
      jointRotations: {
        hips: qFromEulerXYZ(spinePitch * 0.5, 0, 0),
        spine: qFromEulerXYZ(spinePitch * 0.45, 0, 0),
        spine1: qFromEulerXYZ(spinePitch * 0.35, 0, 0),
        spine2: qFromEulerXYZ(spinePitch * 0.2, 0, 0),
        neck: qFromEulerXYZ(-spinePitch * 0.35, 0, 0),
        thigh_l: qFromEulerXYZ(thighPitch, 0.06, 0.05),
        calf_l: qFromEulerXYZ(kneeFlex, 0, 0),
        foot_l: qFromEulerXYZ(-kneeFlex * 0.3, 0, 0),
        thigh_r: qFromEulerXYZ(thighPitch * 0.92, -0.06, -0.05),
        calf_r: qFromEulerXYZ(kneeFlex * 0.92, 0, 0),
        foot_r: qFromEulerXYZ(-kneeFlex * 0.28, 0, 0),
      },
      leftHandIk: {
        wristPosH: [0.22, armY, armZ],
        poleDir: [0.65, -0.35, -0.65],
        weight: 1,
        clavicleAssist: 0.25,
      },
      rightHandIk: {
        wristPosH: [-0.22, armY, armZ],
        poleDir: [-0.65, -0.35, -0.65],
        weight: 1,
        clavicleAssist: 0.25,
      },
    };
  },
};

// --- 5. GUARD / BLOCK (1.2s loop, tight martial defensive shell with IK wrists across face/chest) ---
const GUARD_CLIP: MotionClipDefinition = {
  name: "guard",
  runtimeSlot: "block",
  durationSec: 1.2,
  loop: true,
  clampLastFrame: false,
  inPlace: true,
  referenceSpeedMps: 0,
  sampleRateHz: 30,
  sampleFrame(timeSec, durationSec) {
    const p = (timeSec % durationSec) / durationSec;
    const pulse = Math.sin(p * TAU);
    return {
      timeSec,
      hipOffsetH: [0, -0.055 + 0.006 * pulse, -0.02],
      plantLeftFoot: true,
      plantRightFoot: true,
      jointRotations: {
        hips: qFromEulerXYZ(0.10, 0.26, 0),
        spine: qFromEulerXYZ(0.10, -0.08, 0),
        spine1: qFromEulerXYZ(0.08, -0.08, 0),
        spine2: qFromEulerXYZ(0.04, -0.06, 0),
        neck: qFromEulerXYZ(-0.10, -0.06, 0),
        head: qFromEulerXYZ(-0.06, -0.06, 0),
        thigh_l: qFromEulerXYZ(-0.34, 0.12, 0.06),
        calf_l: qFromEulerXYZ(0.58, 0, 0),
        thigh_r: qFromEulerXYZ(-0.38, -0.10, -0.06),
        calf_r: qFromEulerXYZ(0.62, 0, 0),
      },
      // Left forearm shields head/jaw, right hand holds diagonal cross-guard in front of chest
      leftHandIk: {
        wristPosH: [0.07, 0.80 + 0.008 * pulse, 0.24],
        poleDir: [0.75, -0.55, 0.20],
        weight: 1,
        clavicleAssist: 0.25,
        wristRollRad: -0.35,
      },
      rightHandIk: {
        wristPosH: [-0.04, 0.73 + 0.008 * pulse, 0.27],
        poleDir: [-0.70, -0.60, 0.15],
        weight: 1,
        clavicleAssist: 0.25,
        wristRollRad: 0.85,
        aimDir: [0.68, 0.62, 0.39],
      },
    };
  },
};

// --- 6. LIGHT ATTACK (4/4/8 = 16 ticks @ 60Hz = 0.2667s, crisp martial jab / palm strike) ---
const LIGHT_ATTACK_CLIP: MotionClipDefinition = {
  name: "light_attack",
  runtimeSlot: "light",
  durationSec: 16 * TICK,
  loop: false,
  clampLastFrame: false,
  inPlace: true,
  referenceSpeedMps: 0,
  sampleRateHz: 60,
  markers: { startupTicks: 4, activeTicks: 4, recoveryTicks: 8 },
  sampleFrame(timeSec, durationSec) {
    const p = clamp(timeSec / durationSec, 0, 1);
    // Startup: 0..0.25 (ticks 0..4), Active: 0.25..0.50 (ticks 4..8), Recovery: 0.50..1.0 (ticks 8..16)
    const torsoTwist = evalCurve1(p, [
      [0.0, 0.14],
      [0.20, -0.32],
      [0.36, 0.62],
      [0.50, 0.56],
      [1.0, 0.14],
    ]);
    const torsoLean = evalCurve1(p, [
      [0.0, 0.05],
      [0.20, 0.02],
      [0.38, 0.22],
      [0.52, 0.18],
      [1.0, 0.05],
    ]);
    const hipY = evalCurve1(p, [
      [0.0, -0.025],
      [0.20, -0.045],
      [0.38, -0.055],
      [1.0, -0.025],
    ]);
    const rightWrist = evalCurveVec3(p, [
      [0.0, [-0.15, 0.66, 0.20]],
      [0.20, [-0.24, 0.72, 0.04]],  // tight chamber windup
      [0.36, [-0.02, 0.77, 0.406]], // active jab peak
      [0.50, [-0.04, 0.76, 0.397]], // active hold
      [0.75, [-0.12, 0.70, 0.26]],
      [1.0, [-0.15, 0.66, 0.20]],
    ]);
    const leftWrist = evalCurveVec3(p, [
      [0.0, [0.13, 0.70, 0.24]],
      [0.20, [0.10, 0.75, 0.28]],
      [0.38, [0.15, 0.72, 0.14]],   // off-hand retracts tightly for torque
      [1.0, [0.13, 0.70, 0.24]],
    ]);
    const wristRoll = evalCurve1(p, [
      [0.0, 0.20],
      [0.20, -0.40],
      [0.38, 0.95],
      [1.0, 0.20],
    ]);

    return {
      timeSec,
      hipOffsetH: [0, hipY, 0],
      plantLeftFoot: true,
      plantRightFoot: true,
      jointRotations: {
        hips: qFromEulerXYZ(torsoLean * 0.35, torsoTwist * 0.35, 0),
        spine: qFromEulerXYZ(torsoLean * 0.35, torsoTwist * 0.30, 0),
        spine1: qFromEulerXYZ(torsoLean * 0.30, torsoTwist * 0.35, 0),
        spine2: qFromEulerXYZ(torsoLean * 0.20, torsoTwist * 0.30, 0),
        neck: qFromEulerXYZ(-torsoLean * 0.4, -torsoTwist * 0.45, 0),
        head: qFromEulerXYZ(-torsoLean * 0.3, -torsoTwist * 0.40, 0),
        thigh_l: qFromEulerXYZ(-0.24, 0.08, 0.04),
        calf_l: qFromEulerXYZ(0.42, 0, 0),
        thigh_r: qFromEulerXYZ(-0.26, -0.08, -0.04),
        calf_r: qFromEulerXYZ(0.44, 0, 0),
      },
      rightHandIk: {
        wristPosH: rightWrist,
        poleDir: [-0.85, -0.35, -0.35],
        weight: 1,
        clavicleAssist: 0.35,
        wristRollRad: wristRoll,
        aimDir: evalCurveVec3(p, [
          [0, [0.30, 0.18, 0.94]], [0.22, [0.16, 0.40, 0.89]],
          [0.38, [0.06, 0.06, 1]], [1, [0.30, 0.18, 0.94]],
        ]),
      },
      leftHandIk: {
        wristPosH: leftWrist,
        poleDir: [0.65, -0.55, -0.50],
        weight: 1,
        clavicleAssist: 0.15,
      },
    };
  },
};

// --- 7. HEAVY ATTACK (9/5/14 = 28 ticks @ 60Hz = 0.4667s, full-body overhead diagonal slash) ---
const HEAVY_ATTACK_CLIP: MotionClipDefinition = {
  name: "heavy_attack",
  runtimeSlot: "heavy",
  durationSec: 28 * TICK,
  loop: false,
  clampLastFrame: false,
  inPlace: true,
  referenceSpeedMps: 0,
  sampleRateHz: 60,
  markers: { startupTicks: 9, activeTicks: 5, recoveryTicks: 14 },
  sampleFrame(timeSec, durationSec) {
    const p = clamp(timeSec / durationSec, 0, 1);
    // Startup: 0..9/28 (0..0.321), Active: 9/28..14/28 (0.321..0.500), Recovery: 0.500..1.0
    const torsoTwist = evalCurve1(p, [
      [0.0, 0.14],
      [0.28, -0.68],  // deep right windup coil
      [0.41, 0.45],   // impact cleave across center!
      [0.54, 0.82],   // heavy follow-through
      [0.78, 0.35],
      [1.0, 0.14],
    ]);
    const torsoPitch = evalCurve1(p, [
      [0.0, 0.06],
      [0.28, -0.18],  // arch back on high overhead draw
      [0.42, 0.24],   // snap forward into cleave
      [0.54, 0.30],
      [1.0, 0.06],
    ]);
    const hipY = evalCurve1(p, [
      [0.0, -0.025],
      [0.28, -0.012], // athletic knee bend during overhead draw (both feet planted)
      [0.44, -0.085], // drop weight into impact
      [0.58, -0.075],
      [1.0, -0.025],
    ]);
    const rightWrist = evalCurveVec3(p, [
      [0.0, [-0.15, 0.66, 0.20]],
      [0.28, [-0.24, 0.99, -0.04]],  // overhead right draw
      [0.36, [-0.08, 0.869, 0.285]], // start of active slash arc
      [0.44, [0.038, 0.68, 0.407]],  // impact plane
      [0.54, [0.181, 0.485, 0.275]], // low-left diagonal follow-through
      [0.78, [0.04, 0.56, 0.26]],
      [1.0, [-0.15, 0.66, 0.20]],
    ]);
    const leftWrist = evalCurveVec3(p, [
      [0.0, [0.13, 0.70, 0.24]],
      [0.28, [0.16, 0.78, 0.30]],
      [0.44, [0.28, 0.64, -0.08]],   // counterbalance left arm back
      [0.56, [0.30, 0.58, -0.14]],
      [1.0, [0.13, 0.70, 0.24]],
    ]);
    const bladeRoll = evalCurve1(p, [
      [0.0, 0.22],
      [0.28, -0.55],
      [0.44, 1.15],   // aligned blade edge sweeping across impact plane
      [0.56, 1.30],
      [1.0, 0.22],
    ]);

    return {
      timeSec,
      hipOffsetH: [0, hipY, 0],
      plantLeftFoot: true,
      plantRightFoot: true,
      jointRotations: {
        hips: qFromEulerXYZ(torsoPitch * 0.30, torsoTwist * 0.30, 0),
        spine: qFromEulerXYZ(torsoPitch * 0.35, torsoTwist * 0.30, 0),
        spine1: qFromEulerXYZ(torsoPitch * 0.35, torsoTwist * 0.35, 0),
        spine2: qFromEulerXYZ(torsoPitch * 0.25, torsoTwist * 0.30, 0),
        neck: qFromEulerXYZ(-torsoPitch * 0.45, -torsoTwist * 0.50, 0),
        head: qFromEulerXYZ(-torsoPitch * 0.30, -torsoTwist * 0.45, 0),
        thigh_l: qFromEulerXYZ(-0.32, 0.10, 0.05),
        calf_l: qFromEulerXYZ(0.52, 0, 0),
        thigh_r: qFromEulerXYZ(-0.34, -0.10, -0.05),
        calf_r: qFromEulerXYZ(0.55, 0, 0),
      },
      rightHandIk: {
        wristPosH: rightWrist,
        poleDir: [-0.75, 0.25, -0.55],
        weight: 1,
        clavicleAssist: 0.42,
        wristRollRad: bladeRoll,
        aimDir: evalCurveVec3(p, [
          [0, [0.45, 0.36, 0.80]], [0.28, [-0.12, 0.87, -0.48]],
          [0.44, [0.78, -0.18, 0.60]], [0.56, [0.73, -0.58, 0.35]],
          [1, [0.45, 0.36, 0.80]],
        ]),
      },
      leftHandIk: {
        wristPosH: leftWrist,
        poleDir: [0.70, -0.40, -0.55],
        weight: 1,
        clavicleAssist: 0.20,
      },
    };
  },
};

// --- 8. SPECIAL ATTACK (12/8/18 = 38 ticks @ 60Hz = 0.6333s, coiled charge -> rising dragon uppercut burst) ---
const SPECIAL_ATTACK_AIRBORNE_PHASES = [0.34, 0.72] as const;
const SPECIAL_ATTACK_CLIP: MotionClipDefinition = {
  name: "special_attack",
  runtimeSlot: "special",
  durationSec: 38 * TICK,
  loop: false,
  clampLastFrame: false,
  inPlace: true,
  referenceSpeedMps: 0,
  sampleRateHz: 60,
  airbornePhases: SPECIAL_ATTACK_AIRBORNE_PHASES,
  markers: { startupTicks: 12, activeTicks: 8, recoveryTicks: 18 },
  sampleFrame(timeSec, durationSec) {
    const p = clamp(timeSec / durationSec, 0, 1);
    // Startup: 0..12/38 (0..0.316), Active: 12/38..20/38 (0.316..0.526), Recovery: 0.526..1.0
    const hipY = evalCurve1(p, [
      [0.0, -0.025],
      [0.28, -0.145],  // deep coiled charge crouch
      [0.44, 0.135],   // explosive rising dragon launch!
      [0.56, 0.115],   // apex hang
      [0.78, -0.085],  // landing compression
      [1.0, -0.025],
    ]);
    const torsoTwist = evalCurve1(p, [
      [0.0, 0.14],
      [0.28, -0.82],   // extreme martial coil
      [0.46, 0.92],    // spiral uppercut whip!
      [0.62, 0.72],
      [1.0, 0.14],
    ]);
    const torsoPitch = evalCurve1(p, [
      [0.0, 0.06],
      [0.28, 0.34],
      [0.46, -0.22],
      [0.78, 0.18],
      [1.0, 0.06],
    ]);
    const rightWrist = evalCurveVec3(p, [
      [0.0, [-0.15, 0.66, 0.20]],
      [0.28, [-0.22, 0.44, 0.04]],   // coiled low energy draw
      [0.37, [-0.048, 0.695, 0.331]], // rising front sweep
      [0.48, [0.06, 1.083, 0.257]],  // overhead dragon uppercut apex
      [0.62, [0.04, 1.02, 0.24]],
      [0.82, [-0.10, 0.72, 0.22]],
      [1.0, [-0.15, 0.66, 0.20]],
    ]);
    const leftWrist = evalCurveVec3(p, [
      [0.0, [0.13, 0.70, 0.24]],
      [0.28, [0.04, 0.48, 0.24]],    // both hands gather charge low
      [0.48, [0.28, 0.62, -0.16]],   // left arm drives back for aerial balance
      [0.78, [0.16, 0.66, 0.20]],
      [1.0, [0.13, 0.70, 0.24]],
    ]);
    const airborne = isAirborne(timeSec, durationSec, SPECIAL_ATTACK_AIRBORNE_PHASES);
    const kneeFlexL = evalCurve1(p, [
      [0.0, 0.32],
      [0.28, 1.25],
      [0.48, 0.42],
      [0.78, 0.98],
      [1.0, 0.32],
    ]);
    const kneeFlexR = evalCurve1(p, [
      [0.0, 0.34],
      [0.28, 1.28],
      [0.48, 1.35],    // signature dragon-punch tucked knee!
      [0.78, 0.95],
      [1.0, 0.34],
    ]);
    const thighR = evalCurve1(p, [
      [0.0, -0.20],
      [0.28, -0.78],
      [0.48, -1.05],   // knee drives high during rising uppercut!
      [0.78, -0.58],
      [1.0, -0.20],
    ]);

    return {
      timeSec,
      hipOffsetH: [0, hipY, 0],
      plantLeftFoot: !airborne,
      plantRightFoot: !airborne,
      jointRotations: {
        hips: qFromEulerXYZ(torsoPitch * 0.30, torsoTwist * 0.35, 0),
        spine: qFromEulerXYZ(torsoPitch * 0.35, torsoTwist * 0.30, 0),
        spine1: qFromEulerXYZ(torsoPitch * 0.35, torsoTwist * 0.30, 0),
        spine2: qFromEulerXYZ(torsoPitch * 0.25, torsoTwist * 0.25, 0),
        neck: qFromEulerXYZ(-torsoPitch * 0.35, -torsoTwist * 0.45, 0),
        head: qFromEulerXYZ(-torsoPitch * 0.20, -torsoTwist * 0.40, 0),
        thigh_l: qFromEulerXYZ(-kneeFlexL * 0.62, 0.08, 0.05),
        calf_l: qFromEulerXYZ(kneeFlexL, 0, 0),
        thigh_r: qFromEulerXYZ(thighR, -0.08, -0.05),
        calf_r: qFromEulerXYZ(kneeFlexR, 0, 0),
      },
      rightHandIk: {
        wristPosH: rightWrist,
        poleDir: [-0.60, -0.35, 0.70],
        weight: 1,
        clavicleAssist: 0.45,
        wristRollRad: evalCurve1(p, [[0.0, 0.2], [0.28, -0.6], [0.48, 1.4], [1.0, 0.2]]),
        aimDir: evalCurveVec3(p, [
          [0, [0.40, 0.24, 0.89]], [0.28, [0.14, -0.68, 0.72]],
          [0.48, [0.14, 0.96, 0.24]], [0.78, [0.26, 0.28, 0.91]],
          [1, [0.40, 0.24, 0.89]],
        ]),
      },
      leftHandIk: {
        wristPosH: leftWrist,
        poleDir: [0.65, -0.45, -0.60],
        weight: 1,
        clavicleAssist: 0.25,
      },
    };
  },
};

// --- 9. HIT (14 ticks @ 60Hz = 0.2333s, sharp directional stagger recoil & snap recovery) ---
const HIT_CLIP: MotionClipDefinition = {
  name: "hit",
  runtimeSlot: "hit",
  durationSec: 14 * TICK,
  loop: false,
  clampLastFrame: false,
  inPlace: true,
  referenceSpeedMps: 0,
  sampleRateHz: 60,
  markers: { startupTicks: 0, activeTicks: 0, recoveryTicks: 14 },
  sampleFrame(timeSec, durationSec) {
    const p = clamp(timeSec / durationSec, 0, 1);
    const shock = evalCurve1(p, [
      [0.0, 0.0],
      [0.24, 1.0],
      [0.52, 0.75],
      [1.0, 0.0],
    ]);
    return {
      timeSec,
      hipOffsetH: [0, -0.025 - 0.045 * shock, -0.065 * shock],
      plantLeftFoot: true,
      plantRightFoot: true,
      jointRotations: {
        hips: qFromEulerXYZ(-0.18 * shock, 0.14 - 0.28 * shock, 0.08 * shock),
        spine: qFromEulerXYZ(-0.24 * shock, -0.10 * shock, 0.05 * shock),
        spine1: qFromEulerXYZ(-0.26 * shock, -0.12 * shock, 0),
        spine2: qFromEulerXYZ(-0.22 * shock, -0.08 * shock, 0),
        neck: qFromEulerXYZ(-0.32 * shock, 0.12 * shock, 0),
        head: qFromEulerXYZ(-0.35 * shock, 0.14 * shock, 0.08 * shock),
        thigh_l: qFromEulerXYZ(-0.22 - 0.18 * shock, 0.08, 0.05),
        calf_l: qFromEulerXYZ(0.36 + 0.30 * shock, 0, 0),
        thigh_r: qFromEulerXYZ(-0.24 - 0.16 * shock, -0.08, -0.05),
        calf_r: qFromEulerXYZ(0.38 + 0.28 * shock, 0, 0),
      },
      leftHandIk: {
        wristPosH: [0.13 + 0.22 * shock, 0.70 + 0.12 * shock, 0.24 - 0.20 * shock],
        poleDir: [0.75, -0.45, -0.45],
        weight: 1,
        clavicleAssist: 0.20,
      },
      rightHandIk: {
        wristPosH: [-0.15 - 0.22 * shock, 0.65 + 0.10 * shock, 0.20 - 0.18 * shock],
        poleDir: [-0.75, -0.45, -0.45],
        weight: 1,
        clavicleAssist: 0.20,
      },
    };
  },
};

// --- 10. KO (30 recovery ticks + 12 hold ticks = 42 ticks @ 60Hz = 0.7000s, collapse & clamp last pose) ---
const KO_CLIP: MotionClipDefinition = {
  name: "ko",
  runtimeSlot: "ko",
  durationSec: 42 * TICK,
  loop: false,
  clampLastFrame: true,
  inPlace: true,
  referenceSpeedMps: 0,
  sampleRateHz: 60,
  markers: { startupTicks: 0, activeTicks: 0, recoveryTicks: 30 },
  sampleFrame(timeSec, durationSec) {
    // Clamp strictly from t >= 30/42 (0.714) onward so final KO pose is rock solid during ko-hold!
    const fallT = clamp(timeSec / (30 * TICK), 0, 1);
    const hipY = evalCurve1(fallT, [
      [0.0, -0.02],
      [0.24, -0.06],
      [0.62, -0.28],
      [0.88, -0.43],
      [1.0, -0.42],
    ]);
    const hipZ = evalCurve1(fallT, [
      [0.0, 0.0],
      [0.35, -0.08],
      [0.85, -0.22],
      [1.0, -0.22],
    ]);
    const bodyPitchBack = evalCurve1(fallT, [
      [0.0, 0.05],
      [0.25, -0.45],
      [0.72, -1.32],
      [0.92, -1.52],
      [1.0, -1.50],
    ]);
    const armOut = evalCurve1(fallT, [
      [0.0, 0.0],
      [0.35, 0.65],
      [1.0, 1.0],
    ]);
    const kneeRelax = evalCurve1(fallT, [
      [0.0, 0.30],
      [0.40, 0.85],
      [0.85, 0.22],
      [1.0, 0.18],
    ]);

    return {
      timeSec,
      hipOffsetH: [0, hipY, hipZ],
      plantLeftFoot: false,
      plantRightFoot: false,
      jointRotations: {
        hips: qFromEulerXYZ(bodyPitchBack, 0.12 * (1 - fallT), 0.10 * fallT),
        spine: qFromEulerXYZ(-0.15 * fallT, 0, 0.04 * fallT),
        spine1: qFromEulerXYZ(-0.10 * fallT, 0, 0),
        spine2: qFromEulerXYZ(0.06 * fallT, 0, 0),
        neck: qFromEulerXYZ(0.18 * fallT, 0.22 * fallT, 0),
        head: qFromEulerXYZ(0.16 * fallT, 0.28 * fallT, 0.15 * fallT),
        // Arms splay naturally outward on ground in supine KO pose
        clavicle_l: qFromEulerXYZ(0, -0.18 * armOut, -0.10 * armOut),
        upperarm_l: qNormalize(qMul(qFromAxisAngle(VEC3_Z, -0.35 - 0.35 * armOut), qFromAxisAngle(VEC3_Y, -0.35 * armOut))),
        lowerarm_l: qFromAxisAngle(VEC3_Y, 0.35 * armOut),
        clavicle_r: qFromEulerXYZ(0, 0.18 * armOut, 0.10 * armOut),
        upperarm_r: qNormalize(qMul(qFromAxisAngle(VEC3_Z, 0.35 + 0.28 * armOut), qFromAxisAngle(VEC3_Y, 0.40 * armOut))),
        lowerarm_r: qFromAxisAngle(VEC3_Y, -0.45 * armOut),
        thigh_l: qFromEulerXYZ(-0.22 * (1 - fallT) + 0.12 * fallT, 0.22 * fallT, 0.18 * fallT),
        calf_l: qFromEulerXYZ(kneeRelax, 0, 0),
        foot_l: qFromEulerXYZ(0.28 * fallT, 0, 0),
        thigh_r: qFromEulerXYZ(-0.24 * (1 - fallT) + 0.06 * fallT, -0.18 * fallT, -0.14 * fallT),
        calf_r: qFromEulerXYZ(kneeRelax * 1.2, 0, 0),
        foot_r: qFromEulerXYZ(0.24 * fallT, 0, 0),
      },
    };
  },
};

export const CC0_MOTION_CLIPS: readonly MotionClipDefinition[] = [
  IDLE_CLIP,
  WALK_CLIP,
  RUN_CLIP,
  JUMP_CLIP,
  GUARD_CLIP,
  LIGHT_ATTACK_CLIP,
  HEAVY_ATTACK_CLIP,
  SPECIAL_ATTACK_CLIP,
  HIT_CLIP,
  KO_CLIP,
];

/** Build keyframes at the clip sample rate, combat markers, and foot plant transitions. */
export function buildClipSampleTimes(clip: MotionClipDefinition): Float32Array {
  const step = 1 / clip.sampleRateHz;
  const duration = Math.fround(clip.durationSec);
  const times = new Set<number>([0, duration]);
  for (let i = 1; i * step < clip.durationSec; i++) {
    times.add(Math.fround(i * step));
  }

  // Guarantee exact combat startup/active/recovery boundary samples!
  if (clip.markers) {
    const tStartup = clip.markers.startupTicks * TICK;
    const tActiveEnd = (clip.markers.startupTicks + clip.markers.activeTicks) * TICK;
    const tRecoveryEnd = (clip.markers.startupTicks + clip.markers.activeTicks + clip.markers.recoveryTicks) * TICK;
    for (const t of [tStartup, tActiveEnd, tRecoveryEnd]) {
      if (t > 0 && t < clip.durationSec) times.add(Math.fround(t));
    }
  }
  for (const phase of clip.airbornePhases ?? []) {
    times.add(Math.fround(phase * clip.durationSec));
  }
  return new Float32Array([...times].sort((a, b) => a - b));
}

export const CC0_MOTION_PACK_MANIFEST = {
  version: CC0_MOTION_PACK_VERSION,
  license: CC0_PACK_LICENSE,
  source: "first-party-original",
  jointCount: CANONICAL_22_JOINTS.length,
  joints: CANONICAL_22_JOINTS,
  clips: CC0_MOTION_CLIPS.map((c) => ({
    name: c.name,
    runtimeSlot: c.runtimeSlot,
    durationSec: c.durationSec,
    loop: c.loop,
    clampLastFrame: c.clampLastFrame,
    inPlace: c.inPlace,
    referenceSpeedMps: c.referenceSpeedMps,
    sampleRateHz: c.sampleRateHz,
    ...(c.markers ? { markers: c.markers } : {}),
  })),
  jointIndices: CANONICAL_22_JOINT_INDEX,
} as const;
