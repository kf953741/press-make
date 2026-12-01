import { ContactBus, type SurfaceMaterial, type Vec3Tuple } from "./contact-bus.js";

export const FIXED_DT = 1 / 60;

export function safeVehicleTimeStep(dt: number): number {
  return Number.isFinite(dt) && dt > 0 ? Math.max(0.0001, Math.min(0.1, dt)) : FIXED_DT;
}

export function validateGeometryCount(count: number, name: string, min: number, max: number): number {
  if (!Number.isSafeInteger(count) || count < min || count > max) {
    throw new RangeError(`${name} must be an integer from ${min} to ${max}`);
  }
  return count;
}

export function createSeededRng(seed: number): () => number {
  let state = (seed | 0) ^ 0x9e3779b9;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export interface TerrainSample {
  readonly height: number;
  readonly normal: Vec3Tuple;
  readonly surface: SurfaceMaterial;
}

export interface TerrainSampler {
  sample(x: number, z: number): TerrainSample;
  heightAt(x: number, z: number): number;
}

export interface ProceduralTerrainOptions {
  seed: number;
  slopeGrade?: number;
  ridgeAmplitude?: number;
  duneFrequency?: number;
  valleyWidth?: number;
  primarySurface?: SurfaceMaterial;
  ridgeSurface?: SurfaceMaterial;
}

/**
 * Deterministic analytical heightfield for alpine slopes, desert dune seas, or canyon tracks.
 * Guarantees exact repeatability for the same seed and instant normal queries without WASM cold-start.
 */
export class ProceduralHeightfield implements TerrainSampler {
  private readonly phaseA: number;
  private readonly phaseB: number;
  private readonly phaseC: number;
  private readonly slopeGrade: number;
  private readonly ridgeAmplitude: number;
  private readonly duneFrequency: number;
  private readonly valleyWidth: number;
  private readonly primarySurface: SurfaceMaterial;
  private readonly ridgeSurface: SurfaceMaterial;

  constructor(opts: ProceduralTerrainOptions) {
    const rng = createSeededRng(opts.seed);
    this.phaseA = rng() * Math.PI * 2;
    this.phaseB = rng() * Math.PI * 2;
    this.phaseC = rng() * Math.PI * 2;
    this.slopeGrade = opts.slopeGrade ?? 0.16;
    this.ridgeAmplitude = opts.ridgeAmplitude ?? 5.5;
    this.duneFrequency = opts.duneFrequency ?? 0.022;
    this.valleyWidth = Math.max(24, opts.valleyWidth ?? 78);
    this.primarySurface = opts.primarySurface ?? "snow";
    this.ridgeSurface = opts.ridgeSurface ?? "stone";
  }

  heightAt(x: number, z: number): number {
    const f = this.duneFrequency;
    const downhill = z * this.slopeGrade;
    const broadWave = Math.sin(z * f + this.phaseA) * this.ridgeAmplitude;
    const crossDune = Math.cos(x * f * 1.45 + z * f * 0.65 + this.phaseB) * (this.ridgeAmplitude * 0.42);
    const roller = Math.sin((x - z * 0.4) * f * 2.1 + this.phaseC) * (this.ridgeAmplitude * 0.22);
    const ridgeCenter = 5 * Math.sin(z*f*1.7 + this.phaseC) + 4 * Math.sin(z*f*0.65 + this.phaseB);
    const edgeDist = Math.max(0, Math.abs(x - ridgeCenter) - this.valleyWidth * 0.52);
    const ridgeHeight = 14 + 2 * Math.sin(z*f*1.4 + this.phaseA);
    const bowlWall = ridgeHeight * Math.tanh(edgeDist * edgeDist * 0.032 / ridgeHeight);
    return downhill + broadWave + crossDune + roller + bowlWall;
  }

  sample(x: number, z: number): TerrainSample {
    const eps = 0.35;
    const h = this.heightAt(x, z);
    const hx = (this.heightAt(x + eps, z) - this.heightAt(x - eps, z)) / (2 * eps);
    const hz = (this.heightAt(x, z + eps) - this.heightAt(x, z - eps)) / (2 * eps);
    const invLen = 1 / Math.hypot(-hx, 1, -hz);
    const nx = -hx * invLen;
    const ny = invLen;
    const nz = -hz * invLen;
    const surface = Math.abs(x) > this.valleyWidth * 0.64 || ny < 0.84
      ? this.ridgeSurface
      : this.primarySurface;
    return {
      height: h,
      normal: [nx, ny, nz],
      surface,
    };
  }
}

export interface SlopeGlideInput {
  steer: number; // -1 (left) .. +1 (right)
  throttle: number; // 0..1 forward push / tuck
  brake: number; // 0..1 edge brake
  boost: boolean; // jetpack / kite lift thrust
  jump: boolean; // pop / ollie
}

export interface SlopeGlideTuning {
  carveSpeed: number; // top speed multiplier (0.5..2.0)
  turnGrip: number; // carving edge authority (0.5..2.2)
  boostThrust: number; // boost acceleration multiplier (0.5..2.5)
  gravity: number; // m/s^2
  jumpImpulse: number; // m/s
  kiteLiftFactor: number; // 0..1 aerodynamic lift while boosting/airborne
}

export interface SlopeGlideState {
  tick: number;
  x: number;
  y: number;
  z: number;
  vx: number;
  vy: number;
  vz: number;
  heading: number; // radians, 0 = -Z downhill
  speed: number;
  carveAngle: number; // -1..1 normalized edge lean
  grounded: boolean;
  airTime: number;
  coyoteTime: number;
  jumpBufferTime: number;
  fuel: number; // 0..1
  boosting: boolean;
  surface: SurfaceMaterial;
  normal: Vec3Tuple;
  altitude: number;
  distance: number;
  lastLandingImpact: number;
  cumulativeYawDelta: number;
}

export const DEFAULT_SLOPE_GLIDE_TUNING: SlopeGlideTuning = {
  carveSpeed: 1.0,
  turnGrip: 1.0,
  boostThrust: 1.0,
  gravity: 24.5,
  jumpImpulse: 10.5,
  kiteLiftFactor: 0.48,
};

function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

/**
 * Deterministic fixed-step 3C slope/gliding/kite-surfing physics controller.
 * Responds directly to tuning parameters (`turnGrip`, `carveSpeed`, `boostThrust`) and
 * emits canonical ContactBus events on ground carving, takeoff, landing, and boost ignition.
 */
export class SlopeGlideController {
  readonly state: SlopeGlideState;
  private tuning: SlopeGlideTuning;
  private terrain: TerrainSampler;
  private readonly bus: ContactBus;
  private spawnX: number;
  private spawnZ: number;
  private spawnHeading: number;
  private prevBoost = false;
  private depleted = false;
  private prevJump = false;

  constructor(opts: {
    terrain: TerrainSampler;
    bus: ContactBus;
    tuning?: Partial<SlopeGlideTuning>;
    spawnX?: number;
    spawnZ?: number;
    spawnHeading?: number;
  }) {
    this.terrain = opts.terrain;
    this.bus = opts.bus;
    this.tuning = { ...DEFAULT_SLOPE_GLIDE_TUNING, ...opts.tuning };
    this.spawnX = opts.spawnX ?? 0;
    this.spawnZ = opts.spawnZ ?? 0;
    this.spawnHeading = opts.spawnHeading ?? 0;
    const s0 = this.terrain.sample(this.spawnX, this.spawnZ);
    this.state = {
      tick: 0,
      x: this.spawnX,
      y: s0.height,
      z: this.spawnZ,
      vx: 0,
      vy: 0,
      vz: 0,
      heading: this.spawnHeading,
      speed: 0,
      carveAngle: 0,
      grounded: true,
      airTime: 0,
      coyoteTime: 0.14,
      jumpBufferTime: 0,
      fuel: 1,
      boosting: false,
      surface: s0.surface,
      normal: s0.normal,
      altitude: 0,
      distance: 0,
      lastLandingImpact: 0,
      cumulativeYawDelta: 0,
    };
  }

  setTerrain(terrain: TerrainSampler): void {
    this.terrain = terrain;
  }

  setTuning(patch: Partial<SlopeGlideTuning>): SlopeGlideTuning {
    this.tuning = {
      ...this.tuning,
      ...(patch.carveSpeed !== undefined ? { carveSpeed: clamp(patch.carveSpeed, 0.4, 2.5) } : {}),
      ...(patch.turnGrip !== undefined ? { turnGrip: clamp(patch.turnGrip, 0.35, 2.5) } : {}),
      ...(patch.boostThrust !== undefined ? { boostThrust: clamp(patch.boostThrust, 0.4, 3.0) } : {}),
      ...(patch.gravity !== undefined ? { gravity: clamp(patch.gravity, 8, 45) } : {}),
      ...(patch.jumpImpulse !== undefined ? { jumpImpulse: clamp(patch.jumpImpulse, 4, 22) } : {}),
      ...(patch.kiteLiftFactor !== undefined ? { kiteLiftFactor: clamp(patch.kiteLiftFactor, 0, 1.2) } : {}),
    };
    return { ...this.tuning };
  }

  getTuning(): SlopeGlideTuning {
    return { ...this.tuning };
  }

  reset(opts?: { spawnX?: number; spawnZ?: number; spawnHeading?: number }): void {
    if (opts?.spawnX !== undefined) this.spawnX = opts.spawnX;
    if (opts?.spawnZ !== undefined) this.spawnZ = opts.spawnZ;
    if (opts?.spawnHeading !== undefined) this.spawnHeading = opts.spawnHeading;
    const s0 = this.terrain.sample(this.spawnX, this.spawnZ);
    this.prevBoost = false;
    this.depleted = false;
    this.prevJump = false;
    Object.assign(this.state, {
      tick: 0,
      x: this.spawnX,
      y: s0.height,
      z: this.spawnZ,
      vx: 0,
      vy: 0,
      vz: 0,
      heading: this.spawnHeading,
      speed: 0,
      carveAngle: 0,
      grounded: true,
      airTime: 0,
      coyoteTime: 0.14,
      jumpBufferTime: 0,
      fuel: 1,
      boosting: false,
      surface: s0.surface,
      normal: s0.normal,
      altitude: 0,
      distance: 0,
      lastLandingImpact: 0,
      cumulativeYawDelta: 0,
    });
  }

  step(input: SlopeGlideInput, dt = FIXED_DT): SlopeGlideState {
    const s = this.state;
    const t = this.tuning;
    s.tick += 1;
    s.lastLandingImpact *= Math.exp(-8 * dt);

    const steer = clamp(input.steer, -1, 1);
    const throttle = clamp(input.throttle, 0, 1);
    const brake = clamp(input.brake, 0, 1);
    const jumpPressed = input.jump && !this.prevJump;
    this.prevJump = input.jump;
    if (jumpPressed) s.jumpBufferTime = 0.14;
    else s.jumpBufferTime = Math.max(0, s.jumpBufferTime - dt);

    const groundBefore = this.terrain.sample(s.x, s.z);
    s.surface = groundBefore.surface;
    s.normal = groundBefore.normal;

    // Heading & carving response directly scaled by turnGrip so tuning sliders visibly change turn radius!
    const steerRate = (s.grounded ? 2.15 : 1.15) * t.turnGrip;
    const yawDelta = -steer * steerRate * dt;
    s.heading += yawDelta;
    s.cumulativeYawDelta += Math.abs(yawDelta);

    const targetCarve = steer * (s.grounded ? 1.0 : 0.65);
    s.carveAngle += (targetCarve - s.carveAngle) * clamp(dt * 9.5 * t.turnGrip, 0, 1);

    // Forward (-sin(h), -cos(h)) and right (cos(h), -sin(h)) unit vectors on XZ plane
    const fwdX = -Math.sin(s.heading);
    const fwdZ = -Math.cos(s.heading);
    const rightX = Math.cos(s.heading);
    const rightZ = -Math.sin(s.heading);

    // Boost / kite lift
    if (!input.boost || s.fuel >= 0.22) this.depleted = false;
    if (s.fuel <= 0.02) this.depleted = true;
    const canBoost = input.boost && !this.depleted;
    s.boosting = canBoost;
    if (canBoost) {
      s.fuel = clamp(s.fuel - dt * 0.42, 0, 1);
      const boostAccel = 22 * t.boostThrust;
      s.vx += fwdX * boostAccel * dt;
      s.vz += fwdZ * boostAccel * dt;
      if (t.kiteLiftFactor > 0) {
        s.vy += (t.gravity * 0.55 + 9.5 * t.kiteLiftFactor) * t.boostThrust * dt;
      }
      if (!this.prevBoost) {
        if (s.grounded && t.kiteLiftFactor >= 0.35) {
          s.vy = Math.max(s.vy, 5.2 * t.kiteLiftFactor * t.boostThrust);
          s.grounded = false;
          s.coyoteTime = 0;
        }
        this.bus.emit({
          kind: "boost_ignite",
          tick: s.tick,
          position: [s.x, s.y, s.z],
          normal: s.normal,
          velocity: [s.vx, s.vy, s.vz],
          speed: s.speed,
          surface: s.surface,
          intensity: clamp(t.boostThrust * 0.85, 0.3, 1.5),
        });
      } else if (s.tick % 4 === 0) {
        this.bus.emit({
          kind: "boost_tick",
          tick: s.tick,
          position: [s.x, s.y, s.z],
          normal: s.normal,
          velocity: [s.vx, s.vy, s.vz],
          speed: s.speed,
          surface: s.surface,
          intensity: clamp(t.boostThrust * 0.7, 0.2, 1.3),
        });
      }
    } else {
      const rechargeRate = s.grounded ? 0.16 : 0.05;
      s.fuel = clamp(s.fuel + dt * rechargeRate, 0, 1);
    }
    this.prevBoost = canBoost;

    // Slope gravity projection & carving edge grip
    if (s.grounded) {
      s.coyoteTime = 0.14;
      s.airTime = 0;
      const [nx, , nz] = groundBefore.normal;
      const slopePush = t.gravity * 0.92;
      s.vx += nx * slopePush * dt;
      s.vz += nz * slopePush * dt;

      // Forward push (throttle) and carving drive
      const pushAccel = (8.5 + 14 * throttle) * t.carveSpeed;
      s.vx += fwdX * pushAccel * dt;
      s.vz += fwdZ * pushAccel * dt;

      // Decompose horizontal velocity into forward & lateral components; edge grip kills unwanted slide
      const vFwd = s.vx * fwdX + s.vz * fwdZ;
      const vLat = s.vx * rightX + s.vz * rightZ;
      const lateralDamp = Math.exp(-5.4 * t.turnGrip * dt);
      const nextLat = vLat * lateralDamp;
      const drag = Math.exp(-(0.28 + brake * 2.4 + Math.abs(steer) * 0.14) * dt);
      const maxSpeed = 34 * t.carveSpeed * (canBoost ? 1.28 : 1.0);
      const nextFwd = clamp(vFwd * drag, -6, maxSpeed);

      s.vx = fwdX * nextFwd + rightX * nextLat;
      s.vz = fwdZ * nextFwd + rightZ * nextLat;
    } else {
      s.coyoteTime = Math.max(0, s.coyoteTime - dt);
      s.airTime += dt;
      const horizontalSpeed = Math.hypot(s.vx, s.vz);
      const align = 1 - Math.exp(-1.8 * t.turnGrip * dt);
      const bank = steer * t.turnGrip * (canBoost ? 24 : 16) * dt;
      s.vx += (fwdX * horizontalSpeed - s.vx) * align + rightX * bank;
      s.vz += (fwdZ * horizontalSpeed - s.vz) * align + rightZ * bank;
      const airDrag = Math.exp(-0.14 * dt);
      s.vx *= airDrag;
      s.vz *= airDrag;
      const effGravity = canBoost ? t.gravity * clamp(1 - t.kiteLiftFactor * 0.62, 0.25, 1) : t.gravity;
      s.vy -= effGravity * dt;
    }

    // Coyote + buffered jump
    if (s.jumpBufferTime > 0 && (s.grounded || s.coyoteTime > 0)) {
      s.vy = Math.max(s.vy, t.jumpImpulse);
      s.grounded = false;
      s.coyoteTime = 0;
      s.jumpBufferTime = 0;
      this.bus.emit({
        kind: "air_takeoff",
        tick: s.tick,
        position: [s.x, s.y, s.z],
        normal: s.normal,
        velocity: [s.vx, s.vy, s.vz],
        speed: Math.hypot(s.vx, s.vz),
        surface: s.surface,
        intensity: 0.85,
      });
    }

    // Integrate position
    const prevX = s.x;
    const prevZ = s.z;
    s.x += s.vx * dt;
    s.y += s.vy * dt;
    s.z += s.vz * dt;
    s.distance += Math.hypot(s.x - prevX, s.z - prevZ);

    // Terrain contact resolution
    const groundAfter = this.terrain.sample(s.x, s.z);
    s.surface = groundAfter.surface;
    s.normal = groundAfter.normal;

    const wasGrounded = s.grounded;
    if (s.y <= groundAfter.height + 0.04 && s.vy <= 0.6) {
      const impact = clamp(-s.vy / 16, 0, 1.5);
      s.y = groundAfter.height;
      s.vy = 0;
      s.grounded = true;
      s.altitude = 0;
      if (!wasGrounded && s.airTime > 0.1) {
        s.lastLandingImpact = impact;
        this.bus.emit({
          kind: "land",
          tick: s.tick,
          position: [s.x, s.y, s.z],
          normal: groundAfter.normal,
          velocity: [s.vx, s.vy, s.vz],
          speed: Math.hypot(s.vx, s.vz),
          surface: groundAfter.surface,
          intensity: Math.max(0.25, impact),
        });
      }
    } else if (wasGrounded && s.y - groundAfter.height < 0.45 && !canBoost) {
      // Stick smoothly to convex rollers unless launching off a steep lip
      s.y = groundAfter.height;
      s.vy = 0;
      s.altitude = 0;
    } else {
      s.grounded = false;
      s.altitude = Math.max(0, s.y - groundAfter.height);
    }

    s.speed = Math.hypot(s.vx, s.vz);

    // Emit surface carve contact every 2 ticks while moving on terrain
    if (s.grounded && s.speed > 2.2 && s.tick % 2 === 0) {
      const carveIntensity = clamp((s.speed / 28) * (0.35 + Math.abs(s.carveAngle) * 0.9), 0.15, 1.4);
      this.bus.emit({
        kind: "ground_carve",
        tick: s.tick,
        position: [s.x, s.y, s.z],
        normal: groundAfter.normal,
        velocity: [s.vx, s.vy, s.vz],
        speed: s.speed,
        surface: groundAfter.surface,
        intensity: carveIntensity,
      });
    }

    return s;
  }
}
