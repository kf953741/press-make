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
import type { PixelDashSim, SimEvent, SimInput } from "./sim.js";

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
  kind: "spark" | "circle" | "ring";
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
      kind: "circle",
      x: 0,
      y: 0,
      vx: 0,
      vy: 0,
      radius: 2,
      ageSec: 0,
      lifetimeSec: 0.25,
      color: 0xffffff,
      alpha: 1,
      gravity: 160,
      drag: 0.92,
    }));
  }

  emitBurst(burst: ParticleBurstDescriptor | null, kind: "spark" | "circle" = "circle"): void {
    if (!burst || burst.particles.length === 0) return;
    for (const p of burst.particles) {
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
      } else if (slot.kind === "spark") {
        const r = Math.max(1.2, slot.radius * (1 - t * 0.55));
        gfx.fillStyle(slot.color, alpha);
        gfx.fillCircle(slot.x, slot.y, r);
        const tailX = slot.x - slot.vx * 0.02;
        const tailY = slot.y - slot.vy * 0.02;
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

const FOX_EDITABLE_PROPS: readonly StageEditablePropSpec[] = [
  { key: "scarfAccent", label: "围巾色调", type: "color" },
  { key: "trailGlow", label: "冲刺拖尾", type: "boolean" },
];

export class PixelDashScene extends Phaser.Scene {
  private farBgGfx!: Phaser.GameObjects.Graphics;
  private midBgGfx!: Phaser.GameObjects.Graphics;
  private gfx!: Phaser.GameObjects.Graphics;
  private fxGfx!: Phaser.GameObjects.Graphics;
  private heroSprite: Phaser.GameObjects.Image | null = null;
  private baseHeroScaleX = 1;
  private baseHeroScaleY = 1;
  private heroLoaded = false;
  private sceneReady = false;
  private selectedObjectId: string | null = null;
  private accumMs = 0;
  private readonly juice: Juice2D<SimInput>;
  private readonly particlePool = new PooledParticleSystem(160);
  private lastJuiceSnap: Juice2DStepSnapshot<SimInput> | null = null;
  private prevGrounded = true;
  private prevCollectedLanterns = new Set<string>();

  constructor(
    private readonly sim: PixelDashSim,
    private readonly readInput: () => SimInput,
    private readonly onEvents: (events: SimEvent[]) => void,
    private readonly heroUrl?: string,
  ) {
    super("PixelDashScene");
    this.juice = createJuice2D<SimInput>({
      reducedMotion: Boolean(sim.tuning.reducedMotion),
      shake: { maxOffsetX: 16, maxOffsetY: 14, maxAngleRad: 0.035, decayPerSec: 2.3 },
      squash: { stiffness: 310, damping: 16 },
      flashColor: "#ffffff",
    });
  }

  preload(): void {
    if (this.heroUrl) this.load.image("hero-fox", this.heroUrl);
  }

  create(): void {
    this.farBgGfx = this.add.graphics().setDepth(0).setScrollFactor(0);
    this.midBgGfx = this.add.graphics().setDepth(1).setScrollFactor(0);
    this.gfx = this.add.graphics().setDepth(3);
    this.fxGfx = this.add.graphics().setDepth(12);
    if (this.textures.exists("hero-fox")) {
      this.heroLoaded = true;
      this.heroSprite = this.add.image(90, 340, "hero-fox").setDisplaySize(44, 44).setDepth(5);
      this.baseHeroScaleX = this.heroSprite.scaleX;
      this.baseHeroScaleY = this.heroSprite.scaleY;
    }
    this.cameras.main.setBackgroundColor("#14182e");
    this.sceneReady = true;
  }

  isSceneReady(): boolean { return this.sceneReady; }
  isHeroTextureLoaded(): boolean { return this.heroLoaded; }
  setSelectedObjectId(id: string | null): void { this.selectedObjectId = id; }
  getJuice(): Juice2D<SimInput> { return this.juice; }
  getJuiceSnapshot(): Juice2DStepSnapshot<SimInput> | null { return this.lastJuiceSnap; }
  getParticleCount(): number { return this.particlePool.activeCount(); }

  handleJuiceEvents(events: SimEvent[]): void {
    const reduced = Boolean(this.sim.tuning.reducedMotion);
    this.juice.setReducedMotion(reduced);
    const s = this.sim.state;
    for (const ev of events) {
      if (ev.event === "game_start" || ev.event === "game_restart") {
        this.juice.reset();
        this.particlePool.clear();
        this.prevGrounded = true;
        this.prevCollectedLanterns.clear();
        continue;
      }
      if (ev.event === "hazard_hit") {
        const impact = this.juice.triggerImpact("heavy", {
          x: s.player.x,
          y: s.player.y,
          colors: ["#e43b44", "#ffbe55", "#ffffff"],
        });
        this.particlePool.emitBurst(impact.burst, "spark");
        if (!reduced) this.particlePool.emitRing(s.player.x, s.player.y, 60, 0xe43b44, 0.34);
      } else if (ev.event === "upgrade_selected") {
        const impact = this.juice.triggerImpact("medium", {
          x: s.player.x,
          y: s.player.y,
          colors: ["#ffbe55", "#6ee7b7", "#ffffff"],
          flash: false,
        });
        this.particlePool.emitBurst(impact.burst, "circle");
        if (!reduced) this.particlePool.emitRing(s.player.x, s.player.y, 68, 0xffbe55, 0.36);
      } else if (ev.event === "objective_hit") {
        const impact = this.juice.triggerImpact("light", {
          x: s.player.x,
          y: s.player.y - 10,
          colors: ["#ffbe55", "#fff1c4", "#f27634"],
          flash: false,
          squash: false,
        });
        this.particlePool.emitBurst(impact.burst, "spark");
        if (!reduced) this.particlePool.emitRing(s.player.x, s.player.y - 8, 34, 0xffbe55, 0.25);
      } else if (ev.event === "boost") {
        if (s.player.dashTicksLeft > 0) {
          this.juice.shake.addTrauma(FEEL_PRESETS.light.trauma);
          this.juice.squash.impulse(1.3, 0.77);
          const burst = createParticleBurst({
            x: s.player.x - s.player.facing * 14,
            y: s.player.y,
            intensity: "light",
            count: 9,
            directionRad: s.player.facing > 0 ? Math.PI : 0,
            spreadRad: 0.7,
            gravity: 40,
            colors: ["#6ee7b7", "#38f2ff", "#fff1c4"],
            reducedMotion: reduced,
          });
          this.particlePool.emitBurst(burst, "spark");
        } else {
          this.juice.squash.impulse(0.82, 1.24);
          const dust = createParticleBurst({
            x: s.player.x,
            y: s.player.y + 16,
            intensity: "light",
            count: 6,
            directionRad: Math.PI / 2,
            spreadRad: 1.5,
            speedMin: 40,
            speedMax: 110,
            gravity: 220,
            colors: ["#94a3b8", "#fff1c4", "#f27634"],
            reducedMotion: reduced,
          });
          this.particlePool.emitBurst(dust, "circle");
        }
      } else if (ev.event === "run_clear") {
        this.juice.shake.addTrauma(FEEL_PRESETS.medium.trauma);
        const firework = createParticleBurst({
          x: s.goal.x,
          y: s.goal.y,
          intensity: "heavy",
          gravity: 160,
          colors: ["#ffbe55", "#fff1c4", "#6ee7b7", "#f27634"],
          reducedMotion: reduced,
        });
        this.particlePool.emitBurst(firework, "spark");
        if (!reduced) this.particlePool.emitRing(s.goal.x, s.goal.y, 92, 0xffd43b, 0.48);
      } else if (ev.event === "run_fail") {
        this.juice.shake.addTrauma(FEEL_PRESETS.heavy.trauma);
        this.juice.flash.trigger(FEEL_PRESETS.heavy.flashMs);
      }
    }
  }

  update(_time: number, delta: number): void {
    const clamped = Math.min(delta, 50);
    this.accumMs += clamped;
    const stepMs = 1000 / 60;
    const stepDt = 1 / 60;
    this.juice.setReducedMotion(Boolean(this.sim.tuning.reducedMotion));

    while (this.accumMs >= stepMs) {
      this.accumMs -= stepMs;
      this.lastJuiceSnap = this.juice.step(stepDt);
      // Hit-stop affects presentation. The live and headless paths consume the same simulation inputs.
      const evs = this.sim.step(this.readInput());
      if (evs.length > 0) {
        this.handleJuiceEvents(evs);
        this.onEvents(evs);
      }
      if (this.sim.state.phase !== "playing" && this.juice.hitStop.active) {
        this.juice.hitStop.reset();
      }
    }

    if (!this.lastJuiceSnap?.hitStop.combatFrozen) this.particlePool.step(clamped / 1000);
    this.drawWorld();
  }

  private emitVisualStateTransitions(): void {
    const s = this.sim.state;
    const reduced = Boolean(this.sim.tuning.reducedMotion);

    // Landing squash + rooftop dust puff
    if (!this.prevGrounded && s.player.grounded && s.phase === "playing") {
      this.juice.squash.impulse(FEEL_PRESETS.medium.squash.x, FEEL_PRESETS.medium.squash.y);
      this.juice.shake.addTrauma(0.08);
      const dust = createParticleBurst({
        x: s.player.x,
        y: s.player.y + 16,
        intensity: "light",
        count: 7,
        directionRad: -Math.PI / 2,
        spreadRad: 1.8,
        speedMin: 40,
        speedMax: 120,
        gravity: 240,
        colors: ["#94a3b8", "#f27634", "#fff1c4"],
        reducedMotion: reduced,
      });
      this.particlePool.emitBurst(dust, "circle");
    }
    this.prevGrounded = s.player.grounded;

    // Lantern collection burst at exact lantern position
    for (const lan of s.lanterns) {
      if (lan.collected && !this.prevCollectedLanterns.has(lan.id)) {
        this.prevCollectedLanterns.add(lan.id);
        const burst = createParticleBurst({
          x: lan.x,
          y: lan.y,
          intensity: "light",
          count: 8,
          gravity: 80,
          colors: ["#ffbe55", "#fff1c4", "#f27634"],
          reducedMotion: reduced,
        });
        this.particlePool.emitBurst(burst, "spark");
      }
    }

    // Dash speed sparks
    if (!reduced && s.phase === "playing" && s.player.dashTicksLeft > 0 && s.tick % 2 === 0) {
      const trail = createParticleBurst({
        x: s.player.x - s.player.facing * 14,
        y: s.player.y,
        intensity: "light",
        count: 3,
        directionRad: s.player.facing > 0 ? Math.PI : 0,
        spreadRad: 0.5,
        gravity: 20,
        colors: ["#6ee7b7", "#fff1c4"],
        reducedMotion: false,
      });
      this.particlePool.emitBurst(trail, "spark");
    }
  }

  private drawParallaxBackdrop(camScrollX: number, camScrollY: number, w: number, h: number): void {
    this.farBgGfx.clear();
    this.midBgGfx.clear();

    // Twilight-to-midnight banded pixel sky gradient for rich nocturnal rooftop atmosphere
    const skyColors = [
      0x0d1229, 0x121938, 0x192047, 0x222657,
      0x2f2b63, 0x413068, 0x563765, 0x6f415d,
      0x8b4f58, 0x603854, 0x2d2448, 0x171a33,
    ] as const;
    const bandH = Math.ceil(h / skyColors.length) + 1;
    for (let i = 0; i < skyColors.length; i++) {
      this.farBgGfx.fillStyle(skyColors[i]!, 1);
      this.farBgGfx.fillRect(0, Math.floor((h / skyColors.length) * i), w, bandH);
    }

    // Far parallax (0.08x moon + layered halo + twilight clouds + stars, 0.22x distant pagoda peaks)
    const moonX = w * 0.78 - ((camScrollX * 0.04) % (w * 0.35));
    const moonY = Math.max(72, 92 - camScrollY * 0.05);
    this.farBgGfx.fillStyle(0xffbe55, 0.12);
    this.farBgGfx.fillCircle(moonX, moonY, 84);
    this.farBgGfx.fillStyle(0xffe1a8, 0.2);
    this.farBgGfx.fillCircle(moonX, moonY, 56);
    this.farBgGfx.fillStyle(0xfff1c4, 0.96);
    this.farBgGfx.fillCircle(moonX, moonY, 30);
    this.farBgGfx.fillStyle(0xe8d5a3, 0.45);
    this.farBgGfx.fillCircle(moonX - 8, moonY - 5, 7);
    this.farBgGfx.fillCircle(moonX + 10, moonY + 8, 5);

    const cloudSpan = 340;
    const cloudOffX = ((camScrollX * 0.1) % cloudSpan + cloudSpan) % cloudSpan;
    for (let cx = -cloudOffX; cx <= w + cloudSpan; cx += cloudSpan) {
      this.farBgGfx.fillStyle(0x6b4b7a, 0.42);
      this.farBgGfx.fillRoundedRect(cx + 20, h * 0.2, 136, 16, 8);
      this.farBgGfx.fillStyle(0x9c657c, 0.34);
      this.farBgGfx.fillRoundedRect(cx + 150, h * 0.32, 152, 14, 7);
      this.farBgGfx.fillStyle(0xf2b58b, 0.26);
      this.farBgGfx.fillRoundedRect(cx + 162, h * 0.32, 118, 4, 2);
    }

    const starSpan = 200;
    const starOffX = ((camScrollX * 0.12) % starSpan + starSpan) % starSpan;
    for (let sx = -starOffX + 35; sx <= w + starSpan; sx += starSpan) {
      this.farBgGfx.fillStyle(0xfff1c4, 0.72);
      this.farBgGfx.fillCircle(sx, 48, 2);
      this.farBgGfx.fillStyle(0xbde0fe, 0.62);
      this.farBgGfx.fillCircle(sx + 85, 86, 1.6);
      this.farBgGfx.fillStyle(0xffcdb2, 0.65);
      this.farBgGfx.fillCircle(sx + 145, 36, 2.1);
    }

    const farRoofSpan = 260;
    const farRoofOffX = ((camScrollX * 0.22) % farRoofSpan + farRoofSpan) % farRoofSpan;
    for (let rx = -farRoofOffX; rx <= w + farRoofSpan; rx += farRoofSpan) {
      this.farBgGfx.fillStyle(0x1e254c, 0.92);
      this.farBgGfx.fillRect(rx + 18, h * 0.52, 92, h * 0.5);
      this.farBgGfx.fillRect(rx + 125, h * 0.44, 110, h * 0.6);
      this.farBgGfx.fillStyle(0x364178, 0.85);
      this.farBgGfx.fillRect(rx + 12, h * 0.52, 104, 6);
      this.farBgGfx.fillRect(rx + 118, h * 0.44, 124, 7);
      this.farBgGfx.fillStyle(0x7c6ca8, 0.52);
      this.farBgGfx.fillRect(rx + 118, h * 0.44, 124, 2);
      this.farBgGfx.fillStyle(0xffb76b, 0.42);
      this.farBgGfx.fillRect(rx + 148, h * 0.44 + 22, 8, 12);
      this.farBgGfx.fillRect(rx + 184, h * 0.44 + 22, 8, 12);
    }

    // Mid parallax (0.45x silhouetted rooftops, eaves & distant warm festival windows)
    const midSpan = 320;
    const midOffX = ((camScrollX * 0.45) % midSpan + midSpan) % midSpan;
    for (let mx = -midOffX; mx <= w + midSpan; mx += midSpan) {
      const baseY = h * 0.64;
      this.midBgGfx.fillStyle(0x1b2142, 0.96);
      this.midBgGfx.fillRect(mx + 10, baseY, 130, h - baseY);
      this.midBgGfx.fillStyle(0x252850, 0.96);
      this.midBgGfx.fillRect(mx + 165, baseY + 26, 120, h - baseY);
      this.midBgGfx.fillStyle(0x4c3a6e, 0.9);
      this.midBgGfx.fillRect(mx + 6, baseY, 138, 7);
      this.midBgGfx.fillStyle(0x8c445c, 0.85);
      this.midBgGfx.fillRect(mx + 161, baseY + 26, 128, 6);
      this.midBgGfx.fillStyle(0xffbe55, 0.55);
      this.midBgGfx.fillRect(mx + 34, baseY + 24, 12, 16);
      this.midBgGfx.fillStyle(0xff8c42, 0.5);
      this.midBgGfx.fillRect(mx + 74, baseY + 24, 12, 16);
      this.midBgGfx.fillStyle(0xffe3a3, 0.58);
      this.midBgGfx.fillRect(mx + 195, baseY + 48, 12, 16);
      this.midBgGfx.fillStyle(0xe85d75, 0.48);
      this.midBgGfx.fillRect(mx + 232, baseY + 48, 12, 16);
    }
  }

  private drawWorld(): void {
    this.emitVisualStateTransitions();
    const s = this.sim.state;
    const cam = this.cameras.main;
    const shakeSample = this.juice.shake.sample();
    const sq = this.juice.squash.getState();
    const flash = this.juice.flash.getState();

    const camX = s.player.x + 120;
    const camY = 290;
    cam.centerOn(camX, camY);
    if (shakeSample.shake > 0) {
      cam.scrollX += shakeSample.offsetX;
      cam.scrollY += shakeSample.offsetY;
      cam.setRotation(shakeSample.angleRad * 0.3);
    } else {
      cam.setRotation(0);
    }

    this.drawParallaxBackdrop(cam.scrollX, cam.scrollY, cam.width, cam.height);

    this.gfx.clear();
    this.fxGfx.clear();

    // Rooftop platforms (1.0x foreground) with layered eaves, masonry bands & framed warm windows
    for (const plat of s.platforms) {
      this.gfx.fillStyle(0x1f2442, 1);
      this.gfx.fillRect(plat.x, plat.y, plat.w, plat.h);
      this.gfx.fillStyle(0x2b325c, 0.8);
      this.gfx.fillRect(plat.x, plat.y + 16, plat.w, 12);
      this.gfx.fillStyle(0x171b34, 0.72);
      this.gfx.fillRect(plat.x, plat.y + 62, plat.w, 14);
      this.gfx.fillStyle(0xc84b31, 1);
      this.gfx.fillRect(plat.x - 6, plat.y + 6, plat.w + 12, 6);
      this.gfx.fillStyle(0xf27634, 1);
      this.gfx.fillRect(plat.x - 4, plat.y, plat.w + 8, 8);
      this.gfx.fillStyle(0xffbe55, 0.72);
      this.gfx.fillRect(plat.x - 4, plat.y, plat.w + 8, 2);
      for (let wx = plat.x + 22; wx < plat.x + plat.w - 22; wx += 36) {
        this.gfx.fillStyle(0x6b3a2e, 0.9);
        this.gfx.fillRect(wx - 2, plat.y + 32, 16, 20);
        this.gfx.fillStyle(0xffb74d, 0.85);
        this.gfx.fillRect(wx, plat.y + 34, 12, 16);
        this.gfx.fillStyle(0xfff1c4, 0.78);
        this.gfx.fillRect(wx + 2, plat.y + 36, 5, 6);
      }
    }

    // Glowing paper lanterns
    const bob = Math.sin(s.tick * 0.1) * 5;
    for (const lan of s.lanterns) {
      if (lan.collected) continue;
      this.gfx.fillStyle(0xffbe55, 0.24);
      this.gfx.fillCircle(lan.x, lan.y + bob, 19);
      this.gfx.fillStyle(0xffbe55, 1);
      this.gfx.fillRoundedRect(lan.x - 8, lan.y - 10 + bob, 16, 20, 5);
      this.gfx.fillStyle(0xfff1c4, 0.85);
      this.gfx.fillCircle(lan.x, lan.y + bob, 4);
      if (this.selectedObjectId === lan.id) {
        this.gfx.lineStyle(2, 0xffffff, 1);
        this.gfx.strokeCircle(lan.x, lan.y + bob, 20);
      }
    }

    // Goal Bell Tower
    const bellPulse = 24 + Math.sin(s.tick * 0.08) * 4;
    this.gfx.fillStyle(0xffd43b, 0.14);
    this.gfx.fillCircle(s.goal.x, s.goal.y - 8, bellPulse);
    this.gfx.fillStyle(0x3a2e54, 1);
    this.gfx.fillRect(s.goal.x - 24, s.goal.y - 44, 48, 102);
    this.gfx.fillStyle(0xf27634, 1);
    this.gfx.fillRect(s.goal.x - 30, s.goal.y - 48, 60, 8);
    this.gfx.fillStyle(0xffd43b, 1);
    this.gfx.fillCircle(s.goal.x, s.goal.y - 8, 16);

    if (s.player.dashTicksLeft > 0 && !this.sim.tuning.reducedMotion) {
      const { x, y, facing } = s.player;
      this.gfx.lineStyle(3, 0x6ee7b7, 0.78);
      this.gfx.lineBetween(x - facing * 12, y - 6, x - facing * 42, y - 6);
      this.gfx.lineBetween(x - facing * 18, y + 5, x - facing * 58, y + 5);
    }

    // Hero fox with SquashStretchSpring & HitFlashTimer
    const footAnchorOffsetY = (1 - sq.scaleY) * 14;
    if (this.heroSprite) {
      this.heroSprite.setPosition(s.player.x, s.player.y - 3 + footAnchorOffsetY);
      this.heroSprite.setFlipX(s.player.facing < 0);
      this.heroSprite.setScale(this.baseHeroScaleX * sq.scaleX, this.baseHeroScaleY * sq.scaleY);
      if (flash.active && flash.alpha > 0.35 && typeof this.heroSprite.setTintFill === "function") {
        this.heroSprite.setTintFill(0xffffff);
      } else if (typeof this.heroSprite.clearTint === "function") {
        this.heroSprite.clearTint();
      }
    } else {
      const wFox = 28 * sq.scaleX;
      const hFox = 36 * sq.scaleY;
      this.gfx.fillStyle(flash.active && flash.alpha > 0.4 ? 0xffffff : 0xf27634, 1);
      this.gfx.fillRoundedRect(s.player.x - wFox / 2, s.player.y - hFox / 2 + footAnchorOffsetY, wFox, hFox, 6);
    }
    if (flash.active && flash.alpha > 0.05) {
      this.fxGfx.fillStyle(0xffffff, flash.alpha * 0.55);
      this.fxGfx.fillCircle(s.player.x, s.player.y, 24);
    }
    if (this.selectedObjectId === "hero-fox") {
      this.gfx.lineStyle(2, 0xffd43b, 1);
      this.gfx.strokeCircle(s.player.x, s.player.y, 26);
    }

    this.particlePool.draw(this.fxGfx);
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
    const playerBounds = toBounds(s.player.x, s.player.y, 22);
    const parentId = "scene-root";
    const sceneRoot: ProjectedObject = {
      sceneId: s.sceneId,
      objectId: parentId,
      kind: "scene",
      label: "Pixel Dash",
      zIndex: 0,
      depth: 0,
      worldPos: { x: 0, y: 0 },
      visible: true,
      tuningKeys: ["gravity", "reducedMotion"],
      props: { cameraZoom: cam.zoom },
    };
    const out: ProjectedObject[] = [
      sceneRoot,
      {
        sceneId: s.sceneId,
        objectId: "hero-fox",
        label: "像素红围巾小狐狸",
        kind: "player",
        parentId,
        zIndex: 10,
        depth: 5,
        assetSlotId: "hero-fox",
        tuningKeys: ["runSpeed", "jumpVelocity", "gravity", "coyoteMs", "doubleJump", "reducedMotion"],
        editableProps: FOX_EDITABLE_PROPS,
        worldPos: { x: s.player.x, y: s.player.y },
        visible: Boolean(playerBounds),
        props: { grounded: s.player.grounded, hull: s.hull, scarfAccent: "#e43b44", trailGlow: true },
        ...(playerBounds ? { screenBounds: playerBounds } : {}),
      },
    ];
    for (const lan of s.lanterns) {
      if (out.length >= 127) break;
      if (lan.collected) continue;
      const b = toBounds(lan.x, lan.y, 16);
      out.push({
        sceneId: s.sceneId,
        objectId: lan.id,
        parentId,
        label: "发光纸灯笼",
        kind: "collectible",
        zIndex: 6,
        depth: 3,
        worldPos: { x: lan.x, y: lan.y },
        visible: Boolean(b),
        props: { collected: lan.collected },
        ...(b ? { screenBounds: b } : {}),
      });
    }
    const gb = toBounds(s.goal.x, s.goal.y, 30);
    out.push({
      sceneId: s.sceneId,
      objectId: "moon-bell",
      parentId,
      label: "月光钟楼",
      kind: "goal",
      zIndex: 7,
      depth: 3,
      worldPos: { ...s.goal },
      visible: Boolean(gb),
      props: { lanternsCollected: s.lanternsCollected },
      ...(gb ? { screenBounds: gb } : {}),
    });
    return out;
  }
}
