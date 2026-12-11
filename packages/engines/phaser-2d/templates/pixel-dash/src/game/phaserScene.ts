import Phaser from "phaser";
import {
  FEEL_PRESETS,
  createFixedStepPresentation,
  createJuice2D,
  createParticleBurst,
  lerpPresentationValue,
  type FixedStepPresentation,
  type Juice2D,
  type Juice2DStepSnapshot,
  type ParticleBurstDescriptor,
  type StageEditablePropSpec,
} from "@pressmake/game-sdk";
import {
  HERO_FRAME_H,
  HERO_FRAME_W,
  bakeAllPixelDashTextures,
  ensureHeroGhostTexture,
  type HeroPoseKey,
} from "./pixelArt.js";
import {
  FIXED_DT,
  PLAYER_HALF_H,
  type AccentTheme,
  type PixelDashSim,
  type PlatformRect,
  type SimEvent,
  type SimInput,
} from "./sim.js";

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
  kind: "spark" | "pixel" | "ring" | "steam" | "shard";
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

interface DashGhostSlot {
  active: boolean;
  x: number;
  y: number;
  flipX: boolean;
  pose: HeroPoseKey;
  colorHex: string;
  ageSec: number;
  lifetimeSec: number;
  scaleX: number;
  scaleY: number;
}

interface ScarfNode {
  x: number;
  y: number;
}

interface RainDrop {
  x: number; // normalized screen X [0..1.35]
  y: number; // normalized screen Y [0..1]
  speed: number;
  len: number;
  layer: 0 | 1;
}

interface RainSplash {
  active: boolean;
  x: number;
  y: number;
  ageSec: number;
  lifetimeSec: number;
}

interface HoverCar {
  laneYFrac: number;
  speed: number;
  dir: 1 | -1;
  offset: number;
  length: number;
  color: number;
  trailColor: number;
}

interface PresentationPose {
  playerX: number;
  playerY: number;
  camX: number;
  camY: number;
}

const ACCENT_HEX: Record<AccentTheme, { main: number; bright: number; dim: number }> = {
  cyan: { main: 0x2ef8ff, bright: 0xd8ffff, dim: 0x0b5870 },
  magenta: { main: 0xff2e93, bright: 0xffcce6, dim: 0x6e1445 },
  amber: { main: 0xffbe3b, bright: 0xfff3c4, dim: 0x6e4710 },
  mint: { main: 0x3cffb5, bright: 0xd6ffef, dim: 0x105e45 },
  coral: { main: 0xff6b4a, bright: 0xffd7cc, dim: 0x6b2517 },
  gold: { main: 0xffd94a, bright: 0xfffce0, dim: 0x735910 },
};

const DASH_RAINBOW_HEX = ["2ef8ff", "4cb4ff", "8b6bff", "d946ef", "ff2e93"] as const;

function parseHexColor(hex: string, fallback = 0xffffff): number {
  const clean = hex.startsWith("#") ? hex.slice(1) : hex;
  if (/^[0-9a-fA-F]{6}$/.test(clean)) {
    return Number.parseInt(clean, 16);
  }
  return fallback;
}

function darkenHex(color: number, factor = 0.65): number {
  const r = Math.max(0, Math.min(255, Math.floor(((color >> 16) & 0xff) * factor)));
  const g = Math.max(0, Math.min(255, Math.floor(((color >> 8) & 0xff) * factor)));
  const b = Math.max(0, Math.min(255, Math.floor((color & 0xff) * factor)));
  return (r << 16) | (g << 8) | b;
}

function lightenHex(color: number, add = 54): number {
  const r = Math.min(255, ((color >> 16) & 0xff) + add);
  const g = Math.min(255, ((color >> 8) & 0xff) + add);
  const b = Math.min(255, (color & 0xff) + add);
  return (r << 16) | (g << 8) | b;
}

class PooledParticleSystem {
  private readonly slots: PooledParticle[];
  private cursor = 0;

  constructor(capacity = 280) {
    this.slots = Array.from({ length: capacity }, () => ({
      active: false,
      kind: "pixel",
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

  emitBurst(burst: ParticleBurstDescriptor | null, kind: "spark" | "pixel" | "shard" = "pixel"): void {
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

  emitOne(opts: Omit<PooledParticle, "active" | "ageSec">): void {
    const slot = this.nextSlot();
    slot.active = true;
    slot.ageSec = 0;
    slot.kind = opts.kind;
    slot.x = opts.x;
    slot.y = opts.y;
    slot.vx = opts.vx;
    slot.vy = opts.vy;
    slot.radius = opts.radius;
    slot.lifetimeSec = opts.lifetimeSec;
    slot.color = opts.color;
    slot.alpha = opts.alpha;
    slot.gravity = opts.gravity;
    slot.drag = opts.drag;
  }

  emitRing(x: number, y: number, maxRadius: number, color: number, lifetimeSec = 0.28): void {
    this.emitOne({
      kind: "ring",
      x,
      y,
      vx: 0,
      vy: 0,
      radius: maxRadius,
      lifetimeSec,
      color,
      alpha: 0.92,
      gravity: 0,
      drag: 1,
    });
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
        const r = Math.max(4, slot.radius * (0.24 + 0.76 * t));
        gfx.lineStyle(Math.max(1.5, 3.2 * (1 - t * 0.65)), slot.color, alpha);
        gfx.strokeCircle(slot.x, slot.y, r);
      } else if (slot.kind === "steam") {
        const sz = Math.round(slot.radius * (0.7 + t * 1.4));
        gfx.fillStyle(slot.color, alpha * 0.45);
        gfx.fillRect(Math.round(slot.x - sz * 0.5), Math.round(slot.y - sz * 0.5), sz, sz);
      } else if (slot.kind === "shard") {
        const sz = Math.max(2, Math.round(slot.radius * (1 - t * 0.35)));
        gfx.fillStyle(slot.color, alpha);
        gfx.fillRect(Math.round(slot.x - sz * 0.5), Math.round(slot.y - sz * 0.5), sz, sz);
        gfx.fillStyle(0xffffff, alpha * 0.7);
        gfx.fillRect(Math.round(slot.x - sz * 0.5), Math.round(slot.y - sz * 0.5), Math.max(1, sz >> 1), Math.max(1, sz >> 1));
      } else if (slot.kind === "spark") {
        const r = Math.max(1.5, slot.radius * (1 - t * 0.5));
        const tailX = slot.x - slot.vx * 0.024;
        const tailY = slot.y - slot.vy * 0.024;
        gfx.lineStyle(Math.max(1.4, r), slot.color, alpha * 0.85);
        gfx.lineBetween(slot.x, slot.y, tailX, tailY);
        gfx.fillStyle(0xffffff, alpha * 0.9);
        gfx.fillRect(Math.round(slot.x - 1), Math.round(slot.y - 1), 2, 2);
      } else {
        const sz = Math.max(2, Math.round(slot.radius * 2 * (1 - t * 0.45)));
        gfx.fillStyle(slot.color, alpha);
        gfx.fillRect(Math.round(slot.x - sz * 0.5), Math.round(slot.y - sz * 0.5), sz, sz);
      }
    }
  }

  clear(): void {
    for (const slot of this.slots) slot.active = false;
  }

  activeCount(): number {
    let count = 0;
    for (const slot of this.slots) if (slot.active) count++;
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
  private hoverCarGfx!: Phaser.GameObjects.Graphics;
  private midNeonGfx!: Phaser.GameObjects.Graphics;
  private worldGfx!: Phaser.GameObjects.Graphics;
  private scarfGfx!: Phaser.GameObjects.Graphics;
  private fxGfx!: Phaser.GameObjects.Graphics;
  private rainGfx!: Phaser.GameObjects.Graphics;

  private moonSprite: Phaser.GameObjects.Image | null = null;
  private farCityTile: Phaser.GameObjects.TileSprite | null = null;
  private midCityTile: Phaser.GameObjects.TileSprite | null = null;
  private heroSprite: Phaser.GameObjects.Image | null = null;
  private portalArchSprite: Phaser.GameObjects.Image | null = null;

  private roofFacades = new Map<string, Phaser.GameObjects.TileSprite>();
  private staticProps: Phaser.GameObjects.Image[] = [];
  private checkpointSprites = new Map<string, Phaser.GameObjects.Image>();
  private springSprites = new Map<string, Phaser.GameObjects.Image>();
  private crystalSprites = new Map<string, Phaser.GameObjects.Image>();
  private coinSprites = new Map<string, Phaser.GameObjects.Image>();
  private dashGhostSprites: Phaser.GameObjects.Image[] = [];
  private readonly dashGhosts: DashGhostSlot[] = [];

  private pixelArtBaked = false;
  private heroLoaded = false;
  private sceneReady = false;
  private selectedObjectId: string | null = null;
  private scarfColorHex = 0xff2e4c;
  private trailGlowEnabled = true;

  private accumMs = 0;
  private renderTimeSec = 0;
  private lastFrameDtSec = FIXED_DT;
  private runAnimPhase = 0;
  private dashGhostCooldownSec = 0;
  private dashGhostColorIdx = 0;
  private steamEmitAccumSec = 0;
  private builtCourseSignature = "";

  private camSmoothX = 210;
  private camSmoothY = 278;
  private readonly presentation: FixedStepPresentation<PresentationPose>;

  private readonly juice: Juice2D<SimInput>;
  private readonly particlePool = new PooledParticleSystem(280);
  private lastJuiceSnap: Juice2DStepSnapshot<SimInput> | null = null;

  private readonly scarfNodes: ScarfNode[] = [];
  private readonly rainDrops: RainDrop[] = [];
  private readonly rainSplashes: RainSplash[] = [];
  private readonly hoverCars: HoverCar[] = [];

  constructor(
    private readonly sim: PixelDashSim,
    private readonly readInput: () => SimInput,
    private readonly onEvents: (events: SimEvent[]) => void,
    private readonly heroUrl?: string,
  ) {
    super("PixelDashScene");
    this.juice = createJuice2D<SimInput>({
      reducedMotion: Boolean(sim.tuning.reducedMotion),
      shake: { maxOffsetX: 14, maxOffsetY: 12, maxAngleRad: 0.025, decayPerSec: 2.5 },
      squash: { stiffness: 320, damping: 16 },
      flashColor: "#ffffff",
    });

    const p = sim.state.player;
    this.camSmoothX = p.x + 120;
    this.camSmoothY = 282;
    this.presentation = createFixedStepPresentation<PresentationPose>(
      { playerX: p.x, playerY: p.y, camX: this.camSmoothX, camY: this.camSmoothY },
      (src) => ({ ...src }),
      (prev, latest, alpha) => ({
        playerX: lerpPresentationValue(prev.playerX, latest.playerX, alpha),
        playerY: lerpPresentationValue(prev.playerY, latest.playerY, alpha),
        camX: lerpPresentationValue(prev.camX, latest.camX, alpha),
        camY: lerpPresentationValue(prev.camY, latest.camY, alpha),
      }),
    );

    this.resetScarf(p.x, p.y - 6);
    this.initAmbientSystems();
  }

  private initAmbientSystems(): void {
    this.rainDrops.length = 0;
    for (let i = 0; i < 96; i++) {
      const layer: 0 | 1 = i < 56 ? 0 : 1;
      const hash = ((i + 1) * 2654435761) >>> 0;
      this.rainDrops.push({
        x: ((hash & 0xffff) / 65536) * 1.35,
        y: ((hash >>> 16) / 65536),
        speed: layer === 0 ? 0.85 + (i % 5) * 0.08 : 1.28 + (i % 4) * 0.11,
        len: layer === 0 ? 14 : 22,
        layer,
      });
    }

    this.rainSplashes.length = 0;
    for (let i = 0; i < 28; i++) {
      this.rainSplashes.push({ active: false, x: 0, y: 0, ageSec: 0, lifetimeSec: 0.22 });
    }

    this.dashGhosts.length = 0;
    for (let i = 0; i < 10; i++) {
      this.dashGhosts.push({
        active: false,
        x: 0,
        y: 0,
        flipX: false,
        pose: "dash-0",
        colorHex: "2ef8ff",
        ageSec: 0,
        lifetimeSec: 0.24,
        scaleX: 1,
        scaleY: 1,
      });
    }

    this.hoverCars.length = 0;
    const carDefs: HoverCar[] = [
      { laneYFrac: 0.44, speed: 58, dir: 1, offset: 0.12, length: 16, color: 0x2ef8ff, trailColor: 0x2ef8ff },
      { laneYFrac: 0.49, speed: 74, dir: -1, offset: 0.56, length: 18, color: 0xff3b5c, trailColor: 0xff2e93 },
      { laneYFrac: 0.53, speed: 46, dir: 1, offset: 0.78, length: 14, color: 0xffbe3b, trailColor: 0xff7b2e },
      { laneYFrac: 0.58, speed: 92, dir: -1, offset: 0.28, length: 20, color: 0x2ef8ff, trailColor: 0x3cffb5 },
      { laneYFrac: 0.62, speed: 64, dir: 1, offset: 0.42, length: 16, color: 0xff4d88, trailColor: 0xff2e93 },
      { laneYFrac: 0.47, speed: 52, dir: 1, offset: 0.88, length: 13, color: 0xffd94a, trailColor: 0xffbe3b },
      { laneYFrac: 0.55, speed: 82, dir: -1, offset: 0.04, length: 17, color: 0x2ef8ff, trailColor: 0x4cb4ff },
    ];
    for (const c of carDefs) this.hoverCars.push(c);
  }

  private resetScarf(anchorX: number, anchorY: number): void {
    this.scarfNodes.length = 0;
    for (let i = 0; i < 8; i++) {
      this.scarfNodes.push({ x: anchorX - i * 4.5, y: anchorY + i * 0.4 });
    }
  }

  preload(): void {
    if (this.heroUrl) this.load.image("hero-fox", this.heroUrl);
  }

  create(): void {
    this.pixelArtBaked = bakeAllPixelDashTextures(this);
    this.heroLoaded = this.textures.exists("hero-fox") || this.pixelArtBaked;

    const w = this.cameras.main.width || 1280;
    const h = this.cameras.main.height || 720;

    this.farBgGfx = this.add.graphics().setDepth(0).setScrollFactor(0);
    if (this.textures.exists("px-moon")) {
      this.moonSprite = this.add.image(w * 0.78, 108, "px-moon").setDepth(0.5).setScrollFactor(0);
    }
    if (this.textures.exists("px-far-city")) {
      this.farCityTile = this.add
        .tileSprite(0, h, w, 272, "px-far-city")
        .setOrigin(0, 1)
        .setDepth(1)
        .setScrollFactor(0);
    }
    this.hoverCarGfx = this.add.graphics().setDepth(1.5).setScrollFactor(0);

    if (this.textures.exists("px-mid-city")) {
      this.midCityTile = this.add
        .tileSprite(0, h, w, 296, "px-mid-city")
        .setOrigin(0, 1)
        .setDepth(2)
        .setScrollFactor(0);
    }
    this.midNeonGfx = this.add.graphics().setDepth(2.5).setScrollFactor(0);

    this.worldGfx = this.add.graphics().setDepth(3.5);
    this.scarfGfx = this.add.graphics().setDepth(7);
    this.fxGfx = this.add.graphics().setDepth(11);
    this.rainGfx = this.add.graphics().setDepth(14).setScrollFactor(0);

    // Pooled dash afterimage sprites
    this.dashGhostSprites = [];
    const defaultGhostKey = this.textures.exists("px-hero-dash-0") ? "px-hero-dash-0" : "hero-fox";
    for (let i = 0; i < this.dashGhosts.length; i++) {
      const img = this.add
        .image(0, 0, defaultGhostKey)
        .setOrigin(0.5, 0.93)
        .setDepth(6)
        .setVisible(false);
      this.dashGhostSprites.push(img);
    }

    // Hero animated pixel sprite (anchored near feet at y=0.93 so Squash & Stretch stays grounded!)
    const initialHeroTex = this.textures.exists("px-hero-idle-0")
      ? "px-hero-idle-0"
      : this.textures.exists("hero-fox")
        ? "hero-fox"
        : null;
    if (initialHeroTex) {
      this.heroSprite = this.add
        .image(90, 360, initialHeroTex)
        .setOrigin(0.5, 0.93)
        .setDepth(8);
      if (initialHeroTex === "hero-fox") {
        this.heroSprite.setDisplaySize(HERO_FRAME_W, HERO_FRAME_H);
      }
    }

    this.cameras.main.setBackgroundColor("#080a1c");
    this.rebuildWorldSprites();
    this.resetPresentationToSim();
    this.sceneReady = true;
  }

  private rebuildWorldSprites(): void {
    if (!this.add || !this.textures) return;
    const s = this.sim.state;
    const sig = `${s.seed}:${s.platforms.length}:${s.lanterns.length}:${s.crystals.length}:${s.jumpPads.length}`;
    if (sig === this.builtCourseSignature) return;
    this.builtCourseSignature = sig;

    for (const sp of this.roofFacades.values()) sp.destroy();
    this.roofFacades.clear();
    for (const sp of this.staticProps) sp.destroy();
    this.staticProps.length = 0;
    for (const sp of this.checkpointSprites.values()) sp.destroy();
    this.checkpointSprites.clear();
    for (const sp of this.springSprites.values()) sp.destroy();
    this.springSprites.clear();
    for (const sp of this.crystalSprites.values()) sp.destroy();
    this.crystalSprites.clear();
    for (const sp of this.coinSprites.values()) sp.destroy();
    this.coinSprites.clear();
    if (this.portalArchSprite) {
      this.portalArchSprite.destroy();
      this.portalArchSprite = null;
    }

    // 1. Rooftop facade TileSprites & props
    const hasFacade = this.textures.exists("px-roof-facade");
    for (const plat of s.platforms) {
      if ((plat.kind === "rooftop" || plat.kind === "wall") && hasFacade) {
        const tile = this.add
          .tileSprite(plat.x, plat.y + 8, plat.w, Math.max(16, plat.h - 8), "px-roof-facade")
          .setOrigin(0, 0)
          .setDepth(3);
        this.roofFacades.set(plat.id, tile);
      }
      for (const prop of plat.props) {
        const wx = plat.x + prop.offsetX;
        const wy = plat.y;
        if (prop.kind === "water-tower" && this.textures.exists("px-water-tower")) {
          this.staticProps.push(this.add.image(wx, wy, "px-water-tower").setOrigin(0.5, 1).setDepth(3.2));
        } else if (prop.kind === "ac-unit" && this.textures.exists("px-ac-unit")) {
          this.staticProps.push(this.add.image(wx, wy, "px-ac-unit").setOrigin(0.5, 1).setDepth(3.3));
        } else if (prop.kind === "steam-vent" && this.textures.exists("px-steam-vent")) {
          this.staticProps.push(this.add.image(wx, wy, "px-steam-vent").setOrigin(0.5, 1).setDepth(3.3));
        } else if (prop.kind === "billboard") {
          const key = `px-billboard-${prop.accent ?? plat.accent}`;
          const finalKey = this.textures.exists(key) ? key : "px-billboard-cyan";
          if (this.textures.exists(finalKey)) {
            this.staticProps.push(this.add.image(wx, wy, finalKey).setOrigin(0.5, 1).setDepth(3.2));
          }
        }
      }
    }

    // 2. Checkpoints
    if (this.textures.exists("px-cp-off")) {
      for (const cp of s.checkpoints) {
        this.checkpointSprites.set(
          cp.id,
          this.add.image(cp.x, cp.y, cp.activated ? "px-cp-on" : "px-cp-off").setOrigin(0.5, 1).setDepth(4),
        );
      }
    }

    // 3. Jump Pads
    if (this.textures.exists("px-spring-idle")) {
      for (const pad of s.jumpPads) {
        this.springSprites.set(
          pad.id,
          this.add.image(pad.x, pad.y, "px-spring-idle").setOrigin(0.5, 1).setDepth(4.5),
        );
      }
    }

    // 4. Dash Crystals
    if (this.textures.exists("px-crystal-0")) {
      for (const crys of s.crystals) {
        this.crystalSprites.set(
          crys.id,
          this.add.image(crys.x, crys.y, "px-crystal-0").setOrigin(0.5, 0.5).setDepth(5),
        );
      }
    }

    // 5. Star Coins
    if (this.textures.exists("px-coin-0")) {
      for (const lan of s.lanterns) {
        const key = lan.bonus && this.textures.exists("px-coin-bonus-0") ? "px-coin-bonus-0" : "px-coin-0";
        this.coinSprites.set(lan.id, this.add.image(lan.x, lan.y, key).setOrigin(0.5, 0.5).setDepth(5));
      }
    }

    // 6. Neon Portal Arch at Goal
    if (this.textures.exists("px-portal-arch")) {
      this.portalArchSprite = this.add
        .image(s.goal.x, s.goal.y + 56, "px-portal-arch")
        .setOrigin(0.5, 1)
        .setDepth(4.2);
    }
  }

  isSceneReady(): boolean { return this.sceneReady; }
  isHeroTextureLoaded(): boolean { return this.heroLoaded; }
  setSelectedObjectId(id: string | null): void { this.selectedObjectId = id; }
  getJuice(): Juice2D<SimInput> { return this.juice; }
  getJuiceSnapshot(): Juice2DStepSnapshot<SimInput> | null { return this.lastJuiceSnap; }
  getParticleCount(): number { return this.particlePool.activeCount(); }
  syncAfterExternalStep(): void { this.stepCameraAndPresentation(); }

  applyObjectPropOverride(objectId: string, patch: Record<string, unknown>): void {
    if (objectId !== "hero-fox") return;
    if (typeof patch.scarfAccent === "string") {
      this.scarfColorHex = parseHexColor(patch.scarfAccent, 0xff2e4c);
    }
    if (typeof patch.trailGlow === "boolean") {
      this.trailGlowEnabled = patch.trailGlow;
    }
  }

  private resetPresentationToSim(): void {
    const p = this.sim.state.player;
    const camWidth = this.cameras?.main?.width ?? 1280;
    const isMenuDesktop = this.sim.state.phase === "menu" && camWidth >= 700;
    this.camSmoothX = isMenuDesktop ? p.x - 48 : p.x + 120;
    this.camSmoothY = Math.max(185, Math.min(295, p.y - 45));
    this.presentation.reset({
      playerX: p.x,
      playerY: p.y,
      camX: this.camSmoothX,
      camY: this.camSmoothY,
    });
    this.resetScarf(p.x - p.facing * 4, p.y - 6);
    for (const g of this.dashGhosts) g.active = false;
  }

  handleJuiceEvents(events: SimEvent[]): void {
    const reduced = Boolean(this.sim.tuning.reducedMotion);
    this.juice.setReducedMotion(reduced);
    const s = this.sim.state;

    for (const ev of events) {
      if (ev.event === "game_start" || ev.event === "game_restart") {
        this.juice.reset();
        this.particlePool.clear();
        this.resetPresentationToSim();
        if (this.sceneReady) this.rebuildWorldSprites();
        continue;
      }

      const ex = ev.x ?? s.player.x;
      const ey = ev.y ?? s.player.y;

      if (ev.cue === "footstep") {
        if (!reduced) {
          this.particlePool.emitOne({
            kind: "pixel",
            x: ex - s.player.facing * 5,
            y: ey - 2,
            vx: -s.player.facing * 35,
            vy: -26,
            radius: 1.5,
            lifetimeSec: 0.22,
            color: 0x7dd3fc,
            alpha: 0.65,
            gravity: 140,
            drag: 0.9,
          });
        }
        continue;
      }

      if (ev.cue === "land") {
        this.juice.squash.impulse(1.26, 0.78);
        if (!reduced) this.juice.shake.addTrauma(0.06);
        const dust = createParticleBurst({
          x: ex,
          y: ey - 2,
          intensity: "light",
          count: 7,
          directionRad: -Math.PI / 2,
          spreadRad: 2.1,
          speedMin: 45,
          speedMax: 125,
          gravity: 250,
          colors: ["#2ef8ff", "#94a3b8", "#fff0d6"],
          reducedMotion: reduced,
        });
        this.particlePool.emitBurst(dust, "pixel");
        continue;
      }

      if (ev.cue === "wall_slide") {
        if (!reduced) {
          this.particlePool.emitOne({
            kind: "spark",
            x: ex,
            y: ey - 2,
            vx: -s.player.wallSlideDir * 55,
            vy: -45 - (s.tick % 3) * 15,
            radius: 2,
            lifetimeSec: 0.22,
            color: s.tick % 24 === 0 ? 0xffbe3b : 0x2ef8ff,
            alpha: 0.9,
            gravity: 220,
            drag: 0.92,
          });
        }
        continue;
      }

      if (ev.cue === "dash") {
        // Punchy 40ms Celeste/Katana ZERO dash burst + shockwave ring + rainbow trail!
        if (!reduced) {
          this.juice.hitStop.trigger(40);
          this.juice.shake.addTrauma(0.24);
          this.particlePool.emitRing(ex, ey, 54, 0x2ef8ff, 0.26);
          this.particlePool.emitRing(ex, ey, 34, 0xff2e93, 0.2);
        }
        this.juice.squash.impulse(1.32, 0.74);
        this.dashGhostCooldownSec = 0;
        this.dashGhostColorIdx = 0;
        const burst = createParticleBurst({
          x: ex - s.player.dashDirX * 14,
          y: ey - s.player.dashDirY * 14,
          intensity: "medium",
          count: 14,
          directionRad: Math.atan2(-s.player.dashDirY, -s.player.dashDirX),
          spreadRad: 0.85,
          speedMin: 90,
          speedMax: 260,
          gravity: 30,
          colors: ["#2ef8ff", "#a855f7", "#ff2e93", "#ffffff"],
          reducedMotion: reduced,
        });
        this.particlePool.emitBurst(burst, "spark");
        continue;
      }

      if (ev.cue === "jump" || ev.cue === "double_jump" || ev.cue === "wall_jump") {
        this.juice.squash.impulse(0.8, 1.26);
        const colors =
          ev.cue === "double_jump"
            ? ["#2ef8ff", "#ff2e93", "#ffffff"]
            : ev.cue === "wall_jump"
              ? ["#ffbe3b", "#2ef8ff", "#ffffff"]
              : ["#94a3b8", "#2ef8ff", "#fff0d6"];
        const burst = createParticleBurst({
          x: ex,
          y: ey,
          intensity: "light",
          count: ev.cue === "jump" ? 6 : 9,
          directionRad: ev.cue === "wall_jump" ? (s.player.facing > 0 ? 0 : Math.PI) : Math.PI / 2,
          spreadRad: 1.5,
          speedMin: 45,
          speedMax: 135,
          gravity: 210,
          colors,
          reducedMotion: reduced,
        });
        this.particlePool.emitBurst(burst, ev.cue === "jump" ? "pixel" : "spark");
        if (!reduced && ev.cue !== "jump") {
          this.particlePool.emitRing(ex, ey, 34, ev.cue === "wall_jump" ? 0xffbe3b : 0x2ef8ff, 0.22);
        }
        continue;
      }

      if (ev.cue === "spring") {
        this.juice.squash.impulse(0.72, 1.38);
        if (!reduced) {
          this.juice.shake.addTrauma(0.18);
          this.particlePool.emitRing(ex, ey, 58, 0x2effb4, 0.3);
          this.particlePool.emitRing(ex, ey, 36, 0x2ef8ff, 0.22);
        }
        const burst = createParticleBurst({
          x: ex,
          y: ey,
          intensity: "medium",
          count: 14,
          directionRad: -Math.PI / 2,
          spreadRad: 1.15,
          speedMin: 110,
          speedMax: 290,
          gravity: 160,
          colors: ["#2effb4", "#2ef8ff", "#ffffff"],
          reducedMotion: reduced,
        });
        this.particlePool.emitBurst(burst, "spark");
        continue;
      }

      if (ev.cue === "crystal") {
        if (!reduced) {
          this.juice.hitStop.trigger(32);
          this.juice.shake.addTrauma(0.18);
          this.particlePool.emitRing(ex, ey, 56, 0x2ef8ff, 0.3);
        }
        this.juice.squash.impulse(1.18, 0.86);
        const burst = createParticleBurst({
          x: ex,
          y: ey,
          intensity: "medium",
          count: 16,
          speedMin: 80,
          speedMax: 240,
          gravity: 110,
          colors: ["#2ef8ff", "#3cffb5", "#ffffff", "#fff4b8"],
          reducedMotion: reduced,
        });
        this.particlePool.emitBurst(burst, "shard");
        continue;
      }

      if (ev.cue === "crumble") {
        const burst = createParticleBurst({
          x: ex,
          y: ey,
          intensity: "light",
          count: 14,
          speedMin: 40,
          speedMax: 140,
          gravity: 420,
          colors: ["#2ef8ff", "#9efeff", "#38bdf8", "#ffffff"],
          reducedMotion: reduced,
        });
        this.particlePool.emitBurst(burst, "shard");
        continue;
      }

      if (ev.cue === "checkpoint") {
        if (!reduced) this.particlePool.emitRing(ex, ey, 62, 0x2ef8ff, 0.36);
        const burst = createParticleBurst({
          x: ex,
          y: ey,
          intensity: "light",
          count: 12,
          directionRad: -Math.PI / 2,
          spreadRad: 1.4,
          speedMin: 60,
          speedMax: 180,
          gravity: 90,
          colors: ["#2ef8ff", "#3cffb5", "#ffffff"],
          reducedMotion: reduced,
        });
        this.particlePool.emitBurst(burst, "spark");
        continue;
      }

      if (ev.event === "hazard_hit") {
        const impact = this.juice.triggerImpact("heavy", {
          x: ex,
          y: ey,
          colors: ["#ff2e4c", "#ff2e93", "#ffbe3b", "#ffffff"],
        });
        this.particlePool.emitBurst(impact.burst, "shard");
        if (!reduced) this.particlePool.emitRing(ex, ey, 66, 0xff2e4c, 0.34);
      } else if (ev.event === "upgrade_selected") {
        const impact = this.juice.triggerImpact("medium", {
          x: ex,
          y: ey,
          colors: ["#2ef8ff", "#ffbe3b", "#ff2e93", "#ffffff"],
          flash: false,
        });
        this.particlePool.emitBurst(impact.burst, "spark");
        if (!reduced) this.particlePool.emitRing(ex, ey, 72, 0x2ef8ff, 0.36);
      } else if (ev.event === "objective_hit") {
        const impact = this.juice.triggerImpact("light", {
          x: ex,
          y: ey,
          colors: ["#ffd94a", "#fffbe0", "#ff7b2e"],
          flash: false,
          squash: false,
        });
        this.particlePool.emitBurst(impact.burst, "spark");
        if (!reduced) this.particlePool.emitRing(ex, ey, 34, 0xffd94a, 0.24);
      } else if (ev.event === "run_clear") {
        this.juice.shake.addTrauma(FEEL_PRESETS.medium.trauma);
        const firework = createParticleBurst({
          x: s.goal.x,
          y: s.goal.y,
          intensity: "heavy",
          count: 34,
          gravity: 130,
          colors: ["#2ef8ff", "#ff2e93", "#ffd94a", "#3cffb5", "#ffffff"],
          reducedMotion: reduced,
        });
        this.particlePool.emitBurst(firework, "spark");
        if (!reduced) {
          this.particlePool.emitRing(s.goal.x, s.goal.y, 118, 0x2ef8ff, 0.55);
          this.particlePool.emitRing(s.goal.x, s.goal.y, 82, 0xff2e93, 0.45);
        }
      } else if (ev.event === "run_fail") {
        this.juice.shake.addTrauma(FEEL_PRESETS.heavy.trauma);
        this.juice.flash.trigger(FEEL_PRESETS.heavy.flashMs);
      }
    }
  }

  private stepCameraAndPresentation(): void {
    const s = this.sim.state;
    const p = s.player;
    const camWidth = this.cameras?.main?.width ?? 1280;
    const isMenuDesktop = s.phase === "menu" && camWidth >= 700;
    const lookAheadX = isMenuDesktop ? -48 : camWidth < 540 ? p.facing * 36 + 18 : p.facing * 88 + 46;
    const targetCamX = isMenuDesktop ? p.x + lookAheadX : Math.max(120, p.x + lookAheadX);
    const targetCamY = Math.max(168, Math.min(296, p.y - 44));

    if (p.justTeleported) {
      this.camSmoothX = targetCamX;
      this.camSmoothY = targetCamY;
      this.presentation.reset({
        playerX: p.x,
        playerY: p.y,
        camX: this.camSmoothX,
        camY: this.camSmoothY,
      });
      this.resetScarf(p.x - p.facing * 4, p.y - 6);
      return;
    }

    this.camSmoothX += (targetCamX - this.camSmoothX) * 0.14;
    this.camSmoothY += (targetCamY - this.camSmoothY) * 0.11;
    this.presentation.capture({
      playerX: p.x,
      playerY: p.y,
      camX: this.camSmoothX,
      camY: this.camSmoothY,
    });
  }

  update(_time: number, delta: number): void {
    const clamped = Math.min(delta, 50);
    const frameDtSec = clamped / 1000;
    this.lastFrameDtSec = frameDtSec;
    this.renderTimeSec += frameDtSec;
    this.accumMs += clamped;
    const stepMs = 1000 / 60;
    const stepDt = FIXED_DT;
    this.juice.setReducedMotion(Boolean(this.sim.tuning.reducedMotion));

    while (this.accumMs >= stepMs) {
      this.accumMs -= stepMs;
      this.lastJuiceSnap = this.juice.step(stepDt);
      // Hit-stop affects presentation. Live and headless paths consume identical simulation inputs.
      const evs = this.sim.step(this.readInput());
      if (evs.length > 0) {
        this.handleJuiceEvents(evs);
        this.onEvents(evs);
      }
      this.stepCameraAndPresentation();
      if (this.sim.state.phase !== "playing" && this.juice.hitStop.active) {
        this.juice.hitStop.reset();
      }
    }

    if (!this.lastJuiceSnap?.hitStop.combatFrozen) {
      this.particlePool.step(frameDtSec);
      this.stepPresentationEffects(frameDtSec);
    }
    this.drawWorld();
  }

  private resolveHeroPose(): HeroPoseKey {
    const p = this.sim.state.player;
    if (p.dashTicksLeft > 0) {
      return Math.floor(this.renderTimeSec * 24) % 2 === 0 ? "dash-0" : "dash-1";
    }
    if (p.wallSlideDir !== 0) {
      return Math.floor(this.renderTimeSec * 12) % 2 === 0 ? "wall-0" : "wall-1";
    }
    if (p.flipTicksLeft > 0) {
      const idx = Math.floor(this.renderTimeSec * 26) % 4;
      return `flip-${idx}` as HeroPoseKey;
    }
    if (!p.grounded) {
      if (p.vy < 45) return p.vy < -220 ? "jump-0" : "jump-1";
      return Math.floor(this.renderTimeSec * 10) % 2 === 0 ? "fall-0" : "fall-1";
    }
    if (p.landSquashTicks > 0 && Math.abs(p.vx) < 95) {
      return "land-0";
    }
    if (Math.abs(p.vx) > 22) {
      const idx = Math.floor(this.runAnimPhase) % 8;
      return `run-${idx}` as HeroPoseKey;
    }
    const idleIdx = Math.floor(this.renderTimeSec * 4.5) % 4;
    return `idle-${idleIdx}` as HeroPoseKey;
  }

  private stepPresentationEffects(dtSec: number): void {
    const s = this.sim.state;
    const p = s.player;
    const reduced = Boolean(this.sim.tuning.reducedMotion);

    // Advance 8-frame run phase smoothly at native 120Hz rate!
    if (p.grounded && Math.abs(p.vx) > 22) {
      this.runAnimPhase += (Math.abs(p.vx) / 270) * 14.5 * dtSec;
    }

    // Update rainbow dash ghosts
    for (const g of this.dashGhosts) {
      if (!g.active) continue;
      g.ageSec += dtSec;
      if (g.ageSec >= g.lifetimeSec) g.active = false;
    }

    if (this.trailGlowEnabled && !reduced && s.phase === "playing" && p.dashTicksLeft > 0) {
      this.dashGhostCooldownSec -= dtSec;
      if (this.dashGhostCooldownSec <= 0) {
        this.dashGhostCooldownSec = 0.026;
        const slot = this.dashGhosts.find((g) => !g.active) ?? this.dashGhosts[0]!;
        const pose = this.resolveHeroPose();
        slot.active = true;
        slot.ageSec = 0;
        slot.lifetimeSec = 0.24;
        slot.x = p.x;
        slot.y = p.y + PLAYER_HALF_H;
        slot.flipX = p.facing < 0;
        slot.pose = pose;
        slot.colorHex = DASH_RAINBOW_HEX[this.dashGhostColorIdx % DASH_RAINBOW_HEX.length]!;
        slot.scaleX = 1.08;
        slot.scaleY = 0.92;
        this.dashGhostColorIdx += 1;

        this.particlePool.emitOne({
          kind: "spark",
          x: p.x - p.dashDirX * 12,
          y: p.y + (Math.sin(this.renderTimeSec * 45) * 6),
          vx: -p.dashDirX * 120,
          vy: -p.dashDirY * 90 + Math.cos(this.renderTimeSec * 33) * 35,
          radius: 2.2,
          lifetimeSec: 0.2,
          color: parseHexColor(slot.colorHex, 0x2ef8ff),
          alpha: 0.9,
          gravity: 10,
          drag: 0.92,
        });
      }
    }

    // Update steam vent plumes cleanly at 120Hz!
    this.steamEmitAccumSec += dtSec;
    if (this.steamEmitAccumSec >= 0.14 && !reduced) {
      this.steamEmitAccumSec = 0;
      const camX = this.camSmoothX;
      for (const plat of s.platforms) {
        for (const prop of plat.props) {
          if (prop.kind !== "steam-vent") continue;
          const vx = plat.x + prop.offsetX;
          if (Math.abs(vx - camX) > 760) continue;
          // Intermittent rhythmic bursts per vent
          const cycle = (this.renderTimeSec + vx * 0.013) % 3.2;
          if (cycle < 1.35) {
            this.particlePool.emitOne({
              kind: "steam",
              x: vx + Math.sin(this.renderTimeSec * 12 + vx) * 3,
              y: plat.y - 12,
              vx: -18 + Math.sin(this.renderTimeSec * 5 + vx) * 14,
              vy: -52 - (cycle * 16),
              radius: 5.5,
              lifetimeSec: 0.72,
              color: 0xdbeafe,
              alpha: 0.55,
              gravity: -18,
              drag: 0.97,
            });
          }
        }
      }
    }

    // Update rain splashes
    for (const sp of this.rainSplashes) {
      if (!sp.active) continue;
      sp.ageSec += dtSec;
      if (sp.ageSec >= sp.lifetimeSec) sp.active = false;
    }
  }

  private stepScarfPhysics(anchorX: number, anchorY: number, dtSec: number): void {
    const p = this.sim.state.player;
    const head = this.scarfNodes[0]!;
    head.x = anchorX;
    head.y = anchorY;

    const windX = -p.facing * (p.dashTicksLeft > 0 ? 340 : 125 + Math.abs(p.vx) * 0.55);
    const windY = -12 + Math.sin(this.renderTimeSec * 15) * 28 - p.vy * 0.18;
    const segLen = p.dashTicksLeft > 0 ? 6.2 : 4.8;
    const damp = Math.min(1, dtSec * 18);

    for (let i = 1; i < this.scarfNodes.length; i++) {
      const prev = this.scarfNodes[i - 1]!;
      const cur = this.scarfNodes[i]!;
      const flutter = Math.sin(this.renderTimeSec * 18 - i * 0.85) * (1.2 + i * 0.45);
      cur.x += (windX * dtSec * 0.65) * damp;
      cur.y += (windY * dtSec * 0.45 + flutter * 0.35) * damp;

      const dx = cur.x - prev.x;
      const dy = cur.y - prev.y;
      const dist = Math.hypot(dx, dy) || 0.001;
      cur.x = prev.x + (dx / dist) * segLen;
      cur.y = prev.y + (dy / dist) * segLen;
    }
  }

  private drawParallaxBackdrop(camScrollX: number, camScrollY: number, w: number, h: number): void {
    this.farBgGfx.clear();
    this.hoverCarGfx.clear();
    this.midNeonGfx.clear();

    // Layer 1: Rich 14-band nocturnal indigo -> deep violet -> neon magenta/rose horizon sky!
    const skyColors = [
      0x080a1c, 0x0c0e26, 0x111233, 0x171640,
      0x20184d, 0x2b1b59, 0x391f63, 0x4b226b,
      0x63256d, 0x802a6c, 0x9e3269, 0x76295c,
      0x391d4a, 0x16122e,
    ] as const;
    const bandH = Math.ceil(h / skyColors.length) + 1;
    for (let i = 0; i < skyColors.length; i++) {
      this.farBgGfx.fillStyle(skyColors[i]!, 1);
      this.farBgGfx.fillRect(0, Math.floor((h / skyColors.length) * i), w, bandH);
    }

    // Pixel-art twinkling stars across upper twilight dome
    const starSpan = 220;
    const starOffX = ((camScrollX * 0.05) % starSpan + starSpan) % starSpan;
    for (let sx = -starOffX; sx <= w + starSpan; sx += starSpan) {
      const stars = [
        { dx: 28, y: h * 0.08, c: 0xfff4d6, phase: 0.2, big: true },
        { dx: 82, y: h * 0.16, c: 0x9efeff, phase: 1.4, big: false },
        { dx: 136, y: h * 0.06, c: 0xffb3d9, phase: 2.6, big: true },
        { dx: 184, y: h * 0.21, c: 0xfff4d6, phase: 3.9, big: false },
        { dx: 54, y: h * 0.25, c: 0xc4b5fd, phase: 5.1, big: false },
      ];
      for (const st of stars) {
        const twinkle = 0.45 + 0.55 * Math.sin(this.renderTimeSec * 2.6 + st.phase + sx * 0.01);
        const px = Math.round(sx + st.dx);
        const py = Math.round(st.y);
        this.farBgGfx.fillStyle(st.c, twinkle);
        if (st.big) {
          this.farBgGfx.fillRect(px - 1, py - 1, 2, 2);
          this.farBgGfx.fillRect(px - 3, py, 6, 1);
          this.farBgGfx.fillRect(px, py - 3, 1, 6);
        } else {
          this.farBgGfx.fillRect(px, py, 2, 2);
        }
      }
    }

    // Crisp pixel Full Moon positioned smoothly at parallax 0.03x
    if (this.moonSprite) {
      const moonX = w * 0.78 - ((camScrollX * 0.025) % (w * 0.25));
      const moonY = Math.max(76, h * 0.17 - camScrollY * 0.03);
      this.moonSprite.setPosition(Math.round(moonX), Math.round(moonY));
    }

    // Drifting billowing stepped pixel-art clouds rim-lit from city glow below (120Hz drift!)
    const cloudSpan = 460;
    const cloudDrift = this.renderTimeSec * 11;
    const cloudOffX = ((camScrollX * 0.08 + cloudDrift) % cloudSpan + cloudSpan) % cloudSpan;
    for (let cx = -cloudOffX - 80; cx <= w + cloudSpan; cx += cloudSpan) {
      const drawCloud = (x: number, y: number, cw: number, ch: number) => {
        const ix = Math.round(x);
        const iy = Math.round(y);
        // Stepped cumulus silhouette puffs
        this.farBgGfx.fillStyle(0x2d1e54, 0.56);
        this.farBgGfx.fillRect(ix + Math.round(cw * 0.24), iy - 12, Math.round(cw * 0.32), 12);
        this.farBgGfx.fillRect(ix + Math.round(cw * 0.48), iy - 16, Math.round(cw * 0.28), 16);
        this.farBgGfx.fillRect(ix + 14, iy - 6, cw - 28, ch + 4);
        this.farBgGfx.fillRect(ix, iy, cw, ch);
        // Soft twilight magenta/rose underglow along bottom edge
        this.farBgGfx.fillStyle(0x6e326e, 0.48);
        this.farBgGfx.fillRect(ix + 6, iy + ch - 6, cw - 12, 6);
        this.farBgGfx.fillStyle(0xff74a6, 0.28);
        this.farBgGfx.fillRect(ix + 14, iy + ch - 2, cw - 28, 2);
      };
      drawCloud(cx + 24, h * 0.21, 168, 16);
      drawCloud(cx + 246, h * 0.30, 192, 18);
    }

    // Layer 2: Far cyber megatowers TileSprite (0.16x)
    if (this.farCityTile) {
      const farH = Math.min(272, Math.max(210, Math.round(h * 0.44)));
      if (this.farCityTile.width !== w || this.farCityTile.height !== farH) {
        this.farCityTile.setSize(w, farH);
      }
      this.farCityTile.setPosition(0, h - Math.round(h * 0.06));
      this.farCityTile.tilePositionX = camScrollX * 0.16;
    }

    // Layer 2.5: Floating mini hover-car traffic lanes gliding continuously at 120Hz!
    const reduced = Boolean(this.sim.tuning.reducedMotion);
    for (const car of this.hoverCars) {
      const span = w + 260;
      const travel = (this.renderTimeSec * car.speed * car.dir - camScrollX * 0.24) + car.offset * span;
      const wrapped = ((travel % span) + span) % span - 130;
      const cy = Math.round(h * car.laneYFrac);
      const cx = Math.round(wrapped);
      // Soft light trail behind hover car
      const tailX = car.dir > 0 ? cx - car.length * 2.4 : cx + car.length;
      if (!reduced) {
        this.hoverCarGfx.fillStyle(car.trailColor, 0.22);
        this.hoverCarGfx.fillRect(Math.round(tailX), cy, Math.round(car.length * 2.4), 2);
      }
      this.hoverCarGfx.fillStyle(0x161830, 0.92);
      this.hoverCarGfx.fillRect(cx, cy - 1, car.length, 4);
      this.hoverCarGfx.fillStyle(car.color, 0.95);
      this.hoverCarGfx.fillRect(car.dir > 0 ? cx + car.length - 4 : cx, cy, 4, 2);
      this.hoverCarGfx.fillStyle(0xffffff, 0.85);
      this.hoverCarGfx.fillRect(car.dir > 0 ? cx + car.length - 2 : cx, cy, 2, 2);
    }

    // Layer 3: Midground neon city buildings TileSprite (0.42x)
    if (this.midCityTile) {
      const midH = Math.min(296, Math.max(220, Math.round(h * 0.46)));
      if (this.midCityTile.width !== w || this.midCityTile.height !== midH) {
        this.midCityTile.setSize(w, midH);
      }
      this.midCityTile.setPosition(0, h);
      this.midCityTile.tilePositionX = camScrollX * 0.42;
    }

    // Blinking rooftop aviation beacons & neon ambiance synced cleanly over midground skyline
    const midTileW = 640;
    const midOffX = ((camScrollX * 0.42) % midTileW + midTileW) % midTileW;
    const beaconPulse = 0.3 + 0.7 * Math.max(0, Math.sin(this.renderTimeSec * 4.2));
    const beaconOffsets = [82, 286, 496];
    for (let baseX = -midOffX; baseX <= w + midTileW; baseX += midTileW) {
      for (let i = 0; i < beaconOffsets.length; i++) {
        const bx = Math.round(baseX + beaconOffsets[i]!);
        const by = Math.round(h - 246 + (i % 2) * 32);
        this.midNeonGfx.fillStyle(0xff2e5c, beaconPulse * 0.35);
        this.midNeonGfx.fillCircle(bx, by, 7);
        this.midNeonGfx.fillStyle(0xff6b8b, beaconPulse);
        this.midNeonGfx.fillRect(bx - 1, by - 1, 2, 2);
      }
    }
  }

  private drawPlatformsAndStage(camLeft: number, camRight: number): void {
    const s = this.sim.state;
    const t = this.renderTimeSec;

    for (const plat of s.platforms) {
      const tile = this.roofFacades.get(plat.id);
      if (plat.x + plat.w < camLeft - 140 || plat.x > camRight + 140) {
        if (tile) tile.setVisible(false);
        continue;
      }

      const acc = ACCENT_HEX[plat.accent];

      // 1. Crumbling Neon Glass Platform
      if (plat.kind === "crumble") {
        if (plat.crumbleState === "broken") {
          // Holographic dotted outline + subtle respawn fill bar
          const progress = 1 - plat.crumbleTimer / 180;
          this.worldGfx.lineStyle(1.5, 0x2ef8ff, 0.35 + 0.2 * Math.sin(t * 8));
          this.worldGfx.strokeRect(plat.x + 2, plat.y + 2, plat.w - 4, plat.h - 4);
          this.worldGfx.fillStyle(0x2ef8ff, 0.22);
          this.worldGfx.fillRect(plat.x + 4, plat.y + plat.h - 5, Math.round((plat.w - 8) * progress), 2);
          continue;
        }
        const shakeX = plat.crumbleState === "shaking" ? Math.sin(t * 72) * 3 : 0;
        const shakeY = plat.crumbleState === "shaking" ? Math.cos(t * 84) * 1.5 : 0;
        const gx = Math.round(plat.x + shakeX);
        const gy = Math.round(plat.y + shakeY);
        const warnFlash = plat.crumbleState === "shaking" && Math.floor(t * 18) % 2 === 0;
        const borderCol = warnFlash ? 0xff4d6d : 0x2ef8ff;
        const bodyCol = warnFlash ? 0x6b1834 : 0x164e63;

        this.worldGfx.fillStyle(bodyCol, 0.72);
        this.worldGfx.fillRect(gx, gy, plat.w, plat.h);
        // Diagonal holographic glass highlights
        this.worldGfx.fillStyle(0xd8ffff, warnFlash ? 0.45 : 0.35);
        for (let sx = gx + 10; sx < gx + plat.w - 14; sx += 26) {
          this.worldGfx.fillRect(sx, gy + 3, 10, 3);
          this.worldGfx.fillRect(sx - 4, gy + 7, 10, 3);
        }
        // Crack lines when shaking
        if (plat.crumbleState === "shaking") {
          this.worldGfx.lineStyle(2, 0xffbe3b, 0.95);
          this.worldGfx.lineBetween(gx + plat.w * 0.3, gy, gx + plat.w * 0.38, gy + plat.h);
          this.worldGfx.lineBetween(gx + plat.w * 0.65, gy, gx + plat.w * 0.58, gy + plat.h);
        }
        this.worldGfx.lineStyle(2, borderCol, 0.95);
        this.worldGfx.strokeRect(gx, gy, plat.w, plat.h);
        this.worldGfx.fillStyle(0xffffff, 0.85);
        this.worldGfx.fillRect(gx + 2, gy, plat.w - 4, 2);
        continue;
      }

      // 2. Elevated Steel Skybridge
      if (plat.kind === "bridge") {
        this.worldGfx.fillStyle(0x161b36, 0.96);
        this.worldGfx.fillRect(plat.x, plat.y, plat.w, plat.h);
        // Steel cross-truss pattern
        this.worldGfx.lineStyle(2, 0x334073, 0.9);
        for (let tx = plat.x + 4; tx < plat.x + plat.w - 16; tx += 18) {
          this.worldGfx.lineBetween(tx, plat.y + 4, tx + 16, plat.y + plat.h - 2);
          this.worldGfx.lineBetween(tx + 16, plat.y + 4, tx, plat.y + plat.h - 2);
        }
        this.worldGfx.fillStyle(acc.main, 0.95);
        this.worldGfx.fillRect(plat.x - 2, plat.y, plat.w + 4, 4);
        this.worldGfx.fillStyle(acc.bright, 0.85);
        this.worldGfx.fillRect(plat.x - 2, plat.y, plat.w + 4, 2);
        this.worldGfx.fillStyle(acc.main, 0.25);
        this.worldGfx.fillRect(plat.x, plat.y + plat.h, plat.w, 4);
        continue;
      }

      // 3. Solid Rooftops & Wall-Jump Tower Blocks
      if (tile) {
        tile.setVisible(true);
      } else {
        this.worldGfx.fillStyle(0x191f3d, 1);
        this.worldGfx.fillRect(plat.x, plat.y + 8, plat.w, plat.h - 8);
      }

      // Crisp side architectural framing & dark shadow border
      this.worldGfx.fillStyle(0x0c0f24, 0.95);
      this.worldGfx.fillRect(plat.x, plat.y + 8, 3, plat.h - 8);
      this.worldGfx.fillRect(plat.x + plat.w - 3, plat.y + 8, 3, plat.h - 8);

      // Rooftop wet concrete overhang & glowing neon roof trim!
      this.worldGfx.fillStyle(0x0d1026, 1);
      this.worldGfx.fillRect(plat.x - 5, plat.y + 7, plat.w + 10, 6);
      this.worldGfx.fillStyle(0x28325e, 1);
      this.worldGfx.fillRect(plat.x - 4, plat.y, plat.w + 8, 9);
      this.worldGfx.fillStyle(acc.main, 0.96);
      this.worldGfx.fillRect(plat.x - 4, plat.y + 6, plat.w + 8, 3);
      this.worldGfx.fillStyle(acc.bright, 0.82);
      this.worldGfx.fillRect(plat.x - 2, plat.y, plat.w + 4, 2);

      // Subtle wet rain-puddle neon reflection shimmer along rooftop top surface
      const shimmer = 0.16 + 0.14 * Math.sin(t * 4.5 + plat.x * 0.02);
      this.worldGfx.fillStyle(acc.main, shimmer);
      this.worldGfx.fillRect(plat.x + 16, plat.y + 2, Math.max(12, plat.w - 32), 2);

      // Subtle caution stripes near rooftop ledge edges
      if (plat.w >= 160) {
        this.worldGfx.fillStyle(0xffbe3b, 0.85);
        this.worldGfx.fillRect(plat.x + plat.w - 14, plat.y + 2, 4, 3);
        this.worldGfx.fillRect(plat.x + plat.w - 7, plat.y + 2, 4, 3);
      }

      // Draw crisp safety railings & antennas belonging to this platform
      for (const prop of plat.props) {
        const px = plat.x + prop.offsetX;
        if (prop.kind === "railing") {
          const rw = prop.width ?? 80;
          this.worldGfx.fillStyle(0x3a4880, 0.85);
          this.worldGfx.fillRect(px, plat.y - 16, rw, 2);
          this.worldGfx.fillRect(px, plat.y - 8, rw, 2);
          for (let rx = px; rx <= px + rw; rx += 16) {
            this.worldGfx.fillRect(rx, plat.y - 16, 2, 16);
          }
        } else if (prop.kind === "antenna") {
          this.worldGfx.fillStyle(0x4a5794, 0.9);
          this.worldGfx.fillRect(px, plat.y - 36, 2, 36);
          this.worldGfx.fillRect(px - 6, plat.y - 24, 14, 2);
          const blink = Math.sin(t * 5 + px) > 0 ? 1 : 0.25;
          this.worldGfx.fillStyle(0xff2e5c, blink);
          this.worldGfx.fillCircle(px + 1, plat.y - 37, 3);
        }
      }

      // Wall-jump tactile neon grip strips on the chimney walls (`roof-wall-l` & `roof-wall-r`)
      if (plat.id === "roof-wall-l" || plat.id === "roof-wall-r") {
        const faceX = plat.id === "roof-wall-l" ? plat.x + plat.w - 3 : plat.x;
        const glowPulse = 0.65 + 0.35 * Math.sin(t * 6);
        this.worldGfx.fillStyle(0x2ef8ff, glowPulse);
        this.worldGfx.fillRect(faceX, plat.y + 14, 3, Math.min(148, plat.h - 24));
        // Subtle upward arrow chevrons guiding wall-jumps!
        for (let cy = plat.y + 34; cy < plat.y + 145; cy += 30) {
          const arrowX = plat.id === "roof-wall-l" ? faceX + 10 : faceX - 10;
          this.worldGfx.lineStyle(2, 0x2ef8ff, 0.55 * glowPulse);
          this.worldGfx.lineBetween(arrowX - 4, cy + 4, arrowX, cy);
          this.worldGfx.lineBetween(arrowX, cy, arrowX + 4, cy + 4);
        }
      }
    }

    // Checkpoints upward holo-beam when active
    for (const cp of s.checkpoints) {
      const sp = this.checkpointSprites.get(cp.id);
      if (sp) {
        const targetTex = cp.activated ? "px-cp-on" : "px-cp-off";
        if (sp.texture?.key !== targetTex && this.textures.exists(targetTex)) sp.setTexture(targetTex);
      }
      if (cp.activated) {
        const pulse = 0.16 + 0.08 * Math.sin(t * 6);
        this.worldGfx.fillStyle(0x2ef8ff, pulse);
        this.worldGfx.fillRect(cp.x - 6, cp.y - 84, 12, 84);
        this.worldGfx.fillStyle(0xd8ffff, pulse * 1.4);
        this.worldGfx.fillRect(cp.x - 2, cp.y - 84, 4, 84);
      }
    }

    // Neon Jump Pads (glow aura + sprite swap)
    for (const pad of s.jumpPads) {
      const sp = this.springSprites.get(pad.id);
      const compressed = pad.compressTicks > 6;
      if (sp) {
        const targetTex = compressed ? "px-spring-pressed" : "px-spring-idle";
        if (sp.texture?.key !== targetTex && this.textures.exists(targetTex)) sp.setTexture(targetTex);
      }
      const glowAlpha = 0.22 + 0.14 * Math.sin(t * 7);
      this.worldGfx.fillStyle(0x2effb4, glowAlpha);
      this.worldGfx.fillCircle(pad.x, pad.y - 10, 24);
      // Rising chevron indicator above pad
      const lift = (t * 28) % 16;
      const cheY = pad.y - 22 - lift;
      this.worldGfx.lineStyle(2, 0x2effb4, Math.max(0, 0.8 - lift / 18));
      this.worldGfx.lineBetween(pad.x - 6, cheY + 4, pad.x, cheY);
      this.worldGfx.lineBetween(pad.x, cheY, pad.x + 6, cheY + 4);
    }

    // Dash Recharge Crystals (120Hz smooth float + aura + cooldown arc)
    const crysFrame = Math.floor(t * 4) % 2;
    for (const crys of s.crystals) {
      const bob = Math.sin(t * 4.2 + crys.x * 0.02) * 5.5;
      const sp = this.crystalSprites.get(crys.id);
      if (crys.active) {
        this.worldGfx.fillStyle(0x2ef8ff, 0.18 + 0.08 * Math.sin(t * 7));
        this.worldGfx.fillCircle(crys.x, crys.y + bob, 22);
        this.worldGfx.lineStyle(1.5, 0x3cffb5, 0.45);
        this.worldGfx.strokeCircle(crys.x, crys.y + bob, 16 + Math.sin(t * 6) * 2);
        if (sp) {
          const tex = `px-crystal-${crysFrame}`;
          if (sp.texture?.key !== tex && this.textures.exists(tex)) sp.setTexture(tex);
          sp.setPosition(crys.x, crys.y + bob).setAlpha(1);
        }
      } else {
        const refill = 1 - crys.respawnTicks / 150;
        this.worldGfx.lineStyle(2, 0x2ef8ff, 0.45);
        this.worldGfx.strokeCircle(crys.x, crys.y, 14 * refill);
        if (sp) {
          if (sp.texture?.key !== "px-crystal-ghost" && this.textures.exists("px-crystal-ghost")) {
            sp.setTexture("px-crystal-ghost");
          }
          sp.setPosition(crys.x, crys.y).setAlpha(0.55);
        }
      }
    }

    // Spinning Golden Star Coins / Data Chips (120Hz bob + staggered wave pixel spin!)
    for (const lan of s.lanterns) {
      const sp = this.coinSprites.get(lan.id);
      if (lan.collected) {
        if (sp) sp.setVisible(false);
        continue;
      }
      const coinFrame = Math.floor(t * 9 + lan.x * 0.025) % 6;
      const bob = Math.sin(t * 4.8 + lan.x * 0.015) * 5;
      const cy = lan.y + bob;
      const haloColor = lan.bonus ? 0xff2e93 : 0xffbe3b;
      this.worldGfx.fillStyle(haloColor, 0.2 + 0.08 * Math.sin(t * 6 + lan.x));
      this.worldGfx.fillCircle(lan.x, cy, lan.bonus ? 19 : 16);
      if (sp) {
        const key = lan.bonus ? `px-coin-bonus-${coinFrame}` : `px-coin-${coinFrame}`;
        if (sp.texture?.key !== key && this.textures.exists(key)) sp.setTexture(key);
        sp.setVisible(true).setPosition(lan.x, cy);
      } else {
        this.worldGfx.fillStyle(0xffd94a, 1);
        this.worldGfx.fillCircle(lan.x, cy, 8);
      }
      if (this.selectedObjectId === lan.id) {
        this.worldGfx.lineStyle(2, 0xffffff, 1);
        this.worldGfx.strokeCircle(lan.x, cy, 20);
      }
    }

    // Neon Pulse Lasers (clear 3-state telegraph!)
    for (const laser of s.lasers) {
      // Top & bottom emitter pods
      this.worldGfx.fillStyle(0x1d2447, 1);
      this.worldGfx.fillRect(laser.x - 8, laser.y1 - 8, 16, 10);
      this.worldGfx.fillRect(laser.x - 8, laser.y2 - 2, 16, 10);
      const ledCol = laser.mode === "active" ? 0xff2e5c : laser.mode === "warn" ? 0xffbe3b : 0x2ef8ff;
      this.worldGfx.fillStyle(ledCol, 1);
      this.worldGfx.fillRect(laser.x - 4, laser.y1 - 4, 8, 3);
      this.worldGfx.fillRect(laser.x - 4, laser.y2 + 1, 8, 3);

      if (laser.mode === "safe") {
        // Subtle dormant dashed sightline
        for (let y = laser.y1 + 6; y < laser.y2 - 4; y += 12) {
          this.worldGfx.fillStyle(0x2ef8ff, 0.2);
          this.worldGfx.fillRect(laser.x - 1, y, 2, 5);
        }
      } else if (laser.mode === "warn") {
        // Pulsing amber-magenta telegraph thickening toward ignition!
        const flash = 0.45 + 0.55 * Math.abs(Math.sin(t * 28));
        const wBeam = 2 + laser.modeProgress * 4;
        this.worldGfx.fillStyle(0xffbe3b, flash * 0.45);
        this.worldGfx.fillRect(laser.x - wBeam, laser.y1 + 2, wBeam * 2, laser.y2 - laser.y1 - 4);
        this.worldGfx.fillStyle(0xff2e93, flash * 0.9);
        this.worldGfx.fillRect(laser.x - 1, laser.y1 + 2, 2, laser.y2 - laser.y1 - 4);
        this.worldGfx.fillStyle(0xffbe3b, flash);
        this.worldGfx.fillCircle(laser.x, laser.y1 + 2, 4 + laser.modeProgress * 4);
        this.worldGfx.fillCircle(laser.x, laser.y2 - 2, 4 + laser.modeProgress * 4);
      } else {
        // Active blazing neon crimson-magenta beam!
        const jitter = Math.sin(t * 90) * 1.5;
        this.worldGfx.fillStyle(0xff2e63, 0.28);
        this.worldGfx.fillRect(laser.x - 11, laser.y1 + 2, 22, laser.y2 - laser.y1 - 4);
        this.worldGfx.fillStyle(0xff2e63, 0.95);
        this.worldGfx.fillRect(laser.x - 5 + jitter * 0.5, laser.y1 + 2, 10, laser.y2 - laser.y1 - 4);
        this.worldGfx.fillStyle(0xffffff, 0.95);
        this.worldGfx.fillRect(laser.x - 2, laser.y1 + 2, 4, laser.y2 - laser.y1 - 4);
        this.worldGfx.fillStyle(0xfff4b8, 0.95);
        this.worldGfx.fillCircle(laser.x, laser.y1 + 3, 6);
        this.worldGfx.fillCircle(laser.x, laser.y2 - 3, 6);
      }
    }

    // Spark Hazard Coils on rooftop surface
    for (const coil of s.hazardCoils) {
      this.worldGfx.fillStyle(0x1f1938, 1);
      this.worldGfx.fillRect(coil.x, coil.y - 6, coil.w, 6);
      this.worldGfx.fillStyle(0xff2e4c, 0.9);
      for (let cx = coil.x + 4; cx < coil.x + coil.w - 4; cx += 12) {
        this.worldGfx.fillRect(cx, coil.y - 9, 6, 4);
      }
      // Crackling electric arc across the coil
      this.worldGfx.lineStyle(2, 0xffbe3b, 0.9);
      const midY = coil.y - 11 - Math.abs(Math.sin(t * 32)) * 5;
      this.worldGfx.lineBetween(coil.x + 4, coil.y - 8, coil.x + coil.w * 0.35, midY);
      this.worldGfx.lineBetween(coil.x + coil.w * 0.35, midY, coil.x + coil.w * 0.7, coil.y - 13);
      this.worldGfx.lineBetween(coil.x + coil.w * 0.7, coil.y - 13, coil.x + coil.w - 4, coil.y - 8);
    }

    // Goal: Towering Neon Cyber Portal Vortex!
    const gx = s.goal.x;
    const gy = s.goal.y + 8;
    const pulse = 1 + Math.sin(t * 4.5) * 0.08;
    // Tall soft sky-pillar glow behind arch
    this.worldGfx.fillStyle(0x2ef8ff, 0.08 + 0.04 * Math.sin(t * 3));
    this.worldGfx.fillRect(gx - 28, gy - 260, 56, 308);
    this.worldGfx.fillStyle(0xff2e93, 0.06);
    this.worldGfx.fillRect(gx - 14, gy - 260, 28, 308);

    // Concentric rotating energy rings inside portal arch
    this.worldGfx.fillStyle(0x2ef8ff, 0.22);
    this.worldGfx.fillCircle(gx, gy, 32 * pulse);
    this.worldGfx.fillStyle(0xff2e93, 0.26);
    this.worldGfx.fillCircle(gx, gy, 22 * pulse);
    this.worldGfx.fillStyle(0xfffbe0, 0.85);
    this.worldGfx.fillCircle(gx, gy, 9 * pulse);

    // Orbiting pixel rune dots around portal
    for (let i = 0; i < 6; i++) {
      const a1 = t * 2.8 + (i * Math.PI * 2) / 6;
      const a2 = -t * 3.6 + (i * Math.PI * 2) / 6;
      this.worldGfx.fillStyle(0x2ef8ff, 0.92);
      this.worldGfx.fillRect(Math.round(gx + Math.cos(a1) * 26) - 2, Math.round(gy + Math.sin(a1) * 32) - 2, 4, 4);
      this.worldGfx.fillStyle(0xff2e93, 0.88);
      this.worldGfx.fillRect(Math.round(gx + Math.cos(a2) * 16) - 2, Math.round(gy + Math.sin(a2) * 20) - 2, 3, 3);
    }
    this.worldGfx.lineStyle(2.5, 0x2ef8ff, 0.78);
    this.worldGfx.strokeCircle(gx, gy, 28 * pulse);
    this.worldGfx.lineStyle(2, 0xffd94a, 0.72);
    this.worldGfx.strokeCircle(gx, gy, 18 / pulse);
  }

  private drawScarf(): void {
    this.scarfGfx.clear();
    if (this.sim.state.respawnTicksLeft > 0) return;

    const baseCol = this.scarfColorHex;
    const darkCol = darkenHex(baseCol, 0.62);
    const litCol = lightenHex(baseCol, 52);

    // Draw crisp dark outline under scarf ribbon
    for (let i = 0; i < this.scarfNodes.length - 1; i++) {
      const a = this.scarfNodes[i]!;
      const b = this.scarfNodes[i + 1]!;
      const thick = Math.max(3, 7 - i * 0.55);
      this.scarfGfx.lineStyle(thick + 2.5, 0x100b1f, 0.95);
      this.scarfGfx.lineBetween(a.x, a.y, b.x, b.y);
    }
    // Draw vibrant flame-red scarf core + highlight strand
    for (let i = 0; i < this.scarfNodes.length - 1; i++) {
      const a = this.scarfNodes[i]!;
      const b = this.scarfNodes[i + 1]!;
      const thick = Math.max(2.5, 6.2 - i * 0.5);
      const segColor = i < 2 ? litCol : i < 5 ? baseCol : darkCol;
      this.scarfGfx.lineStyle(thick, segColor, 0.98);
      this.scarfGfx.lineBetween(a.x, a.y, b.x, b.y);
    }
    // Swallow-tail tip notch
    const tail = this.scarfNodes[this.scarfNodes.length - 1]!;
    this.scarfGfx.fillStyle(baseCol, 0.95);
    this.scarfGfx.fillRect(Math.round(tail.x - 2), Math.round(tail.y - 2), 4, 4);
  }

  private drawRainAndForegroundMotes(camScrollX: number, camScrollY: number, w: number, h: number): void {
    this.rainGfx.clear();
    const reduced = Boolean(this.sim.tuning.reducedMotion);
    const s = this.sim.state;
    const t = this.renderTimeSec;

    // 1. Slanted Cyber Rain + Real-time Rooftop Splash Impacts!
    const dropCount = reduced ? 28 : this.rainDrops.length;
    for (let i = 0; i < dropCount; i++) {
      const d = this.rainDrops[i]!;
      const yNorm = (d.y + t * d.speed) % 1;
      const xNorm = ((d.x - t * d.speed * 0.24 - camScrollX * (d.layer === 1 ? 0.0005 : 0.00025)) % 1.3 + 1.3) % 1.3 - 0.1;
      const sx = xNorm * w;
      const sy = yNorm * h;
      const worldX = sx + camScrollX;
      const worldY = sy + camScrollY;

      // Check rooftop splash impact for near-plane drops
      if (d.layer === 1 && !reduced) {
        for (const plat of s.platforms) {
          if (plat.kind === "crumble" && plat.crumbleState === "broken") continue;
          if (worldX >= plat.x && worldX <= plat.x + plat.w && Math.abs(worldY - plat.y) < 10) {
            const slot = this.rainSplashes.find((sp) => !sp.active);
            if (slot) {
              slot.active = true;
              slot.x = worldX;
              slot.y = plat.y;
              slot.ageSec = 0;
              slot.lifetimeSec = 0.2;
            }
            break;
          }
        }
      }

      const color = d.layer === 1 ? 0x9efeff : 0x7c8cc4;
      const alpha = d.layer === 1 ? 0.36 : 0.2;
      this.rainGfx.lineStyle(d.layer === 1 ? 1.5 : 1, color, alpha);
      this.rainGfx.lineBetween(sx, sy, sx - d.len * 0.24, sy + d.len);
    }

    // 2. Rooftop rain splash ripples drawn in screen-space from world hits
    for (const sp of this.rainSplashes) {
      if (!sp.active) continue;
      const u = sp.ageSec / sp.lifetimeSec;
      const alpha = (1 - u) * 0.65;
      const sx = sp.x - camScrollX;
      const sy = sp.y - camScrollY;
      const spread = 2 + u * 7;
      const lift = Math.sin(u * Math.PI) * 5;
      this.rainGfx.fillStyle(0x9efeff, alpha);
      this.rainGfx.fillRect(Math.round(sx - spread), Math.round(sy - lift), 2, 2);
      this.rainGfx.fillRect(Math.round(sx + spread), Math.round(sy - lift), 2, 2);
      this.rainGfx.fillRect(Math.round(sx - spread * 0.8), Math.round(sy), Math.round(spread * 1.6), 1);
    }

    // 3. Soft drifting foreground neon motes
    if (!reduced) {
      const moteColors = [0x2ef8ff, 0xff2e93, 0xffd94a, 0x3cffb5];
      for (let i = 0; i < 16; i++) {
        const mx = (((i * 197 + t * (16 + (i % 4) * 7) - camScrollX * 1.18) % (w + 80)) + (w + 80)) % (w + 80) - 40;
        const my = (((i * 97 + Math.sin(t * 1.4 + i) * 34) % h) + h) % h;
        const alpha = 0.22 + 0.25 * Math.abs(Math.sin(t * 2.2 + i));
        this.rainGfx.fillStyle(moteColors[i % moteColors.length]!, alpha);
        this.rainGfx.fillRect(Math.round(mx), Math.round(my), 3, 3);
      }
    }
  }

  private drawWorld(): void {
    if (!this.sceneReady || !this.cameras?.main) return;
    const s = this.sim.state;
    const p = s.player;
    const cam = this.cameras.main;
    const shakeSample = this.juice.shake.sample();
    const sq = this.juice.squash.getState();
    const flash = this.juice.flash.getState();

    // Sample 120Hz dual-snapshot interpolated pose!
    const pose = this.presentation.sample(this.accumMs / 1000, FIXED_DT);
    cam.centerOn(pose.camX, pose.camY);
    if (shakeSample.shake > 0) {
      cam.scrollX += shakeSample.offsetX;
      cam.scrollY += shakeSample.offsetY;
      cam.setRotation(shakeSample.angleRad * 0.25);
    } else {
      cam.setRotation(0);
    }

    const w = cam.width;
    const h = cam.height;
    this.drawParallaxBackdrop(cam.scrollX, cam.scrollY, w, h);

    this.worldGfx.clear();
    this.fxGfx.clear();
    this.drawPlatformsAndStage(cam.scrollX, cam.scrollX + w);

    // Update & render rainbow cyber dash afterimages (Canvas2D + WebGL identical!)
    for (let i = 0; i < this.dashGhosts.length; i++) {
      const g = this.dashGhosts[i]!;
      const img = this.dashGhostSprites[i];
      if (!img) continue;
      if (!g.active) {
        img.setVisible(false);
        continue;
      }
      const alpha = Math.max(0, (1 - g.ageSec / g.lifetimeSec) * 0.68);
      const texKey = ensureHeroGhostTexture(this, g.pose, g.colorHex);
      if (img.texture?.key !== texKey && this.textures.exists(texKey)) {
        img.setTexture(texKey);
      }
      img
        .setVisible(true)
        .setPosition(g.x, g.y)
        .setFlipX(g.flipX)
        .setScale(g.scaleX, g.scaleY)
        .setAlpha(alpha);
    }

    // Update & draw flowing red scarf anchored directly at the fox's collar
    const footY = pose.playerY + PLAYER_HALF_H;
    const collarX = pose.playerX - p.facing * 4;
    const collarY = footY - 24 * sq.scaleY;
    if (!this.lastJuiceSnap?.hitStop.combatFrozen) {
      this.stepScarfPhysics(collarX, collarY, Math.min(0.033, Math.max(0.004, this.lastFrameDtSec)));
    }
    this.drawScarf();

    // Render Hero Cyber Fox with 23 animated poses, squash/stretch, hit-flash & respawn blink!
    const hideForRespawn = s.respawnTicksLeft > 0;
    const blinkDim = p.invulnTicks > 0 && Math.floor(this.renderTimeSec * 22) % 2 === 0;
    const heroPose = this.resolveHeroPose();
    const isHitFlashing = flash.active && flash.alpha > 0.35;

    if (this.heroSprite) {
      if (hideForRespawn) {
        this.heroSprite.setVisible(false);
        // Holographic reform beacon at respawn target!
        const reformProgress = 1 - s.respawnTicksLeft / 15;
        this.fxGfx.lineStyle(2.5, 0x2ef8ff, 0.85);
        this.fxGfx.strokeCircle(s.respawnTargetX, s.respawnTargetY, 34 * (1 - reformProgress) + 6);
        this.fxGfx.fillStyle(0x2ef8ff, 0.32);
        this.fxGfx.fillRect(s.respawnTargetX - 8, s.respawnTargetY - 40, 16, 60);
      } else {
        const targetTex = this.pixelArtBaked
          ? isHitFlashing
            ? ensureHeroGhostTexture(this, heroPose, "ffffff")
            : `px-hero-${heroPose}`
          : "hero-fox";
        if (this.heroSprite.texture?.key !== targetTex && this.textures.exists(targetTex)) {
          this.heroSprite.setTexture(targetTex);
        }
        this.heroSprite
          .setVisible(true)
          .setPosition(pose.playerX, footY + 2)
          .setFlipX(p.facing < 0)
          .setScale(sq.scaleX, sq.scaleY)
          .setAlpha(blinkDim ? 0.45 : 1);
      }
    }

    // Speed lines during dash
    if (p.dashTicksLeft > 0 && !this.sim.tuning.reducedMotion && this.trailGlowEnabled) {
      const dx = p.dashDirX;
      const dy = p.dashDirY;
      this.fxGfx.lineStyle(3, 0x2ef8ff, 0.85);
      this.fxGfx.lineBetween(pose.playerX - dx * 12, pose.playerY - dy * 12 - 8, pose.playerX - dx * 56, pose.playerY - dy * 56 - 8);
      this.fxGfx.lineStyle(2.5, 0xff2e93, 0.78);
      this.fxGfx.lineBetween(pose.playerX - dx * 16, pose.playerY - dy * 16 + 7, pose.playerX - dx * 68, pose.playerY - dy * 68 + 7);
    }

    // Subtle magnet aura ring when lantern-aura relic is active
    if (s.auraRadius > 60 && !hideForRespawn) {
      this.fxGfx.lineStyle(1.5, 0xffbe3b, 0.2 + 0.1 * Math.sin(this.renderTimeSec * 5));
      this.fxGfx.strokeCircle(pose.playerX, pose.playerY, s.auraRadius * 0.45);
    }

    if (this.selectedObjectId === "hero-fox") {
      this.fxGfx.lineStyle(2, 0x2ef8ff, 1);
      this.fxGfx.strokeCircle(pose.playerX, pose.playerY, 28);
    }

    this.particlePool.draw(this.fxGfx);
    this.drawRainAndForegroundMotes(cam.scrollX, cam.scrollY, w, h);
  }

  projectObjects(): ProjectedObject[] {
    const cam = this.cameras?.main;
    if (!cam || cam.width <= 0 || cam.height <= 0) return [];
    const s = this.sim.state;
    const toBounds = (wx: number, wy: number, r: number) => {
      const sx = (wx - cam.scrollX) / cam.width;
      const sy = (wy - cam.scrollY) / cam.height;
      const halfW = r / cam.width;
      const halfH = r / cam.height;
      const x0 = Math.max(0, Math.min(1, sx - halfW));
      const y0 = Math.max(0, Math.min(1, sy - halfH));
      const x1 = Math.max(0, Math.min(1, sx + halfW));
      const y1 = Math.max(0, Math.min(1, sy + halfH));
      const bw = x1 - x0;
      const bh = y1 - y0;
      if (bw <= 0.001 || bh <= 0.001) return undefined;
      return { x: x0, y: y0, w: bw, h: bh };
    };

    const playerBounds = toBounds(s.player.x, s.player.y, 24);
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
        label: "赛博赤狐跑酷侠",
        kind: "player",
        parentId,
        zIndex: 10,
        depth: 8,
        assetSlotId: "hero-fox",
        tuningKeys: ["runSpeed", "jumpVelocity", "gravity", "coyoteMs", "doubleJump", "reducedMotion"],
        editableProps: FOX_EDITABLE_PROPS,
        worldPos: { x: s.player.x, y: s.player.y },
        visible: Boolean(playerBounds),
        props: {
          grounded: s.player.grounded,
          hull: s.hull,
          scarfAccent: `#${this.scarfColorHex.toString(16).padStart(6, "0")}`,
          trailGlow: this.trailGlowEnabled,
        },
        ...(playerBounds ? { screenBounds: playerBounds } : {}),
      },
    ];

    for (const lan of s.lanterns) {
      if (out.length >= 110) break;
      if (lan.collected) continue;
      const b = toBounds(lan.x, lan.y, 16);
      out.push({
        sceneId: s.sceneId,
        objectId: lan.id,
        parentId,
        label: lan.bonus ? "隐藏霓虹星币" : "金色星币",
        kind: "collectible",
        zIndex: 6,
        depth: 5,
        worldPos: { x: lan.x, y: lan.y },
        visible: Boolean(b),
        props: { collected: lan.collected, bonus: Boolean(lan.bonus) },
        ...(b ? { screenBounds: b } : {}),
      });
    }

    for (const pad of s.jumpPads) {
      if (out.length >= 120) break;
      const b = toBounds(pad.x, pad.y - 8, 22);
      out.push({
        sceneId: s.sceneId,
        objectId: pad.id,
        parentId,
        label: "霓虹弹跳垫",
        kind: "prop",
        zIndex: 5,
        depth: 4,
        worldPos: { x: pad.x, y: pad.y },
        visible: Boolean(b),
        props: { power: pad.power },
        ...(b ? { screenBounds: b } : {}),
      });
    }

    for (const crys of s.crystals) {
      if (out.length >= 125) break;
      const b = toBounds(crys.x, crys.y, 18);
      out.push({
        sceneId: s.sceneId,
        objectId: crys.id,
        parentId,
        label: "冲刺充能水晶",
        kind: "prop",
        zIndex: 6,
        depth: 5,
        worldPos: { x: crys.x, y: crys.y },
        visible: Boolean(b),
        props: { active: crys.active },
        ...(b ? { screenBounds: b } : {}),
      });
    }

    const gb = toBounds(s.goal.x, s.goal.y, 38);
    out.push({
      sceneId: s.sceneId,
      objectId: "neon-portal",
      parentId,
      label: "霓虹传送门",
      kind: "goal",
      zIndex: 7,
      depth: 4,
      worldPos: { ...s.goal },
      visible: Boolean(gb),
      props: { lanternsCollected: s.lanternsCollected },
      ...(gb ? { screenBounds: gb } : {}),
    });

    return out;
  }
}
