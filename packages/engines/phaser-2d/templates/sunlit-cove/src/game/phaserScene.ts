import Phaser from "phaser";
import { FIXED_DT, type SimEvent, type SimInput, type SunlitCoveSim } from "./sim.js";

interface SparkParticle {
  x: number;
  y: number;
  vx: number;
  vy: number;
  life: number;
  maxLife: number;
  radius: number;
  color: number;
}

interface RippleWave {
  x: number;
  y: number;
  radius: number;
  maxRadius: number;
  alpha: number;
  color: number;
}

export interface ProjectedObject {
  sceneId: string;
  objectId: string;
  parentId?: string;
  worldPos?: { x: number; y: number };
  visible?: boolean;
  props?: Record<string, number | boolean | string>;
  kind: string;
  label: string;
  screenBounds?: { x: number; y: number; w: number; h: number };
}

/**
 * Presentation & Juice layer running on Phaser 3.
 * Reads deterministic `SunlitCoveSim` state and reacts to gameplay events with wake bursts,
 * golden ripples, boat spring recoil, fireflies, and subtle camera lead.
 */
export class SunlitCoveScene extends Phaser.Scene {
  private bgGfx!: Phaser.GameObjects.Graphics;
  private worldGfx!: Phaser.GameObjects.Graphics;
  private fxGfx!: Phaser.GameObjects.Graphics;
  private heroSprite: Phaser.GameObjects.Image | null = null;
  private heroTextureReady = false;
  private sceneCreated = false;

  private accumulator = 0;
  private lastRenderedTick = -1;
  private lastRenderedPhase = "";
  private boatScaleSpring = 1;
  private selectedObjectId: string | null = null;
  private particles: SparkParticle[] = [];
  private ripples: RippleWave[] = [];
  private fireflies: Array<{ x: number; y: number; phase: number; speed: number }> = [];

  constructor(
    private readonly sim: SunlitCoveSim,
    private readonly getInput: () => SimInput,
    private readonly onEvents: (events: SimEvent[]) => void,
    private readonly heroSpriteUrl?: string,
  ) {
    super("SunlitCoveScene");
  }

  isHeroTextureLoaded(): boolean {
    return this.heroTextureReady;
  }

  isSceneReady(): boolean {
    const cam = this.cameras?.main;
    const canvas = this.game?.canvas;
    const rect = canvas?.getBoundingClientRect?.();
    const hasLayout = !rect || (rect.width > 0 && rect.height > 0);
    return Boolean(this.sceneCreated && cam && cam.width > 0 && cam.height > 0 && hasLayout);
  }

  setSelectedObjectId(objectId: string | null): void {
    this.selectedObjectId = objectId;
    if (this.worldGfx && this.fxGfx) {
      this.drawDynamicWorld();
    }
  }

  preload(): void {
    if (this.heroSpriteUrl) {
      this.load.image("adopted-hero-boat", this.heroSpriteUrl);
    }
  }

  create(): void {
    const { width, height } = this.sim.level.world;
    this.cameras.main.setBounds(0, 0, width, height);
    this.cameras.main.setBackgroundColor("#163d52");

    this.bgGfx = this.add.graphics();
    this.worldGfx = this.add.graphics();
    this.fxGfx = this.add.graphics();

    if (this.textures.exists("adopted-hero-boat")) {
      const p = this.sim.state.player;
      this.heroSprite = this.add.image(p.x, p.y, "adopted-hero-boat");
      this.heroSprite.setOrigin(0.5, 0.5);
      this.heroSprite.setDisplaySize(54, 54);
      this.heroSprite.setDepth(10);
      this.heroTextureReady = true;
    }

    // Seed decorative coastal fireflies along islands
    this.fireflies = [];
    for (let i = 0; i < 36; i++) {
      this.fireflies.push({
        x: ((i * 197) % (width - 120)) + 60,
        y: ((i * 313) % (height - 200)) + 100,
        phase: i * 0.7,
        speed: 0.9 + (i % 5) * 0.25,
      });
    }

    this.drawStaticHarborBackdrop();
    this.snapCameraToPlayer();
    this.lastRenderedTick = -1;
    this.lastRenderedPhase = "";
    this.drawDynamicWorld();
    this.lastRenderedTick = this.sim.state.tick;
    this.lastRenderedPhase = this.sim.state.phase;
    this.sceneCreated = true;

    this.scale.on("resize", () => {
      if (!this.cameras?.main || this.cameras.main.width <= 0 || this.cameras.main.height <= 0) {
        return;
      }
      if (this.sim.state.phase === "menu") {
        this.snapCameraToPlayer();
      }
      if (this.worldGfx && this.fxGfx) {
        this.drawDynamicWorld();
      }
    });
  }

  override update(_time: number, deltaMs: number): void {
    if (this.sim.state.phase !== "playing") {
      this.accumulator = 0;
      if (
        this.lastRenderedPhase !== this.sim.state.phase ||
        this.lastRenderedTick !== this.sim.state.tick
      ) {
        this.drawDynamicWorld();
        this.lastRenderedPhase = this.sim.state.phase;
        this.lastRenderedTick = this.sim.state.tick;
      }
      return;
    }
    const clampedDt = Math.min(0.05, deltaMs / 1000);
    this.accumulator += clampedDt;
    while (this.accumulator >= FIXED_DT) {
      this.accumulator -= FIXED_DT;
      const events = this.sim.step(this.getInput());
      if (events.length > 0) {
        this.handleJuiceEvents(events);
        this.onEvents(events);
      }
      this.stepJuice(FIXED_DT);
      // Catch-up frames can advance several simulation ticks before a browser
      // animation-frame callback. Offer each actual tick to the playtest recorder.
      (window as Window & { __pmSampleNow?: () => void }).__pmSampleNow?.();
    }

    this.updateCamera(clampedDt);
    this.drawDynamicWorld();
    this.lastRenderedPhase = this.sim.state.phase;
    this.lastRenderedTick = this.sim.state.tick;
  }

  handleJuiceEvents(events: SimEvent[]): void {
    const p = this.sim.state.player;
    const reduced = this.sim.getTuning().reducedMotion;

    for (const ev of events) {
      if (ev.event === "objective_hit") {
        this.boatScaleSpring = 1.24;
        this.ripples.push({
          x: p.x,
          y: p.y,
          radius: 18,
          maxRadius: 96,
          alpha: 0.9,
          color: 0xffd43b,
        });
        this.spawnBurst(p.x, p.y, 12, 0xffe066, 110);
      } else if (ev.event === "boost") {
        this.boatScaleSpring = 1.18;
        this.spawnBurst(p.x, p.y, 14, 0xbfefff, 130);
      } else if (ev.event === "near_miss") {
        this.ripples.push({
          x: p.x,
          y: p.y,
          radius: 12,
          maxRadius: 68,
          alpha: 0.85,
          color: 0xf4a261,
        });
        this.spawnBurst(p.x, p.y, 8, 0xffd166, 95);
      } else if (ev.event === "hazard_hit") {
        this.spawnBurst(p.x, p.y, 14, 0xe76f51, 140);
        if (!reduced) {
          this.cameras.main.shake(140, 0.008);
        }
      } else if (ev.event === "run_clear") {
        this.spawnBurst(p.x, p.y, 24, 0xffd43b, 170);
      } else if (ev.event === "game_restart") {
        this.accumulator = 0;
        this.lastRenderedTick = -1;
        this.lastRenderedPhase = "";
        this.particles = [];
        this.ripples = [];
        this.boatScaleSpring = 1;
        this.snapCameraToPlayer();
      }
    }
  }

  private spawnBurst(x: number, y: number, count: number, color: number, speed: number): void {
    for (let i = 0; i < count; i++) {
      const a = (Math.PI * 2 * i) / count + (i % 3) * 0.14;
      const spd = speed * (0.5 + (i % 4) * 0.18);
      this.particles.push({
        x,
        y,
        vx: Math.cos(a) * spd,
        vy: Math.sin(a) * spd,
        life: 0.45,
        maxLife: 0.45,
        radius: 3.2,
        color,
      });
    }
  }

  private stepJuice(dt: number): void {
    this.boatScaleSpring += (1 - this.boatScaleSpring) * 0.16;

    const p = this.sim.state.player;
    const tuning = this.sim.getTuning();
    if (this.sim.state.phase === "playing" && this.sim.state.tick % 3 === 0) {
      const sternX = p.x - Math.cos(p.angle) * 18;
      const sternY = p.y - Math.sin(p.angle) * 18;
      const boosting = this.sim.state.boostTicksLeft > 0;
      const boostIntensity = Math.max(1, tuning.boostMultiplier / 1.5);
      this.particles.push({
        x: sternX,
        y: sternY,
        vx: -p.vx * (boosting ? 0.22 : 0.15),
        vy: -p.vy * (boosting ? 0.22 : 0.15),
        life: boosting ? 0.56 : 0.34,
        maxLife: boosting ? 0.56 : 0.34,
        radius: boosting ? 4.6 * boostIntensity : 3.2,
        color: boosting ? 0xffe58f : 0xd0f0ff,
      });
      // Visceral steering spray makes `turnRate` immediately felt & seen while carving turns!
      if (!tuning.reducedMotion && Math.abs(p.angularVel) > 0.7) {
        const sideSign = p.angularVel > 0 ? -1 : 1;
        const perpX = -Math.sin(p.angle) * sideSign;
        const perpY = Math.cos(p.angle) * sideSign;
        this.particles.push({
          x: sternX + perpX * 8,
          y: sternY + perpY * 8,
          vx: perpX * (32 + Math.abs(p.angularVel) * 14),
          vy: perpY * (32 + Math.abs(p.angularVel) * 14),
          life: 0.28,
          maxLife: 0.28,
          radius: 2.6,
          color: 0xe6f7ff,
        });
      }
    }

    for (let i = this.particles.length - 1; i >= 0; i--) {
      const pt = this.particles[i]!;
      pt.x += pt.vx * dt;
      pt.y += pt.vy * dt;
      pt.life -= dt;
      if (pt.life <= 0) this.particles.splice(i, 1);
    }

    for (let i = this.ripples.length - 1; i >= 0; i--) {
      const rp = this.ripples[i]!;
      rp.radius += (rp.maxRadius - rp.radius) * 0.12;
      rp.alpha -= dt * 1.4;
      if (rp.alpha <= 0) this.ripples.splice(i, 1);
    }
  }

  private snapCameraToPlayer(): void {
    const cam = this.cameras.main;
    const p = this.sim.state.player;
    cam.centerOn(p.x, p.y - 90);
  }

  private updateCamera(dt: number): void {
    const cam = this.cameras.main;
    const p = this.sim.state.player;
    const leadX = p.vx * 0.22;
    const leadY = p.vy * 0.26 - 75;
    const targetX = p.x + leadX - cam.width / 2;
    const targetY = p.y + leadY - cam.height / 2;
    const lerp = Math.min(1, dt * 5.2);
    cam.scrollX += (targetX - cam.scrollX) * lerp;
    cam.scrollY += (targetY - cam.scrollY) * lerp;
  }

  private drawStaticHarborBackdrop(): void {
    const g = this.bgGfx;
    const { width, height } = this.sim.level.world;
    g.clear();

    // Layered deep-to-golden coastal water gradient bands
    const bands = 14;
    for (let i = 0; i < bands; i++) {
      const t = i / (bands - 1);
      const r = Math.round(14 + (1 - t) * 48);
      const gr = Math.round(52 + (1 - t) * 66);
      const b = Math.round(78 + (1 - t) * 52);
      const col = (r << 16) | (gr << 8) | b;
      g.fillStyle(col, 1);
      g.fillRect(0, (height / bands) * i, width, height / bands + 2);
    }

    // Golden sunset path reflection & coastal sunlit wave crests down harbor center
    for (let y = 120; y < height - 100; y += 36) {
      const w = 136 + Math.sin(y * 0.015) * 44;
      g.fillStyle(0xf4b67b, 0.14);
      g.fillRoundedRect(width * 0.5 - w / 2, y, w, 12, 6);
      g.fillStyle(0xffe9a8, 0.24);
      g.fillRoundedRect(width * 0.5 - w * 0.34, y + 3, w * 0.68, 5, 3);
      const waveX = 140 + ((y * 7) % (width - 280));
      g.fillStyle(0xdcf6ff, 0.2);
      g.fillRoundedRect(waveX, y + 16, 46, 3.5, 2);
    }

    // Decorative outer cozy islands with warm sandy shoreline rims framing the harbor edges
    g.fillStyle(0xe5cfa0, 0.85);
    g.fillEllipse(42, 2440, 186, 336);
    g.fillEllipse(width - 42, 2320, 196, 316);
    g.fillEllipse(545, 1600, 166, 536);
    g.fillStyle(0x285648, 1);
    g.fillEllipse(42, 2440, 170, 320);
    g.fillEllipse(width - 42, 2320, 180, 300);
    g.fillEllipse(545, 1600, 150, 520); // Central island splitting Safe Channel vs Headwind Shortcut!
    g.fillStyle(0x3f7b60, 1);
    g.fillEllipse(545, 1590, 112, 460);

    // Cozy warm cottage on central island
    g.fillStyle(0xebe0cb, 1);
    g.fillRoundedRect(522, 1565, 42, 32, 4);
    g.fillStyle(0xc85e4c, 1);
    g.fillTriangle(516, 1568, 543, 1544, 570, 1568);
    g.fillStyle(0xffd43b, 0.95);
    g.fillRect(533, 1577, 10, 12);

    // Safe vs Shortcut route lane hints
    for (const route of this.sim.level.routes) {
      const b = route.bounds;
      if (route.kind === "safe") {
        g.fillStyle(0x6fb68f, 0.07);
        g.fillRoundedRect(b.x, b.y, b.w, b.h, 24);
      } else {
        g.fillStyle(0xf4a261, 0.09);
        g.fillRoundedRect(b.x, b.y, b.w, b.h, 24);
      }
    }

    // Lighthouse island at north end
    const bx = this.sim.level.beacon.x;
    const by = this.sim.level.beacon.y;
    g.fillStyle(0x315c50, 1);
    g.fillCircle(bx, by - 78, 96);
    g.fillStyle(0x4d8065, 1);
    g.fillCircle(bx, by - 82, 74);
  }

  private drawDynamicWorld(): void {
    const g = this.worldGfx;
    const fx = this.fxGfx;
    g.clear();
    fx.clear();

    const t = this.sim.state.tick * FIXED_DT;

    // Animated headwind streaks in shortcut channel
    const shortcut = this.sim.level.routes.find((r) => r.kind === "shortcut");
    if (shortcut) {
      const b = shortcut.bounds;
      g.lineStyle(2, 0xffe8c2, 0.28);
      for (let i = 0; i < 10; i++) {
        const sx = b.x + 36 + ((i * 73) % (b.w - 72));
        const sy = b.y + ((t * 140 + i * 95) % b.h);
        g.beginPath();
        g.moveTo(sx, sy);
        g.lineTo(sx, sy + 28);
        g.strokePath();
      }
    }

    // Reefs
    for (const reef of this.sim.level.reefs) {
      const foamR = reef.radius + 7 + Math.sin(t * 3 + reef.x) * 2;
      g.fillStyle(0xe8fbff, 0.24);
      g.fillCircle(reef.x, reef.y, foamR);
      g.lineStyle(2, 0xf2fcff, 0.42);
      g.strokeCircle(reef.x, reef.y, foamR - 1);
      g.fillStyle(0x2d3646, 1);
      g.fillCircle(reef.x, reef.y, reef.radius);
      g.fillStyle(0x525d72, 1);
      g.fillCircle(reef.x - 5, reef.y - 5, reef.radius * 0.62);
    }

    // Glowing rings
    for (const ring of this.sim.level.rings) {
      const passed = this.sim.state.passedRingIds.includes(ring.objectId);
      if (passed) {
        g.lineStyle(3, 0x6fb68f, 0.3);
        g.strokeCircle(ring.x, ring.y, ring.radius * 0.85);
        continue;
      }
      const pulse = 1 + Math.sin(t * 4 + ring.y * 0.02) * 0.06;
      const ringCol = ring.route === "shortcut" ? 0xff9f43 : 0xffd43b;
      g.fillStyle(ringCol, 0.12);
      g.fillCircle(ring.x, ring.y, ring.radius * pulse);
      g.lineStyle(4.5, ringCol, 0.95);
      g.strokeCircle(ring.x, ring.y, ring.radius * pulse);
    }

    // Lighthouse Beacon Goal
    const b = this.sim.level.beacon;
    const beaconPulse = b.radius + Math.sin(t * 3.5) * 6;
    g.fillStyle(0xffe066, 0.16);
    g.fillCircle(b.x, b.y, beaconPulse);
    g.lineStyle(4, 0xfff3b0, 0.95);
    g.strokeCircle(b.x, b.y, b.radius);
    // Lighthouse tower above goal circle
    g.fillStyle(0xf6efe6, 1);
    g.fillRoundedRect(b.x - 14, b.y - 120, 28, 56, 6);
    g.fillStyle(0xd95b4b, 1);
    g.fillRect(b.x - 14, b.y - 102, 28, 12);
    g.fillStyle(0xfff5b8, 1);
    g.fillCircle(b.x, b.y - 122, 11);

    // Ripples & Particles
    for (const rp of this.ripples) {
      fx.lineStyle(3, rp.color, Math.max(0, rp.alpha));
      fx.strokeCircle(rp.x, rp.y, rp.radius);
    }
    for (const pt of this.particles) {
      const a = Math.max(0, pt.life / pt.maxLife);
      fx.fillStyle(pt.color, a * 0.85);
      fx.fillCircle(pt.x, pt.y, pt.radius * a);
    }

    // Floating Fireflies
    for (const f of this.fireflies) {
      const glow = 0.35 + 0.55 * (0.5 + 0.5 * Math.sin(t * f.speed + f.phase));
      fx.fillStyle(0xfff5a8, glow);
      fx.fillCircle(f.x + Math.sin(t + f.phase) * 10, f.y + Math.cos(t * 0.8 + f.phase) * 8, 2.8);
    }

    // Hero Sailboat (renders adopted sprite texture when loaded, vector hull fallback otherwise)
    const p = this.sim.state.player;
    const blink = this.sim.state.invulnTicks > 0 && Math.floor(this.sim.state.invulnTicks / 4) % 2 === 0;
    if (this.heroSprite) {
      this.heroSprite.setVisible(!blink);
      this.heroSprite.setPosition(p.x, p.y);
      this.heroSprite.setRotation(p.angle);
      this.heroSprite.setDisplaySize(54 * this.boatScaleSpring, 54 * this.boatScaleSpring);
    }
    if (!blink) {
      const s = this.boatScaleSpring;
      const cos = Math.cos(p.angle);
      const sin = Math.sin(p.angle);
      const tx = (lx: number, ly: number) => p.x + (lx * cos - ly * sin) * s;
      const ty = (lx: number, ly: number) => p.y + (lx * sin + ly * cos) * s;

      // Hull shadow
      g.fillStyle(0x091a26, 0.36);
      g.fillCircle(p.x + 3, p.y + 5, 19 * s);

      if (!this.heroSprite) {
        // Wooden hull polygon fallback
        g.fillStyle(0xc86d4a, 1);
        g.fillPoints(
          [
            new Phaser.Geom.Point(tx(24, 0), ty(24, 0)),
            new Phaser.Geom.Point(tx(6, 13), ty(6, 13)),
            new Phaser.Geom.Point(tx(-18, 11), ty(-18, 11)),
            new Phaser.Geom.Point(tx(-21, 0), ty(-21, 0)),
            new Phaser.Geom.Point(tx(-18, -11), ty(-18, -11)),
            new Phaser.Geom.Point(tx(6, -13), ty(6, -13)),
          ],
          true,
        );

        // Cream sail billowing cleanly
        g.fillStyle(0xfff6e5, 0.96);
        g.fillTriangle(tx(10, 0), ty(10, 0), tx(-10, 15), ty(-10, 15), tx(-8, -12), ty(-8, -12));
      }

      // Warm golden bow lantern glow
      fx.fillStyle(0xffd43b, 0.32);
      fx.fillCircle(tx(22, 0), ty(22, 0), 14);
      fx.fillStyle(0xfff9c4, 1);
      fx.fillCircle(tx(22, 0), ty(22, 0), 4);
    }

    // Subtle M1 Click-to-Select highlight ring (only drawn when Workbench selects an entity)
    if (this.selectedObjectId) {
      let sx: number | null = null;
      let sy: number | null = null;
      let sr = 28;
      if (this.selectedObjectId === "hero-sailboat") {
        sx = p.x;
        sy = p.y;
        sr = 30;
      } else if (this.selectedObjectId === this.sim.level.beacon.objectId) {
        sx = this.sim.level.beacon.x;
        sy = this.sim.level.beacon.y;
        sr = this.sim.level.beacon.radius + 10;
      } else {
        const ring = this.sim.level.rings.find((r) => r.objectId === this.selectedObjectId);
        if (ring) {
          sx = ring.x;
          sy = ring.y;
          sr = ring.radius + 8;
        } else {
          const reef = this.sim.level.reefs.find((r) => r.objectId === this.selectedObjectId);
          if (reef) {
            sx = reef.x;
            sy = reef.y;
            sr = reef.radius + 8;
          }
        }
      }
      if (sx !== null && sy !== null) {
        fx.lineStyle(2.5, 0x38bdf8, 0.92);
        fx.strokeCircle(sx, sy, sr + Math.sin(t * 5) * 2.5);
        fx.lineStyle(1, 0xffffff, 0.6);
        fx.strokeCircle(sx, sy, sr + 6);
      }
    }
  }

  /** Projects stable gameplay objects into normalized [0..1] iframe viewport screen bounds for click-to-select. */
  projectObjects(): ProjectedObject[] {
    const cam = this.cameras?.main;
    if (!this.sceneCreated || !cam || cam.width <= 0 || cam.height <= 0) return [];
    const sceneId = this.sim.state.sceneId;
    const parentId = "scene-root";
    const sceneRoot: ProjectedObject = {
      sceneId: sceneId, objectId: parentId, kind: "scene", label: "Sunlit Cove",
      worldPos: { x: 0, y: 0 }, visible: true, props: { cameraZoom: cam.zoom },
    };
    const out: ProjectedObject[] = [sceneRoot];

    // Account for actual rendered canvas bounding box inside iframe viewport so letterbox/scale/DPR stay exact!
    const winW = typeof window !== "undefined" && window.innerWidth > 0 ? window.innerWidth : cam.width;
    const winH = typeof window !== "undefined" && window.innerHeight > 0 ? window.innerHeight : cam.height;
    const canvasRect = this.game?.canvas?.getBoundingClientRect?.();
    const canvasLeft = canvasRect && canvasRect.width > 0 ? canvasRect.left : 0;
    const canvasTop = canvasRect && canvasRect.height > 0 ? canvasRect.top : 0;
    const canvasWidth = canvasRect && canvasRect.width > 0 ? canvasRect.width : winW;
    const canvasHeight = canvasRect && canvasRect.height > 0 ? canvasRect.height : winH;

    const projectWorldRect = (
      objectId: string,
      kind: string,
      label: string,
      worldLeft: number,
      worldTop: number,
      worldRight: number,
      worldBottom: number,
      worldX = (worldLeft + worldRight) / 2,
      worldY = (worldTop + worldBottom) / 2,
    ) => {
      if (out.length >= 128) return;
      const camX1 = (worldLeft - cam.scrollX) / cam.width;
      const camY1 = (worldTop - cam.scrollY) / cam.height;
      const camX2 = (worldRight - cam.scrollX) / cam.width;
      const camY2 = (worldBottom - cam.scrollY) / cam.height;

      const vpX1 = (canvasLeft + camX1 * canvasWidth) / winW;
      const vpY1 = (canvasTop + camY1 * canvasHeight) / winH;
      const vpX2 = (canvasLeft + camX2 * canvasWidth) / winW;
      const vpY2 = (canvasTop + camY2 * canvasHeight) / winH;

      const x1 = Math.max(0, Math.min(1, vpX1));
      const y1 = Math.max(0, Math.min(1, vpY1));
      const x2 = Math.max(0, Math.min(1, vpX2));
      const y2 = Math.max(0, Math.min(1, vpY2));
      const clippedW = x2 - x1;
      const clippedH = y2 - y1;
      const inView = clippedW > 0.002 && clippedH > 0.002;
      out.push({
        sceneId,
        objectId,
        kind,
        label,
        parentId,
        worldPos: { x: worldX, y: worldY },
        visible: inView,
        props: { width: worldRight - worldLeft, height: worldBottom - worldTop },
        ...(inView ? { screenBounds: { x: x1, y: y1, w: clippedW, h: clippedH } } : {}),
      });
    };

    const projectCircle = (
      objectId: string,
      kind: string,
      label: string,
      wx: number,
      wy: number,
      r: number,
    ) => {
      projectWorldRect(objectId, kind, label, wx - r, wy - r, wx + r, wy + r);
    };

    const p = this.sim.state.player;
    projectCircle("hero-sailboat", "player", "主角帆船", p.x, p.y, 26);

    // Lighthouse beacon bounds cover BOTH the beacon goal ring AND the full lighthouse tower drawn above it!
    const b = this.sim.level.beacon;
    const beaconHalfW = Math.max(b.radius, 22);
    projectWorldRect(
      b.objectId,
      "beacon",
      b.label,
      b.x - beaconHalfW,
      b.y - 134,
      b.x + beaconHalfW,
      b.y + b.radius,
      b.x, b.y,
    );

    for (const ring of this.sim.level.rings) {
      if (!this.sim.state.passedRingIds.includes(ring.objectId)) {
        projectCircle(ring.objectId, "ring", ring.label, ring.x, ring.y, ring.radius);
      }
    }
    for (const reef of this.sim.level.reefs) {
      projectCircle(reef.objectId, "hazard", reef.label, reef.x, reef.y, reef.radius);
    }
    return out;
  }
}
