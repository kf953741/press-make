import Phaser from "phaser";
import {
  createFixedStepPresentation,
  createJuice2D,
  lerpPresentationValue,
  type FixedStepPresentation,
  type Juice2D,
  type StageEditablePropSpec,
} from "@pressmake/game-sdk";
import {
  FIXED_DT,
  LANE_HALF_W,
  formatGateDisplay,
  isGatePositive,
  type EnemyBarricade,
  type ExplosiveBarrel,
  type GateRushSim,
  type MathGate,
  type SimEvent,
  type SimInput,
  type WeaponCrate,
} from "./sim.js";
import { bakeGateRushSprites } from "./sprites.js";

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

interface RenderSnapshot {
  playerX: number;
  playerY: number;
  bolts: ReadonlyMap<number, { x: number; y: number }>;
  salvos: ReadonlyMap<number, { x: number; y: number }>;
  barricades: ReadonlyMap<string, { x: number; y: number }>;
}

interface Particle {
  active: boolean;
  kind: "spark" | "fire" | "ring" | "shard" | "confetti";
  x: number;
  y: number;
  vx: number;
  vy: number;
  size: number;
  angle: number;
  vAngle: number;
  age: number;
  life: number;
  color: number;
  alpha: number;
  gravity: number;
  drag: number;
}

interface FloatingCallout {
  active: boolean;
  node: Phaser.GameObjects.Text;
  x: number;
  y: number;
  vy: number;
  age: number;
  life: number;
  baseScale: number;
}

interface TrooperVisual {
  sprite: Phaser.GameObjects.Image;
  ox: number;
  oy: number;
  vx: number;
  vy: number;
  spawnScale: number;
  spawnVel: number;
  recoil: number;
  phaseOffset: number;
}

interface ScreenProjection {
  sx: number;
  sy: number;
  k: number;
}

const VIEW_DEPTH = 960;
const PERSP_STRENGTH = 0.74;
const K_HORIZON = 1 / (1 + PERSP_STRENGTH);
const MAX_VISIBLE_TROOPERS = 36;
const MAX_PARTICLES = 260;

function parseHexColor(hex: string | undefined, fallback: number): number {
  if (!hex) return fallback;
  const clean = hex.startsWith("#") ? hex.slice(1) : hex;
  if (/^[0-9a-fA-F]{6}$/.test(clean)) return Number.parseInt(clean, 16);
  return fallback;
}

function captureRenderSnapshot(sim: GateRushSim): RenderSnapshot {
  const s = sim.state;
  const bolts = new Map<number, { x: number; y: number }>();
  for (const b of s.bolts) bolts.set(b.id, { x: b.x, y: b.y });
  const salvos = new Map<number, { x: number; y: number }>();
  for (const sv of s.bossSalvos) salvos.set(sv.id, { x: sv.x, y: sv.y });
  const barricades = new Map<string, { x: number; y: number }>();
  for (const bar of s.barricades) barricades.set(bar.id, { x: bar.x, y: bar.y });
  return {
    playerX: s.player.x,
    playerY: s.player.y,
    bolts,
    salvos,
    barricades,
  };
}

function blendRenderSnapshot(
  prev: Readonly<RenderSnapshot>,
  curr: Readonly<RenderSnapshot>,
  alpha: number,
): RenderSnapshot {
  const bolts = new Map<number, { x: number; y: number }>();
  for (const [id, pos] of curr.bolts) {
    const p = prev.bolts.get(id);
    bolts.set(
      id,
      p
        ? { x: lerpPresentationValue(p.x, pos.x, alpha), y: lerpPresentationValue(p.y, pos.y, alpha) }
        : pos,
    );
  }
  const salvos = new Map<number, { x: number; y: number }>();
  for (const [id, pos] of curr.salvos) {
    const p = prev.salvos.get(id);
    salvos.set(
      id,
      p
        ? { x: lerpPresentationValue(p.x, pos.x, alpha), y: lerpPresentationValue(p.y, pos.y, alpha) }
        : pos,
    );
  }
  const barricades = new Map<string, { x: number; y: number }>();
  for (const [id, pos] of curr.barricades) {
    const p = prev.barricades.get(id);
    barricades.set(
      id,
      p
        ? { x: lerpPresentationValue(p.x, pos.x, alpha), y: lerpPresentationValue(p.y, pos.y, alpha) }
        : pos,
    );
  }
  return {
    playerX: lerpPresentationValue(prev.playerX, curr.playerX, alpha),
    playerY: lerpPresentationValue(prev.playerY, curr.playerY, alpha),
    bolts,
    salvos,
    barricades,
  };
}

export class GateRushScene extends Phaser.Scene {
  private bgGfx!: Phaser.GameObjects.Graphics;
  private worldGfx!: Phaser.GameObjects.Graphics;
  private uiGfx!: Phaser.GameObjects.Graphics;
  private fxGfx!: Phaser.GameObjects.Graphics;

  private labels: Phaser.GameObjects.Text[] = [];
  private trooperPool: TrooperVisual[] = [];
  private enemyPool: Phaser.GameObjects.Image[] = [];
  private propPool: Phaser.GameObjects.Image[] = [];
  private boltPool: Phaser.GameObjects.Image[] = [];
  private glowPool: Phaser.GameObjects.Image[] = [];
  private callouts: FloatingCallout[] = [];

  private bossChassis!: Phaser.GameObjects.Image;
  private bossArmL!: Phaser.GameObjects.Image;
  private bossArmR!: Phaser.GameObjects.Image;
  private squadBadge!: Phaser.GameObjects.Text;

  private readonly particles: Particle[] = Array.from({ length: MAX_PARTICLES }, () => ({
    active: false,
    kind: "spark",
    x: 0,
    y: 0,
    vx: 0,
    vy: 0,
    size: 3,
    angle: 0,
    vAngle: 0,
    age: 0,
    life: 0.3,
    color: 0xffffff,
    alpha: 1,
    gravity: 0,
    drag: 0.92,
  }));
  private particleCursor = 0;

  private readonly juice: Juice2D<SimInput>;
  private readonly presentation: FixedStepPresentation<RenderSnapshot>;

  private heroLoaded = false;
  private sceneReady = false;
  private selectedObjectId: string | null = null;
  private accumMs = 0;
  private renderTime = 0;
  private prevPlayerX = 0;
  private smoothLean = 0;
  private prevSquadCount = 0;
  private badgePop = 0;
  private muzzleFlashAlpha = 0;
  private damageVignette = 0;
  private bossRecoilL = 0;
  private bossRecoilR = 0;
  private bossSalvoCountPrev = 0;
  private gateRipples: Array<{ x: number; y: number; color: number; age: number; life: number }> = [];

  constructor(
    private readonly sim: GateRushSim,
    private readonly readInput: () => SimInput,
    private readonly onEvents: (events: SimEvent[]) => void,
    private readonly heroUrl?: string,
  ) {
    super("GateRushScene");
    this.juice = createJuice2D<SimInput>({
      reducedMotion: sim.tuning.reducedMotion,
      shake: { maxOffsetX: 11, maxOffsetY: 9, maxAngleRad: 0.015, decayPerSec: 2.8, frequencyHz: 32 },
    });
    this.presentation = createFixedStepPresentation(
      captureRenderSnapshot(sim),
      (snap) => snap,
      blendRenderSnapshot,
    );
    this.prevSquadCount = sim.state.squad;
  }

  preload(): void {
    if (this.heroUrl) this.load.image("hero-trooper", this.heroUrl);
  }

  create(): void {
    bakeGateRushSprites(this);
    if (this.textures.exists("hero-trooper")) this.heroLoaded = true;

    this.bgGfx = this.add.graphics().setDepth(0);
    this.worldGfx = this.add.graphics().setDepth(4);
    this.fxGfx = this.add.graphics().setDepth(16);
    this.uiGfx = this.add.graphics().setDepth(18);

    this.bossChassis = this.add.image(0, 0, "boss-chassis").setDepth(9).setVisible(false);
    this.bossArmL = this.add.image(0, 0, "boss-arm-l").setDepth(10).setVisible(false);
    this.bossArmR = this.add.image(0, 0, "boss-arm-r").setDepth(10).setVisible(false);

    this.squadBadge = this.add
      .text(0, 0, String(this.sim.state.squad), {
        fontFamily: "-apple-system, BlinkMacSystemFont, 'SF Pro Display', 'PingFang SC', sans-serif",
        fontSize: "17px",
        fontStyle: "900",
        color: "#ffffff",
        stroke: "#06152d",
        strokeThickness: 4,
      })
      .setOrigin(0.5)
      .setDepth(21);

    for (let i = 0; i < MAX_VISIBLE_TROOPERS; i++) {
      const sprite = this.add.image(0, 0, "trooper-t0-f0").setDepth(11).setVisible(false);
      this.trooperPool.push({
        sprite,
        ox: 0,
        oy: 0,
        vx: 0,
        vy: 0,
        spawnScale: 1,
        spawnVel: 0,
        recoil: 0,
        phaseOffset: (i * 0.73) % 4,
      });
    }

    this.cameras.main.setBackgroundColor("#070f26");
    this.sceneReady = true;
    this.resetPresentation();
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

  syncPresentationToSim(): void {
    this.presentation.reset(captureRenderSnapshot(this.sim));
    this.prevPlayerX = this.sim.state.player.x;
  }

  resetPresentation(): void {
    this.accumMs = 0;
    this.juice.reset();
    this.presentation.reset(captureRenderSnapshot(this.sim));
    this.prevPlayerX = this.sim.state.player.x;
    this.smoothLean = 0;
    this.prevSquadCount = this.sim.state.squad;
    this.badgePop = 0;
    this.muzzleFlashAlpha = 0;
    this.damageVignette = 0;
    this.bossRecoilL = 0;
    this.bossRecoilR = 0;
    this.bossSalvoCountPrev = 0;
    this.gateRipples.length = 0;
    for (const p of this.particles) p.active = false;
    for (const c of this.callouts) {
      c.active = false;
      c.node.setVisible(false);
    }
    for (let i = 0; i < this.trooperPool.length; i++) {
      const slot = this.trooperPool[i]!;
      const target = this.formationOffset(i, this.sim.state.squad);
      slot.ox = target.x;
      slot.oy = target.y;
      slot.vx = 0;
      slot.vy = 0;
      slot.spawnScale = 1;
      slot.spawnVel = 0;
      slot.recoil = 0;
    }
  }

  handleJuiceEvents(events: SimEvent[]): void {
    this.juice.setReducedMotion(this.sim.tuning.reducedMotion);
    const cam = this.cameras?.main;
    if (!cam) return;
    const camY = this.sim.state.player.y;

    for (const ev of events) {
      if (ev.event === "game_restart" || ev.event === "game_start") {
        this.resetPresentation();
        continue;
      }

      const pt =
        typeof ev.x === "number" && typeof ev.y === "number"
          ? this.projectPoint(ev.x, ev.y, camY, 0, 0)
          : this.projectPoint(this.sim.state.player.x, this.sim.state.player.y, camY, 0, 0);

      if (ev.detail === "shot") {
        this.muzzleFlashAlpha = 1;
        for (const t of this.trooperPool) t.recoil = 3.2;
        continue;
      }

      if (ev.detail === "gate_charge") {
        if (!this.sim.tuning.reducedMotion) {
          if (this.gateRipples.length >= 5) this.gateRipples.shift();
          this.gateRipples.push({ x: pt.sx, y: pt.sy, color: 0x7dd3fc, age: 0, life: 0.22 });
          this.spawnBurst(pt.sx, pt.sy, 3, [0x7dd3fc, 0xffffff, 0xffe066], "spark", 70, 165, 0.2);
        }
        continue;
      }

      if (ev.detail === "gate_flip") {
        this.juice.shake.addTrauma(0.22);
        this.spawnRing(pt.sx, pt.sy, 68 * pt.k, 0x2ed573, 0.34);
        this.spawnBurst(pt.sx, pt.sy, 16, [0x2ed573, 0x7dd3fc, 0xffffff, 0xffe066], "spark", 120, 290, 0.38);
        if (ev.label) this.spawnCallout(pt.sx, pt.sy - 18, ev.label, ev.color ?? "#2ED573", 1.15);
        continue;
      }

      if (ev.detail === "gate_buff" || ev.detail === "gate_weapon") {
        if (!this.sim.tuning.reducedMotion) this.juice.hitStop.trigger(28);
        this.juice.shake.addTrauma(ev.detail === "gate_weapon" ? 0.32 : 0.2);
        const col = parseHexColor(ev.color, 0x2ed573);
        this.spawnRing(pt.sx, pt.sy, 86 * pt.k, col, 0.36);
        this.spawnBurst(pt.sx, pt.sy, 18, [col, 0xffffff, 0xbae6fd], "shard", 110, 270, 0.44);
        this.badgePop = 1;
        if (ev.label) this.spawnCallout(pt.sx, pt.sy - 26, ev.label, ev.color ?? "#2ED573", 1.28);
        continue;
      }

      if (ev.detail === "barrel_hit" || ev.detail === "crate_hit" || ev.detail === "enemy_hit" || ev.detail === "boss_hit") {
        if (!this.sim.tuning.reducedMotion) {
          const sparkCols =
            ev.detail === "crate_hit"
              ? [0xffe066, 0xffffff]
              : ev.detail === "barrel_hit"
                ? [0xfb923c, 0xfef08a]
                : [0xfda4af, 0xffe066, 0xffffff];
          this.spawnBurst(pt.sx, pt.sy, ev.detail === "boss_hit" ? 5 : 3, sparkCols, "spark", 70, 180, 0.22);
        }
        continue;
      }

      if (ev.detail === "barrel_explode") {
        if (!this.sim.tuning.reducedMotion) this.juice.hitStop.trigger(38);
        this.juice.shake.addTrauma(0.62);
        this.spawnRing(pt.sx, pt.sy, 130 * pt.k, 0xff9f43, 0.38);
        this.spawnRing(pt.sx, pt.sy, 88 * pt.k, 0xfef08a, 0.26);
        this.spawnBurst(pt.sx, pt.sy, 26, [0xff6b35, 0xfacc15, 0xef4444, 0xffffff], "fire", 90, 310, 0.48);
        this.spawnBurst(pt.sx, pt.sy, 18, [0xfef08a, 0xff9f43], "spark", 150, 380, 0.36);
        this.spawnCallout(pt.sx, pt.sy - 28, ev.label ?? "BOOM!!", "#FFE066", 1.38);
        continue;
      }

      if (ev.detail === "weapon_upgrade") {
        if (!this.sim.tuning.reducedMotion) this.juice.hitStop.trigger(34);
        this.juice.shake.addTrauma(0.34);
        this.spawnRing(pt.sx, pt.sy, 96 * pt.k, 0xffe066, 0.4);
        this.spawnBurst(pt.sx, pt.sy, 22, [0xffe066, 0x38bdf8, 0xffffff], "spark", 120, 300, 0.45);
        this.spawnCallout(pt.sx, pt.sy - 28, ev.label ?? "火力升级!", "#FFE066", 1.32);
        continue;
      }

      if (ev.detail === "enemy_defeat") {
        this.juice.shake.addTrauma(0.24);
        this.spawnRing(pt.sx, pt.sy, 64 * pt.k, 0xff6374, 0.3);
        this.spawnBurst(pt.sx, pt.sy, 18, [0xff6374, 0xfacc15, 0xffffff], "shard", 95, 250, 0.4);
        if (ev.label) this.spawnCallout(pt.sx, pt.sy - 20, ev.label, "#7DD3FC", 1.08);
        continue;
      }

      if (ev.detail === "boss_shield_break") {
        if (!this.sim.tuning.reducedMotion) this.juice.hitStop.trigger(42);
        this.juice.shake.addTrauma(0.55);
        this.spawnRing(pt.sx, pt.sy, 140 * pt.k, 0x38bdf8, 0.45);
        this.spawnBurst(pt.sx, pt.sy, 28, [0x38bdf8, 0xbae6fd, 0xffffff, 0xffe066], "shard", 130, 340, 0.56);
        this.spawnCallout(pt.sx, pt.sy - 40, "SHIELD BREAK!", "#7DD3FC", 1.36);
        continue;
      }

      if (ev.detail === "boss_defeat") {
        if (!this.sim.tuning.reducedMotion) this.juice.hitStop.trigger(45);
        this.juice.shake.addTrauma(0.85);
        this.spawnRing(pt.sx, pt.sy, 175 * pt.k, 0xffe066, 0.52);
        this.spawnRing(pt.sx, pt.sy, 125 * pt.k, 0xff6374, 0.4);
        this.spawnBurst(pt.sx, pt.sy, 38, [0xff6b35, 0xfacc15, 0xef4444, 0xffffff], "fire", 100, 360, 0.65);
        this.spawnBurst(pt.sx, pt.sy, 32, [0xffe066, 0x38bdf8, 0x2ed573, 0xff6374], "confetti", 140, 380, 0.85);
        this.spawnCallout(pt.sx, pt.sy - 46, "BOSS 击破!!", "#FFE066", 1.52);
        continue;
      }

      if (ev.event === "boost") {
        this.juice.shake.addTrauma(0.28);
        this.spawnRing(pt.sx, pt.sy, 110, 0xffe066, 0.36);
        this.spawnBurst(pt.sx, pt.sy, 18, [0xffe066, 0x38bdf8, 0xffffff], "spark", 120, 310, 0.36);
        this.spawnCallout(pt.sx, pt.sy - 42, "OVERDRIVE!!", "#FFE066", 1.35);
        continue;
      }

      if (ev.event === "hazard_hit") {
        if (!this.sim.tuning.reducedMotion) this.juice.hitStop.trigger(32);
        this.juice.shake.addTrauma(0.5);
        this.damageVignette = this.sim.tuning.reducedMotion ? 0.16 : 0.48;
        this.badgePop = 0.85;
        this.spawnRing(pt.sx, pt.sy, 72 * pt.k, 0xff6374, 0.32);
        this.spawnBurst(pt.sx, pt.sy, 16, [0xff6374, 0x38bdf8, 0xffffff], "shard", 95, 250, 0.38);
        if (ev.label) this.spawnCallout(pt.sx, pt.sy - 28, ev.label, "#FF6374", 1.24);
        continue;
      }

      if (ev.event === "run_clear") {
        this.spawnBurst(cam.width * 0.5, cam.height * 0.34, 44, [0xffe066, 0x38bdf8, 0x2ed573, 0xf472b6], "confetti", 120, 360, 1.1);
        continue;
      }
    }
  }

  private baseScale(): number {
    const cam = this.cameras.main;
    const effectiveW = Math.min(cam.width, cam.height * 0.58);
    return Math.min(1.22, Math.max(0.84, effectiveW / 332));
  }

  private projectPoint(
    wx: number,
    wy: number,
    camY: number,
    shakeX: number,
    shakeY: number,
  ): ScreenProjection {
    const cam = this.cameras.main;
    const cx = cam.width * 0.5;
    const horizonY = cam.height * 0.08;
    const baseY = cam.height * 0.77;
    const dz = wy - camY;
    const t = dz / VIEW_DEPTH;
    const clampedT = Math.max(-0.32, t);
    const k = 1 / (1 + clampedT * PERSP_STRENGTH);
    const progressY = (1 - k) / (1 - K_HORIZON);
    const extraBehindY = t < -0.32 ? (-0.32 - t) * cam.height * 2.2 : 0;
    const sy = baseY - (baseY - horizonY) * progressY + extraBehindY + shakeY;
    const sx = cx + wx * this.baseScale() * k + shakeX;
    return { sx, sy, k };
  }

  private gateScreenRect(
    gate: MathGate,
    camY: number,
    shakeX: number,
    shakeY: number,
  ): { x: number; y: number; w: number; h: number; k: number } {
    const centerX = gate.side === "left" ? -74 : 74;
    const pt = this.projectPoint(centerX, gate.y, camY, shakeX, shakeY);
    const bounce = gate.bounceTicks > 0 ? 1 + (gate.bounceTicks / 7) * 0.085 : 1;
    const w = 138 * this.baseScale() * pt.k * bounce;
    const h = 58 * pt.k * bounce;
    return { x: pt.sx - w * 0.5, y: pt.sy - h * 0.78, w, h, k: pt.k };
  }

  private formationOffset(index: number, totalSquad: number): { x: number; y: number } {
    if (index === 0) return { x: 0, y: -4 };
    const ring = Math.floor(Math.sqrt(index));
    const ang = index * 2.3999632;
    const compact = totalSquad > 24 ? 0.88 : 1;
    const r = (9 + ring * 7.8) * compact;
    return {
      x: Math.cos(ang) * r * 1.12,
      y: Math.sin(ang) * r * 0.64 + 6,
    };
  }

  update(_time: number, delta: number): void {
    const clampedMs = Math.min(delta, 50);
    const renderDt = clampedMs / 1000;
    this.renderTime += renderDt;

    this.juice.setReducedMotion(this.sim.tuning.reducedMotion);
    const juiceSnap = this.juice.step(renderDt);

    if (!juiceSnap.hitStop.combatFrozen) {
      this.accumMs += clampedMs;
      const stepMs = FIXED_DT * 1000;
      while (this.accumMs >= stepMs) {
        this.accumMs -= stepMs;
        const evs = this.sim.step(this.readInput());
        this.presentation.capture(captureRenderSnapshot(this.sim));
        if (evs.length > 0) {
          this.handleJuiceEvents(evs);
          this.onEvents(evs);
        }
      }
    }

    const pose = this.presentation.sample(this.accumMs / 1000, FIXED_DT);
    this.stepPresentationEffects(renderDt, pose);
    this.drawWorld(pose, juiceSnap.camera.offsetX, juiceSnap.camera.offsetY);
  }

  private stepPresentationEffects(dt: number, pose: Readonly<RenderSnapshot>): void {
    const s = this.sim.state;

    // Smooth lateral tilt & spring swarm formation (120Hz continuous!)
    const rawVx = dt > 0 ? (pose.playerX - this.prevPlayerX) / dt : 0;
    this.prevPlayerX = pose.playerX;
    const targetLean = this.sim.tuning.reducedMotion
      ? 0
      : Math.max(-0.22, Math.min(0.22, rawVx * 0.00065));
    this.smoothLean += (targetLean - this.smoothLean) * Math.min(1, dt * 16);

    if (s.squad > this.prevSquadCount) {
      const prevShown = Math.min(MAX_VISIBLE_TROOPERS, this.prevSquadCount);
      const nextShown = Math.min(MAX_VISIBLE_TROOPERS, s.squad);
      for (let i = prevShown; i < nextShown; i++) {
        const slot = this.trooperPool[i];
        if (slot) {
          slot.spawnScale = 0.42;
          slot.spawnVel = 8.5;
        }
      }
      this.badgePop = 1;
    }
    this.prevSquadCount = s.squad;

    const shown = Math.min(MAX_VISIBLE_TROOPERS, s.squad);
    const stiffness = 220;
    const damping = 18;
    const subDt = Math.min(dt, 1 / 60);
    for (let i = 0; i < shown; i++) {
      const slot = this.trooperPool[i]!;
      const target = this.formationOffset(i, s.squad);
      const ax = (target.x - slot.ox) * stiffness - slot.vx * damping;
      const ay = (target.y - slot.oy) * stiffness - slot.vy * damping;
      slot.vx += ax * subDt;
      slot.vy += ay * subDt;
      slot.ox += slot.vx * subDt;
      slot.oy += slot.vy * subDt;

      // Q-bounce spawn spring
      const sa = (1 - slot.spawnScale) * 280 - slot.spawnVel * 16;
      slot.spawnVel += sa * subDt;
      slot.spawnScale = Math.max(0.1, Math.min(1.55, slot.spawnScale + slot.spawnVel * subDt));
      slot.recoil = Math.max(0, slot.recoil - dt * 26);
    }

    // Track Boss cannon firing for recoil animation
    if (s.bossSalvos.length > this.bossSalvoCountPrev) {
      const newest = s.bossSalvos[s.bossSalvos.length - 1];
      if (newest && newest.x < 0) this.bossRecoilL = 1;
      else this.bossRecoilR = 1;
    }
    this.bossSalvoCountPrev = s.bossSalvos.length;

    this.bossRecoilL = Math.max(0, this.bossRecoilL - dt * 5.2);
    this.bossRecoilR = Math.max(0, this.bossRecoilR - dt * 5.2);
    this.badgePop = Math.max(0, this.badgePop - dt * 4.5);
    this.muzzleFlashAlpha = Math.max(0, this.muzzleFlashAlpha - dt * 11);
    this.damageVignette = Math.max(0, this.damageVignette - dt * 1.4);

    // Step gate ripples
    for (let i = this.gateRipples.length - 1; i >= 0; i--) {
      const rip = this.gateRipples[i]!;
      rip.age += dt;
      if (rip.age >= rip.life) this.gateRipples.splice(i, 1);
    }

    // Step pooled 120Hz particles
    const dragPow = dt * 60;
    for (const p of this.particles) {
      if (!p.active) continue;
      p.age += dt;
      if (p.age >= p.life) {
        p.active = false;
        continue;
      }
      if (p.kind !== "ring") {
        const d = Math.pow(p.drag, dragPow);
        p.vx *= d;
        p.vy = p.vy * d + p.gravity * dt;
        p.x += p.vx * dt;
        p.y += p.vy * dt;
        p.angle += p.vAngle * dt;
      }
    }

    // Step floating callouts
    for (const c of this.callouts) {
      if (!c.active) continue;
      c.age += dt;
      if (c.age >= c.life) {
        c.active = false;
        c.node.setVisible(false);
        continue;
      }
      c.y += c.vy * dt;
      c.vy *= Math.pow(0.92, dragPow);
      const t = c.age / c.life;
      const pop = t < 0.14 ? 0.65 + (t / 0.14) * 0.55 : 1.2 - Math.min(0.2, (t - 0.14) * 0.5);
      const fade = t > 0.65 ? Math.max(0, 1 - (t - 0.65) / 0.35) : 1;
      c.node.setPosition(c.x, c.y).setScale(c.baseScale * pop).setAlpha(fade).setVisible(true);
    }
  }

  private drawWorld(pose: Readonly<RenderSnapshot>, shakeX: number, shakeY: number): void {
    const s = this.sim.state;
    const cam = this.cameras.main;
    const cx = cam.width * 0.5;
    const baseScale = this.baseScale();
    const camY = pose.playerY;
    const boostActive = s.boostTicksLeft > 0;
    const pulse = this.sim.tuning.reducedMotion ? 0 : Math.sin(this.renderTime * 7.5);
    const addBlend = Phaser?.BlendModes?.ADD ?? 1;

    this.bgGfx.clear();
    this.worldGfx.clear();
    this.fxGfx.clear();
    this.uiGfx.clear();

    for (const lbl of this.labels) lbl.setVisible(false);
    for (const img of this.enemyPool) img.setVisible(false);
    for (const img of this.propPool) img.setVisible(false);
    for (const img of this.boltPool) img.setVisible(false);
    for (const img of this.glowPool) img.setVisible(false);

    let lblIdx = 0;
    let enemyImgIdx = 0;
    let propImgIdx = 0;
    let boltImgIdx = 0;
    let glowImgIdx = 0;

    const putLabel = (
      x: number,
      y: number,
      text: string,
      color = "#ffffff",
      fontSize = "20px",
      depth = 14,
      strokeColor = "#061124",
    ) => {
      let node = this.labels[lblIdx++];
      if (!node) {
        node = this.add
          .text(x, y, text, {
            fontFamily: "-apple-system, BlinkMacSystemFont, 'SF Pro Display', 'PingFang SC', sans-serif",
            fontSize,
            fontStyle: "900",
            color,
            stroke: strokeColor,
            strokeThickness: 4,
          })
          .setOrigin(0.5)
          .setDepth(depth);
        this.labels.push(node);
      }
      node
        .setPosition(x, y)
        .setText(text)
        .setColor(color)
        .setFontSize(fontSize)
        .setStroke(strokeColor, 4)
        .setDepth(depth)
        .setVisible(true);
      return node;
    };

    const allocEnemySprite = (key: string, x: number, y: number, scale: number, depth: number) => {
      let img = this.enemyPool[enemyImgIdx++];
      if (!img) {
        img = this.add.image(x, y, key);
        this.enemyPool.push(img);
      }
      img.setTexture(key).setPosition(x, y).setScale(scale).setDepth(depth).setVisible(true);
      return img;
    };

    const allocPropSprite = (key: string, x: number, y: number, scale: number, depth: number) => {
      let img = this.propPool[propImgIdx++];
      if (!img) {
        img = this.add.image(x, y, key);
        this.propPool.push(img);
      }
      img.setTexture(key).setPosition(x, y).setScale(scale).setDepth(depth).setVisible(true);
      return img;
    };

    const allocBoltSprite = (key: string, x: number, y: number, scaleX: number, scaleY: number, rot: number, depth: number) => {
      let img = this.boltPool[boltImgIdx++];
      if (!img) {
        img = this.add.image(x, y, key).setBlendMode(addBlend);
        this.boltPool.push(img);
      }
      img
        .setTexture(key)
        .setPosition(x, y)
        .setScale(scaleX, scaleY)
        .setRotation(rot)
        .setDepth(depth)
        .setVisible(true);
      return img;
    };

    const allocGlow = (x: number, y: number, scale: number, tint: number, alpha: number, depth: number) => {
      let img = this.glowPool[glowImgIdx++];
      if (!img) {
        img = this.add.image(x, y, "fx-glow").setBlendMode(addBlend);
        this.glowPool.push(img);
      }
      img
        .setPosition(x, y)
        .setScale(scale)
        .setTint(tint)
        .setAlpha(alpha)
        .setDepth(depth)
        .setVisible(true);
      return img;
    };

    // =========================================================================
    // 1. DEEP CYBER-HORIZON SKY, VOLUMETRIC BEAMS & MEGACITY SKYLINE
    // =========================================================================
    const skyBands = [
      0x040818, 0x07102a, 0x0b193f, 0x112457,
      0x182f6e, 0x22367c, 0x2a3b82, 0x1e2d68,
      0x14214d, 0x0d1739, 0x081028, 0x050a1c,
    ] as const;
    const bandH = Math.ceil(cam.height / skyBands.length) + 2;
    for (let i = 0; i < skyBands.length; i++) {
      this.bgGfx.fillStyle(skyBands[i]!, 1);
      this.bgGfx.fillRect(0, Math.floor((cam.height / skyBands.length) * i), cam.width, bandH);
    }

    const horizonY = cam.height * 0.08 + shakeY * 0.25;
    // Glowing cyber-horizon atmospheric bloom behind the skyway vanishing point
    this.bgGfx.fillStyle(0x38bdf8, 0.16);
    this.bgGfx.fillEllipse(cx + shakeX * 0.2, horizonY + 18, cam.width * 0.92, 130);
    this.bgGfx.fillStyle(boostActive ? 0xfacc15 : 0x818cf8, boostActive ? 0.18 : 0.14);
    this.bgGfx.fillEllipse(cx + shakeX * 0.2, horizonY + 26, cam.width * 0.56, 86);

    // Sweeping volumetric cyber searchlights in background sky (smooth 120Hz!)
    const beamPhase = this.sim.tuning.reducedMotion ? 0.3 : this.renderTime * 0.55;
    for (let b = 0; b < 3; b++) {
      const originX = cam.width * (0.14 + b * 0.36);
      const sway = Math.sin(beamPhase + b * 2.1) * 0.28;
      const tipX = originX + Math.sin(sway) * 260;
      const beamCol = b === 1 ? 0x38bdf8 : b === 0 ? 0xa78bfa : 0x2ed573;
      this.bgGfx.fillStyle(beamCol, 0.055);
      this.bgGfx.beginPath();
      this.bgGfx.moveTo(originX - 10, cam.height * 0.42);
      this.bgGfx.lineTo(tipX - 58, 0);
      this.bgGfx.lineTo(tipX + 58, 0);
      this.bgGfx.lineTo(originX + 10, cam.height * 0.42);
      this.bgGfx.closePath();
      this.bgGfx.fillPath();
    }

    // Parallax drifting cyber clouds / atmospheric neon haze & stars
    const starSpan = 160;
    const starOff = ((camY * 0.18) % starSpan + starSpan) % starSpan;
    for (let sy = -starSpan + starOff; sy <= cam.height + starSpan; sy += starSpan) {
      for (let sx = 24; sx < cam.width; sx += 94) {
        this.bgGfx.fillStyle(0xbae6fd, 0.48);
        this.bgGfx.fillCircle(sx, sy + 18, 1.8);
        this.bgGfx.fillStyle(0xfde047, 0.42);
        this.bgGfx.fillCircle(sx + 44, sy + 92, 1.5);
      }
    }

    // Horizon skyline towers framing the vanishing point
    const towerCount = Math.max(10, Math.ceil(cam.width / 72));
    for (let i = 0; i < towerCount; i++) {
      const tx = (i / towerCount) * cam.width;
      const tw = cam.width / towerCount + 6;
      const hHash = ((i * 73 + 19) % 5) * 18 + 38;
      const distFromCenter = Math.abs(tx + tw * 0.5 - cx) / Math.max(1, cam.width * 0.5);
      const th = hHash * (0.65 + distFromCenter * 0.65);
      const topY = horizonY + 38 - th;
      this.bgGfx.fillStyle(0x0b1430, 0.92);
      this.bgGfx.fillRect(tx, topY, tw - 4, th + 50);
      // Neon roofline & lit cyber window dots
      const accent = [0x38bdf8, 0xf472b6, 0x2ed573, 0xfacc15, 0x818cf8][i % 5]!;
      this.bgGfx.fillStyle(accent, 0.68);
      this.bgGfx.fillRect(tx + 2, topY, tw - 8, 3);
      for (let wy = topY + 10; wy < horizonY + 26; wy += 12) {
        this.bgGfx.fillStyle(accent, 0.34);
        this.bgGfx.fillRect(tx + 6, wy, Math.max(8, tw * 0.34), 4);
      }
    }

    // Side Cyber-Metropolis Aerial Vista & Passing Hover-Traffic Streaks (gorgeous 3D framing on 16:9 desktop & mobile edges!)
    const nearLeftEdge = this.projectPoint(-LANE_HALF_W, camY, camY, shakeX, shakeY).sx;
    const flankW = nearLeftEdge;
    if (flankW > 20) {
      // Deep atmospheric abyss gradient bands flanking the elevated overpass
      this.bgGfx.fillStyle(0x050b1f, 0.55);
      this.bgGfx.fillRect(0, horizonY + 36, cam.width, cam.height);

      // Perspective-receding dark megacity rooftops & glowing neon spire windows (0.34x parallax)
      const citySpan = 210;
      const cityOff = ((camY * 0.34) % citySpan + citySpan) % citySpan;
      const neonAccents = [0x38bdf8, 0xf472b6, 0x2ed573, 0xfacc15, 0x818cf8] as const;
      let blockIdx = Math.floor((camY * 0.34) / citySpan);

      for (let by = -citySpan + cityOff; by <= cam.height + citySpan; by += citySpan) {
        const idx = ((blockIdx % neonAccents.length) + neonAccents.length) % neonAccents.length;
        const colA = neonAccents[idx]!;
        const colB = neonAccents[(idx + 2) % neonAccents.length]!;
        blockIdx -= 1;

        for (const side of [-1, 1] as const) {
          const usableW = Math.max(24, flankW - 22);
          const colW = Math.min(96, usableW * 0.36);
          const xOuter = side < 0 ? 18 : cam.width - 18 - colW;
          const xMid = side < 0 ? 18 + colW + 18 : cam.width - 18 - colW * 2 - 18;
          const xInner = side < 0 ? nearLeftEdge - 28 - colW * 0.78 : cam.width - nearLeftEdge + 28;

          // Deep silhouette skyscraper roofs with isometric 3D bevel face & crisp window matrix
          const drawRoof = (rx: number, ry: number, rw: number, rh: number, accent: number) => {
            // Side extrusion shadow (3D building height dropping into fog)
            this.bgGfx.fillStyle(0x060d20, 0.94);
            this.bgGfx.fillRect(rx + (side < 0 ? -6 : 6), ry + 12, rw, rh + 24);
            // Rooftop slab
            this.bgGfx.fillStyle(0x0c1836, 0.95);
            this.bgGfx.fillRect(rx, ry, rw, rh);
            // Illuminated rooftop edge trim
            this.bgGfx.fillStyle(accent, 0.72);
            this.bgGfx.fillRect(rx, ry, rw, 3);
            this.bgGfx.fillStyle(accent, 0.32);
            this.bgGfx.fillRect(side < 0 ? rx + rw - 3 : rx, ry, 3, rh);
            // Crisp vertical micro-window grid
            const cols = Math.max(2, Math.floor((rw - 12) / 14));
            for (let c = 0; c < cols; c++) {
              for (let r = 0; r < 4; r++) {
                const lit = (c + r + idx) % 3 !== 0;
                this.bgGfx.fillStyle(lit ? accent : 0xbae6fd, lit ? 0.35 : 0.14);
                this.bgGfx.fillRect(rx + 8 + c * 14, ry + 12 + r * 18, 7, 10);
              }
            }
            // Rooftop beacon light
            this.bgGfx.fillStyle(accent, 0.9);
            this.bgGfx.fillCircle(rx + rw * 0.5, ry + 8, 2.2);
          };

          drawRoof(xOuter, by + 12, colW, 118, colA);
          if (usableW > 140) {
            drawRoof(xMid, by + 68, colW * 0.88, 92, colB);
          }
          if (usableW > 230) {
            drawRoof(xInner, by + 28, colW * 0.76, 84, colA);
          }
        }
      }

      // Passing elevated cyber hover-traffic light-trails flanking the bridge (0.62x parallax!)
      const trafficSpan = 260;
      const trafficOff = ((camY * 0.62 + this.renderTime * 90) % trafficSpan + trafficSpan) % trafficSpan;
      for (let ty = -trafficSpan + trafficOff; ty <= cam.height + trafficSpan; ty += trafficSpan) {
        const laneOff = Math.min(82, flankW * 0.32);
        const lx = nearLeftEdge - laneOff;
        const rx = cam.width - nearLeftEdge + laneOff;
        // Downward cyan transit streak
        this.bgGfx.lineStyle(3, 0x38bdf8, 0.45);
        this.bgGfx.lineBetween(lx, ty, lx - 6, ty + 46);
        this.bgGfx.fillStyle(0xe0f2fe, 0.88);
        this.bgGfx.fillCircle(lx - 6, ty + 46, 2.4);
        // Upward magenta-amber transit streak
        this.bgGfx.lineStyle(3, 0xf43f5e, 0.42);
        this.bgGfx.lineBetween(rx, cam.height - ty, rx + 6, cam.height - ty - 46);
        this.bgGfx.fillStyle(0xfef08a, 0.85);
        this.bgGfx.fillCircle(rx + 6, cam.height - ty - 46, 2.4);
      }

      // Subtle mist haze veil separating city below from foreground elevated skyway
      this.bgGfx.fillStyle(0x162b5c, 0.16);
      this.bgGfx.fillRect(0, horizonY + 30, cam.width, cam.height * 0.36);
    }

    // =========================================================================
    // 2. TRUE 2.5D PERSPECTIVE ELEVATED CYBER SKYWAY DECK
    // =========================================================================
    const nearDz = -280;
    const farDz = VIEW_DEPTH + 100;
    const pNearL = this.projectPoint(-LANE_HALF_W, camY + nearDz, camY, shakeX, shakeY);
    const pNearR = this.projectPoint(LANE_HALF_W, camY + nearDz, camY, shakeX, shakeY);
    const pFarL = this.projectPoint(-LANE_HALF_W, camY + farDz, camY, shakeX, shakeY);
    const pFarR = this.projectPoint(LANE_HALF_W, camY + farDz, camY, shakeX, shakeY);

    // 2a. Outer ambient cyan under-glow beneath elevated highway
    this.bgGfx.fillStyle(boostActive ? 0xfacc15 : 0x0ea5e9, boostActive ? 0.22 : 0.15);
    this.bgGfx.beginPath();
    this.bgGfx.moveTo(pFarL.sx - 18, pFarL.sy);
    this.bgGfx.lineTo(pFarR.sx + 18, pFarR.sy);
    this.bgGfx.lineTo(pNearR.sx + 34, pNearR.sy);
    this.bgGfx.lineTo(pNearL.sx - 34, pNearL.sy);
    this.bgGfx.closePath();
    this.bgGfx.fillPath();

    // 2b. 3D Elevated Bridge Concrete/Steel Drop Walls (gives unmistakable sky-high depth!)
    const wallWFar = 14;
    const wallWNear = 28;
    this.bgGfx.fillStyle(0x0b152c, 1);
    this.bgGfx.beginPath();
    this.bgGfx.moveTo(pFarL.sx - wallWFar, pFarL.sy);
    this.bgGfx.lineTo(pFarL.sx, pFarL.sy);
    this.bgGfx.lineTo(pNearL.sx, pNearL.sy);
    this.bgGfx.lineTo(pNearL.sx - wallWNear, pNearL.sy);
    this.bgGfx.closePath();
    this.bgGfx.fillPath();

    this.bgGfx.beginPath();
    this.bgGfx.moveTo(pFarR.sx, pFarR.sy);
    this.bgGfx.lineTo(pFarR.sx + wallWFar, pFarR.sy);
    this.bgGfx.lineTo(pNearR.sx + wallWNear, pNearR.sy);
    this.bgGfx.lineTo(pNearR.sx, pNearR.sy);
    this.bgGfx.closePath();
    this.bgGfx.fillPath();

    // 2c. Main Dark Carbon-Slate Asphalt Trapezoid Deck
    this.bgGfx.fillStyle(0x13203d, 1);
    this.bgGfx.beginPath();
    this.bgGfx.moveTo(pFarL.sx, pFarL.sy);
    this.bgGfx.lineTo(pFarR.sx, pFarR.sy);
    this.bgGfx.lineTo(pNearR.sx, pNearR.sy);
    this.bgGfx.lineTo(pNearL.sx, pNearL.sy);
    this.bgGfx.closePath();
    this.bgGfx.fillPath();

    // Twin sleek reflective lane track surfaces (left & right corridors)
    for (const [x1, x2] of [
      [-LANE_HALF_W * 0.9, -6],
      [6, LANE_HALF_W * 0.9],
    ] as const) {
      const f1 = this.projectPoint(x1, camY + farDz, camY, shakeX, shakeY);
      const f2 = this.projectPoint(x2, camY + farDz, camY, shakeX, shakeY);
      const n1 = this.projectPoint(x1, camY + nearDz, camY, shakeX, shakeY);
      const n2 = this.projectPoint(x2, camY + nearDz, camY, shakeX, shakeY);
      this.bgGfx.fillStyle(0x1b2c52, 0.92);
      this.bgGfx.beginPath();
      this.bgGfx.moveTo(f1.sx, f1.sy);
      this.bgGfx.lineTo(f2.sx, f2.sy);
      this.bgGfx.lineTo(n2.sx, n2.sy);
      this.bgGfx.lineTo(n1.sx, n1.sy);
      this.bgGfx.closePath();
      this.bgGfx.fillPath();
    }

    // 2d. Perspective-Locked Expansion Seams, Speed Chevrons & Rushing 3D Bridge Pylons!
    const seamSpacing = 110;
    const firstSeamY = Math.floor((camY + nearDz) / seamSpacing) * seamSpacing;
    for (let wy = firstSeamY; wy <= camY + farDz; wy += seamSpacing) {
      const pL = this.projectPoint(-LANE_HALF_W, wy, camY, shakeX, shakeY);
      const pR = this.projectPoint(LANE_HALF_W, wy, camY, shakeX, shakeY);
      if (pL.sy < horizonY - 12 || pL.sy > cam.height + 60) continue;

      // Asphalt seam line
      this.bgGfx.lineStyle(Math.max(1, 2.5 * pL.k), 0x2d4882, 0.65);
      this.bgGfx.lineBetween(pL.sx + 4, pL.sy, pR.sx - 4, pR.sy);

      // Luminous forward speed chevrons (>>>) in both lanes
      const chevCol = boostActive ? 0xffe066 : 0x38bdf8;
      const chevAlpha = (boostActive ? 0.68 : 0.34) * Math.min(1, pL.k * 1.15);
      this.bgGfx.lineStyle(Math.max(1.5, 3.2 * pL.k), chevCol, chevAlpha);
      for (const laneCenter of [-74, 74] as const) {
        const tip = this.projectPoint(laneCenter, wy + 46, camY, shakeX, shakeY);
        const wL = this.projectPoint(laneCenter - 26, wy + 24, camY, shakeX, shakeY);
        const wR = this.projectPoint(laneCenter + 26, wy + 24, camY, shakeX, shakeY);
        this.bgGfx.lineBetween(wL.sx, wL.sy, tip.sx, tip.sy);
        this.bgGfx.lineBetween(tip.sx, tip.sy, wR.sx, wR.sy);
      }

      // 3D Metallic Guardrail Pylons & glowing bridge beacon lamps on left & right walls!
      const postH = 22 * pL.k;
      const postW = 8 * pL.k;
      for (const px of [pL.sx - postW * 0.7, pR.sx - postW * 0.3] as const) {
        this.bgGfx.fillStyle(0x1e293b, 1);
        this.bgGfx.fillRect(px, pL.sy - postH, postW, postH + 4);
        this.bgGfx.fillStyle(boostActive ? 0xfef08a : 0x38bdf8, 0.95);
        this.bgGfx.fillRect(px + 1, pL.sy - postH, postW - 2, Math.max(2, 5 * pL.k));
      }
      // Flank bridge truss diagonal struts extending out from elevated highway
      if (flankW > 28) {
        const strutLen = 58 * pL.k;
        this.bgGfx.lineStyle(Math.max(1.2, 2.4 * pL.k), 0x38bdf8, 0.32);
        this.bgGfx.lineBetween(pL.sx - strutLen, pL.sy + 18 * pL.k, pL.sx - 4, pL.sy);
        this.bgGfx.lineBetween(pR.sx + 4, pR.sy, pR.sx + strutLen, pR.sy + 18 * pL.k);
      }
    }

    // 2e. Perspective Converging Center Golden Lane Dashes
    const dashStep = 56;
    const firstDashY = Math.floor((camY + nearDz) / dashStep) * dashStep;
    for (let wy = firstDashY; wy <= camY + farDz; wy += dashStep) {
      const p0 = this.projectPoint(0, wy, camY, shakeX, shakeY);
      const p1 = this.projectPoint(0, wy + 28, camY, shakeX, shakeY);
      if (p0.sy < horizonY - 10 || p1.sy > cam.height + 40) continue;
      this.bgGfx.lineStyle(Math.max(2.5, 6 * p0.k), 0xffe066, 0.22);
      this.bgGfx.lineBetween(p0.sx, p0.sy, p1.sx, p1.sy);
      this.bgGfx.lineStyle(Math.max(1.2, 2.8 * p0.k), 0xffe066, 0.85);
      this.bgGfx.lineBetween(p0.sx, p0.sy, p1.sx, p1.sy);
    }

    // 2f. Multi-Layered Glowing Neon Side Guardrails (Outer aura + Cyan core + White hot specular)
    const railCol = boostActive ? 0xfacc15 : 0x38bdf8;
    const railOuter = boostActive ? 0xf59e0b : 0x0284c7;
    for (const [fPt, nPt] of [
      [pFarL, pNearL],
      [pFarR, pNearR],
    ] as const) {
      this.bgGfx.lineStyle(11, railOuter, 0.28);
      this.bgGfx.lineBetween(fPt.sx, fPt.sy, nPt.sx, nPt.sy);
      this.bgGfx.lineStyle(4, railCol, 0.96);
      this.bgGfx.lineBetween(fPt.sx, fPt.sy, nPt.sx, nPt.sy);
      this.bgGfx.lineStyle(1.5, 0xf0f9ff, 0.88);
      this.bgGfx.lineBetween(fPt.sx, fPt.sy, nPt.sx, nPt.sy);
    }

    // 2g. Glowing Checkered Finish Line Strip behind Boss
    if (s.finishY - camY < farDz && s.finishY - camY > nearDz) {
      const fL = this.projectPoint(-LANE_HALF_W, s.finishY, camY, shakeX, shakeY);
      const fR = this.projectPoint(LANE_HALF_W, s.finishY, camY, shakeX, shakeY);
      const cols = 10;
      const bandDepth = 16 * fL.k;
      for (let c = 0; c < cols; c++) {
        const t0 = c / cols;
        const t1 = (c + 1) / cols;
        const x0 = fL.sx + (fR.sx - fL.sx) * t0;
        const x1 = fL.sx + (fR.sx - fL.sx) * t1;
        this.bgGfx.fillStyle(c % 2 === 0 ? 0xffe066 : 0x0f172a, 0.92);
        this.bgGfx.fillRect(x0, fL.sy - bandDepth * 0.5, x1 - x0 + 0.5, bandDepth);
      }
    }

    // =========================================================================
    // 3. HOLOGRAPHIC 3D SHOOTABLE ARITHMETIC GATES (sorted far -> near)
    // =========================================================================
    const visibleGates = s.gates
      .filter((g) => !g.triggered && g.y - camY < farDz && g.y - camY > -110)
      .sort((a, b) => b.y - a.y);

    for (const gate of visibleGates) {
      this.drawGate(gate, camY, shakeX, shakeY, putLabel);
    }

    // Gate hit energy ripples
    for (const rip of this.gateRipples) {
      const t = rip.age / rip.life;
      this.worldGfx.lineStyle(2.5 * (1 - t), rip.color, (1 - t) * 0.85);
      this.worldGfx.strokeCircle(rip.x, rip.y, 10 + t * 44);
    }

    // =========================================================================
    // 4. EXPLOSIVE RED BARRELS & GOLDEN WEAPON SUPPLY CRATES
    // =========================================================================
    for (const barrel of s.barrels) {
      if (barrel.exploded) continue;
      if (barrel.y - camY > farDz || barrel.y - camY < -100) continue;
      this.drawBarrel(barrel, camY, shakeX, shakeY, allocPropSprite, allocGlow, putLabel);
    }

    for (const crate of s.crates) {
      if (crate.opened) continue;
      if (crate.y - camY > farDz || crate.y - camY < -100) continue;
      this.drawCrate(crate, camY, shakeX, shakeY, allocPropSprite, allocGlow, putLabel);
    }

    // =========================================================================
    // 5. ANIMATED ENEMY FORMATIONS & GIANT CYBER-TITAN BOSS MECH
    // =========================================================================
    let bossVisible = false;
    const sortedBars = s.barricades
      .filter((b) => !b.defeated && b.y - camY < farDz + 60 && b.y - camY > -120)
      .sort((a, b) => b.y - a.y);

    for (const bar of sortedBars) {
      const interp = pose.barricades.get(bar.id);
      const bx = interp?.x ?? bar.x;
      const by = interp?.y ?? bar.y;
      if (bar.isBoss) {
        bossVisible = true;
        this.drawBossTitan(bar, bx, by, camY, shakeX, shakeY, pose.playerX, allocGlow, putLabel);
      } else {
        this.drawEnemyFormation(bar, bx, by, camY, shakeX, shakeY, allocEnemySprite, putLabel);
      }
    }
    if (!bossVisible) {
      this.bossChassis.setVisible(false);
      this.bossArmL.setVisible(false);
      this.bossArmR.setVisible(false);
    }

    // =========================================================================
    // 6. HIGH-ENERGY PLASMA BOLTS & BOSS SALVO ORBS
    // =========================================================================
    for (const b of s.bolts) {
      const interp = pose.bolts.get(b.id);
      const pt = this.projectPoint(interp?.x ?? b.x, interp?.y ?? b.y, camY, shakeX, shakeY);
      if (pt.sy < horizonY - 24 || pt.sy > cam.height + 24) continue;
      const texKey = b.boosted
        ? "fx-bolt-gold"
        : b.tier >= 3
          ? "fx-bolt-pierce"
          : b.tier >= 2
            ? "fx-bolt-plasma"
            : b.tier === 1
              ? "fx-bolt-gold"
              : "fx-bolt-cyan";
      const rot = Math.atan2(b.vx, b.vy) * 0.45;
      allocBoltSprite(texKey, pt.sx, pt.sy, pt.k * 0.72, pt.k * (b.boosted ? 1.05 : 0.85), rot, 13);
    }

    for (const salvo of s.bossSalvos) {
      const interp = pose.salvos.get(salvo.id);
      const pt = this.projectPoint(interp?.x ?? salvo.x, interp?.y ?? salvo.y, camY, shakeX, shakeY);
      if (pt.sy < horizonY - 24 || pt.sy > cam.height + 40) continue;
      allocGlow(pt.sx, pt.sy, 1.05 * pt.k, 0xff3b5c, 0.82, 13);
      this.fxGfx.fillStyle(0xff4d6d, 1);
      this.fxGfx.fillCircle(pt.sx, pt.sy, 10 * pt.k);
      this.fxGfx.fillStyle(0xfef08a, 0.96);
      this.fxGfx.fillCircle(pt.sx, pt.sy, 5.5 * pt.k);
      this.fxGfx.lineStyle(2, 0xffffff, 0.85);
      this.fxGfx.strokeCircle(pt.sx, pt.sy, (11 + pulse * 1.5) * pt.k);
    }

    // =========================================================================
    // 7. HERO ARMORED TROOPER SPRING-SWARM PHALANX & GLOWING SQUAD BADGE
    // =========================================================================
    const pPt = this.projectPoint(pose.playerX, pose.playerY, camY, shakeX, shakeY);
    const ringRadius = (34 + Math.min(20, s.squad * 0.45) + pulse * 1.8) * baseScale;
    const auraCol = boostActive ? 0xfacc15 : s.weaponTier >= 2 ? 0xa855f7 : 0x38bdf8;

    // Ground holographic tactical formation ring
    this.worldGfx.fillStyle(auraCol, boostActive ? 0.24 : 0.13);
    this.worldGfx.fillEllipse(pPt.sx, pPt.sy + 10, ringRadius * 2.15, ringRadius * 1.32);
    this.worldGfx.lineStyle(2.4, boostActive ? 0xfef08a : 0x7dd3fc, boostActive ? 0.94 : 0.62);
    this.worldGfx.strokeEllipse(pPt.sx, pPt.sy + 10, ringRadius * 2.15, ringRadius * 1.32);

    const shownTroopers = Math.min(MAX_VISIBLE_TROOPERS, s.squad);
    const visualTier = Math.min(2, s.weaponTier);
    const runSpeedHz = s.phase === "playing" ? (boostActive ? 16 : 11.5) : 3.2;

    for (let i = 0; i < this.trooperPool.length; i++) {
      const slot = this.trooperPool[i]!;
      if (i >= shownTroopers) {
        slot.sprite.setVisible(false);
        continue;
      }
      const tx = pPt.sx + slot.ox * baseScale;
      const ty = pPt.sy + slot.oy * baseScale + slot.recoil;
      const frame = ((Math.floor(this.renderTime * runSpeedHz + slot.phaseOffset) % 4) + 4) % 4;
      const key = `trooper-t${visualTier}-f${frame}`;
      const sizeScale = (s.squad > 24 ? 0.52 : 0.60) * baseScale * slot.spawnScale;

      slot.sprite
        .setTexture(key)
        .setPosition(tx, ty)
        .setScale(sizeScale)
        .setRotation(this.smoothLean)
        .setDepth(11 + Math.max(0, Math.min(3, (ty - (pPt.sy - 60)) * 0.02)))
        .setVisible(true);

      // Crisp muzzle flash glows on front vanguard troopers when firing!
      if (this.muzzleFlashAlpha > 0.15 && i < Math.min(6, shownTroopers)) {
        const mfColor = boostActive ? 0xfef08a : s.weaponTier >= 2 ? 0xe879f9 : 0x7dd3fc;
        allocGlow(tx + (visualTier === 0 ? 5 : 0), ty - 18 * baseScale, 0.45 * baseScale, mfColor, this.muzzleFlashAlpha * 0.85, 14);
      }
    }

    // Glowing Squad Count Pill Badge floating crisply above vanguard
    const badgeY = pPt.sy - 48 * baseScale;
    const badgeScale = 1 + this.badgePop * 0.24;
    const badgeW = (s.squad >= 100 ? 64 : s.squad >= 10 ? 54 : 44) * badgeScale;
    const badgeH = 26 * badgeScale;
    this.uiGfx.fillStyle(0x06152d, 0.9);
    this.uiGfx.fillRoundedRect(pPt.sx - badgeW * 0.5, badgeY - badgeH * 0.5, badgeW, badgeH, 13);
    this.uiGfx.lineStyle(2.4, boostActive ? 0xfacc15 : 0x38bdf8, 0.98);
    this.uiGfx.strokeRoundedRect(pPt.sx - badgeW * 0.5, badgeY - badgeH * 0.5, badgeW, badgeH, 13);
    this.squadBadge
      .setPosition(pPt.sx, badgeY)
      .setText(String(s.squad))
      .setColor(boostActive ? "#FEF08A" : "#FFFFFF")
      .setScale(badgeScale)
      .setVisible(s.squad > 0);

    if (this.selectedObjectId === "hero-squad") {
      this.uiGfx.lineStyle(2.8, 0xffe066, 1);
      this.uiGfx.strokeCircle(pPt.sx, pPt.sy, 48 * baseScale);
    }

    // =========================================================================
    // 8. 120HZ PARTICLES, EXPLOSIONS, GLASS SHARDS & DAMAGE VIGNETTE
    // =========================================================================
    for (const p of this.particles) {
      if (!p.active) continue;
      const t = Math.min(1, p.age / Math.max(0.001, p.life));
      const a = (1 - t) * p.alpha;
      if (a <= 0.02) continue;

      if (p.kind === "ring") {
        const r = Math.max(4, p.size * (0.2 + 0.8 * t));
        this.fxGfx.lineStyle(Math.max(1.2, 4.2 * (1 - t)), p.color, a);
        this.fxGfx.strokeCircle(p.x, p.y, r);
      } else if (p.kind === "fire") {
        const r = Math.max(1.5, p.size * (0.55 + 0.65 * Math.sin(t * Math.PI)));
        this.fxGfx.fillStyle(p.color, a * 0.86);
        this.fxGfx.fillCircle(p.x, p.y, r);
      } else if (p.kind === "shard" || p.kind === "confetti") {
        const sLen = p.size * (1 - t * 0.35);
        const ca = Math.cos(p.angle);
        const sa = Math.sin(p.angle);
        this.fxGfx.fillStyle(p.color, a);
        this.fxGfx.beginPath();
        this.fxGfx.moveTo(p.x + ca * sLen, p.y + sa * sLen);
        this.fxGfx.lineTo(p.x - sa * sLen * 0.55, p.y + ca * sLen * 0.55);
        this.fxGfx.lineTo(p.x - ca * sLen, p.y - sa * sLen);
        this.fxGfx.lineTo(p.x + sa * sLen * 0.55, p.y - ca * sLen * 0.55);
        this.fxGfx.closePath();
        this.fxGfx.fillPath();
      } else {
        const r = Math.max(1.2, p.size * (1 - t * 0.5));
        this.fxGfx.lineStyle(Math.max(1.2, r * 1.05), p.color, a * 0.85);
        this.fxGfx.lineBetween(p.x, p.y, p.x - p.vx * 0.022, p.y - p.vy * 0.022);
        this.fxGfx.fillStyle(0xffffff, a * 0.9);
        this.fxGfx.fillCircle(p.x, p.y, r * 0.55);
      }
    }

    // Subtle crimson edge damage vignette on squad loss
    if (this.damageVignette > 0.01) {
      const edge = 28;
      this.fxGfx.fillStyle(0xff2e4d, this.damageVignette * 0.55);
      this.fxGfx.fillRect(0, 0, cam.width, edge);
      this.fxGfx.fillRect(0, cam.height - edge, cam.width, edge);
      this.fxGfx.fillRect(0, edge, edge, cam.height - edge * 2);
      this.fxGfx.fillRect(cam.width - edge, edge, edge, cam.height - edge * 2);
    }
  }

  private drawGate(
    gate: MathGate,
    camY: number,
    shakeX: number,
    shakeY: number,
    putLabel: (x: number, y: number, text: string, color?: string, fontSize?: string, depth?: number, strokeColor?: string) => Phaser.GameObjects.Text,
  ): void {
    const { x, y, w, h, k } = this.gateScreenRect(gate, camY, shakeX, shakeY);
    const cam = this.cameras.main;
    if (y + h < -20 || y > cam.height + 20) return;

    const positive = isGatePositive(gate);
    const isWeapon = gate.category === "weapon";
    const isMult = gate.op === "*";
    const mainCol = isWeapon
      ? 0xf59e0b
      : isMult
        ? 0x0ea5e9
        : positive
          ? 0x10b981
          : 0xef4444;
    const brightCol = isWeapon
      ? 0xfef08a
      : isMult
        ? 0x7dd3fc
        : positive
          ? 0x6ee7b7
          : 0xfda4af;
    const flash = gate.hitFlashTicks > 0;

    // 1. Soft drop shadow on asphalt deck
    this.worldGfx.fillStyle(0x030816, 0.45);
    this.worldGfx.fillRoundedRect(x + 2, y + h - 4, w - 4, 10 * k, 4);

    // 2. Translucent Holographic Glass Field
    this.worldGfx.fillStyle(flash ? 0xffffff : mainCol, flash ? 0.52 : 0.34);
    this.worldGfx.fillRoundedRect(x, y, w, h, 8 * k);

    // Upper specular glass sheen
    this.worldGfx.fillStyle(brightCol, 0.24);
    this.worldGfx.fillRoundedRect(x + 5, y + 5, w - 10, h * 0.38, 5 * k);

    // Subtle animated scanline shimmer across glass
    const scanPhase = ((this.renderTime * 1.4) % 1);
    const scanY = y + 6 + scanPhase * (h - 14);
    this.worldGfx.fillStyle(0xffffff, 0.2);
    this.worldGfx.fillRect(x + 5, scanY, w - 10, Math.max(1.5, 3 * k));

    // Top & bottom glowing plasma emitter headers
    this.worldGfx.fillStyle(0x0f172a, 0.94);
    this.worldGfx.fillRoundedRect(x - 2, y - 5 * k, w + 4, 10 * k, 4 * k);
    this.worldGfx.fillStyle(flash ? 0xffffff : brightCol, 0.95);
    this.worldGfx.fillRect(x + 6, y - 2 * k, w - 12, Math.max(2, 4 * k));
    this.worldGfx.fillStyle(mainCol, 0.92);
    this.worldGfx.fillRect(x + 5, y + h - 4 * k, w - 10, Math.max(2, 4 * k));

    // 3D Metallic Side Emitter Pillars + Glowing Plasma Orbs
    const postW = Math.max(6, 10 * k);
    for (const px of [x - postW * 0.5, x + w - postW * 0.5] as const) {
      this.worldGfx.fillStyle(0x1e293b, 1);
      this.worldGfx.fillRoundedRect(px, y - 7 * k, postW, h + 11 * k, 3 * k);
      this.worldGfx.fillStyle(0x475569, 0.85);
      this.worldGfx.fillRect(px + 2, y - 4 * k, Math.max(1.5, postW * 0.32), h + 4 * k);
      this.worldGfx.fillStyle(brightCol, 0.98);
      this.worldGfx.fillCircle(px + postW * 0.5, y - 7 * k, Math.max(2.5, 4.5 * k));
    }

    // Shoot-to-charge progress strip at bottom of shootable gates!
    if (gate.shootable && gate.charge > 0) {
      const ratio = Math.max(0.06, Math.min(1, gate.charge / Math.max(1, gate.chargeThreshold)));
      this.worldGfx.fillStyle(0x091124, 0.85);
      this.worldGfx.fillRoundedRect(x + 10, y + h - 10 * k, w - 20, Math.max(3, 5 * k), 2);
      this.worldGfx.fillStyle(positive ? 0xfef08a : 0x38bdf8, 0.98);
      this.worldGfx.fillRoundedRect(x + 10, y + h - 10 * k, (w - 20) * ratio, Math.max(3, 5 * k), 2);
    }

    // Crisp outer luminous border
    const borderCol = this.selectedObjectId === gate.id ? 0xffe066 : flash ? 0xffffff : brightCol;
    this.worldGfx.lineStyle(Math.max(1.8, 2.8 * k), borderCol, 0.96);
    this.worldGfx.strokeRoundedRect(x, y, w, h, 8 * k);

    // Giant ultra-readable gate value text
    const display = formatGateDisplay(gate);
    const fontPx = Math.round(Math.max(14, (isWeapon ? 18 : 26) * k));
    putLabel(
      x + w * 0.5,
      y + h * 0.48,
      display,
      isWeapon ? "#FEF08A" : "#FFFFFF",
      `${fontPx}px`,
      14,
      positive ? "#062c22" : "#3a0714",
    );
  }

  private drawBarrel(
    barrel: ExplosiveBarrel,
    camY: number,
    shakeX: number,
    shakeY: number,
    allocPropSprite: (key: string, x: number, y: number, scale: number, depth: number) => Phaser.GameObjects.Image,
    allocGlow: (x: number, y: number, scale: number, tint: number, alpha: number, depth: number) => Phaser.GameObjects.Image,
    putLabel: (x: number, y: number, text: string, color?: string, fontSize?: string, depth?: number, strokeColor?: string) => Phaser.GameObjects.Text,
  ): void {
    const pt = this.projectPoint(barrel.x, barrel.y, camY, shakeX, shakeY);
    const scale = 0.72 * this.baseScale() * pt.k * (barrel.hitFlashTicks > 0 ? 1.1 : 1);
    const key = barrel.hitFlashTicks > 0 ? "barrel-hit" : "barrel-red";
    allocPropSprite(key, pt.sx, pt.sy - 8 * pt.k, scale, 7 + pt.k * 2);

    // Flickering live fuse spark glow on top of barrel!
    const flicker = 0.65 + Math.sin(this.renderTime * 28 + barrel.x) * 0.35;
    allocGlow(pt.sx, pt.sy - 33 * this.baseScale() * pt.k, 0.34 * pt.k * flicker, 0xfb923c, 0.9, 13);

    // Compact bold HP pill below/over barrel
    const pillW = 34 * pt.k;
    const pillH = 19 * pt.k;
    this.uiGfx.fillStyle(0x450a0a, 0.94);
    this.uiGfx.fillRoundedRect(pt.sx - pillW * 0.5, pt.sy + 14 * pt.k - pillH * 0.5, pillW, pillH, 6);
    this.uiGfx.lineStyle(1.6, 0xfacc15, 0.95);
    this.uiGfx.strokeRoundedRect(pt.sx - pillW * 0.5, pt.sy + 14 * pt.k - pillH * 0.5, pillW, pillH, 6);
    putLabel(pt.sx, pt.sy + 14 * pt.k, String(barrel.hp), "#FEF08A", `${Math.round(Math.max(12, 14 * pt.k))}px`, 20, "#2b0505");

    if (this.selectedObjectId === barrel.id) {
      this.uiGfx.lineStyle(2.5, 0xffe066, 1);
      this.uiGfx.strokeCircle(pt.sx, pt.sy - 6 * pt.k, 28 * pt.k);
    }
  }

  private drawCrate(
    crate: WeaponCrate,
    camY: number,
    shakeX: number,
    shakeY: number,
    allocPropSprite: (key: string, x: number, y: number, scale: number, depth: number) => Phaser.GameObjects.Image,
    allocGlow: (x: number, y: number, scale: number, tint: number, alpha: number, depth: number) => Phaser.GameObjects.Image,
    putLabel: (x: number, y: number, text: string, color?: string, fontSize?: string, depth?: number, strokeColor?: string) => Phaser.GameObjects.Text,
  ): void {
    const pt = this.projectPoint(crate.x, crate.y, camY, shakeX, shakeY);
    const bob = this.sim.tuning.reducedMotion ? 0 : Math.sin(this.renderTime * 5.2 + crate.y) * 3.5 * pt.k;
    const scale = 0.72 * this.baseScale() * pt.k * (crate.hitFlashTicks > 0 ? 1.12 : 1);
    const key = crate.hitFlashTicks > 0 ? "crate-hit" : "crate-gold";
    allocGlow(pt.sx, pt.sy - 8 * pt.k + bob, 0.95 * pt.k, 0xfacc15, 0.42, 6);
    allocPropSprite(key, pt.sx, pt.sy - 8 * pt.k + bob, scale, 7 + pt.k * 2);

    const pillW = 50 * pt.k;
    const pillH = 19 * pt.k;
    this.uiGfx.fillStyle(0x1e1b4b, 0.94);
    this.uiGfx.fillRoundedRect(pt.sx - pillW * 0.5, pt.sy + 18 * pt.k - pillH * 0.5, pillW, pillH, 7);
    this.uiGfx.lineStyle(1.6, 0xfacc15, 0.95);
    this.uiGfx.strokeRoundedRect(pt.sx - pillW * 0.5, pt.sy + 18 * pt.k - pillH * 0.5, pillW, pillH, 7);
    putLabel(pt.sx, pt.sy + 18 * pt.k, `⚡${crate.hp}`, "#FEF08A", `${Math.round(Math.max(12, 13 * pt.k))}px`, 20, "#0f172a");
  }

  private drawEnemyFormation(
    bar: EnemyBarricade,
    wx: number,
    wy: number,
    camY: number,
    shakeX: number,
    shakeY: number,
    allocEnemySprite: (key: string, x: number, y: number, scale: number, depth: number) => Phaser.GameObjects.Image,
    putLabel: (x: number, y: number, text: string, color?: string, fontSize?: string, depth?: number, strokeColor?: string) => Phaser.GameObjects.Text,
  ): void {
    const pt = this.projectPoint(wx, wy, camY, shakeX, shakeY);
    const baseScale = this.baseScale();
    const hpRatio = Math.max(0, Math.min(1, bar.hp / Math.max(1, bar.maxHp)));
    const flash = bar.hitFlashTicks > 0;
    const frame = ((Math.floor(this.renderTime * 5.6 + Math.abs(bar.homeX) * 0.1) % 2) + 2) % 2;

    // Ground crimson hazard aura beneath enemy squad
    const auraW = (bar.kind === "heavy_mech" ? 96 : 92) * baseScale * pt.k;
    this.worldGfx.fillStyle(0xe11d48, 0.2);
    this.worldGfx.fillEllipse(pt.sx, pt.sy + 6 * pt.k, auraW, 34 * pt.k);
    this.worldGfx.lineStyle(1.6, 0xfb7185, 0.55);
    this.worldGfx.strokeEllipse(pt.sx, pt.sy + 6 * pt.k, auraW, 34 * pt.k);

    if (bar.kind === "heavy_mech") {
      // 1 Heavy Juggernaut + 2 flanking crimson grunts!
      const mechKey = flash ? "enemy-mech-hit" : `enemy-mech-f${frame}`;
      const flankKey = flash ? "enemy-grunt-hit" : `enemy-grunt-f${(frame + 1) % 2}`;
      const mechScale = 0.76 * baseScale * pt.k * (flash ? 1.07 : 1);
      allocEnemySprite(mechKey, pt.sx, pt.sy - 8 * pt.k, mechScale, 8 + pt.k * 2);
      if (hpRatio > 0.3) {
        allocEnemySprite(flankKey, pt.sx - 30 * baseScale * pt.k, pt.sy + 4 * pt.k, 0.52 * baseScale * pt.k, 8.2 + pt.k * 2);
      }
      if (hpRatio > 0.6) {
        allocEnemySprite(flankKey, pt.sx + 30 * baseScale * pt.k, pt.sy + 4 * pt.k, 0.52 * baseScale * pt.k, 8.2 + pt.k * 2);
      }
    } else {
      // Dynamic multi-unit enemy trooper/shield phalanx proportional to remaining HP!
      const maxUnits = bar.kind === "shield_wall" ? 5 : 6;
      const units = Math.max(1, Math.ceil(hpRatio * maxUnits));
      const variant = bar.kind === "shield_wall" ? "shield" : "grunt";
      const spriteKey = flash ? `enemy-${variant}-hit` : `enemy-${variant}-f${frame}`;
      const offsets: ReadonlyArray<readonly [number, number]> = [
        [0, 6],
        [-24, 4],
        [24, 4],
        [-13, -10],
        [13, -10],
        [0, -16],
      ];
      for (let i = units - 1; i >= 0; i--) {
        const [ox, oy] = offsets[i]!;
        const uScale = 0.56 * baseScale * pt.k * (flash ? 1.06 : 1);
        allocEnemySprite(
          spriteKey,
          pt.sx + ox * baseScale * pt.k,
          pt.sy + oy * pt.k - 4 * pt.k,
          uScale,
          7.6 + pt.k * 2 + (oy + 20) * 0.01,
        );
      }
    }

    // Crisp floating HP bar + bold count badge
    const barW = 74 * baseScale * pt.k;
    const barY = pt.sy - 36 * baseScale * pt.k;
    this.uiGfx.fillStyle(0x1f0714, 0.94);
    this.uiGfx.fillRoundedRect(pt.sx - barW * 0.5, barY - 9 * pt.k, barW, 18 * pt.k, 6 * pt.k);
    this.uiGfx.fillStyle(0xf43f5e, 0.96);
    this.uiGfx.fillRoundedRect(pt.sx - barW * 0.5 + 2, barY - 7 * pt.k, (barW - 4) * hpRatio, 14 * pt.k, 5 * pt.k);
    this.uiGfx.lineStyle(1.5, this.selectedObjectId === bar.id ? 0xffe066 : 0xfda4af, 0.95);
    this.uiGfx.strokeRoundedRect(pt.sx - barW * 0.5, barY - 9 * pt.k, barW, 18 * pt.k, 6 * pt.k);
    putLabel(pt.sx, barY, String(bar.hp), "#FFFFFF", `${Math.round(Math.max(12, 14 * pt.k))}px`, 20, "#2b0510");
  }

  private drawBossTitan(
    boss: EnemyBarricade,
    wx: number,
    wy: number,
    camY: number,
    shakeX: number,
    shakeY: number,
    playerX: number,
    allocGlow: (x: number, y: number, scale: number, tint: number, alpha: number, depth: number) => Phaser.GameObjects.Image,
    putLabel: (x: number, y: number, text: string, color?: string, fontSize?: string, depth?: number, strokeColor?: string) => Phaser.GameObjects.Text,
  ): void {
    const pt = this.projectPoint(wx, wy, camY, shakeX, shakeY);
    const baseScale = this.baseScale();
    const scale = 0.96 * baseScale * pt.k;
    const hover = this.sim.tuning.reducedMotion ? 0 : Math.sin(this.renderTime * 3.8) * 4 * pt.k;
    const flash = boss.hitFlashTicks > 0 && Math.floor(this.renderTime * 18) % 3 === 0;
    const hpRatio = Math.max(0, Math.min(1, boss.hp / Math.max(1, boss.maxHp)));

    const bx = pt.sx;
    const by = pt.sy - 26 * scale + hover;

    // Boss under-arena fiery danger glow
    allocGlow(bx, by + 24 * scale, 2.8 * scale, boss.enraged ? 0xff2e4d : 0xf97316, boss.enraged ? 0.52 : 0.36, 5);

    // Main Chassis & Independently Recoiling Twin Arm Cannons
    this.bossChassis
      .setTexture(flash ? "boss-chassis-hit" : "boss-chassis")
      .setPosition(bx, by)
      .setScale(scale * (flash ? 1.03 : 1))
      .setVisible(true);

    const armOffsetX = 96 * scale;
    const armOffsetY = 10 * scale;
    this.bossArmL
      .setTexture(flash ? "boss-arm-l-hit" : "boss-arm-l")
      .setPosition(bx - armOffsetX, by + armOffsetY - this.bossRecoilL * 14 * scale)
      .setScale(scale)
      .setVisible(true);
    this.bossArmR
      .setTexture(flash ? "boss-arm-r-hit" : "boss-arm-r")
      .setPosition(bx + armOffsetX, by + armOffsetY - this.bossRecoilR * 14 * scale)
      .setScale(scale)
      .setVisible(true);

    // Live Player-Tracking Glowing Plasma Core Eye!
    const eyeCx = bx;
    const eyeCy = by + 2 * scale;
    const lookX = Math.max(-7, Math.min(7, (playerX / LANE_HALF_W) * 8)) * scale;
    const eyePulse = 1 + Math.sin(this.renderTime * (boss.enraged ? 14 : 6)) * 0.14;
    allocGlow(eyeCx + lookX, eyeCy, 1.15 * scale * eyePulse, boss.enraged ? 0xff2e4d : 0xfacc15, 0.85, 11);
    this.fxGfx.fillStyle(boss.enraged ? 0xff2e4d : 0xf97316, 1);
    this.fxGfx.fillCircle(eyeCx + lookX, eyeCy, 11.5 * scale * eyePulse);
    this.fxGfx.fillStyle(0xfef08a, 1);
    this.fxGfx.fillCircle(eyeCx + lookX, eyeCy, 6.2 * scale);
    this.fxGfx.fillStyle(0xffffff, 0.98);
    this.fxGfx.fillCircle(eyeCx + lookX - 2 * scale, eyeCy - 2 * scale, 2.5 * scale);

    // Phase 1 Rotating Hexagonal Energy Shield Ring!
    if (!boss.shieldBroken) {
      const shieldR = 114 * scale;
      const rot = this.renderTime * 0.9;
      this.worldGfx.lineStyle(3.2 * pt.k, 0x38bdf8, 0.78);
      this.worldGfx.beginPath();
      for (let i = 0; i <= 6; i++) {
        const a = rot + (i * Math.PI) / 3;
        const hx = bx + Math.cos(a) * shieldR;
        const hy = by + Math.sin(a) * shieldR * 0.62;
        if (i === 0) this.worldGfx.moveTo(hx, hy);
        else this.worldGfx.lineTo(hx, hy);
      }
      this.worldGfx.strokePath();
      this.worldGfx.fillStyle(0x38bdf8, 0.1);
      this.worldGfx.fillEllipse(bx, by, shieldR * 2, shieldR * 1.24);
    }

    // High-Craft Segmented Boss HP Bar Floating Cleanly Overhead (clamped below top HUD!)
    const barW = Math.min(this.cameras.main.width - 48, 232 * baseScale * Math.max(0.76, pt.k));
    const barH = 18 * Math.max(0.8, pt.k);
    const barX = bx - barW * 0.5;
    const barY = Math.max(92, by - 94 * scale);
    this.uiGfx.fillStyle(0x090d1f, 0.94);
    this.uiGfx.fillRoundedRect(barX - 4, barY - 4, barW + 8, barH + 8, 8);
    this.uiGfx.fillStyle(boss.enraged ? 0xff2e4d : 0xef4444, 0.96);
    this.uiGfx.fillRoundedRect(barX, barY, barW * hpRatio, barH, 5);
    // Shield indicator bar overlay during Phase 1
    if (!boss.shieldBroken) {
      this.uiGfx.fillStyle(0x38bdf8, 0.45);
      this.uiGfx.fillRoundedRect(barX, barY, barW * hpRatio, barH * 0.38, 4);
    }
    // Crisp segment ticks
    this.uiGfx.lineStyle(1.4, 0x090d1f, 0.72);
    for (let seg = 1; seg < 5; seg++) {
      const sx = barX + (barW * seg) / 5;
      this.uiGfx.lineBetween(sx, barY, sx, barY + barH);
    }
    this.uiGfx.lineStyle(2, this.selectedObjectId === boss.id ? 0xffe066 : boss.enraged ? 0xfacc15 : 0xfda4af, 0.96);
    this.uiGfx.strokeRoundedRect(barX - 4, barY - 4, barW + 8, barH + 8, 8);

    const statusTag = boss.enraged ? "CYBER TITAN · ENRAGED!" : "CYBER TITAN · SHIELD";
    putLabel(bx, barY - 12 * Math.max(0.8, pt.k), statusTag, boss.enraged ? "#FEF08A" : "#7DD3FC", `${Math.round(Math.max(11, 13 * pt.k))}px`, 20, "#140410");
    putLabel(bx, barY + barH * 0.5, `${boss.hp} / ${boss.maxHp}`, "#FFFFFF", `${Math.round(Math.max(12, 13 * pt.k))}px`, 20, "#140410");
  }

  private nextParticle(): Particle {
    const slot = this.particles[this.particleCursor]!;
    this.particleCursor = (this.particleCursor + 1) % this.particles.length;
    return slot;
  }

  private spawnRing(x: number, y: number, maxR: number, color: number, life = 0.34): void {
    const p = this.nextParticle();
    p.active = true;
    p.kind = "ring";
    p.x = x;
    p.y = y;
    p.vx = 0;
    p.vy = 0;
    p.size = maxR;
    p.angle = 0;
    p.vAngle = 0;
    p.age = 0;
    p.life = life;
    p.color = color;
    p.alpha = 0.92;
    p.gravity = 0;
    p.drag = 1;
  }

  private spawnBurst(
    x: number,
    y: number,
    count: number,
    colors: readonly number[],
    kind: Particle["kind"],
    minSpd: number,
    maxSpd: number,
    life: number,
  ): void {
    if (this.sim.tuning.reducedMotion) return;
    for (let i = 0; i < count; i++) {
      const p = this.nextParticle();
      const ang = (i / Math.max(1, count)) * Math.PI * 2 + (Math.random() - 0.5) * 0.45;
      const spd = minSpd + Math.random() * (maxSpd - minSpd);
      p.active = true;
      p.kind = kind;
      p.x = x;
      p.y = y;
      p.vx = Math.cos(ang) * spd;
      p.vy = Math.sin(ang) * spd - (kind === "confetti" ? 130 : 25);
      p.size = kind === "fire" ? 7 + Math.random() * 11 : kind === "shard" ? 5 + Math.random() * 6 : 2.5 + Math.random() * 3.5;
      p.angle = Math.random() * Math.PI * 2;
      p.vAngle = (Math.random() - 0.5) * 14;
      p.age = 0;
      p.life = life * (0.72 + Math.random() * 0.48);
      p.color = colors[i % colors.length]!;
      p.alpha = 1;
      p.gravity = kind === "confetti" ? 420 : kind === "shard" ? 260 : kind === "fire" ? -60 : 120;
      p.drag = kind === "fire" ? 0.9 : 0.93;
    }
  }

  private spawnCallout(x: number, y: number, text: string, color: string, baseScale = 1): void {
    // Keep at most 3 crisp non-overlapping combat callouts on screen at once
    const activeCallouts = this.callouts.filter((c) => c.active);
    let slot: FloatingCallout | undefined;
    if (activeCallouts.length >= 3) {
      activeCallouts.sort((a, b) => b.age - a.age);
      slot = activeCallouts[0];
    } else {
      slot = this.callouts.find((c) => !c.active);
    }
    if (!slot) {
      const node = this.add
        .text(x, y, text, {
          fontFamily: "-apple-system, BlinkMacSystemFont, 'SF Pro Display', 'PingFang SC', sans-serif",
          fontSize: "20px",
          fontStyle: "900",
          color,
          stroke: "#071124",
          strokeThickness: 5,
        })
        .setOrigin(0.5)
        .setDepth(24);
      slot = { active: false, node, x, y, vy: -76, age: 0, life: 0.85, baseScale };
      this.callouts.push(slot);
    }
    // Offset vertically if another active callout is very close
    let targetY = y;
    for (const other of activeCallouts) {
      if (other !== slot && Math.abs(other.x - x) < 110 && Math.abs(other.y - targetY) < 28) {
        targetY -= 30;
      }
    }
    slot.active = true;
    slot.x = Math.max(64, Math.min(this.cameras.main.width - 64, x));
    slot.y = Math.max(96, targetY);
    slot.vy = -78;
    slot.age = 0;
    slot.life = 0.82;
    slot.baseScale = baseScale;
    slot.node.setText(text).setColor(color).setPosition(slot.x, slot.y).setAlpha(1).setVisible(true);
  }

  /**
   * Deterministic Stage Direct-Edit projection (always reads exact `sim.state`,
   * never camera shake or sub-tick remainder, preserving playtest replay determinism).
   */
  projectObjects(): ProjectedObject[] {
    const cam = this.cameras?.main;
    if (!cam || cam.width <= 0 || cam.height <= 0) return [];
    const s = this.sim.state;
    const camY = s.player.y;
    const baseScale = this.baseScale();

    const toBounds = (x: number, y: number, w: number, h: number) => {
      const left = Math.max(0, x);
      const top = Math.max(0, y);
      const right = Math.min(cam.width, x + w);
      const bottom = Math.min(cam.height, y + h);
      if (right <= left || bottom <= top) return undefined;
      return {
        x: left / cam.width,
        y: top / cam.height,
        w: (right - left) / cam.width,
        h: (bottom - top) / cam.height,
      };
    };

    const pPt = this.projectPoint(s.player.x, s.player.y, camY, 0, 0);
    const squadBounds = toBounds(pPt.sx - 44 * baseScale, pPt.sy - 36 * baseScale, 88 * baseScale, 72 * baseScale);
    const parentId = "scene-root";

    const sceneRoot: ProjectedObject = {
      sceneId: s.sceneId,
      objectId: parentId,
      kind: "scene",
      label: "Gate Rush",
      worldPos: { x: 0, y: 0 },
      visible: true,
      zIndex: 0,
      tuningKeys: ["forwardSpeed", "reducedMotion"],
      props: { cameraZoom: cam.zoom, weaponTier: s.weaponTier },
    };

    const out: ProjectedObject[] = [
      sceneRoot,
      {
        sceneId: s.sceneId,
        objectId: "hero-squad",
        label: "装甲军团",
        kind: "player",
        parentId,
        worldPos: { x: s.player.x, y: s.player.y },
        visible: s.squad > 0 && Boolean(squadBounds),
        zIndex: 12,
        assetSlotId: "hero-trooper",
        tuningKeys: ["startSquad", "strafeSpeed", "fireRate"],
        editableProps: [
          { key: "squad", label: "当前军团人数", type: "number", min: 1, max: 200, step: 1, group: "prop" },
          { key: "weaponTier", label: "武器等级", type: "number", min: 0, max: 3, step: 1, group: "prop" },
        ],
        props: { squad: s.squad, weaponTier: s.weaponTier, boostCharge: s.boostCharge },
        ...(s.squad > 0 && squadBounds ? { screenBounds: squadBounds } : {}),
      },
    ];

    for (const gate of s.gates) {
      if (gate.triggered || out.length >= 128) continue;
      const { x, y, w, h } = this.gateScreenRect(gate, camY, 0, 0);
      const screenBounds = toBounds(x, y, w, h);
      out.push({
        sceneId: s.sceneId,
        objectId: gate.id,
        label: `算术门 ${formatGateDisplay(gate)}`,
        kind: isGatePositive(gate) ? "prop" : "hazard",
        parentId,
        worldPos: { x: gate.side === "left" ? -74 : 74, y: gate.y },
        visible: Boolean(screenBounds),
        zIndex: 6,
        editableProps: [
          { key: "value", label: "门数值", type: "number", min: 1, max: 99, step: 1, group: "prop" },
          { key: "operation", label: "运算符", type: "string", options: ["+", "*", "-", "/"], group: "prop" },
        ],
        props: { side: gate.side, operation: gate.op, value: gate.val, shootable: gate.shootable },
        ...(screenBounds ? { screenBounds } : {}),
      });
    }

    for (const barrel of s.barrels) {
      if (barrel.exploded || out.length >= 128) continue;
      const pt = this.projectPoint(barrel.x, barrel.y, camY, 0, 0);
      const bw = 46 * baseScale * pt.k;
      const bh = 54 * baseScale * pt.k;
      const b = toBounds(pt.sx - bw * 0.5, pt.sy - bh * 0.65, bw, bh);
      out.push({
        sceneId: s.sceneId,
        objectId: barrel.id,
        label: "可引爆炸药桶",
        kind: "hazard",
        parentId,
        worldPos: { x: barrel.x, y: barrel.y },
        visible: Boolean(b),
        zIndex: 8,
        editableProps: [
          { key: "hp", label: "引爆血量", type: "number", min: 1, max: 100, step: 1, group: "prop" },
        ],
        props: { hp: barrel.hp, maxHp: barrel.maxHp, blastDamage: barrel.blastDamage },
        ...(b ? { screenBounds: b } : {}),
      });
    }

    for (const crate of s.crates) {
      if (crate.opened || out.length >= 128) continue;
      const pt = this.projectPoint(crate.x, crate.y, camY, 0, 0);
      const cw = 52 * baseScale * pt.k;
      const ch = 52 * baseScale * pt.k;
      const b = toBounds(pt.sx - cw * 0.5, pt.sy - ch * 0.65, cw, ch);
      out.push({
        sceneId: s.sceneId,
        objectId: crate.id,
        label: "武器补给箱",
        kind: "collectible",
        parentId,
        worldPos: { x: crate.x, y: crate.y },
        visible: Boolean(b),
        zIndex: 8,
        props: { hp: crate.hp, maxHp: crate.maxHp, targetTier: crate.targetTier },
        ...(b ? { screenBounds: b } : {}),
      });
    }

    for (const bar of s.barricades) {
      if (bar.defeated || out.length >= 128) continue;
      const pt = this.projectPoint(bar.x, bar.y, camY, 0, 0);
      const w = (bar.isBoss ? 240 : 100) * baseScale * pt.k;
      const h = (bar.isBoss ? 140 : 54) * baseScale * pt.k;
      const b = toBounds(pt.sx - w * 0.5, pt.sy - h * 0.65, w, h);
      out.push({
        sceneId: s.sceneId,
        objectId: bar.id,
        parentId,
        label: bar.isBoss ? "巨型机甲 Boss" : bar.kind === "heavy_mech" ? "重装机甲卫队" : bar.kind === "shield_wall" ? "盾牌防线" : "敌方突击队",
        kind: bar.isBoss ? "goal" : "hazard",
        worldPos: { x: bar.x, y: bar.y },
        visible: Boolean(b),
        zIndex: bar.isBoss ? 10 : 8,
        ...(bar.isBoss ? { tuningKeys: ["bossHp"] } : {}),
        editableProps: [
          { key: "hp", label: "当前血量", type: "number", min: 1, max: 500, step: 5, group: "prop" },
        ],
        props: { hp: bar.hp, maxHp: bar.maxHp, boss: bar.isBoss, kind: bar.kind },
        ...(b ? { screenBounds: b } : {}),
      });
    }

    return out;
  }
}
