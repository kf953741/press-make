import Phaser from "phaser";
import {
  FIXED_DT,
  WORLD_HEIGHT,
  WORLD_WIDTH,
  type CozyGardenSim,
  type SimEvent,
} from "./sim.js";

interface BlossomPuff {
  x: number;
  y: number;
  vx: number;
  vy: number;
  life: number;
  maxLife: number;
  radius: number;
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
 * Tiny-Glade-inspired Phaser 3 diorama renderer for Cozy Garden Builder.
 * Supports direct mouse & touch click/drag painting, golden-hour lighting, and wind sway.
 */
export class CozyGardenScene extends Phaser.Scene {
  private meadowTile: Phaser.GameObjects.TileSprite | null = null;
  private groundGfx!: Phaser.GameObjects.Graphics;
  private structureGfx!: Phaser.GameObjects.Graphics;
  private foliageGfx!: Phaser.GameObjects.Graphics;
  private fxGfx!: Phaser.GameObjects.Graphics;

  private gardenTileReady = false;
  private sceneCreated = false;
  private accumulator = 0;
  private animTime = 0;
  private selectedObjectId: string | null = null;
  private hoverWorld: { x: number; y: number; active: boolean } = { x: WORLD_WIDTH / 2, y: WORLD_HEIGHT / 2, active: false };
  private isPainting = false;
  private puffs: BlossomPuff[] = [];

  constructor(
    private readonly sim: CozyGardenSim,
    private readonly onEvents: (events: SimEvent[]) => void,
    private readonly gardenTileUrl?: string,
  ) {
    super("CozyGardenScene");
  }

  isGardenTileLoaded(): boolean {
    return this.gardenTileReady;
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
    if (this.sceneCreated) this.renderGarden();
  }

  preload(): void {
    if (this.gardenTileUrl) {
      this.load.image("garden-tile", this.gardenTileUrl);
    }
  }

  create(): void {
    this.cameras.main.setBackgroundColor("#38633f");

    if (this.textures.exists("garden-tile")) {
      this.meadowTile = this.add.tileSprite(WORLD_WIDTH / 2, WORLD_HEIGHT / 2, WORLD_WIDTH, WORLD_HEIGHT, "garden-tile");
      this.meadowTile.setAlpha(0.82);
      this.meadowTile.setDepth(0);
      this.gardenTileReady = true;
    }

    this.groundGfx = this.add.graphics().setDepth(2);
    this.structureGfx = this.add.graphics().setDepth(4);
    this.foliageGfx = this.add.graphics().setDepth(6);
    this.fxGfx = this.add.graphics().setDepth(8);

    this.fitCamera();
    this.bindPointerPainting();
    this.renderGarden();
    this.sceneCreated = true;

    this.scale.on("resize", () => {
      if (!this.cameras?.main || this.cameras.main.width <= 0 || this.cameras.main.height <= 0) return;
      this.fitCamera();
      this.renderGarden();
    });
  }

  private fitCamera(): void {
    const cam = this.cameras.main;
    if (!cam || cam.width <= 0 || cam.height <= 0) return;
    // Cover-fill glade so desktop 16:9 and mobile portrait both stay full-bleed with zero black bars
    const zoom = Math.max(cam.width / WORLD_WIDTH, cam.height / WORLD_HEIGHT);
    cam.setZoom(zoom);
    cam.centerOn(WORLD_WIDTH / 2, WORLD_HEIGHT / 2);
  }

  private bindPointerPainting(): void {
    const toWorld = (pointer: Phaser.Input.Pointer) => {
      const pt = this.cameras.main.getWorldPoint(pointer.x, pointer.y);
      return { x: pt.x, y: pt.y };
    };

    this.input.on("pointerdown", (pointer: Phaser.Input.Pointer) => {
      if (this.sim.state.phase !== "playing") return;
      const pt = toWorld(pointer);
      this.hoverWorld = { x: pt.x, y: pt.y, active: true };
      this.isPainting = true;
      const evs = this.sim.beginStroke(pt.x, pt.y);
      if (evs.length > 0) {
        this.handleJuiceEvents(evs);
        this.onEvents(evs);
      }
    });

    this.input.on("pointermove", (pointer: Phaser.Input.Pointer) => {
      const pt = toWorld(pointer);
      this.hoverWorld = { x: pt.x, y: pt.y, active: true };
      if (!this.isPainting || !pointer.isDown || this.sim.state.phase !== "playing") return;
      const evs = this.sim.continueStroke(pt.x, pt.y);
      if (evs.length > 0) {
        this.handleJuiceEvents(evs);
        this.onEvents(evs);
      }
    });

    const stopStroke = () => {
      if (this.isPainting) {
        this.isPainting = false;
        this.sim.endStroke();
      }
    };

    this.input.on("pointerup", stopStroke);
    this.input.on("pointerupoutside", stopStroke);
    this.input.on("gameout", () => {
      this.hoverWorld.active = false;
      stopStroke();
    });
  }

  clearPointerState(): void {
    this.isPainting = false;
    this.sim.endStroke();
  }

  override update(_time: number, deltaMs: number): void {
    const dt = Math.min(0.05, deltaMs / 1000);
    this.animTime += dt;

    if (this.sim.state.phase === "playing") {
      this.accumulator += dt;
      while (this.accumulator >= FIXED_DT) {
        this.accumulator -= FIXED_DT;
        const evs = this.sim.step();
        if (evs.length > 0) {
          this.handleJuiceEvents(evs);
          this.onEvents(evs);
        }
        this.stepPuffs(FIXED_DT);
      }
    } else {
      this.accumulator = 0;
      this.stepPuffs(dt);
    }

    this.renderGarden();
  }

  handleJuiceEvents(events: SimEvent[]): void {
    for (const ev of events) {
      if (ev.event === "game_restart") {
        this.puffs = [];
        this.isPainting = false;
      } else if (ev.event === "placed_structure" && typeof ev.x === "number" && typeof ev.y === "number") {
        const color = ev.tool === "cottage" ? 0xffd166 : ev.tool === "flower" ? 0xf28482 : 0xefe7d6;
        this.spawnPuffs(ev.x, ev.y, ev.tool === "cottage" ? 10 : 6, color);
      }
    }
  }

  private spawnPuffs(x: number, y: number, count: number, color: number): void {
    for (let i = 0; i < count; i++) {
      const a = (Math.PI * 2 * i) / count + this.animTime;
      const spd = 24 + (i % 4) * 14;
      this.puffs.push({
        x,
        y,
        vx: Math.cos(a) * spd,
        vy: Math.sin(a) * spd - 14,
        life: 0.42,
        maxLife: 0.42,
        radius: 3 + (i % 3),
        color,
      });
    }
  }

  private stepPuffs(dt: number): void {
    for (let i = this.puffs.length - 1; i >= 0; i--) {
      const p = this.puffs[i]!;
      p.life -= dt;
      if (p.life <= 0) {
        this.puffs.splice(i, 1);
        continue;
      }
      p.x += p.vx * dt;
      p.y += p.vy * dt;
      p.vx *= 0.94;
      p.vy *= 0.94;
    }
  }

  private renderGarden(): void {
    if (!this.groundGfx || !this.structureGfx || !this.foliageGfx || !this.fxGfx) return;
    const s = this.sim.state;
    const tuning = this.sim.getTuning();
    const wind = tuning.reducedMotion ? 0.2 : tuning.windStrength;
    const warmth = tuning.sunWarmth;

    const ground = this.groundGfx;
    const struct = this.structureGfx;
    const foliage = this.foliageGfx;
    const fx = this.fxGfx;

    ground.clear();
    struct.clear();
    foliage.clear();
    fx.clear();

    // Soft sunlit meadow contours & golden-hour dappled clearing
    ground.fillStyle(0x528250, 0.42);
    ground.fillEllipse(WORLD_WIDTH * 0.5, WORLD_HEIGHT * 0.52, 940, 540);
    ground.fillStyle(0x74a862, 0.34);
    ground.fillEllipse(WORLD_WIDTH * 0.49, WORLD_HEIGHT * 0.47, 650, 365);
    ground.fillStyle(0x9ec474, 0.22);
    ground.fillEllipse(WORLD_WIDTH * 0.52, WORLD_HEIGHT * 0.45, 380, 215);

    // Perimeter woodland canopy vignette framing the sunny glade with layered foliage depth
    const borderClusters = [
      [60, 70, 108], [175, 48, 92], [1105, 56, 102], [1225, 112, 98],
      [55, 650, 108], [190, 685, 94], [1085, 680, 100], [1220, 625, 102],
      [30, 355, 76], [1252, 365, 78],
    ] as const;
    for (const [bx, by, br] of borderClusters) {
      ground.fillStyle(0x1d3826, 0.78);
      ground.fillCircle(bx, by, br);
      ground.fillStyle(0x2d5438, 0.72);
      ground.fillCircle(bx + (bx < WORLD_WIDTH / 2 ? 12 : -12), by + (by < WORLD_HEIGHT / 2 ? 10 : -10), br * 0.68);
    }

    // Cobblestone paths (baseline + player-painted)
    for (const path of s.paths) {
      for (let i = 0; i < path.nodes.length; i++) {
        const n = path.nodes[i]!;
        if (i > 0) {
          const prev = path.nodes[i - 1]!;
          ground.lineStyle(n.radius * 1.35, 0x9b927f, 0.85);
          ground.lineBetween(prev.x, prev.y, n.x, n.y);
        }
        ground.fillStyle(0xc5baa4, 0.94);
        ground.fillCircle(n.x, n.y, n.radius * 0.72);
        ground.fillStyle(0xdfd6c3, 0.85);
        ground.fillCircle(n.x - n.radius * 0.2, n.y - n.radius * 0.16, n.radius * 0.34);
        ground.fillCircle(n.x + n.radius * 0.24, n.y + n.radius * 0.18, n.radius * 0.28);
      }
    }

    // Mossy stone wishing well landmark
    const w = s.well;
    struct.fillStyle(0x1f3626, 0.35);
    struct.fillEllipse(w.x + 5, w.y + 8, w.radius * 2.2, w.radius * 1.7);
    struct.fillStyle(0xafa798, 1);
    struct.fillCircle(w.x, w.y, w.radius);
    struct.fillStyle(0xd8d0c0, 1);
    struct.fillCircle(w.x - 2, w.y - 2, w.radius * 0.82);
    struct.fillStyle(0x3a8094, 1);
    struct.fillCircle(w.x, w.y, w.radius * 0.56);
    const rippleR = 5 + ((this.animTime * 6) % (w.radius * 0.42));
    struct.lineStyle(1.4, 0xa8e6f0, 0.55);
    struct.strokeCircle(w.x, w.y, rippleR);

    // Hand-laid curved stone walls + timber archways
    for (const wall of s.walls) {
      for (let i = 0; i < wall.nodes.length; i++) {
        const n = wall.nodes[i]!;
        if (i > 0) {
          const prev = wall.nodes[i - 1]!;
          // Soft ground drop shadow
          struct.lineStyle(n.radius * 1.4, 0x1e3324, 0.32);
          struct.lineBetween(prev.x + 4, prev.y + 7, n.x + 4, n.y + 7);
          // Mortar core
          struct.lineStyle(n.radius * 1.2, 0x999081, 1);
          struct.lineBetween(prev.x, prev.y, n.x, n.y);
          // Warm sunlit stone crest
          struct.lineStyle(n.radius * 0.72, 0xdfd8c8, 0.96);
          struct.lineBetween(prev.x, prev.y - 2, n.x, n.y - 2);
        }
        // Individual stone turret / pillar
        struct.fillStyle(0x1e3324, 0.32);
        struct.fillCircle(n.x + 4, n.y + 7, n.radius * 0.95);
        struct.fillStyle(0xb7aea0, 1);
        struct.fillCircle(n.x, n.y, n.radius * 0.92);
        struct.fillStyle(0xe8e1d1, 1);
        struct.fillCircle(n.x - 2, n.y - 3, n.radius * 0.62);
        if (n.isArch) {
          struct.lineStyle(3.5, 0x8f5938, 1);
          struct.strokeCircle(n.x, n.y - 4, n.radius * 0.85);
          struct.fillStyle(0xffd670, 0.75);
          struct.fillCircle(n.x, n.y - n.radius * 0.75, 4);
        }
      }
    }

    // Cozy cottages with terracotta pitched roofs, glowing windows & chimney smoke
    for (const c of s.cottages) {
      const hw = c.width * 0.5;
      const hh = c.height * 0.5;
      // Ground shadow
      struct.fillStyle(0x1c3123, 0.36);
      struct.fillRoundedRect(c.x - hw + 6, c.y - hh + 10, c.width, c.height, 8);
      // Warm plaster wall base
      struct.fillStyle(0xf2ead7, 1);
      struct.fillRoundedRect(c.x - hw, c.y - hh + 6, c.width, c.height - 4, 6);
      // Pitched terracotta roof
      struct.fillStyle(c.roofColor, 1);
      struct.fillRoundedRect(c.x - hw - 5, c.y - hh - 4, c.width + 10, c.height * 0.64, 8);
      struct.lineStyle(2.5, 0xf6c38d, 0.75);
      struct.lineBetween(c.x - hw + 4, c.y - hh + 10, c.x + hw - 4, c.y - hh + 10);
      // Glowing cottage windows reacting to sunWarmth
      const winAlpha = 0.7 + warmth * 0.3;
      struct.fillStyle(0xffd263, winAlpha);
      struct.fillRect(c.x - hw + 10, c.y + 2, 12, 11);
      struct.fillRect(c.x + hw - 22, c.y + 2, 12, 11);
      // Cozy arched oak door
      struct.fillStyle(0x7c4a2d, 1);
      struct.fillRoundedRect(c.x - 6, c.y + 4, 12, 16, 4);
      // Chimney & drifting smoke puffs
      const chimX = c.x + hw - 14;
      const chimY = c.y - hh - 4;
      struct.fillStyle(0x9a8f80, 1);
      struct.fillRect(chimX - 4, chimY - 6, 8, 12);
      const smokeT = (this.animTime * 0.9 + c.smokePhase) % 1;
      const driftX = smokeT * (14 + wind * 22);
      const driftY = smokeT * 26;
      foliage.fillStyle(0xfff9eb, (1 - smokeT) * 0.45);
      foliage.fillCircle(chimX + driftX, chimY - 8 - driftY, 4 + smokeT * 6);
    }

    // Swaying wildflowers
    for (const fl of s.flowers) {
      const sway = Math.sin(this.animTime * (2.2 + wind * 1.3) + fl.phase) * (2.2 + wind * 4.5);
      const tipX = fl.x + sway;
      const tipY = fl.y - fl.stemHeight;
      foliage.lineStyle(1.6, 0x3b6e3c, 0.9);
      foliage.lineBetween(fl.x, fl.y, tipX, tipY);
      foliage.fillStyle(fl.color, 0.95);
      foliage.fillCircle(tipX, tipY, fl.size);
      foliage.fillStyle(0xfff8dc, 0.9);
      foliage.fillCircle(tipX, tipY, fl.size * 0.42);
    }

    // Drifting meadow butterflies
    for (const b of s.butterflies) {
      const flap = Math.abs(Math.sin(b.phase * 3.5)) * 4.5 + 1.5;
      foliage.fillStyle(b.color, 0.92);
      foliage.fillEllipse(b.x - flap * 0.7, b.y, flap, 5);
      foliage.fillEllipse(b.x + flap * 0.7, b.y, flap, 5);
    }

    // Golden-hour sun warmth atmosphere & gentle sunlit breeze motes
    if (warmth > 0.02) {
      fx.fillStyle(0xffbe55, warmth * 0.14);
      fx.fillRect(0, 0, WORLD_WIDTH, WORLD_HEIGHT);
      const beamDrift = Math.sin(this.animTime * (0.7 + wind * 0.4)) * 28;
      fx.fillStyle(0xffe7a8, warmth * 0.24);
      fx.fillCircle(WORLD_WIDTH * 0.84 + beamDrift * 0.4, WORLD_HEIGHT * 0.13, 270);
      fx.fillStyle(0xfff4cc, warmth * 0.14);
      fx.fillEllipse(WORLD_WIDTH * 0.66 + beamDrift, WORLD_HEIGHT * 0.34, 340, 140);
      for (let i = 0; i < 14; i++) {
        const mx = ((i * 97 + this.animTime * (14 + wind * 18)) % (WORLD_WIDTH - 120)) + 60;
        const my = ((i * 61 + Math.sin(this.animTime * 1.4 + i) * 26) % (WORLD_HEIGHT - 120)) + 60;
        fx.fillStyle(0xfff6cf, warmth * 0.55);
        fx.fillCircle(mx, my, 2.6 + (i % 2));
      }
    }

    // Placement puffs
    for (const p of this.puffs) {
      const alpha = Math.max(0, p.life / p.maxLife);
      fx.fillStyle(p.color, alpha * 0.85);
      fx.fillCircle(p.x, p.y, p.radius * (0.6 + 0.5 * alpha));
    }

    // Live translucent brush cursor ring
    if (s.phase === "playing" && this.hoverWorld.active) {
      fx.lineStyle(2, 0xfff5d6, 0.75);
      fx.strokeCircle(this.hoverWorld.x, this.hoverWorld.y, tuning.brushRadius);
      fx.fillStyle(0xf5c35e, 0.14);
      fx.fillCircle(this.hoverWorld.x, this.hoverWorld.y, tuning.brushRadius);
    }

    // PreviewBridge selected object highlight ring
    if (this.selectedObjectId) {
      const target = this.findObjectCenter(this.selectedObjectId);
      if (target) {
        fx.lineStyle(2.5, 0x38bdf8, 0.94);
        fx.strokeCircle(target.x, target.y, target.r + Math.sin(this.animTime * 4) * 2.5);
        fx.lineStyle(1, 0xffffff, 0.65);
        fx.strokeCircle(target.x, target.y, target.r + 6);
      }
    }
  }

  private findObjectCenter(objectId: string): { x: number; y: number; r: number } | null {
    const s = this.sim.state;
    if (s.well.objectId === objectId) return { x: s.well.x, y: s.well.y, r: s.well.radius + 10 };
    const cot = s.cottages.find((c) => c.objectId === objectId);
    if (cot) return { x: cot.x, y: cot.y, r: Math.max(cot.width, cot.height) * 0.65 };
    const wall = s.walls.find((w) => w.objectId === objectId);
    if (wall && wall.nodes.length > 0) {
      const mid = wall.nodes[Math.floor(wall.nodes.length / 2)]!;
      return { x: mid.x, y: mid.y, r: mid.radius + 12 };
    }
    const path = s.paths.find((p) => p.objectId === objectId);
    if (path && path.nodes.length > 0) {
      const mid = path.nodes[Math.floor(path.nodes.length / 2)]!;
      return { x: mid.x, y: mid.y, r: mid.radius + 10 };
    }
    const bed = s.flowerBeds.find((b) => b.objectId === objectId);
    if (bed) return { x: bed.x, y: bed.y, r: bed.radius + 8 };
    return null;
  }

  /** Projects stable garden landmarks & placed structures into normalized [0..1] viewport bounds. */
  projectObjects(): ProjectedObject[] {
    const cam = this.cameras?.main;
    if (!this.sceneCreated || !cam || cam.width <= 0 || cam.height <= 0) return [];
    const wv = cam.worldView;
    if (!wv || wv.width <= 0 || wv.height <= 0) return [];

    const sceneId = this.sim.state.sceneId;
    const parentId = "scene-root";
    const sceneRoot: ProjectedObject = {
      sceneId: sceneId, objectId: parentId, kind: "scene", label: "Cozy Garden Builder",
      worldPos: { x: 0, y: 0 }, visible: true, props: { cameraZoom: cam.zoom },
    };
    const out: ProjectedObject[] = [sceneRoot];

    const winW = typeof window !== "undefined" && window.innerWidth > 0 ? window.innerWidth : cam.width;
    const winH = typeof window !== "undefined" && window.innerHeight > 0 ? window.innerHeight : cam.height;
    const rect = this.game?.canvas?.getBoundingClientRect?.();
    const cLeft = rect && rect.width > 0 ? rect.left : 0;
    const cTop = rect && rect.height > 0 ? rect.top : 0;
    const cW = rect && rect.width > 0 ? rect.width : winW;
    const cH = rect && rect.height > 0 ? rect.height : winH;

    const pushRect = (
      objectId: string,
      kind: string,
      label: string,
      wl: number,
      wt: number,
      wr: number,
      wb: number,
      worldX = (wl + wr) / 2,
      worldY = (wt + wb) / 2,
    ) => {
      if (out.length >= 128) return;
      const nx1 = (wl - wv.x) / wv.width;
      const ny1 = (wt - wv.y) / wv.height;
      const nx2 = (wr - wv.x) / wv.width;
      const ny2 = (wb - wv.y) / wv.height;

      const vx1 = (cLeft + nx1 * cW) / winW;
      const vy1 = (cTop + ny1 * cH) / winH;
      const vx2 = (cLeft + nx2 * cW) / winW;
      const vy2 = (cTop + ny2 * cH) / winH;

      const x1 = Math.max(0, Math.min(1, vx1));
      const y1 = Math.max(0, Math.min(1, vy1));
      const x2 = Math.max(0, Math.min(1, vx2));
      const y2 = Math.max(0, Math.min(1, vy2));
      const w = x2 - x1;
      const h = y2 - y1;
      const inView = w > 0.002 && h > 0.002;
      out.push({
        sceneId,
        objectId,
        kind,
        label,
        parentId,
        worldPos: { x: worldX, y: worldY },
        visible: inView,
        props: { width: wr - wl, height: wb - wt },
        ...(inView ? { screenBounds: { x: x1, y: y1, w, h } } : {}),
      });
    };

    const s = this.sim.state;
    for (const c of s.cottages) {
      pushRect(c.objectId, "cottage", c.label, c.x - c.width * 0.55, c.y - c.height * 0.65, c.x + c.width * 0.55, c.y + c.height * 0.55, c.x, c.y);
    }
    pushRect(s.well.objectId, "landmark", s.well.label, s.well.x - s.well.radius, s.well.y - s.well.radius, s.well.x + s.well.radius, s.well.y + s.well.radius);

    for (const wall of s.walls.slice(-24)) {
      if (wall.nodes.length === 0) continue;
      let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
      for (const n of wall.nodes) {
        minX = Math.min(minX, n.x - n.radius);
        minY = Math.min(minY, n.y - n.radius);
        maxX = Math.max(maxX, n.x + n.radius);
        maxY = Math.max(maxY, n.y + n.radius);
      }
      pushRect(wall.objectId, "wall", wall.label, minX, minY, maxX, maxY);
    }

    for (const p of s.paths.filter((item) => !item.isBaseline).slice(-12)) {
      if (p.nodes.length === 0) continue;
      let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
      for (const n of p.nodes) {
        minX = Math.min(minX, n.x - n.radius);
        minY = Math.min(minY, n.y - n.radius);
        maxX = Math.max(maxX, n.x + n.radius);
        maxY = Math.max(maxY, n.y + n.radius);
      }
      pushRect(p.objectId, "path", p.label, minX, minY, maxX, maxY);
    }

    for (const bed of s.flowerBeds.slice(-12)) {
      pushRect(bed.objectId, "flower", bed.label, bed.x - bed.radius, bed.y - bed.radius, bed.x + bed.radius, bed.y + bed.radius);
    }

    return out;
  }
}
