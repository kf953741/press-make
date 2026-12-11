import {
  RIDER_IDS,
  type AlpineInput,
  type AlpineProp,
  type AlpineState,
  type AlpineTuning,
  type JumpRamp,
  type ObjectRef,
  type PlayerPose,
  type RiderId,
  type SimEvent,
  type SkiRing,
} from "./types.js";
import {
  COURSE_LENGTH,
  SLOPE_HALF_WIDTH,
  buildCourse,
  centerX,
  sampleRampHeight,
  sampleRampSurface,
  terrainHeight,
  terrainNormal,
} from "./terrain.js";

export const STEP = 1 / 60;
export const SCENE_ID = "alpine-ridge";

const GRAVITY = 24.5;
const MAX_YAW = 0.82;
const MAX_RECENT_EVENTS = 24;

export interface AlpineGameSnapshot {
  schemaVersion: 1;
  phase: AlpineState["phase"];
  sceneId: string;
  seed: number;
  tick: number;
  metrics: {
    playerX: number;
    playerY: number;
    altitude: number;
    hull: number;
    maxHull: number;
    boostCharge: number;
    upgradeCount: number;
    score: number;
    combo: number;
    ringsPassed: number;
    totalRings: number;
    speed: number;
    distance: number;
    topSpeed: number;
    riderId: RiderId;
    renderer: string;
  };
  recentEvents: string[];
  objects: ObjectRef[];
}

function clamp(value: number, min: number, max: number): number {
  return value < min ? min : value > max ? max : value;
}

function isValidRiderId(value: string): value is RiderId {
  return (RIDER_IDS as readonly string[]).includes(value);
}

export class AlpineDriftSim {
  private _sceneId: string;
  rings: SkiRing[] = [];
  ramps: JumpRamp[] = [];
  props: AlpineProp[] = [];
  readonly finishZ = -COURSE_LENGTH;

  tuning: AlpineTuning;
  state: AlpineState;

  private prevJump = false;
  private prevBoosting = false;
  private boostLockout = false;
  private rampCooldown = 0;

  constructor(
    initialTuning: AlpineTuning,
    seed = 42,
    sceneId = SCENE_ID,
    initialRider: RiderId = "corvus-x",
  ) {
    this._sceneId = sceneId || SCENE_ID;
    this.tuning = { ...initialTuning };
    const safeSeed = Number.isSafeInteger(seed) ? seed : 42;
    const rider: RiderId = isValidRiderId(initialRider) ? initialRider : "corvus-x";
    this.rebuildCourse(safeSeed);
    this.state = this.createInitialState(safeSeed, "menu", rider);
  }

  get sceneId(): string {
    return this._sceneId;
  }

  get boostCharge(): number {
    return this.state.boostCharge;
  }

  getTuning(): AlpineTuning {
    return { ...this.tuning };
  }

  applyTuningPatch(patch: Partial<AlpineTuning>): AlpineTuning {
    const next: AlpineTuning = { ...this.tuning };
    if (typeof patch.carveSpeed === "number" && Number.isFinite(patch.carveSpeed)) {
      next.carveSpeed = clamp(patch.carveSpeed, 18, 52);
    }
    if (typeof patch.turnGrip === "number" && Number.isFinite(patch.turnGrip)) {
      next.turnGrip = clamp(patch.turnGrip, 0.6, 2.0);
    }
    if (typeof patch.jetpackThrust === "number" && Number.isFinite(patch.jetpackThrust)) {
      next.jetpackThrust = clamp(patch.jetpackThrust, 0.6, 2.2);
    }
    if (typeof patch.vfxIntensity === "number" && Number.isFinite(patch.vfxIntensity)) {
      next.vfxIntensity = clamp(patch.vfxIntensity, 0, 2.0);
    }
    if (typeof patch.reducedMotion === "boolean") {
      next.reducedMotion = patch.reducedMotion;
    }
    this.tuning = next;
    return { ...this.tuning };
  }

  setRider(id: RiderId): SimEvent[] {
    const events: SimEvent[] = [];
    if (!isValidRiderId(id)) return events;
    this.state.riderId = id;
    this.pushEvent(events, "rider_swap", 1, id);
    return events;
  }

  start(): SimEvent[] {
    const events: SimEvent[] = [];
    if (this.state.phase === "menu") {
      this.state.phase = "playing";
      this.pushEvent(events, "game_start");
    }
    return events;
  }

  restart(seed?: number, autoPlay = true, sceneId?: string): SimEvent[] {
    const nextSeed = typeof seed === "number" && Number.isSafeInteger(seed) ? seed : this.state.seed;
    if (typeof sceneId === "string" && sceneId.trim().length > 0) {
      this._sceneId = sceneId.trim();
    }
    const rider = this.state.riderId;
    this.rebuildCourse(nextSeed);
    this.resetInternalTrackers();
    this.state = this.createInitialState(nextSeed, autoPlay ? "playing" : "menu", rider);
    const events: SimEvent[] = [];
    if (autoPlay) {
      this.pushEvent(events, "game_restart");
    }
    return events;
  }

  togglePause(): void {
    if (this.state.phase === "playing") {
      this.state.phase = "paused";
    } else if (this.state.phase === "paused") {
      this.state.phase = "playing";
    }
  }

  step(input: AlpineInput): SimEvent[] {
    const events: SimEvent[] = [];
    if (this.state.phase !== "playing") return events;

    const s = this.state;
    const p = s.player;
    const dt = STEP;
    s.tick++;

    if (this.rampCooldown > 0) {
      this.rampCooldown = Math.max(0, this.rampCooldown - dt);
    }
    if (p.landingImpact > 0) {
      p.landingImpact = Math.max(0, p.landingImpact - dt * 3.2);
    }
    if (s.comboTimer > 0) {
      s.comboTimer = Math.max(0, s.comboTimer - dt);
      if (s.comboTimer === 0) s.combo = 0;
    }

    const prevZ = p.z;
    const prevY = p.y;
    const prevRamp = sampleRampSurface(p.x, p.z, this.ramps);
    const norm = terrainNormal(p.x, p.z);
    p.slopeNormalX = norm.x;
    p.slopeNormalY = norm.y;
    p.slopeNormalZ = norm.z;

    // 1. Carving & Steering (yaw = 0 faces -Z; right steer turns yaw negative toward +X)
    const steer = (input.right ? 1 : 0) - (input.left ? 1 : 0);
    const turnGrip = this.tuning.turnGrip;
    const carveTarget = steer * 0.68;
    const carveResponse = (p.grounded ? 11.0 : 5.8) * Math.sqrt(turnGrip);
    p.carveAngle += (carveTarget - p.carveAngle) * Math.min(1, carveResponse * dt);

    if (steer !== 0) {
      const yawRate = (p.grounded ? 2.15 : 1.18) * turnGrip;
      p.yaw = clamp(p.yaw - steer * yawRate * dt, -MAX_YAW, MAX_YAW);
    } else if (p.grounded) {
      p.yaw *= Math.max(0, 1 - 1.15 * dt);
    }

    const hx = -Math.sin(p.yaw);
    const hz = -Math.cos(p.yaw);

    // 2. Jetpack Boost (forward surge + aerial lift, drains boostCharge cleanly)
    if (!input.boost && s.boostCharge >= 0.08) {
      this.boostLockout = false;
    }
    const canBoost = input.boost && !this.boostLockout && s.boostCharge > 0.015;
    let boosting = false;
    if (canBoost) {
      boosting = true;
      const ignitionEdge = !this.prevBoosting;
      const burn = dt * 0.38 + (ignitionEdge ? 0.05 : 0);
      s.boostCharge = Math.max(0, s.boostCharge - burn);
      if (s.boostCharge <= 0.0001) {
        s.boostCharge = 0;
        this.boostLockout = true;
      }
      if (ignitionEdge) {
        this.pushEvent(events, "boost", this.tuning.jetpackThrust);
        p.vx += hx * (3.2 * this.tuning.jetpackThrust);
        p.vz += hz * (5.2 * this.tuning.jetpackThrust);
        if (p.grounded && p.vy < 4.2) {
          p.vy = 4.2 + this.tuning.jetpackThrust * 0.7;
          p.grounded = false;
        }
      }
    } else {
      const carveChargeBonus = p.grounded ? Math.abs(p.carveAngle) * 0.16 : 0;
      const regenRate = (p.grounded ? 0.24 : 0.09) + carveChargeBonus;
      s.boostCharge = Math.min(1, s.boostCharge + regenRate * dt);
    }
    p.boosting = boosting;

    // 3. Downhill Snow Acceleration, Carving Edge Bite & Jetpack Thrust
    const cruiseSpeed = this.tuning.carveSpeed;
    const carveDrag = p.grounded ? 1 - 0.12 * Math.abs(p.carveAngle) : 1;
    let targetSpeed = cruiseSpeed * carveDrag;
    let horizAccel = p.grounded ? 17.5 : 5.5;

    if (input.brake && !boosting) {
      targetSpeed = cruiseSpeed * 0.5;
      horizAccel = p.grounded ? 26.0 : 8.0;
    }
    if (boosting) {
      targetSpeed = cruiseSpeed * (1 + 0.48 * this.tuning.jetpackThrust);
      horizAccel = 44.0 * this.tuning.jetpackThrust;
    }

    const currentHorizSpeed = Math.hypot(p.vx, p.vz);
    const speedStep = Math.min(1, (horizAccel / Math.max(12, targetSpeed)) * dt * 2.8);
    const nextHorizSpeed = currentHorizSpeed + (targetSpeed - currentHorizSpeed) * speedStep;

    const desiredVx = hx * nextHorizSpeed;
    const desiredVz = hz * nextHorizSpeed;
    const alignRate = p.grounded ? 7.8 * turnGrip : boosting ? 4.4 * turnGrip : 2.1 * turnGrip;
    const blend = Math.min(1, alignRate * dt);
    p.vx += (desiredVx - p.vx) * blend;
    p.vz += (desiredVz - p.vz) * blend;

    // Responsive board-edge lateral thrust so carving reacts measurably from tick 1
    if (steer !== 0) {
      const edgePush = (p.grounded ? 18.5 : boosting ? 13.0 : 9.0) * turnGrip;
      p.vx += steer * edgePush * dt;
    }

    if (p.vz > -6) {
      p.vz = -6;
    }

    // 4. Ollie Jump & Jetpack Lift
    const jumpPressed = input.jump && !this.prevJump;
    if (jumpPressed && (p.grounded || p.airTime < 0.09)) {
      p.vy = Math.max(p.vy, 11.4);
      p.grounded = false;
      this.pushEvent(events, "jump", 1);
    }

    if (boosting) {
      const altitudeNow = Math.max(0, p.y - terrainHeight(p.x, p.z));
      const ceilingTaper = clamp(1 - (altitudeNow - 3.6) / 2.6, 0.04, 1);
      const liftAccel = (20.5 + 6.4 * this.tuning.jetpackThrust) * ceilingTaper;
      p.vy += liftAccel * dt;
      p.vy = Math.min(p.vy, 9.8);
    }

    // 5. Horizontal Integration & Half-Pipe Valley Banking
    p.x += p.vx * dt;
    p.z += p.vz * dt;

    const valleyCenter = centerX(p.z);
    const localX = p.x - valleyCenter;
    const absLocalX = Math.abs(localX);
    if (absLocalX > 19.5) {
      const excess = absLocalX - 19.5;
      const wallPush = -Math.sign(localX) * excess * 4.2;
      p.vx += wallPush * dt;
      p.yaw = clamp(p.yaw + Math.sign(localX) * excess * 0.045 * dt, -MAX_YAW, MAX_YAW);
    }
    const maxOffset = SLOPE_HALF_WIDTH - 1.5;
    if (Math.abs(p.x - valleyCenter) > maxOffset) {
      p.x = valleyCenter + Math.sign(p.x - valleyCenter) * maxOffset;
      if (Math.sign(p.vx) === Math.sign(p.x - valleyCenter)) {
        p.vx *= -0.2;
      }
    }

    // 6. Vertical Integration, Ramp Takeoff & Snow Landing
    const nextRamp = sampleRampSurface(p.x, p.z, this.ramps);
    const nextSurfaceY = nextRamp.height;

    const leavingRampLip =
      this.rampCooldown <= 0 &&
      prevRamp.ramp !== null &&
      (nextRamp.ramp !== prevRamp.ramp || prevRamp.progress >= 0.84) &&
      prevRamp.progress >= 0.55 &&
      p.y <= prevRamp.height + 0.9;

    if (leavingRampLip && prevRamp.ramp) {
      const ramp = prevRamp.ramp;
      p.vy = Math.max(p.vy, ramp.boostImpulse);
      p.vz -= 3.2;
      p.grounded = false;
      this.rampCooldown = 0.45;
      this.pushEvent(events, "jump", 1.45, ramp.id);
    }

    if (p.grounded && !boosting && p.vy <= 0.1) {
      const stepDrop = prevY - nextSurfaceY;
      if (stepDrop > 0.72) {
        p.grounded = false;
        p.vy = Math.max(-2.5, ((nextSurfaceY - prevY) / dt) * 0.35);
        p.y += p.vy * dt;
      } else {
        p.y = nextSurfaceY;
        p.vy = 0;
        p.airTime = 0;
        p.spinAngle *= Math.max(0, 1 - 12 * dt);
      }
    } else {
      p.vy -= GRAVITY * dt;
      p.y += p.vy * dt;

      if (p.y <= nextSurfaceY) {
        const impact = clamp(-p.vy / 15.5, 0.15, 1.6);
        p.y = nextSurfaceY;
        p.vy = 0;
        p.grounded = true;
        p.landingImpact = impact;
        if (p.airTime > 0.42) {
          const airBonus = Math.round(p.airTime * 65 + Math.abs(p.spinAngle) * 35);
          s.score += airBonus;
        }
        if (p.airTime > 0.22) {
          this.pushEvent(events, "landing", impact);
        }
        p.airTime = 0;
        p.spinAngle = 0;
      } else {
        p.grounded = false;
        p.airTime += dt;
        if (!boosting && p.airTime > 0.16 && steer !== 0) {
          p.spinAngle += -steer * 3.4 * dt;
        } else {
          p.spinAngle *= Math.max(0, 1 - (boosting ? 7.5 : 3.2) * dt);
        }
      }
    }

    // 7. Pose Pitch, Speed, Top Speed, Distance
    const aheadY = sampleRampHeight(p.x + hx, p.z + hz, this.ramps);
    const behindY = sampleRampHeight(p.x - hx, p.z - hz, this.ramps);
    const slopePitch = Math.atan2(aheadY - behindY, 2);
    const horizSpd = Math.hypot(p.vx, p.vz);
    const targetPitch = p.grounded
      ? clamp(slopePitch, -0.55, 0.55)
      : clamp(Math.atan2(p.vy, Math.max(8, horizSpd)), -0.55, 0.55);
    p.pitch += (targetPitch - p.pitch) * Math.min(1, 10.5 * dt);

    p.speed = Math.hypot(p.vx, p.vy, p.vz);
    if (p.speed > s.topSpeed) s.topSpeed = p.speed;
    s.distance = clamp(-p.z, 0, COURSE_LENGTH);

    // 8. SkiRing Gate Checks (swept Z check prevents tunneling at peak jetpack speed)
    for (let i = 0; i < this.rings.length; i++) {
      const ring = this.rings[i]!;
      if (ring.passed) continue;
      const crossedZ = (prevZ >= ring.z - 1.2 && p.z <= ring.z + 1.2) || Math.abs(p.z - ring.z) <= 2.4;
      if (!crossedZ) continue;
      const dx = p.x - ring.x;
      const dy = (p.y + 1.1 - ring.y) * 0.82;
      if (Math.hypot(dx, dy) <= ring.radius + 1.15) {
        ring.passed = true;
        s.ringsPassed++;
        s.passedRingIds.push(ring.id);
        s.combo++;
        s.comboTimer = 6.8;
        s.score += ring.bonus * s.combo;
        s.boostCharge = Math.min(1, s.boostCharge + 0.25);
        this.boostLockout = false;
        this.pushEvent(events, "objective_hit", Math.min(2, 0.8 + s.combo * 0.14), ring.id);
      }
    }

    // 9. Summit Finish Line
    if (p.z <= this.finishZ) {
      s.phase = "cleared";
      s.score += 500 + s.ringsPassed * 100;
      p.boosting = false;
      this.pushEvent(events, "run_clear", 1.6);
    }

    this.prevJump = input.jump;
    this.prevBoosting = boosting;
    return events;
  }

  getSnapshot(objects: ObjectRef[] = [], renderer = "webgl2"): AlpineGameSnapshot {
    const s = this.state;
    const p = s.player;
    const altitude = Math.max(0, p.y - terrainHeight(p.x, p.z));
    return {
      schemaVersion: 1,
      phase: s.phase,
      sceneId: s.sceneId,
      seed: s.seed,
      tick: s.tick,
      metrics: {
        playerX: Number((p.x * 20).toFixed(3)),
        playerY: Number((-p.z * 20).toFixed(3)),
        altitude: Number(altitude.toFixed(3)),
        hull: s.hull,
        maxHull: s.maxHull,
        boostCharge: Number(s.boostCharge.toFixed(4)),
        upgradeCount: 0,
        score: s.score,
        combo: s.combo,
        ringsPassed: s.ringsPassed,
        totalRings: s.totalRings,
        speed: Number(p.speed.toFixed(2)),
        distance: Number(s.distance.toFixed(2)),
        topSpeed: Number(s.topSpeed.toFixed(2)),
        riderId: s.riderId,
        renderer,
      },
      recentEvents: [...s.recentEvents],
      objects,
    };
  }

  private rebuildCourse(seed: number): void {
    const layout = buildCourse(seed);
    this.rings = layout.rings;
    this.ramps = layout.ramps;
    this.props = layout.props;
  }

  private resetInternalTrackers(): void {
    this.prevJump = false;
    this.prevBoosting = false;
    this.boostLockout = false;
    this.rampCooldown = 0;
  }

  private createInitialState(seed: number, phase: AlpineState["phase"], riderId: RiderId): AlpineState {
    const spawnX = 0;
    const spawnZ = 0;
    const spawnY = terrainHeight(spawnX, spawnZ);
    const norm = terrainNormal(spawnX, spawnZ);
    const startSpeed = Math.min(13.5, Math.max(8, this.tuning.carveSpeed * 0.42));

    const player: PlayerPose = {
      x: spawnX,
      y: spawnY,
      z: spawnZ,
      vx: 0,
      vy: 0,
      vz: -startSpeed,
      yaw: 0,
      carveAngle: 0,
      pitch: -0.235,
      speed: startSpeed,
      grounded: true,
      boosting: false,
      airTime: 0,
      spinAngle: 0,
      landingImpact: 0,
      slopeNormalX: norm.x,
      slopeNormalY: norm.y,
      slopeNormalZ: norm.z,
    };

    return {
      phase,
      sceneId: this._sceneId,
      seed,
      tick: 0,
      score: 0,
      combo: 0,
      comboTimer: 0,
      hull: 100,
      maxHull: 100,
      boostCharge: 1,
      ringsPassed: 0,
      passedRingIds: [],
      totalRings: this.rings.length,
      distance: 0,
      courseLength: COURSE_LENGTH,
      topSpeed: startSpeed,
      riderId,
      player,
      recentEvents: [],
    };
  }

  private pushEvent(events: SimEvent[], event: string, intensity?: number, objectId?: string): void {
    const item: SimEvent = { event };
    if (intensity !== undefined) item.intensity = intensity;
    if (objectId !== undefined) item.objectId = objectId;
    events.push(item);
    this.state.recentEvents.push(event);
    if (this.state.recentEvents.length > MAX_RECENT_EVENTS) {
      this.state.recentEvents.splice(0, this.state.recentEvents.length - MAX_RECENT_EVENTS);
    }
  }
}
