import * as THREE from 'three';

export type ShotMode = 'chase' | 'drift' | 'nitro' | 'showroom';

export interface CarState {
  pos: THREE.Vector3;
  heading: number; // radians, 0 faces -Z
  visualYaw: number; // heading + drift slip angle
  speed: number; // m/s
  steer: number; // -1..1
  driftAmount: number; // 0..1
  driftDir: number; // -1..1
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
