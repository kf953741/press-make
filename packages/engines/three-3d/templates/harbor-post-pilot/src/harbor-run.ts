export const HARBOR_FIXED_DT = 1 / 60;
export const HARBOR_WATER_BOUNDS: readonly [number, number, number, number] = [-30, -28, 30, 26];

export const HARBOR_NAV_BOUNDS = Object.freeze({
  minX: -22.8,
  maxX: 22.8,
  minZ: -20.6,
  maxZ: 18.8,
});

export const HARBOR_START_BERTH = Object.freeze({
  x: -12,
  z: 14,
  heading: 0,
});

export const HARBOR_START_PIER = Object.freeze({
  minX: -18.5,
  maxX: -14.2,
  minZ: 11.2,
  maxZ: 16.8,
});

export const HARBOR_TARGET_PIER = Object.freeze({
  minX: 18.4,
  maxX: 23.2,
  minZ: -7.4,
  maxZ: -0.6,
});

export const HARBOR_TARGET_DOCK = Object.freeze({
  x: 14.8,
  z: -4.0,
  radius: 4.3,
  maxDockSpeed: 3.8,
});

export const HARBOR_HEADLAND = Object.freeze({
  x: -2.0,
  z: -3.0,
  radius: 4.8,
});

export interface HarborBuoyGateSpec {
  readonly id: "buoy-gate-1" | "buoy-gate-2";
  readonly label: string;
  readonly centerX: number;
  readonly centerZ: number;
  readonly normalX: number;
  readonly normalZ: number;
  readonly tangentX: number;
  readonly tangentZ: number;
  readonly halfWidth: number;
  readonly leftPost: readonly [number, number];
  readonly rightPost: readonly [number, number];
}

function makeGate(
  id: "buoy-gate-1" | "buoy-gate-2",
  label: string,
  centerX: number,
  centerZ: number,
  normalX: number,
  normalZ: number,
  halfWidth: number,
): HarborBuoyGateSpec {
  const len = Math.hypot(normalX, normalZ) || 1;
  const nx = normalX / len;
  const nz = normalZ / len;
  const tx = -nz;
  const tz = nx;
  return Object.freeze({
    id,
    label,
    centerX,
    centerZ,
    normalX: nx,
    normalZ: nz,
    tangentX: tx,
    tangentZ: tz,
    halfWidth,
    leftPost: Object.freeze([centerX - tx * halfWidth, centerZ - tz * halfWidth] as const),
    rightPost: Object.freeze([centerX + tx * halfWidth, centerZ + tz * halfWidth] as const),
  });
}

export const HARBOR_BUOY_GATES: readonly HarborBuoyGateSpec[] = Object.freeze([
  makeGate("buoy-gate-1", "一号浮标门", -12, 3, 0, -1, 3.4),
  makeGate("buoy-gate-2", "二号浮标门", 2, -13, 1, 0, 3.5),
]);

export interface HarborControlInput {
  readonly throttle: boolean;
  readonly reverse: boolean;
  readonly left: boolean;
  readonly right: boolean;
}

export interface HarborTuningParams {
  readonly boatTopSpeed: number;
  readonly rudderTurnRate: number;
}

export type HarborEventKind =
  | "depart_berth"
  | "throttle_pulse"
  | "buoy_cleared"
  | "buoy_missed"
  | "hull_bump"
  | "dock_delivered";

export interface HarborRunEvent {
  readonly kind: HarborEventKind;
  readonly tick: number;
  readonly x: number;
  readonly z: number;
  readonly detail?: string;
}

export interface HarborRunState {
  seed: number;
  swellPhase0: number;
  tick: number;
  elapsedSec: number;
  x: number;
  z: number;
  heading: number;
  speed: number;
  vx: number;
  vz: number;
  yawRate: number;
  rollRad: number;
  pitchRad: number;
  departedBerth: boolean;
  gate1Cleared: boolean;
  gate2Cleared: boolean;
  buoysPassed: number;
  missedCurrentGate: boolean;
  gateMissedCount: number;
  gateRecoveryCount: number;
  bumpCount: number;
  bumpCooldownTicks: number;
  throttleAudioCooldownTicks: number;
  wasThrottling: boolean;
  inDockZone: boolean;
  dockTooFast: boolean;
  dockNeedsBuoys: boolean;
  dockHoldTicks: number;
  delivered: boolean;
  score: number;
  starsEarned: number;
}

const BOAT_COLLISION_RADIUS = 1.05;
const BUOY_POST_RADIUS = 0.45;
const DEPART_BERTH_DISTANCE = 0.75;

function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

function normalizeAngle(rad: number): number {
  let a = rad;
  while (a > Math.PI) a -= Math.PI * 2;
  while (a < -Math.PI) a += Math.PI * 2;
  return a;
}

function boxSignedDistance(
  x: number,
  z: number,
  box: { minX: number; maxX: number; minZ: number; maxZ: number },
): number {
  const dx = Math.max(box.minX - x, 0, x - box.maxX);
  const dz = Math.max(box.minZ - z, 0, z - box.maxZ);
  return Math.hypot(dx, dz);
}

/** Deterministic harbor water depth (meters) shared with `createReactiveWater`. */
export function harborWaterDepth(x: number, z: number): number {
  const edgeDist = Math.min(
    x - HARBOR_NAV_BOUNDS.minX,
    HARBOR_NAV_BOUNDS.maxX - x,
    z - HARBOR_NAV_BOUNDS.minZ,
    HARBOR_NAV_BOUNDS.maxZ - z,
  );
  const headlandDist = Math.hypot(x - HARBOR_HEADLAND.x, z - HARBOR_HEADLAND.z) - (HARBOR_HEADLAND.radius - 0.5);
  const startPierDist = boxSignedDistance(x, z, HARBOR_START_PIER);
  const targetPierDist = boxSignedDistance(x, z, HARBOR_TARGET_PIER);
  const nearestShore = Math.min(edgeDist, headlandDist, startPierDist, targetPierDist);
  return clamp(0.28 + Math.max(0, nearestShore) * 0.48, 0.22, 2.45);
}

export function isHarborWet(x: number, z: number): boolean {
  const inBounds =
    x >= HARBOR_WATER_BOUNDS[0] &&
    x <= HARBOR_WATER_BOUNDS[2] &&
    z >= HARBOR_WATER_BOUNDS[1] &&
    z <= HARBOR_WATER_BOUNDS[3];
  if (!inBounds) return false;
  const distHeadland = Math.hypot(x - HARBOR_HEADLAND.x, z - HARBOR_HEADLAND.z);
  return distHeadland > HARBOR_HEADLAND.radius - 1.1;
}

export function createHarborRunState(seed: number): HarborRunState {
  const cleanSeed = Number.isSafeInteger(seed) && seed >= 0 ? seed >>> 0 : 42;
  const hashed = Math.imul(cleanSeed ^ 0x9e3779b1, 0x85ebca6b) >>> 0;
  const swellPhase0 = ((hashed % 3600) / 3600) * Math.PI * 2;
  return {
    seed: cleanSeed,
    swellPhase0,
    tick: 0,
    elapsedSec: 0,
    x: HARBOR_START_BERTH.x,
    z: HARBOR_START_BERTH.z,
    heading: HARBOR_START_BERTH.heading,
    speed: 0,
    vx: 0,
    vz: 0,
    yawRate: 0,
    rollRad: 0,
    pitchRad: 0,
    departedBerth: false,
    gate1Cleared: false,
    gate2Cleared: false,
    buoysPassed: 0,
    missedCurrentGate: false,
    gateMissedCount: 0,
    gateRecoveryCount: 0,
    bumpCount: 0,
    bumpCooldownTicks: 0,
    throttleAudioCooldownTicks: 0,
    wasThrottling: false,
    inDockZone: false,
    dockTooFast: false,
    dockNeedsBuoys: false,
    dockHoldTicks: 0,
    delivered: false,
    score: 0,
    starsEarned: 0,
  };
}

function resolveCircleObstacle(
  state: HarborRunState,
  cx: number,
  cz: number,
  obstacleRadius: number,
): boolean {
  const minDist = BOAT_COLLISION_RADIUS + obstacleRadius;
  const dx = state.x - cx;
  const dz = state.z - cz;
  const distSq = dx * dx + dz * dz;
  if (distSq >= minDist * minDist) return false;
  const dist = Math.sqrt(distSq);
  const nx = dist > 1e-5 ? dx / dist : 0;
  const nz = dist > 1e-5 ? dz / dist : 1;
  const push = minDist - dist + 0.06;
  state.x += nx * push;
  state.z += nz * push;
  const vn = state.vx * nx + state.vz * nz;
  if (vn < 0) {
    state.vx -= 1.35 * vn * nx;
    state.vz -= 1.35 * vn * nz;
  }
  state.speed *= 0.45;
  return true;
}

function resolveBoxObstacle(
  state: HarborRunState,
  box: { minX: number; maxX: number; minZ: number; maxZ: number },
): boolean {
  const closestX = clamp(state.x, box.minX, box.maxX);
  const closestZ = clamp(state.z, box.minZ, box.maxZ);
  const dx = state.x - closestX;
  const dz = state.z - closestZ;
  const distSq = dx * dx + dz * dz;
  if (distSq >= BOAT_COLLISION_RADIUS * BOAT_COLLISION_RADIUS) return false;
  let nx = 0;
  let nz = 0;
  let push = 0;
  if (distSq > 1e-8) {
    const dist = Math.sqrt(distSq);
    nx = dx / dist;
    nz = dz / dist;
    push = BOAT_COLLISION_RADIUS - dist + 0.06;
  } else {
    const dLeft = Math.abs(state.x - box.minX);
    const dRight = Math.abs(box.maxX - state.x);
    const dTop = Math.abs(state.z - box.minZ);
    const dBottom = Math.abs(box.maxZ - state.z);
    const minEdge = Math.min(dLeft, dRight, dTop, dBottom);
    if (minEdge === dLeft) nx = -1;
    else if (minEdge === dRight) nx = 1;
    else if (minEdge === dTop) nz = -1;
    else nz = 1;
    push = BOAT_COLLISION_RADIUS + minEdge + 0.06;
  }
  state.x += nx * push;
  state.z += nz * push;
  const vn = state.vx * nx + state.vz * nz;
  if (vn < 0) {
    state.vx -= 1.35 * vn * nx;
    state.vz -= 1.35 * vn * nz;
  }
  state.speed *= 0.45;
  return true;
}

/**
 * Advances the Harbor Post simulation by exactly one fixed 60 Hz step.
 * Deterministic for identical seed + input trace + tuning.
 */
export function stepHarborRun(
  state: HarborRunState,
  input: HarborControlInput,
  tuning: HarborTuningParams,
): HarborRunEvent[] {
  const events: HarborRunEvent[] = [];
  if (state.delivered) {
    state.speed = 0;
    state.vx = 0;
    state.vz = 0;
    state.yawRate = 0;
    state.rollRad *= 0.85;
    state.pitchRad *= 0.85;
    return events;
  }

  const dt = HARBOR_FIXED_DT;
  const prevX = state.x;
  const prevZ = state.z;
  state.tick += 1;
  state.elapsedSec = Number((state.tick * dt).toFixed(4));
  if (state.bumpCooldownTicks > 0) state.bumpCooldownTicks -= 1;
  if (state.throttleAudioCooldownTicks > 0) state.throttleAudioCooldownTicks -= 1;

  const topSpeed = clamp(tuning.boatTopSpeed, 5.5, 12.5);
  const turnRate = clamp(tuning.rudderTurnRate, 1.4, 3.4);
  const steerDir = (input.right ? 1 : 0) - (input.left ? 1 : 0);

  if (input.throttle && !state.wasThrottling && state.throttleAudioCooldownTicks === 0) {
    state.throttleAudioCooldownTicks = 36;
    events.push({ kind: "throttle_pulse", tick: state.tick, x: state.x, z: state.z });
  }
  state.wasThrottling = input.throttle;

  // Longitudinal propulsion & hydrodynamic drag
  if (input.throttle && !input.reverse) {
    state.speed = Math.min(topSpeed, state.speed + 9.8 * dt);
  } else if (input.reverse && !input.throttle) {
    if (state.speed > 0.25) {
      state.speed = Math.max(0, state.speed - 14.5 * dt);
    } else {
      state.speed = Math.max(-3.2, state.speed - 6.8 * dt);
    }
  } else {
    const drag = state.inDockZone && state.buoysPassed === 2 ? 2.4 : 1.35;
    state.speed *= Math.max(0, 1 - drag * dt);
    if (Math.abs(state.speed) < 0.04) state.speed = 0;
  }

  // Optimal carving turn rate peaks at mid-cornering speed and still allows zero-speed bow pivot (never deadlocks)
  const speedRatio = clamp(Math.abs(state.speed) / topSpeed, 0, 1);
  const cornerAuthority = speedRatio < 0.15
    ? 0.62 + speedRatio * 1.4
    : 1.0 - Math.max(0, speedRatio - 0.55) * 0.56;
  const reverseSign = state.speed < -0.2 ? -1 : 1;
  const targetYawRate = steerDir * turnRate * cornerAuthority * reverseSign;
  state.yawRate += (targetYawRate - state.yawRate) * Math.min(1, dt * 11);
  state.heading = normalizeAngle(state.heading + state.yawRate * dt);

  const fwdX = Math.sin(state.heading);
  const fwdZ = -Math.cos(state.heading);
  const desiredVx = fwdX * state.speed;
  const desiredVz = fwdZ * state.speed;
  // Keel alignment: smooth coastal carving with subtle drift at higher speeds
  const keelGrip = Math.min(1, dt * (7.2 - speedRatio * 2.4));
  state.vx += (desiredVx - state.vx) * keelGrip;
  state.vz += (desiredVz - state.vz) * keelGrip;
  if (state.speed === 0 && Math.hypot(state.vx, state.vz) < 0.04) {
    state.vx = 0;
    state.vz = 0;
  }

  state.x += state.vx * dt;
  state.z += state.vz * dt;

  // Bounded basin walls & solid harbor obstacles (guaranteed push-out, zero world escape)
  let bumped = false;
  if (state.x < HARBOR_NAV_BOUNDS.minX) {
    state.x = HARBOR_NAV_BOUNDS.minX + 0.05;
    if (state.vx < 0) state.vx = -state.vx * 0.35;
    state.speed *= 0.48;
    bumped = true;
  } else if (state.x > HARBOR_NAV_BOUNDS.maxX) {
    state.x = HARBOR_NAV_BOUNDS.maxX - 0.05;
    if (state.vx > 0) state.vx = -state.vx * 0.35;
    state.speed *= 0.48;
    bumped = true;
  }
  if (state.z < HARBOR_NAV_BOUNDS.minZ) {
    state.z = HARBOR_NAV_BOUNDS.minZ + 0.05;
    if (state.vz < 0) state.vz = -state.vz * 0.35;
    state.speed *= 0.48;
    bumped = true;
  } else if (state.z > HARBOR_NAV_BOUNDS.maxZ) {
    state.z = HARBOR_NAV_BOUNDS.maxZ - 0.05;
    if (state.vz > 0) state.vz = -state.vz * 0.35;
    state.speed *= 0.48;
    bumped = true;
  }

  if (resolveCircleObstacle(state, HARBOR_HEADLAND.x, HARBOR_HEADLAND.z, HARBOR_HEADLAND.radius)) {
    bumped = true;
  }
  if (resolveBoxObstacle(state, HARBOR_START_PIER)) bumped = true;
  if (resolveBoxObstacle(state, HARBOR_TARGET_PIER)) bumped = true;
  for (const gate of HARBOR_BUOY_GATES) {
    if (resolveCircleObstacle(state, gate.leftPost[0], gate.leftPost[1], BUOY_POST_RADIUS)) bumped = true;
    if (resolveCircleObstacle(state, gate.rightPost[0], gate.rightPost[1], BUOY_POST_RADIUS)) bumped = true;
  }

  if (bumped && state.bumpCooldownTicks === 0) {
    state.bumpCount += 1;
    state.bumpCooldownTicks = 28;
    events.push({ kind: "hull_bump", tick: state.tick, x: state.x, z: state.z });
  }

  // Departure from start berth milestone
  if (!state.departedBerth) {
    const distFromStart = Math.hypot(state.x - HARBOR_START_BERTH.x, state.z - HARBOR_START_BERTH.z);
    if (distFromStart >= DEPART_BERTH_DISTANCE) {
      state.departedBerth = true;
      events.push({ kind: "depart_berth", tick: state.tick, x: state.x, z: state.z });
    }
  }

  // Sequential Buoy Gate checks + missed-gate recovery detection
  if (state.buoysPassed < HARBOR_BUOY_GATES.length) {
    const activeGate = HARBOR_BUOY_GATES[state.buoysPassed]!;
    const prevDx = prevX - activeGate.centerX;
    const prevDz = prevZ - activeGate.centerZ;
    const curDx = state.x - activeGate.centerX;
    const curDz = state.z - activeGate.centerZ;

    const prevAlong = prevDx * activeGate.normalX + prevDz * activeGate.normalZ;
    const curAlong = curDx * activeGate.normalX + curDz * activeGate.normalZ;
    const crossedForward = prevAlong < 0 && curAlong >= 0;
    const crossedBackward = prevAlong > 0 && curAlong <= 0;
    let passedBetweenPosts = false;
    if (crossedForward || crossedBackward) {
      const crossingFraction = -prevAlong / (curAlong - prevAlong);
      const crossX = prevDx + (curDx - prevDx) * crossingFraction;
      const crossZ = prevDz + (curDz - prevDz) * crossingFraction;
      const lateral = crossX * activeGate.tangentX + crossZ * activeGate.tangentZ;
      passedBetweenPosts =
        Math.abs(lateral) <= activeGate.halfWidth - BOAT_COLLISION_RADIUS - BUOY_POST_RADIUS;
    }

    if (passedBetweenPosts) {
      if (state.missedCurrentGate) {
        state.gateRecoveryCount += 1;
        state.missedCurrentGate = false;
      }
      if (state.buoysPassed === 0) state.gate1Cleared = true;
      if (state.buoysPassed === 1) state.gate2Cleared = true;
      state.buoysPassed += 1;
      events.push({
        kind: "buoy_cleared",
        tick: state.tick,
        x: activeGate.centerX,
        z: activeGate.centerZ,
        detail: activeGate.id,
      });
    } else if (crossedForward && !state.missedCurrentGate) {
      state.missedCurrentGate = true;
      state.gateMissedCount += 1;
      events.push({
        kind: "buoy_missed",
        tick: state.tick,
        x: state.x,
        z: state.z,
        detail: activeGate.id,
      });
    }
  }

  // Target Post Dock delivery check (requires both buoy gates cleared + safe docking speed)
  const dockDist = Math.hypot(state.x - HARBOR_TARGET_DOCK.x, state.z - HARBOR_TARGET_DOCK.z);
  const dockingSpeed = Math.max(Math.abs(state.speed), Math.hypot(state.vx, state.vz));
  state.inDockZone = dockDist <= HARBOR_TARGET_DOCK.radius;
  state.dockTooFast = false;
  state.dockNeedsBuoys = false;
  if (state.inDockZone) {
    if (state.buoysPassed < HARBOR_BUOY_GATES.length) {
      state.dockNeedsBuoys = true;
      state.dockHoldTicks = 0;
    } else if (dockingSpeed <= HARBOR_TARGET_DOCK.maxDockSpeed) {
      state.dockHoldTicks += 1;
      if (dockingSpeed <= 2.8 || state.dockHoldTicks >= 12) {
        state.delivered = true;
        state.speed = 0;
        state.vx = 0;
        state.vz = 0;
        state.yawRate = 0;
        state.starsEarned =
          state.elapsedSec <= 42 && state.bumpCount === 0
            ? 3
            : state.elapsedSec <= 65 && state.bumpCount <= 2
              ? 2
              : 1;
        const timeBonus = Math.max(0, Math.round((90 - state.elapsedSec) * 4));
        const cleanBonus = Math.max(0, 60 - state.bumpCount * 15);
        state.score = 200 + timeBonus + cleanBonus;
        events.push({
          kind: "dock_delivered",
          tick: state.tick,
          x: HARBOR_TARGET_DOCK.x,
          z: HARBOR_TARGET_DOCK.z,
        });
      }
    } else {
      state.dockTooFast = true;
      state.dockHoldTicks = 0;
    }
  } else {
    state.dockHoldTicks = 0;
  }

  // Progress score before delivery
  if (!state.delivered) {
    state.score = state.buoysPassed * 60 + (state.departedBerth ? 10 : 0);
  }

  // Dynamic visual tilt (strictly 0 when moored stationary at rest!)
  const targetRoll = Math.abs(state.speed) < 0.05 ? 0 : clamp(-state.yawRate * 0.075 * (0.4 + speedRatio), -0.22, 0.22);
  const targetPitch = Math.abs(state.speed) < 0.05 ? 0 : clamp((state.speed / topSpeed) * 0.065, -0.04, 0.08);
  state.rollRad += (targetRoll - state.rollRad) * Math.min(1, dt * 8);
  state.pitchRad += (targetPitch - state.pitchRad) * Math.min(1, dt * 8);
  if (Math.abs(state.speed) < 0.01 && Math.abs(state.rollRad) < 0.001) state.rollRad = 0;
  if (Math.abs(state.speed) < 0.01 && Math.abs(state.pitchRad) < 0.001) state.pitchRad = 0;

  return events;
}
