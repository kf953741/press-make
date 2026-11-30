import Phaser from "phaser";
import type { NeonSurvivorSim, SimEvent, SimInput } from "./sim.js";

export interface ProjectedObject {
  sceneId: string;
  objectId: string;
  parentId?: string;
  worldPos?: { x: number; y: number };
  visible?: boolean;
  props?: Record<string, number | boolean | string>;
  label: string;
  kind: "scene" | "player" | "goal" | "hazard" | "collectible" | "prop";
  screenBounds?: { x: number; y: number; w: number; h: number };
}

export class NeonSurvivorScene extends Phaser.Scene {
  private gfx!: Phaser.GameObjects.Graphics;
  private heroSprite: Phaser.GameObjects.Image | null = null;
  private heroLoaded = false;
  private sceneReady = false;
  private selectedObjectId: string | null = null;
  private accumMs = 0;

  constructor(
    private readonly sim: NeonSurvivorSim,
    private readonly readInput: () => SimInput,
    private readonly onEvents: (events: SimEvent[]) => void,
    private readonly heroUrl?: string,
  ) {
    super("NeonSurvivorScene");
  }

  preload(): void {
    if (this.heroUrl) {
      this.load.image("hero-drone", this.heroUrl);
    }
  }

  create(): void {
    this.gfx = this.add.graphics();
    if (this.textures.exists("hero-drone")) {
      this.heroLoaded = true;
      this.heroSprite = this.add.image(0, 0, "hero-drone").setDisplaySize(44, 44).setDepth(5);
    }
    this.cameras.main.setBackgroundColor("#0b0e1e");
    this.sceneReady = true;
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

  handleJuiceEvents(events: SimEvent[]): void {
    if (this.sim.tuning.reducedMotion || !this.cameras?.main) return;
    for (const ev of events) {
      if (ev.event === "hazard_hit") this.cameras.main.shake(150, 0.01);
      else if (ev.event === "boost") this.cameras.main.shake(70, 0.004);
    }
  }

  update(_time: number, delta: number): void {
    const clamped = Math.min(delta, 50);
    this.accumMs += clamped;
    const stepMs = 1000 / 60;
    while (this.accumMs >= stepMs) {
      this.accumMs -= stepMs;
      const evs = this.sim.step(this.readInput());
      if (evs.length > 0) {
        this.handleJuiceEvents(evs);
        this.onEvents(evs);
      }
    }
    this.drawWorld();
  }

  private drawWorld(): void {
    const s = this.sim.state;
    const cam = this.cameras.main;
    const w = cam.width;
    const h = cam.height;
    cam.centerOn(s.player.x, s.player.y);

    this.gfx.clear();

    // Cyber grid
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

    // Arena border
    this.gfx.lineStyle(3, 0x38f2ff, 0.65);
    this.gfx.strokeRect(-560, -560, 1120, 1120);

    // XP Gems
    for (const g of s.gems) {
      this.gfx.fillStyle(0x38f2ff, 0.95);
      this.gfx.fillCircle(g.x, g.y, 5.5);
    }

    // Bullets
    for (const b of s.bullets) {
      this.gfx.fillStyle(0xffd43b, 1);
      this.gfx.fillCircle(b.x, b.y, 4.5);
    }

    // Enemies
    for (const e of s.enemies) {
      const col = e.flashTicks > 0 ? 0xffffff : e.kind === "brute" ? 0x8b5cf6 : e.kind === "dasher" ? 0xff922b : 0xff4fd8;
      this.gfx.fillStyle(col, 0.95);
      this.gfx.fillCircle(e.x, e.y, e.radius);
      this.gfx.lineStyle(2, 0x0b0e1e, 0.8);
      this.gfx.strokeCircle(e.x, e.y, e.radius);
      if (this.selectedObjectId === e.id) {
        this.gfx.lineStyle(2, 0xffd43b, 1);
        this.gfx.strokeCircle(e.x, e.y, e.radius + 6);
      }
    }

    // Hero glow + sprite
    const blink = s.invulnTicks > 0 && Math.floor(s.invulnTicks / 4) % 2 === 0;
    this.gfx.lineStyle(2, 0x38f2ff, s.boostTicksLeft > 0 ? 0.9 : 0.35);
    this.gfx.strokeCircle(s.player.x, s.player.y, s.boostTicksLeft > 0 ? 28 : 22);
    if (this.heroSprite) {
      this.heroSprite.setPosition(s.player.x, s.player.y);
      this.heroSprite.setRotation(s.player.angle + Math.PI / 2);
      this.heroSprite.setAlpha(blink ? 0.45 : 1);
    } else {
      this.gfx.fillStyle(0x38f2ff, blink ? 0.45 : 1);
      this.gfx.fillCircle(s.player.x, s.player.y, 16);
    }
    if (this.selectedObjectId === "hero-drone") {
      this.gfx.lineStyle(2, 0xffd43b, 1);
      this.gfx.strokeCircle(s.player.x, s.player.y, 30);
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
      sceneId: s.sceneId, objectId: parentId, kind: "scene", label: "Neon Survivor",
      worldPos: { x: 0, y: 0 }, visible: true, props: { cameraZoom: cam.zoom },
    };
    const out: ProjectedObject[] = [
      sceneRoot,
      {
        sceneId: s.sceneId,
        objectId: "hero-drone",
        label: "主角霓虹战机",
        kind: "player",
        parentId,
        worldPos: { x: s.player.x, y: s.player.y },
        visible: Boolean(playerBounds),
        props: { hull: s.hull, level: s.level },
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
        worldPos: { x: e.x, y: e.y },
        visible: Boolean(b),
        props: { hp: e.hp, maxHp: e.maxHp, variant: e.kind },
        ...(b ? { screenBounds: b } : {}),
      });
    }
    return out;
  }
}
