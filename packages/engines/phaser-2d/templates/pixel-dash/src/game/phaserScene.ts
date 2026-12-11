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
  ensureRealSpriteGhostTexture,
  type GhostTintStyle,
} from "./pixelArt.js";
import {
  FIXED_DT,
  PLAYER_HALF_H,
  getJumpPadVisualState,
  type AccentTheme,
  type DashState,
  type JumpPadVisualState,
  type PixelDashSim,
  type SimEvent,
  type SimInput,
} from "./sim.js";

export type HeroAnimState = "idle" | "run" | "jump" | "fall" | "dash";

export interface HeroAnimResolution {
  state: HeroAnimState;
  textureKey: string;
  frameIndex: number;
  rotationRad: number;
}

export const HERO_MAX_TILT_RAD = 0.12;
export const HERO_IDLE_FPS = 2.6;
export const HERO_RUN_BASE_FPS = 12;
export const HERO_RUN_FRAME_COUNT = 6;

function clampTilt(rad: number): number {
  return Math.max(-HERO_MAX_TILT_RAD, Math.min(HERO_MAX_TILT_RAD, rad));
}

/**
 * Pure hero animation state machine:
 * - Dash: `hero-fox-dash`
 * - Jump (airborne rising `vy < 0`, including spring launch): upright `hero-fox-jump`
 * - Fall (airborne descending `vy >= 0`): upright `hero-fox-fall`
 * - Run (grounded & moving): 6-frame run cycle `hero-fox-run-0..5`
 * - Idle (grounded & stationary): 2-frame breathing loop `hero-fox` / `hero-fox-idle-1`
 *
 * Rotation is strictly clamped to `±HERO_MAX_TILT_RAD` (±0.12 rad) — never flipped upside-down.
 */
export function resolveHeroAnimState(
  player: Pick<DashState["player"], "vx" | "vy" | "facing" | "grounded" | "dashTicksLeft" | "dashDirY" | "wallSlideDir">,
  animClockSec: number,
  runPhase: number,
): HeroAnimResolution {
  if (player.dashTicksLeft > 0) {
    return {
      state: "dash",
      textureKey: "hero-fox-dash",
      frameIndex: 0,
      rotationRad: clampTilt(player.dashDirY * 0.12 * player.facing),
    };
  }
  if (!player.grounded) {
    if (player.vy < 0) {
      return {
        state: "jump",
        textureKey: "hero-fox-jump",
        frameIndex: 0,
        rotationRad: clampTilt(player.vx * 0.00022),
      };
    }
    const fallTilt =
      player.wallSlideDir !== 0 ? -player.wallSlideDir * 0.08 : player.vx * 0.0002;
    return {
      state: "fall",
      textureKey: "hero-fox-fall",
      frameIndex: 0,
      rotationRad: clampTilt(fallTilt),
    };
  }
  if (Math.abs(player.vx) > 22) {
    const frameIndex = ((Math.floor(runPhase) % HERO_RUN_FRAME_COUNT) + HERO_RUN_FRAME_COUNT) % HERO_RUN_FRAME_COUNT;
    return {
      state: "run",
      textureKey: `hero-fox-run-${frameIndex}`,
      frameIndex,
      rotationRad: clampTilt(player.facing * 0.035),
    };
  }
  const idleFrame = Math.floor(Math.max(0, animClockSec) * HERO_IDLE_FPS) % 2;
  return {
    state: "idle",
    textureKey: idleFrame === 0 ? "hero-fox" : "hero-fox-idle-1",
    frameIndex: idleFrame,
    rotationRad: 0,
  };
}

export function resolveJumpPadTextureKey(state: JumpPadVisualState): string {
  if (state === "compressed") return "jump-pad-compressed";
  if (state === "extended") return "jump-pad-extended";
  return "jump-pad";
}

export interface PixelDashAssetUrls {
  heroUrl?: string;
  heroIdle1Url?: string;
  heroRunUrls?: readonly string[];
  heroJumpUrl?: string;
  heroFallUrl?: string;
  heroDashUrl?: string;
  skylineUrl?: string;
  crystalUrl?: string;
  jumpPadUrl?: string;
  jumpPadCompressedUrl?: string;
  jumpPadExtendedUrl?: string;
  portalUrl?: string;
}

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
  kind: "spark" | "pixel" | "ring" | "dash-ring" | "spring-wave" | "steam" | "shard";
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
  rotation: number;
  sourceKey: string;
  tintStyle: GhostTintStyle;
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
  x: number;
  y: number;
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
  cyan: { main: 0x38f2ff, bright: 0xd8ffff, dim: 0x0b5870 },
  magenta: { main: 0x38f2ff, bright: 0xd8ffff, dim: 0x6e1445 },
  amber: { main: 0xffc44d, bright: 0xfff3c4, dim: 0x6e4710 },
  mint: { main: 0x3cffb5, bright: 0xd6ffef, dim: 0x105e45 },
  coral: { main: 0x38f2ff, bright: 0xd8ffff, dim: 0x6b2517 },
  gold: { main: 0x38f2ff, bright: 0xe0ffff, dim: 0x735910 },
};

const DASH_GHOST_SEQUENCE: readonly GhostTintStyle[] = ["pink", "cyan", "teal", "cyan"] as const;

const HERO_BASE_SCALE = 0.64;
const CRYSTAL_BASE_SCALE = 0.66;
const JUMPPAD_BASE_SCALE = 0.58;
const PORTAL_BASE_SCALE = 0.82;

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

function lightenHex(color: number, add = 44): number {
  const r = Math.min(255, ((color >> 16) & 0xff) + add);
  const g = Math.min(255, ((color >> 8) & 0xff) + add);
  const b = Math.min(255, (color & 0xff) + add);
  return (r << 16) | (g << 8) | b;
}

class PooledParticleSystem {
  private readonly slots: PooledParticle[];
  private cursor = 0;

  constructor(capacity = 300) {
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

  /** Crisp luminous cyan shockwave ring matching the approved mid-air dash mockup! */
  emitDashShockwave(x: number, y: number, maxRadius = 64, lifetimeSec = 0.34): void {
    this.emitOne({
      kind: "dash-ring",
      x,
      y,
      vx: 0,
      vy: 0,
      radius: maxRadius,
      lifetimeSec,
      color: 0x38f2ff,
      alpha: 0.98,
      gravity: 0,
      drag: 1,
    });
  }

  /** Upward-rising kinetic vertical shockwave bar for spring launches (never concentric portal circles!). */
  emitSpringWave(x: number, y: number, halfWidth = 24, lifetimeSec = 0.24): void {
    this.emitOne({
      kind: "spring-wave",
      x,
      y,
      vx: 0,
      vy: -220,
      radius: halfWidth,
      lifetimeSec,
      color: 0x38f2ff,
      alpha: 0.95,
      gravity: 140,
      drag: 0.94,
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
      if (slot.kind !== "ring" && slot.kind !== "dash-ring") {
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

      if (slot.kind === "dash-ring") {
        // Luminous elliptical cyan shockwave with bright white-cyan core (1:1 mockup look!)
        const ease = 1 - Math.pow(1 - t, 2.2);
        const rx = Math.max(12, slot.radius * (0.34 + 0.66 * ease) * 0.72);
        const ry = Math.max(18, slot.radius * (0.38 + 0.62 * ease));
        gfx.lineStyle(Math.max(3.5, 7 * (1 - t * 0.45)), 0x38f2ff, alpha * 0.36);
        gfx.strokeEllipse(slot.x, slot.y, rx * 2, ry * 2);
        gfx.lineStyle(Math.max(2, 3.6 * (1 - t * 0.45)), 0x5cf6ff, alpha * 0.92);
        gfx.strokeEllipse(slot.x, slot.y, rx * 2, ry * 2);
        gfx.lineStyle(Math.max(1, 1.8 * (1 - t * 0.5)), 0xe8ffff, alpha);
        gfx.strokeEllipse(slot.x, slot.y, rx * 1.96, ry * 1.96);
      } else if (slot.kind === "spring-wave") {
        const halfW = slot.radius * (0.85 + 0.45 * t);
        const lift = 6 + 5 * (1 - t);
        gfx.lineStyle(Math.max(2, 4.5 * (1 - t * 0.5)), 0x38f2ff, alpha * 0.48);
        gfx.lineBetween(slot.x - halfW, slot.y + lift, slot.x, slot.y);
        gfx.lineBetween(slot.x, slot.y, slot.x + halfW, slot.y + lift);
        gfx.lineStyle(Math.max(1.2, 2.2 * (1 - t * 0.5)), 0xe8ffff, alpha * 0.95);
        gfx.lineBetween(slot.x - halfW * 0.72, slot.y + lift * 0.72, slot.x, slot.y);
        gfx.lineBetween(slot.x, slot.y, slot.x + halfW * 0.72, slot.y + lift * 0.72);
      } else if (slot.kind === "ring") {
        const r = Math.max(4, slot.radius * (0.24 + 0.76 * t));
        gfx.lineStyle(Math.max(1.5, 3.2 * (1 - t * 0.65)), slot.color, alpha);
        gfx.strokeCircle(slot.x, slot.y, r);
      } else if (slot.kind === "steam") {
        const sz = Math.round(slot.radius * (0.85 + t * 1.7));
        gfx.fillStyle(slot.color, alpha * 0.42);
        gfx.fillCircle(Math.round(slot.x), Math.round(slot.y), Math.round(sz * 0.52));
        gfx.fillStyle(0xffffff, alpha * 0.22);
        gfx.fillCircle(Math.round(slot.x - 1), Math.round(slot.y - 1), Math.round(sz * 0.3));
      } else if (slot.kind === "shard") {
        const sz = Math.max(2, Math.round(slot.radius * (1 - t * 0.35)));
        gfx.fillStyle(slot.color, alpha);
        gfx.fillRect(Math.round(slot.x - sz * 0.5), Math.round(slot.y - sz * 0.5), sz, sz);
        gfx.fillStyle(0xffffff, alpha * 0.7);
        gfx.fillRect(Math.round(slot.x - sz * 0.5), Math.round(slot.y - sz * 0.5), Math.max(1, sz >> 1), Math.max(1, sz >> 1));
      } else if (slot.kind === "spark") {
        const r = Math.max(1.5, slot.radius * (1 - t * 0.5));
        const tailX = slot.x - slot.vx * 0.022;
        const tailY = slot.y - slot.vy * 0.022;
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

const BRICK_ROOF_IDS = new Set(["roof-start", "roof-2", "roof-3b", "roof-5-base", "roof-goal"]);

export class PixelDashScene extends Phaser.Scene {
  private readonly assetUrls: PixelDashAssetUrls;

  private farBgGfx!: Phaser.GameObjects.Graphics;
  private hoverCarGfx!: Phaser.GameObjects.Graphics;
  private worldGfx!: Phaser.GameObjects.Graphics;
  private scarfGfx!: Phaser.GameObjects.Graphics;
  private fxGfx!: Phaser.GameObjects.Graphics;
  private rainGfx!: Phaser.GameObjects.Graphics;

  private skylineTile: Phaser.GameObjects.TileSprite | null = null;
  private heroSprite: Phaser.GameObjects.Image | null = null;
  private portalSprite: Phaser.GameObjects.Image | null = null;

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
  private scarfColorHex = 0xd92638;
  private trailGlowEnabled = true;

  private accumMs = 0;
  private renderTimeSec = 0;
  private lastFrameDtSec = FIXED_DT;
  private runAnimPhase = 0;
  private lastHeroAnim: HeroAnimResolution = {
    state: "idle",
    textureKey: "hero-fox",
    frameIndex: 0,
    rotationRad: 0,
  };
  private dashGhostCooldownSec = 0;
  private dashGhostColorIdx = 0;
  private steamEmitAccumSec = 0;
  private builtCourseSignature = "";

  private camSmoothX = 210;
  private camSmoothY = 278;
  private readonly presentation: FixedStepPresentation<PresentationPose>;

  private readonly juice: Juice2D<SimInput>;
  private readonly particlePool = new PooledParticleSystem(300);
  private lastJuiceSnap: Juice2DStepSnapshot<SimInput> | null = null;

  private readonly scarfNodes: ScarfNode[] = [];
  private readonly rainDrops: RainDrop[] = [];
  private readonly rainSplashes: RainSplash[] = [];
  private readonly hoverCars: HoverCar[] = [];

  constructor(
    private readonly sim: PixelDashSim,
    private readonly readInput: () => SimInput,
    private readonly onEvents: (events: SimEvent[]) => void,
    assetsOrHeroUrl?: string | PixelDashAssetUrls,
  ) {
    super("PixelDashScene");
    this.assetUrls =
      typeof assetsOrHeroUrl === "string"
        ? { heroUrl: assetsOrHeroUrl }
        : { ...(assetsOrHeroUrl ?? {}) };

    this.juice = createJuice2D<SimInput>({
      reducedMotion: Boolean(sim.tuning.reducedMotion),
      shake: { maxOffsetX: 14, maxOffsetY: 12, maxAngleRad: 0.022, decayPerSec: 2.6 },
      squash: { stiffness: 320, damping: 16 },
      flashColor: "#ffffff",
    });

    const p = sim.state.player;
    this.camSmoothX = p.x + 120;
    this.camSmoothY = 278;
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

    this.resetScarf(p.x - 24, p.y - 12);
    this.initAmbientSystems();
  }

  private initAmbientSystems(): void {
    this.rainDrops.length = 0;
    for (let i = 0; i < 88; i++) {
      const layer: 0 | 1 = i < 52 ? 0 : 1;
      const hash = ((i + 1) * 2654435761) >>> 0;
      this.rainDrops.push({
        x: ((hash & 0xffff) / 65536) * 1.35,
        y: (hash >>> 16) / 65536,
        speed: layer === 0 ? 0.78 + (i % 5) * 0.08 : 1.18 + (i % 4) * 0.1,
        len: layer === 0 ? 15 : 23,
        layer,
      });
    }

    this.rainSplashes.length = 0;
    for (let i = 0; i < 28; i++) {
      this.rainSplashes.push({ active: false, x: 0, y: 0, ageSec: 0, lifetimeSec: 0.22 });
    }

    this.dashGhosts.length = 0;
    for (let i = 0; i < 8; i++) {
      this.dashGhosts.push({
        active: false,
        x: 0,
        y: 0,
        flipX: false,
        rotation: 0,
        sourceKey: "hero-fox-dash",
        tintStyle: "cyan",
        ageSec: 0,
        lifetimeSec: 0.30,
        scaleX: HERO_BASE_SCALE,
        scaleY: HERO_BASE_SCALE,
      });
    }

    // Subtle distant flying traffic streaks gliding across the foggy cyberpunk valley
    this.hoverCars.length = 0;
    const carDefs: HoverCar[] = [
      { laneYFrac: 0.56, speed: 46, dir: 1, offset: 0.14, length: 12, color: 0x38f2ff, trailColor: 0x38f2ff },
      { laneYFrac: 0.61, speed: 62, dir: -1, offset: 0.58, length: 14, color: 0xff5a8a, trailColor: 0xff4c96 },
      { laneYFrac: 0.65, speed: 38, dir: 1, offset: 0.80, length: 11, color: 0xffc864, trailColor: 0xff9a44 },
      { laneYFrac: 0.59, speed: 54, dir: -1, offset: 0.32, length: 13, color: 0x38f2ff, trailColor: 0x6ce8ff },
    ];
    for (const c of carDefs) this.hoverCars.push(c);
  }

  private resetScarf(anchorX: number, anchorY: number): void {
    this.scarfNodes.length = 0;
    for (let i = 0; i < 8; i++) {
      this.scarfNodes.push({ x: anchorX - i * 4.2, y: anchorY + i * 0.3 });
    }
  }

  preload(): void {
    const heroUrl = this.assetUrls.heroUrl ?? "./assets/hero-fox.png";
    const heroIdle1Url = this.assetUrls.heroIdle1Url ?? "./assets/hero-fox-idle-1.png";
    const heroRunUrls = this.assetUrls.heroRunUrls ?? [
      "./assets/hero-fox-run-0.png",
      "./assets/hero-fox-run-1.png",
      "./assets/hero-fox-run-2.png",
      "./assets/hero-fox-run-3.png",
      "./assets/hero-fox-run-4.png",
      "./assets/hero-fox-run-5.png",
    ];
    const heroJumpUrl = this.assetUrls.heroJumpUrl ?? "./assets/hero-fox-jump.png";
    const heroFallUrl = this.assetUrls.heroFallUrl ?? "./assets/hero-fox-fall.png";
    const heroDashUrl = this.assetUrls.heroDashUrl ?? "./assets/hero-fox-dash.png";
    const skylineUrl = this.assetUrls.skylineUrl ?? "./assets/skyline-bg.webp";
    const crystalUrl = this.assetUrls.crystalUrl ?? "./assets/dash-crystal.png";
    const jumpPadUrl = this.assetUrls.jumpPadUrl ?? "./assets/jump-pad-idle.png";
    const jumpPadCompressedUrl = this.assetUrls.jumpPadCompressedUrl ?? "./assets/jump-pad-compressed.png";
    const jumpPadExtendedUrl = this.assetUrls.jumpPadExtendedUrl ?? "./assets/jump-pad-extended.png";
    const portalUrl = this.assetUrls.portalUrl ?? "./assets/neon-portal.png";

    this.load.image("hero-fox", heroUrl);
    this.load.image("hero-fox-idle-1", heroIdle1Url);
    for (let i = 0; i < HERO_RUN_FRAME_COUNT; i++) {
      this.load.image(`hero-fox-run-${i}`, heroRunUrls[i] ?? `./assets/hero-fox-run-${i}.png`);
    }
    this.load.image("hero-fox-jump", heroJumpUrl);
    this.load.image("hero-fox-fall", heroFallUrl);
    this.load.image("hero-fox-dash", heroDashUrl);
    this.load.image("skyline-bg", skylineUrl);
    this.load.image("dash-crystal", crystalUrl);
    this.load.image("jump-pad", jumpPadUrl);
    this.load.image("jump-pad-compressed", jumpPadCompressedUrl);
    this.load.image("jump-pad-extended", jumpPadExtendedUrl);
    this.load.image("neon-portal", portalUrl);
  }

  create(): void {
    this.pixelArtBaked = bakeAllPixelDashTextures(this);
    this.heroLoaded = this.textures.exists("hero-fox") || this.textures.exists("hero-fox-dash");

    const w = this.cameras.main.width || 1280;
    const h = this.cameras.main.height || 720;

    this.farBgGfx = this.add.graphics().setDepth(-1).setScrollFactor(0);

    // Primary cinematic illustrated rain-night cyberpunk skyline parallax layer!
    if (this.textures.exists("skyline-bg")) {
      this.skylineTile = this.add
        .tileSprite(0, 0, w, h, "skyline-bg")
        .setOrigin(0, 0)
        .setDepth(0)
        .setScrollFactor(0);
    }

    this.hoverCarGfx = this.add.graphics().setDepth(1.2).setScrollFactor(0);
    this.worldGfx = this.add.graphics().setDepth(3.5);
    this.scarfGfx = this.add.graphics().setDepth(7.2);
    this.fxGfx = this.add.graphics().setDepth(11);
    this.rainGfx = this.add.graphics().setDepth(14).setScrollFactor(0);

    // Pooled translucent cyan/pink dash afterimage sprites using the real hero-fox-dash art!
    this.dashGhostSprites = [];
    const defaultGhostKey = this.textures.exists("hero-fox-dash")
      ? ensureRealSpriteGhostTexture(this, "hero-fox-dash", "cyan")
      : "hero-fox";
    for (let i = 0; i < this.dashGhosts.length; i++) {
      const img = this.add
        .image(0, 0, defaultGhostKey)
        .setOrigin(0.5, 0.985)
        .setDepth(6.5)
        .setVisible(false);
      this.dashGhostSprites.push(img);
    }

    // Hero pixel-art sprite anchored cleanly at feet on uniform 192x128 baseline (origin 0.5, 0.985)
    const initialHeroTex = this.textures.exists("hero-fox")
      ? "hero-fox"
      : this.textures.exists("hero-fox-dash")
        ? "hero-fox-dash"
        : null;
    if (initialHeroTex) {
      this.heroSprite = this.add
        .image(90, 360, initialHeroTex)
        .setOrigin(0.5, 0.985)
        .setScale(HERO_BASE_SCALE)
        .setDepth(8);
    }

    this.cameras.main.setBackgroundColor("#121329");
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
    if (this.portalSprite) {
      this.portalSprite.destroy();
      this.portalSprite = null;
    }

    // 1. Weathered Brick & Slate Rooftop Facades + Props
    const hasBrick = this.textures.exists("px-roof-facade-brick");
    const hasSlate = this.textures.exists("px-roof-facade-slate");
    for (const plat of s.platforms) {
      if ((plat.kind === "rooftop" || plat.kind === "wall") && (hasBrick || hasSlate)) {
        const facadeKey = BRICK_ROOF_IDS.has(plat.id) && hasBrick
          ? "px-roof-facade-brick"
          : hasSlate
            ? "px-roof-facade-slate"
            : "px-roof-facade-brick";
        const tile = this.add
          .tileSprite(plat.x, plat.y + 10, plat.w, Math.max(16, plat.h - 10), facadeKey)
          .setOrigin(0, 0)
          .setDepth(3);
        this.roofFacades.set(plat.id, tile);
      }
      for (const prop of plat.props) {
        const wx = plat.x + prop.offsetX;
        const wy = plat.y;
        if (prop.kind === "water-tower" && this.textures.exists("px-water-tower")) {
          this.staticProps.push(this.add.image(wx, wy, "px-water-tower").setOrigin(0.5, 1).setDepth(3.15));
        } else if (prop.kind === "ac-unit" && this.textures.exists("px-ac-unit")) {
          this.staticProps.push(this.add.image(wx, wy, "px-ac-unit").setOrigin(0.5, 1).setDepth(3.25));
        } else if (prop.kind === "steam-vent" && this.textures.exists("px-steam-vent")) {
          this.staticProps.push(this.add.image(wx, wy, "px-steam-vent").setOrigin(0.5, 1).setDepth(3.25));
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

    // 3. Curated Pixel-Art Vertical Spring Jump Pads (`jump-pad-idle/compressed/extended.png`, bottom-center locked)
    if (this.textures.exists("jump-pad")) {
      for (const pad of s.jumpPads) {
        this.springSprites.set(
          pad.id,
          this.add
            .image(pad.x, pad.y + 1, "jump-pad")
            .setOrigin(0.5, 1.0)
            .setScale(JUMPPAD_BASE_SCALE)
            .setDepth(4.8),
        );
      }
    }

    // 4. Curated Pixel-Art Dash Recharge Crystals (`assets/dash-crystal.png`)
    if (this.textures.exists("dash-crystal")) {
      for (const crys of s.crystals) {
        this.crystalSprites.set(
          crys.id,
          this.add
            .image(crys.x, crys.y, "dash-crystal")
            .setOrigin(0.5, 0.5)
            .setScale(CRYSTAL_BASE_SCALE)
            .setDepth(5.2),
        );
      }
    }

    // 5. Handcrafted 5-Point Golden Pixel Stars
    if (this.textures.exists("px-coin-0")) {
      for (const lan of s.lanterns) {
        const key = lan.bonus && this.textures.exists("px-coin-bonus-0") ? "px-coin-bonus-0" : "px-coin-0";
        this.coinSprites.set(lan.id, this.add.image(lan.x, lan.y, key).setOrigin(0.5, 0.5).setDepth(5.2));
      }
    }

    // 6. Curated Swirling Neon Vortex Portal (`assets/neon-portal.png`)
    if (this.textures.exists("neon-portal")) {
      this.portalSprite = this.add
        .image(s.goal.x, s.goal.y + 2, "neon-portal")
        .setOrigin(0.5, 0.5)
        .setScale(PORTAL_BASE_SCALE)
        .setDepth(5.0);
    }
  }

  isSceneReady(): boolean { return this.sceneReady; }
  isHeroTextureLoaded(): boolean { return this.heroLoaded; }
  getHeroAnimResolution(): HeroAnimResolution { return { ...this.lastHeroAnim }; }
  getHeroRotationRad(): number { return this.lastHeroAnim.rotationRad; }
  setSelectedObjectId(id: string | null): void { this.selectedObjectId = id; }
  getJuice(): Juice2D<SimInput> { return this.juice; }
  getJuiceSnapshot(): Juice2DStepSnapshot<SimInput> | null { return this.lastJuiceSnap; }
  getParticleCount(): number { return this.particlePool.activeCount(); }
  syncAfterExternalStep(): void { this.stepCameraAndPresentation(); }

  applyObjectPropOverride(objectId: string, patch: Record<string, unknown>): void {
    if (objectId !== "hero-fox") return;
    if (typeof patch.scarfAccent === "string") {
      this.scarfColorHex = parseHexColor(patch.scarfAccent, 0xd92638);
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
    this.camSmoothY = Math.max(185, Math.min(288, p.y - 46));
    this.presentation.reset({
      playerX: p.x,
      playerY: p.y,
      camX: this.camSmoothX,
      camY: this.camSmoothY,
    });
    this.resetScarf(p.x - p.facing * 24, p.y - 12);
    for (const g of this.dashGhosts) g.active = false;
  }

  private spawnDashGhost(
    x: number,
    y: number,
    flipX: boolean,
    rotation: number,
    tintStyle: GhostTintStyle,
    lifetimeSec = 0.30,
  ): void {
    let slot = this.dashGhosts.find((g) => !g.active);
    if (!slot) {
      // Recycle oldest active ghost
      slot = this.dashGhosts.reduce((oldest, cur) => (cur.ageSec > oldest.ageSec ? cur : oldest), this.dashGhosts[0]!);
    }
    const sourceKey = this.textures?.exists("hero-fox-dash") ? "hero-fox-dash" : "hero-fox";
    slot.active = true;
    slot.ageSec = 0;
    slot.lifetimeSec = lifetimeSec;
    slot.x = x;
    slot.y = y;
    slot.flipX = flipX;
    slot.rotation = rotation;
    slot.sourceKey = sourceKey;
    slot.tintStyle = tintStyle;
    slot.scaleX = HERO_BASE_SCALE * 1.04;
    slot.scaleY = HERO_BASE_SCALE * 0.96;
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
            x: ex - s.player.facing * 6,
            y: ey - 2,
            vx: -s.player.facing * 38,
            vy: -28,
            radius: 1.6,
            lifetimeSec: 0.22,
            color: 0x7dd3fc,
            alpha: 0.65,
            gravity: 160,
            drag: 0.9,
          });
        }
        continue;
      }

      if (ev.cue === "land") {
        this.juice.squash.impulse(1.24, 0.8);
        if (!reduced) this.juice.shake.addTrauma(0.055);
        const dust = createParticleBurst({
          x: ex,
          y: ey - 2,
          intensity: "light",
          count: 7,
          directionRad: -Math.PI / 2,
          spreadRad: 2.1,
          speedMin: 45,
          speedMax: 120,
          gravity: 260,
          colors: ["#38f2ff", "#94a3b8", "#e2e8f0"],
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
            color: s.tick % 24 === 0 ? 0xffc44d : 0x38f2ff,
            alpha: 0.88,
            gravity: 220,
            drag: 0.92,
          });
        }
        continue;
      }

      if (ev.cue === "dash") {
        // Signature Celeste-style mid-air dash: 40ms hitstop, torso-centered cyan shockwave ring & layered cyan/coral ghosts!
        const footY = s.player.y + PLAYER_HALF_H + 2;
        const torsoY = footY - 38;
        if (!reduced) {
          this.juice.hitStop.trigger(40);
          this.juice.shake.addTrauma(0.22);
          this.particlePool.emitDashShockwave(ex - s.player.dashDirX * 18, torsoY - s.player.dashDirY * 6, 62, 0.34);
        }
        this.juice.squash.impulse(1.24, 0.8);
        this.dashGhostCooldownSec = 0.055;
        this.dashGhostColorIdx = 0;

        // Cleanly spaced pair of electric-cyan (far) + coral-pink (near) afterimages bursting through the ring!
        if (this.trailGlowEnabled && !reduced) {
          const dashTilt = Math.max(-0.22, Math.min(0.22, s.player.dashDirY * 0.2)) * s.player.facing;
          this.spawnDashGhost(
            ex - s.player.dashDirX * 48 - s.player.facing * 8,
            footY - s.player.dashDirY * 32,
            s.player.facing < 0,
            dashTilt,
            "cyan",
            0.34,
          );
          this.spawnDashGhost(
            ex - s.player.dashDirX * 22 - s.player.facing * 8,
            footY - s.player.dashDirY * 14,
            s.player.facing < 0,
            dashTilt,
            "pink",
            0.30,
          );
        }

        // Delicate scattered cyan & pink energy motes trailing the dash ring (matching mockup!)
        if (!reduced) {
          const motePalette = [0x38f2ff, 0x7ef9ff, 0xff5c8a, 0xd8ffff];
          for (let i = 0; i < 16; i++) {
            const spreadY = ((i % 5) - 2) * 12 + Math.sin(i * 2.1) * 6;
            const backDist = 18 + (i % 4) * 14;
            this.particlePool.emitOne({
              kind: "pixel",
              x: ex - s.player.dashDirX * backDist,
              y: torsoY + spreadY,
              vx: -s.player.dashDirX * (65 + (i % 5) * 28),
              vy: -s.player.dashDirY * 45 + (i % 2 === 0 ? -18 : 22),
              radius: i % 3 === 0 ? 1.8 : 1.3,
              lifetimeSec: 0.24 + (i % 4) * 0.05,
              color: motePalette[i % motePalette.length]!,
              alpha: 0.9,
              gravity: 28,
              drag: 0.93,
            });
          }
        }
        continue;
      }

      if (ev.cue === "jump" || ev.cue === "double_jump" || ev.cue === "wall_jump") {
        this.juice.squash.impulse(0.84, 1.22);
        const colors =
          ev.cue === "double_jump"
            ? ["#38f2ff", "#ff5c8a", "#ffffff"]
            : ev.cue === "wall_jump"
              ? ["#ffc44d", "#38f2ff", "#ffffff"]
              : ["#94a3b8", "#38f2ff", "#e2e8f0"];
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
          this.particlePool.emitRing(ex, ey, 34, ev.cue === "wall_jump" ? 0xffc44d : 0x38f2ff, 0.22);
        }
        continue;
      }

      if (ev.cue === "spring") {
        this.juice.squash.impulse(0.84, 1.24);
        if (!reduced) {
          this.juice.shake.addTrauma(0.14);
          this.particlePool.emitSpringWave(ex, ey - 28, 24, 0.24);
          this.particlePool.emitSpringWave(ex, ey - 16, 18, 0.19);
        }
        const burst = createParticleBurst({
          x: ex,
          y: ey - 20,
          intensity: "medium",
          count: 14,
          directionRad: -Math.PI / 2,
          spreadRad: 0.72,
          speedMin: 160,
          speedMax: 340,
          gravity: 180,
          colors: ["#38f2ff", "#7ef9ff", "#e8ffff"],
          reducedMotion: reduced,
        });
        this.particlePool.emitBurst(burst, "spark");
        continue;
      }

      if (ev.cue === "crystal") {
        if (!reduced) {
          this.juice.hitStop.trigger(32);
          this.juice.shake.addTrauma(0.16);
          this.particlePool.emitRing(ex, ey, 56, 0x3cffd4, 0.30);
        }
        this.juice.squash.impulse(1.16, 0.88);
        const burst = createParticleBurst({
          x: ex,
          y: ey,
          intensity: "medium",
          count: 16,
          speedMin: 80,
          speedMax: 230,
          gravity: 110,
          colors: ["#38f2ff", "#3cffc8", "#ffffff", "#d8ffff"],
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
          colors: ["#38f2ff", "#9efeff", "#38bdf8", "#ffffff"],
          reducedMotion: reduced,
        });
        this.particlePool.emitBurst(burst, "shard");
        continue;
      }

      if (ev.cue === "checkpoint") {
        if (!reduced) this.particlePool.emitRing(ex, ey, 62, 0x38f2ff, 0.36);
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
          colors: ["#38f2ff", "#3cffb5", "#ffffff"],
          reducedMotion: reduced,
        });
        this.particlePool.emitBurst(burst, "spark");
        continue;
      }

      if (ev.event === "hazard_hit") {
        const impact = this.juice.triggerImpact("heavy", {
          x: ex,
          y: ey,
          colors: ["#ff3b5c", "#ff5c8a", "#ffc44d", "#ffffff"],
        });
        this.particlePool.emitBurst(impact.burst, "shard");
        if (!reduced) this.particlePool.emitRing(ex, ey, 64, 0xff3b5c, 0.34);
      } else if (ev.event === "upgrade_selected") {
        const impact = this.juice.triggerImpact("medium", {
          x: ex,
          y: ey,
          colors: ["#38f2ff", "#ffd859", "#ff5c8a", "#ffffff"],
          flash: false,
        });
        this.particlePool.emitBurst(impact.burst, "spark");
        if (!reduced) this.particlePool.emitRing(ex, ey, 72, 0x38f2ff, 0.36);
      } else if (ev.event === "objective_hit") {
        const impact = this.juice.triggerImpact("light", {
          x: ex,
          y: ey,
          colors: ["#ffd859", "#fffbe0", "#ff9e3b"],
          flash: false,
          squash: false,
        });
        this.particlePool.emitBurst(impact.burst, "spark");
        if (!reduced) this.particlePool.emitRing(ex, ey, 34, 0xffd859, 0.24);
      } else if (ev.event === "run_clear") {
        this.juice.shake.addTrauma(FEEL_PRESETS.medium.trauma);
        const firework = createParticleBurst({
          x: s.goal.x,
          y: s.goal.y,
          intensity: "heavy",
          count: 34,
          gravity: 130,
          colors: ["#38f2ff", "#ff5c8a", "#ffd859", "#3cffb5", "#ffffff"],
          reducedMotion: reduced,
        });
        this.particlePool.emitBurst(firework, "spark");
        if (!reduced) {
          this.particlePool.emitRing(s.goal.x, s.goal.y, 118, 0x38f2ff, 0.55);
          this.particlePool.emitRing(s.goal.x, s.goal.y, 82, 0xa855f7, 0.45);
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
    const lookAheadX = isMenuDesktop ? -44 : camWidth < 540 ? p.facing * 36 + 18 : p.facing * 88 + 46;
    const targetCamX = isMenuDesktop ? p.x + lookAheadX : Math.max(120, p.x + lookAheadX);
    const targetCamY = Math.max(168, Math.min(288, p.y - 46));

    if (p.justTeleported) {
      this.camSmoothX = targetCamX;
      this.camSmoothY = targetCamY;
      this.presentation.reset({
        playerX: p.x,
        playerY: p.y,
        camX: this.camSmoothX,
        camY: this.camSmoothY,
      });
      this.resetScarf(p.x - p.facing * 24, p.y - 12);
      for (const g of this.dashGhosts) g.active = false;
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

  private stepPresentationEffects(dtSec: number): void {
    const s = this.sim.state;
    const p = s.player;
    const reduced = Boolean(this.sim.tuning.reducedMotion);

    // Advance 6-frame ground run cycle (~11-13 FPS at cruise speed) and reset cleanly when stopped/airborne
    if (p.grounded && Math.abs(p.vx) > 22 && p.dashTicksLeft === 0) {
      const fps = Math.max(9.5, Math.min(13.5, (Math.abs(p.vx) / 270) * HERO_RUN_BASE_FPS));
      this.runAnimPhase = (this.runAnimPhase + fps * dtSec) % HERO_RUN_FRAME_COUNT;
    } else if (!p.grounded || Math.abs(p.vx) <= 22) {
      this.runAnimPhase = 0;
    }

    // Update layered cyan & coral-pink dash afterimages
    for (const g of this.dashGhosts) {
      if (!g.active) continue;
      g.ageSec += dtSec;
      if (g.ageSec >= g.lifetimeSec) g.active = false;
    }

    if (this.trailGlowEnabled && !reduced && s.phase === "playing" && p.dashTicksLeft > 0) {
      this.dashGhostCooldownSec -= dtSec;
      if (this.dashGhostCooldownSec <= 0) {
        this.dashGhostCooldownSec = 0.052;
        const tintStyle = DASH_GHOST_SEQUENCE[this.dashGhostColorIdx % DASH_GHOST_SEQUENCE.length]!;
        const dashTilt = Math.max(-0.22, Math.min(0.22, p.dashDirY * 0.2)) * p.facing;
        this.spawnDashGhost(
          p.x - p.dashDirX * 22 - p.facing * 8,
          p.y + PLAYER_HALF_H + 2 - p.dashDirY * 14,
          p.facing < 0,
          dashTilt,
          tintStyle,
          0.28,
        );
        this.dashGhostColorIdx += 1;

        this.particlePool.emitOne({
          kind: "pixel",
          x: p.x - p.dashDirX * 20,
          y: p.y - 16 + Math.sin(this.renderTimeSec * 45) * 14,
          vx: -p.dashDirX * 95,
          vy: -p.dashDirY * 65 + Math.cos(this.renderTimeSec * 33) * 28,
          radius: 1.5,
          lifetimeSec: 0.24,
          color: tintStyle === "pink" ? 0xff5c8a : 0x38f2ff,
          alpha: 0.88,
          gravity: 16,
          drag: 0.92,
        });
      }
    }

    // Soft pale-white curling steam puffs rising from whirlybird turbine vents (matches mockup!)
    this.steamEmitAccumSec += dtSec;
    if (this.steamEmitAccumSec >= 0.13 && !reduced) {
      this.steamEmitAccumSec = 0;
      const camX = this.camSmoothX;
      for (const plat of s.platforms) {
        for (const prop of plat.props) {
          if (prop.kind !== "steam-vent") continue;
          const vx = plat.x + prop.offsetX;
          if (Math.abs(vx - camX) > 780) continue;
          const cycle = (this.renderTimeSec + vx * 0.011) % 3.0;
          if (cycle < 1.9) {
            this.particlePool.emitOne({
              kind: "steam",
              x: vx + Math.sin(this.renderTimeSec * 9 + vx) * 3,
              y: plat.y - 32,
              vx: 10 + Math.sin(this.renderTimeSec * 4 + vx) * 12,
              vy: -38 - cycle * 11,
              radius: 8.5,
              lifetimeSec: 0.95,
              color: 0xdbe6f5,
              alpha: 0.42,
              gravity: -14,
              drag: 0.97,
            });
          }
        }
      }
    }

    // Rain splash ripples
    for (const sp of this.rainSplashes) {
      if (!sp.active) continue;
      sp.ageSec += dtSec;
      if (sp.ageSec >= sp.lifetimeSec) sp.active = false;
    }
  }

  private stepScarfPhysics(anchorX: number, anchorY: number, dtSec: number): void {
    const p = this.sim.state.player;
    const head = this.scarfNodes[0]!;
    if (Math.hypot(anchorX - head.x, anchorY - head.y) > 72) {
      this.resetScarf(anchorX, anchorY);
      return;
    }
    head.x = anchorX;
    head.y = anchorY;

    const speed = Math.abs(p.vx);
    const windX = -p.facing * (p.dashTicksLeft > 0 ? 340 : 105 + speed * 0.55);
    const windY = -10 + Math.sin(this.renderTimeSec * 14) * 24 - p.vy * 0.14;
    const segLen = p.dashTicksLeft > 0 ? 4.8 : speed > 60 ? 3.8 : 2.6;
    const damp = Math.min(1, dtSec * 18);

    for (let i = 1; i < this.scarfNodes.length; i++) {
      const prev = this.scarfNodes[i - 1]!;
      const cur = this.scarfNodes[i]!;
      const flutter = Math.sin(this.renderTimeSec * 17 - i * 0.85) * (1.0 + i * 0.35);
      cur.x += windX * dtSec * 0.6 * damp;
      cur.y += (windY * dtSec * 0.42 + flutter * 0.32) * damp;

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

    if (this.skylineTile) {
      // Scale real illustrated 1280x720 seamless skyline cleanly to fill both 1280x720 and 390x844 viewports!
      const tileScale = Math.max(h / 720, w / 1280);
      if (this.skylineTile.width !== w || this.skylineTile.height !== h) {
        this.skylineTile.setSize(w, h);
      }
      this.skylineTile.setTileScale(tileScale, tileScale);
      this.skylineTile.tilePositionX = (camScrollX * 0.14) / tileScale;
      this.skylineTile.tilePositionY = Math.max(0, Math.min(26, (camScrollY - 12) * 0.04));
    } else {
      // Headless fallback only when skyline texture isn't available
      this.farBgGfx.fillStyle(0x13152e, 1);
      this.farBgGfx.fillRect(0, 0, w, h);
    }

    // Subtle twinkling stars over upper twilight sky + gentle distant hover-car traffic glints
    const reduced = Boolean(this.sim.tuning.reducedMotion);
    if (!reduced) {
      const starSpan = 280;
      const starOffX = ((camScrollX * 0.06) % starSpan + starSpan) % starSpan;
      for (let sx = -starOffX; sx <= w + starSpan; sx += starSpan) {
        const twinkle = 0.25 + 0.55 * Math.abs(Math.sin(this.renderTimeSec * 2.1 + sx * 0.02));
        this.hoverCarGfx.fillStyle(0xfff5d6, twinkle);
        this.hoverCarGfx.fillRect(Math.round(sx + 68), Math.round(h * 0.09), 2, 2);
        this.hoverCarGfx.fillStyle(0xbceeff, twinkle * 0.85);
        this.hoverCarGfx.fillRect(Math.round(sx + 184), Math.round(h * 0.15), 2, 2);
      }

      for (const car of this.hoverCars) {
        const span = w + 240;
        const travel = this.renderTimeSec * car.speed * car.dir - camScrollX * 0.18 + car.offset * span;
        const wrapped = ((travel % span) + span) % span - 120;
        const cy = Math.round(h * car.laneYFrac);
        const cx = Math.round(wrapped);
        const tailX = car.dir > 0 ? cx - car.length * 1.8 : cx + car.length;
        this.hoverCarGfx.fillStyle(car.trailColor, 0.18);
        this.hoverCarGfx.fillRect(Math.round(tailX), cy, Math.round(car.length * 1.8), 2);
        this.hoverCarGfx.fillStyle(car.color, 0.72);
        this.hoverCarGfx.fillRect(car.dir > 0 ? cx + car.length - 3 : cx, cy, 3, 2);
      }
    }
  }

  private drawPlatformsAndStage(camLeft: number, camRight: number): void {
    const s = this.sim.state;
    const t = this.renderTimeSec;

    // Draw subtle sagging overhead power wires between adjacent foreground rooftops (exact mockup detail!)
    const solidRoofs = s.platforms.filter((pl) => pl.kind === "rooftop");
    for (let i = 0; i < solidRoofs.length - 1; i++) {
      const a = solidRoofs[i]!;
      const b = solidRoofs[i + 1]!;
      const gap = b.x - (a.x + a.w);
      if (gap < 36 || gap > 340) continue;
      if (b.x < camLeft - 140 || a.x + a.w > camRight + 140) continue;
      const x0 = a.x + a.w - 4;
      const y0 = a.y + 30;
      const x1 = b.x + 4;
      const y1 = b.y + 30;
      for (const sagOffset of [26, 38]) {
        this.worldGfx.lineStyle(1.6, 0x161421, 0.82);
        const segs = 10;
        for (let k = 0; k < segs; k++) {
          const u0 = k / segs;
          const u1 = (k + 1) / segs;
          const px0 = x0 + (x1 - x0) * u0;
          const py0 = y0 + (y1 - y0) * u0 + Math.sin(u0 * Math.PI) * sagOffset;
          const px1 = x0 + (x1 - x0) * u1;
          const py1 = y0 + (y1 - y0) * u1 + Math.sin(u1 * Math.PI) * sagOffset;
          this.worldGfx.lineBetween(px0, py0, px1, py1);
        }
      }
    }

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
          const progress = 1 - plat.crumbleTimer / 180;
          this.worldGfx.lineStyle(1.5, 0x38f2ff, 0.35 + 0.2 * Math.sin(t * 8));
          this.worldGfx.strokeRect(plat.x + 2, plat.y + 2, plat.w - 4, plat.h - 4);
          this.worldGfx.fillStyle(0x38f2ff, 0.24);
          this.worldGfx.fillRect(plat.x + 4, plat.y + plat.h - 5, Math.round((plat.w - 8) * progress), 2);
          continue;
        }
        const shakeX = plat.crumbleState === "shaking" ? Math.sin(t * 72) * 3 : 0;
        const shakeY = plat.crumbleState === "shaking" ? Math.cos(t * 84) * 1.5 : 0;
        const gx = Math.round(plat.x + shakeX);
        const gy = Math.round(plat.y + shakeY);
        const warnFlash = plat.crumbleState === "shaking" && Math.floor(t * 18) % 2 === 0;
        const borderCol = warnFlash ? 0xff5a7e : 0x38f2ff;
        const bodyCol = warnFlash ? 0x6b1834 : 0x164e63;

        this.worldGfx.fillStyle(bodyCol, 0.72);
        this.worldGfx.fillRect(gx, gy, plat.w, plat.h);
        this.worldGfx.fillStyle(0xd8ffff, warnFlash ? 0.45 : 0.35);
        for (let sx = gx + 10; sx < gx + plat.w - 14; sx += 26) {
          this.worldGfx.fillRect(sx, gy + 3, 10, 3);
          this.worldGfx.fillRect(sx - 4, gy + 7, 10, 3);
        }
        if (plat.crumbleState === "shaking") {
          this.worldGfx.lineStyle(2, 0xffc44d, 0.95);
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
        this.worldGfx.fillStyle(0x232838, 0.96);
        this.worldGfx.fillRect(plat.x, plat.y, plat.w, plat.h);
        this.worldGfx.lineStyle(2, 0x454f69, 0.9);
        for (let tx = plat.x + 4; tx < plat.x + plat.w - 16; tx += 18) {
          this.worldGfx.lineBetween(tx, plat.y + 4, tx + 16, plat.y + plat.h - 2);
          this.worldGfx.lineBetween(tx + 16, plat.y + 4, tx, plat.y + plat.h - 2);
        }
        this.worldGfx.fillStyle(acc.main, 0.92);
        this.worldGfx.fillRect(plat.x - 2, plat.y, plat.w + 4, 3);
        this.worldGfx.fillStyle(acc.bright, 0.8);
        this.worldGfx.fillRect(plat.x - 2, plat.y, plat.w + 4, 1);
        continue;
      }

      // 3. Solid Weathered Brick & Concrete Rain-Wet Rooftops (1:1 Mockup Aesthetic!)
      if (tile) {
        tile.setVisible(true);
      } else {
        this.worldGfx.fillStyle(0x3a2832, 1);
        this.worldGfx.fillRect(plat.x, plat.y + 10, plat.w, plat.h - 10);
      }

      // Crisp dark masonry outline along left/right edges + subtle wet concrete corner trim
      this.worldGfx.fillStyle(0x14101c, 0.96);
      this.worldGfx.fillRect(plat.x, plat.y + 10, 3, plat.h - 10);
      this.worldGfx.fillRect(plat.x + plat.w - 3, plat.y + 10, 3, plat.h - 10);
      this.worldGfx.fillStyle(0x525c73, 0.45);
      this.worldGfx.fillRect(plat.x + 3, plat.y + 10, 2, plat.h - 10);

      // Stepped Rain-Slicked Concrete Parapet & Dripping Metal Cornice Overhang
      // Deep drop shadow under cornice onto brickwork
      this.worldGfx.fillStyle(0x110d18, 0.92);
      this.worldGfx.fillRect(plat.x - 4, plat.y + 11, plat.w + 8, 5);
      // Main wet concrete parapet slab
      this.worldGfx.fillStyle(0x4b5469, 1);
      this.worldGfx.fillRect(plat.x - 5, plat.y, plat.w + 10, 11);
      // Darker underside concrete lip
      this.worldGfx.fillStyle(0x2a3040, 1);
      this.worldGfx.fillRect(plat.x - 5, plat.y + 8, plat.w + 10, 3);
      // Subtle weathered rust patina accents along concrete parapet (just like mockup!)
      for (let rx = plat.x + 24; rx < plat.x + plat.w - 28; rx += 74) {
        this.worldGfx.fillStyle(0x6e4438, 0.78);
        this.worldGfx.fillRect(rx, plat.y + 3, 18, 4);
        this.worldGfx.fillStyle(0x4c2e28, 0.65);
        this.worldGfx.fillRect(rx + 6, plat.y + 7, 10, 3);
      }
      // Crisp rain-sheened concrete top rim highlight
      this.worldGfx.fillStyle(0x8899b5, 0.9);
      this.worldGfx.fillRect(plat.x - 4, plat.y, plat.w + 8, 2);

      // Luminous Cyan Neon Edge Trim Strip + Soft Cornice Underglow (exact mockup signature!)
      this.worldGfx.fillStyle(acc.main, 0.24);
      this.worldGfx.fillRect(plat.x - 6, plat.y + 8, plat.w + 12, 8);
      this.worldGfx.fillStyle(acc.main, 0.96);
      this.worldGfx.fillRect(plat.x - 5, plat.y + 6, plat.w + 10, 3);
      this.worldGfx.fillStyle(acc.bright, 0.9);
      this.worldGfx.fillRect(plat.x - 3, plat.y + 6, plat.w + 6, 1);

      // Glistening Rain Puddles reflecting cyan sky along the rooftop surface!
      if (plat.w >= 140) {
        const shimmer = 0.28 + 0.14 * Math.sin(t * 4.2 + plat.x * 0.015);
        for (let px = plat.x + 28; px < plat.x + plat.w - 64; px += 126) {
          const pw = Math.min(54, plat.x + plat.w - px - 18);
          if (pw < 18) continue;
          this.worldGfx.fillStyle(0x60d8ff, shimmer);
          this.worldGfx.fillRect(px, plat.y + 1, pw, 3);
          this.worldGfx.fillStyle(0xd8ffff, shimmer * 0.85);
          this.worldGfx.fillRect(px + 6, plat.y + 1, Math.max(8, pw - 16), 1);
        }
      }

      // Draw crisp safety railings, curved ladder rails & antennas belonging to this platform
      for (const prop of plat.props) {
        const px = plat.x + prop.offsetX;
        if (prop.kind === "railing") {
          const rw = prop.width ?? 80;
          this.worldGfx.fillStyle(0x4b556e, 0.9);
          this.worldGfx.fillRect(px, plat.y - 16, rw, 2);
          this.worldGfx.fillRect(px, plat.y - 8, rw, 2);
          this.worldGfx.fillStyle(0x7c8aa8, 0.65);
          this.worldGfx.fillRect(px, plat.y - 16, rw, 1);
          for (let rx = px; rx <= px + rw; rx += 16) {
            this.worldGfx.fillStyle(0x3a4357, 0.95);
            this.worldGfx.fillRect(rx, plat.y - 16, 2, 16);
          }
        } else if (prop.kind === "antenna") {
          this.worldGfx.fillStyle(0x525d78, 0.92);
          this.worldGfx.fillRect(px, plat.y - 36, 2, 36);
          this.worldGfx.fillRect(px - 7, plat.y - 24, 16, 2);
          this.worldGfx.fillRect(px - 4, plat.y - 16, 10, 1);
          const blink = Math.sin(t * 4.5 + px) > 0 ? 1 : 0.25;
          this.worldGfx.fillStyle(0xff4a6e, blink);
          this.worldGfx.fillCircle(px + 1, plat.y - 37, 2.8);
        }
      }

      // Wall-jump tactile neon grip strips on the chimney walls
      if (plat.id === "roof-wall-l" || plat.id === "roof-wall-r") {
        const faceX = plat.id === "roof-wall-l" ? plat.x + plat.w - 3 : plat.x;
        const glowPulse = 0.65 + 0.35 * Math.sin(t * 6);
        this.worldGfx.fillStyle(0x38f2ff, glowPulse);
        this.worldGfx.fillRect(faceX, plat.y + 14, 3, Math.min(148, plat.h - 24));
        for (let cy = plat.y + 34; cy < plat.y + 145; cy += 30) {
          const arrowX = plat.id === "roof-wall-l" ? faceX + 10 : faceX - 10;
          this.worldGfx.lineStyle(2, 0x38f2ff, 0.55 * glowPulse);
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
        const pulse = 0.14 + 0.08 * Math.sin(t * 6);
        this.worldGfx.fillStyle(0x38f2ff, pulse);
        this.worldGfx.fillRect(cp.x - 6, cp.y - 84, 12, 84);
        this.worldGfx.fillStyle(0xd8ffff, pulse * 1.4);
        this.worldGfx.fillRect(cp.x - 2, cp.y - 84, 4, 84);
      }
    }

    // Curated 3-state Vertical Spring Jump Pads (compressed -> extended -> idle, baseplate locked at origin 0.5, 1.0)
    for (const pad of s.jumpPads) {
      const sp = this.springSprites.get(pad.id);
      if (sp) {
        const padState = getJumpPadVisualState(pad);
        const desiredKey = resolveJumpPadTextureKey(padState);
        const targetKey = this.textures.exists(desiredKey) ? desiredKey : "jump-pad";
        if (sp.texture?.key !== targetKey && this.textures.exists(targetKey)) {
          sp.setTexture(targetKey);
        }
        sp.setScale(JUMPPAD_BASE_SCALE, JUMPPAD_BASE_SCALE);
      }
      // Subtle cyan puddle reflection pool beneath spring pad
      const glowAlpha = 0.22 + 0.12 * Math.sin(t * 6);
      this.worldGfx.fillStyle(0x38f2ff, glowAlpha);
      this.worldGfx.fillEllipse(pad.x, pad.y + 1, 64, 10);
      this.worldGfx.fillStyle(0x9efeff, glowAlpha * 0.7);
      this.worldGfx.fillEllipse(pad.x, pad.y + 1, 36, 4);
      // Rising subtle chevron hint above pad
      const lift = (t * 26) % 16;
      const cheY = pad.y - 48 - lift;
      this.worldGfx.lineStyle(1.8, 0x7ef9ff, Math.max(0, 0.72 - lift / 18));
      this.worldGfx.lineBetween(pad.x - 6, cheY + 4, pad.x, cheY);
      this.worldGfx.lineBetween(pad.x, cheY, pad.x + 6, cheY + 4);
    }

    // Curated Dash Recharge Crystals (`assets/dash-crystal.png`) with floating glow & pixel glints!
    for (const crys of s.crystals) {
      const bob = Math.sin(t * 4.0 + crys.x * 0.02) * 5.5;
      const sp = this.crystalSprites.get(crys.id);
      if (crys.active) {
        const cy = crys.y + bob;
        this.worldGfx.fillStyle(0x38f2ff, 0.16 + 0.07 * Math.sin(t * 6));
        this.worldGfx.fillCircle(crys.x, cy, 26);
        this.worldGfx.fillStyle(0x5cffd6, 0.12);
        this.worldGfx.fillCircle(crys.x, cy, 18);
        // Tiny orbiting pixel glints matching the approved mockup!
        const sp1 = Math.sin(t * 5 + crys.x) > 0 ? 1 : 0.35;
        this.worldGfx.fillStyle(0xe8ffff, sp1);
        this.worldGfx.fillRect(Math.round(crys.x - 19), Math.round(cy - 14), 3, 3);
        this.worldGfx.fillRect(Math.round(crys.x + 17), Math.round(cy + 10), 2, 2);
        this.worldGfx.fillStyle(0x3cffc8, 1 - sp1 * 0.5);
        this.worldGfx.fillRect(Math.round(crys.x + 16), Math.round(cy - 16), 2, 2);
        if (sp) {
          if (sp.texture?.key !== "dash-crystal") sp.setTexture("dash-crystal");
          sp.setPosition(crys.x, cy).setAlpha(1).setScale(CRYSTAL_BASE_SCALE);
        }
      } else {
        const refill = 1 - crys.respawnTicks / 150;
        this.worldGfx.lineStyle(2, 0x38f2ff, 0.45);
        this.worldGfx.strokeCircle(crys.x, crys.y, 16 * refill);
        if (sp) {
          const ghostKey = ensureRealSpriteGhostTexture(this, "dash-crystal", "cyan");
          if (sp.texture?.key !== ghostKey && this.textures.exists(ghostKey)) {
            sp.setTexture(ghostKey);
          }
          sp.setPosition(crys.x, crys.y).setAlpha(0.36).setScale(CRYSTAL_BASE_SCALE * 0.92);
        }
      }
    }

    // Handcrafted 5-Point Golden Pixel Stars!
    for (const lan of s.lanterns) {
      const sp = this.coinSprites.get(lan.id);
      if (lan.collected) {
        if (sp) sp.setVisible(false);
        continue;
      }
      const coinFrame = Math.floor(t * 7 + lan.x * 0.025) % 6;
      const bob = Math.sin(t * 4.4 + lan.x * 0.015) * 4.5;
      const cy = lan.y + bob;
      const haloColor = lan.bonus ? 0xff6aa2 : 0xffd859;
      this.worldGfx.fillStyle(haloColor, 0.2 + 0.08 * Math.sin(t * 5.5 + lan.x));
      this.worldGfx.fillCircle(lan.x, cy, lan.bonus ? 21 : 18);
      if (sp) {
        const key = lan.bonus ? `px-coin-bonus-${coinFrame}` : `px-coin-${coinFrame}`;
        if (sp.texture?.key !== key && this.textures.exists(key)) sp.setTexture(key);
        sp.setVisible(true).setPosition(lan.x, cy);
      } else {
        this.worldGfx.fillStyle(0xffd859, 1);
        this.worldGfx.fillCircle(lan.x, cy, 8);
      }
      if (this.selectedObjectId === lan.id) {
        this.worldGfx.lineStyle(2, 0xffffff, 1);
        this.worldGfx.strokeCircle(lan.x, cy, 22);
      }
    }

    // Neon Pulse Lasers (crisp 3-state telegraph)
    for (const laser of s.lasers) {
      this.worldGfx.fillStyle(0x282f42, 1);
      this.worldGfx.fillRect(laser.x - 8, laser.y1 - 8, 16, 10);
      this.worldGfx.fillRect(laser.x - 8, laser.y2 - 2, 16, 10);
      const ledCol = laser.mode === "active" ? 0xff3b5c : laser.mode === "warn" ? 0xffc44d : 0x38f2ff;
      this.worldGfx.fillStyle(ledCol, 1);
      this.worldGfx.fillRect(laser.x - 4, laser.y1 - 4, 8, 3);
      this.worldGfx.fillRect(laser.x - 4, laser.y2 + 1, 8, 3);

      if (laser.mode === "safe") {
        for (let y = laser.y1 + 6; y < laser.y2 - 4; y += 12) {
          this.worldGfx.fillStyle(0x38f2ff, 0.2);
          this.worldGfx.fillRect(laser.x - 1, y, 2, 5);
        }
      } else if (laser.mode === "warn") {
        const flash = 0.45 + 0.55 * Math.abs(Math.sin(t * 28));
        const wBeam = 2 + laser.modeProgress * 4;
        this.worldGfx.fillStyle(0xffc44d, flash * 0.45);
        this.worldGfx.fillRect(laser.x - wBeam, laser.y1 + 2, wBeam * 2, laser.y2 - laser.y1 - 4);
        this.worldGfx.fillStyle(0xff4c96, flash * 0.9);
        this.worldGfx.fillRect(laser.x - 1, laser.y1 + 2, 2, laser.y2 - laser.y1 - 4);
        this.worldGfx.fillStyle(0xffc44d, flash);
        this.worldGfx.fillCircle(laser.x, laser.y1 + 2, 4 + laser.modeProgress * 4);
        this.worldGfx.fillCircle(laser.x, laser.y2 - 2, 4 + laser.modeProgress * 4);
      } else {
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
      this.worldGfx.fillStyle(0x23283b, 1);
      this.worldGfx.fillRect(coil.x, coil.y - 6, coil.w, 6);
      this.worldGfx.fillStyle(0xff3b5c, 0.9);
      for (let cx = coil.x + 4; cx < coil.x + coil.w - 4; cx += 12) {
        this.worldGfx.fillRect(cx, coil.y - 9, 6, 4);
      }
      this.worldGfx.lineStyle(2, 0xffc44d, 0.9);
      const midY = coil.y - 11 - Math.abs(Math.sin(t * 32)) * 5;
      this.worldGfx.lineBetween(coil.x + 4, coil.y - 8, coil.x + coil.w * 0.35, midY);
      this.worldGfx.lineBetween(coil.x + coil.w * 0.35, midY, coil.x + coil.w * 0.7, coil.y - 13);
      this.worldGfx.lineBetween(coil.x + coil.w * 0.7, coil.y - 13, coil.x + coil.w - 4, coil.y - 8);
    }

    // Goal: Curated Swirling Neon Vortex Portal (`assets/neon-portal.png`) + Rooftop Reflection Glow!
    const gx = s.goal.x;
    const gy = s.goal.y + 2;
    const roofY = s.goal.y + 56;
    const portalBob = Math.sin(t * 2.8) * 4.5;
    const pulse = 1 + Math.sin(t * 4.2) * 0.04;

    // Soft glowing reflection pool cast onto the wet rooftop below the portal (exact mockup detail!)
    this.worldGfx.fillStyle(0x38f2ff, 0.24 + 0.08 * Math.sin(t * 4.5));
    this.worldGfx.fillEllipse(gx, roofY + 2, 118, 16);
    this.worldGfx.fillStyle(0xbcf9ff, 0.32 + 0.1 * Math.sin(t * 5.2));
    this.worldGfx.fillEllipse(gx, roofY + 2, 62, 7);

    // Subtle atmospheric sky aura behind vortex
    this.worldGfx.fillStyle(0x38f2ff, 0.09 + 0.04 * Math.sin(t * 3));
    this.worldGfx.fillCircle(gx, gy + portalBob, 68 * pulse);
    this.worldGfx.fillStyle(0x7c5cff, 0.08);
    this.worldGfx.fillCircle(gx, gy + portalBob, 50 * pulse);

    if (this.portalSprite) {
      this.portalSprite
        .setPosition(gx, gy + portalBob)
        .setScale(
          PORTAL_BASE_SCALE * (1 + Math.sin(t * 3.8) * 0.045),
          PORTAL_BASE_SCALE * (1 + Math.cos(t * 3.8) * 0.035),
        )
        .setRotation(Math.sin(t * 2.4) * 0.06);
    } else {
      this.worldGfx.lineStyle(3, 0x38f2ff, 0.85);
      this.worldGfx.strokeEllipse(gx, gy + portalBob, 72, 108);
    }

    // Orbiting bright pixel energy particles swirling smoothly around the vortex
    for (let i = 0; i < 8; i++) {
      const a1 = t * 2.6 + (i * Math.PI * 2) / 8;
      const px = Math.round(gx + Math.cos(a1) * (42 + (i % 2) * 8));
      const py = Math.round(gy + portalBob + Math.sin(a1) * (58 + (i % 2) * 6));
      this.worldGfx.fillStyle(i % 2 === 0 ? 0x5cf6ff : 0xc4b5fd, 0.85);
      this.worldGfx.fillRect(px - 1, py - 1, 3, 3);
    }
  }

  private drawScarf(): void {
    // All multi-state hero frames (idle-0..1, run-0..5, jump, fall, dash) ship with integrated
    // animated crimson scarves; keep scarfGfx clear so no detached ribbon ever floats in the sky.
    this.scarfGfx.clear();
  }

  private drawRainAndForegroundMotes(camScrollX: number, camScrollY: number, w: number, h: number): void {
    this.rainGfx.clear();
    const reduced = Boolean(this.sim.tuning.reducedMotion);
    const s = this.sim.state;
    const t = this.renderTimeSec;

    // 1. Crisp slanted nocturnal rain + real rooftop raindrop splash ripples!
    const dropCount = reduced ? 24 : this.rainDrops.length;
    for (let i = 0; i < dropCount; i++) {
      const d = this.rainDrops[i]!;
      const yNorm = (d.y + t * d.speed) % 1;
      const xNorm = ((d.x - t * d.speed * 0.24 - camScrollX * (d.layer === 1 ? 0.0005 : 0.00025)) % 1.3 + 1.3) % 1.3 - 0.1;
      const sx = xNorm * w;
      const sy = yNorm * h;
      const worldX = sx + camScrollX;
      const worldY = sy + camScrollY;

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

      const color = d.layer === 1 ? 0xb4ecff : 0x8ea0c9;
      const alpha = d.layer === 1 ? 0.28 : 0.15;
      this.rainGfx.lineStyle(d.layer === 1 ? 1.3 : 1, color, alpha);
      this.rainGfx.lineBetween(sx, sy, sx - d.len * 0.24, sy + d.len);
    }

    // 2. Rooftop rain splash ripples
    for (const sp of this.rainSplashes) {
      if (!sp.active) continue;
      const u = sp.ageSec / sp.lifetimeSec;
      const alpha = (1 - u) * 0.62;
      const sx = sp.x - camScrollX;
      const sy = sp.y - camScrollY;
      const spread = 2 + u * 7;
      const lift = Math.sin(u * Math.PI) * 5;
      this.rainGfx.fillStyle(0xaef2ff, alpha);
      this.rainGfx.fillRect(Math.round(sx - spread), Math.round(sy - lift), 2, 2);
      this.rainGfx.fillRect(Math.round(sx + spread), Math.round(sy - lift), 2, 2);
      this.rainGfx.fillRect(Math.round(sx - spread * 0.8), Math.round(sy), Math.round(spread * 1.6), 1);
    }

    // 3. Delicate drifting neon ambient motes
    if (!reduced) {
      const moteColors = [0x38f2ff, 0xff6aa2, 0xffd859];
      for (let i = 0; i < 12; i++) {
        const mx = (((i * 211 + t * (14 + (i % 4) * 6) - camScrollX * 1.15) % (w + 80)) + (w + 80)) % (w + 80) - 40;
        const my = (((i * 109 + Math.sin(t * 1.3 + i) * 30) % h) + h) % h;
        const alpha = 0.16 + 0.18 * Math.abs(Math.sin(t * 2.0 + i));
        this.rainGfx.fillStyle(moteColors[i % moteColors.length]!, alpha);
        this.rainGfx.fillRect(Math.round(mx), Math.round(my), 2, 2);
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

    // 120Hz dual-snapshot interpolated presentation pose!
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

    // Render layered translucent cyan/coral dash afterimages using the real hero-fox-dash sprite!
    for (let i = 0; i < this.dashGhosts.length; i++) {
      const g = this.dashGhosts[i]!;
      const img = this.dashGhostSprites[i];
      if (!img) continue;
      if (!g.active) {
        img.setVisible(false);
        continue;
      }
      const lifeFrac = 1 - g.ageSec / g.lifetimeSec;
      const alpha = Math.max(0, lifeFrac * (g.tintStyle === "pink" ? 0.62 : 0.56));
      const texKey = ensureRealSpriteGhostTexture(this, g.sourceKey, g.tintStyle);
      if (img.texture?.key !== texKey && this.textures.exists(texKey)) {
        img.setTexture(texKey);
      }
      img
        .setVisible(true)
        .setPosition(g.x, g.y)
        .setFlipX(g.flipX)
        .setRotation(g.rotation)
        .setScale(g.scaleX, g.scaleY)
        .setAlpha(alpha);
    }

    // Resolve multi-state hero animation (Idle / Run 6-frame / Jump / Fall / Dash) on shared 192x128 baseline
    const footY = pose.playerY + PLAYER_HALF_H;
    const resolvedAnim = resolveHeroAnimState(p, this.renderTimeSec, this.runAnimPhase);
    this.lastHeroAnim = resolvedAnim;

    const baseHeroTex = this.textures.exists(resolvedAnim.textureKey)
      ? resolvedAnim.textureKey
      : this.textures.exists("hero-fox")
        ? "hero-fox"
        : "hero-fox-dash";

    let poseScaleX = HERO_BASE_SCALE * sq.scaleX;
    let poseScaleY = HERO_BASE_SCALE * sq.scaleY;
    const poseRot = resolvedAnim.rotationRad;

    if (resolvedAnim.state === "dash") {
      poseScaleX *= 1.08;
      poseScaleY *= 0.94;
    }

    this.drawScarf();

    const hideForRespawn = s.respawnTicksLeft > 0;
    const blinkDim = p.invulnTicks > 0 && Math.floor(this.renderTimeSec * 22) % 2 === 0;
    const isHitFlashing = flash.active && flash.alpha > 0.35;

    if (this.heroSprite) {
      if (hideForRespawn) {
        this.heroSprite.setVisible(false);
        const reformProgress = 1 - s.respawnTicksLeft / 15;
        this.fxGfx.lineStyle(2.5, 0x38f2ff, 0.85);
        this.fxGfx.strokeCircle(s.respawnTargetX, s.respawnTargetY, 34 * (1 - reformProgress) + 6);
        this.fxGfx.fillStyle(0x38f2ff, 0.3);
        this.fxGfx.fillRect(s.respawnTargetX - 8, s.respawnTargetY - 40, 16, 60);
      } else {
        const targetTex = isHitFlashing
          ? ensureRealSpriteGhostTexture(this, baseHeroTex, "white")
          : baseHeroTex;
        if (this.heroSprite.texture?.key !== targetTex && this.textures.exists(targetTex)) {
          this.heroSprite.setTexture(targetTex);
        }
        // Soft grounded contact shadow on wet rooftop beneath fox's sneakers
        if (p.grounded) {
          this.worldGfx.fillStyle(0x090b16, 0.42);
          this.worldGfx.fillEllipse(pose.playerX, footY + 1, 38, 7);
        }
        this.heroSprite
          .setVisible(true)
          .setPosition(pose.playerX, footY + 1)
          .setFlipX(p.facing < 0)
          .setRotation(poseRot)
          .setScale(poseScaleX, poseScaleY)
          .setAlpha(blinkDim ? 0.45 : 1);
      }
    }

    // Delicate kinetic speed streaks trailing cleanly behind torso during dash
    if (p.dashTicksLeft > 0 && !this.sim.tuning.reducedMotion && this.trailGlowEnabled) {
      const dx = p.dashDirX;
      const dy = p.dashDirY;
      const torsoY = footY - 38;
      this.fxGfx.lineStyle(2, 0x38f2ff, 0.72);
      this.fxGfx.lineBetween(pose.playerX - dx * 28, torsoY - dy * 28 - 10, pose.playerX - dx * 74, torsoY - dy * 74 - 10);
      this.fxGfx.lineStyle(1.6, lightenHex(this.scarfColorHex, 24), 0.62);
      this.fxGfx.lineBetween(pose.playerX - dx * 32, torsoY - dy * 32 + 10, pose.playerX - dx * 78, torsoY - dy * 78 + 10);
    }

    // Subtle magnet aura ring when lantern-aura relic is active
    if (s.auraRadius > 60 && !hideForRespawn) {
      this.fxGfx.lineStyle(1.5, 0xffd859, 0.2 + 0.1 * Math.sin(this.renderTimeSec * 5));
      this.fxGfx.strokeCircle(pose.playerX, pose.playerY, s.auraRadius * 0.45);
    }

    if (this.selectedObjectId === "hero-fox") {
      this.fxGfx.lineStyle(2, 0x38f2ff, 1);
      this.fxGfx.strokeCircle(pose.playerX, pose.playerY, 32);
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

    const playerBounds = toBounds(s.player.x, s.player.y, 28);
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
      const b = toBounds(pad.x, pad.y - 16, 24);
      out.push({
        sceneId: s.sceneId,
        objectId: pad.id,
        parentId,
        label: "霓虹弹跳垫",
        kind: "prop",
        zIndex: 5,
        depth: 4,
        assetSlotId: "jump-pad",
        worldPos: { x: pad.x, y: pad.y },
        visible: Boolean(b),
        props: { power: pad.power },
        ...(b ? { screenBounds: b } : {}),
      });
    }

    for (const crys of s.crystals) {
      if (out.length >= 125) break;
      const b = toBounds(crys.x, crys.y, 20);
      out.push({
        sceneId: s.sceneId,
        objectId: crys.id,
        parentId,
        label: "冲刺充能水晶",
        kind: "prop",
        zIndex: 6,
        depth: 5,
        assetSlotId: "dash-crystal",
        worldPos: { x: crys.x, y: crys.y },
        visible: Boolean(b),
        props: { active: crys.active },
        ...(b ? { screenBounds: b } : {}),
      });
    }

    const gb = toBounds(s.goal.x, s.goal.y, 44);
    out.push({
      sceneId: s.sceneId,
      objectId: "neon-portal",
      parentId,
      label: "霓虹传送门",
      kind: "goal",
      zIndex: 7,
      depth: 5,
      assetSlotId: "neon-portal",
      worldPos: { ...s.goal },
      visible: Boolean(gb),
      props: { lanternsCollected: s.lanternsCollected },
      ...(gb ? { screenBounds: gb } : {}),
    });

    return out;
  }
}

export { HERO_FRAME_W, HERO_FRAME_H };
