export interface VoxelTuningValues {
  mechSpeed: number;
  fireRate: number;
  pulseRadius: number;
  enemySpeed: number;
  reducedMotion: boolean;
}

export interface SimInput {
  left: boolean;
  right: boolean;
  up?: boolean;
  down?: boolean;
  boost: boolean;
}

export interface SimEvent {
  event:
    | "game_start"
    | "laser_shot"
    | "enemy_destroyed"
    | "pulse_burst"
    | "upgrade_offered"
    | "upgrade_selected"
    | "core_hit"
    | "run_clear"
    | "run_fail";
  message?: string;
}

export interface ArenaEnemy {
  id: string;
  x: number;
  z: number;
  hp: number;
  maxHp: number;
  speedMul: number;
  radius: number;
}

export interface ArenaBolt {
  id: string;
  x: number;
  z: number;
  vx: number;
  vz: number;
  ttl: number;
}

export interface ArenaPylon {
  id: string;
  x: number;
  z: number;
  height: number;
}

export interface UpgradeChoice {
  id: string;
  title: string;
  desc: string;
}

export interface VoxelArenaState {
  phase: "menu" | "playing" | "upgrade" | "cleared" | "failed";
  sceneId: string;
  seed: number;
  tick: number;
  score: number;
  combo: number;
  wave: number;
  totalWaves: number;
  kills: number;
  waveTargetKills: number;
  waveKills: number;
  coreHp: number;
  maxCoreHp: number;
  boostCharge: number;
  pulseFxTicks: number;
  hitFlashTicks: number;
  player: {
    x: number;
    y: number;
    z: number;
    vx: number;
    vz: number;
    facing: number;
  };
  enemies: ArenaEnemy[];
  bolts: ArenaBolt[];
  activeUpgradeIds: string[];
  recentEvents: string[];
}

function createMulberry32(seed: number): () => number {
  let a = seed | 0;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export const ARENA_HALF_EXTENT = 13.5;
const WAVE_TARGET_KILLS = [6, 9, 12] as const;
export const TOTAL_TARGET_KILLS = WAVE_TARGET_KILLS.reduce<number>((total, kills) => total + kills, 0);

export class VoxelArenaSim {
  readonly sceneId = "voxel-bastion";
  readonly tuning: VoxelTuningValues;
  readonly pylons: readonly ArenaPylon[] = [
    { id: "pylon-nw", x: -11.5, z: -11.5, height: 4.2 },
    { id: "pylon-ne", x: 11.5, z: -11.5, height: 4.2 },
    { id: "pylon-sw", x: -11.5, z: 11.5, height: 4.2 },
    { id: "pylon-se", x: 11.5, z: 11.5, height: 4.2 },
  ];
  readonly upgrades: readonly UpgradeChoice[] = [
    {
      id: "twin-laser",
      title: "双联脉冲激光",
      desc: "激光射速提升 45%，并修复 1 点星核护盾。",
    },
    {
      id: "overclock-thrusters",
      title: "超频推进核心",
      desc: "机甲机动提升 30%，等离子脉冲充能提速 50%。",
    },
  ];

  state: VoxelArenaState;
  private rng: () => number;
  private nextEntitySeq = 1;
  private fireCooldown = 0;
  private spawnCooldown = 0;

  constructor(initialTuning: VoxelTuningValues, seed = 42) {
    this.tuning = { ...initialTuning };
    this.rng = createMulberry32(seed);
    this.state = this.makeInitialState(seed);
  }

  private makeInitialState(seed: number): VoxelArenaState {
    this.rng = createMulberry32(seed);
    this.nextEntitySeq = 1;
    this.fireCooldown = 0.15;
    this.spawnCooldown = 0.55;
    return {
      phase: "menu",
      sceneId: this.sceneId,
      seed,
      tick: 0,
      score: 0,
      combo: 0,
      wave: 1,
      totalWaves: WAVE_TARGET_KILLS.length,
      kills: 0,
      waveTargetKills: WAVE_TARGET_KILLS[0],
      waveKills: 0,
      coreHp: 3,
      maxCoreHp: 3,
      boostCharge: 1,
      pulseFxTicks: 0,
      hitFlashTicks: 0,
      player: { x: 0, y: 0.7, z: 5.2, vx: 0, vz: 0, facing: 0 },
      enemies: [],
      bolts: [],
      activeUpgradeIds: [],
      recentEvents: [],
    };
  }

  private pushEvent(events: SimEvent[], ev: SimEvent): void {
    events.push(ev);
    this.state.recentEvents.push(ev.event);
    if (this.state.recentEvents.length > 20) {
      this.state.recentEvents.splice(0, this.state.recentEvents.length - 20);
    }
  }

  getTuning(): VoxelTuningValues {
    return { ...this.tuning };
  }

  applyTuningPatch(patch: Partial<VoxelTuningValues>): void {
    if (typeof patch.mechSpeed === "number" && Number.isFinite(patch.mechSpeed)) {
      this.tuning.mechSpeed = Math.max(6, Math.min(22, patch.mechSpeed));
    }
    if (typeof patch.fireRate === "number" && Number.isFinite(patch.fireRate)) {
      this.tuning.fireRate = Math.max(1.5, Math.min(8, patch.fireRate));
    }
    if (typeof patch.pulseRadius === "number" && Number.isFinite(patch.pulseRadius)) {
      this.tuning.pulseRadius = Math.max(5, Math.min(16, patch.pulseRadius));
    }
    if (typeof patch.enemySpeed === "number" && Number.isFinite(patch.enemySpeed)) {
      this.tuning.enemySpeed = Math.max(1.4, Math.min(6, patch.enemySpeed));
    }
    if (typeof patch.reducedMotion === "boolean") {
      this.tuning.reducedMotion = patch.reducedMotion;
    }
  }

  start(): SimEvent[] {
    if (this.state.phase !== "menu") return [];
    this.state.phase = "playing";
    this.spawnWaveSeedDrones();
    const events: SimEvent[] = [];
    this.pushEvent(events, { event: "game_start", message: "第 1 波红晶无人机接近中！" });
    return events;
  }

  restart(seed = this.state.seed, autoPlay = true): SimEvent[] {
    this.state = this.makeInitialState(seed);
    if (autoPlay) {
      return this.start();
    }
    return [];
  }

  selectUpgrade(upgradeId: string): SimEvent[] {
    if (this.state.phase !== "upgrade") return [];
    if (!this.upgrades.some((u) => u.id === upgradeId)) return [];
    this.state.activeUpgradeIds.push(upgradeId);
    if (upgradeId === "twin-laser") {
      this.state.coreHp = Math.min(this.state.maxCoreHp, this.state.coreHp + 1);
    }
    this.state.wave += 1;
    this.state.waveKills = 0;
    this.state.waveTargetKills = WAVE_TARGET_KILLS[this.state.wave - 1]!;
    this.state.enemies = [];
    this.state.bolts = [];
    this.state.phase = "playing";
    this.spawnWaveSeedDrones();
    const events: SimEvent[] = [];
    this.pushEvent(events, {
      event: "upgrade_selected",
      message: `已装备模组 · 第 ${this.state.wave} 波来袭！`,
    });
    return events;
  }

  private spawnWaveSeedDrones(): void {
    for (let i = 0; i < 3; i++) {
      this.spawnDrone();
    }
  }

  private spawnDrone(): void {
    const angle = this.rng() * Math.PI * 2;
    const dist = 15.5 + this.rng() * 3.0;
    const waveScale = 1 + (this.state.wave - 1) * 0.16;
    const hp = this.state.wave >= 3 && this.rng() > 0.55 ? 3 : 2;
    this.state.enemies.push({
      id: `drone-${this.nextEntitySeq++}`,
      x: Math.cos(angle) * dist,
      z: Math.sin(angle) * dist,
      hp,
      maxHp: hp,
      speedMul: (0.9 + this.rng() * 0.25) * waveScale,
      radius: 0.95,
    });
  }

  step(input: SimInput): SimEvent[] {
    const events: SimEvent[] = [];
    if (this.state.phase !== "playing") return events;

    const dt = 1 / 60;
    const s = this.state;
    s.tick += 1;
    if (s.pulseFxTicks > 0) s.pulseFxTicks -= 1;
    if (s.hitFlashTicks > 0) s.hitFlashTicks -= 1;

    const hasTwinLaser = s.activeUpgradeIds.includes("twin-laser");
    const hasThrusters = s.activeUpgradeIds.includes("overclock-thrusters");

    // Player movement on 3D bastion plane
    const moveX = (input.right ? 1 : 0) - (input.left ? 1 : 0);
    const moveZ = (input.down ? 1 : 0) - (input.up ? 1 : 0);
    const len = Math.hypot(moveX, moveZ) || 1;
    const speed = this.tuning.mechSpeed * (hasThrusters ? 1.3 : 1);
    const targetVx = moveX !== 0 || moveZ !== 0 ? (moveX / len) * speed : 0;
    const targetVz = moveX !== 0 || moveZ !== 0 ? (moveZ / len) * speed : 0;

    s.player.vx += (targetVx - s.player.vx) * 0.28;
    s.player.vz += (targetVz - s.player.vz) * 0.28;
    s.player.x = Math.max(-ARENA_HALF_EXTENT + 1.1, Math.min(ARENA_HALF_EXTENT - 1.1, s.player.x + s.player.vx * dt));
    s.player.z = Math.max(-ARENA_HALF_EXTENT + 1.1, Math.min(ARENA_HALF_EXTENT - 1.1, s.player.z + s.player.vz * dt));

    // Keep player smoothly outside the central Star Core pedestal (r = 2.0)
    const coreDist = Math.hypot(s.player.x, s.player.z);
    if (coreDist < 2.15) {
      const nx = coreDist > 0.001 ? s.player.x / coreDist : 0;
      const nz = coreDist > 0.001 ? s.player.z / coreDist : 1;
      s.player.x = nx * 2.15;
      s.player.z = nz * 2.15;
    }
    if (Math.hypot(s.player.vx, s.player.vz) > 0.4) {
      s.player.facing = Math.atan2(s.player.vx, s.player.vz);
    }

    // Plasma pulse shockwave
    const rechargeRate = hasThrusters ? 0.3 : 0.2;
    s.boostCharge = Math.min(1, s.boostCharge + rechargeRate * dt);
    if (input.boost && s.boostCharge >= 0.99) {
      s.boostCharge = 0;
      s.pulseFxTicks = 18;
      let blasted = 0;
      const rad = this.tuning.pulseRadius;
      for (let i = s.enemies.length - 1; i >= 0; i--) {
        const e = s.enemies[i]!;
        const d = Math.hypot(e.x - s.player.x, e.z - s.player.z);
        if (d <= rad) {
          e.hp -= 2;
          if (e.hp <= 0) {
            s.enemies.splice(i, 1);
            this.recordKill(events);
            blasted++;
          } else {
            const push = Math.max(0.01, d);
            e.x += ((e.x - s.player.x) / push) * 3.5;
            e.z += ((e.z - s.player.z) / push) * 3.5;
          }
        }
      }
      this.pushEvent(events, {
        event: "pulse_burst",
        message: blasted > 0 ? `等离子脉冲清扫 ${blasted} 架无人机！` : "释放等离子脉冲！",
      });
    }

    // Auto-laser toward nearest drone
    this.fireCooldown -= dt;
    if (this.fireCooldown <= 0 && s.enemies.length > 0) {
      let nearest = s.enemies[0]!;
      let bestDist = Math.hypot(nearest.x - s.player.x, nearest.z - s.player.z);
      for (let i = 1; i < s.enemies.length; i++) {
        const cand = s.enemies[i]!;
        const d = Math.hypot(cand.x - s.player.x, cand.z - s.player.z);
        if (d < bestDist) {
          bestDist = d;
          nearest = cand;
        }
      }
      if (bestDist <= 18) {
        const dx = (nearest.x - s.player.x) / Math.max(0.01, bestDist);
        const dz = (nearest.z - s.player.z) / Math.max(0.01, bestDist);
        const boltSpeed = 24;
        s.bolts.push({
          id: `bolt-${this.nextEntitySeq++}`,
          x: s.player.x + dx * 0.9,
          z: s.player.z + dz * 0.9,
          vx: dx * boltSpeed,
          vz: dz * boltSpeed,
          ttl: 0.95,
        });
        const effRate = this.tuning.fireRate * (hasTwinLaser ? 1.45 : 1);
        this.fireCooldown = 1 / effRate;
        this.pushEvent(events, { event: "laser_shot" });
      }
    }

    // Advance laser bolts & test collisions
    for (let i = s.bolts.length - 1; i >= 0; i--) {
      const b = s.bolts[i]!;
      b.x += b.vx * dt;
      b.z += b.vz * dt;
      b.ttl -= dt;
      let hit = false;
      for (let j = s.enemies.length - 1; j >= 0; j--) {
        const e = s.enemies[j]!;
        if (Math.hypot(e.x - b.x, e.z - b.z) <= e.radius + 0.45) {
          e.hp -= 1;
          hit = true;
          if (e.hp <= 0) {
            s.enemies.splice(j, 1);
            this.recordKill(events);
          }
          break;
        }
      }
      if (hit || b.ttl <= 0) {
        s.bolts.splice(i, 1);
      }
    }

    // Spawn drones up to wave cap
    this.spawnCooldown -= dt;
    const remainingToSpawn = s.waveTargetKills - s.waveKills - s.enemies.length;
    if (this.spawnCooldown <= 0 && remainingToSpawn > 0 && s.enemies.length < 7) {
      this.spawnDrone();
      this.spawnCooldown = Math.max(0.55, 1.35 - (s.wave - 1) * 0.22);
    }

    // Advance drones toward Star Core
    for (let i = s.enemies.length - 1; i >= 0; i--) {
      const e = s.enemies[i]!;
      const dist = Math.hypot(e.x, e.z);
      if (dist <= 1.85) {
        s.enemies.splice(i, 1);
        s.coreHp = Math.max(0, s.coreHp - 1);
        s.combo = 0;
        s.hitFlashTicks = 14;
        this.pushEvent(events, { event: "core_hit", message: "星核受击！注意拦截防线" });
        if (s.coreHp <= 0) {
          s.phase = "failed";
          this.pushEvent(events, { event: "run_fail", message: "星核能量耗尽" });
          return events;
        }
        continue;
      }
      const stepDist = this.tuning.enemySpeed * e.speedMul * dt;
      e.x -= (e.x / dist) * stepDist;
      e.z -= (e.z / dist) * stepDist;
    }

    // Check wave completion
    if (s.waveKills >= s.waveTargetKills && s.enemies.length === 0) {
      if (s.wave >= s.totalWaves) {
        s.phase = "cleared";
        s.score += 300 * s.coreHp;
        this.pushEvent(events, { event: "run_clear", message: "全部波次肃清！星核安全！" });
      } else {
        s.phase = "upgrade";
        this.pushEvent(events, { event: "upgrade_offered", message: `第 ${s.wave} 波守卫完成，选择机甲模组` });
      }
    }

    return events;
  }

  private recordKill(events: SimEvent[]): void {
    this.state.kills += 1;
    this.state.waveKills += 1;
    this.state.combo += 1;
    this.state.score += 50 + Math.min(100, this.state.combo * 10);
    this.pushEvent(events, { event: "enemy_destroyed" });
  }
}
