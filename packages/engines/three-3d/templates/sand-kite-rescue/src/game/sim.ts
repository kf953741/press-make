import {
  ContactBus,
  FIXED_DT,
  ProceduralHeightfield,
  SlopeGlideController,
  createSeededRng,
  type SlopeGlideInput,
  type SlopeGlideState,
} from "@pressmake/three-runtime";

export const SCENE_ID = "dune-basin";
export const STEP = FIXED_DT;

export type Phase = "menu" | "playing" | "paused" | "cleared" | "failed";

export interface SandKiteTuning {
  carveSpeed: number;
  turnGrip: number;
  kiteLift: number;
  vfxIntensity: number;
  reducedMotion: boolean;
}

export interface SandKiteInput {
  left: boolean;
  right: boolean;
  throttle: boolean;
  brake: boolean;
  boost: boolean;
  jump: boolean;
}

export interface StrandedTraveler {
  readonly id: string;
  readonly x: number;
  readonly y: number;
  readonly z: number;
  readonly highRisk: boolean;
  rescued: boolean;
}

export interface SandstormHazard {
  readonly id: string;
  readonly x: number;
  readonly y: number;
  readonly z: number;
  readonly radius: number;
  cooldown: number;
}

export interface ObjectRef {
  sceneId: string;
  objectId: string;
  kind: "player" | "goal" | "hazard" | "prop";
  label: string;
  screenBounds?: { x: number; y: number; w: number; h: number };
}

export interface QualityRuntimeMetrics {
  readonly rendererBackend: string;
  readonly degraded: boolean;
  readonly activeBoneCount: number;
  readonly animatedBoneDelta: number;
  readonly footSlipMeters: number | null;
  readonly vfxSpawnedCount: number;
  readonly cameraFov: number;
  readonly audioContextState: string;
  readonly audioUnlocked: boolean;
  readonly audioCueCount: number;
  readonly audioPeakDelta: number;
  readonly audioOutputPeak: number;
  readonly surfaceTrailPoints: number;
  readonly audioMuted: boolean;
  readonly audioActiveCues: number;
  readonly audioWindLevel: number;
  readonly frameTimeP95Ms: number;
}

/**
 * Deterministic Sand Kite Rescue game simulation powered by @pressmake/three-runtime's
 * ProceduralHeightfield, SlopeGlideController, and ContactBus.
 */
export class SandKiteRescueSim {
  readonly bus = new ContactBus();
  terrain: ProceduralHeightfield;
  readonly controller: SlopeGlideController;
  travelers: StrandedTraveler[] = [];
  storms: SandstormHazard[] = [];
  phase: Phase = "menu";
  seed: number;
  sceneId: string;
  score = 0;
  combo = 1;
  rescuedCount = 0;
  hull = 100;
  readonly maxHull = 100;
  readonly recentEvents: string[] = [];
  private tuning: SandKiteTuning;

  constructor(tuning: SandKiteTuning, seed = 42, sceneId = SCENE_ID) {
    this.tuning = { ...tuning };
    this.seed = seed;
    this.sceneId = sceneId;
    this.terrain = this.buildTerrain(seed);
    this.controller = new SlopeGlideController({
      terrain: this.terrain,
      bus: this.bus,
      tuning: this.toPhysicsTuning(this.tuning),
      spawnX: 0,
      spawnZ: 0,
      spawnHeading: 0,
    });
    this.populateWorld(seed);
  }

  private buildTerrain(seed: number): ProceduralHeightfield {
    return new ProceduralHeightfield({
      seed,
      slopeGrade: 0.14,
      ridgeAmplitude: 6.2,
      duneFrequency: 0.021,
      valleyWidth: 88,
      primarySurface: "sand",
      ridgeSurface: "stone",
    });
  }

  private toPhysicsTuning(t: SandKiteTuning) {
    return {
      carveSpeed: t.carveSpeed,
      turnGrip: t.turnGrip,
      boostThrust: t.kiteLift,
      kiteLiftFactor: Math.min(1.0, 0.35 + t.kiteLift * 0.28),
    };
  }

  private populateWorld(seed: number): void {
    const rng = createSeededRng(seed ^ 0x4f1bbcdc);
    this.travelers = [];
    this.storms = [];
    for (let i = 0; i < 8; i++) {
      const z = i === 0 ? -38 : -(52 + i * 54);
      const lane = (rng() - 0.5) * 44;
      const highRisk = i % 2 === 1;
      const x = i === 0 ? -6 : highRisk ? lane + (lane >= 0 ? 10 : -10) : lane;
      const y = this.terrain.heightAt(x, z);
      this.travelers.push({
        id: `traveler-${i + 1}`,
        x: Number(x.toFixed(2)),
        y: Number(y.toFixed(2)),
        z: Number(z.toFixed(2)),
        highRisk,
        rescued: false,
      });

      if (highRisk) {
        const sx = x + (x >= 0 ? -8 : 8);
        const sz = z + 14;
        this.storms.push({
          id: `storm-${i + 1}`,
          x: Number(sx.toFixed(2)),
          y: Number(this.terrain.heightAt(sx, sz).toFixed(2)),
          z: Number(sz.toFixed(2)),
          radius: 7.2,
          cooldown: 0,
        });
      }
    }
  }

  get state(): SlopeGlideState {
    return this.controller.state;
  }

  getTuning(): SandKiteTuning {
    return { ...this.tuning };
  }

  applyTuningPatch(patch: Partial<SandKiteTuning>): SandKiteTuning {
    this.tuning = { ...this.tuning, ...patch };
    this.controller.setTuning(this.toPhysicsTuning(this.tuning));
    return this.getTuning();
  }

  private pushEvent(ev: string): void {
    this.recentEvents.push(ev);
    if (this.recentEvents.length > 24) this.recentEvents.shift();
  }

  start(): void {
    if (this.phase === "menu" || this.phase === "paused") {
      this.phase = "playing";
      this.pushEvent("game_start");
    }
  }

  togglePause(): void {
    if (this.phase === "playing") this.phase = "paused";
    else if (this.phase === "paused") this.phase = "playing";
  }

  restart(seed = this.seed, autoPlay = true, sceneId = this.sceneId): void {
    this.seed = seed;
    this.sceneId = sceneId;
    this.score = 0;
    this.combo = 1;
    this.rescuedCount = 0;
    this.hull = this.maxHull;
    this.recentEvents.length = 0;
    this.bus.reset();
    this.terrain = this.buildTerrain(seed);
    this.controller.setTerrain(this.terrain);
    this.controller.setTuning(this.toPhysicsTuning(this.tuning));
    this.controller.reset({ spawnX: 0, spawnZ: 0, spawnHeading: 0 });
    this.populateWorld(seed);
    this.phase = autoPlay ? "playing" : "menu";
    if (autoPlay) this.pushEvent("game_start");
  }

  step(raw: SandKiteInput): void {
    if (this.phase !== "playing") return;

    const input: SlopeGlideInput = {
      steer: (raw.right ? 1 : 0) - (raw.left ? 1 : 0),
      throttle: raw.throttle ? 1 : 0.25,
      brake: raw.brake ? 1 : 0,
      boost: raw.boost,
      jump: raw.jump,
    };

    const prevBoost = this.controller.state.boosting;
    const st = this.controller.step(input, STEP);
    if (st.boosting && !prevBoost) {
      this.pushEvent("boost");
    }

    // Check stranded traveler rescues
    for (const tr of this.travelers) {
      if (tr.rescued) continue;
      const dist = Math.hypot(st.x - tr.x, st.z - tr.z);
      if (dist <= 9.5) {
        tr.rescued = true;
        this.rescuedCount += 1;
        const bonus = tr.highRisk ? 300 : 150;
        this.score += bonus * this.combo;
        this.combo = Math.min(6, this.combo + 1);
        st.fuel = Math.min(1, st.fuel + 0.35);
        this.pushEvent("objective_hit");
        this.bus.emit({
          kind: "rescue_complete",
          tick: st.tick,
          position: [tr.x, tr.y, tr.z],
          normal: [0, 1, 0],
          velocity: [st.vx, st.vy, st.vz],
          speed: st.speed,
          surface: st.surface,
          intensity: tr.highRisk ? 1.3 : 1.0,
          objectId: tr.id,
        });
      }
    }

    // Check sandstorm dust devils (airborne kite lift safely clears them!)
    for (const storm of this.storms) {
      if (storm.cooldown > 0) storm.cooldown = Math.max(0, storm.cooldown - STEP);
      const dist = Math.hypot(st.x - storm.x, st.z - storm.z);
      if (dist <= storm.radius && st.altitude < 4.5 && storm.cooldown <= 0) {
        storm.cooldown = 1.4;
        this.hull = Math.max(0, this.hull - 20);
        this.combo = 1;
        this.pushEvent("hazard_hit");
        this.bus.emit({
          kind: "hazard_hit",
          tick: st.tick,
          position: [st.x, st.y, st.z],
          normal: st.normal,
          velocity: [st.vx, st.vy, st.vz],
          speed: st.speed,
          surface: st.surface,
          intensity: 1.0,
          objectId: storm.id,
        });
      }
    }

    if (this.rescuedCount >= this.travelers.length) {
      this.phase = "cleared";
      this.pushEvent("run_clear");
    } else if (this.hull <= 0 || st.z <= -490 || st.z >= 55 || Math.abs(st.x) >= 95) {
      this.phase = "failed";
      this.pushEvent("run_fail");
    }
  }

  getSnapshot(objects: ObjectRef[], q: QualityRuntimeMetrics) {
    const st = this.controller.state;
    return {
      schemaVersion: 1 as const,
      phase: this.phase,
      sceneId: this.sceneId,
      seed: this.seed,
      tick: st.tick,
      metrics: {
        playerX: Number((st.x * 24).toFixed(2)),
        playerY: Number((st.z * 24).toFixed(2)),
        altitude: Number(st.altitude.toFixed(2)),
        hull: this.hull,
        maxHull: this.maxHull,
        boostCharge: Number(st.fuel.toFixed(4)),
        upgradeCount: 0,
        score: this.score,
        combo: this.combo,
        ringsPassed: this.rescuedCount,
        totalRings: this.travelers.length,
        speed: Number(st.speed.toFixed(2)),
        distance: Number(st.distance.toFixed(1)),
        renderer: q.rendererBackend,
        degraded: q.degraded ? 1 : 0,
        activeBoneCount: q.activeBoneCount,
        animatedBoneDelta: q.animatedBoneDelta,
        grounded: st.grounded,
        ...(q.footSlipMeters !== null && st.grounded ? { footSlipMeters: q.footSlipMeters } : {}),
        vfxSpawnedCount: q.vfxSpawnedCount,
        cameraFov: q.cameraFov,
        audioMuted: q.audioMuted,
        audioContextState: q.audioContextState,
        audioUnlocked: q.audioUnlocked,
        audioCueCount: q.audioCueCount,
        audioPeakDelta: q.audioPeakDelta,
        audioOutputPeak: q.audioOutputPeak,
        surfaceTrailPoints: q.surfaceTrailPoints,
        contactEventsCount: this.bus.count(),
        audioActiveCues: q.audioActiveCues,
        audioWindLevel: q.audioWindLevel,
        frameTimeP95Ms: q.frameTimeP95Ms,
      },
      recentEvents: [...this.recentEvents],
      objects,
    };
  }
}
