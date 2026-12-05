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

    const laneLeft = cx - laneW / 2;
    const laneRight = cx + laneW / 2;
    const scrollY = s.player.y * 0.85;
    const pulse = this.sim.tuning.reducedMotion ? 0 : Math.sin(s.tick * 0.14);

    // 1. Multi-band cyber-horizon sky gradient (full viewport, desktop flanks + mobile edges)
    const skyColors = [
      0x081028, 0x0e1a3d, 0x152554, 0x1e316b,
      0x2c3778, 0x3e3980, 0x4e3c7d, 0x3b3573,
      0x273163, 0x1b2954, 0x122044, 0x0b1633,
    ] as const;
    const bandH = Math.ceil(cam.height / skyColors.length) + 1;
    for (let i = 0; i < skyColors.length; i++) {
      this.gfx.fillStyle(skyColors[i]!, 1);
      this.gfx.fillRect(0, Math.floor((cam.height / skyColors.length) * i), cam.width, bandH);
    }

    // Distant aurora / neon horizon washes & starlight nodes (0.16x parallax)
    const auroraSpan = 280;
    const auroraOff = ((s.player.y * 0.16) % auroraSpan + auroraSpan) % auroraSpan;
    for (let ay = -auroraSpan + auroraOff; ay <= cam.height + auroraSpan; ay += auroraSpan) {
      this.gfx.fillStyle(0x38bdf8, 0.14);
      this.gfx.fillEllipse(cam.width * 0.16, ay + 40, Math.max(180, cam.width * 0.28), 110);
      this.gfx.fillStyle(0x8b5cf6, 0.16);
      this.gfx.fillEllipse(cam.width * 0.84, ay + 120, Math.max(180, cam.width * 0.28), 120);
      this.gfx.fillStyle(0x2ed573, 0.11);
      this.gfx.fillEllipse(cam.width * 0.24, ay + 200, Math.max(150, cam.width * 0.22), 95);
      this.gfx.fillStyle(0xff6374, 0.12);
      this.gfx.fillEllipse(cam.width * 0.78, ay + 235, Math.max(150, cam.width * 0.22), 95);
      this.gfx.fillStyle(0xffe066, 0.08);
      this.gfx.fillEllipse(cx, ay + 150, laneW * 1.45, 90);
    }

    const starSpan = 140;
    const starOff = ((s.player.y * 0.24) % starSpan + starSpan) % starSpan;
    for (let sy = -starSpan + starOff; sy <= cam.height + starSpan; sy += starSpan) {
      for (let sx = 28; sx < cam.width; sx += 116) {
        if (sx > laneLeft - 14 && sx < laneRight + 14) continue;
        this.gfx.fillStyle(0xbae6fd, 0.68);
        this.gfx.fillCircle(sx, sy + 24, 2.2);
        this.gfx.fillStyle(0xffe066, 0.62);
        this.gfx.fillCircle(sx + 52, sy + 82, 1.9);
      }
    }

    // 2. Cyber-metropolis skyline & scrolling highway flanks (fills wide desktop wings with depth & motion)
    const flankW = laneLeft;
    if (flankW > 20) {
      // Far skyline blocks & glowing transit billboards (0.42x parallax)
      const citySpan = 168;
      const cityOff = ((s.player.y * 0.42) % citySpan + citySpan) % citySpan;
      const accentPalette = [0x38bdf8, 0xffe066, 0x2ed573, 0xff6374, 0xa78bfa] as const;
      let blockIdx = Math.floor((s.player.y * 0.42) / citySpan);
      for (let by = -citySpan + cityOff; by <= cam.height + citySpan; by += citySpan) {
        const accentA = accentPalette[((blockIdx % accentPalette.length) + accentPalette.length) % accentPalette.length]!;
        const accentB = accentPalette[(((blockIdx + 2) % accentPalette.length) + accentPalette.length) % accentPalette.length]!;
        blockIdx -= 1;

        for (const side of [-1, 1] as const) {
          const outerStart = side < 0 ? 18 : laneRight + 32;
          const usableW = Math.max(24, flankW - 50);
          const colA = side < 0 ? outerStart : laneRight + 34;
          const towerW = Math.min(118, usableW * 0.44);
          const tower2X = side < 0 ? laneLeft - 36 - towerW : cam.width - 18 - towerW;

          // Outer skyline tower
          this.gfx.fillStyle(0x132042, 0.92);
          this.gfx.fillRoundedRect(colA, by + 12, towerW, 128, 8);
          this.gfx.fillStyle(0x1f3366, 0.9);
          this.gfx.fillRect(colA + 8, by + 22, towerW - 16, 22);
          this.gfx.fillStyle(accentA, 0.78);
          this.gfx.fillRect(colA + 8, by + 20, towerW - 16, 6);
          this.gfx.fillStyle(0xe0f2fe, 0.6);
          this.gfx.fillRect(colA + 14, by + 56, Math.max(12, towerW * 0.32), 10);
          this.gfx.fillStyle(accentB, 0.7);
          this.gfx.fillRect(colA + 14, by + 76, Math.max(16, towerW * 0.56), 10);
          this.gfx.fillStyle(0xffe066, 0.62);
          this.gfx.fillRect(colA + 14, by + 98, Math.max(12, towerW * 0.4), 9);

          // Inner highway-side transit terrace (when flank is wide enough)
          if (usableW > 130) {
            this.gfx.fillStyle(0x182952, 0.94);
            this.gfx.fillRoundedRect(tower2X, by + 44, towerW, 108, 8);
            this.gfx.lineStyle(2, accentB, 0.65);
            this.gfx.strokeRoundedRect(tower2X, by + 44, towerW, 108, 8);
            this.gfx.fillStyle(accentB, 0.82);
            this.gfx.fillRect(tower2X + 10, by + 54, towerW - 20, 12);
            this.gfx.fillStyle(0xfff3c4, 0.72);
            this.gfx.fillRect(tower2X + 12, by + 78, Math.max(12, towerW * 0.34), 12);
            this.gfx.fillStyle(accentA, 0.72);
            this.gfx.fillRect(tower2X + towerW * 0.52, by + 78, Math.max(12, towerW * 0.34), 12);
            this.gfx.fillStyle(0x2ed573, 0.65);
            this.gfx.fillRect(tower2X + 12, by + 104, towerW - 24, 9);
          }
        }
      }

      // Mid-layer flank energy rails & structural bridge trusses (0.72x parallax)
      const trussSpan = 104;
      const trussOff = ((s.player.y * 0.72) % trussSpan + trussSpan) % trussSpan;
      this.gfx.lineStyle(2, 0x38bdf8, 0.34);
      this.gfx.lineBetween(laneLeft - 24, 0, laneLeft - 24, cam.height);
      this.gfx.lineBetween(laneRight + 24, 0, laneRight + 24, cam.height);
      for (let ty = -trussSpan + trussOff; ty <= cam.height + trussSpan; ty += trussSpan) {
        this.gfx.lineStyle(3, 0x38bdf8, 0.42);
        this.gfx.lineBetween(Math.max(0, laneLeft - 110), ty + 24, laneLeft - 6, ty);
        this.gfx.lineBetween(laneRight + 6, ty, Math.min(cam.width, laneRight + 110), ty + 24);
        this.gfx.fillStyle(0xffe066, 0.82);
        this.gfx.fillRoundedRect(laneLeft - 36, ty - 6, 18, 12, 3);
        this.gfx.fillRoundedRect(laneRight + 18, ty - 6, 18, 12, 3);
        this.gfx.fillStyle(0x2ed573, 0.78);
        this.gfx.fillCircle(laneLeft - 56, ty + 14, 5.5);
        this.gfx.fillCircle(laneRight + 56, ty + 14, 5.5);
      }
    }

    // 3. Layered Neon Vertical Highway Deck
    // Under-bridge outer cyan aura
    this.gfx.fillStyle(0x0ea5e9, 0.2);
    this.gfx.fillRect(laneLeft - 10, 0, laneW + 20, cam.height);
    // Main asphalt-slate deck + twin lane strips
    this.gfx.fillStyle(0x13203d, 1);
    this.gfx.fillRect(laneLeft, 0, laneW, cam.height);
    const halfTrackW = laneW * 0.43;
    this.gfx.fillStyle(0x1d2e57, 1);
    this.gfx.fillRect(laneLeft + laneW * 0.04, 0, halfTrackW, cam.height);
    this.gfx.fillRect(cx + laneW * 0.03, 0, halfTrackW, cam.height);

    // Scrolling deck expansion seams & luminous speed chevrons (0.85x road speed)
    const seamSpan = 88;
    const seamOff = ((scrollY % seamSpan) + seamSpan) % seamSpan;
    const boostActive = s.boostTicksLeft > 0;
    for (let y = -seamSpan + seamOff; y <= cam.height + seamSpan; y += seamSpan) {
      this.gfx.fillStyle(0x294178, 0.52);
      this.gfx.fillRect(laneLeft + 6, y, laneW - 12, 4);
      // Forward neon speed chevrons on both left & right lanes
      const chevCol = boostActive ? 0xffe066 : 0x38bdf8;
      const chevAlpha = boostActive ? 0.58 : 0.34;
      this.gfx.lineStyle(3, chevCol, chevAlpha);
      for (const lx of [cx - laneW * 0.25, cx + laneW * 0.25]) {
        this.gfx.lineBetween(lx - 18, y + 36, lx, y + 22);
        this.gfx.lineBetween(lx, y + 22, lx + 18, y + 36);
      }
      // Guardrail beacon studs
      this.gfx.fillStyle(0xffe066, 0.85);
      this.gfx.fillCircle(laneLeft, y + 18, 3.6);
      this.gfx.fillCircle(laneRight, y + 18, 3.6);
    }

    // Multi-layered neon side guardrails
    this.gfx.lineStyle(8, 0x0ea5e9, 0.26);
    this.gfx.lineBetween(laneLeft, 0, laneLeft, cam.height);
    this.gfx.lineBetween(laneRight, 0, laneRight, cam.height);
    this.gfx.lineStyle(3.2, 0x38bdf8, 0.95);
    this.gfx.lineBetween(laneLeft, 0, laneLeft, cam.height);
    this.gfx.lineBetween(laneRight, 0, laneRight, cam.height);
    this.gfx.lineStyle(1.2, 0xe0f2fe, 0.82);
    this.gfx.lineBetween(laneLeft, 0, laneLeft, cam.height);
    this.gfx.lineBetween(laneRight, 0, laneRight, cam.height);

    // Center golden lane divider dashes
    const dashOffset = ((Math.floor(scrollY) % 44) + 44) % 44;
    for (let y = -44 + dashOffset; y < cam.height + 44; y += 44) {
      this.gfx.lineStyle(5, 0xffe066, 0.18);
      this.gfx.lineBetween(cx, y, cx, y + 22);
      this.gfx.lineStyle(2.2, 0xffe066, 0.72);
      this.gfx.lineBetween(cx, y, cx, y + 22);
    }

    // 4. Arithmetic gates with hologram emitter pillars & layered energy panels
    for (const gate of s.gates) {
      if (gate.triggered) continue;
      const { x, y, w, h } = this.gateRect(gate);
      if (y + h <= 0 || y >= cam.height) continue;
      const col = gate.op === "-" ? 0xff6374 : gate.op === "*" ? 0x38bdf8 : 0x2ed573;
      const glowCol = gate.op === "-" ? 0xffa6b0 : gate.op === "*" ? 0xbae6fd : 0xa7f3d0;
      this.gfx.fillStyle(col, 0.34);
      this.gfx.fillRoundedRect(x, y, w, h, 8);
      this.gfx.fillStyle(glowCol, 0.18);
      this.gfx.fillRoundedRect(x + 4, y + 4, w - 8, h * 0.42, 5);
      this.gfx.fillStyle(col, 0.9);
      this.gfx.fillRect(x + 6, y, w - 12, 4);
      this.gfx.fillRect(x + 6, y + h - 4, w - 12, 4);
      // Left & right emitter posts
      this.gfx.fillStyle(0x334155, 1);
      this.gfx.fillRoundedRect(x - 4, y - 3, 8, h + 6, 3);
      this.gfx.fillRoundedRect(x + w - 4, y - 3, 8, h + 6, 3);
      this.gfx.fillStyle(glowCol, 0.95);
      this.gfx.fillCircle(x, y + 3, 3.2);
      this.gfx.fillCircle(x + w, y + 3, 3.2);
      this.gfx.lineStyle(2.5, this.selectedObjectId === gate.id ? 0xffe066 : col, 0.98);
      this.gfx.strokeRoundedRect(x, y, w, h, 8);
      putLabel(x + w / 2, y + h / 2, `${gate.op}${gate.val}`, "#ffffff");
    }

    // 5. Enemy barricades & Boss Fortress with armor plating + HP bar
    for (const bar of s.barricades) {
      if (bar.defeated) continue;
      const pt = this.worldToScreen(bar.x, bar.y);
      if (pt.sy < -60 || pt.sy > cam.height + 60) continue;
      const bw = (bar.isBoss ? 250 : 108) * scale;
      const bh = bar.isBoss ? 54 : 36;
      const bx = pt.sx - bw / 2;
      const by = pt.sy - bh / 2;
      this.gfx.fillStyle(0x091124, 0.48);
      this.gfx.fillRoundedRect(bx + 3, by + 6, bw, bh, 8);
      this.gfx.fillStyle(bar.isBoss ? 0x7f1d1d : 0x9f1239, 0.96);
      this.gfx.fillRoundedRect(bx, by, bw, bh, 8);
      this.gfx.fillStyle(bar.isBoss ? 0xdc2626 : 0xff6374, 0.92);
      this.gfx.fillRoundedRect(bx + 3, by + 3, bw - 6, bh * 0.56, 6);
      // Hazard accent trim & HP progress strip
      const hpRatio = Math.max(0, Math.min(1, bar.hp / Math.max(1, bar.maxHp)));
      this.gfx.fillStyle(0x1e293b, 0.9);
      this.gfx.fillRoundedRect(bx + 8, by + 5, bw - 16, 5, 2);
      this.gfx.fillStyle(bar.isBoss ? 0xffe066 : 0xfda4af, 0.96);
      this.gfx.fillRoundedRect(bx + 8, by + 5, (bw - 16) * hpRatio, 5, 2);
      this.gfx.lineStyle(2.2, 0xffe066, bar.isBoss ? 0.95 : 0.6);
      this.gfx.strokeRoundedRect(bx, by, bw, bh, 8);
      if (bar.isBoss) {
        this.gfx.fillStyle(0xffe066, 0.92);
        this.gfx.fillCircle(bx + 14, pt.sy, 5);
        this.gfx.fillCircle(bx + bw - 14, pt.sy, 5);
      }
      putLabel(pt.sx, pt.sy + 3, bar.isBoss ? `BOSS ${bar.hp}` : `${bar.hp}`, "#ffffff");
    }

    // 6. Blaster bolts with warm plasma trail
    for (const b of s.bolts) {
      const pt = this.worldToScreen(b.x, b.y);
      this.gfx.fillStyle(0xff9f43, 0.45);
      this.gfx.fillEllipse(pt.sx, pt.sy + 7, 7, 15);
      this.gfx.fillStyle(0xffe066, 1);
      this.gfx.fillCircle(pt.sx, pt.sy, 4);
      this.gfx.fillStyle(0xffffff, 0.95);
      this.gfx.fillCircle(pt.sx, pt.sy - 1, 1.9);
    }

    // 7. Blue squad cluster & tactical formation ring
    const pPt = this.worldToScreen(s.player.x, s.player.y);
    const ringRadius = 32 + Math.min(14, s.squad * 0.6) + pulse * 1.6;
    this.gfx.fillStyle(boostActive ? 0xffe066 : 0x38bdf8, boostActive ? 0.24 : 0.14);
    this.gfx.fillEllipse(pPt.sx, pPt.sy + 6, ringRadius * 2.1, ringRadius * 1.45);
    this.gfx.lineStyle(2.2, boostActive ? 0xffe066 : 0x7dd3fc, boostActive ? 0.92 : 0.65);
    this.gfx.strokeEllipse(pPt.sx, pPt.sy + 6, ringRadius * 2.1, ringRadius * 1.45);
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
