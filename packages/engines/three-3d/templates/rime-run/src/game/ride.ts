import {
  biomeAt, BUMPER, clamp, CLIMATES, climateWeights, damp, heightAt, LENGTH, mix,
  POSTS, POST_RADIUS, railHeight, railLane, RAILS, RADIUS, smooth, START, START_ARC,
  wrapDelta, type Biome, type Rail,
} from "./terrain";

export const STEP = 1 / 60;

export type Phase = "menu" | "playing" | "paused" | "cleared";

export interface Controls {
  go: boolean;
  brake: boolean;
  steer: number;
  jump: boolean;
  boost: boolean;
}

export interface Tuning {
  grip: number;
  thrust: number;
  cameraMotion: boolean;
  snowfall: number;
}

export interface Rider {
  phase: Phase;
  tick: number;
  seed: number;
  sceneId: string;
  s: number;
  lane: number;
  y: number;
  vLane: number;
  vTrack: number;
  vy: number;
  speed: number;
  heading: number;
  lean: number;
  lift: number;
  slip: number;
  ground: number;
  biome: Biome;
  grounded: boolean;
  boosting: boolean;
  energy: number;
  cooldown: number;
  compression: number;
  rail: Rail | null;
  railDirection: number;
  railLockout: number;
  grindingSeconds: number;
  boostSeconds: number;
  airborneBoostSeconds: number;
  maxAirHeight: number;
  jumpBuffer: number;
  coyote: number;
  jumpHeld: boolean;
  passed: number;
  sampleMask: number;
  visitedMask: number;
  lastRun: number;
  events: string[];
  nearEvent: string;
  eventTime: number;
  bumpTimer: number;
  // Enhanced carving, posture, and VFX telemetry
  edge: number;
  yawRate: number;
  slipAngle: number;
  carve: number;
  spray: number;
  impact: number;
  boostPower: number;
  skidding: boolean;
  landSeq: number;
  landStrength: number;
  landGrace: number;
}

export interface Motion {
  s: number;
  lane: number;
  y: number;
  speed: number;
  heading: number;
  lean: number;
  compression: number;
  lift: number;
  // Smooth numeric kinematics (linearly interpolated by presentation loop)
  edge: number;
  yawRate: number;
  slipAngle: number;
  carve: number;
  spray: number;
  impact: number;
  boostPower: number;
}

export const IDLE: Controls = { go: false, brake: false, steer: 0, jump: false, boost: false };

interface SurfaceProfile {
  linearDrag: number;
  quadDrag: number;
  driveScale: number;
  turnRate: number;
  flatGrip: number;
  carveGrip: number;
  carveKeep: number;
}

const SURFACES: readonly [SurfaceProfile, SurfaceProfile, SurfaceProfile] = [
  // Snow: silky long glide, fluid controllable slip angle, high carving energy retention
  {
    linearDrag: 0.068,
    quadDrag: 0.0041,
    driveScale: 1.0,
    turnRate: 1.02,
    flatGrip: 4.2,
    carveGrip: 5.8,
    carveKeep: 0.9,
  },
  // Meadow: firm, agile edge bite, tighter arc, brisker coast slowdown than snow
  {
    linearDrag: 0.135,
    quadDrag: 0.0056,
    driveScale: 0.94,
    turnRate: 1.14,
    flatGrip: 5.5,
    carveGrip: 7.4,
    carveKeep: 0.91,
  },
  // Sand: deeper warm resistance, surfier wide drift, shortest coast distance
  {
    linearDrag: 0.22,
    quadDrag: 0.0072,
    driveScale: 0.86,
    turnRate: 0.87,
    flatGrip: 3.3,
    carveGrip: 4.4,
    carveKeep: 0.78,
  },
];

const blendedSurface: SurfaceProfile = {
  linearDrag: 0.068,
  quadDrag: 0.0041,
  driveScale: 1,
  turnRate: 1,
  flatGrip: 4.2,
  carveGrip: 5.6,
  carveKeep: 0.87,
};

function sampleSurface(u: number, s: number): SurfaceProfile {
  const [w0, w1, w2] = climateWeights(u, s);
  const s0 = SURFACES[0];
  const s1 = SURFACES[1];
  const s2 = SURFACES[2];
  blendedSurface.linearDrag = s0.linearDrag * w0 + s1.linearDrag * w1 + s2.linearDrag * w2;
  blendedSurface.quadDrag = s0.quadDrag * w0 + s1.quadDrag * w1 + s2.quadDrag * w2;
  blendedSurface.driveScale = s0.driveScale * w0 + s1.driveScale * w1 + s2.driveScale * w2;
  blendedSurface.turnRate = s0.turnRate * w0 + s1.turnRate * w1 + s2.turnRate * w2;
  blendedSurface.flatGrip = s0.flatGrip * w0 + s1.flatGrip * w1 + s2.flatGrip * w2;
  blendedSurface.carveGrip = s0.carveGrip * w0 + s1.carveGrip * w1 + s2.carveGrip * w2;
  blendedSurface.carveKeep = s0.carveKeep * w0 + s1.carveKeep * w1 + s2.carveKeep * w2;
  return blendedSurface;
}

export function createRide(seed: number, sceneId: string, phase: Phase, lastRun = 0): Rider {
  const y = heightAt(START_ARC, START);
  return {
    phase, tick: 0, seed, sceneId, s: START, lane: START_ARC, y, ground: y,
    vLane: 0, vTrack: 0, vy: 0, speed: 0, heading: 0, lean: 0, lift: 0, slip: 0,
    biome: "snow", grounded: true, boosting: false, energy: 1, cooldown: 0, compression: 0,
    rail: null, railDirection: 1, railLockout: 0, grindingSeconds: 0, boostSeconds: 0,
    airborneBoostSeconds: 0, maxAirHeight: 0, jumpBuffer: 0, coyote: 0.1, jumpHeld: false,
    passed: 0, sampleMask: 0, visitedMask: 1, lastRun, events: [], nearEvent: "", eventTime: 0, bumpTimer: 0,
    edge: 0, yawRate: 0, slipAngle: 0, carve: 0, spray: 0, impact: 0, boostPower: 0,
    skidding: false, landSeq: 0, landStrength: 0, landGrace: 0,
  };
}

export function getMotion(ride: Rider): Motion {
  return {
    s: ride.s,
    lane: ride.lane,
    y: ride.y,
    speed: ride.speed,
    heading: ride.heading,
    lean: ride.lean,
    compression: ride.compression,
    lift: ride.lift,
    edge: ride.edge,
    yawRate: ride.yawRate,
    slipAngle: ride.slipAngle,
    carve: ride.carve,
    spray: ride.spray,
    impact: ride.impact,
    boostPower: ride.boostPower,
  };
}

function report(ride: Rider, message: string, label = "", seconds = 1.25) {
  ride.events.push(message);
  if (ride.events.length > 24) ride.events.shift();
  if (label) {
    ride.nearEvent = label;
    ride.eventTime = seconds;
  }
}

function latch(ride: Rider) {
  if (ride.railLockout > 0 || ride.speed < 8.1 || Math.abs(ride.vTrack) < ride.speed * 0.62 || ride.vy > 3.0) {
    return null;
  }
  return RAILS.find((rail) => {
    if (ride.s <= rail.start + 0.3 || ride.s >= rail.end - 0.3) return false;
    const delta = ride.y - railHeight(rail, ride.s);
    return delta > -0.83 && delta < 1.1
      && Math.abs(wrapDelta(ride.lane - railLane(rail, ride.s))) < 1.61 + ride.speed * 0.011;
  }) ?? null;
}

function releaseRail(ride: Rider) {
  ride.rail = null;
  ride.railLockout = 0.52;
}

function updateBoost(ride: Rider, held: boolean) {
  const active = held && ride.cooldown === 0 && ride.energy > 0;
  if (active && !ride.boosting) report(ride, "boost_started");
  ride.boosting = active;
  if (active) {
    ride.boostSeconds += STEP;
    if (!ride.grounded && !ride.rail) ride.airborneBoostSeconds += STEP;
    ride.energy = Math.max(0, ride.energy - STEP * (ride.grounded ? 0.325 : 0.31));
    if (ride.energy === 0) ride.cooldown = 0.65;
  } else {
    const refill = ride.rail ? 0.48 : ride.grounded ? 0.225 : 0.041;
    ride.energy = Math.min(1, ride.energy + STEP * refill);
  }
}

function driveRail(ride: Rider, rail: Rail, input: Controls) {
  const next = ride.s + ride.railDirection * ride.speed * STEP;
  ride.speed = Math.min(ride.boosting ? 52 : 38, ride.speed + STEP * (ride.boosting ? 11.65 : 3.7));
  ride.s = clamp(next, rail.start, rail.end);
  const lane = railLane(rail, ride.s);
  ride.lane += wrapDelta(lane - ride.lane);
  ride.y = damp(ride.y, railHeight(rail, ride.s), 22, STEP);
  ride.ground = heightAt(ride.lane, ride.s);
  ride.grounded = false;
  ride.grindingSeconds += STEP;

  const ahead = railLane(rail, ride.s + 1.0);
  const back = railLane(rail, ride.s - 1.0);
  const du = (ahead - back) * 0.5;
  const desired = Math.atan2(du * ride.railDirection, ride.railDirection);
  const deltaHeading = wrapDelta(desired - ride.heading, 2 * Math.PI) * 0.24;
  ride.heading += deltaHeading;
  ride.yawRate = damp(ride.yawRate, deltaHeading / STEP, 14, STEP);
  ride.edge = damp(ride.edge, clamp(input.steer, -1, 1) * 0.35, 9, STEP);
  ride.slip = 0;
  ride.slipAngle = 0;
  ride.skidding = false;
  ride.carve = damp(ride.carve, 0, 14, STEP);
  ride.spray = damp(ride.spray, 0, 14, STEP);

  ride.vLane = Math.sin(ride.heading) * ride.speed;
  ride.vTrack = Math.cos(ride.heading) * ride.speed;
  ride.vy = 0;

  if (next <= rail.start || next >= rail.end) {
    releaseRail(ride);
    ride.vy = 2.45;
    report(ride, "rail_exit");
  }
}

function driveFree(ride: Rider, input: Controls, tuning: Tuning) {
  const steerInput = clamp(input.steer, -1, 1);
  const surface = sampleSurface(ride.lane, ride.s);
  const steering = Math.abs(steerInput) > 0.04;

  // Stage 1: Commit body weight / press onto edge BEFORE full yaw rate develops.
  if (ride.grounded) {
    const reversing = steering && steerInput * ride.edge < -0.02;
    const edgeResp = steering ? (reversing ? 11.2 : 13.8) : 8.2;
    ride.edge = damp(ride.edge, steering ? steerInput : 0, edgeResp, STEP);
  } else {
    const edgeResp = steering ? 9.5 : 5.8;
    ride.edge = damp(ride.edge, steering ? steerInput * 0.85 : 0, edgeResp, STEP);
  }

  // Stage 2: Continuous yaw rate shaped by progressive edge curve, speed, and biome.
  const edgeAbs = Math.abs(ride.edge);
  const edgeCurve = Math.sign(ride.edge) * (0.68 * edgeAbs + 0.32 * edgeAbs * edgeAbs);
  let targetYaw: number;
  let yawResp: number;
  if (ride.grounded) {
    const speedRise = smooth(2, 18, ride.speed);
    const highTaper = smooth(30, 52, ride.speed);
    const baseRate = mix(1.42, 2.26, speedRise) - 0.36 * highTaper;
    const gripTurn = 0.84 + 0.16 * tuning.grip;
    const brakeSlash = input.brake && ride.speed > 4.5 && steering ? 1.22 : 1.0;
    const flatRelease = steering ? 0 : 1 - clamp(edgeAbs * 1.8, 0, 1);
    const alignTorque = flatRelease > 0 && ride.speed > 4
      ? clamp(ride.slipAngle, -0.45, 0.45) * 1.15 * flatRelease
      : 0;
    targetYaw = edgeCurve * baseRate * surface.turnRate * gripTurn * brakeSlash + alignTorque;
    const reversingYaw = targetYaw * ride.yawRate < -0.05;
    yawResp = steering ? (reversingYaw ? 11.8 : 14.5) : 9.2;
  } else {
    targetYaw = edgeCurve * 1.48;
    yawResp = 8.8;
  }
  ride.yawRate = damp(ride.yawRate, targetYaw, yawResp, STEP);
  ride.heading += ride.yawRate * STEP;

  // Project planar velocity onto board frame (forward = body, right = side).
  const headingU = Math.sin(ride.heading);
  const headingS = Math.cos(ride.heading);
  const body = ride.vLane * headingU + ride.vTrack * headingS;
  const side = ride.vLane * headingS - ride.vTrack * headingU;
  const planarSpeed = Math.hypot(body, side);

  const speedPresence = smooth(0.35, 1.4, planarSpeed);
  const rawSlipAngle = planarSpeed > 0.25 ? Math.atan2(side, Math.max(Math.abs(body), 0.35)) : 0;
  const slipAngle = rawSlipAngle * speedPresence;
  const absSlip = Math.abs(slipAngle);

  // Lateral grip and energy-conserving carving redirection.
  let latGrip: number;
  if (ride.grounded) {
    if (input.brake) {
      latGrip = steering ? 6.4 * (0.75 + 0.25 * tuning.grip) : 12.5;
    } else {
      const edgeGrip = mix(surface.flatGrip, surface.carveGrip, smooth(0.08, 0.72, edgeAbs)) * tuning.grip;
      const washout = 1 - 0.28 * smooth(0.46, 0.9, absSlip);
      const graceSoften = 1 - 0.35 * clamp(ride.landGrace / 0.16, 0, 1);
      latGrip = edgeGrip * washout * graceSoften;
    }
  } else {
    latGrip = 1.45;
  }

  const nextSide = damp(side, 0, latGrip, STEP);
  let nextBody = body;
  if (ride.grounded && body >= 0) {
    const latEnergyRemoved = Math.max(0, side * side - nextSide * nextSide);
    const cleanCarve = 1 - smooth(0.42, 0.88, absSlip);
    const edgeLock = mix(0.72, 1.0, smooth(0.06, 0.55, edgeAbs));
    const efficiency = input.brake
      ? 0.14
      : surface.carveKeep * mix(0.32, 1.0, cleanCarve) * edgeLock;
    nextBody = Math.sqrt(body * body + efficiency * latEnergyRemoved);
  }

  // Forward propulsion (including responsive low-speed skate/hop pump for steer-only & Space+Right).
  let drive = 0;
  if (input.go) {
    if (ride.grounded) {
      const launchBonus = 2.4 * (1 - smooth(0, 12, ride.speed));
      drive = (14.4 + launchBonus) * surface.driveScale;
    } else {
      drive = 5.1;
    }
  } else if (steering && ride.speed < 5.4) {
    const pumpFade = 1 - smooth(3.6, 5.4, ride.speed);
    drive = (ride.grounded ? 9.6 : 7.4) * Math.abs(steerInput) * pumpFade;
  }

  const jet = ride.boosting ? (ride.grounded ? 11.9 : 10.3) * tuning.thrust : 0;

  // Longitudinal drag + deep-skid scrub + gentle static settling below crawl speed.
  let drag: number;
  if (ride.grounded) {
    const baseDrag = surface.linearDrag * nextBody + surface.quadDrag * Math.abs(nextBody) * nextBody;
    const skidScrub = 0.38 * smooth(0.46, 0.92, absSlip) * Math.abs(side) * Math.sign(nextBody);
    const settleDrag = planarSpeed < 1.3 && !input.go && !ride.boosting && !steering ? 2.2 * nextBody : 0;
    drag = baseDrag + skidScrub + settleDrag;
  } else {
    drag = 0.038 * nextBody + 0.0014 * Math.abs(nextBody) * nextBody;
  }

  nextBody += (drive + jet - drag) * STEP;
  if (input.brake && nextBody > 0) {
    const brakeDecel = Math.min(22, 8.8 + ride.speed * 0.58 + (ride.grounded ? Math.sin(absSlip) * 7.5 : 0));
    nextBody = Math.max(0, nextBody - brakeDecel * STEP);
  }

  // Terrain slope gravity on the curved cylinder inner wall.
  const localU = ride.lane;
  const localS = ride.s;
  const pitch = clamp((heightAt(localU, localS + 0.62) - heightAt(localU, localS - 0.62)) / 1.24, -0.95, 0.95);
  const roll = clamp((heightAt(localU + 0.62, localS) - heightAt(localU - 0.62, localS)) / 1.24, -0.95, 0.95);
  const slopeMag = Math.hypot(pitch, roll);
  const gliding = ride.speed > 0.45 || slopeMag > 0.1 || input.go || steering || ride.boosting;
  const g = ride.grounded && gliding ? 8.8 * STEP : 0;

  ride.vLane = headingU * nextBody + headingS * nextSide - roll * g;
  ride.vTrack = headingS * nextBody - headingU * nextSide - pitch * g;
  ride.slip = nextSide;
  ride.speed = Math.hypot(ride.vLane, ride.vTrack);

  const cap = ride.boosting ? 52 : ride.grounded ? 38 : 44;
  if (ride.speed > cap) {
    const scale = cap / ride.speed;
    ride.vLane *= scale;
    ride.vTrack *= scale;
    ride.speed = cap;
  }

  // Recompute post-step slip angle & carve/spray metrics.
  const postBody = ride.vLane * headingU + ride.vTrack * headingS;
  const postSide = ride.vLane * headingS - ride.vTrack * headingU;
  const postSlip = ride.speed > 0.25
    ? Math.atan2(postSide, Math.max(Math.abs(postBody), 0.35)) * smooth(0.35, 1.4, ride.speed)
    : 0;
  ride.slipAngle = postSlip;
  const postAbsSlip = Math.abs(postSlip);
  ride.skidding = ride.grounded && ride.speed > 4 && (postAbsSlip > 0.26 || (input.brake && ride.speed > 5));

  if (ride.grounded) {
    const speedFactor = smooth(3.0, 22, ride.speed);
    const slipCarve = smooth(0.06, 0.46, postAbsSlip);
    const edgeCarve = edgeAbs * 0.72 * speedFactor;
    const brakeBoost = input.brake && ride.speed > 4.5 ? 0.38 : 0;
    const targetCarve = clamp(Math.max(edgeCarve, slipCarve * speedFactor) + brakeBoost * speedFactor, 0, 1);
    const targetSpray = clamp(
      smooth(2.8, 30, ride.speed) * 0.34 + targetCarve * 0.66 + ride.impact * 0.4,
      0,
      1,
    );
    ride.carve = damp(ride.carve, targetCarve, 12, STEP);
    ride.spray = damp(ride.spray, targetSpray, 14, STEP);
  } else {
    ride.carve = damp(ride.carve, 0, 12, STEP);
    ride.spray = damp(ride.spray, 0, 14, STEP);
  }

  // Integrate cylinder coordinates and enforce closed endcaps.
  ride.lane += (ride.vLane * STEP) / Math.max(0.52, (RADIUS - ride.y) / RADIUS);
  ride.s += ride.vTrack * STEP;
  if (ride.s < BUMPER || ride.s > LENGTH - BUMPER) {
    ride.vTrack *= -0.47;
    ride.vLane *= 0.81;
    ride.speed = Math.hypot(ride.vLane, ride.vTrack);
    ride.yawRate *= 0.55;
    ride.s = clamp(ride.s, BUMPER, LENGTH - BUMPER);
    ride.compression = Math.max(ride.compression, 0.53);
    ride.impact = Math.max(ride.impact, 0.55);
    if (ride.bumpTimer === 0) {
      report(ride, "endcap_contact", "舱壁");
      ride.bumpTimer = 0.75;
    }
  }

  // Vertical terrain contact & jump/jetpack flight.
  ride.ground = heightAt(ride.lane, ride.s);
  if (ride.grounded) {
    ride.y = ride.ground;
    ride.vy = 0;
  } else {
    const jetLift = ride.boosting ? 25.8 * tuning.thrust : 0;
    ride.vy += (jetLift - 17.3) * STEP;
    ride.y += ride.vy * STEP;
    const peak = RADIUS - 20;
    if (ride.y > peak) {
      ride.y = peak;
      ride.vy = Math.min(ride.vy, -0.9);
    }
    if (ride.y <= ride.ground) {
      const impact = clamp(-ride.vy / 11.2, 0.14, 1);
      ride.compression = Math.max(ride.compression, impact);
      ride.impact = Math.max(ride.impact, impact);
      ride.landSeq += 1;
      ride.landStrength = impact;
      ride.landGrace = 0.16;
      ride.yawRate *= 0.78;

      // Subtle downhill transition pump on clean landing; mild shock scrub on heavy sideways touchdown.
      const landU = ride.lane;
      const landS = ride.s;
      const landPitch = clamp((heightAt(landU, landS + 0.62) - heightAt(landU, landS - 0.62)) / 1.24, -0.95, 0.95);
      const landRoll = clamp((heightAt(landU + 0.62, landS) - heightAt(landU - 0.62, landS)) / 1.24, -0.95, 0.95);
      const downhill = -(landPitch * headingS + landRoll * headingU);
      if (ride.speed > 3 && downhill > 0.04 && postAbsSlip < 0.45) {
        const pump = Math.min(1.6, downhill * impact * 3.8);
        const landingSpeed = Math.min(cap, ride.speed + pump);
        const dirScale = landingSpeed / ride.speed;
        ride.vLane *= dirScale;
        ride.vTrack *= dirScale;
        ride.speed = landingSpeed;
      } else if (postAbsSlip > 0.45 && ride.speed > 4) {
        const scrub = 1 - 0.1 * impact * smooth(0.45, 1.0, postAbsSlip);
        ride.vLane *= scrub;
        ride.vTrack *= scrub;
        ride.speed *= scrub;
      }

      ride.y = ride.ground;
      ride.vy = 0;
      ride.grounded = true;
      report(ride, "land");
    }
  }
}

export function updateRide(ride: Rider, input: Controls, tuning: Tuning) {
  if (ride.phase !== "playing") return;
  ride.tick += 1;
  ride.eventTime = Math.max(0, ride.eventTime - STEP);
  ride.railLockout = Math.max(0, ride.railLockout - STEP);
  ride.bumpTimer = Math.max(0, ride.bumpTimer - STEP);
  ride.landGrace = Math.max(0, ride.landGrace - STEP);
  ride.compression = damp(ride.compression, 0, 7.5, STEP);
  ride.impact = damp(ride.impact, 0, 6.2, STEP);
  ride.cooldown = Math.max(0, ride.cooldown - STEP);
  ride.jumpBuffer = Math.max(0, ride.jumpBuffer - STEP);
  ride.coyote = ride.grounded || ride.rail ? 0.1 : Math.max(0, ride.coyote - STEP);
  if (input.jump && !ride.jumpHeld) ride.jumpBuffer = 0.14;
  ride.jumpHeld = input.jump;

  updateBoost(ride, input.boost);
  ride.boostPower = damp(ride.boostPower, ride.boosting ? 1 : 0, ride.boosting ? 24 : 9.5, STEP);

  if (ride.jumpBuffer > 0 && ride.coyote > 0) {
    ride.vy = 7.65 + 0.055 * ride.speed;
    ride.grounded = false;
    ride.coyote = 0;
    ride.jumpBuffer = 0;
    ride.compression = 0.54;
    releaseRail(ride);
    report(ride, "jump");
  }
  if (ride.rail && input.brake) {
    ride.vy = 1.23;
    releaseRail(ride);
  }
  if (ride.rail) {
    driveRail(ride, ride.rail, input);
  } else {
    driveFree(ride, input, tuning);
    const rail = input.brake ? null : latch(ride);
    if (rail) {
      ride.rail = rail;
      ride.railDirection = ride.vTrack >= 0 ? 1 : -1;
      ride.compression = 0.57;
      ride.impact = Math.max(ride.impact, 0.45);
      report(ride, "rail_enter", "贴轨", 1.05);
    }
  }

  const height = Math.max(0, ride.y - ride.ground);
  if (!ride.rail) ride.maxAirHeight = Math.max(ride.maxAirHeight, height);
  ride.lift = damp(ride.lift, clamp(height * 0.58, 0, 1), 8.2, STEP);

  // Expressive body lean driven by edge commitment + centrifugal carve slip (leaning INTO the turn).
  const slipLean = ride.grounded && !ride.rail
    ? -clamp(ride.slipAngle, -0.75, 0.75) * 0.34 * smooth(4, 22, ride.speed)
    : 0;
  const targetLean = clamp(ride.edge * (ride.rail ? 0.22 : 0.72) + slipLean, -1.06, 1.06);
  ride.lean = damp(ride.lean, targetLean, ride.grounded ? 11.5 : 6.4, STEP);

  const biome = biomeAt(ride.lane, ride.s);
  if (biome !== ride.biome) {
    ride.biome = biome;
    const climate = CLIMATES.find((x) => x.id === biome)!;
    ride.visitedMask |= 1 << climate.index;
    report(ride, "climate:" + biome, climate.name, 1.15);
  }
  POSTS.forEach((post, index) => {
    const bit = 1 << index;
    if ((ride.sampleMask & bit) !== 0 || height > 18) return;
    if (Math.hypot(wrapDelta(ride.lane - post.u), ride.s - post.s) > POST_RADIUS) return;
    ride.sampleMask |= bit;
    ride.passed += 1;
    report(ride, "sample:" + post.id, post.name + " 已记录", 1.55);
  });
  if (ride.passed === POSTS.length) {
    ride.lastRun = ride.tick * STEP;
    ride.phase = "cleared";
    ride.boosting = false;
    report(ride, "finish");
  }
}
