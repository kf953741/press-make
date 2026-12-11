import * as THREE from 'three';

export type CameraViewMode = 'chase' | 'close' | 'hood';
export type PlayMode = 'racing' | 'cruise' | 'showroom';
export type RacePhase = 'countdown' | 'racing' | 'finished' | 'cruise';
export type ShotMode = 'chase' | 'drift' | 'nitro' | 'showroom';

export interface CarState {
  pos: THREE.Vector3;
  heading: number; // radians, 0 faces -Z
  visualYaw: number; // heading + drift slip angle
  speed: number; // m/s
  steer: number; // -1..1
  slipAngle: number; // signed continuous drift slip angle (radians)
  driftAmount: number; // 0..1
  driftDir: number; // -1..1 continuous smoothed drift side
  nitroAmount: number; // 0..1
  nitroActive: boolean;
  braking: boolean;
  wheelSpin: number;
  bodyPitch: number;
  bodyRoll: number;
  forward: THREE.Vector3;
  right: THREE.Vector3;
  rearLeftWorld: THREE.Vector3;
  rearRightWorld: THREE.Vector3;
  exhaustCenterWorld: THREE.Vector3;
  exhaustLeftWorld: THREE.Vector3;
  exhaustRightWorld: THREE.Vector3;
  tailLeftWorld: THREE.Vector3;
  tailRightWorld: THREE.Vector3;
}

export interface RacerState extends CarState {
  id: string;
  name: string;
  isPlayer: boolean;
  colorHex: string;
  s: number; // arc-length along closed track [0, trackLength)
  lateral: number; // signed lateral offset from centerline (m)
  lateralVel: number;
  lap: number; // 1-based current lap
  nextCheckpoint: number; // 0, 1, 2 (then cross s=0 for lap completion)
  totalProgress: number; // continuous meters driven from start line
  finished: boolean;
  finishTime: number;
  lapStartTime: number;
  bestLapTime: number;
  padBoostTimer: number;
  driftChainCharge: number;
  driftDistance: number;
  maxSpeedKmh: number;
  wrongWay: boolean;
  aiTargetLateral: number;
  aiBasePace: number;
  aiSkillSeed: number;
}

export interface BoostPadDef {
  id: number;
  s: number;
  lateral: number;
  width: number;
  length: number;
  pos: THREE.Vector3;
  heading: number;
}

export interface CheckpointDef {
  index: number;
  s: number;
  label: string;
  pos: THREE.Vector3;
  heading: number;
}

export interface TrackSample {
  s: number;
  pos: THREE.Vector3;
  tangent: THREE.Vector3;
  right: THREE.Vector3;
  heading: number;
  curvature: number;
}

export interface TrackProjection {
  s: number;
  lateral: number;
  heading: number;
  curvature: number;
  pos: THREE.Vector3;
  tangent: THREE.Vector3;
  right: THREE.Vector3;
  distSq: number;
}

export interface TuningValues {
  laps: number;
  aiDifficulty: number;
  driftAssist: boolean;
  nitroPower: number;
  roadWetness: number;
  reducedMotion: boolean;
}

export interface AssetManifest {
  supercar?: {
    path?: string;
    length?: number;
    width?: number;
    height?: number;
    wheels?: string[];
    materials?: string[];
    exhausts?: [number, number, number][];
    taillights?: [number, number, number][];
  };
  city?: {
    path?: string;
    nodes?: string[];
  };
  [key: string]: unknown;
}
