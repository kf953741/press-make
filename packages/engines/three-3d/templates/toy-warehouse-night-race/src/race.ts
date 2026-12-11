import { ContactBus, SplineRoadTrack } from "@pressmake/three-runtime";
import { KartDriftController, type KartDriftInput } from "@pressmake/three-runtime/kart-drift-physics";

export const DT = 1 / 60;
export const TOTAL_LAPS = 3;
export const COUNTDOWN_STEP_SEC = 0.62;
export const COUNTDOWN_TOTAL_SEC = COUNTDOWN_STEP_SEC * 3; // 1.86s: 3 -> 2 -> 1 -> GO!

export type DriftTier = 0 | 1 | 2 | 3;
export type StartLaunchResult = "none" | "perfect" | "good";
export type ItemKind = "nitro" | "pulse" | "shield";

export interface RaceCallbacks {
  onCountdownStage?: (stage: 3 | 2 | 1 | 0) => void;
  onStartLaunch?: (result: StartLaunchResult) => void;
  onDriftTierUp?: (tier: 1 | 2 | 3) => void;
  onDriftReleaseBoost?: (tier: 1 | 2 | 3) => void;
  onLapComplete?: (lapCompleted: number, lapTime: number, isBestLap: boolean, isFinalLap: boolean) => void;
  onCarBump?: (x: number, y: number, z: number, intensity: number, involvesPlayer: boolean) => void;
  onShieldBlock?: (carIndex: number, x: number, y: number, z: number) => void;
}

export const track = new SplineRoadTrack({
  closed: true,
  roadHalfWidth: 6.7,
  samplesPerSegment: 32,
  points: [
    [0, 35], [21, 35], [39, 29], [49, 14], [49, -12], [40, -33], [21, -40],
    [0, -40], [-18, -33], [-36, -42], [-53, -33], [-59, -10], [-55, 16], [-39, 34], [-21, 35],
  ].map(([x, z]) => ({ x, z, y: 0.03 })),
});

export const BOOST_PAD_FRACTIONS = [0.14, 0.31, 0.50, 0.69, 0.86] as const;

export interface FleetEntry {
  readonly id: string;
  readonly name: string;
  readonly color: string;
  readonly number: number;
  readonly station: number;
  readonly lane: number;
  readonly aiStyle: "apex" | "balanced" | "momentum";
  readonly baseTopSpeed: number;
  readonly preferredLane: number;
}

export const fleet: readonly FleetEntry[] = [
  { id: "player-kart", name: "你", color: "#ffc83d", number: 7, station: 0, lane: -2.05, aiStyle: "balanced", baseTopSpeed: 0.90, preferredLane: -1.8 },
  { id: "rival-22", name: "薄荷", color: "#42dbc4", number: 22, station: 4.9, lane: -0.2, aiStyle: "apex", baseTopSpeed: 0.78, preferredLane: -1.6 },
  { id: "rival-36", name: "果冻", color: "#fe6879", number: 36, station: 4.1, lane: 2.05, aiStyle: "balanced", baseTopSpeed: 0.81, preferredLane: 0.1 },
  { id: "rival-51", name: "蓝莓", color: "#758cff", number: 51, station: 0.4, lane: 2.05, aiStyle: "momentum", baseTopSpeed: 0.835, preferredLane: 1.9 },
];

export function angle(a: number): number {
  return Math.atan2(Math.sin(a), Math.cos(a));
}

function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

export interface ExtraCarState {
  driftChargeSec: number;
  driftTier: DriftTier;
  tierBoostTime: number;
  tierBoostLevel: DriftTier;
  itemNitroTime: number;
  perfectStartTime: number;
  shieldTimer: number;
  spinoutTimer: number;
  spinoutAngle: number;
  bumpCooldown: number;
  lapStartTime: number;
  lapTimes: number[];
  prevLap: number;
  totalProgress: number;
  visualPitchOffset: number;
  visualRollOffset: number;
}

function createExtraCarState(): ExtraCarState {
  return {
    driftChargeSec: 0,
    driftTier: 0,
    tierBoostTime: 0,
    tierBoostLevel: 0,
    itemNitroTime: 0,
    perfectStartTime: 0,
    shieldTimer: 0,
    spinoutTimer: 0,
    spinoutAngle: 0,
    bumpCooldown: 0,
    lapStartTime: 0,
    lapTimes: [],
    prevLap: 1,
    totalProgress: 0,
    visualPitchOffset: 0,
    visualRollOffset: 0,
  };
}

export type RaceController = ReturnType<typeof makeRace>;

export function makeRace(
  bus: ContactBus,
  pads: ConstructorParameters<typeof KartDriftController>[0]["boostPads"],
  seed: number,
  callbacks: RaceCallbacks = {},
) {
  const boostPads = pads ?? [];
  const cars = fleet.map((f, i) => new KartDriftController({
    track,
    bus,
    objectId: f.id,
    spawnS: f.station,
    spawnLateral: f.lane,
    boostPads,
    vehicleHalfWidth: 1.06,
    tuning: {
      topSpeed: f.baseTopSpeed,
      accelRate: i === 0 ? 1.22 : 1.14,
      gripSteerRate: i === 0 ? 0.98 : 0.94,
      driftTurnRate: i === 0 ? 0.90 : 0.84,
      driftGrip: i === 0 ? 1.04 : 1.0,
      miniBoostThrust: i === 0 ? 1.32 : 1.18,
      nitroThrust: 1.25,
    },
  }));

  const extras: ExtraCarState[] = fleet.map(() => createExtraCarState());
  const order: number[] = [];
  const times = [0, 0, 0, 0];

  let tick = 0;
  let countdownElapsed = 0;
  let countdownStage: 3 | 2 | 1 | 0 = 3;
  let countdownDone = false;
  let raceClock = 0;
  let started = false; // Player has launched off grid after GO! (strict zero-input invariant)
  let revLevel = 0;
  let throttleHeldDuringCountdown = false;
  let throttleFirstPressTime = -1;
  let earlyRevFastForward = false;
  let launchResult: StartLaunchResult = "none";
  let bestLapTime = 0;
  let lastLapTime = 0;
  let finalLapTriggered = false;
  let skipCountdown = false;

  function computeTotalProgress(index: number): number {
    const s = cars[index]!.state;
    return (s.lap - 1) + s.lapProgress;
  }

  function updateAllProgress() {
    for (let i = 0; i < cars.length; i++) {
      extras[i]!.totalProgress = computeTotalProgress(i);
    }
  }

  function rivalInput(index: number): KartDriftInput {
    const car = cars[index]!.state;
    const extra = extras[index]!;
    const entry = fleet[index]!;

    // During spinout, AI coasts gently and tries to recover.
    if (extra.spinoutTimer > 0) {
      return { throttle: 0.18, brake: 0.25, steer: 0, drift: false };
    }

    // Dynamic fair rubber-banding against the player.
    const playerProg = extras[0]!.totalProgress;
    const gapMeters = (playerProg - extra.totalProgress) * track.totalLength;
    let rubberFactor = 1.0;
    if (gapMeters > 10) {
      // Behind player: gentle catch-up up to +13%, never absurd teleport speed.
      rubberFactor = 1.0 + clamp((gapMeters - 10) / 85, 0, 1) * 0.13;
    } else if (gapMeters < -18) {
      // Far ahead of player: gentle ease-off down to -9% so races stay thrilling & winnable.
      rubberFactor = 1.0 - clamp((-gapMeters - 18) / 80, 0, 1) * 0.09;
    }
    // Slight final-lap intensity bump for excitement
    if (car.lap >= TOTAL_LAPS) {
      rubberFactor += 0.025;
    }
    const shieldMul = extra.shieldTimer > 0 ? 1.06 : 1.0;
    cars[index]!.setTuning({ topSpeed: clamp(entry.baseTopSpeed * rubberFactor * shieldMul, 0.64, 0.98) });

    // Lookahead + style-specific corner apex line + boost pad seeking + car avoidance
    const near = track.sampleAtS(car.trackS + 3);
    const aheadDist = 9 + car.speed * 0.25;
    const ahead = track.sampleAtS(car.trackS + aheadDist);
    const farAhead = track.sampleAtS(car.trackS + aheadDist + 12);
    const cornerDelta = angle(farAhead.heading - near.heading);
    const cornerAbs = Math.abs(cornerDelta);

    // Base lane by AI personality
    let desiredLane = entry.preferredLane + Math.sin(car.trackS * 0.028 + index * 2.1 + (seed % 17)) * 0.65;
    if (entry.aiStyle === "apex" && cornerAbs > 0.24) {
      // Dive inside the corner apex
      desiredLane = cornerDelta > 0 ? -3.4 : 3.4;
    } else if (entry.aiStyle === "momentum" && cornerAbs > 0.24) {
      // Wide-to-apex sweeping line
      desiredLane = cornerDelta > 0 ? 1.8 : -1.8;
    }

    // Seek nearby boost pads within 24m ahead
    for (const pad of boostPads) {
      let ds = pad.s - car.trackS;
      if (ds < -track.totalLength * 0.5) ds += track.totalLength;
      if (ds > track.totalLength * 0.5) ds -= track.totalLength;
      if (ds > 2 && ds < 24 && Math.abs(pad.lateral - car.lateralOffset) < 4.4) {
        desiredLane = pad.lateral;
        break;
      }
    }

    // Gentle side-by-side overtaking avoidance so karts don't clip into one another
    for (let j = 0; j < cars.length; j++) {
      if (j === index) continue;
      const other = cars[j]!.state;
      let ds = other.trackS - car.trackS;
      if (ds < -track.totalLength * 0.5) ds += track.totalLength;
      if (ds > track.totalLength * 0.5) ds -= track.totalLength;
      if (ds > -1.5 && ds < 9.5) {
        const dLat = car.lateralOffset - other.lateralOffset;
        if (Math.abs(dLat) < 2.6) {
          const pushSign = dLat >= 0 ? 1 : -1;
          desiredLane += pushSign * (2.6 - Math.abs(dLat)) * 0.85;
        }
      }
    }

    desiredLane = clamp(desiredLane, -4.6, 4.6);

    const goalX = ahead.centerX + ahead.rightX * desiredLane;
    const goalZ = ahead.centerZ + ahead.rightZ * desiredLane;
    const desiredHeading = Math.atan2(car.x - goalX, car.z - goalZ);
    const steerErr = -angle(desiredHeading - car.heading);

    const baseCruise = (23.2 + index * 1.15) * rubberFactor;
    const targetSpeed = baseCruise / (1 + cornerAbs * 0.58);
    const wantsDrift = cornerAbs > 0.52 && car.speed > 18 && Math.abs(steerErr) > 0.22;

    return {
      throttle: clamp(0.58 + (targetSpeed - car.speed) * 0.42, 0.15, 1),
      brake: clamp((car.speed - targetSpeed - 2.5) * 0.20, 0, 0.55),
      steer: clamp(steerErr * 2.45, -1, 1),
      drift: wantsDrift,
      autoMiniBoost: true,
    };
  }

  function applyExtraBoost(carIndex: number, extraAccel: number, maxSpeedFloor: number) {
    const s = cars[carIndex]!.state;
    const fwdX = -Math.sin(s.heading);
    const fwdZ = -Math.cos(s.heading);
    s.vx += fwdX * extraAccel * DT;
    s.vz += fwdZ * extraAccel * DT;
    const spd = Math.hypot(s.vx, s.vz);
    if (spd > maxSpeedFloor) {
      const scale = maxSpeedFloor / spd;
      s.vx *= scale;
      s.vz *= scale;
    }
    s.speed = Math.hypot(s.vx, s.vz);
    s.speedKmh = Math.round(s.speed * 5.2);
    s.boosting = true;
    s.boost = Math.max(s.boost, 0.92);
  }

  function applyLaunchPunch(carIndex: number, punch: number) {
    const s = cars[carIndex]!.state;
    const fwdX = -Math.sin(s.heading);
    const fwdZ = -Math.cos(s.heading);
    s.vx += fwdX * punch;
    s.vz += fwdZ * punch;
    s.speed = Math.hypot(s.vx, s.vz);
    s.speedKmh = Math.round(s.speed * 5.2);
  }

  function triggerNitroItem(carIndex: number) {
    const ex = extras[carIndex]!;
    ex.itemNitroTime = 2.4;
    applyLaunchPunch(carIndex, 7.2);
    const s = cars[carIndex]!.state;
    s.boosting = true;
    s.boost = 1.0;
    s.boostSource = "nitro";
    bus.emit({
      kind: "boost_ignite",
      tick: s.tick,
      position: [s.x, s.y + 0.42, s.z],
      normal: s.normal,
      velocity: [s.vx, s.vy, s.vz],
      speed: s.speed,
      surface: "asphalt",
      intensity: 1.35,
      objectId: fleet[carIndex]!.id,
      tag: "nitro",
    });
  }

  function triggerShieldItem(carIndex: number) {
    extras[carIndex]!.shieldTimer = 6.0;
  }

  function triggerSpinoutHit(carIndex: number): boolean {
    const ex = extras[carIndex]!;
    const s = cars[carIndex]!.state;
    if (ex.shieldTimer > 0) {
      ex.shieldTimer = 0;
      callbacks.onShieldBlock?.(carIndex, s.x, s.y + 0.7, s.z);
      return false;
    }
    ex.spinoutTimer = 1.2;
    ex.spinoutAngle = 0;
    ex.tierBoostTime = 0;
    ex.itemNitroTime = 0;
    s.vx *= 0.42;
    s.vz *= 0.42;
    s.speed = Math.hypot(s.vx, s.vz);
    s.speedKmh = Math.round(s.speed * 5.2);
    return true;
  }

  function resolveCarCollisions() {
    const minDist = 2.05;
    for (let i = 0; i < cars.length; i++) {
      for (let j = i + 1; j < cars.length; j++) {
        const a = cars[i]!.state;
        const b = cars[j]!.state;
        const dx = b.x - a.x;
        const dz = b.z - a.z;
        const dist = Math.hypot(dx, dz);
        if (dist <= 0.001 || dist >= minDist) continue;

        const nx = dx / dist;
        const nz = dz / dist;
        const overlap = (minDist - dist) * 0.52;
        a.x -= nx * overlap;
        a.z -= nz * overlap;
        b.x += nx * overlap;
        b.z += nz * overlap;

        const rvx = b.vx - a.vx;
        const rvz = b.vz - a.vz;
        const vn = rvx * nx + rvz * nz;
        if (vn < 0) {
          const impulse = -vn * 0.58;
          // Shielded kart shrugs off knockback
          const aMul = extras[i]!.shieldTimer > 0 ? 0.25 : 1.0;
          const bMul = extras[j]!.shieldTimer > 0 ? 0.25 : 1.0;
          a.vx -= nx * impulse * aMul;
          a.vz -= nz * impulse * aMul;
          b.vx += nx * impulse * bMul;
          b.vz += nz * impulse * bMul;

          if (extras[i]!.bumpCooldown <= 0 && extras[j]!.bumpCooldown <= 0 && -vn > 1.4) {
            extras[i]!.bumpCooldown = 0.35;
            extras[j]!.bumpCooldown = 0.35;
            const intensity = clamp(-vn / 14, 0.25, 1.0);
            callbacks.onCarBump?.((a.x + b.x) * 0.5, a.y + 0.55, (a.z + b.z) * 0.5, intensity, i === 0 || j === 0);
          }
        }
      }
    }
  }

  function standings(): number[] {
    const unfinished = cars
      .map((_, i) => i)
      .filter((i) => !order.includes(i))
      .sort((a, b) => extras[b]!.totalProgress - extras[a]!.totalProgress || a - b);
    return [...order, ...unfinished];
  }

  function estimateRemainingFinishTimes(): number[] {
    const result = [...times];
    const orderList = standings();
    let prevTime = 0;
    for (const i of orderList) {
      if (result[i]! > 0) {
        prevTime = Math.max(prevTime, result[i]!);
        continue;
      }
      const remLaps = Math.max(0.01, TOTAL_LAPS - extras[i]!.totalProgress);
      const remMeters = remLaps * track.totalLength;
      const avgSpeed = Math.max(22, cars[i]!.state.speed, 25.5);
      const rawEst = raceClock + remMeters / avgSpeed;
      result[i] = Math.max(prevTime + 0.14, rawEst);
      prevTime = result[i]!;
    }
    return result;
  }

  function step(input: KartDriftInput) {
    tick++;

    // Decrement bump cooldowns
    for (const ex of extras) {
      if (ex.bumpCooldown > 0) ex.bumpCooldown = Math.max(0, ex.bumpCooldown - DT);
    }

    // 1. 3-2-1-GO Countdown Phase
    if (!countdownDone) {
      if (skipCountdown) {
        countdownElapsed = COUNTDOWN_TOTAL_SEC;
      } else {
        // Holding throttle early during lights 3/2 rapidly revs through the tree to green (standard start),
        // whereas timing throttle inside the 1 -> GO window plays the full 1.86s tree and awards PERFECT START!
        if (input.throttle > 0.5 && countdownElapsed < COUNTDOWN_STEP_SEC * 1.5) {
          earlyRevFastForward = true;
        }
        countdownElapsed += earlyRevFastForward && input.throttle > 0.5 ? DT * 6.5 : DT;
      }

      // Engine revving during countdown
      if (input.throttle > 0.25) {
        revLevel = Math.min(1, revLevel + DT * 3.2);
        if (!throttleHeldDuringCountdown) {
          throttleHeldDuringCountdown = true;
          throttleFirstPressTime = countdownElapsed;
        }
      } else {
        revLevel = Math.max(0, revLevel - DT * 2.8);
        throttleHeldDuringCountdown = false;
      }

      const nextStage: 3 | 2 | 1 | 0 =
        countdownElapsed >= COUNTDOWN_TOTAL_SEC
          ? 0
          : countdownElapsed >= COUNTDOWN_STEP_SEC * 2
            ? 1
            : countdownElapsed >= COUNTDOWN_STEP_SEC
              ? 2
              : 3;

      if (nextStage !== countdownStage) {
        countdownStage = nextStage;
        callbacks.onCountdownStage?.(nextStage);
      }

      if (countdownElapsed >= COUNTDOWN_TOTAL_SEC) {
        countdownDone = true;
        // Evaluate Rocket Start window:
        // Pressing throttle inside the "1 -> GO" window awards PERFECT START!
        if (input.throttle > 0.25) {
          started = true;
          if (throttleFirstPressTime >= COUNTDOWN_STEP_SEC * 1.6) {
            launchResult = "perfect";
            extras[0]!.perfectStartTime = 1.25;
            applyLaunchPunch(0, 11.5);
            bus.emit({
              kind: "boost_ignite",
              tick,
              position: [cars[0]!.state.x, cars[0]!.state.y + 0.42, cars[0]!.state.z],
              normal: cars[0]!.state.normal,
              velocity: [cars[0]!.state.vx, 0, cars[0]!.state.vz],
              speed: cars[0]!.state.speed,
              surface: "asphalt",
              intensity: 1.35,
              objectId: fleet[0]!.id,
              tag: "perfect-start",
            });
          } else {
            launchResult = "good";
            extras[0]!.perfectStartTime = 0.48;
            applyLaunchPunch(0, 6.2);
          }
          callbacks.onStartLaunch?.(launchResult);
        }
      }
      updateAllProgress();
      return;
    }

    // 2. Active Race Phase (after GO!)
    revLevel = Math.max(0, revLevel - DT * 4);
    if (input.throttle > 0.05 || cars[0]!.state.speed > 0.5) {
      started = true;
    }
    if (!started) {
      updateAllProgress();
      return;
    }

    // Race clock advances once GO! has fired and player has launched, freezing cleanly once player crosses finish
    if (started && !order.includes(0)) {
      raceClock += DT;
    }

    const crossings: { index: number; fraction: number }[] = [];

    for (let i = 0; i < cars.length; i++) {
      const controller = cars[i]!;
      const ex = extras[i]!;
      const isPlayer = i === 0;

      // Update timers
      if (ex.shieldTimer > 0) ex.shieldTimer = Math.max(0, ex.shieldTimer - DT);
      if (ex.tierBoostTime > 0) {
        ex.tierBoostTime = Math.max(0, ex.tierBoostTime - DT);
        if (ex.tierBoostTime === 0) ex.tierBoostLevel = 0;
      }
      if (ex.itemNitroTime > 0) ex.itemNitroTime = Math.max(0, ex.itemNitroTime - DT);
      if (ex.perfectStartTime > 0) ex.perfectStartTime = Math.max(0, ex.perfectStartTime - DT);

      if (ex.spinoutTimer > 0) {
        ex.spinoutTimer = Math.max(0, ex.spinoutTimer - DT);
        ex.spinoutAngle = ex.spinoutTimer > 0 ? (1 - ex.spinoutTimer / 1.2) * Math.PI * 4 : 0;
      } else {
        ex.spinoutAngle = 0;
      }

      // Shield slight speed boost for player
      if (isPlayer) {
        const shieldMul = ex.shieldTimer > 0 ? 1.06 : 1.0;
        const finalLapMul = controller.state.lap >= TOTAL_LAPS ? 1.025 : 1.0;
        controller.setTuning({ topSpeed: fleet[0]!.baseTopSpeed * shieldMul * finalLapMul });
      }

      // Keep unfinished AI racing after GO! (if player has started, or let AI stay cleanly synchronized on start)
      // Wait: keeping AI parked until player launches on idle control run guarantees 100% deterministic control parity
      // AND starts AI immediately when player starts or 0.4s after GO! Wait: let's launch AI right when `started` OR when countdown finishes!
      // Wait: if AI launches immediately at GO!, player sees rivals take off if they hesitate — super authentic Mario Kart feel!
      // Does AI moving at GO! affect player's zero-input invariant? No! Player stays strictly at spawn (0 movement, raceStarted=false).
      if (order.includes(i)) {
        // Finished car smoothly coasts on autopilot around the circuit!
        if (!isPlayer) {
          controller.step(rivalInput(i), DT);
        } else {
          // Player finished: smoothly autopilot slow victory cruise
          const aiCoast = rivalInput(0);
          controller.step({ ...aiCoast, throttle: Math.min(aiCoast.throttle, 0.32), drift: false }, DT);
        }
        continue;
      }

      const wasDrifting = controller.state.drifting;
      const prevWallHits = controller.state.wallImpactCount;
      const beforeS = controller.state.trackS;

      let stepInput: KartDriftInput = isPlayer ? input : rivalInput(i);
      if (ex.spinoutTimer > 0) {
        stepInput = { ...stepInput, throttle: Math.min(stepInput.throttle, 0.15), drift: false, steer: 0 };
      }

      const state = controller.step(stepInput, DT);

      // 3-Tier Drift Charge & Release (Player)
      if (isPlayer) {
        if (state.drifting && state.speed > 7.5) {
          const slipBonus = 0.78 + clamp(Math.abs(state.slipAngle) * 1.45, 0, 0.72);
          ex.driftChargeSec += DT * slipBonus;
          const prevTier = ex.driftTier;
          const nextTier: DriftTier =
            ex.driftChargeSec >= 2.15 ? 3 : ex.driftChargeSec >= 1.25 ? 2 : ex.driftChargeSec >= 0.55 ? 1 : 0;
          if (nextTier > prevTier) {
            ex.driftTier = nextTier;
            callbacks.onDriftTierUp?.(nextTier as 1 | 2 | 3);
          }
        } else if (wasDrifting && !state.drifting) {
          const crashed = state.wallImpactCount > prevWallHits;
          const releasedTier = ex.driftTier;
          ex.driftChargeSec = 0;
          ex.driftTier = 0;
          if (!crashed && releasedTier > 0) {
            const durations = [0, 0.75, 1.25, 1.85] as const;
            const punches = [0, 3.8, 6.4, 9.2] as const;
            ex.tierBoostLevel = releasedTier;
            ex.tierBoostTime = Math.max(ex.tierBoostTime, durations[releasedTier]!);
            applyLaunchPunch(0, punches[releasedTier]!);
            callbacks.onDriftReleaseBoost?.(releasedTier as 1 | 2 | 3);
          }
        } else if (!state.drifting) {
          ex.driftChargeSec = 0;
          ex.driftTier = 0;
        }
      }

      // Apply active tiered drift boost / item nitro / perfect start boosts
      if (ex.itemNitroTime > 0) {
        applyExtraBoost(i, 28, 49.5);
        state.boostSource = "nitro";
        state.boost = 1.0;
      } else if (ex.perfectStartTime > 0) {
        applyExtraBoost(i, 24, 45.0);
        state.boostSource = "nitro";
        state.boost = 0.96;
      } else if (ex.tierBoostTime > 0) {
        const accelByTier = [0, 15, 21, 27] as const;
        const maxByTier = [36, 42.5, 46.0, 50.0] as const;
        applyExtraBoost(i, accelByTier[ex.tierBoostLevel]!, maxByTier[ex.tierBoostLevel]!);
        state.boostSource = ex.tierBoostLevel >= 2 ? "double-boost" : "mini-turbo";
        state.boost = ex.tierBoostLevel === 3 ? 1.0 : ex.tierBoostLevel === 2 ? 0.9 : 0.78;
      }

      // Apply spinout damping
      if (ex.spinoutTimer > 0) {
        state.vx *= Math.exp(-3.2 * DT);
        state.vz *= Math.exp(-3.2 * DT);
        state.speed = Math.hypot(state.vx, state.vz);
        state.speedKmh = Math.round(state.speed * 5.2);
      }

      // Visual suspension pitch/roll polish
      const targetPitch = state.boosting ? 0.055 : stepInput.brake > 0.2 ? -0.045 : 0;
      const targetRoll = -state.carveAngle * 0.095;
      ex.visualPitchOffset += (targetPitch - ex.visualPitchOffset) * clamp(DT * 10, 0, 1);
      ex.visualRollOffset += (targetRoll - ex.visualRollOffset) * clamp(DT * 10, 0, 1);

      // Lap completion & finish line checks
      if (state.lap > ex.prevLap) {
        const completedLap = ex.prevLap;
        ex.prevLap = state.lap;
        const currentTime = Math.max(0.01, raceClock);
        const lapTime = Math.max(0.01, currentTime - ex.lapStartTime);
        ex.lapStartTime = currentTime;
        ex.lapTimes.push(lapTime);

        if (isPlayer) {
          lastLapTime = lapTime;
          const isBest = bestLapTime === 0 || lapTime < bestLapTime;
          if (isBest) bestLapTime = lapTime;
          const isFinalLap = state.lap === TOTAL_LAPS;
          if (isFinalLap) finalLapTriggered = true;
          if (state.lap <= TOTAL_LAPS) {
            callbacks.onLapComplete?.(completedLap, lapTime, isBest, isFinalLap);
          }
        }

        if (state.lap > TOTAL_LAPS) {
          const denom = Math.max(0.001, (track.totalLength - beforeS) + state.trackS);
          const fraction = clamp((track.totalLength - beforeS) / denom, 0, 1);
          crossings.push({ index: i, fraction });
        }
      }
    }

    // Car-car soft elastic collisions
    resolveCarCollisions();

    // Record finishers in exact crossing order
    crossings.sort((a, b) => a.fraction - b.fraction);
    for (const { index, fraction } of crossings) {
      if (order.includes(index)) continue;
      order.push(index);
      times[index] = Math.max(0.01, raceClock - (1 - fraction) * DT);
    }

    updateAllProgress();
  }

  function reset(opts?: { skipCountdown?: boolean }) {
    cars.forEach((c, i) => {
      c.reset();
      c.setTuning({ topSpeed: fleet[i]!.baseTopSpeed });
    });
    for (let i = 0; i < extras.length; i++) {
      extras[i] = createExtraCarState();
    }
    order.length = 0;
    times.fill(0);
    tick = 0;
    countdownElapsed = 0;
    countdownStage = 3;
    countdownDone = false;
    raceClock = 0;
    started = false;
    revLevel = 0;
    throttleHeldDuringCountdown = false;
    throttleFirstPressTime = -1;
    earlyRevFastForward = false;
    launchResult = "none";
    bestLapTime = 0;
    lastLapTime = 0;
    finalLapTriggered = false;
    skipCountdown = Boolean(opts?.skipCountdown);
    updateAllProgress();
  }

  return {
    cars,
    extras,
    order,
    times,
    standings,
    estimateRemainingFinishTimes,
    triggerNitroItem,
    triggerShieldItem,
    triggerSpinoutHit,
    step,
    reset,
    get tick() { return tick; },
    get started() { return started; },
    get countdownDone() { return countdownDone; },
    get countdownStage() { return countdownStage; },
    get countdownProgress() { return clamp(countdownElapsed / COUNTDOWN_TOTAL_SEC, 0, 1); },
    get revLevel() { return revLevel; },
    get launchResult() { return launchResult; },
    get raceClock() { return raceClock; },
    get bestLapTime() { return bestLapTime; },
    get lastLapTime() { return lastLapTime; },
    get finalLapTriggered() { return finalLapTriggered; },
    get playerFinished() { return order.includes(0); },
    get totalLaps() { return TOTAL_LAPS; },
  };
}
