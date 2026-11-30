import Phaser from "phaser";
import type { GateRushSim, MathGate, SimEvent, SimInput } from "./sim.js";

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

export class GateRushScene extends Phaser.Scene {
  private gfx!: Phaser.GameObjects.Graphics;
  private labels: Phaser.GameObjects.Text[] = [];
  private troopers: Phaser.GameObjects.Image[] = [];
  private squadBadge!: Phaser.GameObjects.Text;
  private heroLoaded = false;
  private sceneReady = false;
  private selectedObjectId: string | null = null;
  private accumMs = 0;

  constructor(
    private readonly sim: GateRushSim,
    private readonly readInput: () => SimInput,
    private readonly onEvents: (events: SimEvent[]) => void,
    private readonly heroUrl?: string,
  ) {
    super("GateRushScene");
  }

  preload(): void {
    if (this.heroUrl) this.load.image("hero-trooper", this.heroUrl);
  }

  create(): void {
    this.gfx = this.add.graphics();
    if (this.textures.exists("hero-trooper")) this.heroLoaded = true;
    this.squadBadge = this.add
      .text(0, 0, "6", {
        fontFamily: "system-ui, sans-serif",
        fontSize: "18px",
        fontStyle: "bold",
        color: "#ffffff",
        backgroundColor: "#0e4d82",
        padding: { x: 8, y: 3 },
      })
      .setOrigin(0.5)
      .setDepth(10);
    this.cameras.main.setBackgroundColor("#102042");
    this.sceneReady = true;
  }

  isSceneReady(): boolean { return this.sceneReady; }
  isHeroTextureLoaded(): boolean { return this.heroLoaded; }
  setSelectedObjectId(id: string | null): void { this.selectedObjectId = id; }

  handleJuiceEvents(events: SimEvent[]): void {
    if (this.sim.tuning.reducedMotion || !this.cameras?.main) return;
    for (const ev of events) {
      if (ev.event === "hazard_hit") this.cameras.main.shake(140, 0.009);
    }
  }

  private worldToScreen(wx: number, wy: number): { sx: number; sy: number } {
    const cam = this.cameras.main;
    const cx = cam.width / 2;
    const baseY = cam.height * 0.76;
    const scale = this.laneScale();
    const dy = wy - this.sim.state.player.y;
    return { sx: cx + wx * scale, sy: baseY - dy * 0.85 };
  }

  private laneScale(): number {
    return Math.min(1.15, Math.max(0.75, this.cameras.main.width / 360));
  }

  private gateRect(gate: MathGate): { x: number; y: number; w: number; h: number } {
    const { sx, sy } = this.worldToScreen(gate.side === "left" ? -74 : 74, gate.y);
    const w = 300 * this.laneScale() * 0.46;
    return { x: sx - w / 2, y: sy - 22, w, h: 44 };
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
    const cx = cam.width / 2;
    const scale = this.laneScale();
    const laneW = 300 * scale;

    this.gfx.clear();
    for (const lbl of this.labels) lbl.setVisible(false);
    let lblIdx = 0;
    const putLabel = (x: number, y: number, text: string, color = "#ffffff") => {
      let node = this.labels[lblIdx++];
      if (!node) {
        node = this.add.text(x, y, text, { fontFamily: "system-ui, sans-serif", fontSize: "17px", fontStyle: "bold", color }).setOrigin(0.5).setDepth(8);
        this.labels.push(node);
      }
      node.setPosition(x, y).setText(text).setColor(color).setVisible(true);
    };

    // Neon vertical highway
    this.gfx.fillStyle(0x1b2748, 1);
    this.gfx.fillRect(cx - laneW / 2, 0, laneW, cam.height);
    this.gfx.lineStyle(3, 0x38bdf8, 0.85);
    this.gfx.lineBetween(cx - laneW / 2, 0, cx - laneW / 2, cam.height);
    this.gfx.lineBetween(cx + laneW / 2, 0, cx + laneW / 2, cam.height);
    this.gfx.lineStyle(2, 0xffe066, 0.35);
    const dashOffset = Math.floor(s.player.y * 0.85) % 44;
    for (let y = -44 + dashOffset; y < cam.height + 44; y += 44) {
      this.gfx.lineBetween(cx, y, cx, y + 20);
    }

    // Arithmetic gates
    for (const gate of s.gates) {
      if (gate.triggered) continue;
      const { x, y, w, h } = this.gateRect(gate);
      if (y + h <= 0 || y >= cam.height) continue;
      const col = gate.op === "-" ? 0xff6374 : gate.op === "*" ? 0x38bdf8 : 0x2ed573;
      this.gfx.fillStyle(col, 0.28);
      this.gfx.fillRoundedRect(x, y, w, h, 8);
      this.gfx.lineStyle(2.5, this.selectedObjectId === gate.id ? 0xffe066 : col, 0.95);
      this.gfx.strokeRoundedRect(x, y, w, h, 8);
      putLabel(x + w / 2, y + h / 2, `${gate.op}${gate.val}`, "#ffffff");
    }

    // Enemy barricades & Boss Fortress
    for (const bar of s.barricades) {
      if (bar.defeated) continue;
      const pt = this.worldToScreen(bar.x, bar.y);
      if (pt.sy < -60 || pt.sy > cam.height + 60) continue;
      const bw = (bar.isBoss ? 250 : 108) * scale;
      const bh = bar.isBoss ? 52 : 34;
      this.gfx.fillStyle(bar.isBoss ? 0xb91c1c : 0xff6374, 0.92);
      this.gfx.fillRoundedRect(pt.sx - bw / 2, pt.sy - bh / 2, bw, bh, 8);
      this.gfx.lineStyle(2, 0xffe066, bar.isBoss ? 0.9 : 0.35);
      this.gfx.strokeRoundedRect(pt.sx - bw / 2, pt.sy - bh / 2, bw, bh, 8);
      putLabel(pt.sx, pt.sy, bar.isBoss ? `BOSS ${bar.hp}` : `${bar.hp}`, "#ffffff");
    }

    // Blaster bolts
    this.gfx.fillStyle(0xffe066, 1);
    for (const b of s.bolts) {
      const pt = this.worldToScreen(b.x, b.y);
      this.gfx.fillCircle(pt.sx, pt.sy, 3.5);
    }

    // Blue squad cluster
    const pPt = this.worldToScreen(s.player.x, s.player.y);
    const shownCount = Math.min(24, s.squad);
    for (let i = shownCount; i < this.troopers.length; i++) {
      this.troopers[i]!.setVisible(false);
    }
    for (let i = 0; i < shownCount; i++) {
      const ring = Math.floor(Math.sqrt(i));
      const ang = i * 2.39996;
      const r = ring === 0 ? 0 : 7 + ring * 6.5;
      const ux = pPt.sx + Math.cos(ang) * r;
      const uy = pPt.sy + Math.sin(ang) * r * 0.72;
      if (this.heroLoaded) {
        let trooper = this.troopers[i];
        if (!trooper) {
          trooper = this.add.image(ux, uy, "hero-trooper").setDepth(9);
          trooper.setScale(20 / Math.max(trooper.width, trooper.height));
          this.troopers.push(trooper);
        }
        trooper.setPosition(ux, uy).setVisible(true);
      } else {
        this.gfx.fillStyle(0x38bdf8, 1);
        this.gfx.fillCircle(ux, uy, 6.5);
        this.gfx.fillStyle(0xbaf2ff, 1);
        this.gfx.fillCircle(ux, uy - 2, 2.5);
      }
    }
    this.squadBadge.setPosition(pPt.sx, pPt.sy - 36).setText(String(s.squad));
    if (this.selectedObjectId === "hero-squad") {
      this.gfx.lineStyle(2.5, 0xffe066, 1);
      this.gfx.strokeCircle(pPt.sx, pPt.sy, 43);
    }
  }

  projectObjects(): ProjectedObject[] {
    const cam = this.cameras?.main;
    if (!cam || cam.width <= 0 || cam.height <= 0) return [];
    const s = this.sim.state;
    const toBounds = (x: number, y: number, w: number, h: number) => {
      const left = Math.max(0, x);
      const top = Math.max(0, y);
      const right = Math.min(cam.width, x + w);
      const bottom = Math.min(cam.height, y + h);
      if (right <= left || bottom <= top) return undefined;
      return { x: left / cam.width, y: top / cam.height, w: (right - left) / cam.width, h: (bottom - top) / cam.height };
    };
    const pPt = this.worldToScreen(s.player.x, s.player.y);
    const squadBounds = toBounds(pPt.sx - 43, pPt.sy - 34, 86, 68);
    const parentId = "scene-root";
    const sceneRoot: ProjectedObject = {
      sceneId: s.sceneId, objectId: parentId, kind: "scene", label: "Gate Rush",
      worldPos: { x: 0, y: 0 }, visible: true, props: { cameraZoom: cam.zoom },
    };
    const out: ProjectedObject[] = [
      sceneRoot,
      {
        sceneId: s.sceneId,
        objectId: "hero-squad",
        label: "蓝色像素军团",
        kind: "player",
        parentId,
        worldPos: { x: s.player.x, y: s.player.y },
        visible: s.squad > 0 && Boolean(squadBounds),
        props: { squad: s.squad, boostCharge: s.boostCharge },
        ...(s.squad > 0 && squadBounds ? { screenBounds: squadBounds } : {}),
      },
    ];
    for (const gate of s.gates) {
      if (gate.triggered) continue;
      const { x, y, w, h } = this.gateRect(gate);
      const screenBounds = toBounds(x, y, w, h);
      if (out.length >= 128) break;
      out.push({
        sceneId: s.sceneId,
        objectId: gate.id,
        label: `算术门 ${gate.op}${gate.val}`,
        kind: gate.op === "-" ? "hazard" : "prop",
        parentId,
        worldPos: { x: gate.side === "left" ? -74 : 74, y: gate.y },
        visible: Boolean(screenBounds),
        props: { side: gate.side, operation: gate.op, value: gate.val },
        ...(screenBounds ? { screenBounds } : {}),
      });
    }
    for (const bar of s.barricades) {
      if (out.length >= 128) break;
      if (bar.defeated) continue;
      const pt = this.worldToScreen(bar.x, bar.y);
      const w = (bar.isBoss ? 250 : 108) * this.laneScale();
      const h = bar.isBoss ? 52 : 34;
      const b = toBounds(pt.sx - w / 2, pt.sy - h / 2, w, h);
      out.push({
        sceneId: s.sceneId, objectId: bar.id, parentId,
        label: bar.isBoss ? "终点 Boss 要塞" : "敌方路障", kind: bar.isBoss ? "goal" : "hazard",
        worldPos: { x: bar.x, y: bar.y }, visible: Boolean(b),
        props: { hp: bar.hp, maxHp: bar.maxHp, boss: bar.isBoss },
        ...(b ? { screenBounds: b } : {}),
      });
    }
    return out;
  }
}
