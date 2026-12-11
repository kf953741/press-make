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

export const HERO_FRAME_W = 56;
export const HERO_FRAME_H = 60;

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

  // Track filled logical pixels so we can generate crisp 1px pixel-art silhouettes/outlines!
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
      // Draw crisp 4-neighbor pixel outline around non-transparent pixels without covering interior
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

function makeSilhouetteCanvas(src: HTMLCanvasElement, tintHex: string): HTMLCanvasElement {
  const c = document.createElement("canvas");
  c.width = src.width;
  c.height = src.height;
  const ctx = c.getContext("2d")!;
  ctx.imageSmoothingEnabled = false;
  ctx.drawImage(src, 0, 0);
  ctx.globalCompositeOperation = "source-in";
  ctx.fillStyle = tintHex;
  ctx.fillRect(0, 0, c.width, c.height);
  ctx.globalCompositeOperation = "source-over";
  return c;
}

// Cohesive Cyber-Fox Neon Palette
const P = {
  outline: "#100b1f",
  furDark: "#c93f1d",
  furMid: "#ff6b2b",
  furLit: "#ff9b42",
  cream: "#fff0d6",
  creamShad: "#e3c5a8",
  earTip: "#241638",
  visorDark: "#0088a8",
  visorMid: "#2ef8ff",
  visorHot: "#e0ffff",
  jacketDark: "#181d38",
  jacketMid: "#28325c",
  jacketLit: "#3d4d82",
  trimCyan: "#2ef8ff",
  scarfDark: "#b81434",
  scarfMid: "#ff2e4c",
  scarfLit: "#ff6b7a",
  pantsDark: "#12152b",
  pantsMid: "#20274a",
  shoeBase: "#2b3259",
  shoeSole: "#2ef8ff",
  shoeMagenta: "#ff2e93",
};

interface HeroDrawSpec {
  headX: number;
  headY: number;
  torsoX: number;
  torsoY: number;
  leanX: number;
  earTilt: number;
  visorGlint: number;
  leftLeg: [number, number, number, number]; // [hipDx, hipDy, footX, footY]
  rightLeg: [number, number, number, number];
  frontArm: [number, number]; // hand offset from torso
  backArm: [number, number];
  tailLift: number;
  dashAura?: boolean;
  wallBrace?: boolean;
  crouch?: boolean;
}

function drawLimb(pc: PixelCanvas, x0: number, y0: number, x1: number, y1: number, color: string, thick = 2): void {
  const steps = Math.max(Math.abs(x1 - x0), Math.abs(y1 - y0), 1);
  for (let i = 0; i <= steps; i++) {
    const t = i / steps;
    const x = Math.round(x0 + (x1 - x0) * t);
    const y = Math.round(y0 + (y1 - y0) * t);
    pc.px(x, y, color, thick, thick);
  }
}

function paintCyberFoxFrame(spec: HeroDrawSpec): HTMLCanvasElement | null {
  const pc = makePixelCanvas(28, 30, 2);
  if (!pc) return null;

  const hx = spec.headX;
  const hy = spec.headY;
  const tx = spec.torsoX;
  const ty = spec.torsoY;

  // 1. Fluffy cyber-fox tail behind body (fiery orange with cream tip!)
  const tailBaseX = tx - 3;
  const tailBaseY = ty + 5 + spec.tailLift;
  pc.px(tailBaseX - 3, tailBaseY - 1, P.furDark, 4, 3);
  pc.px(tailBaseX - 5, tailBaseY - 2, P.furMid, 4, 3);
  pc.px(tailBaseX - 7, tailBaseY - 3, P.furLit, 3, 2);
  pc.px(tailBaseX - 8, tailBaseY - 3, P.cream, 2, 2);

  // 2. Back arm
  drawLimb(pc, tx + 1, ty + 2, tx + spec.backArm[0], ty + spec.backArm[1], P.jacketDark, 2);
  pc.px(tx + spec.backArm[0], ty + spec.backArm[1], P.furDark, 2, 2);

  // 3. Back leg + cyber sneaker
  const [blhx, blhy, blfx, blfy] = spec.leftLeg;
  drawLimb(pc, tx + blhx, ty + 6 + blhy, blfx, blfy - 1, P.pantsDark, 2);
  pc.px(blfx - 1, blfy - 1, P.shoeBase, 4, 2);
  pc.px(blfx - 1, blfy + 1, P.shoeMagenta, 4, 1);

  // 4. Front leg + glowing cyan sneaker
  const [flhx, flhy, flfx, flfy] = spec.rightLeg;
  drawLimb(pc, tx + flhx, ty + 6 + flhy, flfx, flfy - 1, P.pantsMid, 2);
  pc.px(flfx - 1, flfy - 1, P.jacketLit, 4, 2);
  pc.px(flfx, flfy - 1, P.cream, 1, 1);
  pc.px(flfx - 1, flfy + 1, P.shoeSole, 4, 1);

  // 5. Sleek dark tactical jacket torso with cyan zipper piping
  const torsoH = spec.crouch ? 6 : 7;
  pc.px(tx - 2, ty, P.jacketDark, 7, torsoH);
  pc.px(tx - 1, ty, P.jacketMid, 6, torsoH - 1);
  pc.px(tx + 1, ty + 1, P.jacketLit, 3, torsoH - 2);
  // Glowing cyan tech stripe down jacket front
  pc.px(tx + 3, ty + 1, P.trimCyan, 1, torsoH - 2);
  // Belt buckle
  pc.px(tx - 2, ty + torsoH - 1, P.outline, 7, 1);
  pc.px(tx + 2, ty + torsoH - 1, P.trimCyan, 2, 1);

  // 6. Iconic flame-red scarf collar (anchored where the live physics scarf connects!)
  pc.px(tx - 3, ty - 1, P.scarfDark, 9, 2);
  pc.px(tx - 2, ty - 1, P.scarfMid, 8, 2);
  pc.px(tx, ty - 1, P.scarfLit, 4, 1);
  // Short collar knot flying slightly back
  pc.px(tx - 4, ty, P.scarfMid, 2, 2);

  // 7. Fox head + pointed ears + glowing cyan visor goggles!
  // Back ear
  pc.px(hx + 1 - spec.earTilt, hy - 5, P.earTip, 2, 2);
  pc.px(hx + 1, hy - 3, P.furDark, 2, 3);
  // Front ear
  pc.px(hx + 5 - spec.earTilt, hy - 5, P.earTip, 2, 2);
  pc.px(hx + 5, hy - 3, P.furMid, 3, 3);
  pc.px(hx + 6, hy - 2, P.cream, 1, 2);

  // Head silhouette (warm sculpted orange fox head with cream muzzle & cheek tuft!)
  pc.px(hx, hy, P.furDark, 9, 7);
  pc.px(hx + 1, hy - 1, P.furMid, 8, 7);
  pc.px(hx + 2, hy - 1, P.furLit, 5, 2);
  // Cheek fluff
  pc.px(hx - 1, hy + 3, P.furMid, 2, 2);
  // Cream muzzle/jaw & cute dark nose tip
  pc.px(hx + 5, hy + 4, P.creamShad, 5, 2);
  pc.px(hx + 6, hy + 3, P.cream, 4, 2);
  pc.px(hx + 9, hy + 3, P.outline, 1, 1);

  // Glowing Cyan Cyber Visor Goggles (signature silhouette highlight!)
  pc.px(hx + 1, hy + 1, P.jacketDark, 8, 3); // goggle strap & frame
  pc.px(hx + 4, hy + 1, P.visorDark, 5, 2);
  pc.px(hx + 5, hy + 1, P.visorMid, 4, 2);
  const glintX = hx + 5 + (spec.visorGlint % 3);
  pc.px(glintX, hy + 1, P.visorHot, 2, 1);

  // 8. Front arm
  drawLimb(pc, tx + 2, ty + 2, tx + spec.frontArm[0], ty + spec.frontArm[1], P.jacketMid, 2);
  pc.px(tx + spec.frontArm[0], ty + spec.frontArm[1], P.trimCyan, 1, 1);
  pc.px(tx + spec.frontArm[0] + 1, ty + spec.frontArm[1], P.furLit, 1, 2);

  // Wall brace hand highlight
  if (spec.wallBrace) {
    pc.px(hx + 9, hy + 6, P.trimCyan, 2, 2);
  }

  // Dash speed energy chevrons
  if (spec.dashAura) {
    pc.px(tx - 7, ty + 1, P.visorMid, 4, 1);
    pc.px(tx - 6, ty + 4, P.shoeMagenta, 4, 1);
    pc.px(hx + 10, hy + 1, P.visorHot, 2, 2);
  }

  // Crisp 1-pixel dark outline around the entire sprite for 10/10 readability on every background!
  pc.outline(P.outline);
  return pc.canvas;
}

function paintFlipFrame(rotIdx: number): HTMLCanvasElement | null {
  const pc = makePixelCanvas(28, 30, 2);
  if (!pc) return null;
  const cx = 14;
  const cy = 17;
  // Compact dynamic tucked somersault spin with cyan/red kinetic ring
  pc.circle(cx, cy, 6.2, P.jacketDark);
  pc.circle(cx, cy, 5.2, P.furMid);
  pc.circle(cx, cy, 3.6, P.jacketMid);

  const angles = [0, Math.PI * 0.5, Math.PI, Math.PI * 1.5];
  const a = angles[rotIdx % 4]!;
  const vx = Math.round(cx + Math.cos(a) * 3.5);
  const vy = Math.round(cy + Math.sin(a) * 3.5);
  const sx = Math.round(cx + Math.cos(a + 2.1) * 4.5);
  const sy = Math.round(cy + Math.sin(a + 2.1) * 4.5);
  const tx = Math.round(cx + Math.cos(a - 2.0) * 5.2);
  const ty = Math.round(cy + Math.sin(a - 2.0) * 5.2);

  pc.px(vx - 1, vy - 1, P.visorMid, 3, 2);
  pc.px(vx, vy - 1, P.visorHot, 1, 1);
  pc.px(sx - 1, sy - 1, P.scarfMid, 3, 2);
  pc.px(tx - 1, ty - 1, P.cream, 2, 2);
  pc.outline(P.outline);
  return pc.canvas;
}

function bakeHeroSheet(scene: Phaser.Scene): void {
  const frames: Record<HeroPoseKey, HTMLCanvasElement | null> = {
    // 4-frame idle breathing + ear twitch + visor glint
    "idle-0": paintCyberFoxFrame({
      headX: 10, headY: 8, torsoX: 12, torsoY: 16, leanX: 0, earTilt: 0, visorGlint: 0,
      leftLeg: [0, 0, 11, 27], rightLeg: [3, 0, 16, 27], frontArm: [4, 5], backArm: [-2, 5], tailLift: 0,
    }),
    "idle-1": paintCyberFoxFrame({
      headX: 10, headY: 9, torsoX: 12, torsoY: 17, leanX: 0, earTilt: 0, visorGlint: 1,
      leftLeg: [0, 0, 11, 27], rightLeg: [3, 0, 16, 27], frontArm: [4, 5], backArm: [-2, 5], tailLift: -1,
    }),
    "idle-2": paintCyberFoxFrame({
      headX: 10, headY: 9, torsoX: 12, torsoY: 17, leanX: 0, earTilt: 1, visorGlint: 2,
      leftLeg: [0, 0, 11, 27], rightLeg: [3, 0, 16, 27], frontArm: [4, 5], backArm: [-2, 5], tailLift: -1,
    }),
    "idle-3": paintCyberFoxFrame({
      headX: 10, headY: 8, torsoX: 12, torsoY: 16, leanX: 0, earTilt: 0, visorGlint: 1,
      leftLeg: [0, 0, 11, 27], rightLeg: [3, 0, 16, 27], frontArm: [4, 5], backArm: [-2, 5], tailLift: 0,
    }),

    // Expressive 8-frame high-energy neon rooftop sprint!
    "run-0": paintCyberFoxFrame({
      headX: 12, headY: 8, torsoX: 12, torsoY: 16, leanX: 2, earTilt: 1, visorGlint: 0,
      leftLeg: [0, 0, 8, 26], rightLeg: [3, 0, 19, 26], frontArm: [-2, 5], backArm: [6, 3], tailLift: -1,
    }),
    "run-1": paintCyberFoxFrame({
      headX: 12, headY: 9, torsoX: 12, torsoY: 17, leanX: 2, earTilt: 1, visorGlint: 1,
      leftLeg: [0, 0, 10, 27], rightLeg: [3, 0, 17, 27], frontArm: [1, 5], backArm: [4, 4], tailLift: 0,
    }),
    "run-2": paintCyberFoxFrame({
      headX: 12, headY: 10, torsoX: 12, torsoY: 18, leanX: 2, earTilt: 1, visorGlint: 2,
      leftLeg: [1, 0, 13, 27], rightLeg: [2, 0, 14, 25], frontArm: [4, 4], backArm: [0, 5], tailLift: 0,
    }),
    "run-3": paintCyberFoxFrame({
      headX: 12, headY: 8, torsoX: 12, torsoY: 16, leanX: 2, earTilt: 1, visorGlint: 0,
      leftLeg: [2, 0, 16, 26], rightLeg: [1, 0, 10, 24], frontArm: [6, 3], backArm: [-3, 4], tailLift: -1,
    }),
    "run-4": paintCyberFoxFrame({
      headX: 12, headY: 7, torsoX: 12, torsoY: 15, leanX: 2, earTilt: 1, visorGlint: 1,
      leftLeg: [3, 0, 19, 25], rightLeg: [0, 0, 8, 25], frontArm: [6, 2], backArm: [-3, 5], tailLift: -2,
    }),
    "run-5": paintCyberFoxFrame({
      headX: 12, headY: 9, torsoX: 12, torsoY: 17, leanX: 2, earTilt: 1, visorGlint: 2,
      leftLeg: [3, 0, 17, 27], rightLeg: [0, 0, 10, 27], frontArm: [4, 4], backArm: [0, 5], tailLift: 0,
    }),
    "run-6": paintCyberFoxFrame({
      headX: 12, headY: 10, torsoX: 12, torsoY: 18, leanX: 2, earTilt: 1, visorGlint: 0,
      leftLeg: [2, 0, 14, 25], rightLeg: [1, 0, 13, 27], frontArm: [1, 5], backArm: [3, 4], tailLift: 0,
    }),
    "run-7": paintCyberFoxFrame({
      headX: 12, headY: 8, torsoX: 12, torsoY: 16, leanX: 2, earTilt: 1, visorGlint: 1,
      leftLeg: [1, 0, 10, 24], rightLeg: [2, 0, 16, 26], frontArm: [-2, 4], backArm: [6, 3], tailLift: -1,
    }),

    // Jump upward launch & tucked apex
    "jump-0": paintCyberFoxFrame({
      headX: 11, headY: 6, torsoX: 12, torsoY: 14, leanX: 1, earTilt: 0, visorGlint: 1,
      leftLeg: [0, 0, 10, 27], rightLeg: [3, 0, 17, 24], frontArm: [5, -1], backArm: [-2, 2], tailLift: 1,
    }),
    "jump-1": paintCyberFoxFrame({
      headX: 11, headY: 7, torsoX: 12, torsoY: 15, leanX: 1, earTilt: 1, visorGlint: 2,
      leftLeg: [0, 0, 11, 25], rightLeg: [3, 0, 17, 23], frontArm: [5, 0], backArm: [-2, 1], tailLift: 1,
    }),

    // Airborne fall
    "fall-0": paintCyberFoxFrame({
      headX: 11, headY: 8, torsoX: 12, torsoY: 16, leanX: 0, earTilt: 1, visorGlint: 0,
      leftLeg: [0, 0, 10, 26], rightLeg: [3, 0, 17, 27], frontArm: [6, 1], backArm: [-3, 0], tailLift: -2,
    }),
    "fall-1": paintCyberFoxFrame({
      headX: 11, headY: 9, torsoX: 12, torsoY: 16, leanX: 0, earTilt: 1, visorGlint: 2,
      leftLeg: [0, 0, 11, 27], rightLeg: [3, 0, 16, 26], frontArm: [6, 0], backArm: [-3, -1], tailLift: -3,
    }),

    // Midair double-jump / spring somersault flip
    "flip-0": paintFlipFrame(0),
    "flip-1": paintFlipFrame(1),
    "flip-2": paintFlipFrame(2),
    "flip-3": paintFlipFrame(3),

    // Wall slide braced against rooftop building face
    "wall-0": paintCyberFoxFrame({
      headX: 10, headY: 8, torsoX: 12, torsoY: 16, leanX: 0, earTilt: 0, visorGlint: 1,
      leftLeg: [2, 0, 16, 26], rightLeg: [3, 0, 17, 23], frontArm: [6, 0], backArm: [-2, 4], tailLift: -2, wallBrace: true,
    }),
    "wall-1": paintCyberFoxFrame({
      headX: 10, headY: 9, torsoX: 12, torsoY: 17, leanX: 0, earTilt: 1, visorGlint: 2,
      leftLeg: [2, 0, 16, 27], rightLeg: [3, 0, 17, 24], frontArm: [6, 1], backArm: [-2, 3], tailLift: -2, wallBrace: true,
    }),

    // Hyper-dynamic forward dash lunge
    "dash-0": paintCyberFoxFrame({
      headX: 14, headY: 10, torsoX: 12, torsoY: 16, leanX: 3, earTilt: 2, visorGlint: 2,
      leftLeg: [-1, 0, 5, 24], rightLeg: [1, 0, 8, 26], frontArm: [8, 2], backArm: [-4, 4], tailLift: -1, dashAura: true,
    }),
    "dash-1": paintCyberFoxFrame({
      headX: 15, headY: 10, torsoX: 13, torsoY: 16, leanX: 3, earTilt: 2, visorGlint: 1,
      leftLeg: [-1, 0, 6, 25], rightLeg: [1, 0, 9, 23], frontArm: [9, 1], backArm: [-4, 3], tailLift: -2, dashAura: true,
    }),

    // Compressed crouch landing impact
    "land-0": paintCyberFoxFrame({
      headX: 11, headY: 11, torsoX: 12, torsoY: 19, leanX: 1, earTilt: 1, visorGlint: 0,
      leftLeg: [-1, 0, 10, 27], rightLeg: [3, 0, 17, 27], frontArm: [5, 5], backArm: [-2, 5], tailLift: 0, crouch: true,
    }),
  };

  for (const [key, canvas] of Object.entries(frames)) {
    if (!canvas) continue;
    const texKey = `px-hero-${key}`;
    if (!scene.textures.exists(texKey)) {
      scene.textures.addCanvas(texKey, canvas);
    }
    const ghostKey = `px-hero-ghost-${key}-ffffff`;
    if (!scene.textures.exists(ghostKey)) {
      scene.textures.addCanvas(ghostKey, makeSilhouetteCanvas(canvas, "#ffffff"));
    }
  }
}

export function ensureHeroGhostTexture(scene: Phaser.Scene, pose: HeroPoseKey, hexNoHash: string): string {
  const ghostKey = `px-hero-ghost-${pose}-${hexNoHash}`;
  if (scene.textures.exists(ghostKey)) return ghostKey;
  const baseKey = `px-hero-${pose}`;
  if (!scene.textures.exists(baseKey) || typeof document === "undefined") return baseKey;
  const src = scene.textures.get(baseKey).getSourceImage() as HTMLCanvasElement | undefined;
  if (!src || typeof src.width !== "number") return baseKey;
  scene.textures.addCanvas(ghostKey, makeSilhouetteCanvas(src, `#${hexNoHash}`));
  return ghostKey;
}

function bakeMoonTexture(scene: Phaser.Scene): void {
  if (scene.textures.exists("px-moon")) return;
  const pc = makePixelCanvas(64, 64, 2);
  if (!pc) return;
  const cx = 32;
  const cy = 32;
  // Concentric pixel-stepped atmospheric halos
  pc.circle(cx, cy, 30, "rgba(255, 118, 172, 0.08)");
  pc.circle(cx, cy, 25, "rgba(122, 234, 255, 0.12)");
  pc.circle(cx, cy, 20, "rgba(255, 240, 210, 0.20)");
  // Crisp moon disc with crescent limb shading
  pc.circle(cx, cy, 15.5, "#f2dca8");
  pc.circle(cx - 1.2, cy - 1.2, 14.5, "#fff4d6");
  pc.circle(cx - 2.5, cy - 2.5, 11.5, "#fffdf0");
  // Subtle pixel craters
  pc.circle(cx - 5, cy - 4, 3.2, "#e5ca97");
  pc.circle(cx - 5.5, cy - 4.5, 2.2, "#edd8ac");
  pc.circle(cx + 5, cy + 4, 2.6, "#dec08a");
  pc.circle(cx + 2, cy - 7, 1.8, "#e6cb99");
  pc.circle(cx - 2, cy + 7, 2.1, "#dec08a");
  pc.px(cx + 7, cy - 2, "#d8b882", 2, 2);
  // Subtle cyan rim bounce light on lower-left from city below
  for (let y = 36; y <= 46; y++) {
    for (let x = 20; x <= 44; x++) {
      const d = Math.hypot(x - cx, y - cy);
      if (d >= 13.8 && d <= 15.6) pc.px(x, y, "rgba(96, 242, 255, 0.35)");
    }
  }
  scene.textures.addCanvas("px-moon", pc.canvas);
}

function bakeFarCityTile(scene: Phaser.Scene): void {
  if (scene.textures.exists("px-far-city")) return;
  const W = 256;
  const H = 136;
  const pc = makePixelCanvas(W, H, 2);
  if (!pc) return;

  const towers = [
    { x: 4, w: 28, h: 72, spire: true, dome: false, neon: "#2ef8ff" },
    { x: 30, w: 36, h: 98, spire: true, dome: false, neon: "#ff2e93" },
    { x: 64, w: 24, h: 64, spire: false, dome: true, neon: "#ffbe3b" },
    { x: 86, w: 42, h: 112, spire: true, dome: false, neon: "#2ef8ff" },
    { x: 126, w: 30, h: 78, spire: false, dome: false, neon: "#a855f7" },
    { x: 154, w: 38, h: 94, spire: true, dome: false, neon: "#ff2e93" },
    { x: 190, w: 26, h: 68, spire: false, dome: true, neon: "#2ef8ff" },
    { x: 214, w: 40, h: 104, spire: true, dome: false, neon: "#ff9b42" },
  ];

  // Skybridges behind main silhouettes
  pc.rect(28, H - 56, 40, 3, "#1f1d47");
  pc.rect(28, H - 54, 40, 1, "rgba(46, 248, 255, 0.45)");
  pc.rect(120, H - 64, 44, 3, "#1f1d47");
  pc.rect(120, H - 62, 44, 1, "rgba(255, 46, 147, 0.45)");

  for (let i = 0; i < towers.length; i++) {
    const t = towers[i]!;
    const top = H - t.h;
    // Main tower silhouette + atmospheric twilight rim highlight
    pc.rect(t.x, top, t.w, t.h, i % 2 === 0 ? "#18183b" : "#1f1c45");
    pc.rect(t.x, top, 2, t.h, "#2b2559"); // moonlit left edge
    // Stepped arcology crown
    pc.rect(t.x + 4, top - 6, t.w - 8, 6, "#211f4d");
    pc.rect(t.x + 4, top - 6, t.w - 8, 1, t.neon);
    if (t.spire) {
      const sx = t.x + Math.floor(t.w / 2);
      pc.rect(sx, top - 18, 1, 12, "#46407a");
      pc.px(sx, top - 19, "#ff3b5c");
    }
    if (t.dome) {
      pc.circle(t.x + t.w / 2, top, Math.floor(t.w * 0.34), "#262357");
      pc.rect(t.x + 6, top - 2, t.w - 12, 1, t.neon);
    }
    // Fine distant lit window strips
    for (let wy = top + 6; wy < H - 10; wy += 5) {
      for (let wx = t.x + 4; wx < t.x + t.w - 4; wx += 4) {
        const hash = (wx * 31 + wy * 17 + i * 13) % 19;
        if (hash < 4) {
          pc.px(wx, wy, hash === 0 ? t.neon : hash === 1 ? "#ffd580" : "#6c7ac9", 2, 2);
        }
      }
    }
  }
  scene.textures.addCanvas("px-far-city", pc.canvas);
}

function bakeMidCityTile(scene: Phaser.Scene): void {
  if (scene.textures.exists("px-mid-city")) return;
  const W = 320;
  const H = 148;
  const pc = makePixelCanvas(W, H, 2);
  if (!pc) return;

  const buildings = [
    { x: 2, w: 54, h: 102, sign: "cyan" as const, signSide: "left" as const },
    { x: 58, w: 46, h: 80, sign: "amber" as const, signSide: "top" as const },
    { x: 106, w: 62, h: 122, sign: "magenta" as const, signSide: "right" as const },
    { x: 170, w: 48, h: 88, sign: "mint" as const, signSide: "top" as const },
    { x: 220, w: 52, h: 112, sign: "cyan" as const, signSide: "left" as const },
    { x: 274, w: 44, h: 92, sign: "magenta" as const, signSide: "top" as const },
  ];

  const signColors = {
    cyan: { glow: "rgba(46, 248, 255, 0.22)", core: "#2ef8ff", hi: "#d8ffff" },
    magenta: { glow: "rgba(255, 46, 147, 0.22)", core: "#ff2e93", hi: "#ffd4ec" },
    amber: { glow: "rgba(255, 190, 59, 0.22)", core: "#ffbe3b", hi: "#fff4cc" },
    mint: { glow: "rgba(60, 255, 181, 0.22)", core: "#3cffb5", hi: "#dcfff1" },
  };

  for (let i = 0; i < buildings.length; i++) {
    const b = buildings[i]!;
    const top = H - b.h;
    const sc = signColors[b.sign];

    // Building body with depth panel shading
    pc.rect(b.x, top, b.w, b.h, i % 2 === 0 ? "#131630" : "#181a38");
    pc.rect(b.x, top, 3, b.h, "#222750");
    pc.rect(b.x + b.w - 3, top, 3, b.h, "#0d0f24");

    // Roof cornice & glowing rim strip
    pc.rect(b.x - 1, top, b.w + 2, 4, "#282e5c");
    pc.rect(b.x, top, b.w, 1, sc.core);

    // Rooftop antenna & red warning light
    const antX = b.x + Math.floor(b.w * 0.72);
    pc.rect(antX, top - 12, 1, 12, "#464d80");
    pc.px(antX, top - 13, "#ff3b5c");
    // Rooftop box / HVAC silhouette
    pc.rect(b.x + 8, top - 6, 12, 6, "#1f244a");
    pc.rect(b.x + 8, top - 6, 12, 1, "#373f75");

    // Rich pixel window grid (varied cyan, warm amber, violet, and unlit blinds)
    for (let wy = top + 10; wy < H - 8; wy += 8) {
      for (let wx = b.x + 6; wx < b.x + b.w - 8; wx += 8) {
        const h = (wx * 13 + wy * 29 + i * 7) % 13;
        pc.rect(wx, wy, 5, 5, "#0d1024");
        if (h === 0 || h === 5) {
          pc.rect(wx + 1, wy + 1, 3, 3, "#ffbe55");
          pc.px(wx + 1, wy + 1, "#fff2c6");
        } else if (h === 2) {
          pc.rect(wx + 1, wy + 1, 3, 3, "#2ef8ff");
          pc.px(wx + 1, wy + 1, "#d8ffff");
        } else if (h === 8) {
          pc.rect(wx + 1, wy + 1, 3, 3, "#ff5ca8");
        } else if (h === 4) {
          pc.rect(wx + 1, wy + 2, 3, 2, "#3a457d");
        }
      }
    }

    // Glowing Pixel Neon Signs with distinct authentic cyberpunk pixel glyphs!
    if (b.signSide === "left" || b.signSide === "right") {
      const sx = b.signSide === "left" ? b.x + 2 : b.x + b.w - 11;
      const sy = top + 14;
      pc.rect(sx - 3, sy - 3, 15, 34, sc.glow);
      pc.rect(sx, sy, 9, 28, "#0d0e22");
      pc.rect(sx, sy, 9, 1, sc.core);
      pc.rect(sx, sy + 27, 9, 1, sc.core);
      pc.rect(sx, sy, 1, 28, sc.core);
      pc.rect(sx + 8, sy, 1, 28, sc.core);
      // 4 distinct katakana/cyber-inspired pixel glyphs per vertical sign
      const variant = i % 3;
      const drawGlyph = (gx: number, gy: number, gType: number) => {
        if (gType === 0) {
          // Katakana-like 'ネ' / cyber cross
          pc.px(gx + 2, gy, sc.hi, 1, 1);
          pc.rect(gx, gy + 1, 5, 1, sc.hi);
          pc.rect(gx + 2, gy + 1, 1, 4, sc.core);
          pc.px(gx + 1, gy + 3, sc.core);
          pc.px(gx + 3, gy + 3, sc.core);
        } else if (gType === 1) {
          // Cyber 'オ' / lightning Z
          pc.rect(gx, gy, 5, 1, sc.hi);
          pc.px(gx + 3, gy + 1, sc.core);
          pc.px(gx + 2, gy + 2, sc.hi);
          pc.px(gx + 1, gy + 3, sc.core);
          pc.rect(gx, gy + 4, 5, 1, sc.core);
        } else if (gType === 2) {
          // Diamond / cyber emblem
          pc.px(gx + 2, gy, sc.hi);
          pc.rect(gx + 1, gy + 1, 3, 1, sc.core);
          pc.rect(gx, gy + 2, 5, 1, sc.hi);
          pc.rect(gx + 1, gy + 3, 3, 1, sc.core);
          pc.px(gx + 2, gy + 4, sc.core);
        } else {
          // Cyber '7' / arrow glyph
          pc.rect(gx, gy, 5, 1, sc.hi);
          pc.rect(gx + 4, gy, 1, 3, sc.core);
          pc.rect(gx + 2, gy + 2, 2, 1, sc.core);
          pc.rect(gx + 1, gy + 3, 1, 2, sc.hi);
        }
      };
      drawGlyph(sx + 2, sy + 3, variant);
      drawGlyph(sx + 2, sy + 10, (variant + 1) % 4);
      drawGlyph(sx + 2, sy + 17, (variant + 2) % 4);
      pc.rect(sx + 2, sy + 24, 5, 1, sc.hi);
    } else {
      // Horizontal rooftop neon billboard
      const sx = b.x + 6;
      const sy = top - 16;
      pc.rect(sx + 3, sy + 11, 2, 5, "#2b325e");
      pc.rect(sx + b.w - 17, sy + 11, 2, 5, "#2b325e");
      pc.rect(sx - 2, sy - 2, b.w - 8, 15, sc.glow);
      pc.rect(sx, sy, b.w - 12, 11, "#101229");
      pc.rect(sx, sy, b.w - 12, 1, sc.core);
      pc.rect(sx, sy + 10, b.w - 12, 1, sc.core);
      // Crisp icon + cyber lettering bars
      pc.rect(sx + 3, sy + 3, 4, 4, sc.hi);
      pc.px(sx + 4, sy + 4, "#101229", 2, 2);
      pc.rect(sx + 9, sy + 3, Math.max(6, b.w - 26), 2, sc.core);
      pc.rect(sx + 9, sy + 6, Math.max(4, b.w - 30), 1, sc.hi);
    }
  }

  scene.textures.addCanvas("px-mid-city", pc.canvas);
}

function bakeRoofFacadeTile(scene: Phaser.Scene): void {
  if (scene.textures.exists("px-roof-facade")) return;
  const W = 128;
  const H = 96;
  const pc = makePixelCanvas(W, H, 2);
  if (!pc) return;

  // Deep architectural cyber concrete & dark steel cladding base
  pc.rect(0, 0, W, H, "#161b36");

  // Horizontal steel floor-slab shadow bands & riveted panel seams
  for (let y = 0; y < H; y += 12) {
    pc.rect(0, y, W, 1, "#0f1329");
    pc.rect(0, y + 1, W, 1, "#1e254a");
  }
  for (let y = 0; y < H; y += 32) {
    pc.rect(0, y, W, 3, "#11152c");
    pc.rect(0, y + 3, W, 1, "#26305c");
  }

  // Structural vertical concrete pilasters & external conduit pipes
  const columns = [0, 32, 64, 96];
  for (const cx of columns) {
    pc.rect(cx, 0, 4, H, "#1e254a");
    pc.rect(cx + 4, 0, 1, H, "#0d1124");
    for (let ry = 5; ry < H; ry += 16) pc.px(cx + 1, ry, "#313d73");
  }
  // External vertical steel pipe & neon power conduit along column 64
  pc.rect(61, 0, 2, H, "#2a3466");
  pc.rect(62, 0, 1, H, "#3d4c8c");
  for (let py = 6; py < H; py += 24) {
    pc.rect(60, py, 4, 2, "#46569c");
    pc.px(61, py + 8, "#2ef8ff");
  }

  // Varied architectural bays (mix of dark/shuttered, dimly reflected, warm-amber & cool-cyan lit rooms + wall vents)
  const bays: Array<{ x: number; y: number; style: "amber" | "cyan" | "dim" | "dark" | "vent" | "magenta" }> = [
    { x: 8, y: 8, style: "amber" },
    { x: 40, y: 8, style: "dark" },
    { x: 72, y: 8, style: "cyan" },
    { x: 104, y: 8, style: "dim" },

    { x: 8, y: 40, style: "dim" },
    { x: 40, y: 40, style: "amber" },
    { x: 72, y: 40, style: "vent" },
    { x: 104, y: 40, style: "magenta" },

    { x: 8, y: 72, style: "dark" },
    { x: 40, y: 72, style: "cyan" },
    { x: 72, y: 72, style: "amber" },
    { x: 104, y: 72, style: "dark" },
  ];

  for (const bay of bays) {
    if (bay.style === "vent") {
      // Recessed industrial exhaust grill
      pc.rect(bay.x, bay.y + 2, 18, 14, "#0d1124");
      pc.rect(bay.x + 1, bay.y + 3, 16, 12, "#222b52");
      for (let ly = bay.y + 5; ly < bay.y + 14; ly += 3) {
        pc.rect(bay.x + 2, ly, 14, 1, "#0f1329");
      }
      pc.px(bay.x + 15, bay.y + 4, "#ff3b5c");
      continue;
    }

    // Window recess & frame
    pc.rect(bay.x - 1, bay.y - 1, 18, 19, "#0d1124");
    pc.rect(bay.x, bay.y, 16, 17, "#242d57");
    if (bay.style === "amber") {
      pc.rect(bay.x + 2, bay.y + 2, 12, 13, "#d4762c");
      pc.rect(bay.x + 2, bay.y + 2, 12, 7, "#ffbe55");
      pc.rect(bay.x + 3, bay.y + 3, 4, 3, "#fff4cc");
      pc.rect(bay.x + 2, bay.y + 6, 12, 1, "#ad591f");
      pc.rect(bay.x + 2, bay.y + 10, 12, 1, "#8c4218");
    } else if (bay.style === "cyan") {
      pc.rect(bay.x + 2, bay.y + 2, 12, 13, "#147294");
      pc.rect(bay.x + 2, bay.y + 2, 12, 6, "#2ad0e6");
      pc.rect(bay.x + 3, bay.y + 3, 4, 3, "#c4fcff");
      pc.rect(bay.x + 2, bay.y + 8, 12, 1, "#0f546e");
    } else if (bay.style === "magenta") {
      pc.rect(bay.x + 2, bay.y + 2, 12, 13, "#7a1d52");
      pc.rect(bay.x + 2, bay.y + 2, 12, 6, "#d93b88");
      pc.rect(bay.x + 3, bay.y + 3, 4, 2, "#ffc7e4");
    } else if (bay.style === "dim") {
      pc.rect(bay.x + 2, bay.y + 2, 12, 13, "#141936");
      pc.rect(bay.x + 3, bay.y + 3, 5, 4, "#232d59");
      pc.rect(bay.x + 9, bay.y + 8, 4, 5, "#1b2347");
    } else {
      pc.rect(bay.x + 2, bay.y + 2, 12, 13, "#10142b");
      pc.rect(bay.x + 2, bay.y + 2, 12, 3, "#1a2142");
    }
    // Window sill + subtle rain streak reflection
    pc.rect(bay.x - 1, bay.y + 17, 18, 2, "#323e73");
  }

  scene.textures.addCanvas("px-roof-facade", pc.canvas);
}

function bakeRooftopProps(scene: Phaser.Scene): void {
  // 1. Rooftop Water Tower (56x74)
  if (!scene.textures.exists("px-water-tower")) {
    const pc = makePixelCanvas(28, 37, 2);
    if (pc) {
      // Cross-braced steel legs
      pc.rect(6, 22, 2, 15, "#232a4f");
      pc.rect(20, 22, 2, 15, "#232a4f");
      pc.rect(13, 22, 2, 15, "#191e3a");
      drawLimb(pc, 7, 23, 20, 34, "#313b6e", 1);
      drawLimb(pc, 20, 23, 7, 34, "#313b6e", 1);
      // Platform deck
      pc.rect(3, 20, 22, 3, "#3c4882");
      pc.rect(3, 20, 22, 1, "#5c6db0");
      // Wooden/steel cylindrical tank
      pc.rect(5, 8, 18, 12, "#2f335c");
      pc.rect(7, 8, 5, 12, "#454a7d");
      pc.rect(18, 8, 5, 12, "#1f2342");
      // Metal bands
      pc.rect(5, 11, 18, 1, "#6d7ab8");
      pc.rect(5, 16, 18, 1, "#6d7ab8");
      // Conical roof + cyan aviation beacon
      for (let i = 0; i < 6; i++) {
        pc.rect(3 + i * 2, 7 - i, 22 - i * 4, 1, i % 2 === 0 ? "#3c4478" : "#515b99");
      }
      pc.px(13, 1, "#2ef8ff", 2, 2);
      pc.outline(P.outline);
      scene.textures.addCanvas("px-water-tower", pc.canvas);
    }
  }

  // 2. AC Condenser Unit (32x24)
  if (!scene.textures.exists("px-ac-unit")) {
    const pc = makePixelCanvas(16, 12, 2);
    if (pc) {
      pc.rect(1, 2, 14, 9, "#2d3661");
      pc.rect(1, 2, 14, 2, "#4b578f");
      pc.rect(2, 4, 7, 6, "#141830");
      pc.circle(5.5, 7, 2.6, "#263059");
      pc.px(5, 6, "#3ef8ff", 1, 2);
      // Louver slats
      pc.rect(10, 4, 4, 1, "#181d38");
      pc.rect(10, 6, 4, 1, "#181d38");
      pc.rect(10, 8, 4, 1, "#181d38");
      pc.px(13, 2, "#ff3b5c"); // status LED
      pc.outline(P.outline);
      scene.textures.addCanvas("px-ac-unit", pc.canvas);
    }
  }

  // 3. Steam Vent Grate (24x18)
  if (!scene.textures.exists("px-steam-vent")) {
    const pc = makePixelCanvas(12, 9, 2);
    if (pc) {
      pc.rect(1, 3, 10, 5, "#323c6b");
      pc.rect(2, 1, 8, 2, "#515f9e");
      pc.rect(3, 4, 6, 3, "#141830");
      pc.px(4, 4, "#2ef8ff", 1, 1);
      pc.px(7, 4, "#2ef8ff", 1, 1);
      pc.outline(P.outline);
      scene.textures.addCanvas("px-steam-vent", pc.canvas);
    }
  }

  // 4. Neon Rooftop Billboards (64x44)
  const billboardThemes: Array<{ key: string; core: string; hi: string; accent: string }> = [
    { key: "cyan", core: "#2ef8ff", hi: "#d8ffff", accent: "#ff2e93" },
    { key: "magenta", core: "#ff2e93", hi: "#ffd4ec", accent: "#2ef8ff" },
    { key: "amber", core: "#ffbe3b", hi: "#fff4cc", accent: "#ff4f6d" },
    { key: "gold", core: "#ffd94a", hi: "#fffbe0", accent: "#2ef8ff" },
  ];
  for (const t of billboardThemes) {
    const texKey = `px-billboard-${t.key}`;
    if (scene.textures.exists(texKey)) continue;
    const pc = makePixelCanvas(32, 22, 2);
    if (!pc) continue;
    // Steel support struts
    pc.rect(6, 15, 2, 7, "#2a335e");
    pc.rect(24, 15, 2, 7, "#2a335e");
    drawLimb(pc, 7, 16, 24, 21, "#1e2547", 1);
    // Sign cabinet
    pc.rect(2, 2, 28, 14, "#12142b");
    pc.rect(2, 2, 28, 1, t.core);
    pc.rect(2, 15, 28, 1, t.core);
    pc.rect(2, 2, 1, 14, t.core);
    pc.rect(29, 2, 1, 14, t.core);
    // Bold pixel-art chevron & neon bar graphics
    pc.rect(5, 5, 6, 2, t.hi);
    pc.rect(5, 9, 4, 2, t.core);
    pc.rect(13, 5, 11, 2, t.core);
    pc.rect(13, 8, 8, 1, t.hi);
    pc.rect(13, 11, 12, 2, t.accent);
    pc.px(26, 5, t.hi, 2, 2);
    pc.outline(P.outline);
    scene.textures.addCanvas(texKey, pc.canvas);
  }

  // 5. Checkpoint Beacon (off / on)
  for (const active of [false, true]) {
    const texKey = active ? "px-cp-on" : "px-cp-off";
    if (scene.textures.exists(texKey)) continue;
    const pc = makePixelCanvas(14, 26, 2);
    if (!pc) continue;
    pc.rect(4, 22, 6, 3, "#364175");
    pc.rect(6, 8, 2, 14, "#4b5791");
    pc.rect(5, 6, 4, 3, "#252d54");
    // Glowing hologram diamond top
    const cCore = active ? "#2ef8ff" : "#805a3a";
    const cHi = active ? "#e0ffff" : "#ffbe55";
    pc.px(6, 1, cHi, 2, 2);
    pc.px(5, 2, cCore, 4, 3);
    pc.px(6, 5, cCore, 2, 1);
    pc.px(6, 12, active ? "#3cffb5" : "#ff4d6d", 2, 2);
    pc.outline(P.outline);
    scene.textures.addCanvas(texKey, pc.canvas);
  }
}

function bakeInteractiveSprites(scene: Phaser.Scene): void {
  // 1. Neon Jump Pad (idle & compressed)
  for (const pressed of [false, true]) {
    const texKey = pressed ? "px-spring-pressed" : "px-spring-idle";
    if (scene.textures.exists(texKey)) continue;
    const pc = makePixelCanvas(22, 12, 2);
    if (!pc) continue;
    // Heavy metallic baseplate
    pc.rect(2, 9, 18, 3, "#2a335e");
    pc.rect(3, 9, 16, 1, "#5564a6");
    // Glowing emerald-cyan coil springs
    const topY = pressed ? 6 : 2;
    for (let y = topY + 2; y < 9; y += 2) {
      pc.rect(6, y, 10, 1, "#1ee8a8");
      pc.px(8, y, "#b8fff0", 2, 1);
    }
    // Top neon launch bumper
    pc.rect(1, topY, 20, 3, "#0f172e");
    pc.rect(2, topY, 18, 2, "#2effb4");
    pc.rect(4, topY, 14, 1, "#d8fff3");
    // Upward chevron accent
    pc.px(10, topY + 1, "#0f172e", 2, 1);
    pc.outline(P.outline);
    scene.textures.addCanvas(texKey, pc.canvas);
  }

  // 2. Dash Recharge Crystal (2 shimmering frames + wireframe recharging ghost)
  for (let frame = 0; frame < 2; frame++) {
    const texKey = `px-crystal-${frame}`;
    if (scene.textures.exists(texKey)) continue;
    const pc = makePixelCanvas(16, 18, 2);
    if (!pc) continue;
    // Diamond crystal body
    const rows = [
      [7, 2], [6, 4], [5, 6], [4, 8], [3, 10], [3, 10],
      [4, 8], [5, 6], [6, 4], [7, 2],
    ];
    for (let i = 0; i < rows.length; i++) {
      const [rx, rw] = rows[i]!;
      pc.rect(rx, 4 + i, rw, 1, i < 5 ? "#2ef8ff" : "#00b4d8");
    }
    // Left bright facet & white core
    pc.rect(5, 6, 3, 4, "#9efeff");
    pc.rect(6, 7, 2, 3, "#ffffff");
    // Right deep teal facet
    pc.rect(9, 8, 2, 4, "#008cb0");
    // Orbiting pixel sparkles
    if (frame === 0) {
      pc.px(2, 4, "#fff4b8");
      pc.px(13, 12, "#2ef8ff");
    } else {
      pc.px(13, 4, "#fff4b8");
      pc.px(2, 13, "#3cffb5");
    }
    pc.outline(P.outline);
    scene.textures.addCanvas(texKey, pc.canvas);
  }
  if (!scene.textures.exists("px-crystal-ghost")) {
    const pc = makePixelCanvas(16, 18, 2);
    if (pc) {
      pc.px(7, 4, "rgba(46, 248, 255, 0.55)", 2, 1);
      pc.px(5, 6, "rgba(46, 248, 255, 0.5)", 1, 1);
      pc.px(10, 6, "rgba(46, 248, 255, 0.5)", 1, 1);
      pc.px(3, 9, "rgba(46, 248, 255, 0.55)", 1, 2);
      pc.px(12, 9, "rgba(46, 248, 255, 0.55)", 1, 2);
      pc.px(5, 12, "rgba(46, 248, 255, 0.5)", 1, 1);
      pc.px(10, 12, "rgba(46, 248, 255, 0.5)", 1, 1);
      pc.px(7, 14, "rgba(46, 248, 255, 0.55)", 2, 1);
      scene.textures.addCanvas("px-crystal-ghost", pc.canvas);
    }
  }

  // 3. Spinning Golden Star Coins / Cyber Data Chips (6 frames normal + 6 frames bonus)
  const widths = [8, 7, 5, 3, 5, 7];
  for (const bonus of [false, true]) {
    for (let f = 0; f < 6; f++) {
      const texKey = bonus ? `px-coin-bonus-${f}` : `px-coin-${f}`;
      if (scene.textures.exists(texKey)) continue;
      const pc = makePixelCanvas(12, 12, 2);
      if (!pc) continue;
      const w = widths[f]!;
      const x0 = Math.floor((12 - w) / 2);
      const rim = bonus ? "#ff2e93" : "#e8841c";
      const mid = bonus ? "#ffbe3b" : "#ffd94a";
      const hi = "#fffbe0";
      // Octagonal/coin silhouette
      pc.rect(x0, 2, w, 8, rim);
      if (w >= 5) {
        pc.rect(x0 + 1, 1, w - 2, 10, rim);
        pc.rect(x0 + 1, 2, w - 2, 8, mid);
        pc.rect(x0 + 1, 2, Math.max(1, Math.floor((w - 2) / 2)), 4, hi);
        if (w >= 7) {
          pc.px(5, 5, bonus ? "#2ef8ff" : "#fffbe0", 2, 2);
        }
      } else {
        pc.rect(x0 + 1, 1, 1, 10, mid);
        pc.rect(x0 + 1, 2, 1, 4, hi);
      }
      pc.outline(P.outline);
      scene.textures.addCanvas(texKey, pc.canvas);
    }
  }

  // 4. Neon Portal Arch (72x116)
  if (!scene.textures.exists("px-portal-arch")) {
    const pc = makePixelCanvas(36, 58, 2);
    if (!pc) return;
    // Heavy cyber stone/steel base plinth
    pc.rect(2, 52, 32, 6, "#22294f");
    pc.rect(3, 52, 30, 2, "#465491");
    pc.rect(5, 54, 26, 2, "#2ef8ff");
    // Left & right gate pylons
    pc.rect(4, 12, 6, 40, "#1d2447");
    pc.rect(5, 12, 2, 40, "#38457d");
    pc.rect(26, 12, 6, 40, "#1d2447");
    pc.rect(29, 12, 2, 40, "#38457d");
    // Neon vertical energy conduits inside pylons
    for (let y = 16; y < 48; y += 6) {
      pc.rect(8, y, 2, 3, "#2ef8ff");
      pc.rect(26, y, 2, 3, "#ff2e93");
    }
    // Crown archway
    pc.rect(2, 6, 32, 7, "#262f5c");
    pc.rect(4, 3, 28, 4, "#38457d");
    pc.rect(8, 1, 20, 3, "#4e5fa6");
    // Glowing crest diamond
    pc.rect(16, 4, 4, 4, "#ffd94a");
    pc.rect(17, 5, 2, 2, "#fffbe0");
    pc.rect(6, 11, 24, 2, "#2ef8ff");
    pc.outline(P.outline);
    scene.textures.addCanvas("px-portal-arch", pc.canvas);
  }
}

export function bakeAllPixelDashTextures(scene: Phaser.Scene): boolean {
  if (typeof document === "undefined" || !scene?.textures) return false;
  bakeHeroSheet(scene);
  bakeMoonTexture(scene);
  bakeFarCityTile(scene);
  bakeMidCityTile(scene);
  bakeRoofFacadeTile(scene);
  bakeRooftopProps(scene);
  bakeInteractiveSprites(scene);
  return true;
}
