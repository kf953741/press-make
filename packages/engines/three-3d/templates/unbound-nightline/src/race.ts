import * as THREE from 'three';
import { RIVAL_LIVERIES } from './car';
import { ROAD_HALF_WIDTH, type ClosedCircuitTrack } from './track';
import type { PlayMode, RacePhase, RacerState, TuningValues } from './types';

export interface PlayerInputState {
  throttle: boolean;
  brake: boolean;
  left: boolean;
  right: boolean;
  drift: boolean;
  nitro: boolean;
}

export interface RaceEvents {
  onCountdownTick?: (step: 3 | 2 | 1 | 0) => void;
  onBoostPad?: (racer: RacerState) => void;
  onCheckpoint?: (index: number, label: string) => void;
  onLapComplete?: (lap: number, totalLaps: number, lapTime: number) => void;
  onFinish?: (playerRank: number) => void;
  onRacerFinish?: (racer: RacerState, standings: RacerState[]) => void;
  onDriftCashout?: (nitroGainPct: number) => void;
  onCollision?: (pos: THREE.Vector3, awayDir: THREE.Vector3, strength: number) => void;
  onGearShift?: (newGear: number) => void;
}

function makeInitialRacer(
  id: string,
  name: string,
  isPlayer: boolean,
  colorHex: string,
  gridSOffset: number,
  gridLat: number,
  aiBasePace: number,
  aiSkillSeed: number,
  track: ClosedCircuitTrack,
): RacerState {
  const s = track.wrapS(gridSOffset);
  const smp = track.sampleAtS(s);
  const pos = smp.pos.clone().addScaledVector(smp.right, gridLat);
  return {
    id,
    name,
    isPlayer,
    colorHex,
    pos,
    heading: smp.heading,
    visualYaw: smp.heading,
    speed: 0,
    steer: 0,
    slipAngle: 0,
    driftAmount: 0,
    driftDir: 0,
    nitroAmount: 0,
    nitroActive: false,
    braking: false,
    wheelSpin: 0,
    bodyPitch: 0,
    bodyRoll: 0,
    forward: smp.tangent.clone(),
    right: smp.right.clone(),
    rearLeftWorld: new THREE.Vector3(),
    rearRightWorld: new THREE.Vector3(),
    exhaustCenterWorld: new THREE.Vector3(),
    exhaustLeftWorld: new THREE.Vector3(),
    exhaustRightWorld: new THREE.Vector3(),
    tailLeftWorld: new THREE.Vector3(),
    tailRightWorld: new THREE.Vector3(),
    s,
    lateral: gridLat,
    lateralVel: 0,
    lap: 1,
    nextCheckpoint: 0,
    totalProgress: gridSOffset,
    finished: false,
    finishTime: 0,
    lapStartTime: 0,
    bestLapTime: 0,
    padBoostTimer: 0,
    driftChainCharge: 0,
    driftDistance: 0,
    maxSpeedKmh: 0,
    wrongWay: false,
    aiTargetLateral: gridLat,
    aiBasePace,
    aiSkillSeed,
  };
}

function computeGearFromKmh(kmh: number): number {
  if (kmh < 5) return 0;
  if (kmh < 68) return 1;
  if (kmh < 120) return 2;
  if (kmh < 175) return 3;
  if (kmh < 235) return 4;
  if (kmh < 290) return 5;
  return 6;
}

function wrapAngleDelta(a: number): number {
  let d = a % (Math.PI * 2);
  if (d > Math.PI) d -= Math.PI * 2;
  if (d < -Math.PI) d += Math.PI * 2;
  return d;
}

export class StreetRaceSimulation {
  public readonly track: ClosedCircuitTrack;
  public racers: RacerState[] = [];
  public player!: RacerState;
  public rivals: RacerState[] = [];

  public playMode: PlayMode = 'racing';
  public phase: RacePhase = 'countdown';
  public countdownTimer = 2.1;
  public countdownStep: 3 | 2 | 1 | 0 = 3;
  public raceTime = 0;
  public elapsedRaceTime = 0;
  public nitroGauge = 0.65;
  public launchRev = 0;
  public perfectLaunchTriggered = false;
  public boostPadHitCount = 0;
  public wallHitCount = 0;
  public lastBannerText = '';
  public lastBannerTimer = 0;

  private seed: number;
  private tuning: TuningValues;
  private events: RaceEvents;
  private lastGear = 0;
  private hardSteerHold = 0;
  private impactSoundCooldown = 0;

  constructor(
    track: ClosedCircuitTrack,
    tuning: TuningValues,
    seed: number,
    events: RaceEvents = {},
  ) {
    this.track = track;
    this.tuning = tuning;
    this.seed = seed;
    this.events = events;
    this.reset(seed, 'racing');
  }

  public setTuning(next: TuningValues) {
    this.tuning = next;
  }

  public reset(seed = this.seed, mode: PlayMode = this.playMode) {
    this.seed = seed;
    this.playMode = mode;
    this.raceTime = 0;
    this.elapsedRaceTime = 0;
    this.nitroGauge = mode === 'cruise' ? 0.90 : 0.65;
    this.launchRev = 0;
    this.perfectLaunchTriggered = false;
    this.boostPadHitCount = 0;
    this.wallHitCount = 0;
    this.lastGear = 0;
    this.hardSteerHold = 0;
    this.impactSoundCooldown = 0;
    this.lastBannerText = '';
    this.lastBannerTimer = 0;

    // 2x2 staggered grid just behind s = 0
    const rivalColors = ['#00e0ff', '#a855ff', '#ff9d1c'];
    const rivalPaces = [1.045, 1.015, 0.985];
    const rivalSlots: Array<[number, number]> = [
      [-10, -3.4],
      [-14, 3.4],
      [-20, -3.4],
    ];

    this.player = makeInitialRacer(
      'player',
      'YOU',
      true,
      '#c8ff2e',
      mode === 'cruise' ? 0 : -24,
      mode === 'cruise' ? 0 : 3.4,
      1.0,
      0,
      this.track,
    );

    this.rivals = RIVAL_LIVERIES.map((liv, i) =>
      makeInitialRacer(
        `rival-${i}`,
        liv.name,
        false,
        rivalColors[i],
        rivalSlots[i][0],
        rivalSlots[i][1],
        rivalPaces[i],
        ((this.seed + (i + 1) * 97) % 1000) / 1000,
        this.track,
      ),
    );

    this.racers = [this.player, ...this.rivals];

    if (mode === 'racing') {
      this.phase = 'countdown';
      this.countdownTimer = 2.1;
      this.countdownStep = 3;
      this.events.onCountdownTick?.(3);
    } else {
      this.phase = 'cruise';
      this.countdownTimer = 0;
      this.countdownStep = 0;
      if (mode === 'cruise') {
        this.player.speed = 36;
      }
    }
  }

  public showBanner(text: string, duration = 1.6) {
    this.lastBannerText = text;
    this.lastBannerTimer = duration;
  }

  public recoverPlayerToTrack() {
    const smp = this.track.sampleAtS(this.player.s);
    this.player.pos.copy(smp.pos);
    this.player.heading = smp.heading;
    this.player.visualYaw = smp.heading;
    this.player.lateral = 0;
    this.player.lateralVel = 0;
    this.player.speed = Math.max(16, Math.min(this.player.speed, 32));
    this.player.steer = 0;
    this.player.slipAngle = 0;
    this.player.driftAmount = 0;
    this.player.driftDir = 0;
    this.player.driftChainCharge = 0;
    this.player.bodyPitch = 0;
    this.player.bodyRoll = 0;
    this.player.wrongWay = false;
    this.showBanner('TRACK RECOVERY', 1.1);
  }

  public getStandings(): RacerState[] {
    return [...this.racers].sort((a, b) => {
      if (a.finished && b.finished) {
        const dtFinish = a.finishTime - b.finishTime;
        if (Math.abs(dtFinish) > 1e-9) return dtFinish;
        return b.totalProgress - a.totalProgress;
      }
      if (a.finished !== b.finished) return a.finished ? -1 : 1;
      return b.totalProgress - a.totalProgress;
    });
  }

  public getPlayerPosition(): number {
    const list = this.getStandings();
    return list.findIndex((r) => r.isPlayer) + 1;
  }

  public step(dt: number, input: PlayerInputState) {
    if (this.lastBannerTimer > 0) {
      this.lastBannerTimer = Math.max(0, this.lastBannerTimer - dt);
    }
    if (this.impactSoundCooldown > 0) {
      this.impactSoundCooldown = Math.max(0, this.impactSoundCooldown - dt);
    }

    if (this.playMode === 'showroom') {
      return;
    }

    // Handle 3-2-1-GO countdown
    if (this.phase === 'countdown') {
      this.countdownTimer -= dt;
      const nextStep: 3 | 2 | 1 | 0 =
        this.countdownTimer > 1.4 ? 3 : this.countdownTimer > 0.7 ? 2 : this.countdownTimer > 0 ? 1 : 0;

      if (nextStep !== this.countdownStep) {
        this.countdownStep = nextStep;
        this.events.onCountdownTick?.(nextStep);
      }

      // Allow pre-launch revving + wheel steering on the grid
      const steerIn = (input.left ? 1 : 0) - (input.right ? 1 : 0);
      this.player.steer = THREE.MathUtils.lerp(this.player.steer, steerIn * 0.45, Math.min(1, dt * 10));
      this.player.braking = input.drift || input.brake;
      this.player.nitroActive = input.nitro && this.nitroGauge > 0.05;
      this.player.nitroAmount = THREE.MathUtils.lerp(this.player.nitroAmount, this.player.nitroActive ? 0.45 : 0, dt * 8);

      if (input.throttle) {
        this.launchRev = Math.min(1, this.launchRev + dt * 1.45);
        this.player.bodyPitch = THREE.MathUtils.lerp(this.player.bodyPitch, -0.014 * this.launchRev, dt * 12);
      } else {
        this.launchRev = Math.max(0, this.launchRev - dt * 1.8);
        this.player.bodyPitch = THREE.MathUtils.lerp(this.player.bodyPitch, 0, dt * 10);
      }

      if (this.countdownTimer <= 0) {
        this.phase = 'racing';
        if (this.launchRev > 0.45) {
          this.perfectLaunchTriggered = true;
          this.player.speed = 24;
          this.player.padBoostTimer = 0.75;
          this.nitroGauge = Math.min(1, this.nitroGauge + 0.12);
          this.showBanner('PERFECT LAUNCH // OVERDRIVE', 1.4);
        } else {
          this.showBanner('GO // FULL THROTTLE!', 1.0);
        }
        // Give rivals a clean launch start
        for (const r of this.rivals) {
          r.speed = 12 + r.aiSkillSeed * 6;
        }
      }
      return;
    }

    const prevElapsed = this.elapsedRaceTime;
    if (this.playMode === 'racing') {
      this.elapsedRaceTime += dt;
      if (this.phase === 'racing') {
        this.raceTime = this.elapsedRaceTime;
      }
    }

    const prevProgress = this.racers.map((r) => r.totalProgress);

    // Step Player (manual control during racing & cruise; gentle autopilot after finish!)
    if (this.phase === 'finished') {
      this.stepAutopilotCruiser(this.player, dt, 34);
    } else {
      this.stepPlayerPhysics(dt, input);
    }

    // Step AI Rivals
    for (const rival of this.rivals) {
      this.stepAiRival(rival, dt);
    }

    // Resolve car-to-car collisions (only in racing mode so cruise stays peaceful)
    if (this.playMode === 'racing') {
      this.resolveCarCollisions(dt);
    }

    // Update lap & checkpoint progress for all racers (same-tick finishers ordered by exact crossing fraction)
    if (this.playMode === 'racing') {
      this.updateRacersProgress(prevProgress, prevElapsed, dt);
    } else {
      // Keep track projection fresh in cruise mode
      const proj = this.track.projectWorld(this.player.pos.x, this.player.pos.z, this.player.s);
      this.player.s = proj.s;
      this.player.lateral = proj.lateral;
    }
  }

  private stepPlayerPhysics(dt: number, input: PlayerInputState) {
    const p = this.player;
    const throttle = input.throttle ? 1 : 0;
    const brake = input.brake ? 1 : 0;
    const steerIn = (input.left ? 1 : 0) - (input.right ? 1 : 0);

    if (p.padBoostTimer > 0) p.padBoostTimer = Math.max(0, p.padBoostTimer - dt);

    const nitroBtn = input.nitro && this.nitroGauge > 0.04;
    p.nitroActive = nitroBtn || p.padBoostTimer > 0;

    if (nitroBtn) {
      this.nitroGauge = Math.max(0, this.nitroGauge - dt * 0.24);
      p.nitroAmount = THREE.MathUtils.lerp(p.nitroAmount, 1.0, Math.min(1, dt * 9));
    } else if (p.padBoostTimer > 0) {
      p.nitroAmount = THREE.MathUtils.lerp(p.nitroAmount, 0.92, Math.min(1, dt * 10));
    } else {
      this.nitroGauge = Math.min(1, this.nitroGauge + dt * (0.032 + p.driftAmount * 0.30));
      p.nitroAmount = THREE.MathUtils.lerp(p.nitroAmount, 0.0, Math.min(1, dt * 6.5));
    }

    // Track hard cornering for optional drift assist
    if (Math.abs(steerIn) > 0.5 && p.speed > 38) {
      this.hardSteerHold += dt;
    } else {
      this.hardSteerHold = 0;
    }
    const autoDrift = this.tuning.driftAssist && this.hardSteerHold > 0.22 && p.speed > 42 && !brake;
    const wantDrift = (input.drift || autoDrift) && Math.abs(steerIn) > 0.05 && p.speed > 16;

    const nitroMult = this.tuning.nitroPower;
    const padBonus = p.padBoostTimer > 0 ? 12 : 0;
    const baseMax = 71; // ~255 km/h
    const nitroMax = 71 + 21 * nitroMult;
    const maxSpeed = Math.min(99, (nitroBtn ? nitroMax : baseMax) + padBonus);

    const accelPower = throttle * (nitroBtn ? 46 * nitroMult : 30) + (p.padBoostTimer > 0 ? 34 : 0) - brake * 38;
    const drag = p.speed * (0.12 + p.driftAmount * 0.07);
    p.speed = THREE.MathUtils.clamp(p.speed + (accelPower - drag) * dt, 0, maxSpeed);
    p.braking = brake > 0.1 || (input.drift && p.speed > 20);

    // Responsive arcade steering
    const maxSteer = 0.54;
    const maxSlipAngle = 0.44;
    p.steer = THREE.MathUtils.lerp(p.steer, steerIn * maxSteer, 1 - Math.exp(-dt * 11));
    const steerNorm = THREE.MathUtils.clamp(p.steer / maxSteer, -1, 1);

    // Smooth continuous signed powerslide slip angle + drift direction (no Math.sign snap on countersteer/release)
    const targetSlip = wantDrift ? steerNorm * maxSlipAngle : 0;
    const slipRate = wantDrift ? 5.2 : 5.0;
    p.slipAngle = THREE.MathUtils.lerp(p.slipAngle, targetSlip, 1 - Math.exp(-dt * slipRate));

    const slipNorm = THREE.MathUtils.clamp(p.slipAngle / maxSlipAngle, -1, 1);
    const slipIntensity = Math.min(1, Math.abs(p.slipAngle) / 0.36);
    const targetDrift = wantDrift ? Math.max(0.96 * Math.abs(steerNorm), slipIntensity) : slipIntensity;
    const prevDrift = p.driftAmount;
    p.driftAmount = THREE.MathUtils.lerp(
      p.driftAmount,
      targetDrift,
      1 - Math.exp(-dt * (wantDrift ? 7.0 : 5.5)),
    );

    const targetDriftDir = wantDrift ? -steerNorm : -slipNorm;
    p.driftDir = THREE.MathUtils.lerp(p.driftDir, targetDriftDir, 1 - Math.exp(-dt * 6.0));

    const speedSteerFactor = Math.min(p.speed / 18, 1.32);
    const driftTurnBoost = THREE.MathUtils.lerp(1.05, 1.52, p.driftAmount);
    const turnRate = p.steer * speedSteerFactor * driftTurnBoost;
    p.heading += turnRate * dt;

    if (p.driftAmount > 0.35 && p.speed > 18) {
      p.driftChainCharge += dt;
      p.driftDistance += p.speed * dt;
    } else if (prevDrift > 0.38 && p.driftAmount <= 0.38 && p.driftChainCharge > 0.35) {
      // Cash out drift exit boost!
      const gainedPct = Math.min(35, Math.round(p.driftChainCharge * 22));
      p.speed = Math.min(maxSpeed + 8, p.speed + 7.5);
      this.events.onDriftCashout?.(gainedPct);
      this.showBanner(`DRIFT BOOST // +${gainedPct}% NITRO`, 1.15);
      p.driftChainCharge = 0;
    } else if (p.driftAmount < 0.15) {
      p.driftChainCharge = 0;
    }

    // Move car in world XZ
    p.pos.x += -Math.sin(p.heading) * p.speed * dt;
    p.pos.z += -Math.cos(p.heading) * p.speed * dt;

    // Project onto closed circuit and enforce smooth barrier deflection
    const prevS = p.s;
    const proj = this.track.projectWorld(p.pos.x, p.pos.z, prevS);
    const maxLat = ROAD_HALF_WIDTH - 1.28;
    if (Math.abs(proj.lateral) > maxLat) {
      const sign = Math.sign(proj.lateral);
      const fwdX = -Math.sin(p.heading);
      const fwdZ = -Math.cos(p.heading);
      const outwardDot = (fwdX * proj.right.x + fwdZ * proj.right.z) * sign;
      const fwdTrackDot = fwdX * proj.tangent.x + fwdZ * proj.tangent.z;

      p.pos.x = proj.pos.x + proj.right.x * sign * maxLat;
      p.pos.z = proj.pos.z + proj.right.z * sign * maxLat;

      // Smoothly damp outward heading parallel to barrier (rate-limited so wall contact never snaps)
      if (outwardDot > 0.015) {
        const barrierHeading = fwdTrackDot >= 0 ? proj.heading : proj.heading + Math.PI;
        const headingErr = wrapAngleDelta(barrierHeading - p.heading);
        const alignRate = 1 - Math.exp(-dt * (5.5 + outwardDot * 6.0));
        const maxAlignStep = dt * 2.4;
        p.heading += THREE.MathUtils.clamp(headingErr * alignRate, -maxAlignStep, maxAlignStep);
      }
      if (p.speed > 20 && outwardDot > 0.08 && this.impactSoundCooldown <= 0) {
        this.wallHitCount += 1;
        this.impactSoundCooldown = 0.25;
        const impactPos = p.pos.clone().addScaledVector(proj.right, sign * 0.9);
        impactPos.y = 0.35;
        const awayDir = proj.right.clone().multiplyScalar(-sign);
        this.events.onCollision?.(impactPos, awayDir, Math.min(1, (p.speed * outwardDot) / 35));
      }
      p.speed *= Math.max(0.88, 1 - Math.max(0, outwardDot) * 0.18);
      p.lateral = sign * maxLat;
    } else {
      p.lateral = proj.lateral;
    }
    p.visualYaw = p.heading + p.slipAngle;

    const deltaS = this.track.signedDeltaS(prevS, proj.s);
    p.s = proj.s;
    if (this.playMode === 'racing') {
      p.totalProgress += deltaS;
    }

    // Wrong-way check
    const fwdX = -Math.sin(p.heading);
    const fwdZ = -Math.cos(p.heading);
    const fwdDot = fwdX * proj.tangent.x + fwdZ * proj.tangent.z;
    p.wrongWay = fwdDot < -0.35 && p.speed > 4.5 && this.playMode === 'racing';

    // Boost pad trigger
    for (const pad of this.track.boostPads) {
      if (Math.abs(this.track.signedDeltaS(p.s, pad.s)) < pad.length * 0.55 && Math.abs(p.lateral - pad.lateral) < pad.width * 0.65) {
        if (p.padBoostTimer <= 0.1) {
          p.padBoostTimer = 1.45;
          p.speed = Math.max(p.speed + 16, 86);
          this.nitroGauge = Math.min(1, this.nitroGauge + 0.16);
          this.boostPadHitCount += 1;
          this.events.onBoostPad?.(p);
          this.showBanner('BOOST PAD // OVERDRIVE', 1.2);
        }
      }
    }

    const kmh = Math.round(p.speed * 3.6);
    if (kmh > p.maxSpeedKmh) p.maxSpeedKmh = kmh;
    const gear = computeGearFromKmh(kmh);
    if (gear > this.lastGear && this.lastGear > 0 && kmh > 65) {
      this.events.onGearShift?.(gear);
    }
    this.lastGear = gear;

    p.wheelSpin += (p.speed * dt) / 0.36;
    const bodyK = 1 - Math.exp(-dt * 8);
    p.bodyPitch = THREE.MathUtils.lerp(
      p.bodyPitch,
      brake * 0.032 - throttle * 0.015 - p.nitroAmount * 0.028,
      bodyK,
    );
    const lateralRollFactor = Math.min(1, p.speed / 14);
    const targetRoll = (-p.steer * 0.075 - p.slipAngle * 0.055) * lateralRollFactor;
    p.bodyRoll = THREE.MathUtils.lerp(p.bodyRoll, targetRoll, bodyK);
  }

  private stepAutopilotCruiser(r: RacerState, dt: number, targetSpeed: number) {
    const look = this.track.sampleAtS(r.s + 26);
    const targetPos = look.pos.clone().addScaledVector(look.right, r.aiTargetLateral * 0.5);
    const dx = targetPos.x - r.pos.x;
    const dz = targetPos.z - r.pos.z;
    const desiredHeading = Math.atan2(-dx, -dz);
    const err = wrapAngleDelta(desiredHeading - r.heading);

    const settleK = 1 - Math.exp(-dt * 6);
    r.steer = THREE.MathUtils.lerp(r.steer, THREE.MathUtils.clamp(err * 1.8, -0.5, 0.5), 1 - Math.exp(-dt * 8));
    r.heading += err * Math.min(1, dt * 5.2);
    r.speed = THREE.MathUtils.lerp(r.speed, targetSpeed, 1 - Math.exp(-dt * 2.5));
    r.slipAngle = THREE.MathUtils.lerp(r.slipAngle, 0, settleK);
    r.driftAmount = THREE.MathUtils.lerp(r.driftAmount, 0, settleK);
    r.driftDir = THREE.MathUtils.lerp(r.driftDir, 0, settleK);
    r.nitroActive = false;
    r.nitroAmount = THREE.MathUtils.lerp(r.nitroAmount, 0, settleK);
    r.braking = false;
    r.visualYaw = r.heading + r.slipAngle;

    r.pos.x += -Math.sin(r.heading) * r.speed * dt;
    r.pos.z += -Math.cos(r.heading) * r.speed * dt;
    const proj = this.track.projectWorld(r.pos.x, r.pos.z, r.s);
    r.s = proj.s;
    r.lateral = proj.lateral;
    r.wheelSpin += (r.speed * dt) / 0.36;
    r.bodyPitch = THREE.MathUtils.lerp(r.bodyPitch, 0, settleK);
    r.bodyRoll = THREE.MathUtils.lerp(r.bodyRoll, -r.steer * 0.06, settleK);
  }

  private stepAiRival(ai: RacerState, dt: number) {
    if (ai.padBoostTimer > 0) ai.padBoostTimer = Math.max(0, ai.padBoostTimer - dt);

    // Look ahead for curvature & boost pads
    const aheadNear = this.track.sampleAtS(ai.s + 24);
    const aheadFar = this.track.sampleAtS(ai.s + 48);
    const cornerCurve = Math.max(Math.abs(aheadNear.curvature), Math.abs(aheadFar.curvature));

    // Gently weave racing line & aim toward boost pads if within lateral reach
    let desiredLat = Math.sin(this.raceTime * 0.28 + ai.aiSkillSeed * 12) * 3.8 + (ai.aiSkillSeed - 0.5) * 4.0;
    for (const pad of this.track.boostPads) {
      const ds = this.track.signedDeltaS(ai.s, pad.s);
      if (ds > 4 && ds < 65 && Math.abs(pad.lateral - ai.lateral) < 5.5) {
        desiredLat = pad.lateral;
        break;
      }
    }
    ai.aiTargetLateral = THREE.MathUtils.lerp(ai.aiTargetLateral, THREE.MathUtils.clamp(desiredLat, -6.5, 6.5), dt * 1.6);

    const targetPos = aheadNear.pos.clone().addScaledVector(aheadNear.right, ai.aiTargetLateral);
    const dx = targetPos.x - ai.pos.x;
    const dz = targetPos.z - ai.pos.z;
    const desiredHeading = Math.atan2(-dx, -dz);
    const err = wrapAngleDelta(desiredHeading - ai.heading);

    // Elastic rubber-banding relative to player so pack stays exciting
    const gapToPlayer = this.player.totalProgress - ai.totalProgress;
    let rubberFactor = 1.0;
    if (gapToPlayer > 75) rubberFactor = Math.min(1.20, 1.0 + (gapToPlayer - 75) / 360);
    else if (gapToPlayer < -85) rubberFactor = Math.max(0.88, 1.0 + (gapToPlayer + 85) / 500);

    const cornerSlowdown = Math.max(0.64, 1.0 - cornerCurve * 22);
    const padBonus = ai.padBoostTimer > 0 ? 15 : 0;
    const straightNitro = cornerCurve < 0.003 && gapToPlayer > 25 && Math.sin(this.raceTime * 0.7 + ai.aiSkillSeed * 9) > 0.35;

    ai.nitroActive = straightNitro || ai.padBoostTimer > 0;
    ai.nitroAmount = THREE.MathUtils.lerp(ai.nitroAmount, ai.nitroActive ? 0.9 : 0, dt * 6);

    const targetSpeed =
      (67 * ai.aiBasePace * this.tuning.aiDifficulty * rubberFactor * cornerSlowdown) +
      (straightNitro ? 10 : 0) +
      padBonus;

    const accel = targetSpeed > ai.speed ? 24 : 30;
    ai.speed = THREE.MathUtils.lerp(ai.speed, targetSpeed, Math.min(1, (accel * dt) / 22));
    ai.braking = targetSpeed < ai.speed - 4;

    const maxAiSteer = 0.52;
    const maxAiSlip = 0.28;
    ai.steer = THREE.MathUtils.lerp(
      ai.steer,
      THREE.MathUtils.clamp(err * 1.9, -maxAiSteer, maxAiSteer),
      1 - Math.exp(-dt * 10),
    );
    ai.heading += err * Math.min(1, dt * 6.4);

    // Subtle continuous visual drift in sharp corners (zero Math.sign snap)
    const aiSteerNorm = THREE.MathUtils.clamp(ai.steer / maxAiSteer, -1, 1);
    const aiWantDrift = Math.abs(err) > 0.22 && ai.speed > 32;
    const aiTargetSlip = aiWantDrift ? aiSteerNorm * maxAiSlip : 0;
    ai.slipAngle = THREE.MathUtils.lerp(
      ai.slipAngle,
      aiTargetSlip,
      1 - Math.exp(-dt * (aiWantDrift ? 5.5 : 5.0)),
    );
    const aiSlipNorm = THREE.MathUtils.clamp(ai.slipAngle / maxAiSlip, -1, 1);
    const aiSlipIntensity = Math.min(1, Math.abs(ai.slipAngle) / 0.24);
    const aiTargetDrift = aiWantDrift
      ? Math.max(0.65 * Math.abs(aiSteerNorm), aiSlipIntensity)
      : aiSlipIntensity;
    ai.driftAmount = THREE.MathUtils.lerp(ai.driftAmount, aiTargetDrift, 1 - Math.exp(-dt * 6.0));
    const aiTargetDriftDir = aiWantDrift ? -aiSteerNorm : -aiSlipNorm;
    ai.driftDir = THREE.MathUtils.lerp(ai.driftDir, aiTargetDriftDir, 1 - Math.exp(-dt * 6.0));
    ai.visualYaw = ai.heading + ai.slipAngle;

    ai.pos.x += -Math.sin(ai.heading) * ai.speed * dt;
    ai.pos.z += -Math.cos(ai.heading) * ai.speed * dt;

    const prevS = ai.s;
    const proj = this.track.projectWorld(ai.pos.x, ai.pos.z, prevS);
    const maxLat = ROAD_HALF_WIDTH - 1.35;
    if (Math.abs(proj.lateral) > maxLat) {
      const sign = Math.sign(proj.lateral);
      ai.pos.x = proj.pos.x + proj.right.x * sign * maxLat;
      ai.pos.z = proj.pos.z + proj.right.z * sign * maxLat;
      ai.lateral = sign * maxLat;
    } else {
      ai.lateral = proj.lateral;
    }

    // AI boost pad check
    for (const pad of this.track.boostPads) {
      if (Math.abs(this.track.signedDeltaS(proj.s, pad.s)) < pad.length * 0.55 && Math.abs(ai.lateral - pad.lateral) < pad.width * 0.65) {
        if (ai.padBoostTimer <= 0.1) ai.padBoostTimer = 1.2;
      }
    }

    const deltaS = this.track.signedDeltaS(prevS, proj.s);
    ai.s = proj.s;
    if (this.playMode === 'racing') {
      ai.totalProgress += deltaS;
    }

    ai.wheelSpin += (ai.speed * dt) / 0.36;
    ai.bodyPitch = THREE.MathUtils.lerp(ai.bodyPitch, ai.braking ? 0.022 : -0.012, dt * 6);
    ai.bodyRoll = THREE.MathUtils.lerp(ai.bodyRoll, -ai.steer * 0.07, dt * 6);
  }

  private resolveCarCollisions(_dt: number) {
    const minSepX = 2.05;
    const minSepZ = 4.35;
    const minRadius = 2.35;

    for (let i = 0; i < this.racers.length; i++) {
      for (let j = i + 1; j < this.racers.length; j++) {
        const a = this.racers[i];
        const b = this.racers[j];
        const dx = b.pos.x - a.pos.x;
        const dz = b.pos.z - a.pos.z;
        const distSq = dx * dx + dz * dz;
        if (distSq > minSepZ * minSepZ || distSq < 1e-6) continue;

        const dist = Math.sqrt(distSq);
        if (dist < minRadius) {
          const nx = dx / dist;
          const nz = dz / dist;
          const overlap = (minRadius - dist) * 0.52;

          a.pos.x -= nx * overlap;
          a.pos.z -= nz * overlap;
          b.pos.x += nx * overlap;
          b.pos.z += nz * overlap;

          // Exchange minor speed bump
          const avg = (a.speed + b.speed) * 0.5;
          a.speed = THREE.MathUtils.lerp(a.speed, avg * 0.96, 0.35);
          b.speed = THREE.MathUtils.lerp(b.speed, avg * 0.96, 0.35);

          if ((a.isPlayer || b.isPlayer) && this.impactSoundCooldown <= 0) {
            this.impactSoundCooldown = 0.28;
            const mid = new THREE.Vector3((a.pos.x + b.pos.x) * 0.5, 0.45, (a.pos.z + b.pos.z) * 0.5);
            const away = new THREE.Vector3(nx, 0, nz);
            this.events.onCollision?.(mid, away, 0.65);
          }
        } else {
          // Oriented check along average heading
          const sinH = -Math.sin(a.heading);
          const cosH = -Math.cos(a.heading);
          const fwd = dx * sinH + dz * cosH;
          const lat = dx * -cosH + dz * sinH;
          if (Math.abs(lat) < minSepX && Math.abs(fwd) < minSepZ) {
            const pushLat = (minSepX - Math.abs(lat)) * 0.35 * (lat >= 0 ? 1 : -1);
            const rx = -cosH;
            const rz = sinH;
            a.pos.x -= rx * pushLat;
            a.pos.z -= rz * pushLat;
            b.pos.x += rx * pushLat;
            b.pos.z += rz * pushLat;
          }
        }
      }
    }
  }

  private updateRacersProgress(prevProgress: number[], prevElapsed: number, dt: number) {
    const tickFinishers: Array<{ racer: RacerState; crossFraction: number; finishTime: number }> = [];

    for (let i = 0; i < this.racers.length; i++) {
      const r = this.racers[i];
      if (r.finished) continue;

      // Ordered checkpoints: 0 (25%), 1 (50%), 2 (75%)
      if (r.nextCheckpoint < this.track.checkpoints.length) {
        const cp = this.track.checkpoints[r.nextCheckpoint];
        const ds = this.track.signedDeltaS(cp.s, r.s);
        if (ds >= 0 && ds < 42) {
          if (r.isPlayer) {
            this.events.onCheckpoint?.(cp.index, cp.label);
          }
          r.nextCheckpoint += 1;
        }
      }

      // Lap completion when all 3 checkpoints cleared and totalProgress passes lap * trackLength
      const targetFinishDist = r.lap * this.track.totalLength;
      if (r.nextCheckpoint >= this.track.checkpoints.length && r.totalProgress >= targetFinishDist) {
        const prevProg = prevProgress[i];
        const deltaProg = r.totalProgress - prevProg;
        const crossFraction =
          deltaProg > 1e-6
            ? THREE.MathUtils.clamp((targetFinishDist - prevProg) / deltaProg, 0, 1)
            : 0;
        const crossTime = prevElapsed + crossFraction * dt;

        if (r.lap >= this.tuning.laps) {
          tickFinishers.push({ racer: r, crossFraction, finishTime: crossTime });
        } else {
          const lapTime = crossTime - r.lapStartTime;
          if (r.bestLapTime === 0 || lapTime < r.bestLapTime) {
            r.bestLapTime = lapTime;
          }
          r.lapStartTime = crossTime;
          r.nextCheckpoint = 0;
          r.lap += 1;
          if (r.isPlayer) {
            this.events.onLapComplete?.(r.lap, this.tuning.laps, lapTime);
            if (r.lap === this.tuning.laps) {
              this.showBanner(`FINAL LAP // LAP ${r.lap}/${this.tuning.laps}`, 2.0);
            } else {
              this.showBanner(`LAP ${r.lap}/${this.tuning.laps}`, 1.6);
            }
          }
        }
      }
    }

    if (tickFinishers.length === 0) return;

    // Sort same-tick finishers by exact sub-tick crossing fraction (independent of racers array order)
    tickFinishers.sort((a, b) => {
      const df = a.crossFraction - b.crossFraction;
      if (Math.abs(df) > 1e-9) return df;
      return b.racer.totalProgress - a.racer.totalProgress;
    });

    // Commit all same-tick finish states first so standings & player rank reflect exact crossing order
    let playerFinishedThisTick = false;
    for (const fin of tickFinishers) {
      const r = fin.racer;
      const lapTime = fin.finishTime - r.lapStartTime;
      if (r.bestLapTime === 0 || lapTime < r.bestLapTime) {
        r.bestLapTime = lapTime;
      }
      r.lapStartTime = fin.finishTime;
      r.nextCheckpoint = 0;
      r.finished = true;
      r.finishTime = fin.finishTime;
      if (r.isPlayer) {
        this.phase = 'finished';
        this.raceTime = fin.finishTime;
        playerFinishedThisTick = true;
      }
    }

    const standings = this.getStandings();
    for (const fin of tickFinishers) {
      this.events.onRacerFinish?.(fin.racer, standings);
    }
    if (playerFinishedThisTick) {
      const rank = this.getPlayerPosition();
      this.events.onFinish?.(rank);
    }
  }
}
