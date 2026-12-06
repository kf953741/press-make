import Phaser from "phaser";
import {
  FEEL_PRESETS,
  createJuice2D,
  createParticleBurst,
  type Juice2D,
  type Juice2DStepSnapshot,
  type ParticleBurstDescriptor,
  type StageEditablePropSpec,
} from "@pressmake/game-sdk";
import {
  createCombatFeel2D,
  type CombatFeel2DController,
  type CombatFeel2DSnapshot,
} from "@pressmake/engine-phaser-2d/combat-feel";
import { createMulberry32, type NeonSurvivorSim, type SimEvent, type SimInput } from "./sim.js";

export interface ProjectedObject {
  sceneId: string;
  objectId: string;
  parentId?: string;
  worldPos?: { x: number; y: number };
  visible?: boolean;
  zIndex?: number;
  depth?: number;
  tuningKeys?: readonly string[];
  assetSlotId?: string;
  editableProps?: readonly StageEditablePropSpec[];
  props?: Record<string, number | boolean | string>;
  label: string;
  kind: "scene" | "player" | "goal" | "hazard" | "collectible" | "prop";
  screenBounds?: { x: number; y: number; w: number; h: number };
}

interface PooledParticle {
  active: boolean;
  kind: "spark" | "circle" | "ring" | "shard";
  x: number;
  y: number;
  vx: number;
  vy: number;
  radius: number;
  ageSec: number;
  lifetimeSec: number;
  color: number;
  alpha: number;
  gravity: number;
  drag: number;
  angle: number;
  spin: number;
}

function parseHexColor(hex: string, fallback = 0xffffff): number {
  const clean = hex.startsWith("#") ? hex.slice(1) : hex;
  if (/^[0-9a-fA-F]{6}$/.test(clean)) {
    return Number.parseInt(clean, 16);
  }
  return fallback;
}

class PooledParticleSystem {
  private readonly slots: PooledParticle[];
  private cursor = 0;

  constructor(capacity = 160) {
    this.slots = Array.from({ length: capacity }, () => ({
      active: false,
      kind: "spark",
      x: 0,
      y: 0,
      vx: 0,
      vy: 0,
      radius: 2,
      ageSec: 0,
      lifetimeSec: 0.25,
      color: 0xffffff,
      alpha: 1,
      gravity: 0,
      drag: 0.92,
      angle: 0,
      spin: 0,
    }));
  }

  emitBurst(burst: ParticleBurstDescriptor | null, kind: "spark" | "circle" | "shard" = "spark"): void {
    if (!burst || burst.particles.length === 0) return;
    for (let i = 0; i < burst.particles.length; i++) {
      const p = burst.particles[i]!;
      const slot = this.nextSlot();
      slot.active = true;
      slot.kind = kind;
      slot.x = p.x;
      slot.y = p.y;
      slot.vx = p.vx;
      slot.vy = p.vy;
      slot.radius = p.radius;
      slot.ageSec = 0;
      slot.lifetimeSec = p.lifetimeSec;
      slot.color = parseHexColor(p.color);
      slot.alpha = p.alpha;
      slot.gravity = p.gravity;
      slot.drag = p.drag;
      slot.angle = Math.atan2(p.vy, p.vx);
      slot.spin = ((i & 1) === 0 ? 1 : -1) * 9.5;
    }
  }

  emitRing(x: number, y: number, maxRadius: number, color: number, lifetimeSec = 0.28): void {
    const slot = this.nextSlot();
    slot.active = true;
    slot.kind = "ring";
    slot.x = x;
    slot.y = y;
    slot.vx = 0;
    slot.vy = 0;
    slot.radius = maxRadius;
    slot.ageSec = 0;
    slot.lifetimeSec = lifetimeSec;
    slot.color = color;
    slot.alpha = 0.9;
    slot.gravity = 0;
    slot.drag = 1;
  }

  step(dtSec: number): void {
    if (dtSec <= 0) return;
    const dragSteps = dtSec * 60;
    for (const slot of this.slots) {
      if (!slot.active) continue;
      slot.ageSec += dtSec;
      if (slot.ageSec >= slot.lifetimeSec) {
        slot.active = false;
        continue;
      }
      if (slot.kind !== "ring") {
        const damp = Math.pow(slot.drag, dragSteps);
        slot.vx *= damp;
        slot.vy = slot.vy * damp + slot.gravity * dtSec;
        slot.x += slot.vx * dtSec;
        slot.y += slot.vy * dtSec;
        if (slot.kind === "shard") {
          slot.angle += slot.spin * dtSec;
        }
      }
    }
  }

  draw(gfx: Phaser.GameObjects.Graphics): void {
    for (const slot of this.slots) {
      if (!slot.active) continue;
      const t = Math.min(1, slot.ageSec / Math.max(0.001, slot.lifetimeSec));
      const alpha = (1 - t) * slot.alpha;
      if (alpha <= 0.02) continue;
      if (slot.kind === "ring") {
        const r = Math.max(4, slot.radius * (0.28 + 0.72 * t));
        gfx.lineStyle(2.5 * (1 - t * 0.6), slot.color, alpha);
        gfx.strokeCircle(slot.x, slot.y, r);
      } else if (slot.kind === "shard") {
        const len = Math.max(2.6, slot.radius * 2.2 * (1 - t * 0.55));
        const wid = Math.max(1.2, slot.radius * 0.85 * (1 - t * 0.55));
        const ca = Math.cos(slot.angle);
        const sa = Math.sin(slot.angle);
        gfx.fillStyle(slot.color, alpha);
        gfx.fillTriangle(
          slot.x + ca * len,
          slot.y + sa * len,
          slot.x - ca * len * 0.55 - sa * wid,
          slot.y - sa * len * 0.55 + ca * wid,
          slot.x - ca * len * 0.55 + sa * wid,
          slot.y - sa * len * 0.55 - ca * wid,
        );
      } else if (slot.kind === "spark") {
        const r = Math.max(1.2, slot.radius * (1 - t * 0.55));
        gfx.fillStyle(slot.color, alpha);
        gfx.fillCircle(slot.x, slot.y, r);
        const tailX = slot.x - slot.vx * 0.022;
        const tailY = slot.y - slot.vy * 0.022;
        gfx.lineStyle(Math.max(1, r * 0.85), slot.color, alpha * 0.75);
        gfx.lineBetween(slot.x, slot.y, tailX, tailY);
      } else {
        const r = Math.max(1.2, slot.radius * (1 - t * 0.5));
        gfx.fillStyle(slot.color, alpha);
        gfx.fillCircle(slot.x, slot.y, r);
      }
    }
  }

  clear(): void {
    for (const slot of this.slots) slot.active = false;
  }

  activeCount(): number {
    let count = 0;
    for (const slot of this.slots) {
      if (slot.active) count++;
    }
    return count;
  }

  private nextSlot(): PooledParticle {
    for (let i = 0; i < this.slots.length; i++) {
      const idx = (this.cursor + i) % this.slots.length;
      const candidate = this.slots[idx]!;
      if (!candidate.active) {
        this.cursor = (idx + 1) % this.slots.length;
        return candidate;
      }
    }
    const recycled = this.slots[this.cursor]!;
    this.cursor = (this.cursor + 1) % this.slots.length;
    return recycled;
  }
}

const HERO_EDITABLE_PROPS: readonly StageEditablePropSpec[] = [
  { key: "auraColor", label: "护盾光环色", type: "color" },
  { key: "glowAlpha", label: "辉光强度", type: "number", min: 0.2, max: 1, step: 0.1 },
];

export class NeonSurvivorScene extends Phaser.Scene {
  private farBgGfx!: Phaser.GameObjects.Graphics;
  private midBgGfx!: Phaser.GameObjects.Graphics;
  private gfx!: Phaser.GameObjects.Graphics;
  private fxGfx!: Phaser.GameObjects.Graphics;
  private edgeFxGfx!: Phaser.GameObjects.Graphics;
  private heroSprite: Phaser.GameObjects.Image | null = null;
  private baseHeroScaleX = 1;
  private baseHeroScaleY = 1;
  private heroLoaded = false;
  private sceneReady = false;
  private selectedObjectId: string | null = null;
  private accumMs = 0;
  private readonly motionPreference = typeof window === "object" && typeof window.matchMedia === "function"
    ? window.matchMedia("(prefers-reduced-motion: reduce)") : null;
  private reducedMotion = false;
  private particleRng: () => number;
  private readonly randomParticle = () => this.particleRng();
  private readonly juice: Juice2D<SimInput>;
  private readonly combatFeel: CombatFeel2DController;
  private readonly particlePool = new PooledParticleSystem(160);
  private lastJuiceSnap: Juice2DStepSnapshot<SimInput> | null = null;
  private lastCombatFeelSnap: CombatFeel2DSnapshot | null = null;
  private pendingFirstKillFx = false;
  private prevEnemies = new Map<string, { x: number; y: number; kind: string }>();
  private currEnemiesScratch = new Map<string, { x: number; y: number; kind: string }>();
  private prevGems = new Map<string, { x: number; y: number }>();
  private currGemsScratch = new Map<string, { x: number; y: number }>();

  constructor(
    private readonly sim: NeonSurvivorSim,
    private readonly readInput: () => SimInput,
    private readonly onEvents: (events: SimEvent[]) => void,
    private readonly heroUrl?: string,
  ) {
    super("NeonSurvivorScene");
    this.particleRng = createMulberry32(sim.state.seed);
    this.reducedMotion = Boolean(sim.tuning.reducedMotion || this.motionPreference?.matches);
    this.juice = createJuice2D<SimInput>({
      reducedMotion: this.reducedMotion,
      random: this.randomParticle,
      shake: { maxOffsetX: 16, maxOffsetY: 16, maxAngleRad: 0.04, decayPerSec: 2.2 },
      squash: { stiffness: 320, damping: 18 },
      flashColor: "#ffffff",
    });
    this.combatFeel = createCombatFeel2D({
      reducedMotion: this.reducedMotion,
    });
  }

  preload(): void {
    if (this.heroUrl) {
      this.load.image("hero-drone", this.heroUrl);
    }
  }

  create(): void {
    this.farBgGfx = this.add.graphics().setDepth(0).setScrollFactor(0);
    this.midBgGfx = this.add.graphics().setDepth(1).setScrollFactor(0);
    this.gfx = this.add.graphics().setDepth(3);
    this.fxGfx = this.add.graphics().setDepth(12);
    this.edgeFxGfx = this.add.graphics().setDepth(20).setScrollFactor(0);
    if (this.textures.exists("hero-drone")) {
      this.heroLoaded = true;
      this.heroSprite = this.add.image(0, 0, "hero-drone").setDisplaySize(44, 44).setDepth(5);
      this.baseHeroScaleX = this.heroSprite.scaleX;
      this.baseHeroScaleY = this.heroSprite.scaleY;
    }
    this.cameras.main.setBackgroundColor("#0b0e1e");
    this.sceneReady = true;
    this.events.once("shutdown", () => {
      this.sceneReady = false;
      this.heroLoaded = false;
      this.heroSprite = null;
      this.particlePool.clear();
    });
  }

  isSceneReady(): boolean {
    return this.sceneReady;
  }

  isHeroTextureLoaded(): boolean {
    return this.heroLoaded;
  }

  setSelectedObjectId(id: string | null): void {
    this.selectedObjectId = id;
  }

  getJuice(): Juice2D<SimInput> {
    return this.juice;
  }

  getJuiceSnapshot(): Juice2DStepSnapshot<SimInput> | null {
    return this.lastJuiceSnap;
  }

  getCombatFeelSnapshot(): CombatFeel2DSnapshot | null {
    return this.lastCombatFeelSnap ?? this.combatFeel.getState();
  }

  getParticleCount(): number {
    return this.particlePool.activeCount();
  }

  handleJuiceEvents(events: SimEvent[]): void {
    this.syncMotionPreference();
    const reduced = this.reducedMotion;
    const s = this.sim.state;
    for (const ev of events) {
      if (ev.event === "game_start" || ev.event === "game_restart") {
        this.juice.reset();
        this.combatFeel.reset();
        this.particlePool.clear();
        this.particleRng = createMulberry32(s.seed);
        this.lastJuiceSnap = null;
        this.lastCombatFeelSnap = null;
        this.prevEnemies.clear();
        this.currEnemiesScratch.clear();
        this.prevGems.clear();
        this.currGemsScratch.clear();
        this.pendingFirstKillFx = false;
        continue;
      }
      if (ev.event === "hazard_hit") {
        let nearestX: number | undefined;
        let nearestY: number | undefined;
        let bestDistSq = Infinity;
        for (let i = 0; i < s.enemies.length; i++) {
          const e = s.enemies[i]!;
          const dSq = (e.x - s.player.x) ** 2 + (e.y - s.player.y) ** 2;
          if (dSq < bestDistSq) {
            bestDistSq = dSq;
            nearestX = e.x;
            nearestY = e.y;
          }
        }
        const hit = this.combatFeel.triggerPlayerHit({
          playerX: s.player.x,
          playerY: s.player.y,
          ...(nearestX !== undefined && nearestY !== undefined ? { sourceX: nearestX, sourceY: nearestY } : {}),
          fallbackDirX: -Math.cos(s.player.angle),
          fallbackDirY: -Math.sin(s.player.angle),
        });
        if (hit.hitStopMs > 0) this.juice.hitStop.trigger(hit.hitStopMs);
        if (hit.trauma > 0) this.juice.shake.addTrauma(hit.trauma);
        this.juice.squash.impulse(1.34, 0.72);
        this.juice.flash.trigger(FEEL_PRESETS.heavy.flashMs, "#ff4f6d");
        const burst = createParticleBurst({
          random: this.randomParticle,
          x: s.player.x,
          y: s.player.y,
          intensity: "heavy",
          count: hit.shardCount,
          directionRad: Math.atan2(hit.dirY, hit.dirX),
          spreadRad: Math.PI * 1.15,
          gravity: 0,
          colors: hit.shardColors,
          reducedMotion: reduced,
        });
        this.particlePool.emitBurst(burst, "spark");
        if (!reduced) {
          this.particlePool.emitRing(s.player.x, s.player.y, hit.ringRadius, hit.ringColor, hit.ringDurationSec);
        }
      } else if (ev.event === "upgrade_selected") {
        const impact = this.juice.triggerImpact("medium", {
          x: s.player.x,
          y: s.player.y,
          colors: ["#38f2ff", "#ffd43b", "#ffffff"],
          flash: false,
        });
        this.particlePool.emitBurst(impact.burst, "circle");
        if (!reduced) this.particlePool.emitRing(s.player.x, s.player.y, 72, 0x38f2ff, 0.36);
      } else if (ev.event === "objective_hit") {
        const kill = this.combatFeel.triggerKill({
          x: s.player.x,
          y: s.player.y,
        });
        if (kill.hitStopMs > 0) this.juice.hitStop.trigger(kill.hitStopMs);
        if (kill.trauma > 0) this.juice.shake.addTrauma(kill.trauma);
        if (kill.isFirstKill) {
          this.pendingFirstKillFx = true;
          this.juice.squash.impulse(1.14, 0.88);
        }
      } else if (ev.event === "boost") {
        this.juice.shake.addTrauma(FEEL_PRESETS.light.trauma * 0.75);
        this.juice.squash.impulse(1.26, 0.79);
        const burst = createParticleBurst({
          random: this.randomParticle,
          x: s.player.x - Math.cos(s.player.angle) * 14,
          y: s.player.y - Math.sin(s.player.angle) * 14,
          intensity: "light",
          count: 8,
          directionRad: s.player.angle + Math.PI,
          spreadRad: 0.75,
          gravity: 0,
          colors: ["#38f2ff", "#8b5cf6", "#ffffff"],
          reducedMotion: reduced,
        });
        this.particlePool.emitBurst(burst, "spark");
      } else if (ev.event === "run_clear") {
        this.juice.shake.addTrauma(FEEL_PRESETS.medium.trauma);
        const burst = createParticleBurst({
          random: this.randomParticle,
          x: s.player.x,
          y: s.player.y,
          intensity: "heavy",
          gravity: 0,
          colors: ["#38f2ff", "#ffd43b", "#6ee7b7", "#ffffff"],
          reducedMotion: reduced,
        });
        this.particlePool.emitBurst(burst, "spark");
        if (!reduced) this.particlePool.emitRing(s.player.x, s.player.y, 90, 0xffd43b, 0.45);
      } else if (ev.event === "run_fail") {
        this.juice.shake.addTrauma(FEEL_PRESETS.heavy.trauma);
        this.juice.flash.trigger(FEEL_PRESETS.heavy.flashMs);
        const burst = createParticleBurst({
          random: this.randomParticle,
          x: s.player.x,
          y: s.player.y,
          intensity: "heavy",
          gravity: 0,
          colors: ["#ff4f6d", "#ff922b", "#ffffff"],
          reducedMotion: reduced,
        });
        this.particlePool.emitBurst(burst, "spark");
      }
    }
  }

  private syncMotionPreference(): void {
    const reduced = Boolean(this.sim.tuning.reducedMotion || this.motionPreference?.matches);
    if (this.reducedMotion === reduced) return;
    this.reducedMotion = reduced;
    this.juice.setReducedMotion(reduced);
    this.combatFeel.setReducedMotion(reduced);
    if (reduced) this.particlePool.clear();
  }

  stepSimulation(input: SimInput): void {
    this.syncMotionPreference();
    const stepDt = 1 / 60;
    const step = this.juice.step(stepDt);
    this.lastJuiceSnap = step;
    this.lastCombatFeelSnap = this.combatFeel.step(stepDt);
    // Hit-stop affects presentation only. Both live play and replay consume one input per tick.
    const events = this.sim.step(input);
    if (events.length > 0) {
      this.handleJuiceEvents(events);
      this.onEvents(events);
    }
    if (this.sim.state.phase !== "playing" && this.juice.hitStop.active) this.juice.hitStop.reset();
    this.emitDiffParticles();
    if (!step.hitStop.combatFrozen && !this.juice.hitStop.active) this.particlePool.step(stepDt);
  }

  update(_time: number, delta: number): void {
    this.syncMotionPreference();
    this.accumMs += Math.min(delta, 50);
    const stepMs = 1000 / 60;
    while (this.accumMs >= stepMs) {
      this.accumMs -= stepMs;
      this.stepSimulation(this.readInput());
    }
    this.drawWorld();
  }

  private emitDiffParticles(): void {
    const s = this.sim.state;
    const reduced = this.reducedMotion;
    const currEnemies = this.currEnemiesScratch;
    currEnemies.clear();
    for (let i = 0; i < s.enemies.length; i++) {
      const e = s.enemies[i]!;
      currEnemies.set(e.id, { x: e.x, y: e.y, kind: e.kind });
    }
    for (const [id, prev] of this.prevEnemies) {
      if (!currEnemies.has(id) && s.phase === "playing") {
        const isFirstKill = this.pendingFirstKillFx;
        if (isFirstKill) this.pendingFirstKillFx = false;
        const colorSet = isFirstKill
          ? ["#38f2ff", "#ffd43b", "#ffffff"]
          : prev.kind === "brute"
            ? ["#8b5cf6", "#ffd43b", "#ffffff"]
            : prev.kind === "dasher"
              ? ["#ff922b", "#ffd43b", "#ffffff"]
              : ["#ff4fd8", "#38f2ff", "#ffffff"];
        const burst = createParticleBurst({
          random: this.randomParticle,
          x: prev.x,
          y: prev.y,
          intensity: isFirstKill || prev.kind === "brute" ? "medium" : "light",
          count: isFirstKill ? 12 : prev.kind === "brute" ? 11 : 8,
          speedMin: isFirstKill ? 130 : 100,
          speedMax: isFirstKill ? 290 : 225,
          gravity: 0,
          colors: colorSet,
          reducedMotion: reduced,
        });
        this.particlePool.emitBurst(burst, "shard");
        if (!reduced) {
          if (isFirstKill) {
            this.particlePool.emitRing(prev.x, prev.y, 56, 0x38f2ff, 0.3);
            this.particlePool.emitRing(prev.x, prev.y, 34, 0xffd43b, 0.22);
          } else {
            const ringColor = prev.kind === "brute" ? 0x8b5cf6 : prev.kind === "dasher" ? 0xff922b : 0xff4fd8;
            this.particlePool.emitRing(prev.x, prev.y, prev.kind === "brute" ? 46 : 32, ringColor, 0.24);
          }
        }
      }
    }
    this.currEnemiesScratch = this.prevEnemies;
    this.prevEnemies = currEnemies;

    const currGems = this.currGemsScratch;
    currGems.clear();
    for (let i = 0; i < s.gems.length; i++) {
      const g = s.gems[i]!;
      currGems.set(g.id, { x: g.x, y: g.y });
    }
    for (const [id, prev] of this.prevGems) {
      if (!currGems.has(id) && (s.phase === "playing" || s.phase === "upgrade")) {
        const burst = createParticleBurst({
          random: this.randomParticle,
          x: prev.x,
          y: prev.y,
          intensity: "light",
          count: 5,
          gravity: 0,
          colors: ["#38f2ff", "#6ee7b7", "#ffffff"],
          reducedMotion: reduced,
        });
        this.particlePool.emitBurst(burst, "circle");
      }
    }
    this.currGemsScratch = this.prevGems;
    this.prevGems = currGems;

    if (!reduced && s.phase === "playing" && s.boostTicksLeft > 0 && s.tick % 2 === 0) {
      const trail = createParticleBurst({
        random: this.randomParticle,
        x: s.player.x - Math.cos(s.player.angle) * 14,
        y: s.player.y - Math.sin(s.player.angle) * 14,
        intensity: "light",
        count: 3,
        directionRad: s.player.angle + Math.PI,
        spreadRad: 0.6,
        gravity: 0,
        colors: ["#38f2ff", "#8b5cf6"],
        reducedMotion: false,
      });
      this.particlePool.emitBurst(trail, "spark");
    }
  }

  private drawParallaxBackdrop(camX: number, camY: number, w: number, h: number): void {
    this.farBgGfx.clear();
    this.midBgGfx.clear();

    // Far parallax (0.14x): deep cyber-matrix atmosphere gradient & luminous nebula washes
    const skyBands = 12;
    const bandH = Math.ceil(h / skyBands) + 1;
    for (let i = 0; i < skyBands; i++) {
      const t = i / (skyBands - 1);
      const r = Math.round(10 + t * 24);
      const g = Math.round(14 + Math.sin(t * Math.PI) * 18 + t * 14);
      const b = Math.round(32 + t * 50);
      this.farBgGfx.fillStyle((r << 16) | (g << 8) | b, 1);
      this.farBgGfx.fillRect(0, Math.floor((h / skyBands) * i), w, bandH);
    }

    const nebulaSpan = 420;
    const nebOffX = ((camX * 0.14) % nebulaSpan + nebulaSpan) % nebulaSpan;
    const nebOffY = ((camY * 0.14) % nebulaSpan + nebulaSpan) % nebulaSpan;
    for (let nx = -nebOffX + 120; nx <= w + nebulaSpan; nx += nebulaSpan) {
      for (let ny = -nebOffY + 110; ny <= h + nebulaSpan; ny += nebulaSpan) {
        this.farBgGfx.fillStyle(0x22d3ee, 0.09);
        this.farBgGfx.fillEllipse(nx, ny, 240, 140);
        this.farBgGfx.fillStyle(0x8b5cf6, 0.11);
        this.farBgGfx.fillEllipse(nx + 185, ny + 160, 260, 150);
        this.farBgGfx.fillStyle(0xec4899, 0.08);
        this.farBgGfx.fillEllipse(nx + 75, ny + 250, 190, 120);
      }
    }

    const farSpan = 220;
    const farOffX = ((camX * 0.14) % farSpan + farSpan) % farSpan;
    const farOffY = ((camY * 0.14) % farSpan + farSpan) % farSpan;
    this.farBgGfx.lineStyle(1, 0x263b73, 0.44);
    for (let x = -farOffX; x <= w + farSpan; x += farSpan) {
      this.farBgGfx.lineBetween(x, 0, x, h);
    }
    for (let y = -farOffY; y <= h + farSpan; y += farSpan) {
      this.farBgGfx.lineBetween(0, y, w, y);
    }
    for (let gx = -farOffX + 48; gx <= w + farSpan; gx += farSpan) {
      for (let gy = -farOffY + 62; gy <= h + farSpan; gy += farSpan) {
        this.farBgGfx.fillStyle(0x67e8f9, 0.58);
        this.farBgGfx.fillCircle(gx, gy, 2.4);
        this.farBgGfx.fillStyle(0xc4b5fd, 0.5);
        this.farBgGfx.fillCircle(gx + 96, gy + 84, 2.0);
      }
    }

    // Mid parallax (0.4x): floating cyber hex beacons & luminous data traces for crisp speed sensation
    const midSpan = 240;
    const midOffX = ((camX * 0.4) % midSpan + midSpan) % midSpan;
    const midOffY = ((camY * 0.4) % midSpan + midSpan) % midSpan;
    for (let mx = -midOffX + 110; mx <= w + midSpan; mx += midSpan) {
      for (let my = -midOffY + 100; my <= h + midSpan; my += midSpan) {
        this.midBgGfx.lineStyle(1.5, 0x38f2ff, 0.16);
        this.midBgGfx.lineBetween(mx - 42, my, mx + 42, my);
        this.midBgGfx.lineBetween(mx, my - 42, mx, my + 42);
        this.midBgGfx.lineStyle(2, 0x38f2ff, 0.34);
        this.midBgGfx.strokeCircle(mx, my, 22);
        this.midBgGfx.fillStyle(0x38f2ff, 0.22);
        this.midBgGfx.fillCircle(mx, my, 15);
        this.midBgGfx.fillStyle(0x8b5cf6, 0.44);
        this.midBgGfx.fillCircle(mx, my, 9);
        this.midBgGfx.fillStyle(0x7dd3fc, 0.72);
        this.midBgGfx.fillCircle(mx, my, 5);
        this.midBgGfx.fillStyle(0xe0f2fe, 0.9);
        this.midBgGfx.fillCircle(mx, my, 2.4);
      }
    }
  }

  private drawWorld(): void {
    const s = this.sim.state;
    const cam = this.cameras.main;
    const w = cam.width;
    const h = cam.height;
    const shakeSample = this.juice.shake.sample();
    const feel = this.combatFeel.getState();
    const sq = this.juice.squash.getState();
    const flash = this.juice.flash.getState();

    cam.centerOn(s.player.x, s.player.y);
    if (shakeSample.shake > 0 || feel.recoilX !== 0 || feel.recoilY !== 0) {
      cam.scrollX += shakeSample.offsetX + feel.recoilX;
      cam.scrollY += shakeSample.offsetY + feel.recoilY;
      cam.setRotation(shakeSample.angleRad * 0.35);
    } else {
      cam.setRotation(0);
    }

    this.drawParallaxBackdrop(this.reducedMotion ? 0 : cam.scrollX, this.reducedMotion ? 0 : cam.scrollY, w, h);

    this.gfx.clear();
    this.fxGfx.clear();
    this.edgeFxGfx.clear();

    // Foreground cyber grid (1.0x)
    const gridStep = 64;
    const startX = Math.floor((s.player.x - w / 2) / gridStep) * gridStep;
    const startY = Math.floor((s.player.y - h / 2) / gridStep) * gridStep;
    this.gfx.lineStyle(1, 0x1e2c52, 0.55);
    for (let x = startX; x <= s.player.x + w / 2 + gridStep; x += gridStep) {
      this.gfx.lineBetween(x, s.player.y - h / 2 - gridStep, x, s.player.y + h / 2 + gridStep);
    }
    for (let y = startY; y <= s.player.y + h / 2 + gridStep; y += gridStep) {
      this.gfx.lineBetween(s.player.x - w / 2 - gridStep, y, s.player.x + w / 2 + gridStep, y);
    }

    // Tactical inner arena radar rings & full-sector energy pylons for consistent spatial landmarks
    this.gfx.lineStyle(2.5, 0x38f2ff, 0.28);
    this.gfx.strokeCircle(0, 0, 190);
    this.gfx.lineStyle(2, 0x8b5cf6, 0.34);
    this.gfx.strokeCircle(0, 0, 340);
    this.gfx.lineStyle(1.5, 0xec4899, 0.24);
    this.gfx.strokeCircle(0, 0, 490);
    const pylons: readonly [number, number, number][] = [
      [-240, -160, 0x38f2ff], [240, -160, 0x38f2ff], [-240, 160, 0x38f2ff], [240, 160, 0x38f2ff],
      [-400, -380, 0xc084fc], [0, -380, 0x38f2ff], [400, -380, 0xff4fd8],
      [-400, 0, 0x38f2ff], [400, 0, 0x38f2ff],
      [-400, 380, 0xff4fd8], [0, 380, 0x38f2ff], [400, 380, 0xc084fc],
    ];
    for (const [px, py, accent] of pylons) {
      this.gfx.fillStyle(accent, 0.24);
      this.gfx.fillCircle(px, py, 20);
      this.gfx.lineStyle(2, accent, 0.62);
      this.gfx.strokeCircle(px, py, 20);
      this.gfx.fillStyle(0x7dd3fc, 0.85);
      this.gfx.fillCircle(px, py, 7.5);
      this.gfx.fillStyle(0xf8fafc, 0.92);
      this.gfx.fillCircle(px, py, 3.2);
    }

    // Arena border, perimeter conduit nodes & corner beacons
    this.gfx.lineStyle(8, 0x38f2ff, 0.2);
    this.gfx.strokeRect(-560, -560, 1120, 1120);
    this.gfx.lineStyle(3, 0x7dd3fc, 0.86);
    this.gfx.strokeRect(-560, -560, 1120, 1120);
    for (let edge = -400; edge <= 400; edge += 200) {
      for (const [ex, ey] of [[edge, -560], [edge, 560], [-560, edge], [560, edge]] as const) {
        this.gfx.fillStyle(0xff4fd8, 0.32);
        this.gfx.fillCircle(ex, ey, 11);
        this.gfx.fillStyle(0xffe4f3, 0.9);
        this.gfx.fillCircle(ex, ey, 4);
      }
    }
    for (const [cx, cy] of [[-560, -560], [560, -560], [-560, 560], [560, 560]] as const) {
      this.gfx.fillStyle(0x38f2ff, 0.34);
      this.gfx.fillCircle(cx, cy, 24);
      this.gfx.fillStyle(0x7dd3fc, 0.92);
      this.gfx.fillCircle(cx, cy, 10);
      this.gfx.fillStyle(0xffffff, 0.95);
      this.gfx.fillCircle(cx, cy, 4.5);
    }

    // XP Gems (pulsing halo + diamond core)
    const pulse = 1 + Math.sin(s.tick * 0.16) * 0.14;
    for (const g of s.gems) {
      this.gfx.fillStyle(0x38f2ff, 0.22);
      this.gfx.fillCircle(g.x, g.y, 9.5 * pulse);
      this.gfx.fillStyle(0x38f2ff, 0.96);
      this.gfx.fillCircle(g.x, g.y, 5.2);
      this.gfx.fillStyle(0xffffff, 0.85);
      this.gfx.fillCircle(g.x - 1.2, g.y - 1.2, 1.8);
    }

    // Bullets with energy streak
    for (const b of s.bullets) {
      this.gfx.lineStyle(3, 0xffd43b, 0.45);
      this.gfx.lineBetween(b.x, b.y, b.x - b.vx * 0.025, b.y - b.vy * 0.025);
      this.gfx.fillStyle(0xffd43b, 1);
      this.gfx.fillCircle(b.x, b.y, 4.5);
      this.gfx.fillStyle(0xffffff, 0.9);
      this.gfx.fillCircle(b.x, b.y, 2);
    }

    // Enemies with silhouette hierarchy & hit-flash
    for (const e of s.enemies) {
      const isFlash = e.flashTicks > 0;
      const col = isFlash ? 0xffffff : e.kind === "brute" ? 0x8b5cf6 : e.kind === "dasher" ? 0xff922b : 0xff4fd8;
      this.gfx.fillStyle(col, 0.95);
      this.gfx.fillCircle(e.x, e.y, e.radius);
      this.gfx.lineStyle(2, 0x0b0e1e, 0.88);
      this.gfx.strokeCircle(e.x, e.y, e.radius);
      if (e.kind === "brute") {
        this.gfx.lineStyle(2, isFlash ? 0xffffff : 0xffd43b, 0.75);
        this.gfx.strokeCircle(e.x, e.y, e.radius * 0.55);
      } else if (e.kind === "dasher") {
        this.gfx.fillStyle(isFlash ? 0xffffff : 0xfff1c4, 0.9);
        this.gfx.fillCircle(e.x, e.y, 4);
      }
      if (this.selectedObjectId === e.id) {
        this.gfx.lineStyle(2, 0xffd43b, 1);
        this.gfx.strokeCircle(e.x, e.y, e.radius + 6);
      }
    }

    // Hero glow + sprite with SquashStretchSpring + HitFlashTimer + directional damage recoil
    const heroDrawX = s.player.x + feel.recoilX * 0.35;
    const heroDrawY = s.player.y + feel.recoilY * 0.35;
    const blink = s.invulnTicks > 0 && (this.reducedMotion || Math.floor(s.invulnTicks / 4) % 2 === 0);
    this.gfx.lineStyle(2, 0x38f2ff, s.boostTicksLeft > 0 ? 0.92 : 0.38);
    this.gfx.strokeCircle(heroDrawX, heroDrawY, s.boostTicksLeft > 0 ? 28 : 22);
    if (this.heroSprite) {
      this.heroSprite.setPosition(heroDrawX, heroDrawY);
      this.heroSprite.setRotation(s.player.angle + Math.PI / 2);
      this.heroSprite.setScale(this.baseHeroScaleX * sq.scaleX, this.baseHeroScaleY * sq.scaleY);
      this.heroSprite.setAlpha(blink ? 0.45 : 1);
      if (flash.active && flash.alpha > 0.35 && typeof this.heroSprite.setTintFill === "function") {
        this.heroSprite.setTintFill(parseHexColor(flash.color, 0xffffff));
      } else if (typeof this.heroSprite.clearTint === "function") {
        this.heroSprite.clearTint();
      }
    } else {
      this.gfx.fillStyle(flash.active && flash.alpha > 0.4 ? parseHexColor(flash.color, 0xffffff) : 0x38f2ff, blink ? 0.45 : 1);
      this.gfx.fillEllipse(heroDrawX, heroDrawY, 32 * sq.scaleX, 32 * sq.scaleY);
    }
    if (flash.active && flash.alpha > 0.05) {
      this.fxGfx.fillStyle(parseHexColor(flash.color, 0xffffff), flash.alpha * 0.55);
      this.fxGfx.fillCircle(heroDrawX, heroDrawY, 26);
    }
    if (this.selectedObjectId === "hero-drone") {
      this.gfx.lineStyle(2, 0xffd43b, 1);
      this.gfx.strokeCircle(s.player.x, s.player.y, 30);
    }

    this.particlePool.draw(this.fxGfx);

    // Subtle crimson screen-edge danger vignette flash on player damage (0 draw calls on normal frames!)
    if (feel.edgeFlashAlpha > 0.01) {
      const edgeA = feel.edgeFlashAlpha;
      const baseThick = Math.max(14, Math.round(Math.min(w, h) * 0.032));
      const bands: readonly [number, number][] = [
        [0, edgeA * 0.72],
        [baseThick, edgeA * 0.36],
        [baseThick * 2, edgeA * 0.14],
      ];
      for (let i = 0; i < bands.length; i++) {
        const inset = bands[i]![0];
        const alpha = bands[i]![1];
        const spanW = Math.max(0, w - inset * 2);
        const spanH = Math.max(0, h - inset * 2 - baseThick * 2);
        this.edgeFxGfx.fillStyle(feel.edgeFlashColor, alpha);
        this.edgeFxGfx.fillRect(inset, inset, spanW, baseThick);
        this.edgeFxGfx.fillRect(inset, h - inset - baseThick, spanW, baseThick);
        this.edgeFxGfx.fillRect(inset, inset + baseThick, baseThick, spanH);
        this.edgeFxGfx.fillRect(w - inset - baseThick, inset + baseThick, baseThick, spanH);
      }
      this.edgeFxGfx.lineStyle(2, 0xff6b81, Math.min(0.8, edgeA * 1.35));
      this.edgeFxGfx.strokeRect(1, 1, Math.max(1, w - 2), Math.max(1, h - 2));
    }
  }

  projectObjects(): ProjectedObject[] {
    const cam = this.cameras?.main;
    if (!cam || cam.width <= 0 || cam.height <= 0) return [];
    const s = this.sim.state;
    const toBounds = (wx: number, wy: number, r: number) => {
      const sx = (wx - cam.scrollX) / cam.width;
      const sy = (wy - cam.scrollY) / cam.height;
      const bw = (r * 2) / cam.width;
      const bh = (r * 2) / cam.height;
      if (sx + bw < 0 || sx - bw > 1 || sy + bh < 0 || sy - bh > 1) return undefined;
      return {
        x: Math.max(0, Math.min(1, sx - bw / 2)),
        y: Math.max(0, Math.min(1, sy - bh / 2)),
        w: Math.min(1, bw),
        h: Math.min(1, bh),
      };
    };
    const playerBounds = toBounds(s.player.x, s.player.y, 24);
    const parentId = "scene-root";
    const sceneRoot: ProjectedObject = {
      sceneId: s.sceneId,
      objectId: parentId,
      kind: "scene",
      label: "Neon Survivor",
      zIndex: 0,
      depth: 0,
      worldPos: { x: 0, y: 0 },
      visible: true,
      tuningKeys: ["enemySpawnRate", "reducedMotion"],
      props: { cameraZoom: cam.zoom },
    };
    const out: ProjectedObject[] = [
      sceneRoot,
      {
        sceneId: s.sceneId,
        objectId: "hero-drone",
        label: "主角霓虹战机",
        kind: "player",
        parentId,
        zIndex: 10,
        depth: 5,
        assetSlotId: "hero-drone",
        tuningKeys: ["moveSpeed", "fireIntervalMs", "bulletDamage", "magnetRadius", "boostMultiplier", "reducedMotion"],
        editableProps: HERO_EDITABLE_PROPS,
        worldPos: { x: s.player.x, y: s.player.y },
        visible: Boolean(playerBounds),
        props: { hull: s.hull, level: s.level, auraColor: "#38f2ff", glowAlpha: 0.9 },
        ...(playerBounds ? { screenBounds: playerBounds } : {}),
      },
    ];
    for (const e of s.enemies.slice(0, 12)) {
      const b = toBounds(e.x, e.y, e.radius + 4);
      out.push({
        sceneId: s.sceneId,
        objectId: e.id,
        label: e.kind === "brute" ? "重甲母虫" : e.kind === "dasher" ? "突袭机蜂" : "赛博蜂群",
        kind: "hazard",
        parentId,
        zIndex: 8,
        depth: 3,
        worldPos: { x: e.x, y: e.y },
        visible: Boolean(b),
        props: { hp: e.hp, maxHp: e.maxHp, variant: e.kind },
        ...(b ? { screenBounds: b } : {}),
      });
    }
    return out;
  }
}
