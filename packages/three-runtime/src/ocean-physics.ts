import { ContactBus, type Vec3Tuple } from "./contact-bus.js";
import { FIXED_DT, createSeededRng, safeVehicleTimeStep, type TerrainSample, type TerrainSampler } from "./physics.js";

export interface OceanWaveComponent {
  readonly dirX: number;
  readonly dirZ: number;
  readonly amplitude: number;
  readonly wavelength: number;
  readonly speed: number;
  readonly steepness: number;
  readonly phaseOffset: number;
}

export interface OceanWaveFieldOptions {
  readonly seed?: number;
  readonly waveHeightScale?: number;
  readonly baseLevel?: number;
  readonly swellBoost?: number;
}

export interface OceanWaveSample {
  readonly height: number;
  readonly normal: Vec3Tuple;
  readonly velocity: readonly [number, number];
  readonly crestFactor: number;
  readonly foamFactor: number;
}

export interface OceanWaveShaderParams {
  readonly count: number;
  /** Packed as [dirX, dirZ, amplitude, wavenumber] per component (4 waves). */
  readonly waveA: readonly [number, number, number, number][];
  /** Packed as [speed, steepness, phaseOffset, 0] per component (4 waves). */
  readonly waveB: readonly [number, number, number, number][];
  readonly baseLevel: number;
  readonly waveHeightScale: number;
}

function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

export const OCEAN_FOAM = { crestThreshold: 0.52, crestGain: 2.1, slopeGain: 0.48 } as const;

function positiveWaveScale(value: number, label: string): number {
  if (!Number.isFinite(value) || value <= 0) throw new RangeError(`${label} must be finite and positive`);
  return value;
}

/**
 * Deterministic multi-octave Gerstner-style ocean wave field shared between fixed-step physics
 * and the GPU water shader. Implements TerrainSampler at its current clock so FollowCamera3C
 * and obstacle clearance queries work seamlessly on a living ocean surface.
 */
export class OceanWaveField implements TerrainSampler {
  readonly seed: number;
  readonly baseLevel: number;
  private waveHeightScale: number;
  private currentTime = 0;
  private readonly components: readonly OceanWaveComponent[];

  constructor(opts?: OceanWaveFieldOptions) {
    this.seed = opts?.seed ?? 42;
    this.baseLevel = opts?.baseLevel ?? 0;
    if (!Number.isFinite(this.baseLevel)) throw new RangeError("baseLevel must be finite");
    this.waveHeightScale = clamp(positiveWaveScale(opts?.waveHeightScale ?? 1, "waveHeightScale"), 0.35, 2.0);
    const swell = clamp(positiveWaveScale(opts?.swellBoost ?? 1, "swellBoost"), 0.5, 1.8);
    const rng = createSeededRng(this.seed ^ 0x51a7b3);

    const makeWave = (
      angleDeg: number,
      amplitude: number,
      wavelength: number,
      speed: number,
      steepness: number,
    ): OceanWaveComponent => {
      const jitterRad = ((rng() - 0.5) * 10 * Math.PI) / 180;
      const rad = (angleDeg * Math.PI) / 180 + jitterRad;
      return {
        dirX: Number(Math.cos(rad).toFixed(5)),
        dirZ: Number(Math.sin(rad).toFixed(5)),
        amplitude: Number((amplitude * swell).toFixed(4)),
        wavelength,
        speed,
        steepness,
        phaseOffset: Number((rng() * Math.PI * 2).toFixed(4)),
      };
    };

    // Four irrational-ratio, wide-angle non-harmonic ocean swells so waves NEVER tile into an egg-carton grid!
    this.components = [
      makeWave(73, 1.12, 47.3, 6.2, 0.44),
      makeWave(139, 0.58, 29.1, 5.0, 0.36),
      makeWave(27, 0.31, 16.7, 4.1, 0.28),
      makeWave(-118, 0.16, 9.3, 3.3, 0.20),
    ];
  }

  setTime(time: number): void {
    this.currentTime = Number.isFinite(time) ? time : 0;
  }

  getTime(): number {
    return this.currentTime;
  }

  setWaveHeightScale(scale: number): void {
    this.waveHeightScale = clamp(positiveWaveScale(scale, "waveHeightScale"), 0.35, 2.0);
  }

  getWaveHeightScale(): number {
    return this.waveHeightScale;
  }

  getComponents(): readonly OceanWaveComponent[] {
    return this.components;
  }

  getShaderParams(): OceanWaveShaderParams {
    const waveA: [number, number, number, number][] = [];
    const waveB: [number, number, number, number][] = [];
    for (const c of this.components) {
      const k = (Math.PI * 2) / c.wavelength;
      waveA.push([c.dirX, c.dirZ, c.amplitude * this.waveHeightScale, k]);
      waveB.push([c.speed, c.steepness, c.phaseOffset, 0]);
    }
    return {
      count: this.components.length,
      waveA,
      waveB,
      baseLevel: this.baseLevel,
      waveHeightScale: this.waveHeightScale,
    };
  }

  sampleOcean(x: number, z: number, time = this.currentTime): OceanWaveSample {
    let h = this.baseLevel;
    let dhdx = 0;
    let dhdz = 0;
    let vx = 0;
    let vz = 0;
    let maxAmpSum = 0;
    let crestEnergy = 0;

    for (let i = 0; i < this.components.length; i++) {
      const w = this.components[i]!;
      const amp = w.amplitude * this.waveHeightScale;
      const k = (Math.PI * 2) / w.wavelength;
      const omega = w.speed * k;
      const phase = k * (w.dirX * x + w.dirZ * z) - omega * time + w.phaseOffset;
      const s = Math.sin(phase);
      const c = Math.cos(phase);

      // Sharpened trochoidal crest so wave faces sweep up cleanly to launchable white crests
      const sharpened = s + 0.22 * w.steepness * (2 * s * s - 1);
      h += amp * sharpened;

      const dSharp = c + 0.44 * w.steepness * 2 * s * c;
      dhdx += amp * k * w.dirX * dSharp;
      dhdz += amp * k * w.dirZ * dSharp;

      // Orbital surface current nudges the hull gently toward wave travel near crests
      const orbital = amp * omega * 0.16 * s;
      vx += w.dirX * orbital;
      vz += w.dirZ * orbital;

      maxAmpSum += amp;
      if (i < 2) {
        crestEnergy += amp * clamp((s + 0.35) / 1.35, 0, 1);
      }
    }

    const invLen = 1 / Math.hypot(-dhdx, 1, -dhdz);
    const normal: Vec3Tuple = [-dhdx * invLen, invLen, -dhdz * invLen];
    const relHeight = maxAmpSum > 1e-4 ? (h - this.baseLevel) / maxAmpSum : 0;
    const crestFactor = clamp(0.55 * clamp((relHeight + 0.15) / 0.95, 0, 1) + 0.45 * clamp(crestEnergy / Math.max(0.4, maxAmpSum * 0.72), 0, 1), 0, 1);
    const steepSlope = Math.hypot(dhdx, dhdz);
    const foamFactor = clamp((crestFactor - OCEAN_FOAM.crestThreshold) * OCEAN_FOAM.crestGain + steepSlope * OCEAN_FOAM.slopeGain, 0, 1);

    return {
      height: h,
      normal,
      velocity: [vx, vz],
      crestFactor,
      foamFactor,
    };
  }

  heightAt(x: number, z: number): number {
    return this.sampleOcean(x, z, this.currentTime).height;
  }

  sample(x: number, z: number): TerrainSample {
    const s = this.sampleOcean(x, z, this.currentTime);
    return {
      height: s.height,
      normal: s.normal,
      surface: "water",
    };
  }
}

export interface HydrofoilSkiffTuning {
  readonly carveSpeed: number;
  readonly turnGrip: number;
  readonly crestWindow: number;
  readonly waveHeight: number;
  readonly boostThrust: number;
  readonly gravity: number;
}

export const DEFAULT_HYDROFOIL_TUNING: HydrofoilSkiffTuning = {
  carveSpeed: 1.0,
  turnGrip: 1.0,
  crestWindow: 0.72,
  waveHeight: 1.0,
  boostThrust: 1.0,
  gravity: 22.0,
};

export interface HydrofoilSkiffInput {
  readonly steer: number;
  readonly throttle: number;
  readonly brake: number;
  /** Hold down wave face to trim foil & build crest launch charge; release at white crest to launch. */
  readonly trim: boolean;
  /** Optional direct boost / surge trigger (works alongside trim release). */
  readonly boost?: boolean;
}

export interface HydrofoilSkiffState {
  tick: number;
  time: number;
  x: number;
  y: number;
  z: number;
  vx: number;
  vy: number;
  vz: number;
  heading: number;
  pitch: number;
  roll: number;
  speed: number;
  carveAngle: number;
  grounded: boolean;
  onWater: boolean;
  airTime: number;
  altitude: number;
  crestCharge: number;
  crestFactor: number;
  crestWindowActive: boolean;
  trimming: boolean;
  fuel: number;
  boosting: boolean;
  surface: "water";
  normal: Vec3Tuple;
  distance: number;
  lastLandingImpact: number;
  launchCount: number;
  cleanLaunchCount: number;
  maxAirHeight: number;
  cumulativeYawDelta: number;
}

/**
 * Deterministic fixed-step 3C wave-riding hydrofoil skiff physics controller.
 * Samples bow/stern/port/starboard points on the shared OceanWaveField for authentic pitch & roll,
 * implements the tactile "Trim Down Wave Face -> Release at White Crest -> Launch" mechanic,
 * and emits canonical ContactBus events for ribbon wake, spray VFX, camera impulse, and audio.
 */
export class HydrofoilSkiffController {
  readonly state: HydrofoilSkiffState;
  private tuning: HydrofoilSkiffTuning;
  private ocean: OceanWaveField;
  private readonly bus: ContactBus;
  private spawnX: number;
  private spawnZ: number;
  private spawnHeading: number;
  private prevTrim = false;
  private prevBoost = false;
  private boostLocked = false;
  private boostTimer = 0;

  constructor(opts: {
    ocean: OceanWaveField;
    bus: ContactBus;
    tuning?: Partial<HydrofoilSkiffTuning>;
    spawnX?: number;
    spawnZ?: number;
    spawnHeading?: number;
  }) {
    this.ocean = opts.ocean;
    this.bus = opts.bus;
    this.tuning = { ...DEFAULT_HYDROFOIL_TUNING, ...opts.tuning };
    this.ocean.setWaveHeightScale(this.tuning.waveHeight);
    this.spawnX = opts.spawnX ?? 0;
    this.spawnZ = opts.spawnZ ?? 0;
    this.spawnHeading = opts.spawnHeading ?? 0;
    this.ocean.setTime(0);
    const s0 = this.ocean.sampleOcean(this.spawnX, this.spawnZ, 0);
    this.state = {
      tick: 0,
      time: 0,
      x: this.spawnX,
      y: s0.height + 0.18,
      z: this.spawnZ,
      vx: 0,
      vy: 0,
      vz: 0,
      heading: this.spawnHeading,
      pitch: 0,
      roll: 0,
      speed: 0,
      carveAngle: 0,
      grounded: true,
      onWater: true,
      airTime: 0,
      altitude: 0,
      crestCharge: 0,
      crestFactor: s0.crestFactor,
      crestWindowActive: false,
      trimming: false,
      fuel: 1,
      boosting: false,
      surface: "water",
      normal: s0.normal,
      distance: 0,
      lastLandingImpact: 0,
      launchCount: 0,
      cleanLaunchCount: 0,
      maxAirHeight: 0,
      cumulativeYawDelta: 0,
    };
  }

  setOcean(ocean: OceanWaveField): void {
    this.ocean = ocean;
    this.ocean.setWaveHeightScale(this.tuning.waveHeight);
  }

  setTuning(patch: Partial<HydrofoilSkiffTuning>): HydrofoilSkiffTuning {
    this.tuning = {
      ...this.tuning,
      ...(patch.carveSpeed !== undefined ? { carveSpeed: clamp(patch.carveSpeed, 0.5, 2.2) } : {}),
      ...(patch.turnGrip !== undefined ? { turnGrip: clamp(patch.turnGrip, 0.4, 2.2) } : {}),
      ...(patch.crestWindow !== undefined ? { crestWindow: clamp(patch.crestWindow, 0.35, 1.0) } : {}),
      ...(patch.waveHeight !== undefined ? { waveHeight: clamp(positiveWaveScale(patch.waveHeight, "waveHeight"), 0.45, 1.8) } : {}),
      ...(patch.boostThrust !== undefined ? { boostThrust: clamp(patch.boostThrust, 0.5, 2.2) } : {}),
      ...(patch.gravity !== undefined ? { gravity: clamp(patch.gravity, 10, 38) } : {}),
    };
    this.ocean.setWaveHeightScale(this.tuning.waveHeight);
    return { ...this.tuning };
  }

  getTuning(): HydrofoilSkiffTuning {
    return { ...this.tuning };
  }

  reset(opts?: { spawnX?: number; spawnZ?: number; spawnHeading?: number }): void {
    if (opts?.spawnX !== undefined) this.spawnX = opts.spawnX;
    if (opts?.spawnZ !== undefined) this.spawnZ = opts.spawnZ;
    if (opts?.spawnHeading !== undefined) this.spawnHeading = opts.spawnHeading;
    this.prevTrim = false;
    this.prevBoost = false;
    this.boostLocked = false;
    this.boostTimer = 0;
    this.ocean.setTime(0);
    const s0 = this.ocean.sampleOcean(this.spawnX, this.spawnZ, 0);
    Object.assign(this.state, {
      tick: 0,
      time: 0,
      x: this.spawnX,
      y: s0.height + 0.18,
      z: this.spawnZ,
      vx: 0,
      vy: 0,
      vz: 0,
      heading: this.spawnHeading,
      pitch: 0,
      roll: 0,
      speed: 0,
      carveAngle: 0,
      grounded: true,
      onWater: true,
      airTime: 0,
      altitude: 0,
      crestCharge: 0,
      crestFactor: s0.crestFactor,
      crestWindowActive: false,
      trimming: false,
      fuel: 1,
      boosting: false,
      surface: "water" as const,
      normal: s0.normal,
      distance: 0,
      lastLandingImpact: 0,
      launchCount: 0,
      cleanLaunchCount: 0,
      maxAirHeight: 0,
      cumulativeYawDelta: 0,
    });
  }

  step(input: HydrofoilSkiffInput, dt = FIXED_DT): HydrofoilSkiffState {
    dt = safeVehicleTimeStep(dt);
    const s = this.state;
    const t = this.tuning;
    s.tick += 1;
    s.time += dt;
    this.ocean.setTime(s.time);

    const steer = clamp(input.steer, -1, 1);
    const throttle = clamp(input.throttle, 0, 1);
    const brake = clamp(input.brake, 0, 1);
    const trimHeld = Boolean(input.trim);
    const boostHeld = Boolean(input.boost);

    // Steering response: crisp hydrofoil edge carving on water, smooth banked flight in midair
    const steerRate = (s.onWater ? 1.95 : 1.18) * t.turnGrip * (trimHeld && s.onWater ? 1.14 : 1.0);
    const yawDelta = -steer * steerRate * dt;
    s.heading += yawDelta;
    s.cumulativeYawDelta += Math.abs(yawDelta);

    const targetCarve = steer * (s.onWater ? 1.0 : 0.72);
    s.carveAngle += (targetCarve - s.carveAngle) * clamp(dt * 9.0 * t.turnGrip, 0, 1);

    const fwdX = -Math.sin(s.heading);
    const fwdZ = -Math.cos(s.heading);
    const rightX = Math.cos(s.heading);
    const rightZ = -Math.sin(s.heading);

    // Sample living wave surface at center, bow, stern, port, starboard
    const center = this.ocean.sampleOcean(s.x, s.z, s.time);
    const bow = this.ocean.sampleOcean(s.x + fwdX * 1.65, s.z + fwdZ * 1.65, s.time);
    const stern = this.ocean.sampleOcean(s.x - fwdX * 1.65, s.z - fwdZ * 1.65, s.time);
    const port = this.ocean.sampleOcean(s.x - rightX * 0.85, s.z - rightZ * 0.85, s.time);
    const stbd = this.ocean.sampleOcean(s.x + rightX * 0.85, s.z + rightZ * 0.85, s.time);

    const waveSlopePitch = Math.atan2(bow.height - stern.height, 3.3);
    const waveSlopeRoll = Math.atan2(port.height - stbd.height, 1.7);
    s.normal = center.normal;
    s.crestFactor = center.crestFactor;

    // Wider crestWindow makes launching off white crests more forgiving (touch-friendly slider!)
    const crestThreshold = clamp(0.84 - t.crestWindow * 0.44, 0.28, 0.74);
    s.crestWindowActive =
      s.onWater && (center.crestFactor >= crestThreshold || waveSlopePitch >= 0.085 - t.crestWindow * 0.045);

    // Trim charge & crest release logic
    const trimReleased = this.prevTrim && !trimHeld;
    const boostPressed = boostHeld && !this.prevBoost;

    if (s.onWater && trimHeld) {
      s.trimming = true;
      const chargeRate = 0.85 + (waveSlopePitch < 0 ? 0.35 : 0.15) + center.crestFactor * 0.3;
      s.crestCharge = clamp(s.crestCharge + chargeRate * dt, 0, 1);
    } else {
      s.trimming = false;
      if (!trimReleased) {
        s.crestCharge = Math.max(0, s.crestCharge - dt * (s.onWater ? 0.55 : 0.25));
      }
    }

    // Hysteresis fuel management for hydrofoil surge boost
    if (s.fuel <= 0.02) this.boostLocked = true;
    else if (s.fuel >= 0.22 || (!boostHeld && !trimHeld)) this.boostLocked = false;

    const launchRequested =
      s.onWater &&
      ((trimReleased && (s.crestWindowActive || s.crestCharge >= 0.28)) ||
        (boostPressed && s.crestWindowActive && !this.boostLocked) ||
        (trimHeld && s.crestCharge >= 0.94 && s.crestWindowActive && !this.boostLocked));

    if (launchRequested) {
      const cleanCrest = s.crestWindowActive;
      const effectiveCharge = Math.max(s.crestCharge, cleanCrest ? 0.55 : 0.32);
      const launchUp = (7.4 + effectiveCharge * 7.8 + Math.max(0, waveSlopePitch) * 6.0) * t.boostThrust * (cleanCrest ? 1.15 : 0.85);
      const launchFwd = (6.5 + effectiveCharge * 8.5) * t.boostThrust * t.carveSpeed;
      s.vy = Math.max(s.vy, launchUp);
      s.vx += fwdX * launchFwd;
      s.vz += fwdZ * launchFwd;
      s.onWater = false;
      s.grounded = false;
      s.launchCount += 1;
      if (cleanCrest) s.cleanLaunchCount += 1;
      s.fuel = clamp(s.fuel - 0.16, 0, 1);
      this.boostTimer = cleanCrest ? 0.62 : 0.34;
      s.crestCharge = 0;
      this.bus.emit({
        kind: "air_takeoff",
        tick: s.tick,
        position: [s.x, s.y, s.z],
        normal: s.normal,
        velocity: [s.vx, s.vy, s.vz],
        speed: Math.hypot(s.vx, s.vz),
        surface: "water",
        intensity: clamp(0.65 + effectiveCharge * 0.75, 0.4, 1.5),
      });
      this.bus.emit({
        kind: "boost_ignite",
        tick: s.tick,
        position: [s.x, s.y, s.z],
        normal: s.normal,
        velocity: [s.vx, s.vy, s.vz],
        speed: Math.hypot(s.vx, s.vz),
        surface: "water",
        intensity: clamp(0.7 + effectiveCharge * 0.7, 0.4, 1.5),
      });
    }

    // Active boost surge (either from a clean crest launch or holding boost with fuel)
    const manualBoost = boostHeld && !this.boostLocked && s.fuel > 0.02;
    if (manualBoost) {
      s.fuel = clamp(s.fuel - dt * 0.34, 0, 1);
      const surgeAccel = 20 * t.boostThrust * t.carveSpeed;
      s.vx += fwdX * surgeAccel * dt;
      s.vz += fwdZ * surgeAccel * dt;
      if (!launchRequested && !s.boosting) {
        this.bus.emit({
          kind: "boost_ignite",
          tick: s.tick,
          position: [s.x, s.y, s.z],
          normal: s.normal,
          velocity: [s.vx, s.vy, s.vz],
          speed: s.speed,
          surface: "water",
          intensity: clamp(t.boostThrust * 0.85, 0.35, 1.4),
        });
      }
    } else if (this.boostTimer <= 0) {
      const recharge = s.onWater ? (s.trimming ? 0.24 : 0.16) : 0.07;
      s.fuel = clamp(s.fuel + dt * recharge, 0, 1);
    }

    if (this.boostTimer > 0) this.boostTimer = Math.max(0, this.boostTimer - dt);
    s.boosting = manualBoost || this.boostTimer > 0;
    if (s.boosting && s.tick % 4 === 0) {
      this.bus.emit({
        kind: "boost_tick",
        tick: s.tick,
        position: [s.x, s.y, s.z],
        normal: s.normal,
        velocity: [s.vx, s.vy, s.vz],
        speed: s.speed,
        surface: "water",
        intensity: clamp(0.65 * t.boostThrust, 0.3, 1.3),
      });
    }

    // Horizontal water foil drive or airborne kite/foil glide
    if (s.onWater) {
      s.airTime = 0;
      const trimBonus = s.trimming ? 1.16 : 1.0;
      const waveDownhillBonus = clamp(-waveSlopePitch * 14, -4, 9);
      const driveAccel = (11.5 + 13.5 * throttle + waveDownhillBonus) * t.carveSpeed * trimBonus;
      s.vx += (fwdX * driveAccel + center.velocity[0] * 1.4) * dt;
      s.vz += (fwdZ * driveAccel + center.velocity[1] * 1.4) * dt;

      const vFwd = s.vx * fwdX + s.vz * fwdZ;
      const vLat = s.vx * rightX + s.vz * rightZ;
      const lateralGrip = Math.exp(-(6.2 * t.turnGrip * (s.trimming ? 1.25 : 1.0)) * dt);
      const nextLat = vLat * lateralGrip;
      const waterDrag = Math.exp(-(0.36 + brake * 2.8 + Math.abs(steer) * 0.16) * dt);
      const maxSpeed = 30 * t.carveSpeed * (s.boosting ? 1.32 : s.trimming ? 1.12 : 1.0);
      const nextFwd = clamp(vFwd * waterDrag, -4, maxSpeed);

      s.vx = fwdX * nextFwd + rightX * nextLat;
      s.vz = fwdZ * nextFwd + rightZ * nextLat;

      // Hydrofoil naturally rises slightly above surface at planing speed
      const foilClearance = 0.14 + clamp(nextFwd / 26, 0, 1) * 0.28 - (s.trimming ? 0.12 : 0);
      const targetY = center.height + foilClearance;
      s.vy = (targetY - s.y) / Math.max(dt, 1e-4);
      s.y = targetY;
    } else {
      s.airTime += dt;
      // Airborne banked foil steering allows threading limestone sea arches cleanly
      const horizSpeed = Math.hypot(s.vx, s.vz);
      const airAlign = clamp(dt * 2.2 * t.turnGrip, 0, 1);
      const targetVx = fwdX * Math.max(horizSpeed, 14 * t.carveSpeed);
      const targetVz = fwdZ * Math.max(horizSpeed, 14 * t.carveSpeed);
      s.vx += (targetVx - s.vx) * airAlign + rightX * steer * 12 * t.turnGrip * dt;
      s.vz += (targetVz - s.vz) * airAlign + rightZ * steer * 12 * t.turnGrip * dt;
      const airDrag = Math.exp(-0.11 * dt);
      s.vx *= airDrag;
      s.vz *= airDrag;
      s.vy -= t.gravity * dt;
      s.y += s.vy * dt;
    }

    const prevX = s.x;
    const prevZ = s.z;
    s.x += s.vx * dt;
    s.z += s.vz * dt;
    s.distance += Math.hypot(s.x - prevX, s.z - prevZ);
    s.speed = Math.hypot(s.vx, s.vz);

    // Check water re-entry after integration
    const afterWave = this.ocean.sampleOcean(s.x, s.z, s.time);
    const waterDeckY = afterWave.height + 0.18;

    if (!s.onWater && s.y <= waterDeckY && s.vy <= 0.5) {
      const impact = clamp(Math.abs(s.vy) / 15, 0.18, 1.45);
      s.y = waterDeckY;
      s.vy = 0;
      s.onWater = true;
      s.grounded = true;
      s.lastLandingImpact = impact;
      // Clean splashdown rewards momentum slightly instead of stalling the skiff
      const speedRetention = 0.94 + clamp(1 - impact * 0.15, 0, 0.08);
      s.vx *= speedRetention;
      s.vz *= speedRetention;
      this.bus.emit({
        kind: "land",
        tick: s.tick,
        position: [s.x, s.y, s.z],
        normal: afterWave.normal,
        velocity: [s.vx, s.vy, s.vz],
        speed: s.speed,
        surface: "water",
        intensity: impact,
      });
    } else if (s.onWater) {
      const foilClearance = 0.14 + clamp(s.speed / 26, 0, 1) * 0.28 - (s.trimming ? 0.12 : 0);
      s.y = afterWave.height + foilClearance;
      s.grounded = true;
    }

    s.altitude = Math.max(0, s.y - waterDeckY);
    if (s.altitude > s.maxAirHeight) s.maxAirHeight = s.altitude;
    s.lastLandingImpact *= Math.exp(-7.5 * dt);

    // Smooth visual pitch & roll
    const targetPitch = s.onWater
      ? clamp(waveSlopePitch * 1.15 + (s.trimming ? -0.09 : 0.05) + (s.boosting ? 0.1 : 0), -0.42, 0.52)
      : clamp(Math.atan2(s.vy, Math.max(10, s.speed)) * 0.72, -0.48, 0.56);
    const targetRoll = clamp(waveSlopeRoll * 0.65 - s.carveAngle * 0.38, -0.58, 0.58);
    s.pitch += (targetPitch - s.pitch) * clamp(dt * 10, 0, 1);
    s.roll += (targetRoll - s.roll) * clamp(dt * 11, 0, 1);

    // Emit water wake / spray ticks when planing across water
    if (s.onWater && s.speed > 4.2 && s.tick % 2 === 0) {
      this.bus.emit({
        kind: "ground_carve",
        tick: s.tick,
        position: [s.x, afterWave.height + 0.05, s.z],
        normal: afterWave.normal,
        velocity: [s.vx, s.vy, s.vz],
        speed: s.speed,
        surface: "water",
        intensity: clamp(0.28 + Math.abs(s.carveAngle) * 0.72 + (s.trimming ? 0.28 : 0) + afterWave.foamFactor * 0.35, 0.2, 1.4),
      });
    }

    this.prevTrim = trimHeld;
    this.prevBoost = boostHeld;
    return s;
  }
}
