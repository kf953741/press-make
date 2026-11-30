import Phaser from "phaser";
import type { PixelDashSim, SimEvent, SimInput } from "./sim.js";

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

export class PixelDashScene extends Phaser.Scene {
  private gfx!: Phaser.GameObjects.Graphics;
  private heroSprite: Phaser.GameObjects.Image | null = null;
  private heroLoaded = false;
  private sceneReady = false;
  private selectedObjectId: string | null = null;
  private accumMs = 0;

  constructor(
    private readonly sim: PixelDashSim,
    private readonly readInput: () => SimInput,
    private readonly onEvents: (events: SimEvent[]) => void,
    private readonly heroUrl?: string,
  ) {
    super("PixelDashScene");
  }

  preload(): void {
    if (this.heroUrl) this.load.image("hero-fox", this.heroUrl);
  }

  create(): void {
    this.gfx = this.add.graphics();
    if (this.textures.exists("hero-fox")) {
      this.heroLoaded = true;
      this.heroSprite = this.add.image(90, 340, "hero-fox").setDisplaySize(44, 44).setDepth(5);
    }
    this.cameras.main.setBackgroundColor("#14182e");
    this.sceneReady = true;
  }

  isSceneReady(): boolean { return this.sceneReady; }
  isHeroTextureLoaded(): boolean { return this.heroLoaded; }
  setSelectedObjectId(id: string | null): void { this.selectedObjectId = id; }

  handleJuiceEvents(events: SimEvent[]): void {
    if (this.sim.tuning.reducedMotion || !this.cameras?.main) return;
    for (const ev of events) {
      if (ev.event === "hazard_hit") this.cameras.main.shake(160, 0.01);
    }
  }

  update(_time: number, delta: number): void {
    this.accumMs += Math.min(delta, 50);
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
    const camX = s.player.x + 120;
    const camY = 290;
    cam.centerOn(camX, camY);

    this.gfx.clear();

    // Moon & distant skyline
    const moonX = cam.scrollX + cam.width * 0.78;
    const moonY = cam.scrollY + 92;
    this.gfx.fillStyle(0xfff1c4, 0.14);
    this.gfx.fillCircle(moonX, moonY, 54);
    this.gfx.fillStyle(0xfff1c4, 0.96);
    this.gfx.fillCircle(moonX, moonY, 30);

    // Rooftop platforms
    for (const plat of s.platforms) {
      this.gfx.fillStyle(0x1f2442, 1);
      this.gfx.fillRect(plat.x, plat.y, plat.w, plat.h);
      this.gfx.fillStyle(0xf27634, 1);
      this.gfx.fillRect(plat.x - 4, plat.y, plat.w + 8, 9);
      this.gfx.fillStyle(0xffd05c, 0.45);
      for (let wx = plat.x + 22; wx < plat.x + plat.w - 22; wx += 36) {
        this.gfx.fillRect(wx, plat.y + 34, 12, 16);
      }
    }

    // Glowing paper lanterns
    const bob = Math.sin(s.tick * 0.1) * 5;
    for (const lan of s.lanterns) {
      if (lan.collected) continue;
      this.gfx.fillStyle(0xffbe55, 0.22);
      this.gfx.fillCircle(lan.x, lan.y + bob, 18);
      this.gfx.fillStyle(0xffbe55, 1);
      this.gfx.fillRoundedRect(lan.x - 8, lan.y - 10 + bob, 16, 20, 5);
      if (this.selectedObjectId === lan.id) {
        this.gfx.lineStyle(2, 0xffffff, 1);
        this.gfx.strokeCircle(lan.x, lan.y + bob, 20);
      }
    }

    // Goal Bell Tower
    this.gfx.fillStyle(0x3a2e54, 1);
    this.gfx.fillRect(s.goal.x - 24, s.goal.y - 44, 48, 102);
    this.gfx.fillStyle(0xffd43b, 1);
    this.gfx.fillCircle(s.goal.x, s.goal.y - 8, 16);

    if (s.player.dashTicksLeft > 0 && !this.sim.tuning.reducedMotion) {
      const { x, y, facing } = s.player;
      this.gfx.lineStyle(3, 0x6ee7b7, 0.75);
      this.gfx.lineBetween(x - facing * 12, y - 6, x - facing * 42, y - 6);
      this.gfx.lineBetween(x - facing * 18, y + 5, x - facing * 58, y + 5);
    }

    // Hero fox
    if (this.heroSprite) {
      this.heroSprite.setPosition(s.player.x, s.player.y - 3);
      this.heroSprite.setFlipX(s.player.facing < 0);
    } else {
      this.gfx.fillStyle(0xf27634, 1);
      this.gfx.fillRoundedRect(s.player.x - 14, s.player.y - 18, 28, 36, 6);
    }
    if (this.selectedObjectId === "hero-fox") {
      this.gfx.lineStyle(2, 0xffd43b, 1);
      this.gfx.strokeCircle(s.player.x, s.player.y, 26);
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
    const playerBounds = toBounds(s.player.x, s.player.y, 22);
    const parentId = "scene-root";
    const sceneRoot: ProjectedObject = {
      sceneId: s.sceneId, objectId: parentId, kind: "scene", label: "Pixel Dash",
      worldPos: { x: 0, y: 0 }, visible: true, props: { cameraZoom: cam.zoom },
    };
    const out: ProjectedObject[] = [
      sceneRoot,
      {
        sceneId: s.sceneId,
        objectId: "hero-fox",
        label: "像素红围巾小狐狸",
        kind: "player",
        parentId,
        worldPos: { x: s.player.x, y: s.player.y },
        visible: Boolean(playerBounds),
        props: { grounded: s.player.grounded, hull: s.hull },
        ...(playerBounds ? { screenBounds: playerBounds } : {}),
      },
    ];
    for (const lan of s.lanterns) {
      if (out.length >= 127) break;
      if (lan.collected) continue;
      const b = toBounds(lan.x, lan.y, 16);
      out.push({
        sceneId: s.sceneId, objectId: lan.id, parentId, label: "发光纸灯笼", kind: "collectible",
        worldPos: { x: lan.x, y: lan.y }, visible: Boolean(b), props: { collected: lan.collected },
        ...(b ? { screenBounds: b } : {}),
      });
    }
    const gb = toBounds(s.goal.x, s.goal.y, 30);
    out.push({
      sceneId: s.sceneId, objectId: "moon-bell", parentId, label: "月光钟楼", kind: "goal",
      worldPos: { ...s.goal }, visible: Boolean(gb), props: { lanternsCollected: s.lanternsCollected },
      ...(gb ? { screenBounds: gb } : {}),
    });
    return out;
  }
}
