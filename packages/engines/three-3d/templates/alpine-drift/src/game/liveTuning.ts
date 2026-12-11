import type { AlpineTuning } from "./types.js";

/** UI speed is m/s. The imported simulation uses two caps and flight yaw in degrees/s. */
export function webGpuPhysicsTuning(tuning: AlpineTuning) {
  const speed = Math.min(52, Math.max(18, tuning.carveSpeed)) / 32;
  const grip = Math.min(2, Math.max(0.6, tuning.turnGrip));
  const thrust = Math.min(2.2, Math.max(0.6, tuning.jetpackThrust));
  return { speedCapFlat: 27 * speed, speedCapDescent: 42 * speed, landCarryMax: 42 * speed,
    carveGain: 1.75 * grip, jetYawRate: 150 * grip, jetAccel: 46 * thrust };
}
