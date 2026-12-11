import type Phaser from "phaser";

export type HeroPoseKey =
  | "idle-0" | "idle-1" | "idle-2" | "idle-3"
  | "run-0" | "run-1" | "run-2" | "run-3" | "run-4" | "run-5" | "run-6" | "run-7"
  | "jump-0" | "jump-1"
  | "fall-0" | "fall-1"
  | "flip-0" | "flip-1" | "flip-2" | "flip-3"
  | "wall-0" | "wall-1"
  | "dash-0" | "dash-1"
  | "land-0";

export const HERO_FRAME_W = 68;
export const HERO_FRAME_H = 74;

interface PixelCanvas {
  canvas: HTMLCanvasElement;
  ctx: CanvasRenderingContext2D;
  scale: number;
  px(x: number, y: number, color: string, w?: number, h?: number): void;
  rect(x: number, y: number, w: number, h: number, color: string): void;
  circle(cx: number, cy: number, r: number, color: string): void;
  outline(color: string): void;
}

function makePixelCanvas(logicalW: number, logicalH: number, scale = 2): PixelCanvas | null {
  if (typeof document === "undefined") return null;
  const canvas = document.createElement("canvas");
  canvas.width = logicalW * scale;
  canvas.height = logicalH * scale;
  const ctx = canvas.getContext("2d");
  if (!ctx) return null;
  ctx.imageSmoothingEnabled = false;

  const mask = new Uint8Array(logicalW * logicalH);

  const setLogical = (lx: number, ly: number, color: string) => {
    const ix = Math.round(lx);
    const iy = Math.round(ly);
    if (ix < 0 || iy < 0 || ix >= logicalW || iy >= logicalH) return;
    ctx.fillStyle = color;
    ctx.fillRect(ix * scale, iy * scale, scale, scale);
    mask[iy * logicalW + ix] = 1;
  };

  return {
    canvas,
    ctx,
    scale,
    px(x: number, y: number, color: string, w = 1, h = 1) {
      const x0 = Math.round(x);
      const y0 = Math.round(y);
      const ww = Math.max(1, Math.round(w));
      const hh = Math.max(1, Math.round(h));
      ctx.fillStyle = color;
      ctx.fillRect(x0 * scale, y0 * scale, ww * scale, hh * scale);
      for (let yy = y0; yy < y0 + hh; yy++) {
        if (yy < 0 || yy >= logicalH) continue;
        for (let xx = x0; xx < x0 + ww; xx++) {
          if (xx < 0 || xx >= logicalW) continue;
          mask[yy * logicalW + xx] = 1;
        }
      }
    },
    rect(x: number, y: number, w: number, h: number, color: string) {
      this.px(x, y, color, w, h);
    },
    circle(cx: number, cy: number, r: number, color: string) {
      const r2 = r * r;
      const minX = Math.floor(cx - r);
      const maxX = Math.ceil(cx + r);
      const minY = Math.floor(cy - r);
      const maxY = Math.ceil(cy + r);
      for (let yy = minY; yy <= maxY; yy++) {
        for (let xx = minX; xx <= maxX; xx++) {
          const dx = xx - cx;
          const dy = yy - cy;
          if (dx * dx + dy * dy <= r2) setLogical(xx, yy, color);
        }
      }
    },
    outline(color: string) {
      const toOutline: Array<[number, number]> = [];
      for (let y = 0; y < logicalH; y++) {
        for (let x = 0; x < logicalW; x++) {
          if (mask[y * logicalW + x] === 1) continue;
          const hasNeighbor =
            (x > 0 && mask[y * logicalW + (x - 1)] === 1) ||
            (x + 1 < logicalW && mask[y * logicalW + (x + 1)] === 1) ||
            (y > 0 && mask[(y - 1) * logicalW + x] === 1) ||
            (y + 1 < logicalH && mask[(y + 1) * logicalW + x] === 1);
          if (hasNeighbor) toOutline.push([x, y]);
        }
      }
      ctx.fillStyle = color;
      for (const [x, y] of toOutline) {
        ctx.fillRect(x * scale, y * scale, scale, scale);
      }
    },
  };
}

function drawLimb(pc: PixelCanvas, x0: number, y0: number, x1: number, y1: number, color: string, thick = 1): void {
  const steps = Math.max(Math.abs(x1 - x0), Math.abs(y1 - y0), 1);
  for (let i = 0; i <= steps; i++) {
    const t = i / steps;
    pc.px(Math.round(x0 + (x1 - x0) * t), Math.round(y0 + (y1 - y0) * t), color, thick, thick);
  }
}

export type GhostTintStyle = "pink" | "cyan" | "teal" | "white";

const GHOST_RAMPS: Record<GhostTintStyle, {
  dark: [number, number, number];
  mid: [number, number, number];
  light: [number, number, number];
}> = {
  // Matches the warm coral-magenta inner afterimage in the approved mockup
  pink: { dark: [152, 34, 88], mid: [255, 92, 132], light: [255, 224, 232] },
  // Matches the luminous electric-cyan trailing afterimage in the approved mockup
  cyan: { dark: [16, 98, 146], mid: [62, 232, 255], light: [224, 252, 255] },
  // Cool deep-aqua far ghost
  teal: { dark: [14, 72, 118], mid: [44, 186, 236], light: [188, 244, 255] },
  // Clean hit flash
  white: { dark: [255, 255, 255], mid: [255, 255, 255], light: [255, 255, 255] },
};

/**
 * Generates luminance-mapped translucent pixel-art ghost textures directly from
 * a loaded sprite image (works identically in WebGL and Canvas2D!).
 */
function makeTintedSpriteCanvas(
  src: HTMLImageElement | HTMLCanvasElement,
  style: GhostTintStyle,
): HTMLCanvasElement | null {
  if (typeof document === "undefined") return null;
  const w = "naturalWidth" in src && src.naturalWidth ? src.naturalWidth : src.width;
  const h = "naturalHeight" in src && src.naturalHeight ? src.naturalHeight : src.height;
  if (!w || !h) return null;

  const canvas = document.createElement("canvas");
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext("2d");
  if (!ctx) return null;
  ctx.imageSmoothingEnabled = false;
  ctx.drawImage(src, 0, 0, w, h);

  const ramp = GHOST_RAMPS[style];
  const imgData = ctx.getImageData(0, 0, w, h);
  const d = imgData.data;

  for (let i = 0; i < d.length; i += 4) {
    const a = d[i + 3]!;
    if (a < 16) {
      d[i + 3] = 0;
      continue;
    }
    const lum = (0.299 * d[i]! + 0.587 * d[i + 1]! + 0.114 * d[i + 2]!) / 255;
    let r: number;
    let g: number;
    let b: number;
    if (lum < 0.5) {
      const t = lum * 2;
      r = ramp.dark[0] + (ramp.mid[0] - ramp.dark[0]) * t;
      g = ramp.dark[1] + (ramp.mid[1] - ramp.dark[1]) * t;
      b = ramp.dark[2] + (ramp.mid[2] - ramp.dark[2]) * t;
    } else {
      const t = (lum - 0.5) * 2;
      r = ramp.mid[0] + (ramp.light[0] - ramp.mid[0]) * t;
      g = ramp.mid[1] + (ramp.light[1] - ramp.mid[1]) * t;
      b = ramp.mid[2] + (ramp.light[2] - ramp.mid[2]) * t;
    }
    d[i] = Math.round(r);
    d[i + 1] = Math.round(g);
    d[i + 2] = Math.round(b);
  }
  ctx.putImageData(imgData, 0, 0);
  return canvas;
}

export function ensureRealSpriteGhostTexture(
  scene: Phaser.Scene,
  sourceKey: string,
  style: GhostTintStyle,
): string {
  const ghostKey = `px-real-ghost-${sourceKey}-${style}`;
  if (scene.textures.exists(ghostKey)) return ghostKey;
  if (!scene.textures.exists(sourceKey) || typeof document === "undefined") return sourceKey;
  const src = scene.textures.get(sourceKey).getSourceImage() as HTMLImageElement | HTMLCanvasElement | undefined;
  if (!src) return sourceKey;
  const tinted = makeTintedSpriteCanvas(src, style);
  if (!tinted) return sourceKey;
  scene.textures.addCanvas(ghostKey, tinted);
  return ghostKey;
}

/** Legacy export kept for full backwards compatibility */
export function ensureHeroGhostTexture(scene: Phaser.Scene, pose: HeroPoseKey, hexNoHash: string): string {
  const baseKey = scene.textures.exists("hero-fox-dash")
    ? "hero-fox-dash"
    : scene.textures.exists("hero-fox")
      ? "hero-fox"
      : `px-hero-${pose}`;
  const style: GhostTintStyle =
    hexNoHash.toLowerCase() === "ffffff"
      ? "white"
      : hexNoHash.toLowerCase().startsWith("ff") || hexNoHash.toLowerCase().startsWith("d9")
        ? "pink"
        : "cyan";
  return ensureRealSpriteGhostTexture(scene, baseKey, style);
}

const OUTLINE = "#16111f";

/**
 * Weathered urban red-brown brick masonry facade (matches the left rooftop in the approved mockup!).
 */
function bakeBrickFacadeTile(scene: Phaser.Scene): void {
  if (scene.textures.exists("px-roof-facade-brick")) return;
  const W = 128;
  const H = 96;
  const pc = makePixelCanvas(W, H, 2);
  if (!pc) return;

  // Deep dark mortar base
  pc.rect(0, 0, W, H, "#23171e");

  // Running-bond weathered terracotta/umber bricks
  const brickPalette = ["#4b2d34", "#58343b", "#41262d", "#653c41", "#4f3038", "#3b2229"];
  const brickH = 6;
  const brickW = 14;
  for (let row = 0; row * brickH < H; row++) {
    const y = row * brickH;
    const stagger = (row % 2) * 7;
    for (let x = -stagger; x < W; x += brickW) {
      const hash = Math.abs((row * 37 + (x + 16) * 17) % brickPalette.length);
      const col = brickPalette[hash]!;
      const bx = Math.max(0, x + 1);
      const bw = Math.min(W - bx, x + brickW - bx);
      if (bw <= 0) continue;
      pc.rect(bx, y + 1, bw, brickH - 1, col);
      // Subtle top highlight & bottom rain shadow on weathered bricks
      if (hash % 2 === 0 && bw > 3) {
        pc.rect(bx, y + 1, bw - 1, 1, "#74484d");
      }
      if (hash === 3 && bw > 4) {
        pc.px(bx + 2, y + 3, "#301b22", 2, 1);
      }
    }
  }

  // Subtle grime & rain-stain darkening band under cornice
  pc.rect(0, 0, W, 6, "rgba(18, 12, 24, 0.45)");
  pc.rect(0, 6, W, 4, "rgba(18, 12, 24, 0.22)");

  // Weathered dark iron drainpipes & wall conduits (just like mockup!)
  pc.rect(18, 0, 4, H, "#2c3140");
  pc.rect(19, 0, 1, H, "#525b70");
  pc.rect(22, 0, 1, H, "#161822");
  for (let py = 10; py < H; py += 26) {
    pc.rect(17, py, 6, 3, "#3e4659");
    pc.rect(17, py, 6, 1, "#6b7691");
  }
  // Horizontal conduit pipe mid-wall
  pc.rect(0, 56, W, 4, "#2a303e");
  pc.rect(0, 56, W, 1, "#556078");
  pc.rect(0, 60, W, 2, "rgba(12, 10, 18, 0.5)");

  // Recessed urban apartment windows (warm amber lit + dark wet glass)
  const windows: Array<{ x: number; y: number; lit: "amber" | "dim" | "dark" }> = [
    { x: 36, y: 14, lit: "amber" },
    { x: 76, y: 14, lit: "dark" },
    { x: 104, y: 14, lit: "dim" },
    { x: 36, y: 66, lit: "dark" },
    { x: 76, y: 66, lit: "amber" },
  ];

  for (const win of windows) {
    const ww = 18;
    const wh = 24;
    // Deep recessed stone frame & lintel
    pc.rect(win.x - 2, win.y - 3, ww + 4, 3, "#494d5c");
    pc.rect(win.x - 2, win.y - 3, ww + 4, 1, "#6d758a");
    pc.rect(win.x - 1, win.y, ww + 2, wh, "#17141f");
    if (win.lit === "amber") {
      pc.rect(win.x + 1, win.y + 1, ww - 2, wh - 2, "#8f4a27");
      pc.rect(win.x + 2, win.y + 2, ww - 4, wh - 6, "#d9823c");
      pc.rect(win.x + 3, win.y + 3, ww - 7, 7, "#ffcb75");
      // Crossbar mullions
      pc.rect(win.x + 1, win.y + 11, ww - 2, 2, "#241d29");
      pc.rect(win.x + 8, win.y + 1, 2, wh - 2, "#241d29");
    } else if (win.lit === "dim") {
      pc.rect(win.x + 1, win.y + 1, ww - 2, wh - 2, "#20273b");
      pc.rect(win.x + 3, win.y + 3, 5, 6, "#323d59");
      pc.rect(win.x + 1, win.y + 11, ww - 2, 2, "#151722");
      pc.rect(win.x + 8, win.y + 1, 2, wh - 2, "#151722");
    } else {
      pc.rect(win.x + 1, win.y + 1, ww - 2, wh - 2, "#1a1f30");
      // Diagonal wet glass reflection glint
      pc.px(win.x + 3, win.y + 4, "#384666", 3, 1);
      pc.px(win.x + 4, win.y + 5, "#384666", 3, 1);
      pc.rect(win.x + 1, win.y + 11, ww - 2, 2, "#121420");
      pc.rect(win.x + 8, win.y + 1, 2, wh - 2, "#121420");
    }
    // Weathered window sill
    pc.rect(win.x - 2, win.y + wh, ww + 4, 2, "#545b6e");
    pc.rect(win.x - 2, win.y + wh + 2, ww + 4, 2, "rgba(12, 10, 18, 0.55)");
  }

  scene.textures.addCanvas("px-roof-facade-brick", pc.canvas);
}

/**
 * Weathered cool slate-concrete & steel industrial building facade (matches the right rooftop in the approved mockup!).
 */
function bakeSlateFacadeTile(scene: Phaser.Scene): void {
  if (scene.textures.exists("px-roof-facade-slate")) return;
  const W = 128;
  const H = 96;
  const pc = makePixelCanvas(W, H, 2);
  if (!pc) return;

  // Weathered cool urban slate concrete base
  pc.rect(0, 0, W, H, "#303647");

  // Concrete panel blocks & subtle weathering variation
  for (let y = 0; y < H; y += 16) {
    pc.rect(0, y, W, 1, "#202433");
    pc.rect(0, y + 1, W, 1, "#3f475c");
  }
  for (let x = 0; x < W; x += 32) {
    pc.rect(x, 0, 1, H, "#202433");
    pc.rect(x + 1, 0, 1, H, "#3d4559");
  }

  // Subtle rust stains & rain water streaks dripping down concrete
  const stains = [
    { x: 10, y: 2, w: 4, h: 14, col: "#4a3335" },
    { x: 54, y: 0, w: 6, h: 18, col: "#4c3536" },
    { x: 96, y: 4, w: 5, h: 12, col: "#3d2f38" },
    { x: 24, y: 34, w: 8, h: 4, col: "#272c3b" },
    { x: 84, y: 50, w: 10, h: 5, col: "#262b3a" },
  ];
  for (const st of stains) {
    pc.rect(st.x, st.y, st.w, st.h, st.col);
  }

  // Twin vertical rusted steel conduits (like right rooftop in mockup)
  pc.rect(94, 0, 3, H, "#252938");
  pc.rect(95, 0, 1, H, "#556078");
  pc.rect(101, 0, 3, H, "#252938");
  pc.rect(102, 0, 1, H, "#4e586e");
  for (let py = 12; py < H; py += 24) {
    pc.rect(93, py, 12, 2, "#464f66");
  }

  // Dark upper architectural cornice frieze & windows
  const bays: Array<{ x: number; y: number; kind: "warm" | "cool" | "vent" | "dark" }> = [
    { x: 10, y: 12, kind: "dark" },
    { x: 42, y: 12, kind: "warm" },
    { x: 70, y: 12, kind: "vent" },
    { x: 10, y: 56, kind: "warm" },
    { x: 42, y: 56, kind: "cool" },
    { x: 70, y: 56, kind: "dark" },
  ];

  for (const bay of bays) {
    if (bay.kind === "vent") {
      pc.rect(bay.x, bay.y + 4, 18, 16, "#191d2b");
      pc.rect(bay.x + 1, bay.y + 5, 16, 14, "#363e52");
      for (let ly = bay.y + 7; ly < bay.y + 18; ly += 3) {
        pc.rect(bay.x + 2, ly, 14, 1, "#1b2030");
      }
      continue;
    }
    pc.rect(bay.x - 1, bay.y - 1, 20, 26, "#171a26");
    pc.rect(bay.x, bay.y, 18, 24, "#40485e");
    if (bay.kind === "warm") {
      pc.rect(bay.x + 2, bay.y + 2, 14, 20, "#915332");
      pc.rect(bay.x + 2, bay.y + 2, 14, 10, "#d98b48");
      pc.rect(bay.x + 3, bay.y + 3, 5, 5, "#ffd085");
    } else if (bay.kind === "cool") {
      pc.rect(bay.x + 2, bay.y + 2, 14, 20, "#1d465e");
      pc.rect(bay.x + 2, bay.y + 2, 14, 8, "#348aa8");
      pc.rect(bay.x + 3, bay.y + 3, 5, 4, "#9ef2ff");
    } else {
      pc.rect(bay.x + 2, bay.y + 2, 14, 20, "#1c2233");
      pc.px(bay.x + 4, bay.y + 5, "#33415e", 4, 2);
    }
    // Window mullion & wet sill
    pc.rect(bay.x + 2, bay.y + 11, 14, 2, "#212636");
    pc.rect(bay.x - 1, bay.y + 24, 20, 2, "#58627a");
  }

  scene.textures.addCanvas("px-roof-facade-slate", pc.canvas);
  // Keep legacy key alias pointing to brick facade
  if (!scene.textures.exists("px-roof-facade")) {
    scene.textures.addCanvas("px-roof-facade", scene.textures.get("px-roof-facade-brick").getSourceImage() as HTMLCanvasElement);
  }
}

function bakeRooftopProps(scene: Phaser.Scene): void {
  // 1. Weathered Urban Water Tower (matching mockup mid-right roof)
  if (!scene.textures.exists("px-water-tower")) {
    const pc = makePixelCanvas(30, 40, 2);
    if (pc) {
      // Steel legs & cross bracing
      pc.rect(6, 24, 2, 16, "#2c3245");
      pc.rect(22, 24, 2, 16, "#2c3245");
      pc.rect(14, 24, 2, 16, "#1f2433");
      drawLimb(pc, 7, 25, 22, 37, "#3f4861", 1);
      drawLimb(pc, 22, 25, 7, 37, "#3f4861", 1);
      // Platform deck
      pc.rect(3, 22, 24, 3, "#49526b");
      pc.rect(3, 22, 24, 1, "#6b7796");
      // Cylindrical weathered slate/wood tank
      pc.rect(5, 9, 20, 13, "#3c3b4f");
      pc.rect(7, 9, 6, 13, "#52526b");
      pc.rect(19, 9, 6, 13, "#2a2a3b");
      // Vertical timber staves
      for (let sx = 8; sx < 23; sx += 3) {
        pc.rect(sx, 9, 1, 13, "rgba(18, 18, 30, 0.45)");
      }
      // Rust/iron hoop bands
      pc.rect(5, 12, 20, 1, "#6b5553");
      pc.rect(5, 18, 20, 1, "#6b5553");
      // Conical metal cap
      for (let i = 0; i < 6; i++) {
        pc.rect(3 + i * 2, 8 - i, 24 - i * 4, 1, i % 2 === 0 ? "#485069" : "#616b8a");
      }
      pc.px(14, 1, "#ff5c7a", 2, 2);
      pc.outline(OUTLINE);
      scene.textures.addCanvas("px-water-tower", pc.canvas);
    }
  }

  // 2. Detailed Weathered Industrial AC Condenser Unit (matching left & right rooftops in mockup!)
  if (!scene.textures.exists("px-ac-unit")) {
    const pc = makePixelCanvas(22, 16, 2);
    if (pc) {
      // Main galvanized grey housing + wet top ledge
      pc.rect(1, 2, 20, 13, "#505869");
      pc.rect(1, 2, 20, 2, "#7d889e");
      pc.rect(2, 4, 18, 10, "#414857");
      // Subtle rust flecks near base
      pc.px(2, 12, "#6b453c", 3, 2);
      pc.px(16, 13, "#6b453c", 3, 1);
      // Circular dark recessed fan shroud + cross grille
      pc.circle(7, 9, 4.3, "#1b1f2b");
      pc.circle(7, 9, 3.2, "#2b3242");
      pc.rect(4, 9, 7, 1, "#4e576b");
      pc.rect(7, 6, 1, 7, "#4e576b");
      pc.px(6, 8, "#6e7a94", 2, 2);
      // Right-hand side louver vents + service panel
      pc.rect(14, 5, 5, 1, "#202533");
      pc.rect(14, 7, 5, 1, "#202533");
      pc.rect(14, 9, 5, 1, "#202533");
      pc.rect(14, 11, 5, 1, "#202533");
      // Mounting feet
      pc.rect(3, 14, 3, 1, "#282d3b");
      pc.rect(16, 14, 3, 1, "#282d3b");
      pc.outline(OUTLINE);
      scene.textures.addCanvas("px-ac-unit", pc.canvas);
    }
  }

  // 3. Rooftop Whirlybird Turbine Steam Vent (exact match to the ribbed turbine vents in mockup!)
  if (!scene.textures.exists("px-steam-vent")) {
    const pc = makePixelCanvas(16, 18, 2);
    if (pc) {
      // Flanged base collar
      pc.rect(2, 14, 12, 3, "#495163");
      pc.rect(3, 13, 10, 2, "#6c768c");
      // Neck stack
      pc.rect(4, 10, 8, 4, "#3b4252");
      pc.rect(5, 10, 3, 4, "#5d667d");
      // Ribbed dome turbine head
      pc.rect(3, 4, 10, 6, "#555f75");
      pc.rect(4, 2, 8, 2, "#7d88a1");
      pc.rect(6, 1, 4, 1, "#9aa6bf");
      // Vertical turbine vane louvers
      pc.rect(4, 4, 1, 6, "#232836");
      pc.rect(7, 4, 1, 6, "#232836");
      pc.rect(10, 4, 1, 6, "#232836");
      pc.rect(5, 4, 1, 5, "#8b97b0");
      pc.rect(8, 4, 1, 5, "#8b97b0");
      pc.outline(OUTLINE);
      scene.textures.addCanvas("px-steam-vent", pc.canvas);
    }
  }

  // 4. Sleek Vertical Hanging Cyber Neon Signs (matching mockup's glowing cyan & magenta glass tube signs!)
  const signThemes: Array<{ key: string; core: string; hi: string; glow: string }> = [
    { key: "cyan", core: "#38f2ff", hi: "#e6ffff", glow: "rgba(56, 242, 255, 0.24)" },
    { key: "magenta", core: "#ff4ca8", hi: "#ffe0f2", glow: "rgba(255, 76, 168, 0.24)" },
    { key: "amber", core: "#ffc44d", hi: "#fff6d6", glow: "rgba(255, 196, 77, 0.24)" },
    { key: "gold", core: "#ffd859", hi: "#fffbe0", glow: "rgba(255, 216, 89, 0.24)" },
  ];
  for (const t of signThemes) {
    const texKey = `px-billboard-${t.key}`;
    if (scene.textures.exists(texKey)) continue;
    const pc = makePixelCanvas(15, 32, 2);
    if (!pc) continue;
    // Fine steel mounting post
    pc.rect(6, 26, 2, 6, "#3b4357");
    // Soft luminous outer neon halo
    pc.rect(1, 1, 13, 26, t.glow);
    // Dark recessed glass casing + glowing rim
    pc.rect(2, 2, 11, 24, "#151a2e");
    pc.rect(2, 2, 11, 1, t.core);
    pc.rect(2, 25, 11, 1, t.core);
    pc.rect(2, 2, 1, 24, t.core);
    pc.rect(12, 2, 1, 24, t.core);
    // Fine luminous katakana-inspired vertical pixel strokes
    pc.rect(5, 5, 5, 1, t.hi);
    pc.rect(7, 5, 1, 3, t.core);
    pc.px(5, 7, t.core, 1, 1);
    pc.rect(5, 10, 5, 1, t.core);
    pc.rect(5, 11, 1, 3, t.hi);
    pc.rect(9, 11, 1, 3, t.core);
    pc.rect(5, 13, 5, 1, t.core);
    pc.rect(5, 16, 5, 1, t.hi);
    pc.rect(7, 17, 1, 3, t.core);
    pc.rect(5, 21, 5, 1, t.hi);
    pc.px(9, 22, t.core, 1, 1);
    pc.outline(OUTLINE);
    scene.textures.addCanvas(texKey, pc.canvas);
  }

  // 5. Sleek Minimal Checkpoint Beacon (off / on)
  for (const active of [false, true]) {
    const texKey = active ? "px-cp-on" : "px-cp-off";
    if (scene.textures.exists(texKey)) continue;
    const pc = makePixelCanvas(14, 28, 2);
    if (!pc) continue;
    pc.rect(4, 24, 6, 3, "#434c63");
    pc.rect(6, 9, 2, 15, "#5c6782");
    pc.rect(5, 7, 4, 3, "#2c3345");
    const cCore = active ? "#38f2ff" : "#735840";
    const cHi = active ? "#e0ffff" : "#f0b968";
    pc.px(6, 2, cHi, 2, 2);
    pc.px(5, 3, cCore, 4, 3);
    pc.px(6, 6, cCore, 2, 1);
    pc.px(6, 14, active ? "#3cffb5" : "#ff5a7e", 2, 2);
    pc.outline(OUTLINE);
    scene.textures.addCanvas(texKey, pc.canvas);
  }
}

/**
 * Handcrafted chunky 5-pointed golden pixel-art stars (exact match to mockup's golden stars!).
 */
function bakeStarCollectibles(scene: Phaser.Scene): void {
  // 15x15 logical 5-pointed star bitmap ('.' transparent, 'o' outline, 's' shadow, 'g' gold, 'h' highlight, 'w' white core)
  const STAR_BASE = [
    ".......o.......",
    "......oho......",
    "......hgh......",
    ".....ohgho.....",
    ".oooohggghoooo.",
    "ohhhgggggggsgso",
    ".ohwwggggggsso.",
    "..ohwgggggsso..",
    "...ogggggsso...",
    "...ogggggsso...",
    "..ogggsoggsso..",
    "..ogsso.ogsso..",
    ".ogsso...ogsso.",
    ".oooo.....oooo.",
    "...............",
  ];

  const scalesX = [1.0, 0.96, 0.88, 0.80, 0.88, 0.96];
  for (const bonus of [false, true]) {
    for (let f = 0; f < 6; f++) {
      const texKey = bonus ? `px-coin-bonus-${f}` : `px-coin-${f}`;
      if (scene.textures.exists(texKey)) continue;
      const pc = makePixelCanvas(17, 17, 2);
      if (!pc) continue;

      const sx = scalesX[f]!;
      const colOutline = "#28141c";
      const colShadow = bonus ? "#d93b78" : "#df7e1e";
      const colGold = bonus ? "#ffbe4f" : "#ffd84a";
      const colHi = bonus ? "#fff0b8" : "#fff5a8";
      const colWhite = "#ffffff";

      for (let y = 0; y < STAR_BASE.length; y++) {
        const row = STAR_BASE[y]!;
        for (let x = 0; x < row.length; x++) {
          const ch = row[x]!;
          if (ch === ".") continue;
          const mappedX = Math.round(8 + (x - 7) * sx);
          const mappedY = y + 1;
          const c =
            ch === "o"
              ? colOutline
              : ch === "s"
                ? colShadow
                : ch === "g"
                  ? colGold
                  : ch === "h"
                    ? colHi
                    : colWhite;
          pc.px(mappedX, mappedY, c, 1, 1);
        }
      }
      // Subtle twinkling sparkle pixel alternating on corners
      if (f === 0 || f === 1) {
        pc.px(2, 2, colWhite, 1, 1);
        pc.px(14, 13, colHi, 1, 1);
      } else if (f === 3 || f === 4) {
        pc.px(14, 2, colWhite, 1, 1);
        pc.px(2, 13, colHi, 1, 1);
      }
      scene.textures.addCanvas(texKey, pc.canvas);
    }
  }
}

export function bakeAllPixelDashTextures(scene: Phaser.Scene): boolean {
  if (typeof document === "undefined" || !scene?.textures) return false;
  bakeBrickFacadeTile(scene);
  bakeSlateFacadeTile(scene);
  bakeRooftopProps(scene);
  bakeStarCollectibles(scene);

  // Pre-warm luminance-mapped translucent dash ghost textures from real hero sprites!
  if (scene.textures.exists("hero-fox-dash")) {
    ensureRealSpriteGhostTexture(scene, "hero-fox-dash", "pink");
    ensureRealSpriteGhostTexture(scene, "hero-fox-dash", "cyan");
    ensureRealSpriteGhostTexture(scene, "hero-fox-dash", "teal");
    ensureRealSpriteGhostTexture(scene, "hero-fox-dash", "white");
  }
  if (scene.textures.exists("hero-fox")) {
    ensureRealSpriteGhostTexture(scene, "hero-fox", "white");
    ensureRealSpriteGhostTexture(scene, "hero-fox", "pink");
    ensureRealSpriteGhostTexture(scene, "hero-fox", "cyan");
  }
  if (scene.textures.exists("dash-crystal")) {
    ensureRealSpriteGhostTexture(scene, "dash-crystal", "cyan");
  }
  return true;
}
