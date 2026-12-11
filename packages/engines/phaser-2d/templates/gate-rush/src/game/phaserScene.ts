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
import { getGameCopy, type GameCopy, type GameLocale } from "./i18n.js";
import { bakeGateRushFxTextures } from "./sprites.js";

export interface GateRushAssetUrls {
  skybridgeBg?: string;
  heroTrooper?: string;
  enemyTrooper?: string;
  titanBoss?: string;
  tacticalBarrel?: string;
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

interface RenderSnapshot {
  playerX: number;
  playerY: number;
  bolts: ReadonlyMap<number, { x: number; y: number }>;
  salvos: ReadonlyMap<number, { x: number; y: number }>;
  barricades: ReadonlyMap<string, { x: number; y: number }>;
  gates: ReadonlyMap<string, number>;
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
  shadow: Phaser.GameObjects.Image;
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

interface BridgeLayout {
  cx: number;
  bgW: number;
  bgH: number;
  roadHalfAtBase: number;
  roadScale: number;
  baseY: number;
  vpY: number;
  isWide: boolean;
}

const VIEW_DEPTH = 900;
const PERSP_STRENGTH = 1.65;
const FAR_CLIP_DZ = 820;
const BOSS_FAR_CLIP_DZ = 1120;
const NEAR_CLIP_DZ = -210;
const MAX_VISIBLE_TROOPERS = 34;
const MAX_PARTICLES = 240;
const SKYBRIDGE_ASPECT = 720 / 1280;

// Curated staggered diamond/chevron formation ranks (mirrors the approved mockup phalanx!)
const FORMATION_SLOTS: ReadonlyArray<readonly [number, number]> = [
  [0, -28],
  [-20, -14], [20, -14],
  [-38, 0], [0, 0], [38, 0],
  [-52, 15], [-18, 15], [18, 15], [52, 15],
  [-42, 30], [-14, 30], [14, 30], [42, 30],
  [-28, 45], [0, 45], [28, 45],
  [-58, 28], [58, 28],
  [-50, 44], [50, 44],
  [-34, 58], [-11, 58], [11, 58], [34, 58],
  [-56, 56], [56, 56],
  [-44, 70], [-22, 70], [0, 70], [22, 70], [44, 70],
  [-30, 82], [30, 82],
];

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
  const gates = new Map<string, number>();
  for (const gate of s.gates) gates.set(gate.id, gate.x);
  return {
    playerX: s.player.x,
    playerY: s.player.y,
    bolts,
    salvos,
    barricades,
    gates,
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
  const gates = new Map<string, number>();
  for (const [id, gx] of curr.gates) {
    const p = prev.gates.get(id);
    gates.set(id, p !== undefined ? lerpPresentationValue(p, gx, alpha) : gx);
  }
  return {
    playerX: lerpPresentationValue(prev.playerX, curr.playerX, alpha),
    playerY: lerpPresentationValue(prev.playerY, curr.playerY, alpha),
    bolts,
    salvos,
    barricades,
    gates,
  };
}

export class GateRushScene extends Phaser.Scene {
  private readonly assetUrls: GateRushAssetUrls;
  private readonly copy: GameCopy;

  private duskSkyImg?: Phaser.GameObjects.Image;
  private skybridgeImg?: Phaser.GameObjects.Image;
  private damageVignetteImg?: Phaser.GameObjects.Image;
  private bgGfx!: Phaser.GameObjects.Graphics;
  private roadFxGfx!: Phaser.GameObjects.Graphics;
  private worldGfx!: Phaser.GameObjects.Graphics;
  private fxGfx!: Phaser.GameObjects.Graphics;
  private uiGfx!: Phaser.GameObjects.Graphics;

  private labels: Phaser.GameObjects.Text[] = [];
  private trooperPool: TrooperVisual[] = [];
  private enemyPool: Phaser.GameObjects.Image[] = [];
  private propPool: Phaser.GameObjects.Image[] = [];
  private shadowPool: Phaser.GameObjects.Image[] = [];
  private boltPool: Phaser.GameObjects.Image[] = [];
  private glowPool: Phaser.GameObjects.Image[] = [];
  private mistPool: Phaser.GameObjects.Image[] = [];
  private callouts: FloatingCallout[] = [];

  private bossSprite!: Phaser.GameObjects.Image;
  private bossShadow!: Phaser.GameObjects.Image;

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
  private muzzleFlashAlpha = 0;
  private damageVignette = 0;
  private bossRecoil = 0;
  private bossSalvoCountPrev = 0;
  private gateRipples: Array<{ x: number; y: number; color: number; age: number; life: number }> = [];

  constructor(
    private readonly sim: GateRushSim,
    private readonly readInput: () => SimInput,
    private readonly onEvents: (events: SimEvent[]) => void,
    assets?: GateRushAssetUrls | string,
    locale: GameLocale = "zh-CN",
  ) {
    super("GateRushScene");
    this.assetUrls = typeof assets === "string" ? { heroTrooper: assets } : (assets ?? {});
    this.copy = getGameCopy(locale);
    this.juice = createJuice2D<SimInput>({
      reducedMotion: sim.tuning.reducedMotion,
      shake: { maxOffsetX: 10, maxOffsetY: 8, maxAngleRad: 0.012, decayPerSec: 3.1, frequencyHz: 30 },
    });
    this.presentation = createFixedStepPresentation(
      captureRenderSnapshot(sim),
      (snap) => snap,
      blendRenderSnapshot,
    );
    this.prevSquadCount = sim.state.squad;
  }

  preload(): void {
    if (this.assetUrls.skybridgeBg) this.load.image("skybridge-bg", this.assetUrls.skybridgeBg);
    if (this.assetUrls.heroTrooper) this.load.image("hero-trooper", this.assetUrls.heroTrooper);
    if (this.assetUrls.enemyTrooper) this.load.image("enemy-trooper", this.assetUrls.enemyTrooper);
    if (this.assetUrls.titanBoss) this.load.image("titan-boss", this.assetUrls.titanBoss);
    if (this.assetUrls.tacticalBarrel) this.load.image("tactical-barrel", this.assetUrls.tacticalBarrel);
  }

  create(): void {
    bakeGateRushFxTextures(this);
    if (this.textures.exists("hero-trooper")) this.heroLoaded = true;

    this.bgGfx = this.add.graphics().setDepth(0);
    if (this.textures.exists("fx-dusk-sky")) {
      this.duskSkyImg = this.add.image(0, 0, "fx-dusk-sky").setDepth(0.2);
    }

    if (this.textures.exists("skybridge-bg")) {
      this.skybridgeImg = this.add.image(0, 0, "skybridge-bg").setDepth(1);
    }

    this.roadFxGfx = this.add.graphics().setDepth(2);
    this.worldGfx = this.add.graphics().setDepth(4.5);
    this.fxGfx = this.add.graphics().setDepth(16);
    this.uiGfx = this.add.graphics().setDepth(18);

    if (this.textures.exists("fx-damage-vignette")) {
      this.damageVignetteImg = this.add.image(0, 0, "fx-damage-vignette").setDepth(19).setVisible(false);
    }

    // Subtle aerial cloud wisps flanking the skybridge
    for (let i = 0; i < 6; i++) {
      const mist = this.add.image(0, 0, "fx-mist").setDepth(2.5).setVisible(false);
      this.mistPool.push(mist);
    }

    // Obsidian Titan Boss real sprite + grounded contact shadow
    const bossTexKey = this.textures.exists("titan-boss") ? "titan-boss" : "fx-glow";
    this.bossShadow = this.add.image(0, 0, "fx-shadow").setDepth(7.8).setVisible(false);
    this.bossSprite = this.add.image(0, 0, bossTexKey).setOrigin(0.5, 0.92).setDepth(9.5).setVisible(false);

    // Porcelain & blue armored trooper pool (real transparent sprite + soft contact shadow)
    const heroTexKey = this.textures.exists("hero-trooper") ? "hero-trooper" : "fx-glow";
    for (let i = 0; i < MAX_VISIBLE_TROOPERS; i++) {
      const shadow = this.add.image(0, 0, "fx-shadow").setDepth(10.5).setVisible(false);
      const sprite = this.add.image(0, 0, heroTexKey).setOrigin(0.5, 0.88).setDepth(11).setVisible(false);
      this.trooperPool.push({
        sprite,
        shadow,
        ox: 0,
        oy: 0,
        vx: 0,
        vy: 0,
        spawnScale: 1,
        spawnVel: 0,
        recoil: 0,
        phaseOffset: (i * 1.17) % (Math.PI * 2),
      });
    }

    this.cameras.main.setBackgroundColor("#141926");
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

  private isWebGlRenderer(): boolean {
    return this.game?.renderer?.type === Phaser.WEBGL;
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
    this.muzzleFlashAlpha = 0;
    this.damageVignette = 0;
    this.bossRecoil = 0;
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
        for (const t of this.trooperPool) t.recoil = 2.4;
        continue;
      }

      if (ev.detail === "gate_charge") {
        if (!this.sim.tuning.reducedMotion) {
          if (this.gateRipples.length >= 5) this.gateRipples.shift();
          this.gateRipples.push({ x: pt.sx, y: pt.sy - 24 * pt.k, color: 0x7dd3fc, age: 0, life: 0.22 });
          this.spawnBurst(pt.sx, pt.sy - 24 * pt.k, 3, [0x7dd3fc, 0xe0f2fe, 0xf5b95b], "spark", 65, 150, 0.2);
        }
        continue;
      }

      const callout = (fallback?: string) => this.copy.calloutLabel(ev.detail, ev.event, ev.label ?? fallback, ev.value);

      if (ev.detail === "gate_flip" || ev.detail === "gate_unlock") {
        this.juice.shake.addTrauma(ev.detail === "gate_unlock" ? 0.28 : 0.2);
        this.spawnRing(pt.sx, pt.sy - 26 * pt.k, 74 * pt.k, 0x34d399, 0.36);
        this.spawnBurst(pt.sx, pt.sy - 26 * pt.k, 16, [0x5eead4, 0x7dd3fc, 0xffffff, 0xfde68a], "spark", 110, 270, 0.38);
        const text = callout();
        if (text) this.spawnCallout(pt.sx, pt.sy - 32 * pt.k, text, "#6EE7B7", 1.12);
        continue;
      }

      if (ev.detail === "cryo_explode") {
        if (!this.sim.tuning.reducedMotion) this.juice.hitStop.trigger(30);
        this.juice.shake.addTrauma(0.46);
        this.spawnRing(pt.sx, pt.sy - 12 * pt.k, 134 * pt.k, 0x67e8f9, 0.42);
        this.spawnRing(pt.sx, pt.sy - 12 * pt.k, 86 * pt.k, 0xe0f2fe, 0.28);
        this.spawnBurst(pt.sx, pt.sy - 12 * pt.k, 24, [0x67e8f9, 0x38bdf8, 0xe0f2fe, 0xffffff], "shard", 95, 290, 0.48);
        const text = callout("CRYO FREEZE!");
        if (text) this.spawnCallout(pt.sx, pt.sy - 36 * pt.k, text, "#67E8F9", 1.2);
        continue;
      }

      if (ev.detail === "skill_orbital") {
        if (!this.sim.tuning.reducedMotion) this.juice.hitStop.trigger(42);
        this.juice.shake.addTrauma(0.74);
        this.spawnRing(pt.sx, pt.sy, 168 * pt.k, 0x38bdf8, 0.48);
        this.spawnRing(pt.sx, pt.sy, 110 * pt.k, 0xe0f2fe, 0.34);
        this.spawnBurst(pt.sx, pt.sy, 30, [0x38bdf8, 0x7dd3fc, 0xe0f2fe, 0xffffff], "spark", 130, 360, 0.56);
        const text = callout("ORBITAL STRIKE!");
        if (text) this.spawnCallout(pt.sx, pt.sy - 46 * pt.k, text, "#7DD3FC", 1.28);
        continue;
      }

      if (ev.detail === "skill_aegis") {
        this.juice.shake.addTrauma(0.24);
        this.spawnRing(pt.sx, pt.sy, 118, 0x34d399, 0.4);
        this.spawnBurst(pt.sx, pt.sy, 20, [0x34d399, 0xa7f3d0, 0xffffff], "spark", 95, 250, 0.42);
        const text = callout("AEGIS SURGE!");
        if (text) this.spawnCallout(pt.sx, pt.sy - 56, text, "#6EE7B7", 1.22);
        continue;
      }

      if (ev.detail === "aegis_block") {
        this.spawnRing(pt.sx, pt.sy, 72, 0x34d399, 0.28);
        this.spawnBurst(pt.sx, pt.sy, 10, [0x34d399, 0xffffff], "spark", 80, 180, 0.28);
        const text = callout("BLOCKED!");
        if (text) this.spawnCallout(pt.sx, pt.sy - 36, text, "#6EE7B7", 1.05);
        continue;
      }

      if (ev.detail === "boss_laser_warn") {
        this.juice.shake.addTrauma(0.14);
        const text = callout("WARNING!");
        if (text) this.spawnCallout(pt.sx, pt.sy - 72 * pt.k, text, "#FDA4AF", 1.24);
        continue;
      }

      if (ev.detail === "boss_interrupt" || ev.detail === "boss_phase_shift") {
        if (!this.sim.tuning.reducedMotion) this.juice.hitStop.trigger(38);
        this.juice.shake.addTrauma(0.55);
        const col = parseHexColor(ev.color, 0x38bdf8);
        this.spawnRing(pt.sx, pt.sy - 54 * pt.k, 146 * pt.k, col, 0.46);
        this.spawnBurst(pt.sx, pt.sy - 54 * pt.k, 26, [col, 0xfde68a, 0xffffff], "shard", 110, 320, 0.54);
        const text = callout();
        if (text) this.spawnCallout(pt.sx, pt.sy - 90 * pt.k, text, ev.color ?? "#7DD3FC", 1.24);
        continue;
      }

      if (ev.detail === "stage_clear") {
        this.spawnBurst(cam.width * 0.5, cam.height * 0.34, 28, [0xf5b95b, 0x7dd3fc, 0x34d399, 0xffffff], "confetti", 110, 290, 0.9);
        continue;
      }

      if (ev.detail === "gate_buff" || ev.detail === "gate_weapon") {
        if (!this.sim.tuning.reducedMotion) this.juice.hitStop.trigger(24);
        this.juice.shake.addTrauma(ev.detail === "gate_weapon" ? 0.28 : 0.16);
        const col = parseHexColor(ev.color, 0x34d399);
        this.spawnRing(pt.sx, pt.sy - 20 * pt.k, 82 * pt.k, col, 0.36);
        this.spawnBurst(pt.sx, pt.sy - 20 * pt.k, 16, [col, 0xe0f2fe, 0xffffff], "shard", 95, 240, 0.42);
        const text = callout();
        if (text) this.spawnCallout(pt.sx, pt.sy - 34 * pt.k, text, ev.color ?? "#7DD3FC", 1.18);
        continue;
      }

      if (ev.detail === "barrel_hit" || ev.detail === "crate_hit" || ev.detail === "enemy_hit" || ev.detail === "boss_hit") {
        if (!this.sim.tuning.reducedMotion) {
          const sparkCols =
            ev.detail === "crate_hit"
              ? [0xf5b95b, 0xfff7d6]
              : ev.detail === "barrel_hit"
                ? [0xf59e0b, 0xfef3c7]
                : [0xf5b95b, 0x7dd3fc, 0xffffff];
          this.spawnBurst(pt.sx, pt.sy - 18 * pt.k, ev.detail === "boss_hit" ? 5 : 3, sparkCols, "spark", 65, 165, 0.22);
        }
        continue;
      }

      if (ev.detail === "barrel_explode") {
        if (!this.sim.tuning.reducedMotion) this.juice.hitStop.trigger(36);
        this.juice.shake.addTrauma(0.58);
        this.spawnRing(pt.sx, pt.sy - 12 * pt.k, 126 * pt.k, 0xf59e0b, 0.38);
        this.spawnRing(pt.sx, pt.sy - 12 * pt.k, 82 * pt.k, 0xfef3c7, 0.26);
        this.spawnBurst(pt.sx, pt.sy - 12 * pt.k, 22, [0xe86b3a, 0xf5b95b, 0xd97706, 0xfff7ed], "fire", 85, 280, 0.46);
        this.spawnBurst(pt.sx, pt.sy - 12 * pt.k, 16, [0xfef3c7, 0xf59e0b], "spark", 140, 340, 0.34);
        const text = callout("BOOM!!");
        if (text) this.spawnCallout(pt.sx, pt.sy - 36 * pt.k, text, "#FDE68A", 1.24);
        continue;
      }

      if (ev.detail === "weapon_upgrade") {
        if (!this.sim.tuning.reducedMotion) this.juice.hitStop.trigger(30);
        this.juice.shake.addTrauma(0.3);
        this.spawnRing(pt.sx, pt.sy - 18 * pt.k, 90 * pt.k, 0xf5b95b, 0.38);
        this.spawnBurst(pt.sx, pt.sy - 18 * pt.k, 18, [0xf5b95b, 0x7dd3fc, 0xffffff], "spark", 105, 270, 0.44);
        const text = callout("火力升级!");
        if (text) this.spawnCallout(pt.sx, pt.sy - 34 * pt.k, text, "#FDE68A", 1.22);
        continue;
      }

      if (ev.detail === "enemy_defeat") {
        this.juice.shake.addTrauma(0.22);
        this.spawnRing(pt.sx, pt.sy - 16 * pt.k, 58 * pt.k, 0xe86b3a, 0.3);
        this.spawnBurst(pt.sx, pt.sy - 16 * pt.k, 14, [0xe86b3a, 0xf5b95b, 0xfff7ed], "shard", 85, 220, 0.38);
        const text = callout();
        if (text) this.spawnCallout(pt.sx, pt.sy - 26 * pt.k, text, "#BAE6FD", 1.02);
        continue;
      }

      if (ev.detail === "boss_shield_break") {
        if (!this.sim.tuning.reducedMotion) this.juice.hitStop.trigger(40);
        this.juice.shake.addTrauma(0.5);
        this.spawnRing(pt.sx, pt.sy - 60 * pt.k, 136 * pt.k, 0x7dd3fc, 0.44);
        this.spawnBurst(pt.sx, pt.sy - 60 * pt.k, 24, [0x7dd3fc, 0xe0f2fe, 0xffffff, 0xf5b95b], "shard", 120, 320, 0.54);
        const text = callout("SHIELD BREAK");
        if (text) this.spawnCallout(pt.sx, pt.sy - 96 * pt.k, text, "#BAE6FD", 1.24);
        continue;
      }

      if (ev.detail === "boss_defeat") {
        if (!this.sim.tuning.reducedMotion) this.juice.hitStop.trigger(45);
        this.juice.shake.addTrauma(0.8);
        this.spawnRing(pt.sx, pt.sy - 64 * pt.k, 170 * pt.k, 0xf5b95b, 0.52);
        this.spawnRing(pt.sx, pt.sy - 64 * pt.k, 118 * pt.k, 0xe86b3a, 0.4);
        this.spawnBurst(pt.sx, pt.sy - 64 * pt.k, 32, [0xe86b3a, 0xf5b95b, 0xfef3c7, 0xffffff], "fire", 90, 320, 0.62);
        this.spawnBurst(pt.sx, pt.sy - 64 * pt.k, 26, [0xf5b95b, 0x7dd3fc, 0x5eead4, 0xffffff], "shard", 130, 340, 0.8);
        const text = callout("Boss 击破!!");
        if (text) this.spawnCallout(pt.sx, pt.sy - 96 * pt.k, text, "#FDE68A", 1.38);
        continue;
      }

      if (ev.event === "boost") {
        this.juice.shake.addTrauma(0.24);
        this.spawnRing(pt.sx, pt.sy, 102, 0xf5b95b, 0.36);
        this.spawnBurst(pt.sx, pt.sy, 16, [0xf5b95b, 0x7dd3fc, 0xffffff], "spark", 110, 280, 0.36);
        const text = callout("OVERDRIVE");
        if (text) this.spawnCallout(pt.sx, pt.sy - 54, text, "#FDE68A", 1.22);
        continue;
      }

      if (ev.event === "hazard_hit") {
        if (!this.sim.tuning.reducedMotion) this.juice.hitStop.trigger(28);
        this.juice.shake.addTrauma(0.45);
        this.damageVignette = this.sim.tuning.reducedMotion ? 0.14 : 0.42;
        this.spawnRing(pt.sx, pt.sy, 68 * pt.k, 0xe86b3a, 0.32);
        this.spawnBurst(pt.sx, pt.sy, 14, [0xe86b3a, 0x7dd3fc, 0xffffff], "shard", 85, 220, 0.36);
        const text = callout();
        if (text) this.spawnCallout(pt.sx, pt.sy - 36, text, "#FCA5A5", 1.15);
        continue;
      }

      if (ev.event === "run_clear") {
        this.spawnBurst(cam.width * 0.5, cam.height * 0.34, 34, [0xf5b95b, 0x7dd3fc, 0x5eead4, 0xffffff], "confetti", 110, 320, 1.0);
        continue;
      }
    }
  }

  private bridgeLayout(): BridgeLayout {
    const cam = this.cameras.main;
    const aspect = cam.width / Math.max(1, cam.height);
    const isWide = aspect > SKYBRIDGE_ASPECT + 0.04;
    const bgH = cam.height;
    const bgW = isWide ? bgH * SKYBRIDGE_ASPECT : Math.max(cam.width, bgH * SKYBRIDGE_ASPECT);
    const roadHalfAtBase = bgW * 0.342;
    return {
      cx: cam.width * 0.5,
      bgW,
      bgH,
      roadHalfAtBase,
      roadScale: roadHalfAtBase / LANE_HALF_W,
      baseY: cam.height * 0.77,
      vpY: -cam.height * 0.03,
      isWide,
    };
  }

  /**
   * True pinhole perspective aligned to the curated 9:16 skybridge stone deck
   * (`vpY = -0.03 * H`, `baseY = 0.77 * H`, `halfW(y) = 0.342 * bgW * k`).
   */
  private projectPoint(
    wx: number,
    wy: number,
    camY: number,
    shakeX: number,
    shakeY: number,
    layout?: BridgeLayout,
  ): ScreenProjection {
    const L = layout ?? this.bridgeLayout();
    const dz = wy - camY;
    const t = dz / VIEW_DEPTH;
    const clampedT = Math.max(-0.22, t);
    const k = 1 / (1 + clampedT * PERSP_STRENGTH);
    const extraBehindY = t < -0.22 ? (-0.22 - t) * L.bgH * 1.8 : 0;
    const sy = L.vpY + (L.baseY - L.vpY) * k + extraBehindY + shakeY;
    const sx = L.cx + (wx / LANE_HALF_W) * L.roadHalfAtBase * k + shakeX;
    return { sx, sy, k };
  }

  private gateScreenRect(
    gate: MathGate,
    camY: number,
    shakeX: number,
    shakeY: number,
    layout?: BridgeLayout,
    overrideX?: number,
  ): { x: number; y: number; w: number; h: number; k: number; baseSy: number } {
    const L = layout ?? this.bridgeLayout();
    const centerX = overrideX ?? gate.x;
    const pt = this.projectPoint(centerX, gate.y, camY, shakeX, shakeY, L);
    const bounce = gate.bounceTicks > 0 ? 1 + (gate.bounceTicks / 7) * 0.065 : 1;
    const w = 132 * L.roadScale * pt.k * bounce;
    const h = 104 * L.roadScale * pt.k * bounce;
    return { x: pt.sx - w * 0.5, y: pt.sy - h, w, h, k: pt.k, baseSy: pt.sy };
  }

  private formationOffset(index: number, totalSquad: number): { x: number; y: number } {
    const preset = FORMATION_SLOTS[index];
    const compact = totalSquad > 22 ? 0.86 : totalSquad > 12 ? 0.94 : 1;
    if (preset) {
      return { x: preset[0] * compact, y: preset[1] * compact };
    }
    const ring = Math.floor(Math.sqrt(index));
    const ang = index * 2.3999632;
    const r = (10 + ring * 8.5) * compact;
    return {
      x: Math.cos(ang) * r * 1.15,
      y: Math.sin(ang) * r * 0.62 + 16,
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

    // 120Hz smooth lateral bank & spring phalanx settling
    const rawVx = dt > 0 ? (pose.playerX - this.prevPlayerX) / dt : 0;
    this.prevPlayerX = pose.playerX;
    const targetLean = this.sim.tuning.reducedMotion
      ? 0
      : Math.max(-0.16, Math.min(0.16, rawVx * 0.00048));
    this.smoothLean += (targetLean - this.smoothLean) * Math.min(1, dt * 16);

    if (s.squad > this.prevSquadCount) {
      const prevShown = Math.min(MAX_VISIBLE_TROOPERS, this.prevSquadCount);
      const nextShown = Math.min(MAX_VISIBLE_TROOPERS, s.squad);
      for (let i = prevShown; i < nextShown; i++) {
        const slot = this.trooperPool[i];
        if (slot) {
          slot.spawnScale = 0.45;
          slot.spawnVel = 8.2;
        }
      }
    }
    this.prevSquadCount = s.squad;

    const shown = Math.min(MAX_VISIBLE_TROOPERS, s.squad);
    const stiffness = 210;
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

      const sa = (1 - slot.spawnScale) * 260 - slot.spawnVel * 16;
      slot.spawnVel += sa * subDt;
      slot.spawnScale = Math.max(0.12, Math.min(1.45, slot.spawnScale + slot.spawnVel * subDt));
      slot.recoil = Math.max(0, slot.recoil - dt * 24);
    }

    if (s.bossSalvos.length > this.bossSalvoCountPrev) {
      this.bossRecoil = 1;
    }
    this.bossSalvoCountPrev = s.bossSalvos.length;

    this.bossRecoil = Math.max(0, this.bossRecoil - dt * 5.2);
    this.muzzleFlashAlpha = Math.max(0, this.muzzleFlashAlpha - dt * 11);
    this.damageVignette = Math.max(0, this.damageVignette - dt * 1.45);

    for (let i = this.gateRipples.length - 1; i >= 0; i--) {
      const rip = this.gateRipples[i]!;
      rip.age += dt;
      if (rip.age >= rip.life) this.gateRipples.splice(i, 1);
    }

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
      const pop = t < 0.14 ? 0.72 + (t / 0.14) * 0.42 : 1.14 - Math.min(0.14, (t - 0.14) * 0.45);
      const fade = t > 0.65 ? Math.max(0, 1 - (t - 0.65) / 0.35) : 1;
      c.node.setPosition(c.x, c.y).setScale(c.baseScale * pop).setAlpha(fade).setVisible(true);
    }
  }

  private drawWorld(pose: Readonly<RenderSnapshot>, shakeX: number, shakeY: number): void {
    const s = this.sim.state;
    const cam = this.cameras.main;
    const L = this.bridgeLayout();
    const camY = pose.playerY;
    const boostActive = s.boostTicksLeft > 0;
    const pulse = this.sim.tuning.reducedMotion ? 0 : Math.sin(this.renderTime * 6.5);
    const addBlend = Phaser?.BlendModes?.ADD ?? 1;
    const webgl = this.isWebGlRenderer();

    this.bgGfx.clear();
    this.roadFxGfx.clear();
    this.worldGfx.clear();
    this.fxGfx.clear();
    this.uiGfx.clear();

    for (const lbl of this.labels) lbl.setVisible(false);
    for (const img of this.enemyPool) {
      img.clearTint();
      img.setVisible(false);
    }
    for (const img of this.propPool) {
      img.clearTint();
      img.setVisible(false);
    }
    for (const img of this.shadowPool) img.setVisible(false);
    for (const img of this.boltPool) img.setVisible(false);
    for (const img of this.glowPool) img.setVisible(false);

    let lblIdx = 0;
    let enemyImgIdx = 0;
    let propImgIdx = 0;
    let shadowImgIdx = 0;
    let boltImgIdx = 0;
    let glowImgIdx = 0;

    const putLabel = (
      x: number,
      y: number,
      text: string,
      color = "#ffffff",
      fontSize = "22px",
      depth = 14,
      shadowColor = "rgba(8, 12, 22, 0.88)",
    ) => {
      let node = this.labels[lblIdx++];
      if (!node) {
        node = this.add
          .text(x, y, text, {
            fontFamily: "-apple-system, BlinkMacSystemFont, 'SF Pro Display', 'PingFang SC', sans-serif",
            fontSize,
            fontStyle: "700",
            color,
            shadow: { offsetX: 0, offsetY: 2, color: shadowColor, blur: 10, fill: true, stroke: false },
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
        .setShadow(0, 2, shadowColor, 10, false, true)
        .setDepth(depth)
        .setVisible(true);
      return node;
    };

    const allocShadow = (x: number, y: number, sx: number, sy: number, alpha: number, depth: number) => {
      let img = this.shadowPool[shadowImgIdx++];
      if (!img) {
        img = this.add.image(x, y, "fx-shadow");
        this.shadowPool.push(img);
      }
      img.setPosition(x, y).setScale(sx, sy).setAlpha(alpha).setDepth(depth).setVisible(true);
      return img;
    };

    const allocEnemySprite = (key: string, x: number, y: number, scaleX: number, scaleY: number, depth: number, flash: boolean) => {
      let img = this.enemyPool[enemyImgIdx++];
      if (!img) {
        img = this.add.image(x, y, key).setOrigin(0.5, 0.9);
        this.enemyPool.push(img);
      }
      img.setTexture(key).setOrigin(0.5, 0.9).setPosition(x, y).setScale(scaleX, scaleY).setDepth(depth).setVisible(true);
      if (flash && webgl) img.setTint(0xffe0c4);
      else img.clearTint();
      return img;
    };

    const allocPropSprite = (key: string, x: number, y: number, scale: number, depth: number, originY: number, flash: boolean) => {
      let img = this.propPool[propImgIdx++];
      if (!img) {
        img = this.add.image(x, y, key).setOrigin(0.5, originY);
        this.propPool.push(img);
      }
      img.setTexture(key).setOrigin(0.5, originY).setPosition(x, y).setScale(scale).setDepth(depth).setVisible(true);
      if (flash && webgl) img.setTint(0xffe8c8);
      else img.clearTint();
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
    // 1. CURATED TWILIGHT CLOUD-SEA OBSIDIAN SKYBRIDGE BACKDROP
    // =========================================================================
    if (this.duskSkyImg) {
      this.duskSkyImg
        .setPosition(cam.width * 0.5, cam.height * 0.5)
        .setDisplaySize(cam.width, cam.height)
        .setVisible(true);
    }

    if (this.skybridgeImg) {
      // On wide 16:9 desktop viewports, add soft sunlit dusk atmosphere & soft flank vignette around the 9:16 skybridge
      if (L.isWide) {
        allocGlow(cam.width * 0.84, cam.height * 0.24, cam.height * 0.011, 0xf3cfab, 0.24, 0.6);
        allocGlow(cam.width * 0.16, cam.height * 0.34, cam.height * 0.009, 0x7c8ea8, 0.16, 0.6);
      }

      this.skybridgeImg
        .setPosition(L.cx + shakeX * 0.35, cam.height * 0.5 + shakeY * 0.35)
        .setDisplaySize(L.bgW, L.bgH)
        .setVisible(true);
      if (webgl) {
        const stageIdx = s.campaign.currentStageIndex;
        if (stageIdx === 1) this.skybridgeImg.setTint(0xdbeafe);
        else if (stageIdx >= 2) this.skybridgeImg.setTint(0xffedd5);
        else this.skybridgeImg.clearTint();
      }

      // Soft architectural feathering along the left & right edges of the 9:16 skybridge on wide viewports
      if (L.isWide) {
        const edgeL = L.cx - L.bgW * 0.5 + shakeX * 0.35;
        const edgeR = L.cx + L.bgW * 0.5 + shakeX * 0.35;
        for (let step = 0; step < 6; step++) {
          const w = 44 - step * 6;
          const a = 0.055 + step * 0.025;
          this.roadFxGfx.fillStyle(0x202738, a);
          this.roadFxGfx.fillRect(edgeL - w * 0.5, 0, w, cam.height);
          this.roadFxGfx.fillRect(edgeR - w * 0.5, 0, w, cam.height);
        }
      }
    }

    // =========================================================================
    // 2. PERSPECTIVE-LOCKED SCROLLING STONE SEAMS, BRASS GLINTS & CLOUD DRIFT
    // =========================================================================
    const seamSpacing = 135;
    const firstSeamY = Math.floor((camY + NEAR_CLIP_DZ) / seamSpacing) * seamSpacing;
    for (let wy = firstSeamY; wy <= camY + BOSS_FAR_CLIP_DZ; wy += seamSpacing) {
      const pL = this.projectPoint(-LANE_HALF_W * 0.85, wy, camY, shakeX, shakeY, L);
      const pR = this.projectPoint(LANE_HALF_W * 0.85, wy, camY, shakeX, shakeY, L);
      if (pL.sy < cam.height * 0.09 || pL.sy > cam.height + 24) continue;
      const depthFade = Math.max(0, Math.min(1, (pL.k - 0.16) / 0.55));

      // Subtle dark obsidian flagstone joint + soft sky specular edge tucked cleanly inside the gold trim
      this.roadFxGfx.lineStyle(Math.max(1, 1.8 * pL.k), 0x0a0e18, 0.22 * depthFade);
      this.roadFxGfx.lineBetween(pL.sx, pL.sy, pR.sx, pL.sy);
      this.roadFxGfx.lineStyle(Math.max(0.7, 1.0 * pL.k), 0xcbd5e1, 0.13 * depthFade);
      this.roadFxGfx.lineBetween(pL.sx + 2 * pL.k, pL.sy + 1.3 * pL.k, pR.sx - 2 * pL.k, pL.sy + 1.3 * pL.k);

      // Subtle moving antique-brass reflections along both stone curbs (gives crisp forward motion!)
      const pTrimL0 = this.projectPoint(-LANE_HALF_W * 0.93, wy, camY, shakeX, shakeY, L);
      const pTrimL1 = this.projectPoint(-LANE_HALF_W * 0.93, wy + 44, camY, shakeX, shakeY, L);
      const pTrimR0 = this.projectPoint(LANE_HALF_W * 0.93, wy, camY, shakeX, shakeY, L);
      const pTrimR1 = this.projectPoint(LANE_HALF_W * 0.93, wy + 44, camY, shakeX, shakeY, L);
      const stageIdx = s.campaign.currentStageIndex;
      const stageGlint = stageIdx === 1 ? 0x7dd3fc : stageIdx >= 2 ? 0xf59e0b : 0xd8b473;
      const glintCol = boostActive ? 0xfde68a : stageGlint;
      const glintAlpha = (boostActive ? 0.5 : 0.25) * depthFade;
      this.roadFxGfx.lineStyle(Math.max(1.1, 2.4 * pL.k), glintCol, glintAlpha);
      this.roadFxGfx.lineBetween(pTrimL0.sx, pTrimL0.sy, pTrimL1.sx, pTrimL1.sy);
      this.roadFxGfx.lineBetween(pTrimR0.sx, pTrimR0.sy, pTrimR1.sx, pTrimR1.sy);

      // Delicate center stone-axis specular dash
      const c0 = this.projectPoint(0, wy + 12, camY, shakeX, shakeY, L);
      const c1 = this.projectPoint(0, wy + 46, camY, shakeX, shakeY, L);
      this.roadFxGfx.lineStyle(Math.max(0.8, 1.3 * pL.k), boostActive ? 0xfde68a : 0x94a3b8, (boostActive ? 0.32 : 0.11) * depthFade);
      this.roadFxGfx.lineBetween(c0.sx, c0.sy, c1.sx, c1.sy);
    }

    // Gentle parallax cloud wisps gliding past the left & right flanks of the skybridge
    const mistSpan = cam.height * 0.58;
    const mistScroll = ((camY * 0.22 + this.renderTime * 14) % mistSpan + mistSpan) % mistSpan;
    for (let i = 0; i < this.mistPool.length; i++) {
      const mist = this.mistPool[i]!;
      const side = i % 2 === 0 ? -1 : 1;
      const laneIdx = Math.floor(i / 2);
      const my = ((mistScroll + laneIdx * (mistSpan * 0.65)) % (cam.height + 160)) - 80;
      const yFrac = Math.max(0.1, Math.min(1, my / Math.max(1, cam.height)));
      const bridgeEdgeDist = L.bgW * (0.43 * (yFrac + 0.03) + 0.14);
      const mx = L.cx + side * (bridgeEdgeDist + (L.isWide ? 90 + (laneIdx % 3) * 105 : 18));
      mist
        .setPosition(mx + shakeX * 0.2, my + shakeY * 0.2)
        .setScale((1.3 + yFrac * 1.1) * (L.isWide ? 2.4 : 1.0), (0.75 + yFrac * 0.55) * (L.isWide ? 1.7 : 0.9))
        .setTint(side > 0 ? 0xf5e6d8 : 0xd5dce8)
        .setAlpha(L.isWide ? 0.16 + yFrac * 0.08 : 0.12 + yFrac * 0.07)
        .setVisible(true);
    }

    // Subtle brass threshold strip revealed cleanly once the Obsidian Titan falls
    const bossRef = s.barricades.find((b) => b.isBoss);
    if (bossRef?.defeated && s.finishY - camY < FAR_CLIP_DZ && s.finishY - camY > NEAR_CLIP_DZ) {
      const fL = this.projectPoint(-LANE_HALF_W * 0.88, s.finishY, camY, shakeX, shakeY, L);
      const fR = this.projectPoint(LANE_HALF_W * 0.88, s.finishY, camY, shakeX, shakeY, L);
      this.roadFxGfx.lineStyle(Math.max(2, 4 * fL.k), 0xf5b95b, 0.58);
      this.roadFxGfx.lineBetween(fL.sx, fL.sy, fR.sx, fR.sy);
    }

    // =========================================================================
    // 2b. BOSS RED-ZONE TELEGRAPHED LASER BEAMS & ORBITAL STRIKE SKYBEAM
    // =========================================================================
    for (const beam of s.bossBeams) {
      if (beam.interrupted) continue;
      const bossEntity = s.barricades.find((b) => b.id === beam.bossId);
      const startY = bossEntity ? bossEntity.y - 24 : camY + 340;
      const endY = camY - 80;
      const pFarL = this.projectPoint(beam.laneX - beam.halfWidth, startY, camY, shakeX, shakeY, L);
      const pFarR = this.projectPoint(beam.laneX + beam.halfWidth, startY, camY, shakeX, shakeY, L);
      const pNearL = this.projectPoint(beam.laneX - beam.halfWidth, endY, camY, shakeX, shakeY, L);
      const pNearR = this.projectPoint(beam.laneX + beam.halfWidth, endY, camY, shakeX, shakeY, L);

      if (beam.warningTicks > 0) {
        const progress = 1 - beam.warningTicks / Math.max(1, beam.maxWarningTicks);
        const blink = 0.58 + 0.42 * Math.abs(Math.sin(this.renderTime * (12 + progress * 16)));
        // High-contrast crimson danger corridor against dark obsidian flagstones
        this.roadFxGfx.fillStyle(0xf43f5e, (0.28 + progress * 0.28) * blink);
        this.roadFxGfx.beginPath();
        this.roadFxGfx.moveTo(pFarL.sx, pFarL.sy);
        this.roadFxGfx.lineTo(pFarR.sx, pFarR.sy);
        this.roadFxGfx.lineTo(pNearR.sx, pNearR.sy);
        this.roadFxGfx.lineTo(pNearL.sx, pNearL.sy);
        this.roadFxGfx.closePath();
        this.roadFxGfx.fillPath();

        // Brighter inner crimson warning core + marching hazard chevrons
        const inset = (1 - progress) * 0.34;
        const innerFarL = pFarL.sx + (pFarR.sx - pFarL.sx) * inset;
        const innerFarR = pFarR.sx - (pFarR.sx - pFarL.sx) * inset;
        const innerNearL = pNearL.sx + (pNearR.sx - pNearL.sx) * inset;
        const innerNearR = pNearR.sx - (pNearR.sx - pNearL.sx) * inset;
        this.roadFxGfx.fillStyle(0xff2a4b, (0.2 + progress * 0.24) * blink);
        this.roadFxGfx.beginPath();
        this.roadFxGfx.moveTo(innerFarL, pFarL.sy);
        this.roadFxGfx.lineTo(innerFarR, pFarR.sy);
        this.roadFxGfx.lineTo(innerNearR, pNearR.sy);
        this.roadFxGfx.lineTo(innerNearL, pNearL.sy);
        this.roadFxGfx.closePath();
        this.roadFxGfx.fillPath();

        this.roadFxGfx.lineStyle(3.2, 0xfda4af, 0.96 * blink);
        this.roadFxGfx.lineBetween(pFarL.sx, pFarL.sy, pNearL.sx, pNearL.sy);
        this.roadFxGfx.lineBetween(pFarR.sx, pFarR.sy, pNearR.sx, pNearR.sy);
        this.roadFxGfx.lineStyle(1.8, 0xffffff, 0.88 * blink);
        this.roadFxGfx.lineBetween(innerFarL, pFarL.sy, innerNearL, pNearL.sy);
        this.roadFxGfx.lineBetween(innerFarR, pFarR.sy, innerNearR, pNearR.sy);

        // Crisp horizontal warning pulse bars sweeping along the danger lane
        const bandPhase = (this.renderTime * 2.6) % 1;
        for (let step = 0; step < 4; step++) {
          const frac = (step * 0.25 + bandPhase) % 1;
          const by = startY + (endY - startY) * frac;
          const bL = this.projectPoint(beam.laneX - beam.halfWidth * 0.88, by, camY, shakeX, shakeY, L);
          const bR = this.projectPoint(beam.laneX + beam.halfWidth * 0.88, by, camY, shakeX, shakeY, L);
          this.roadFxGfx.lineStyle(Math.max(1.6, 2.8 * bL.k), 0xffe4e6, 0.72 * blink);
          this.roadFxGfx.lineBetween(bL.sx, bL.sy, bR.sx, bR.sy);
        }
      } else {
        const fireAlpha = Math.min(1, beam.fireTicks / Math.max(1, beam.maxFireTicks) + 0.35);
        this.fxGfx.fillStyle(0xf43f5e, 0.68 * fireAlpha);
        this.fxGfx.beginPath();
        this.fxGfx.moveTo(pFarL.sx, pFarL.sy);
        this.fxGfx.lineTo(pFarR.sx, pFarR.sy);
        this.fxGfx.lineTo(pNearR.sx, pNearR.sy);
        this.fxGfx.lineTo(pNearL.sx, pNearL.sy);
        this.fxGfx.closePath();
        this.fxGfx.fillPath();

        const coreFarL = pFarL.sx + (pFarR.sx - pFarL.sx) * 0.28;
        const coreFarR = pFarR.sx - (pFarR.sx - pFarL.sx) * 0.28;
        const coreNearL = pNearL.sx + (pNearR.sx - pNearL.sx) * 0.28;
        const coreNearR = pNearR.sx - (pNearR.sx - pNearL.sx) * 0.28;
        this.fxGfx.fillStyle(0xfff1f2, 0.94 * fireAlpha);
        this.fxGfx.beginPath();
        this.fxGfx.moveTo(coreFarL, pFarL.sy);
        this.fxGfx.lineTo(coreFarR, pFarR.sy);
        this.fxGfx.lineTo(coreNearR, pNearR.sy);
        this.fxGfx.lineTo(coreNearL, pNearL.sy);
        this.fxGfx.closePath();
        this.fxGfx.fillPath();
      }
    }

    for (const strike of s.orbitalStrikes) {
      const pt = this.projectPoint(strike.x, strike.y, camY, shakeX, shakeY, L);
      const t = 1 - strike.ticksLeft / Math.max(1, strike.maxTicks);
      const fade = Math.max(0, 1 - t * t);
      const pillarW = (118 - t * 32) * L.roadScale * pt.k;
      const coreW = pillarW * 0.42;

      this.fxGfx.fillStyle(0x38bdf8, 0.48 * fade);
      this.fxGfx.fillRect(pt.sx - pillarW * 0.5, 0, pillarW, pt.sy);
      this.fxGfx.fillStyle(0xe0f2fe, 0.9 * fade);
      this.fxGfx.fillRect(pt.sx - coreW * 0.5, 0, coreW, pt.sy);

      const waveR = (45 + t * 185) * L.roadScale * pt.k;
      this.fxGfx.lineStyle(Math.max(1.8, 4.5 * fade), 0x7dd3fc, 0.9 * fade);
      this.fxGfx.strokeEllipse(pt.sx, pt.sy, waveR * 2, waveR * 0.92);
      this.fxGfx.lineStyle(Math.max(1.2, 2.5 * fade), 0xffffff, 0.85 * fade);
      this.fxGfx.strokeEllipse(pt.sx, pt.sy, waveR * 1.35, waveR * 0.62);
      allocGlow(pt.sx, pt.sy, 3.6 * L.roadScale * pt.k * (0.6 + fade * 0.6), 0x38bdf8, 0.8 * fade, 15.5);
    }

    // =========================================================================
    // 3. FROSTED GLASS PRISM ARITHMETIC GATES (sorted far -> near)
    // =========================================================================
    const visibleGates = s.gates
      .filter((g) => !g.triggered && g.y - camY < FAR_CLIP_DZ && g.y - camY > -120)
      .sort((a, b) => b.y - a.y);

    for (const gate of visibleGates) {
      const gx = pose.gates.get(gate.id) ?? gate.x;
      this.drawGate(gate, gx, camY, shakeX, shakeY, L, putLabel);
    }

    for (const rip of this.gateRipples) {
      const t = rip.age / rip.life;
      this.worldGfx.lineStyle(2.0 * (1 - t), rip.color, (1 - t) * 0.78);
      this.worldGfx.strokeCircle(rip.x, rip.y, 8 + t * 38);
    }

    // =========================================================================
    // 4. OBSIDIAN-BRASS TACTICAL BARRELS & WEAPON SUPPLY PODS
    // =========================================================================
    for (const barrel of s.barrels) {
      if (barrel.exploded) continue;
      if (barrel.y - camY > FAR_CLIP_DZ || barrel.y - camY < -100) continue;
      this.drawBarrel(barrel, camY, shakeX, shakeY, L, allocShadow, allocPropSprite, allocGlow, putLabel);
    }

    for (const crate of s.crates) {
      if (crate.opened) continue;
      if (crate.y - camY > FAR_CLIP_DZ || crate.y - camY < -100) continue;
      this.drawCrate(crate, camY, shakeX, shakeY, L, allocShadow, allocPropSprite, allocGlow, putLabel);
    }

    // =========================================================================
    // 5. CRIMSON ARMORED ENEMY FORMATIONS & OBSIDIAN TITAN BOSS
    // =========================================================================
    let bossVisible = false;
    const sortedBars = s.barricades
      .filter((b) => !b.defeated && b.y - camY < (b.isBoss ? BOSS_FAR_CLIP_DZ : FAR_CLIP_DZ) && b.y - camY > -120)
      .sort((a, b) => b.y - a.y);

    for (const bar of sortedBars) {
      const interp = pose.barricades.get(bar.id);
      const bx = interp?.x ?? bar.x;
      const by = interp?.y ?? bar.y;
      if (bar.isBoss) {
        bossVisible = true;
        this.drawBossTitan(bar, bx, by, camY, shakeX, shakeY, L, allocGlow, webgl);
      } else {
        this.drawEnemyFormation(bar, bx, by, camY, shakeX, shakeY, L, allocShadow, allocEnemySprite, allocGlow, putLabel);
      }
    }
    if (!bossVisible) {
      this.bossSprite.setVisible(false);
      this.bossShadow.setVisible(false);
    }

    // =========================================================================
    // 6. RAZOR-SHARP ICE-BLUE PLASMA BOLTS & BOSS MOLTEN SALVO ORBS
    // =========================================================================
    for (const b of s.bolts) {
      const interp = pose.bolts.get(b.id);
      const pt = this.projectPoint(interp?.x ?? b.x, interp?.y ?? b.y, camY, shakeX, shakeY, L);
      if (pt.sy < cam.height * 0.06 || pt.sy > cam.height + 24) continue;
      const texKey = b.fromDrone
        ? "fx-bolt-drone"
        : b.boosted
          ? "fx-bolt-gold"
          : b.tier >= 3
            ? "fx-bolt-pierce"
            : b.cryo
              ? "fx-bolt-cryo"
              : b.tier >= 2
                ? "fx-bolt-plasma"
                : b.tier === 1
                  ? "fx-bolt-gold"
                  : "fx-bolt-cyan";
      const rot = Math.atan2(b.vx, b.vy) * 0.45;
      const tierWidthBoost = b.tier >= 3 ? 1.15 : b.fromDrone ? 0.62 : 0.76;
      allocBoltSprite(
        texKey,
        pt.sx,
        pt.sy - 10 * pt.k,
        pt.k * L.roadScale * tierWidthBoost,
        pt.k * L.roadScale * (b.boosted ? 1.18 : b.tier >= 3 ? 1.14 : 0.94),
        rot,
        13,
      );
    }

    // Arc Lightning Chains (from Arc Lightning Field Upgrade)
    for (const arc of s.arcChains) {
      const p0 = this.projectPoint(arc.fromX, arc.fromY, camY, shakeX, shakeY, L);
      const p1 = this.projectPoint(arc.toX, arc.toY, camY, shakeX, shakeY, L);
      const alpha = Math.min(1, arc.ticksLeft / 8);
      const midX = (p0.sx + p1.sx) * 0.5 + Math.sin(this.renderTime * 55 + arc.fromX) * 14;
      const midY = (p0.sy + p1.sy) * 0.5 - 18;
      this.fxGfx.lineStyle(3.2, 0x38bdf8, 0.72 * alpha);
      this.fxGfx.lineBetween(p0.sx, p0.sy - 20 * p0.k, midX, midY);
      this.fxGfx.lineBetween(midX, midY, p1.sx, p1.sy - 20 * p1.k);
      this.fxGfx.lineStyle(1.4, 0xffffff, 0.95 * alpha);
      this.fxGfx.lineBetween(p0.sx, p0.sy - 20 * p0.k, midX, midY);
      this.fxGfx.lineBetween(midX, midY, p1.sx, p1.sy - 20 * p1.k);
    }

    for (const salvo of s.bossSalvos) {
      const interp = pose.salvos.get(salvo.id);
      const pt = this.projectPoint(interp?.x ?? salvo.x, interp?.y ?? salvo.y, camY, shakeX, shakeY, L);
      if (pt.sy < cam.height * 0.06 || pt.sy > cam.height + 40) continue;
      allocGlow(pt.sx, pt.sy, 1.15 * pt.k * L.roadScale, 0xe86b3a, 0.85, 13);
      this.fxGfx.fillStyle(0xe86b3a, 0.96);
      this.fxGfx.fillCircle(pt.sx, pt.sy, 9.5 * pt.k * L.roadScale);
      this.fxGfx.fillStyle(0xfef3c7, 0.98);
      this.fxGfx.fillCircle(pt.sx, pt.sy, 5.2 * pt.k * L.roadScale);
      this.fxGfx.lineStyle(1.6, 0xffffff, 0.82);
      this.fxGfx.strokeCircle(pt.sx, pt.sy, (10.5 + pulse * 1.3) * pt.k * L.roadScale);
    }

    // =========================================================================
    // 7. PORCELAIN-WHITE & BLUE MINIATURE TROOPER PHALANX (REAL TRANSPARENT ART)
    // =========================================================================
    const pPt = this.projectPoint(pose.playerX, pose.playerY, camY, shakeX, shakeY, L);

    // Subtle amber resonance ring during Volley Overdrive, emerald hexagonal dome during Aegis Surge!
    if (boostActive) {
      const ringR = (42 + Math.min(24, s.squad * 0.5) + pulse * 2.2) * L.roadScale;
      this.worldGfx.fillStyle(0xf5b95b, 0.14);
      this.worldGfx.fillEllipse(pPt.sx, pPt.sy + 14 * L.roadScale, ringR * 2.1, ringR * 1.15);
      this.worldGfx.lineStyle(1.8, 0xfde68a, 0.7);
      this.worldGfx.strokeEllipse(pPt.sx, pPt.sy + 14 * L.roadScale, ringR * 2.1, ringR * 1.15);
    }

    if (s.aegisTicksLeft > 0) {
      const shieldR = (54 + Math.min(26, s.squad * 0.45) + pulse * 2.4) * L.roadScale;
      const domeY = pPt.sy - 6 * L.roadScale;
      this.fxGfx.fillStyle(0x34d399, 0.14);
      this.fxGfx.fillEllipse(pPt.sx, domeY, shieldR * 2.15, shieldR * 1.5);
      this.fxGfx.lineStyle(2.4, 0x6ee7b7, 0.88);
      this.fxGfx.strokeEllipse(pPt.sx, domeY, shieldR * 2.15, shieldR * 1.5);
      this.fxGfx.lineStyle(1.2, 0xffffff, 0.65);
      const rot = this.renderTime * 1.1;
      this.fxGfx.beginPath();
      for (let i = 0; i <= 6; i++) {
        const a = rot + (i * Math.PI) / 3;
        const hx = pPt.sx + Math.cos(a) * shieldR * 0.92;
        const hy = domeY + Math.sin(a) * shieldR * 0.64;
        if (i === 0) this.fxGfx.moveTo(hx, hy);
        else this.fxGfx.lineTo(hx, hy);
      }
      this.fxGfx.strokePath();
    }

    // Orbiting Escort Drones (visible when player has Escort Drones Field Upgrade!)
    const droneStacks = s.upgrades.owned["escort-drones"] ?? 0;
    if (droneStacks > 0) {
      const droneCount = droneStacks * 2;
      for (let d = 0; d < droneCount; d++) {
        const angle = this.renderTime * 3.9 + (d * Math.PI * 2) / droneCount;
        const dx = pPt.sx + Math.cos(angle) * 56 * L.roadScale;
        const dy = pPt.sy - 34 * L.roadScale + Math.sin(angle) * 20 * L.roadScale;
        allocGlow(dx, dy, 0.56 * L.roadScale, 0xa78bfa, 0.72, 14.2);
        this.fxGfx.fillStyle(0xe0e7ff, 0.96);
        this.fxGfx.beginPath();
        this.fxGfx.moveTo(dx, dy - 7 * L.roadScale);
        this.fxGfx.lineTo(dx + 6 * L.roadScale, dy + 2 * L.roadScale);
        this.fxGfx.lineTo(dx, dy + 6 * L.roadScale);
        this.fxGfx.lineTo(dx - 6 * L.roadScale, dy + 2 * L.roadScale);
        this.fxGfx.closePath();
        this.fxGfx.fillPath();
        this.fxGfx.lineStyle(1.4, 0x7dd3fc, 0.9);
        this.fxGfx.strokePath();
      }
    }

    const shownTroopers = Math.min(MAX_VISIBLE_TROOPERS, s.squad);
    const runHz = s.phase === "playing" ? (boostActive ? 16.5 : 12.0) : 2.8;
    const baseTrooperScale = (s.squad > 22 ? 0.34 : s.squad > 12 ? 0.38 : 0.42) * L.roadScale;

    for (let i = 0; i < this.trooperPool.length; i++) {
      const slot = this.trooperPool[i]!;
      if (i >= shownTroopers) {
        slot.sprite.setVisible(false);
        slot.shadow.setVisible(false);
        continue;
      }

      const stridePhase = this.renderTime * runHz + slot.phaseOffset;
      const bounceY = this.sim.tuning.reducedMotion ? 0 : -Math.abs(Math.sin(stridePhase)) * 3.2 * L.roadScale;
      const hipSway = this.sim.tuning.reducedMotion ? 0 : Math.sin(stridePhase) * 0.052;
      const maxTrooperX = L.roadHalfAtBase - 18 * L.roadScale;
      const tx = Math.max(L.cx - maxTrooperX + shakeX, Math.min(L.cx + maxTrooperX + shakeX, pPt.sx + slot.ox * L.roadScale));
      const groundY = pPt.sy + slot.oy * L.roadScale;
      const ty = groundY + bounceY + slot.recoil;
      const scale = baseTrooperScale * slot.spawnScale;
      const depth = 11 + Math.max(0, Math.min(3.5, (groundY - (pPt.sy - 80)) * 0.02));

      // Soft elliptical contact shadow pinned on the obsidian flagstones
      slot.shadow
        .setPosition(tx, groundY + 4 * L.roadScale)
        .setScale(scale * 1.45, scale * 0.95)
        .setAlpha(0.76)
        .setDepth(depth - 0.15)
        .setVisible(true);

      slot.sprite
        .setPosition(tx, ty)
        .setScale(scale)
        .setRotation(this.smoothLean + hipSway)
        .setDepth(depth)
        .setVisible(true);

      // Subtle weapon-tier shoulder / backpack optical glint when upgraded
      if (s.weaponTier >= 1 && i < Math.min(10, shownTroopers)) {
        const tierCol = s.weaponTier >= 3 ? 0xfef08a : s.weaponTier >= 2 ? 0xa5b4fc : 0x7dd3fc;
        allocGlow(tx, ty - 90 * scale, scale * 0.65, tierCol, 0.24 + (boostActive ? 0.18 : 0), depth + 0.02);
      }

      // Crisp ice-blue pinpoint muzzle flare on front-rank troopers firing (exact match to mockup!)
      if (this.muzzleFlashAlpha > 0.14 && i < Math.min(8, shownTroopers)) {
        const mfColor = boostActive ? 0xfde68a : s.weaponTier >= 2 ? 0xc4b5fd : 0x7dd3fc;
        const muzzleX = tx + 13 * scale;
        const muzzleY = ty - 144 * scale;
        allocGlow(muzzleX, muzzleY, 0.52 * L.roadScale, mfColor, this.muzzleFlashAlpha * 0.88, depth + 0.4);
        allocGlow(muzzleX, muzzleY, 0.22 * L.roadScale, 0xffffff, this.muzzleFlashAlpha * 0.95, depth + 0.45);
      }
    }

    if (this.selectedObjectId === "hero-squad") {
      this.uiGfx.lineStyle(2.4, 0xf5b95b, 0.95);
      this.uiGfx.strokeEllipse(pPt.sx, pPt.sy + 8 * L.roadScale, 118 * L.roadScale, 76 * L.roadScale);
    }

    // =========================================================================
    // 8. 120HZ OPTICAL PARTICLES & SUBTLE DAMAGE VIGNETTE
    // =========================================================================
    for (const p of this.particles) {
      if (!p.active) continue;
      const t = Math.min(1, p.age / Math.max(0.001, p.life));
      const a = (1 - t) * p.alpha;
      if (a <= 0.02) continue;

      if (p.kind === "ring") {
        const r = Math.max(4, p.size * (0.22 + 0.78 * t));
        this.fxGfx.lineStyle(Math.max(1.0, 3.2 * (1 - t)), p.color, a * 0.88);
        this.fxGfx.strokeCircle(p.x, p.y, r);
      } else if (p.kind === "fire") {
        const r = Math.max(1.5, p.size * (0.55 + 0.55 * Math.sin(t * Math.PI)));
        this.fxGfx.fillStyle(p.color, a * 0.82);
        this.fxGfx.fillCircle(p.x, p.y, r);
      } else if (p.kind === "shard" || p.kind === "confetti") {
        const sLen = p.size * (1 - t * 0.35);
        const ca = Math.cos(p.angle);
        const sa = Math.sin(p.angle);
        this.fxGfx.fillStyle(p.color, a);
        this.fxGfx.beginPath();
        this.fxGfx.moveTo(p.x + ca * sLen, p.y + sa * sLen);
        this.fxGfx.lineTo(p.x - sa * sLen * 0.45, p.y + ca * sLen * 0.45);
        this.fxGfx.lineTo(p.x - ca * sLen, p.y - sa * sLen);
        this.fxGfx.lineTo(p.x + sa * sLen * 0.45, p.y - ca * sLen * 0.45);
        this.fxGfx.closePath();
        this.fxGfx.fillPath();
      } else {
        const r = Math.max(1.1, p.size * (1 - t * 0.5));
        this.fxGfx.lineStyle(Math.max(1.1, r), p.color, a * 0.85);
        this.fxGfx.lineBetween(p.x, p.y, p.x - p.vx * 0.022, p.y - p.vy * 0.022);
        this.fxGfx.fillStyle(0xffffff, a * 0.92);
        this.fxGfx.fillCircle(p.x, p.y, r * 0.5);
      }
    }

    if (this.damageVignetteImg) {
      if (this.damageVignette > 0.01) {
        this.damageVignetteImg
          .setPosition(cam.width * 0.5, cam.height * 0.5)
          .setDisplaySize(cam.width, cam.height)
          .setAlpha(Math.min(0.65, this.damageVignette))
          .setVisible(true);
      } else {
        this.damageVignetteImg.setVisible(false);
      }
    }
  }

  /**
   * Sculptural Brushed-Titanium & Frosted-Glass Prism Arithmetic Gate (1:1 to approved mockup):
   * chamfered metallic side pylons, translucent sapphire/jade/amber-crimson crystal glass,
   * delicate etched inner circuit frame, wet obsidian flagstone reflection, and crisp glowing numeral.
   */
  private drawGate(
    gate: MathGate,
    gateWorldX: number,
    camY: number,
    shakeX: number,
    shakeY: number,
    L: BridgeLayout,
    putLabel: (x: number, y: number, text: string, color?: string, fontSize?: string, depth?: number, shadowColor?: string) => Phaser.GameObjects.Text,
  ): void {
    const { x, y, w, h, k, baseSy } = this.gateScreenRect(gate, camY, shakeX, shakeY, L, gateWorldX);
    const cam = this.cameras.main;
    if (y + h < cam.height * 0.08 || y > cam.height + 24) return;

    const positive = isGatePositive(gate);
    const isWeapon = gate.category === "weapon";
    const isLocked = gate.locked && gate.lockHp > 0;
    const isMult = gate.op === "*";
    const flash = gate.hitFlashTicks > 0;

    // Curated prism glass palette
    const glassCol = isLocked
      ? 0xb91c1c
      : isWeapon
        ? 0xeab308
        : isMult
          ? 0x38bdf8
          : positive
            ? 0x2dd4bf
            : 0xe85d4a;
    const edgeCol = isLocked
      ? 0xfca5a5
      : isWeapon
        ? 0xfef3c7
        : isMult
          ? 0xbae6fd
          : positive
            ? 0x99f6e4
            : 0xfca5a5;
    const glowShadow = isLocked
      ? "rgba(120, 14, 24, 0.94)"
      : isWeapon
        ? "rgba(180, 110, 18, 0.85)"
        : isMult
          ? "rgba(14, 90, 160, 0.88)"
          : positive
            ? "rgba(10, 108, 92, 0.88)"
            : "rgba(136, 26, 22, 0.9)";

    // 1. Wet obsidian stone floor light reflection cast directly below the gate!
    const reflH = h * 0.58;
    const spread = w * 0.08;
    this.worldGfx.fillStyle(glassCol, 0.14);
    this.worldGfx.beginPath();
    this.worldGfx.moveTo(x + 6 * k, baseSy);
    this.worldGfx.lineTo(x + w - 6 * k, baseSy);
    this.worldGfx.lineTo(x + w + spread, baseSy + reflH);
    this.worldGfx.lineTo(x - spread, baseSy + reflH);
    this.worldGfx.closePath();
    this.worldGfx.fillPath();

    // Brighter contact reflection strip right beneath the glass pane
    this.worldGfx.fillStyle(edgeCol, 0.22);
    this.worldGfx.fillRect(x + 8 * k, baseSy, w - 16 * k, Math.max(2, 6 * k));

    // 2. Frosted translucent crystal glass body
    const pillarW = Math.max(5.5, 11.5 * L.roadScale * k);
    const gx = x + pillarW * 0.45;
    const gw = Math.max(12, w - pillarW * 0.9);
    const rad = Math.max(2, 5 * k);

    this.worldGfx.fillStyle(flash ? 0xffffff : glassCol, flash ? 0.5 : 0.27);
    this.worldGfx.fillRoundedRect(gx, y, gw, h, rad);

    // Frosted upper sky-light reflection veil inside the glass
    this.worldGfx.fillStyle(0xffffff, 0.14);
    this.worldGfx.fillRoundedRect(gx + 3 * k, y + 3 * k, gw - 6 * k, h * 0.34, rad * 0.7);

    // Subtle frosted vertical shimmer band
    const shimmer = ((this.renderTime * 0.65 + (gate.side === "left" ? 0 : 0.4)) % 1);
    const shY = y + 4 * k + shimmer * (h - 10 * k);
    this.worldGfx.fillStyle(edgeCol, 0.14);
    this.worldGfx.fillRect(gx + 5 * k, shY, gw - 10 * k, Math.max(1.2, 2.2 * k));

    // Luminous glass perimeter border
    this.worldGfx.lineStyle(Math.max(1.2, 2.0 * k), flash ? 0xffffff : edgeCol, 0.92);
    this.worldGfx.strokeRoundedRect(gx, y, gw, h, rad);

    // 3. Signature delicate etched inner chamfered tech-frame (exact detail from approved mockup!)
    const pad = Math.max(4, 9 * L.roadScale * k);
    const cut = Math.max(4, 11 * L.roadScale * k);
    const ix0 = gx + pad;
    const iy0 = y + pad;
    const ix1 = gx + gw - pad;
    const iy1 = y + h - pad;
    if (ix1 - ix0 > cut * 2.2 && iy1 - iy0 > cut * 2.2) {
      this.worldGfx.lineStyle(Math.max(0.9, 1.35 * k), edgeCol, 0.62);
      this.worldGfx.beginPath();
      this.worldGfx.moveTo(ix0 + cut, iy0);
      this.worldGfx.lineTo(ix1 - cut, iy0);
      this.worldGfx.lineTo(ix1, iy0 + cut);
      this.worldGfx.lineTo(ix1, iy1 - cut);
      this.worldGfx.lineTo(ix1 - cut, iy1);
      this.worldGfx.lineTo(ix0 + cut, iy1);
      this.worldGfx.lineTo(ix0, iy1 - cut);
      this.worldGfx.lineTo(ix0, iy0 + cut);
      this.worldGfx.closePath();
      this.worldGfx.strokePath();

      // Secondary corner accent micro-brackets
      const tick = Math.max(3, 6 * k);
      this.worldGfx.lineStyle(Math.max(0.8, 1.2 * k), 0xffffff, 0.55);
      this.worldGfx.lineBetween(ix0 + cut + 2, iy0 + 3 * k, ix0 + cut + tick * 2, iy0 + 3 * k);
      this.worldGfx.lineBetween(ix1 - cut - 2, iy1 - 3 * k, ix1 - cut - tick * 2, iy1 - 3 * k);
    }

    // 4. Sculpted Brushed-Titanium Chamfered Side Pillars (left & right architectural posts)
    const drawPillar = (px: number, side: -1 | 1) => {
      const topExtra = 4.5 * k;
      const py = y - topExtra;
      const ph = h + topExtra + 3 * k;
      const chamfer = pillarW * 0.42;

      // Ground dark footing plinth
      this.worldGfx.fillStyle(0x161d2b, 0.92);
      this.worldGfx.fillRect(px - 2 * k, baseSy - 2 * k, pillarW + 4 * k, 5.5 * k);

      // Brushed slate-titanium structural post with beveled top shoulder
      this.worldGfx.fillStyle(0x525e70, 0.98);
      this.worldGfx.beginPath();
      if (side < 0) {
        this.worldGfx.moveTo(px + chamfer, py);
        this.worldGfx.lineTo(px + pillarW, py);
        this.worldGfx.lineTo(px + pillarW, py + ph);
        this.worldGfx.lineTo(px, py + ph);
        this.worldGfx.lineTo(px, py + chamfer);
      } else {
        this.worldGfx.moveTo(px, py);
        this.worldGfx.lineTo(px + pillarW - chamfer, py);
        this.worldGfx.lineTo(px + pillarW, py + chamfer);
        this.worldGfx.lineTo(px + pillarW, py + ph);
        this.worldGfx.lineTo(px, py + ph);
      }
      this.worldGfx.closePath();
      this.worldGfx.fillPath();

      // Cool specular titanium edge highlight
      this.worldGfx.fillStyle(0xcbd5e1, 0.72);
      const hiX = side < 0 ? px + 1.5 * k : px + pillarW - 3.5 * k;
      this.worldGfx.fillRect(hiX, py + chamfer, Math.max(1.2, pillarW * 0.24), ph - chamfer - 2 * k);

      // Subtle dark inner channel facing the glowing glass
      this.worldGfx.fillStyle(0x1e2636, 0.85);
      const inX = side < 0 ? px + pillarW - 2.2 * k : px;
      this.worldGfx.fillRect(inX, py + 2 * k, Math.max(1.2, 2.2 * k), ph - 4 * k);
    };

    drawPillar(x - pillarW * 0.35, -1);
    drawPillar(x + w - pillarW * 0.65, 1);

    // 5. Hairline shoot-to-charge or lock-shatter progress fill along bottom chamfer
    if ((gate.shootable || isLocked) && (gate.charge > 0 || isLocked)) {
      const ratio = isLocked
        ? Math.max(0.06, Math.min(1, 1 - gate.lockHp / Math.max(1, gate.maxLockHp)))
        : Math.max(0.06, Math.min(1, gate.charge / Math.max(1, gate.chargeThreshold)));
      const barW = gw - pad * 2.2;
      const barH = Math.max(2.4, 3.8 * k);
      const barX = gx + (gw - barW) * 0.5;
      const barY = y + h - pad * 0.72;
      this.worldGfx.fillStyle(0x0b101d, 0.68);
      this.worldGfx.fillRoundedRect(barX, barY, barW, barH, barH * 0.5);
      this.worldGfx.fillStyle(isLocked ? 0xf5b95b : positive ? 0xfde68a : 0x7dd3fc, 0.96);
      this.worldGfx.fillRoundedRect(barX, barY, barW * ratio, barH, barH * 0.5);
    }

    if (this.selectedObjectId === gate.id) {
      this.uiGfx.lineStyle(2.2, 0xf5b95b, 1);
      this.uiGfx.strokeRoundedRect(x - 4, y - 6, w + 8, h + 10, 6);
    }

    // 6. Clean glowing sans-serif gate numeral (zero chunky black cartoon border!)
    const display = formatGateDisplay(gate);
    const fontPx = Math.round(Math.max(14, (isWeapon || isLocked ? 18 : 30) * L.roadScale * k));
    putLabel(
      gx + gw * 0.5,
      y + h * 0.5,
      display,
      isLocked ? "#FECACA" : isWeapon ? "#FEF3C7" : "#FFFFFF",
      `${fontPx}px`,
      14,
      glowShadow,
    );
  }

  private drawBarrel(
    barrel: ExplosiveBarrel,
    camY: number,
    shakeX: number,
    shakeY: number,
    L: BridgeLayout,
    allocShadow: (x: number, y: number, sx: number, sy: number, alpha: number, depth: number) => Phaser.GameObjects.Image,
    allocPropSprite: (key: string, x: number, y: number, scale: number, depth: number, originY: number, flash: boolean) => Phaser.GameObjects.Image,
    allocGlow: (x: number, y: number, scale: number, tint: number, alpha: number, depth: number) => Phaser.GameObjects.Image,
    putLabel: (x: number, y: number, text: string, color?: string, fontSize?: string, depth?: number, shadowColor?: string) => Phaser.GameObjects.Text,
  ): void {
    const pt = this.projectPoint(barrel.x, barrel.y, camY, shakeX, shakeY, L);
    if (pt.sy < this.cameras.main.height * 0.08) return;
    const flash = barrel.hitFlashTicks > 0;
    const isCryo = barrel.kind === "cryo";
    const scale = 0.56 * L.roadScale * pt.k * (flash ? 1.08 : 1);
    const depth = 7.5 + pt.k * 2.2;
    const texKey = isCryo
      ? (flash ? "barrel-cryo-hit" : "barrel-cryo")
      : (this.textures.exists("tactical-barrel") ? "tactical-barrel" : "crate-brass");

    allocShadow(pt.sx, pt.sy + 2 * pt.k, scale * 1.4, scale * 0.9, 0.72, depth - 0.15);
    allocPropSprite(texKey, pt.sx, pt.sy, scale, depth, 0.88, !isCryo && flash);

    // Pulsing warm amber (explosive) or frosty cyan (cryo) core glow
    const flicker = 0.72 + Math.sin(this.renderTime * 16 + barrel.x) * 0.28;
    allocGlow(pt.sx, pt.sy - 52 * scale, 0.82 * scale * flicker, isCryo ? 0x67e8f9 : 0xf59e0b, 0.58, depth + 0.1);

    // Clean frameless HP counter floating subtly above barrel (zero black capsule!)
    putLabel(
      pt.sx,
      pt.sy - 118 * scale,
      String(barrel.hp),
      isCryo ? "#CFFAFE" : "#FEF3C7",
      `${Math.round(Math.max(11, 14 * L.roadScale * pt.k))}px`,
      20,
      isCryo ? "rgba(6, 26, 40, 0.92)" : "rgba(24, 10, 4, 0.92)",
    );

    if (this.selectedObjectId === barrel.id) {
      this.uiGfx.lineStyle(2.2, 0xf5b95b, 1);
      this.uiGfx.strokeCircle(pt.sx, pt.sy - 48 * scale, 34 * L.roadScale * pt.k);
    }
  }

  private drawCrate(
    crate: WeaponCrate,
    camY: number,
    shakeX: number,
    shakeY: number,
    L: BridgeLayout,
    allocShadow: (x: number, y: number, sx: number, sy: number, alpha: number, depth: number) => Phaser.GameObjects.Image,
    allocPropSprite: (key: string, x: number, y: number, scale: number, depth: number, originY: number, flash: boolean) => Phaser.GameObjects.Image,
    allocGlow: (x: number, y: number, scale: number, tint: number, alpha: number, depth: number) => Phaser.GameObjects.Image,
    putLabel: (x: number, y: number, text: string, color?: string, fontSize?: string, depth?: number, shadowColor?: string) => Phaser.GameObjects.Text,
  ): void {
    const pt = this.projectPoint(crate.x, crate.y, camY, shakeX, shakeY, L);
    if (pt.sy < this.cameras.main.height * 0.08) return;
    const bob = this.sim.tuning.reducedMotion ? 0 : Math.sin(this.renderTime * 4.8 + crate.y) * 3.0 * pt.k;
    const flash = crate.hitFlashTicks > 0;
    const scale = 0.72 * L.roadScale * pt.k * (flash ? 1.09 : 1);
    const depth = 7.5 + pt.k * 2.2;

    allocShadow(pt.sx, pt.sy + 2 * pt.k, scale * 1.1, scale * 0.72, 0.65, depth - 0.15);
    allocGlow(pt.sx, pt.sy - 30 * scale + bob, 1.05 * pt.k * L.roadScale, 0xf5b95b, 0.36, depth - 0.05);
    allocPropSprite(flash ? "crate-hit" : "crate-brass", pt.sx, pt.sy + bob, scale, depth, 0.85, false);

    putLabel(
      pt.sx,
      pt.sy - 72 * scale + bob,
      String(crate.hp),
      "#FDE68A",
      `${Math.round(Math.max(11, 14 * L.roadScale * pt.k))}px`,
      20,
      "rgba(20, 12, 4, 0.92)",
    );
  }

  private drawEnemyFormation(
    bar: EnemyBarricade,
    wx: number,
    wy: number,
    camY: number,
    shakeX: number,
    shakeY: number,
    L: BridgeLayout,
    allocShadow: (x: number, y: number, sx: number, sy: number, alpha: number, depth: number) => Phaser.GameObjects.Image,
    allocEnemySprite: (key: string, x: number, y: number, scaleX: number, scaleY: number, depth: number, flash: boolean) => Phaser.GameObjects.Image,
    allocGlow: (x: number, y: number, scale: number, tint: number, alpha: number, depth: number) => Phaser.GameObjects.Image,
    putLabel: (x: number, y: number, text: string, color?: string, fontSize?: string, depth?: number, shadowColor?: string) => Phaser.GameObjects.Text,
  ): void {
    const pt = this.projectPoint(wx, wy, camY, shakeX, shakeY, L);
    if (pt.sy < this.cameras.main.height * 0.08) return;
    const hpRatio = Math.max(0, Math.min(1, bar.hp / Math.max(1, bar.maxHp)));
    const flash = bar.hitFlashTicks > 0;
    const texKey = this.textures.exists("enemy-trooper") ? "enemy-trooper" : "fx-glow";
    const baseDepth = 7.6 + pt.k * 2.2;

    if (bar.kind === "heavy_mech") {
      // Elite Crimson Heavy Commander + 2 flanking troopers (all real transparent sprites!)
      const bob = this.sim.tuning.reducedMotion ? 0 : -Math.abs(Math.sin(this.renderTime * 5.2 + bar.homeX)) * 3 * pt.k;
      const leaderScale = 0.56 * L.roadScale * pt.k * (flash ? 1.05 : 1);
      allocShadow(pt.sx, pt.sy + 3 * pt.k, leaderScale * 1.9, leaderScale * 1.1, 0.78, baseDepth - 0.15);
      allocGlow(pt.sx, pt.sy - 84 * leaderScale, 0.9 * L.roadScale * pt.k, 0xe86b3a, 0.28, baseDepth - 0.05);
      allocEnemySprite(texKey, pt.sx, pt.sy + bob, leaderScale, leaderScale, baseDepth + 0.1, flash);

      const flankScale = 0.36 * L.roadScale * pt.k * (flash ? 1.04 : 1);
      if (hpRatio > 0.3) {
        const fx = pt.sx - 34 * L.roadScale * pt.k;
        const fy = pt.sy + 8 * pt.k;
        allocShadow(fx, fy + 2 * pt.k, flankScale * 1.6, flankScale * 0.95, 0.72, baseDepth + 0.05);
        allocEnemySprite(texKey, fx, fy - bob * 0.6, flankScale, flankScale, baseDepth + 0.2, flash);
      }
      if (hpRatio > 0.6) {
        const fx = pt.sx + 34 * L.roadScale * pt.k;
        const fy = pt.sy + 8 * pt.k;
        allocShadow(fx, fy + 2 * pt.k, flankScale * 1.6, flankScale * 0.95, 0.72, baseDepth + 0.05);
        allocEnemySprite(texKey, fx, fy - bob * 0.6, -flankScale, flankScale, baseDepth + 0.2, flash);
      }
    } else {
      const maxUnits = bar.kind === "shield_wall" ? 4 : 5;
      const units = Math.max(1, Math.ceil(hpRatio * maxUnits));
      const offsets: ReadonlyArray<readonly [number, number]> = [
        [0, 6],
        [-25, 2],
        [25, 2],
        [-13, -12],
        [13, -12],
      ];
      for (let i = units - 1; i >= 0; i--) {
        const [ox, oy] = offsets[i]!;
        const uScale = 0.40 * L.roadScale * pt.k * (flash ? 1.05 : 1);
        const bob = this.sim.tuning.reducedMotion ? 0 : -Math.abs(Math.sin(this.renderTime * 6.5 + i * 1.3)) * 2.6 * pt.k;
        const ux = pt.sx + ox * L.roadScale * pt.k;
        const uy = pt.sy + oy * pt.k;
        const d = baseDepth + (oy + 20) * 0.01;
        allocShadow(ux, uy + 2 * pt.k, uScale * 1.55, uScale * 0.9, 0.72, d - 0.1);
        allocEnemySprite(texKey, ux, uy + bob, i % 2 === 1 ? -uScale : uScale, uScale, d, flash);
      }

      // Sleek curved translucent crimson-amber optical barrier for shield-wall units
      if (bar.kind === "shield_wall") {
        const shW = 86 * L.roadScale * pt.k;
        const shH = 26 * L.roadScale * pt.k;
        const shY = pt.sy - 8 * L.roadScale * pt.k;
        this.worldGfx.fillStyle(0xe86b3a, 0.16);
        this.worldGfx.fillRoundedRect(pt.sx - shW * 0.5, shY, shW, shH, 6 * pt.k);
        this.worldGfx.lineStyle(Math.max(1.2, 2 * pt.k), 0xfca5a5, 0.76);
        this.worldGfx.strokeRoundedRect(pt.sx - shW * 0.5, shY, shW, shH, 6 * pt.k);
      }
    }

    // Subtle cryo frost halo around chilled enemy formations
    if (bar.cryoSlowTicks > 0) {
      this.worldGfx.lineStyle(Math.max(1.2, 2.2 * pt.k), 0x67e8f9, 0.76);
      this.worldGfx.strokeEllipse(pt.sx, pt.sy + 2 * pt.k, 78 * L.roadScale * pt.k, 34 * L.roadScale * pt.k);
    }

    // Minimalist hairline crimson vitality bar + crisp floating number (zero dark capsule box!)
    const barW = 54 * L.roadScale * pt.k;
    const barH = Math.max(2.6, 3.6 * pt.k);
    const headY = pt.sy - (bar.kind === "heavy_mech" ? 106 : 78) * L.roadScale * pt.k;
    this.uiGfx.fillStyle(0x0c0f18, 0.62);
    this.uiGfx.fillRoundedRect(pt.sx - barW * 0.5, headY, barW, barH, barH * 0.5);
    this.uiGfx.fillStyle(0xe86b3a, 0.95);
    this.uiGfx.fillRoundedRect(pt.sx - barW * 0.5, headY, barW * hpRatio, barH, barH * 0.5);
    if (this.selectedObjectId === bar.id) {
      this.uiGfx.lineStyle(1.8, 0xf5b95b, 1);
      this.uiGfx.strokeRoundedRect(pt.sx - barW * 0.5 - 3, headY - 3, barW + 6, barH + 6, 4);
    }
    putLabel(
      pt.sx,
      headY - 10 * pt.k,
      String(bar.hp),
      "#FFF5EE",
      `${Math.round(Math.max(11, 13.5 * L.roadScale * pt.k))}px`,
      20,
      "rgba(20, 6, 8, 0.92)",
    );
  }

  /**
   * Colossal Obsidian & Brushed-Brass Titan Boss (real transparent curated sprite!)
   * planted squarely on the perspective skybridge with breathing scale, pulsing amber eye & chest core,
   * hit recoil/flash, and translucent hexagonal energy shield (top Boss HP bar lives in frameless DOM HUD!).
   */
  private drawBossTitan(
    boss: EnemyBarricade,
    wx: number,
    wy: number,
    camY: number,
    shakeX: number,
    shakeY: number,
    L: BridgeLayout,
    allocGlow: (x: number, y: number, scale: number, tint: number, alpha: number, depth: number) => Phaser.GameObjects.Image,
    webgl: boolean,
  ): void {
    const pt = this.projectPoint(wx, wy, camY, shakeX, shakeY, L);
    if (pt.sy < this.cameras.main.height * 0.08) return;

    const breathe = this.sim.tuning.reducedMotion ? 0 : Math.sin(this.renderTime * 2.8);
    const hitShakeX = boss.hitFlashTicks > 0 && !this.sim.tuning.reducedMotion
      ? Math.sin(this.renderTime * 70) * 3.5 * pt.k
      : 0;
    const flash = boss.hitFlashTicks > 0 && Math.floor(this.renderTime * 22) % 2 === 0;

    // Monumental stature spanning the bridge curb-to-curb (1:1 to approved mockup!)
    const baseSpriteScale = 0.88 * L.roadScale * pt.k;
    const scaleX = baseSpriteScale * (1 - breathe * 0.008) * (flash ? 1.02 : 1);
    const scaleY = baseSpriteScale * (1 + breathe * 0.015) * (flash ? 1.02 : 1);
    const bx = pt.sx + hitShakeX;
    const by = pt.sy - this.bossRecoil * 7 * pt.k;
    const spriteH = 400 * scaleY;

    // Grounded dark architectural shadow beneath Titan's boots
    this.bossShadow
      .setPosition(bx, pt.sy + 4 * pt.k)
      .setScale(baseSpriteScale * 4.4, baseSpriteScale * 2.1)
      .setAlpha(0.84)
      .setVisible(true);

    // Boss-specific visual aura (Brass Sentinel amber, Twin-Core Arbiter cyan/violet, Obsidian Titan crimson overheat)
    const arch = boss.bossArchetype ?? "brass_sentinel";
    if (boss.vulnerableTicksLeft > 0) {
      allocGlow(bx, by - spriteH * 0.45, 3.4 * baseSpriteScale, 0x38bdf8, 0.36, 8.8);
    } else if (boss.enraged || boss.bossPhase >= 3) {
      allocGlow(bx, by - spriteH * 0.38, 3.4 * baseSpriteScale, 0xe86b3a, 0.36, 8.8);
    } else if (arch === "twin_arbiter") {
      allocGlow(bx - 56 * baseSpriteScale, by - spriteH * 0.54, 1.8 * baseSpriteScale, 0x38bdf8, 0.42, 8.9);
      allocGlow(bx + 56 * baseSpriteScale, by - spriteH * 0.54, 1.8 * baseSpriteScale, 0xa78bfa, 0.42, 8.9);
    }

    this.bossSprite
      .setPosition(bx, by)
      .setScale(scaleX, scaleY)
      .setVisible(true);
    if (flash && webgl) this.bossSprite.setTint(0xffdfbf);
    else if (boss.cryoSlowTicks > 0 && webgl) this.bossSprite.setTint(0xbae6fd);
    else if (arch === "twin_arbiter" && webgl) this.bossSprite.setTint(0xdbeafe);
    else if (arch === "brass_sentinel" && webgl) this.bossSprite.setTint(0xfef3c7);
    else this.bossSprite.clearTint();

    if (flash) {
      allocGlow(bx, by - spriteH * 0.52, 2.2 * baseSpriteScale, 0xfff3d6, 0.32, 10.1);
    }

    // Pulsing head visor & chest reactor core optical bloom (evolves across Boss archetypes & phases!)
    const corePulse = 1 + (this.sim.tuning.reducedMotion ? 0 : Math.sin(this.renderTime * (boss.enraged || boss.bossPhase >= 3 ? 14 : 5.5)) * 0.18);
    const coreTint =
      boss.vulnerableTicksLeft > 0
        ? 0x38bdf8
        : boss.enraged || boss.bossPhase >= 3
          ? 0xff4d36
          : arch === "twin_arbiter"
            ? 0x7dd3fc
            : 0xf5b95b;
    const eyeY = by - spriteH * 0.815;
    const chestY = by - spriteH * 0.625;
    allocGlow(bx, eyeY, 0.72 * baseSpriteScale * corePulse, coreTint, 0.78, 10.2);
    allocGlow(bx, eyeY, 0.28 * baseSpriteScale * corePulse, 0xffffff, 0.75, 10.3);
    allocGlow(bx, chestY, (boss.bossPhase >= 3 ? 1.75 : 1.32) * baseSpriteScale * corePulse, coreTint, 0.88, 10.2);
    allocGlow(bx, chestY, 0.48 * baseSpriteScale * corePulse, 0xfffbeb, 0.84, 10.3);

    // Translucent Hexagonal Energy Shield when Boss shieldHp > 0 or Phase 1 unbroken
    if (boss.shieldHp > 0 || (!boss.shieldBroken && arch === "obsidian_titan")) {
      const shieldCx = bx;
      const shieldCy = by - spriteH * 0.56;
      const shieldR = 134 * baseSpriteScale;
      const rot = this.renderTime * 0.65;
      this.fxGfx.fillStyle(0x7dd3fc, 0.08);
      this.fxGfx.fillEllipse(shieldCx, shieldCy, shieldR * 2.02, shieldR * 1.42);
      this.fxGfx.lineStyle(Math.max(1.4, 2.4 * pt.k), 0x7dd3fc, 0.62);
      this.fxGfx.beginPath();
      for (let i = 0; i <= 6; i++) {
        const a = rot + (i * Math.PI) / 3;
        const hx = shieldCx + Math.cos(a) * shieldR;
        const hy = shieldCy + Math.sin(a) * shieldR * 0.7;
        if (i === 0) this.fxGfx.moveTo(hx, hy);
        else this.fxGfx.lineTo(hx, hy);
      }
      this.fxGfx.strokePath();
    }

    if (this.selectedObjectId === boss.id) {
      this.uiGfx.lineStyle(2.4, 0xf5b95b, 1);
      this.uiGfx.strokeRoundedRect(bx - 135 * baseSpriteScale, by - spriteH * 0.94, 270 * baseSpriteScale, spriteH * 0.96, 12);
    }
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
    p.alpha = 0.9;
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
      p.vy = Math.sin(ang) * spd - (kind === "confetti" ? 120 : 22);
      p.size = kind === "fire" ? 6 + Math.random() * 9 : kind === "shard" ? 4.5 + Math.random() * 5 : 2.2 + Math.random() * 3;
      p.angle = Math.random() * Math.PI * 2;
      p.vAngle = (Math.random() - 0.5) * 12;
      p.age = 0;
      p.life = life * (0.72 + Math.random() * 0.48);
      p.color = colors[i % colors.length]!;
      p.alpha = 0.95;
      p.gravity = kind === "confetti" ? 380 : kind === "shard" ? 240 : kind === "fire" ? -50 : 110;
      p.drag = kind === "fire" ? 0.9 : 0.93;
    }
  }

  private spawnCallout(x: number, y: number, text: string, color: string, baseScale = 1): void {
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
          fontSize: "16px",
          fontStyle: "700",
          color,
          shadow: { offsetX: 0, offsetY: 2, color: "rgba(6, 10, 20, 0.92)", blur: 10, fill: true, stroke: false },
        })
        .setOrigin(0.5)
        .setDepth(24);
      slot = { active: false, node, x, y, vy: -70, age: 0, life: 0.78, baseScale };
      this.callouts.push(slot);
    }
    let targetY = y - 24;
    for (const other of activeCallouts) {
      if (other !== slot && Math.abs(other.x - x) < 115 && Math.abs(other.y - targetY) < 26) {
        targetY -= 26;
      }
    }
    slot.active = true;
    slot.x = Math.max(68, Math.min(this.cameras.main.width - 68, x));
    slot.y = Math.max(108, targetY);
    slot.vy = -68;
    slot.age = 0;
    slot.life = 0.76;
    slot.baseScale = Math.min(1.15, baseScale);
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
    const L = this.bridgeLayout();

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

    const pPt = this.projectPoint(s.player.x, s.player.y, camY, 0, 0, L);
    const squadBounds = toBounds(
      pPt.sx - 48 * L.roadScale,
      pPt.sy - 46 * L.roadScale,
      96 * L.roadScale,
      88 * L.roadScale,
    );
    const parentId = "scene-root";

    const sceneRoot: ProjectedObject = {
      sceneId: s.sceneId,
      objectId: parentId,
      kind: "scene",
      label: "Gatefront Legion",
      worldPos: { x: 0, y: 0 },
      visible: true,
      zIndex: 0,
      assetSlotId: "skybridge-bg",
      tuningKeys: ["forwardSpeed", "reducedMotion"],
      props: { cameraZoom: cam.zoom, weaponTier: s.weaponTier, stage: s.campaign.currentStageIndex + 1 },
    };

    const out: ProjectedObject[] = [
      sceneRoot,
      {
        sceneId: s.sceneId,
        objectId: "hero-squad",
        label: "瓷甲枪兵军团",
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
      const { x, y, w, h } = this.gateScreenRect(gate, camY, 0, 0, L);
      const screenBounds = toBounds(x, y, w, h);
      out.push({
        sceneId: s.sceneId,
        objectId: gate.id,
        label: `星门 ${formatGateDisplay(gate)}`,
        kind: isGatePositive(gate) ? "prop" : "hazard",
        parentId,
        worldPos: { x: gate.x, y: gate.y },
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
      const pt = this.projectPoint(barrel.x, barrel.y, camY, 0, 0, L);
      const bw = 46 * L.roadScale * pt.k;
      const bh = 68 * L.roadScale * pt.k;
      const b = toBounds(pt.sx - bw * 0.5, pt.sy - bh * 0.88, bw, bh);
      out.push({
        sceneId: s.sceneId,
        objectId: barrel.id,
        label: "战术炸药桶",
        kind: "hazard",
        parentId,
        assetSlotId: "tactical-barrel",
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
      const pt = this.projectPoint(crate.x, crate.y, camY, 0, 0, L);
      const cw = 50 * L.roadScale * pt.k;
      const ch = 50 * L.roadScale * pt.k;
      const b = toBounds(pt.sx - cw * 0.5, pt.sy - ch * 0.85, cw, ch);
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
      const pt = this.projectPoint(bar.x, bar.y, camY, 0, 0, L);
      const w = (bar.isBoss ? 250 : 96) * L.roadScale * pt.k;
      const h = (bar.isBoss ? 310 : 72) * L.roadScale * pt.k;
      const b = toBounds(pt.sx - w * 0.5, pt.sy - h * 0.9, w, h);
      out.push({
        sceneId: s.sceneId,
        objectId: bar.id,
        parentId,
        label: bar.isBoss
          ? `${this.sim.getCurrentStageDef().bossNameZh} Boss`
          : bar.kind === "heavy_mech"
            ? "重装红甲卫队"
            : bar.kind === "shield_wall"
              ? "盾牌防线"
              : "红甲突击队",
        kind: bar.isBoss ? "goal" : "hazard",
        assetSlotId: bar.isBoss ? "titan-boss" : "enemy-trooper",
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
