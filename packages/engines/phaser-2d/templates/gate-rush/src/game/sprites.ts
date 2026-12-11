import Phaser from "phaser";

type DrawFn = (ctx: CanvasRenderingContext2D, w: number, h: number) => void;

function bakeTexture(scene: Phaser.Scene, key: string, w: number, h: number, draw: DrawFn): void {
  if (!scene.textures || typeof scene.textures.createCanvas !== "function") return;
  if (scene.textures.exists(key)) return;
  const tex = scene.textures.createCanvas(key, w, h);
  if (!tex) return;
  const ctx = tex.getContext();
  if (!ctx) return;
  ctx.clearRect(0, 0, w, h);
  draw(ctx, w, h);
  tex.refresh();
}

function roundRectPath(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  r: number,
): void {
  const rad = Math.min(r, w / 2, h / 2);
  ctx.beginPath();
  ctx.moveTo(x + rad, y);
  ctx.lineTo(x + w - rad, y);
  ctx.quadraticCurveTo(x + w, y, x + w, y + rad);
  ctx.lineTo(x + w, y + h - rad);
  ctx.quadraticCurveTo(x + w, y + h, x + w - rad, y + h);
  ctx.lineTo(x + rad, y + h);
  ctx.quadraticCurveTo(x, y + h, x, y + h - rad);
  ctx.lineTo(x, y + rad);
  ctx.quadraticCurveTo(x, y, x + rad, y);
  ctx.closePath();
}

/** Soft radial optical bloom sprite for muzzle flares, core eyes, and prism highlights. */
function drawGlowOrb(ctx: CanvasRenderingContext2D, w: number, h: number): void {
  const cx = w * 0.5;
  const cy = h * 0.5;
  const grad = ctx.createRadialGradient(cx, cy, 0.5, cx, cy, w * 0.5);
  grad.addColorStop(0, "rgba(255, 255, 255, 1)");
  grad.addColorStop(0.22, "rgba(255, 255, 255, 0.78)");
  grad.addColorStop(0.55, "rgba(255, 255, 255, 0.22)");
  grad.addColorStop(1, "rgba(255, 255, 255, 0)");
  ctx.fillStyle = grad;
  ctx.fillRect(0, 0, w, h);
}

/** Soft contact shadow ellipse grounded on the dark obsidian flagstones. */
function drawContactShadow(ctx: CanvasRenderingContext2D, w: number, h: number): void {
  const cx = w * 0.5;
  const cy = h * 0.5;
  ctx.save();
  ctx.translate(cx, cy);
  ctx.scale(1, h / w);
  const grad = ctx.createRadialGradient(0, 0, 2, 0, 0, w * 0.48);
  grad.addColorStop(0, "rgba(6, 9, 18, 0.72)");
  grad.addColorStop(0.55, "rgba(6, 9, 18, 0.36)");
  grad.addColorStop(1, "rgba(6, 9, 18, 0)");
  ctx.fillStyle = grad;
  ctx.beginPath();
  ctx.arc(0, 0, w * 0.48, 0, Math.PI * 2);
  ctx.fill();
  ctx.restore();
}

/** Soft sunlit dusk cloud mist puff for gentle aerial depth drift alongside the skybridge. */
function drawMistWisp(ctx: CanvasRenderingContext2D, w: number, h: number): void {
  const cx = w * 0.5;
  const cy = h * 0.5;
  const puffs = [
    [cx - 18, cy + 4, 42, 0.48],
    [cx + 16, cy - 2, 38, 0.42],
    [cx, cy, 52, 0.52],
  ] as const;
  for (const [px, py, r, a] of puffs) {
    const grad = ctx.createRadialGradient(px, py, 2, px, py, r);
    grad.addColorStop(0, `rgba(255, 248, 240, ${a})`);
    grad.addColorStop(0.55, `rgba(235, 232, 242, ${a * 0.35})`);
    grad.addColorStop(1, "rgba(220, 224, 238, 0)");
    ctx.fillStyle = grad;
    ctx.beginPath();
    ctx.arc(px, py, r, 0, Math.PI * 2);
    ctx.fill();
  }
}

/**
 * Razor-sharp tapered plasma needle beam with bright pinpoint tip flare and soft luminous trail.
 * Matches the ice-blue optical streaks from the high-craft reference mockup.
 */
function drawPlasmaLance(
  ctx: CanvasRenderingContext2D,
  w: number,
  h: number,
  haloRgb: string,
  midHex: string,
): void {
  const cx = w * 0.5;
  // Soft outer optical trail aura
  const auraGrad = ctx.createLinearGradient(cx, 4, cx, h - 2);
  auraGrad.addColorStop(0, `rgba(${haloRgb}, 0.75)`);
  auraGrad.addColorStop(0.32, `rgba(${haloRgb}, 0.45)`);
  auraGrad.addColorStop(0.78, `rgba(${haloRgb}, 0.12)`);
  auraGrad.addColorStop(1, `rgba(${haloRgb}, 0)`);
  ctx.fillStyle = auraGrad;
  ctx.beginPath();
  ctx.moveTo(cx, 3);
  ctx.quadraticCurveTo(cx + w * 0.34, h * 0.24, cx + w * 0.08, h - 2);
  ctx.lineTo(cx - w * 0.08, h - 2);
  ctx.quadraticCurveTo(cx - w * 0.34, h * 0.24, cx, 3);
  ctx.closePath();
  ctx.fill();

  // Sharp tapered core lance
  const coreGrad = ctx.createLinearGradient(cx, 4, cx, h * 0.85);
  coreGrad.addColorStop(0, "#ffffff");
  coreGrad.addColorStop(0.24, midHex);
  coreGrad.addColorStop(0.7, `rgba(${haloRgb}, 0.38)`);
  coreGrad.addColorStop(1, `rgba(${haloRgb}, 0)`);
  ctx.fillStyle = coreGrad;
  ctx.beginPath();
  ctx.moveTo(cx, 4);
  ctx.lineTo(cx + w * 0.14, h * 0.2);
  ctx.lineTo(cx + 0.5, h * 0.88);
  ctx.lineTo(cx - 0.5, h * 0.88);
  ctx.lineTo(cx - w * 0.14, h * 0.2);
  ctx.closePath();
  ctx.fill();

  // Crisp optical spark tip
  const tipGrad = ctx.createRadialGradient(cx, 8, 0.5, cx, 8, w * 0.38);
  tipGrad.addColorStop(0, "rgba(255, 255, 255, 1)");
  tipGrad.addColorStop(0.45, `rgba(${haloRgb}, 0.6)`);
  tipGrad.addColorStop(1, `rgba(${haloRgb}, 0)`);
  ctx.fillStyle = tipGrad;
  ctx.beginPath();
  ctx.arc(cx, 8, w * 0.38, 0, Math.PI * 2);
  ctx.fill();
}

/**
 * Obsidian-and-brushed-brass tactical weapon supply pod matching the curated barrel & Titan materials.
 */
function drawBrassSupplyPod(ctx: CanvasRenderingContext2D, w: number, h: number, flashWhite: boolean): void {
  const cx = w * 0.5;
  const cy = h * 0.52;
  const size = 48;
  const x0 = cx - size * 0.5;
  const y0 = cy - size * 0.5;

  // Warm burnished-gold ambient glow
  const aura = ctx.createRadialGradient(cx, cy, 8, cx, cy, 38);
  aura.addColorStop(0, "rgba(245, 185, 91, 0.38)");
  aura.addColorStop(1, "rgba(245, 185, 91, 0)");
  ctx.fillStyle = aura;
  ctx.beginPath();
  ctx.arc(cx, cy, 38, 0, Math.PI * 2);
  ctx.fill();

  // Dark obsidian chamfered casing
  const body = ctx.createLinearGradient(x0, y0, x0 + size, y0 + size);
  body.addColorStop(0, "#374151");
  body.addColorStop(0.45, "#1f2735");
  body.addColorStop(1, "#111622");
  ctx.fillStyle = body;
  ctx.strokeStyle = "#c8a463";
  ctx.lineWidth = 2.6;
  roundRectPath(ctx, x0, y0, size, size, 10);
  ctx.fill();
  ctx.stroke();

  // Brushed antique brass corner clasps
  const brass = ctx.createLinearGradient(x0, y0, x0 + size, y0 + size);
  brass.addColorStop(0, "#f3d598");
  brass.addColorStop(0.5, "#b98d4b");
  brass.addColorStop(1, "#7c5828");
  ctx.fillStyle = brass;
  const clasp = 10;
  ctx.fillRect(x0 + 2, y0 + 2, clasp, 3.5);
  ctx.fillRect(x0 + 2, y0 + 2, 3.5, clasp);
  ctx.fillRect(x0 + size - clasp - 2, y0 + 2, clasp, 3.5);
  ctx.fillRect(x0 + size - 5.5, y0 + 2, 3.5, clasp);
  ctx.fillRect(x0 + 2, y0 + size - 5.5, clasp, 3.5);
  ctx.fillRect(x0 + 2, y0 + size - clasp - 2, 3.5, clasp);
  ctx.fillRect(x0 + size - clasp - 2, y0 + size - 5.5, clasp, 3.5);
  ctx.fillRect(x0 + size - 5.5, y0 + size - clasp - 2, 3.5, clasp);

  // Recessed warm amber reactor window
  const panel = ctx.createRadialGradient(cx, cy - 2, 2, cx, cy, 18);
  panel.addColorStop(0, "#fff7d6");
  panel.addColorStop(0.42, "#f5b95b");
  panel.addColorStop(0.85, "#b45d22");
  panel.addColorStop(1, "#451f0d");
  ctx.fillStyle = panel;
  roundRectPath(ctx, x0 + 9, y0 + 9, size - 18, size - 18, 7);
  ctx.fill();

  // Crisp lightning emblem inside core
  ctx.fillStyle = "#171109";
  ctx.beginPath();
  ctx.moveTo(cx + 2.5, cy - 10);
  ctx.lineTo(cx - 7, cy + 1);
  ctx.lineTo(cx - 0.8, cy + 1);
  ctx.lineTo(cx - 3.2, cy + 10);
  ctx.lineTo(cx + 7.5, cy - 1.5);
  ctx.lineTo(cx + 1, cy - 1.5);
  ctx.closePath();
  ctx.fill();

  if (flashWhite) {
    ctx.globalCompositeOperation = "source-atop";
    ctx.fillStyle = "rgba(255, 248, 232, 0.78)";
    ctx.fillRect(0, 0, w, h);
    ctx.globalCompositeOperation = "source-over";
  }
}

/** Smooth vertical twilight cloud-sea gradient texture (zero horizontal banding on wide screens!). */
function drawDuskSkyGradient(ctx: CanvasRenderingContext2D, w: number, h: number): void {
  const grad = ctx.createLinearGradient(0, 0, 0, h);
  grad.addColorStop(0.0, "#1d273b");
  grad.addColorStop(0.18, "#36445d");
  grad.addColorStop(0.36, "#7b7e91");
  grad.addColorStop(0.50, "#b79f96");
  grad.addColorStop(0.68, "#585c70");
  grad.addColorStop(0.86, "#252b3c");
  grad.addColorStop(1.0, "#141824");
  ctx.fillStyle = grad;
  ctx.fillRect(0, 0, w, h);
}

/** Soft feathered edge damage vignette (zero boxy straight-line bars!). */
function drawDamageVignette(ctx: CanvasRenderingContext2D, w: number, h: number): void {
  const cx = w * 0.5;
  const cy = h * 0.5;
  const rInner = Math.min(w, h) * 0.34;
  const rOuter = Math.hypot(cx, cy);
  const grad = ctx.createRadialGradient(cx, cy, rInner, cx, cy, rOuter);
  grad.addColorStop(0, "rgba(220, 48, 60, 0)");
  grad.addColorStop(0.68, "rgba(220, 48, 60, 0.08)");
  grad.addColorStop(0.88, "rgba(204, 34, 48, 0.38)");
  grad.addColorStop(1, "rgba(180, 20, 36, 0.72)");
  ctx.fillStyle = grad;
  ctx.fillRect(0, 0, w, h);
}

/** Frosted obsidian & glowing cryo-cyan tactical freeze canister for Stage 2 & 3. */
function drawCryoBarrel(ctx: CanvasRenderingContext2D, w: number, h: number, flashWhite: boolean): void {
  const cx = w * 0.5;
  const topY = 18;
  const bodyW = 46;
  const bodyH = 84;
  const x0 = cx - bodyW * 0.5;

  // Cold frosty cyan ambient aura
  const aura = ctx.createRadialGradient(cx, topY + bodyH * 0.5, 6, cx, topY + bodyH * 0.5, 42);
  aura.addColorStop(0, "rgba(103, 232, 249, 0.42)");
  aura.addColorStop(1, "rgba(56, 189, 248, 0)");
  ctx.fillStyle = aura;
  ctx.beginPath();
  ctx.arc(cx, topY + bodyH * 0.5, 42, 0, Math.PI * 2);
  ctx.fill();

  // Slate-ice metallic canister body
  const grad = ctx.createLinearGradient(x0, topY, x0 + bodyW, topY);
  grad.addColorStop(0, "#1e293b");
  grad.addColorStop(0.32, "#475569");
  grad.addColorStop(0.7, "#1e3a5f");
  grad.addColorStop(1, "#0f172a");
  ctx.fillStyle = grad;
  ctx.strokeStyle = "#7dd3fc";
  ctx.lineWidth = 2.4;
  roundRectPath(ctx, x0, topY, bodyW, bodyH, 11);
  ctx.fill();
  ctx.stroke();

  // Brushed silver-titanium bands
  ctx.fillStyle = "#cbd5e1";
  ctx.fillRect(x0 - 2, topY + 12, bodyW + 4, 6);
  ctx.fillRect(x0 - 2, topY + bodyH - 18, bodyW + 4, 6);

  // Glowing liquid-cryo core chamber
  const core = ctx.createRadialGradient(cx, topY + bodyH * 0.5, 2, cx, topY + bodyH * 0.5, 22);
  core.addColorStop(0, "#ffffff");
  core.addColorStop(0.38, "#67e8f9");
  core.addColorStop(0.8, "#0284c7");
  core.addColorStop(1, "#0c4a6e");
  ctx.fillStyle = core;
  roundRectPath(ctx, x0 + 8, topY + 24, bodyW - 16, bodyH - 48, 6);
  ctx.fill();

  // Crisp snowflake/diamond frost emblem
  ctx.strokeStyle = "#ecfeff";
  ctx.lineWidth = 2;
  const cy = topY + bodyH * 0.5;
  ctx.beginPath();
  ctx.moveTo(cx, cy - 11);
  ctx.lineTo(cx, cy + 11);
  ctx.moveTo(cx - 9.5, cy - 5.5);
  ctx.lineTo(cx + 9.5, cy + 5.5);
  ctx.moveTo(cx + 9.5, cy - 5.5);
  ctx.lineTo(cx - 9.5, cy + 5.5);
  ctx.stroke();

  if (flashWhite) {
    ctx.globalCompositeOperation = "source-atop";
    ctx.fillStyle = "rgba(236, 254, 255, 0.8)";
    ctx.fillRect(0, 0, w, h);
    ctx.globalCompositeOperation = "source-over";
  }
}

/**
 * Bakes lightweight optical FX textures (glows, shadows, mist wisps, sky gradient, vignette, plasma needles, supply pod, cryo barrel).
 * All characters, enemies, Titan Boss, fuel barrels, and the skybridge world use real curated art assets.
 */
export function bakeGateRushFxTextures(scene: Phaser.Scene): void {
  bakeTexture(scene, "fx-glow", 64, 64, drawGlowOrb);
  bakeTexture(scene, "fx-shadow", 64, 32, drawContactShadow);
  bakeTexture(scene, "fx-mist", 128, 96, drawMistWisp);
  bakeTexture(scene, "fx-dusk-sky", 4, 256, drawDuskSkyGradient);
  bakeTexture(scene, "fx-damage-vignette", 128, 128, drawDamageVignette);

  bakeTexture(scene, "fx-bolt-cyan", 16, 58, (ctx, w, h) => drawPlasmaLance(ctx, w, h, "125, 211, 252", "#bae6fd"));
  bakeTexture(scene, "fx-bolt-gold", 18, 62, (ctx, w, h) => drawPlasmaLance(ctx, w, h, "245, 185, 91", "#fef08a"));
  bakeTexture(scene, "fx-bolt-plasma", 18, 66, (ctx, w, h) => drawPlasmaLance(ctx, w, h, "129, 140, 248", "#e0e7ff"));
  bakeTexture(scene, "fx-bolt-pierce", 24, 80, (ctx, w, h) => drawPlasmaLance(ctx, w, h, "251, 191, 36", "#ffffff"));
  bakeTexture(scene, "fx-bolt-cryo", 18, 62, (ctx, w, h) => drawPlasmaLance(ctx, w, h, "103, 232, 249", "#ecfeff"));
  bakeTexture(scene, "fx-bolt-drone", 14, 46, (ctx, w, h) => drawPlasmaLance(ctx, w, h, "167, 139, 250", "#ede9fe"));

  bakeTexture(scene, "crate-brass", 84, 84, (ctx, w, h) => drawBrassSupplyPod(ctx, w, h, false));
  bakeTexture(scene, "crate-hit", 84, 84, (ctx, w, h) => drawBrassSupplyPod(ctx, w, h, true));
  bakeTexture(scene, "barrel-cryo", 80, 128, (ctx, w, h) => drawCryoBarrel(ctx, w, h, false));
  bakeTexture(scene, "barrel-cryo-hit", 80, 128, (ctx, w, h) => drawCryoBarrel(ctx, w, h, true));
}
