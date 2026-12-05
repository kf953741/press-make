import { SplineRoadTrack, type RoadSample } from "./arcade-car-physics.js";
import { ContactBus, type Vec3Tuple } from "./contact-bus.js";
import { FIXED_DT, safeVehicleTimeStep } from "./physics.js";

export type KartDriftPhase = "grip" | "drifting" | "recovering";

export type KartBoostSource = "none" | "mini-turbo" | "double-boost" | "nitro" | "boost-pad";

export interface KartBoostPad {
  /** Center longitudinal station along the track spline (meters). */
  readonly s: number;
  /** Signed lateral offset from track centerline (+ right, - left, meters). */
  readonly lateral: number;
  /** Longitudinal length of the pad (meters). */
  readonly length: number;
  /** Lateral width of the pad (meters). */
  readonly width: number;
}

export interface KartDriftTuning {
  /** Base max speed multiplier (default 1.0). */
  readonly topSpeed: number;
  /** Throttle acceleration multiplier (default 1.0). */
  readonly accelRate: number;
  /** Normal grip steering yaw authority multiplier (default 1.0). */
  readonly gripSteerRate: number;
  /** Drift nose rotation authority multiplier (default 1.0). */
  readonly driftTurnRate: number;
  /** Lateral velocity grip during drift (default 1.0; lower = wider slide). */
  readonly driftGrip: number;
  /** Mini-turbo / double-boost surge multiplier (default 1.0). */
  readonly miniBoostThrust: number;
  /** N2O canister thrust multiplier (default 1.0). */
  readonly nitroThrust: number;
  /** N2O gauge fill speed multiplier (default 1.0). */
  readonly nitroChargeRate: number;
}

export const DEFAULT_KART_DRIFT_TUNING: KartDriftTuning = {
  topSpeed: 1.0,
  accelRate: 1.0,
  gripSteerRate: 1.0,
  driftTurnRate: 1.0,
  driftGrip: 1.0,
  miniBoostThrust: 1.0,
  nitroThrust: 1.0,
  nitroChargeRate: 1.0,
};

export interface KartDriftInput {
  /** Forward throttle in [0, 1]. */
  readonly throttle: number;
  /** Brake / reverse in [0, 1]. */
  readonly brake: number;
  /** Steering in [-1, 1] (-1 left, +1 right, matching Three.js heading = atan2(-tx, -tz)). */
  readonly steer: number;
  /** Drift held (Shift / Space). */
  readonly drift: boolean;
  /** Optional rising-edge drift tap; controller also tracks prevDrift automatically. */
  readonly driftPressed?: boolean;
  /** Manual mini-turbo (`小喷`) tap during post-drift window (e.g. tapping ArrowUp / W / E). */
  readonly miniBoostPressed?: boolean;
  /** Consume 1 N2O canister (`Ctrl` / `X` / `Alt`). */
  readonly nitroPressed?: boolean;
  /** Optional mobile ergonomic flag that triggers mini-turbo automatically on clean drift release (default false). */
  readonly autoMiniBoost?: boolean;
}

export interface KartDriftState {
  tick: number;
  time: number;
  x: number;
  y: number;
  z: number;
  vx: number;
  vy: number;
  vz: number;
  /** Physical kart nose heading in radians (Three.js convention: fwd = (-sin(h), -cos(h))). */
  heading: number;
  /** Velocity travel heading in radians (atan2(-vx, -vz)). */
  travelHeading: number;
  /** True velocity-vs-heading slip angle: angleDiff(heading, travelHeading) in radians. */
  slipAngle: number;
  /** Visual/camera-aligned signed slip (+ right drift, - left drift). */
  visualSlipAngle: number;
  pitch: number;
  roll: number;
  speed: number;
  speedKmh: number;
  /** Camera & body lean carve signal (+ right, - left). */
  carveAngle: number;
  grounded: boolean;

  /** Authentic KartRider drift phase. */
  driftPhase: KartDriftPhase;
  drifting: boolean;
  /** Active drift direction: -1 left, +1 right, 0 none. */
  driftDir: -1 | 0 | 1;
  driftDuration: number;
  peakAbsSlip: number;
  counterSteering: boolean;
  driftChargeRate: number;
  driftPoints: number;

  /** Remaining manual mini-turbo (`小喷`) trigger window in seconds (0..0.65). */
  miniBoostWindow: number;
  /** Available chained mini-boosts (0..2; 2 via counter-tap `断位双喷`). */
  miniBoostCharges: number;
  miniBoostTime: number;
  miniBoostCount: number;
  doubleBoostReady: boolean;

  /** Current N2O gauge progress toward the next canister (0..1). */
  nitroGauge: number;
  /** Stored N2O canisters (0..2). */
  nitroSlots: number;
  maxNitroSlots: number;
  nitroTime: number;
  nitroCount: number;

  /** Track boost pad timer & counter. */
  padBoostTime: number;
  padBoostCount: number;

  /** Unified boost state for camera, hero presentation, and HUD. */
  boosting: boolean;
  boost: number;
  boostSource: KartBoostSource;

  wheelSpin: number;
  steerAngle: number;

  trackS: number;
  lateralOffset: number;
  lapProgress: number;
  lap: number;
  checkpointIndex: number;
  checkpointCount: number;
  distance: number;
  surface: "asphalt";
  normal: Vec3Tuple;
  wallHitCooldown: number;
  wallImpactCount: number;
  cumulativeYawDelta: number;
}

export interface KartDriftControllerOptions {
  readonly track: SplineRoadTrack;
  readonly bus: ContactBus;
  /** Unique identifier emitted on every ContactBus event (default "player-kart"). */
  readonly objectId?: string;
  readonly tuning?: Partial<KartDriftTuning>;
  readonly spawnS?: number;
  readonly spawnLateral?: number;
  /** Half-width of kart body for wall clamping (meters, default 1.05). */
  readonly vehicleHalfWidth?: number;
  /** Number of directional checkpoints around a closed circuit (default 4). */
  readonly checkpointCount?: number;
  /** Finish line station along track (default 0). */
  readonly finishLineS?: number;
  /** Shared track boost pad coordinates (structurally compatible with PathSurfaceHandle.boostPads). */
  readonly boostPads?: readonly KartBoostPad[];
  /** Starting N2O canisters (default 0, clamped 0..2). */
  readonly initialNitroSlots?: number;
}

export interface KartDriftControllerSnapshot {
  readonly state: KartDriftState;
  readonly tuning: KartDriftTuning;
  readonly padCooldowns: readonly number[];
  readonly prevDrift: boolean;
  readonly recoveryTimer: number;
  readonly wallCrashedThisDrift: boolean;
  readonly isCounterTapDrift: boolean;
  readonly lastCleanDriftDir: -1 | 0 | 1;
  readonly lastCleanDriftWindow: number;
  readonly miniBoostChainWindow: number;
  readonly activeMiniBoostTag: "mini-turbo" | "double-boost";
  readonly autoSecondBoostTimer: number;
  readonly boostPads: readonly KartBoostPad[];
  readonly spawnS: number;
  readonly spawnLateral: number;
  readonly initialNitroSlots: number;
  readonly finishLineS: number;
  readonly checkpointCount: number;
  readonly vehicleHalfWidth: number;
}

export interface KartKeyBindings {
  readonly throttle: readonly string[];
  readonly brake: readonly string[];
  readonly left: readonly string[];
  readonly right: readonly string[];
  readonly drift: readonly string[];
  readonly nitro: readonly string[];
  readonly miniBoost: readonly string[];
}

export const KART_DEFAULT_KEY_BINDINGS: KartKeyBindings = {
  throttle: ["ArrowUp", "KeyW"],
  brake: ["ArrowDown", "KeyS"],
  left: ["ArrowLeft", "KeyA"],
  right: ["ArrowRight", "KeyD"],
  drift: ["ShiftLeft", "ShiftRight", "Space"],
  nitro: ["ControlLeft", "ControlRight", "KeyX", "AltLeft", "AltRight"],
  miniBoost: ["ArrowUp", "KeyW", "KeyE"],
};

export interface KartInputStateHandle {
  onKeyDown(code: string, repeat?: boolean): void;
  onKeyUp(code: string): void;
  setTouchInput(patch: Partial<KartDriftInput>): void;
  clearTouchInput(): void;
  consumeInput(opts?: { readonly autoMiniBoost?: boolean }): KartDriftInput;
  peekInput(opts?: { readonly autoMiniBoost?: boolean }): KartDriftInput;
  reset(): void;
}

/**
 * Pure keyboard + touch input mapper supporting BOTH classic KartRider PC keys
 * (`Arrows + Shift + Ctrl`) and WASD (`WASD + Space + X`), with latched rising-edge
 * throttle-tap detection for manual `小喷` (mini-turbo).
 */
export function createKartInputState(
  bindings: Partial<KartKeyBindings> = {},
): KartInputStateHandle {
  const b: KartKeyBindings = {
    throttle: bindings.throttle ?? KART_DEFAULT_KEY_BINDINGS.throttle,
    brake: bindings.brake ?? KART_DEFAULT_KEY_BINDINGS.brake,
    left: bindings.left ?? KART_DEFAULT_KEY_BINDINGS.left,
    right: bindings.right ?? KART_DEFAULT_KEY_BINDINGS.right,
    drift: bindings.drift ?? KART_DEFAULT_KEY_BINDINGS.drift,
    nitro: bindings.nitro ?? KART_DEFAULT_KEY_BINDINGS.nitro,
    miniBoost: bindings.miniBoost ?? KART_DEFAULT_KEY_BINDINGS.miniBoost,
  };

  const throttleSet = new Set(b.throttle);
  const brakeSet = new Set(b.brake);
  const leftSet = new Set(b.left);
  const rightSet = new Set(b.right);
  const driftSet = new Set(b.drift);
  const nitroSet = new Set(b.nitro);
  const miniBoostSet = new Set(b.miniBoost);

  const held = new Set<string>();
  let pendingDriftPress = false;
  let pendingMiniBoostPress = false;
  let pendingNitroPress = false;
  let touchOverlay: Partial<KartDriftInput> = {};

  const anyHeld = (set: ReadonlySet<string>): boolean => {
    for (const code of set) {
      if (held.has(code)) return true;
    }
    return false;
  };

  const buildSnapshot = (consumeLatches: boolean, autoMiniBoost?: boolean): KartDriftInput => {
    const keyThrottle = anyHeld(throttleSet) ? 1 : 0;
    const keyBrake = anyHeld(brakeSet) ? 1 : 0;
    const keySteer = (anyHeld(rightSet) ? 1 : 0) - (anyHeld(leftSet) ? 1 : 0);
    const keyDrift = anyHeld(driftSet);

    const throttle = clamp(
      touchOverlay.throttle !== undefined ? Math.max(keyThrottle, touchOverlay.throttle) : keyThrottle,
      0,
      1,
    );
    const brake = clamp(
      touchOverlay.brake !== undefined ? Math.max(keyBrake, touchOverlay.brake) : keyBrake,
      0,
      1,
    );
    const steer = clamp(
      touchOverlay.steer !== undefined && Math.abs(touchOverlay.steer) > 1e-4 ? touchOverlay.steer : keySteer,
      -1,
      1,
    );
    const drift = keyDrift || Boolean(touchOverlay.drift);
    const driftPressed = pendingDriftPress || Boolean(touchOverlay.driftPressed);
    const miniBoostPressed = pendingMiniBoostPress || Boolean(touchOverlay.miniBoostPressed);
    const nitroPressed = pendingNitroPress || Boolean(touchOverlay.nitroPressed);

    if (consumeLatches) {
      pendingDriftPress = false;
      pendingMiniBoostPress = false;
      pendingNitroPress = false;
      if (touchOverlay.driftPressed || touchOverlay.miniBoostPressed || touchOverlay.nitroPressed) {
        touchOverlay = {
          ...touchOverlay,
          driftPressed: false,
          miniBoostPressed: false,
          nitroPressed: false,
        };
      }
    }

    return {
      throttle,
      brake,
      steer,
      drift,
      driftPressed,
      miniBoostPressed,
      nitroPressed,
      autoMiniBoost: autoMiniBoost ?? touchOverlay.autoMiniBoost ?? false,
    };
  };

  return {
    onKeyDown(code: string, repeat = false): void {
      const wasHeld = held.has(code);
      held.add(code);
      if (repeat || wasHeld) return;
      if (driftSet.has(code)) pendingDriftPress = true;
      if (miniBoostSet.has(code)) pendingMiniBoostPress = true;
      if (nitroSet.has(code)) pendingNitroPress = true;
    },
    onKeyUp(code: string): void {
      held.delete(code);
    },
    setTouchInput(patch: Partial<KartDriftInput>): void {
      if (patch.driftPressed) pendingDriftPress = true;
      if (patch.miniBoostPressed) pendingMiniBoostPress = true;
      if (patch.nitroPressed) pendingNitroPress = true;
      touchOverlay = { ...touchOverlay, ...patch };
    },
    clearTouchInput(): void {
      touchOverlay = {};
    },
    consumeInput(opts?: { readonly autoMiniBoost?: boolean }): KartDriftInput {
      return buildSnapshot(true, opts?.autoMiniBoost);
    },
    peekInput(opts?: { readonly autoMiniBoost?: boolean }): KartDriftInput {
      return buildSnapshot(false, opts?.autoMiniBoost);
    },
    reset(): void {
      held.clear();
      pendingDriftPress = false;
      pendingMiniBoostPress = false;
      pendingNitroPress = false;
      touchOverlay = {};
    },
  };
}

function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

function wrapAngle(rad: number): number {
  let a = rad;
  while (a > Math.PI) a -= Math.PI * 2;
  while (a < -Math.PI) a += Math.PI * 2;
  return a;
}

function angleDiff(a: number, b: number): number {
  return wrapAngle(a - b);
}

const MAX_NITRO_SLOTS = 2;
const MINI_BOOST_WINDOW_SEC = 0.65;
const MINI_BOOST_DURATION_SEC = 0.60;
const DOUBLE_BOOST_DURATION_SEC = 0.65;
const NITRO_DURATION_SEC = 2.8;
const BOOST_PAD_DURATION_SEC = 1.1;
const BOOST_PAD_COOLDOWN_SEC = 1.5;
const DRIFT_MIN_ENTRY_SPEED = 7.5;
const DRIFT_MIN_STEER = 0.12;
const DRIFT_MIN_CLEAN_DURATION = 0.12;
const DRIFT_MIN_CLEAN_SLIP = 0.14;
const COUNTER_TAP_MIN_DURATION = 0.06;

/**
 * Authentic KartRider-style (`跑跑卡丁车`) free-plane 2D/3D drift physics controller.
 *
 * - Real free-plane XZ velocity & heading integration projected onto `SplineRoadTrack`
 *   (never rail-locked `(progress, lane)` and never auto-recentering!).
 * - Zero-input invariant: `throttle = 0` never auto-drives or completes laps.
 * - Instant drift entry (`>= 150ms` tap-drift / `点漂`), true velocity-vs-heading slip angle,
 *   counter-steer straightening (`反打拉车头`), manual `小喷` + `断位双喷` chaining,
 *   2-slot N2O canister charging & firing, shared track boost pads, forgiving glancing wall bounce,
 *   and sequential directional checkpoint lap progression.
 */
export class KartDriftController {
  readonly state: KartDriftState;
  readonly objectId: string;
  private tuning: KartDriftTuning;
  private track: SplineRoadTrack;
  private readonly bus: ContactBus;
  private spawnS: number;
  private spawnLateral: number;
  private vehicleHalfWidth: number;
  private checkpointCount: number;
  private finishLineS: number;
  private initialNitroSlots: number;
  private boostPads: readonly KartBoostPad[];
  private padCooldowns: number[];

  private prevDrift = false;
  private recoveryTimer = 0;
  private wallCrashedThisDrift = false;
  private isCounterTapDrift = false;
  private lastCleanDriftDir: -1 | 0 | 1 = 0;
  private lastCleanDriftWindow = 0;
  private miniBoostChainWindow = 0;
  private activeMiniBoostTag: "mini-turbo" | "double-boost" = "mini-turbo";
  private autoSecondBoostTimer = 0;

  constructor(opts: KartDriftControllerOptions) {
    this.track = opts.track;
    this.bus = opts.bus;
    this.objectId = opts.objectId?.trim() || "player-kart";
    this.tuning = { ...DEFAULT_KART_DRIFT_TUNING, ...opts.tuning };
    this.spawnS = opts.spawnS ?? 0;
    this.spawnLateral = opts.spawnLateral ?? 0;
    this.vehicleHalfWidth = clamp(opts.vehicleHalfWidth ?? 1.05, 0.35, Math.max(0.5, this.track.roadHalfWidth - 0.5));
    this.checkpointCount = Math.max(3, Math.floor(opts.checkpointCount ?? 4));
    this.finishLineS = this.normalizeTrackS(opts.finishLineS ?? 0);
    this.initialNitroSlots = clamp(Math.floor(opts.initialNitroSlots ?? 0), 0, MAX_NITRO_SLOTS);
    this.boostPads = opts.boostPads ? opts.boostPads.map((pad) => ({ ...pad })) : [];
    this.padCooldowns = this.boostPads.map(() => 0);

    const r0 = this.track.sampleAtS(this.spawnS, this.spawnLateral);
    const relFrac0 = this.relativeFinishFrac(r0.s);
    const initialLapProgress = this.track.closed
      ? (relFrac0 > 0.75 ? 0 : relFrac0)
      : r0.s / this.track.totalLength;

    this.state = {
      tick: 0,
      time: 0,
      x: r0.centerX + r0.rightX * this.spawnLateral,
      y: r0.roadHeight,
      z: r0.centerZ + r0.rightZ * this.spawnLateral,
      vx: 0,
      vy: 0,
      vz: 0,
      heading: r0.heading,
      travelHeading: r0.heading,
      slipAngle: 0,
      visualSlipAngle: 0,
      pitch: 0,
      roll: r0.bank,
      speed: 0,
      speedKmh: 0,
      carveAngle: 0,
      grounded: true,
      driftPhase: "grip",
      drifting: false,
      driftDir: 0,
      driftDuration: 0,
      peakAbsSlip: 0,
      counterSteering: false,
      driftChargeRate: 0,
      driftPoints: 0,
      miniBoostWindow: 0,
      miniBoostCharges: 0,
      miniBoostTime: 0,
      miniBoostCount: 0,
      doubleBoostReady: false,
      nitroGauge: 0,
      nitroSlots: this.initialNitroSlots,
      maxNitroSlots: MAX_NITRO_SLOTS,
      nitroTime: 0,
      nitroCount: 0,
      padBoostTime: 0,
      padBoostCount: 0,
      boosting: false,
      boost: 0,
      boostSource: "none",
      wheelSpin: 0,
      steerAngle: 0,
      trackS: r0.s,
      lateralOffset: this.spawnLateral,
      lapProgress: initialLapProgress,
      lap: 1,
      checkpointIndex: 0,
      checkpointCount: this.checkpointCount,
      distance: 0,
      surface: "asphalt",
      normal: r0.normal,
      wallHitCooldown: 0,
      wallImpactCount: 0,
      cumulativeYawDelta: 0,
    };
  }

  /** Canonical player snapshot metrics. Pass the race clock in seconds (not engine uptime). */
  getRaceMetrics(raceTime: number, rank?: number, finished?: boolean) {
    const { speedKmh, lapProgress, lap, checkpointIndex, checkpointCount, wallImpactCount, trackS } = this.state;
    return {
      raceTime, speedKmh, wallImpactCount, checkpointIndex, checkpointCount,
      ...(this.track.closed ? { lapProgress, lap } : { progressMeters: trackS }),
      ...(rank !== undefined ? { rank } : {}),
      ...(finished !== undefined ? { raceFinished: finished } : {}),
    };
  }

  private normalizeTrackS(rawS: number): number {
    const len = this.track.totalLength;
    if (!Number.isFinite(rawS)) return 0;
    if (!this.track.closed) return clamp(rawS, 0, len);
    const rem = rawS % len;
    return rem < 0 ? rem + len : rem;
  }

  private relativeFinishFrac(trackS: number): number {
    const len = this.track.totalLength;
    if (!this.track.closed) return clamp(trackS / len, 0, 1);
    const rel = ((trackS - this.finishLineS) % len + len) % len;
    return rel / len;
  }

  private signedDeltaS(prevS: number, curS: number): number {
    let ds = curS - prevS;
    if (this.track.closed) {
      const len = this.track.totalLength;
      if (ds < -len * 0.5) ds += len;
      else if (ds > len * 0.5) ds -= len;
    }
    return ds;
  }

  setTrack(track: SplineRoadTrack): void {
    if (this.track === track) return;
    this.track = track;
    this.finishLineS = this.normalizeTrackS(this.finishLineS);
    const s = this.state;
    const road = track.projectPoint(s.x, s.z, undefined, s.y);
    s.trackS = road.s;
    s.lateralOffset = road.lateral;
    s.y = road.roadHeight;
    s.normal = road.normal;
    if (!track.closed) {
      s.lap = 1;
      s.checkpointIndex = 0;
      s.lapProgress = road.s / track.totalLength;
    } else {
      const frac = this.relativeFinishFrac(road.s);
      s.lapProgress = s.checkpointIndex === 0 && frac > 0.75 ? 0 : frac;
    }
  }

  setBoostPads(pads: readonly KartBoostPad[]): void {
    this.boostPads = pads.map((pad) => ({ ...pad }));
    this.padCooldowns = this.boostPads.map(() => 0);
  }

  getBoostPads(): readonly KartBoostPad[] {
    return this.boostPads.map((pad) => ({ ...pad }));
  }

  setTuning(patch: Partial<KartDriftTuning>): KartDriftTuning {
    this.tuning = {
      ...this.tuning,
      ...(patch.topSpeed !== undefined ? { topSpeed: clamp(patch.topSpeed, 0.55, 1.8) } : {}),
      ...(patch.accelRate !== undefined ? { accelRate: clamp(patch.accelRate, 0.5, 2.0) } : {}),
      ...(patch.gripSteerRate !== undefined ? { gripSteerRate: clamp(patch.gripSteerRate, 0.5, 2.0) } : {}),
      ...(patch.driftTurnRate !== undefined ? { driftTurnRate: clamp(patch.driftTurnRate, 0.5, 2.0) } : {}),
      ...(patch.driftGrip !== undefined ? { driftGrip: clamp(patch.driftGrip, 0.45, 2.0) } : {}),
      ...(patch.miniBoostThrust !== undefined ? { miniBoostThrust: clamp(patch.miniBoostThrust, 0.5, 2.2) } : {}),
      ...(patch.nitroThrust !== undefined ? { nitroThrust: clamp(patch.nitroThrust, 0.5, 2.2) } : {}),
      ...(patch.nitroChargeRate !== undefined ? { nitroChargeRate: clamp(patch.nitroChargeRate, 0.35, 3.0) } : {}),
    };
    return { ...this.tuning };
  }

  getTuning(): KartDriftTuning {
    return { ...this.tuning };
  }

  captureSnapshot(): KartDriftControllerSnapshot {
    return {
      state: {
        ...this.state,
        normal: [this.state.normal[0], this.state.normal[1], this.state.normal[2]],
      },
      tuning: { ...this.tuning },
      padCooldowns: [...this.padCooldowns],
      prevDrift: this.prevDrift,
      recoveryTimer: this.recoveryTimer,
      wallCrashedThisDrift: this.wallCrashedThisDrift,
      isCounterTapDrift: this.isCounterTapDrift,
      lastCleanDriftDir: this.lastCleanDriftDir,
      lastCleanDriftWindow: this.lastCleanDriftWindow,
      miniBoostChainWindow: this.miniBoostChainWindow,
      activeMiniBoostTag: this.activeMiniBoostTag,
      autoSecondBoostTimer: this.autoSecondBoostTimer,
      boostPads: this.boostPads.map((pad) => ({ ...pad })),
      spawnS: this.spawnS,
      spawnLateral: this.spawnLateral,
      initialNitroSlots: this.initialNitroSlots,
      finishLineS: this.finishLineS,
      checkpointCount: this.checkpointCount,
      vehicleHalfWidth: this.vehicleHalfWidth,
    };
  }

  restoreSnapshot(snap: KartDriftControllerSnapshot): void {
    Object.assign(this.state, snap.state, {
      normal: [snap.state.normal[0], snap.state.normal[1], snap.state.normal[2]] as Vec3Tuple,
    });
    this.tuning = { ...DEFAULT_KART_DRIFT_TUNING, ...snap.tuning };
    this.boostPads = snap.boostPads.map((pad) => ({ ...pad }));
    this.spawnS = snap.spawnS;
    this.spawnLateral = snap.spawnLateral;
    this.initialNitroSlots = snap.initialNitroSlots;
    this.finishLineS = snap.finishLineS;
    this.checkpointCount = snap.checkpointCount;
    this.vehicleHalfWidth = snap.vehicleHalfWidth;
    this.padCooldowns = this.boostPads.map((_, i) => snap.padCooldowns[i] ?? 0);
    this.prevDrift = snap.prevDrift;
    this.recoveryTimer = snap.recoveryTimer;
    this.wallCrashedThisDrift = snap.wallCrashedThisDrift;
    this.isCounterTapDrift = snap.isCounterTapDrift;
    this.lastCleanDriftDir = snap.lastCleanDriftDir;
    this.lastCleanDriftWindow = snap.lastCleanDriftWindow;
    this.miniBoostChainWindow = snap.miniBoostChainWindow;
    this.activeMiniBoostTag = snap.activeMiniBoostTag;
    this.autoSecondBoostTimer = snap.autoSecondBoostTimer;
  }

  reset(opts?: {
    readonly spawnS?: number;
    readonly spawnLateral?: number;
    readonly initialNitroSlots?: number;
  }): void {
    if (opts?.spawnS !== undefined) this.spawnS = opts.spawnS;
    if (opts?.spawnLateral !== undefined) this.spawnLateral = opts.spawnLateral;
    if (opts?.initialNitroSlots !== undefined) {
      this.initialNitroSlots = clamp(Math.floor(opts.initialNitroSlots), 0, MAX_NITRO_SLOTS);
    }

    this.prevDrift = false;
    this.recoveryTimer = 0;
    this.wallCrashedThisDrift = false;
    this.isCounterTapDrift = false;
    this.lastCleanDriftDir = 0;
    this.lastCleanDriftWindow = 0;
    this.miniBoostChainWindow = 0;
    this.activeMiniBoostTag = "mini-turbo";
    this.autoSecondBoostTimer = 0;
    for (let i = 0; i < this.padCooldowns.length; i++) this.padCooldowns[i] = 0;

    const r0 = this.track.sampleAtS(this.spawnS, this.spawnLateral);
    const relFrac0 = this.relativeFinishFrac(r0.s);
    const initialLapProgress = this.track.closed
      ? (relFrac0 > 0.75 ? 0 : relFrac0)
      : r0.s / this.track.totalLength;

    Object.assign(this.state, {
      tick: 0,
      time: 0,
      x: r0.centerX + r0.rightX * this.spawnLateral,
      y: r0.roadHeight,
      z: r0.centerZ + r0.rightZ * this.spawnLateral,
      vx: 0,
      vy: 0,
      vz: 0,
      heading: r0.heading,
      travelHeading: r0.heading,
      slipAngle: 0,
      visualSlipAngle: 0,
      pitch: 0,
      roll: r0.bank,
      speed: 0,
      speedKmh: 0,
      carveAngle: 0,
      grounded: true,
      driftPhase: "grip" as const,
      drifting: false,
      driftDir: 0 as const,
      driftDuration: 0,
      peakAbsSlip: 0,
      counterSteering: false,
      driftChargeRate: 0,
      driftPoints: 0,
      miniBoostWindow: 0,
      miniBoostCharges: 0,
      miniBoostTime: 0,
      miniBoostCount: 0,
      doubleBoostReady: false,
      nitroGauge: 0,
      nitroSlots: this.initialNitroSlots,
      maxNitroSlots: MAX_NITRO_SLOTS,
      nitroTime: 0,
      nitroCount: 0,
      padBoostTime: 0,
      padBoostCount: 0,
      boosting: false,
      boost: 0,
      boostSource: "none" as const,
      wheelSpin: 0,
      steerAngle: 0,
      trackS: r0.s,
      lateralOffset: this.spawnLateral,
      lapProgress: initialLapProgress,
      lap: 1,
      checkpointIndex: 0,
      checkpointCount: this.checkpointCount,
      distance: 0,
      surface: "asphalt" as const,
      normal: r0.normal,
      wallHitCooldown: 0,
      wallImpactCount: 0,
      cumulativeYawDelta: 0,
    });
  }

  private emitBoostIgnite(tag: "mini-turbo" | "double-boost" | "nitro" | "boost-pad", intensity: number): void {
    const s = this.state;
    this.bus.emit({
      kind: "boost_ignite",
      tick: s.tick,
      position: [s.x, s.y + 0.42, s.z],
      normal: s.normal,
      velocity: [s.vx, s.vy, s.vz],
      speed: s.speed,
      surface: "asphalt",
      intensity: clamp(intensity, 0.4, 1.6),
      objectId: this.objectId,
      tag,
    });
  }

  private fireMiniBoost(fwdX: number, fwdZ: number): boolean {
    const s = this.state;
    const t = this.tuning;
    if (s.miniBoostWindow <= 0 || s.miniBoostCharges <= 0) return false;

    const isSecondChain = s.doubleBoostReady && s.miniBoostCharges === 1;
    const tag: "mini-turbo" | "double-boost" = isSecondChain ? "double-boost" : "mini-turbo";
    const duration = isSecondChain ? DOUBLE_BOOST_DURATION_SEC : MINI_BOOST_DURATION_SEC;

    s.miniBoostCharges = Math.max(0, s.miniBoostCharges - 1);
    if (s.miniBoostCharges > 0) {
      s.miniBoostWindow = MINI_BOOST_WINDOW_SEC;
    } else {
      s.miniBoostWindow = 0;
      s.doubleBoostReady = false;
    }

    this.activeMiniBoostTag = tag;
    s.miniBoostTime = Math.max(s.miniBoostTime, duration);
    s.miniBoostCount += 1;
    this.miniBoostChainWindow = Math.max(duration + 0.35, 0.95);

    const punch = (isSecondChain ? 4.8 : 4.1) * t.miniBoostThrust;
    s.vx += fwdX * punch;
    s.vz += fwdZ * punch;

    this.emitBoostIgnite(tag, (isSecondChain ? 1.12 : 0.9) * t.miniBoostThrust);
    return true;
  }

  private completeDriftCleanly(
    autoMiniBoost: boolean,
    fwdX: number,
    fwdZ: number,
    isDoubleCut = false,
  ): void {
    const s = this.state;
    const qualified =
      !this.wallCrashedThisDrift &&
      s.speed >= 6.5 &&
      (isDoubleCut ||
        (this.isCounterTapDrift
          ? s.driftDuration >= COUNTER_TAP_MIN_DURATION
          : s.driftDuration >= DRIFT_MIN_CLEAN_DURATION && s.peakAbsSlip >= DRIFT_MIN_CLEAN_SLIP));

    const prevDir = s.driftDir;
    s.driftPhase = "recovering";
    s.drifting = false;
    s.driftDir = 0;
    s.counterSteering = false;
    this.recoveryTimer = 0.28;
    this.wallCrashedThisDrift = false;
    this.isCounterTapDrift = false;

    if (!qualified) return;

    const isChained =
      isDoubleCut ||
      s.miniBoostWindow > 0 ||
      this.miniBoostChainWindow > 0 ||
      (this.lastCleanDriftWindow > 0 && prevDir !== 0 && prevDir === -this.lastCleanDriftDir);

    if (isDoubleCut) {
      s.miniBoostCharges = 2;
      s.doubleBoostReady = true;
    } else if (isChained) {
      if (s.miniBoostCharges > 0) {
        s.miniBoostCharges = Math.min(2, s.miniBoostCharges + 1);
        s.doubleBoostReady = s.miniBoostCharges >= 2;
      } else {
        s.miniBoostCharges = 1;
        s.doubleBoostReady = true;
      }
    } else {
      s.miniBoostCharges = 1;
      s.doubleBoostReady = false;
    }

    s.miniBoostWindow = MINI_BOOST_WINDOW_SEC;
    if (prevDir !== 0) {
      this.lastCleanDriftDir = prevDir;
      this.lastCleanDriftWindow = MINI_BOOST_WINDOW_SEC;
    }

    if (autoMiniBoost) {
      this.fireMiniBoost(fwdX, fwdZ);
      if (s.miniBoostCharges > 0 && s.doubleBoostReady) {
        this.autoSecondBoostTimer = 0.28;
      }
    }
  }

  step(input: KartDriftInput, dt = FIXED_DT): KartDriftState {
    dt = safeVehicleTimeStep(dt);
    const s = this.state;
    const t = this.tuning;

    s.tick += 1;
    s.time += dt;
    if (s.wallHitCooldown > 0) s.wallHitCooldown = Math.max(0, s.wallHitCooldown - dt);
    if (this.lastCleanDriftWindow > 0) this.lastCleanDriftWindow = Math.max(0, this.lastCleanDriftWindow - dt);
    if (this.miniBoostChainWindow > 0) this.miniBoostChainWindow = Math.max(0, this.miniBoostChainWindow - dt);
    if (s.miniBoostTime > 0) s.miniBoostTime = Math.max(0, s.miniBoostTime - dt);
    if (s.nitroTime > 0) s.nitroTime = Math.max(0, s.nitroTime - dt);
    if (s.padBoostTime > 0) s.padBoostTime = Math.max(0, s.padBoostTime - dt);
    for (let i = 0; i < this.padCooldowns.length; i++) {
      if (this.padCooldowns[i]! > 0) {
        this.padCooldowns[i] = Math.max(0, this.padCooldowns[i]! - dt);
      }
    }

    const throttle = clamp(Number.isFinite(input.throttle) ? input.throttle : 0, 0, 1);
    const brake = clamp(Number.isFinite(input.brake) ? input.brake : 0, 0, 1);
    const steer = clamp(Number.isFinite(input.steer) ? input.steer : 0, -1, 1);
    const driftHeld = Boolean(input.drift);
    const driftRising = Boolean(input.driftPressed) || (driftHeld && !this.prevDrift);
    // `*Pressed` fields are per-tick edge-latched triggers (e.g. from createKartInputState().consumeInput()),
    // so back-to-back presses across consecutive ticks must never be dropped.
    const miniBoostRising = Boolean(input.miniBoostPressed);
    const nitroRising = Boolean(input.nitroPressed);
    const autoMiniBoost = Boolean(input.autoMiniBoost);

    // Decay post-drift mini-boost window cleanly
    if (s.miniBoostWindow > 0) {
      s.miniBoostWindow = Math.max(0, s.miniBoostWindow - dt);
      if (s.miniBoostWindow === 0) {
        s.miniBoostCharges = 0;
        s.doubleBoostReady = false;
        this.autoSecondBoostTimer = 0;
      }
    }

    const preFwdX = -Math.sin(s.heading);
    const preFwdZ = -Math.cos(s.heading);
    const preVFwd = s.vx * preFwdX + s.vz * preFwdZ;

    // 1. Drift State Machine transitions
    if (s.driftPhase === "drifting") {
      const steerAlong = steer * s.driftDir;
      const counterTapCut =
        Boolean(input.driftPressed) &&
        !this.wallCrashedThisDrift &&
        steerAlong < -DRIFT_MIN_STEER &&
        s.driftDuration >= DRIFT_MIN_CLEAN_DURATION &&
        s.peakAbsSlip >= DRIFT_MIN_CLEAN_SLIP;

      if (counterTapCut) {
        this.completeDriftCleanly(autoMiniBoost, preFwdX, preFwdZ, true);
      } else if (!driftHeld || preVFwd < 5.0) {
        this.completeDriftCleanly(autoMiniBoost, preFwdX, preFwdZ, false);
      } else {
        s.driftDuration += dt;
        s.counterSteering = steerAlong < -DRIFT_MIN_STEER;
      }
    } else {
      if (s.driftPhase === "recovering") {
        this.recoveryTimer = Math.max(0, this.recoveryTimer - dt);
        if (this.recoveryTimer <= 0 || Math.abs(s.slipAngle) < 0.05) {
          s.driftPhase = "grip";
        }
      }

      // Instant drift entry (zero 0.67s lock; supports crisp 150ms tap-drifts, forward motion only!)
      if ((driftHeld || driftRising) && Math.abs(steer) > DRIFT_MIN_STEER && preVFwd >= DRIFT_MIN_ENTRY_SPEED) {
        const dir = (steer > 0 ? 1 : -1) as -1 | 1;
        this.isCounterTapDrift =
          (s.miniBoostWindow > 0 || this.lastCleanDriftWindow > 0) &&
          this.lastCleanDriftDir !== 0 &&
          dir === -this.lastCleanDriftDir;

        s.driftPhase = "drifting";
        s.drifting = true;
        s.driftDir = dir;
        s.driftDuration = dt;
        s.peakAbsSlip = Math.abs(s.slipAngle);
        s.counterSteering = false;
        this.wallCrashedThisDrift = false;
        this.autoSecondBoostTimer = 0;

        // Crisp KartRider Shift hop-kick initiates slip angle immediately
        const kick = (this.isCounterTapDrift ? 0.04 : 0.065) * t.driftTurnRate;
        const kickDelta = -dir * kick;
        s.heading = wrapAngle(s.heading + kickDelta);
        s.cumulativeYawDelta += Math.abs(kickDelta);
      }
    }

    // 2. Yaw & Steering Integration (free-plane, never magnetically snapped to road curves)
    let yawDelta = 0;
    if (s.driftPhase === "drifting") {
      const steerAlong = steer * s.driftDir;
      const signedDriftSlip = -s.driftDir * s.slipAngle;
      let yawMag: number;

      if (steerAlong >= 0) {
        yawMag = (1.85 + 1.15 * steerAlong) * t.driftTurnRate;
        // Soft natural KartRider slip ceiling so the kart holds a glorious drift without spinning backwards
        if (signedDriftSlip > 0.78) {
          yawMag *= clamp(1 - (signedDriftSlip - 0.78) / 0.34, 0.14, 1);
        }
      } else {
        const counterAmt = -steerAlong;
        if (signedDriftSlip <= 0.04) {
          // Already straightened: lock nose neatly along velocity instead of wagging past zero
          yawMag = 0;
        } else {
          // Counter-steer (`反打拉车头`): dramatically reduces drift yaw and rotates nose back toward travel
          yawMag = (0.72 - 1.58 * counterAmt) * t.driftTurnRate;
        }
      }

      const speedAuthority = clamp(0.65 + s.speed / 28, 0.65, 1.12);
      yawDelta = -s.driftDir * yawMag * speedAuthority * dt;
    } else if (s.speed > 0.15) {
      const speedTurnScale = clamp(s.speed / 9.5, 0, 1) * clamp(1.12 - s.speed / 95, 0.68, 1.08);
      const revSign = s.vx * preFwdX + s.vz * preFwdZ < -0.5 ? -1 : 1;
      const yawRate = -steer * 1.95 * t.gripSteerRate * speedTurnScale * revSign;
      yawDelta = yawRate * dt;
    }

    if (yawDelta !== 0) {
      s.heading = wrapAngle(s.heading + yawDelta);
      s.cumulativeYawDelta += Math.abs(yawDelta);
    }

    const fwdX = -Math.sin(s.heading);
    const fwdZ = -Math.cos(s.heading);
    const rightX = Math.cos(s.heading);
    const rightZ = -Math.sin(s.heading);

    // 3. Manual Mini-Turbo (`小喷`), Auto-Double-Boost (mobile), and 2-Slot N2O Firing
    if (miniBoostRising) {
      this.fireMiniBoost(fwdX, fwdZ);
    } else if (autoMiniBoost && this.autoSecondBoostTimer > 0) {
      this.autoSecondBoostTimer = Math.max(0, this.autoSecondBoostTimer - dt);
      if (this.autoSecondBoostTimer === 0 && s.miniBoostCharges > 0) {
        this.fireMiniBoost(fwdX, fwdZ);
      }
    }

    if (nitroRising && s.nitroSlots >= 1) {
      s.nitroSlots -= 1;
      s.nitroTime = NITRO_DURATION_SEC;
      s.nitroCount += 1;
      const punch = 5.5 * t.nitroThrust;
      s.vx += fwdX * punch;
      s.vz += fwdZ * punch;
      this.emitBoostIgnite("nitro", 1.15 * t.nitroThrust);
    }

    // 4. Longitudinal & Lateral Velocity Integration (Strict Zero-Input Invariant!)
    const baseMaxSpeed = 36 * t.topSpeed;
    const miniMaxSpeed = 43.5 * t.topSpeed * (0.85 + 0.15 * t.miniBoostThrust);
    const padMaxSpeed = 49 * t.topSpeed;
    const nitroMaxSpeed = 52 * t.topSpeed * (0.85 + 0.15 * t.nitroThrust);

    let activeMaxSpeed = baseMaxSpeed;
    let boostAccel = 0;
    if (s.nitroTime > 0) {
      activeMaxSpeed = Math.max(activeMaxSpeed, nitroMaxSpeed);
      boostAccel += 26 * t.nitroThrust;
    }
    if (s.padBoostTime > 0) {
      activeMaxSpeed = Math.max(activeMaxSpeed, padMaxSpeed);
      boostAccel += 22;
    }
    if (s.miniBoostTime > 0) {
      activeMaxSpeed = Math.max(activeMaxSpeed, miniMaxSpeed);
      boostAccel += 16.5 * t.miniBoostThrust;
    }

    const vFwdBefore = s.vx * fwdX + s.vz * fwdZ;
    let forwardAccel = throttle > 0 ? 23.5 * throttle * t.accelRate * t.topSpeed : 0;
    forwardAccel += boostAccel;
    if (brake > 0) {
      if (vFwdBefore > 0.5) {
        forwardAccel -= 32 * brake;
      } else if (throttle === 0) {
        forwardAccel -= 12 * brake;
      }
    }

    s.vx += fwdX * forwardAccel * dt;
    s.vz += fwdZ * forwardAccel * dt;

    const vFwd = s.vx * fwdX + s.vz * fwdZ;
    const vLat = s.vx * rightX + s.vz * rightZ;

    let latDampRate: number;
    if (s.driftPhase === "drifting") {
      const steerAlong = steer * s.driftDir;
      if (steerAlong < -DRIFT_MIN_STEER) {
        // Counter-steering actively pulls velocity vector back toward kart nose (`反打拉车头`)
        const counterAmt = -steerAlong;
        latDampRate = (2.4 + 5.6 * counterAmt) * t.driftGrip;
      } else if (steerAlong > 0) {
        latDampRate = 1.42 * t.driftGrip;
      } else {
        latDampRate = 2.25 * t.driftGrip;
      }
    } else if (s.driftPhase === "recovering") {
      latDampRate = 9.5 * t.driftGrip;
    } else {
      latDampRate = 11.8;
    }

    const nextLat = vLat * Math.exp(-latDampRate * dt);
    const hasActiveDrive = throttle > 0 || boostAccel > 0 || brake > 0;
    const driftSpeedDrag =
      s.driftPhase === "drifting"
        ? s.counterSteering
          ? 0.08
          : 0.20
        : 0;
    const dragRate = (hasActiveDrive ? 0.34 : 1.45) + driftSpeedDrag;
    let nextFwd = clamp(vFwd * Math.exp(-dragRate * dt), -9.0, activeMaxSpeed);

    // Zero-input stationary snap so zero throttle never creeps
    if (!hasActiveDrive && Math.hypot(nextFwd, nextLat) < 0.04) {
      nextFwd = 0;
      s.vx = 0;
      s.vz = 0;
    } else {
      s.vx = fwdX * nextFwd + rightX * nextLat;
      s.vz = fwdZ * nextFwd + rightZ * nextLat;
    }

    // 5. Free-plane Position Integration & Road Projection
    const prevX = s.x;
    const prevZ = s.z;
    const prevS = s.trackS;
    s.x += s.vx * dt;
    s.z += s.vz * dt;
    const projectedX = s.x;
    const projectedZ = s.z;

    let road: RoadSample = this.track.projectPoint(s.x, s.z, prevS, s.y);
    const maxLat = Math.max(0.5, this.track.roadHalfWidth - this.vehicleHalfWidth);

    // 6. Forgiving Glancing Wall Bounce (removes outward component + mild angle-based scrub only)
    if (Math.abs(road.lateral) > maxLat) {
      const sign = Math.sign(road.lateral);
      const clampedLat = sign * maxLat;
      road = this.track.sampleAtS(road.s, clampedLat);
      s.x = road.centerX + road.rightX * clampedLat;
      s.z = road.centerZ + road.rightZ * clampedLat;

      const speedBefore = Math.hypot(s.vx, s.vz);
      const vAlong = s.vx * road.tangentX + s.vz * road.tangentZ;
      const vOut = (s.vx * road.rightX + s.vz * road.rightZ) * sign;

      if (vOut > 0) {
        const impactRatio = speedBefore > 0.5 ? clamp(vOut / speedBefore, 0, 1) : 0;
        const scrub = 1 - 0.14 * impactRatio - 0.24 * impactRatio * impactRatio;
        const nextAlong = vAlong * scrub;
        const bounceIn = Math.min(2.1, Math.max(0.25, vOut * 0.22));
        s.vx = road.tangentX * nextAlong - road.rightX * sign * bounceIn;
        s.vz = road.tangentZ * nextAlong - road.rightZ * sign * bounceIn;

        // Resolve contact in velocity space, leaving the nose under the driver's control.
        // Repeatedly pointing the nose down the road here turned the wall into auto-steer.
        const heavyImpact = vOut >= 9.0 || (impactRatio >= 0.55 && speedBefore >= 12.0);
        if (heavyImpact && s.driftPhase === "drifting") {
          s.driftPhase = "grip";
          s.drifting = false;
          s.driftDir = 0;
          s.counterSteering = false;
          this.wallCrashedThisDrift = true;
          this.isCounterTapDrift = false;
        }

        if (s.wallHitCooldown <= 0 && speedBefore > 1.5) {
          s.wallHitCooldown = 0.45;
          s.wallImpactCount += 1;
          this.bus.emit({
            kind: "hazard_hit",
            tick: s.tick,
            position: [s.x, road.roadHeight + 0.45, s.z],
            normal: road.normal,
            velocity: [s.vx, s.vy, s.vz],
            speed: speedBefore,
            surface: "asphalt",
            intensity: clamp(impactRatio * (speedBefore / 28), 0.25, 1.3),
            objectId: this.objectId,
            tag: heavyImpact ? "wall-crash" : "wall-scrape",
          });
        }
      }
    }

    // Open-track endpoint containment
    if (!this.track.closed && (road.s === 0 || road.s === this.track.totalLength)) {
      const end = road.s === 0 ? -1 : 1;
      const roadX = road.centerX + road.rightX * road.lateral;
      const roadZ = road.centerZ + road.rightZ * road.lateral;
      const beyondEnd = ((projectedX - roadX) * road.tangentX + (projectedZ - roadZ) * road.tangentZ) * end;
      if (beyondEnd > 0) {
        s.x = roadX;
        s.z = roadZ;
        const speedOut = (s.vx * road.tangentX + s.vz * road.tangentZ) * end;
        if (speedOut > 0) {
          s.vx -= road.tangentX * speedOut * end;
          s.vz -= road.tangentZ * speedOut * end;
        }
      }
    }

    // 7. Recompute true speed, travelHeading, and slipAngle
    s.speed = Math.hypot(s.vx, s.vz);
    const curFwdX = -Math.sin(s.heading);
    const curFwdZ = -Math.cos(s.heading);
    const curVFwd = s.vx * curFwdX + s.vz * curFwdZ;
    s.travelHeading = s.speed > 0.6 ? Math.atan2(-s.vx, -s.vz) : s.heading;
    s.slipAngle = curVFwd > 0.5 && s.speed > 0.6 ? angleDiff(s.heading, s.travelHeading) : 0;

    if (s.driftPhase === "drifting") {
      s.peakAbsSlip = Math.max(s.peakAbsSlip, Math.abs(s.slipAngle));
    }

    // 8. Track Boost Pads overlap check
    if (s.speed > 1.0 && this.boostPads.length > 0) {
      for (let i = 0; i < this.boostPads.length; i++) {
        if (this.padCooldowns[i]! > 0) continue;
        const pad = this.boostPads[i]!;
        const padS = this.normalizeTrackS(pad.s);
        const ds = Math.abs(this.signedDeltaS(padS, road.s));
        const dLat = Math.abs(road.lateral - pad.lateral);
        if (ds <= pad.length * 0.5 + 0.9 && dLat <= pad.width * 0.5 + 0.75) {
          this.padCooldowns[i] = BOOST_PAD_COOLDOWN_SEC;
          s.padBoostTime = Math.max(s.padBoostTime, BOOST_PAD_DURATION_SEC);
          s.padBoostCount += 1;
          s.vx += curFwdX * 4.5;
          s.vz += curFwdZ * 4.5;
          s.speed = Math.hypot(s.vx, s.vz);
          this.emitBoostIgnite("boost-pad", 1.05);
          break;
        }
      }
    }

    // 9. Drift N2O Charging (speed * |slipAngle| -> 2-slot canisters with excess rollover) & ContactBus drift VFX
    if (s.driftPhase === "drifting" && s.speed > DRIFT_MIN_ENTRY_SPEED) {
      const absSlip = Math.abs(s.slipAngle);
      const chargeStep = dt * s.speed * absSlip * 0.042 * t.nitroChargeRate;
      s.driftChargeRate = clamp(absSlip * 2.2, 0, 1.5);
      s.driftPoints += Math.round(absSlip * s.speed * dt * 8.5);

      if (s.nitroSlots < s.maxNitroSlots && chargeStep > 0) {
        s.nitroGauge += chargeStep;
        while (s.nitroGauge >= 1.0 && s.nitroSlots < s.maxNitroSlots) {
          s.nitroGauge -= 1.0;
          s.nitroSlots += 1;
        }
        if (s.nitroSlots >= s.maxNitroSlots) {
          s.nitroGauge = 0;
        }
      }

      if (s.tick % 2 === 0 && absSlip > 0.05) {
        this.bus.emit({
          kind: "ground_carve",
          tick: s.tick,
          position: [s.x, road.roadHeight + 0.08, s.z],
          normal: road.normal,
          velocity: [s.vx, s.vy, s.vz],
          speed: s.speed,
          surface: "asphalt",
          intensity: clamp(0.42 + absSlip * 1.15, 0.3, 1.45),
          objectId: this.objectId,
          tag: "drift",
        });
      }
    } else {
      s.driftChargeRate = 0;
    }

    // 10. Unified boost state & boost_tick emission
    s.boosting = s.nitroTime > 0 || s.padBoostTime > 0 || s.miniBoostTime > 0;
    if (s.nitroTime > 0) {
      s.boostSource = "nitro";
      s.boost = 1.0;
    } else if (s.padBoostTime > 0) {
      s.boostSource = "boost-pad";
      s.boost = 0.9;
    } else if (s.miniBoostTime > 0) {
      s.boostSource = this.activeMiniBoostTag;
      s.boost = this.activeMiniBoostTag === "double-boost" ? 0.85 : 0.72;
    } else {
      s.boostSource = "none";
      s.boost = 0;
    }

    if (s.boosting && s.tick % 3 === 0) {
      this.bus.emit({
        kind: "boost_tick",
        tick: s.tick,
        position: [s.x, road.roadHeight + 0.42, s.z],
        normal: road.normal,
        velocity: [s.vx, s.vy, s.vz],
        speed: s.speed,
        surface: "asphalt",
        intensity: clamp(s.boost, 0.35, 1.4),
        objectId: this.objectId,
        tag: s.boostSource,
      });
    }

    // 11. Directional Sequential Checkpoint Lap Counter (immune to reverse/oscillation cheese!)
    const deltaS = this.signedDeltaS(prevS, road.s);
    if (this.track.closed) {
      const prevFrac = this.relativeFinishFrac(prevS);
      const curFrac = this.relativeFinishFrac(road.s);
      const N = this.checkpointCount;

      if (deltaS > 0) {
        // Advance checkpoints sequentially in forward order only
        let curSector = Math.min(N - 1, Math.floor(curFrac * N));
        // If we wrapped forward across the finish line from last sector -> sector 0
        const crossedFinishForward = prevFrac >= (N - 1) / N && curFrac < 1 / N;
        if (crossedFinishForward) {
          if (s.checkpointIndex === N - 1) {
            s.lap += 1;
            s.checkpointIndex = 0;
            this.bus.emit({
              kind: "objective_hit",
              tick: s.tick,
              position: [s.x, road.roadHeight + 0.6, s.z],
              normal: road.normal,
              velocity: [s.vx, s.vy, s.vz],
              speed: s.speed,
              surface: "asphalt",
              intensity: 1.0,
              objectId: this.objectId,
              tag: "lap-complete",
            });
          }
        } else {
          // Strict forward boundary crossing: spawning inside sector 1 must not credit checkpoint 1 until boundary 1/N is actually crossed
          while (curSector > s.checkpointIndex && s.checkpointIndex + 1 <= N - 1) {
            const expectedBoundary = (s.checkpointIndex + 1) / N;
            if (prevFrac < expectedBoundary && curFrac >= expectedBoundary) {
              s.checkpointIndex += 1;
            } else {
              break;
            }
          }
        }
      }

      s.lapProgress = s.checkpointIndex === 0 && curFrac > 0.75 ? 0 : curFrac;
    } else {
      s.lapProgress = clamp(road.s / this.track.totalLength, 0, 1);
    }

    // 12. Visual telemetry & suspension posture
    s.trackS = road.s;
    s.lateralOffset = road.lateral;
    s.y = road.roadHeight;
    s.normal = road.normal;
    s.speedKmh = Math.round(s.speed * 5.2);
    s.distance += Math.hypot(s.x - prevX, s.z - prevZ);
    const finalVFwd = s.vx * curFwdX + s.vz * curFwdZ;
    s.wheelSpin += (finalVFwd / 0.28) * dt;
    s.grounded = true;

    const targetVisualSlip = clamp(-s.slipAngle, -1.0, 1.0);
    s.visualSlipAngle += (targetVisualSlip - s.visualSlipAngle) * clamp(dt * 14, 0, 1);
    s.steerAngle += (-steer * 0.52 - s.steerAngle) * clamp(dt * 15, 0, 1);
    const targetCarve = clamp(steer * 0.45 + s.visualSlipAngle * 0.95, -1.1, 1.1);
    s.carveAngle += (targetCarve - s.carveAngle) * clamp(dt * 10, 0, 1);

    const targetRoll = road.bank - s.carveAngle * 0.065;
    const targetPitch = (s.boosting ? 0.045 * s.boost : 0) - brake * 0.042;
    s.roll += (targetRoll - s.roll) * clamp(dt * 10, 0, 1);
    s.pitch += (targetPitch - s.pitch) * clamp(dt * 10, 0, 1);

    this.prevDrift = driftHeld;

    return s;
  }
}
