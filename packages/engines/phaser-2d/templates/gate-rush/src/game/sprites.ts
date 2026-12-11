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

function drawHeroTrooper(
  ctx: CanvasRenderingContext2D,
  w: number,
  h: number,
  tier: number,
  frame: number,
): void {
  const cx = w * 0.5;
  const cy = h * 0.54;
  // 4-frame sprint cycle offsets
  const stride = [1, 0, -1, 0][frame % 4]!;
  const bob = [0, -1.8, 0, -1.8][frame % 4]!;
  const recoil = frame % 2 === 1 ? 1.5 : 0;

  const primary = tier >= 2 ? "#38bdf8" : tier === 1 ? "#22d3ee" : "#38bdf8";
  const accent = tier >= 2 ? "#facc15" : tier === 1 ? "#7dd3fc" : "#bae6fd";
  const coreGlow = tier >= 2 ? "#fde047" : tier === 1 ? "#38f8ff" : "#38bdf8";
  const outline = "#071329";

  // 1. Soft ground shadow
  const shadowGrad = ctx.createRadialGradient(cx, cy + 18, 2, cx, cy + 18, 17);
  shadowGrad.addColorStop(0, "rgba(4, 10, 26, 0.58)");
  shadowGrad.addColorStop(1, "rgba(4, 10, 26, 0)");
  ctx.fillStyle = shadowGrad;
  ctx.beginPath();
  ctx.ellipse(cx, cy + 18, 16, 8, 0, 0, Math.PI * 2);
  ctx.fill();

  ctx.save();
  ctx.translate(0, bob);

  // 2. Pumping armored boots / legs
  const leftLegY = cy + 8 + stride * 5;
  const rightLegY = cy + 8 - stride * 5;
  for (const [lx, ly] of [
    [cx - 7, leftLegY],
    [cx + 7, rightLegY],
  ] as const) {
    ctx.fillStyle = "#0f2347";
    ctx.strokeStyle = outline;
    ctx.lineWidth = 2;
    roundRectPath(ctx, lx - 4.5, ly - 5, 9, 13, 4);
    ctx.fill();
    ctx.stroke();
    // Glowing cyan knee / boot trim
    ctx.fillStyle = primary;
    ctx.fillRect(lx - 2.5, ly - 1, 5, 3);
  }

  // 3. Forward-aimed Sci-Fi Weapons (rendered underneath helmet/shoulders cleanly)
  if (tier === 0) {
    // Tactical Pulse Rifle on right side
    ctx.fillStyle = "#1e293b";
    ctx.strokeStyle = outline;
    ctx.lineWidth = 2;
    roundRectPath(ctx, cx + 8, cy - 22 + recoil, 7, 22, 2.5);
    ctx.fill();
    ctx.stroke();
    ctx.fillStyle = "#38bdf8";
    ctx.fillRect(cx + 10.2, cy - 19 + recoil, 2.6, 13);
    // Muzzle tip
    ctx.fillStyle = "#e0f2fe";
    ctx.fillRect(cx + 9.5, cy - 24 + recoil, 4, 3);
  } else if (tier === 1) {
    // Dual-barrel Twin Rapid Blasters (left + right!)
    for (const side of [-1, 1] as const) {
      const gx = cx + side * 12.5 - 3.5;
      ctx.fillStyle = "#1e293b";
      ctx.strokeStyle = outline;
      ctx.lineWidth = 2;
      roundRectPath(ctx, gx, cy - 24 + recoil, 7, 23, 2.5);
      ctx.fill();
      ctx.stroke();
      ctx.fillStyle = "#22d3ee";
      ctx.fillRect(gx + 2, cy - 21 + recoil, 3, 14);
      ctx.fillStyle = "#fde047";
      ctx.fillRect(gx + 1.5, cy - 26 + recoil, 4, 3.5);
    }
  } else {
    // Tier 2/3 Heavy Gold-Trimmed Plasma Accelerator Cannons
    for (const side of [-1, 1] as const) {
      const gx = cx + side * 14 - 4.5;
      ctx.fillStyle = "#1e1b4b";
      ctx.strokeStyle = outline;
      ctx.lineWidth = 2.2;
      roundRectPath(ctx, gx, cy - 26 + recoil, 9, 26, 3);
      ctx.fill();
      ctx.stroke();
      // Gold accelerator coils
      ctx.fillStyle = "#facc15";
      ctx.fillRect(gx + 1.5, cy - 22 + recoil, 6, 3);
      ctx.fillRect(gx + 1.5, cy - 15 + recoil, 6, 3);
      ctx.fillStyle = "#c084fc";
      ctx.fillRect(gx + 3, cy - 26 + recoil, 3, 18);
      ctx.fillStyle = "#fef08a";
      ctx.fillRect(gx + 2, cy - 28 + recoil, 5, 3);
    }
  }

  // 4. Tactical Torso & Wide Heroic Armored Pauldrons
  const torsoGrad = ctx.createLinearGradient(cx - 14, cy - 8, cx + 14, cy + 10);
  torsoGrad.addColorStop(0, "#1d4ed8");
  torsoGrad.addColorStop(0.5, primary);
  torsoGrad.addColorStop(1, "#0369a1");
  ctx.fillStyle = torsoGrad;
  ctx.strokeStyle = outline;
  ctx.lineWidth = 2.4;
  roundRectPath(ctx, cx - 14, cy - 9, 28, 19, 8);
  ctx.fill();
  ctx.stroke();

  // Left & Right chamfered shoulder pads
  for (const side of [-1, 1] as const) {
    const sx = cx + side * 12;
    ctx.fillStyle = tier >= 2 ? "#f59e0b" : "#0284c7";
    ctx.strokeStyle = outline;
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.ellipse(sx, cy - 2, 6.8, 7.6, side * 0.2, 0, Math.PI * 2);
    ctx.fill();
    ctx.stroke();
    // Specular rim highlight on shoulder
    ctx.fillStyle = accent;
    ctx.beginPath();
    ctx.ellipse(sx - side * 1, cy - 4.5, 3.2, 2.1, 0, 0, Math.PI * 2);
    ctx.fill();
  }

  // 5. Cyber Backpack Power Cell (clearly visible from rear-top angle!)
  ctx.fillStyle = "#0f172a";
  ctx.strokeStyle = outline;
  ctx.lineWidth = 2;
  roundRectPath(ctx, cx - 8, cy - 2, 16, 12, 3.5);
  ctx.fill();
  ctx.stroke();
  // Glowing power bar
  ctx.fillStyle = coreGlow;
  roundRectPath(ctx, cx - 5, cy + 1.5, 10, 4.5, 2);
  ctx.fill();
  ctx.fillStyle = "#ffffff";
  ctx.fillRect(cx - 3, cy + 2.5, 6, 1.8);

  // 6. Streamlined Tactical Cyber-Helmet
  const helmGrad = ctx.createRadialGradient(cx - 3, cy - 15, 2, cx, cy - 10, 14);
  helmGrad.addColorStop(0, "#f0f9ff");
  helmGrad.addColorStop(0.42, "#38bdf8");
  helmGrad.addColorStop(1, "#0c4a6e");
  ctx.fillStyle = helmGrad;
  ctx.strokeStyle = outline;
  ctx.lineWidth = 2.4;
  ctx.beginPath();
  ctx.arc(cx, cy - 10, 11.2, 0, Math.PI * 2);
  ctx.fill();
  ctx.stroke();

  // Wrap-around glowing tactical visor crown visible at top front of helmet
  ctx.fillStyle = "#082f49";
  ctx.beginPath();
  ctx.arc(cx, cy - 12.2, 8.8, Math.PI * 1.15, Math.PI * 1.85);
  ctx.lineWidth = 4.2;
  ctx.strokeStyle = "#082f49";
  ctx.stroke();

  ctx.beginPath();
  ctx.arc(cx, cy - 12.5, 8.2, Math.PI * 1.2, Math.PI * 1.8);
  ctx.lineWidth = 2.4;
  ctx.strokeStyle = tier >= 2 ? "#fde047" : "#67e8f9";
  ctx.stroke();

  // Crisp glossy specular dot on helmet crown
  ctx.fillStyle = "rgba(255, 255, 255, 0.85)";
  ctx.beginPath();
  ctx.ellipse(cx - 3.2, cy - 11.5, 3.2, 1.8, -0.45, 0, Math.PI * 2);
  ctx.fill();

  ctx.restore();
}

function drawEnemyUnit(
  ctx: CanvasRenderingContext2D,
  w: number,
  h: number,
  variant: "grunt" | "shield" | "mech",
  frame: number,
  flashWhite: boolean,
): void {
  const cx = w * 0.5;
  const cy = h * 0.52;
  const step = frame % 2 === 0 ? 1 : -1;
  const outline = "#160711";

  // Ground shadow
  const shR = variant === "mech" ? 26 : 17;
  const shadowGrad = ctx.createRadialGradient(cx, cy + (variant === "mech" ? 24 : 17), 2, cx, cy + (variant === "mech" ? 24 : 17), shR);
  shadowGrad.addColorStop(0, "rgba(10, 2, 10, 0.6)");
  shadowGrad.addColorStop(1, "rgba(10, 2, 10, 0)");
  ctx.fillStyle = shadowGrad;
  ctx.beginPath();
  ctx.ellipse(cx, cy + (variant === "mech" ? 24 : 17), shR, shR * 0.48, 0, 0, Math.PI * 2);
  ctx.fill();

  ctx.save();
  ctx.translate(0, step * 1.4);

  if (variant === "mech") {
    // Heavy Crimson-Gold Juggernaut Mech
    // Legs
    for (const [lx, ly] of [
      [cx - 13, cy + 15 + step * 3],
      [cx + 13, cy + 15 - step * 3],
    ] as const) {
      ctx.fillStyle = "#27101f";
      ctx.strokeStyle = outline;
      ctx.lineWidth = 2.6;
      roundRectPath(ctx, lx - 7, ly - 8, 14, 18, 4);
      ctx.fill();
      ctx.stroke();
    }
    // Broad shoulder cannons
    for (const side of [-1, 1] as const) {
      const ax = cx + side * 23;
      ctx.fillStyle = "#3f1422";
      ctx.strokeStyle = outline;
      ctx.lineWidth = 2.4;
      roundRectPath(ctx, ax - 7, cy - 12, 14, 28, 4);
      ctx.fill();
      ctx.stroke();
      ctx.fillStyle = "#f97316";
      ctx.fillRect(ax - 3, cy + 10, 6, 5);
    }
    // Main chest hull
    const bodyGrad = ctx.createLinearGradient(cx - 22, cy - 18, cx + 22, cy + 16);
    bodyGrad.addColorStop(0, "#b91c1c");
    bodyGrad.addColorStop(0.5, "#ef4444");
    bodyGrad.addColorStop(1, "#7f1d1d");
    ctx.fillStyle = bodyGrad;
    ctx.strokeStyle = outline;
    ctx.lineWidth = 2.8;
    roundRectPath(ctx, cx - 22, cy - 16, 44, 32, 9);
    ctx.fill();
    ctx.stroke();
    // Hazard shoulder stripes
    ctx.fillStyle = "#facc15";
    ctx.fillRect(cx - 19, cy - 12, 9, 4);
    ctx.fillRect(cx + 10, cy - 12, 9, 4);
    // Glowing furnace chest core
    const coreGrad = ctx.createRadialGradient(cx, cy + 4, 1, cx, cy + 4, 9);
    coreGrad.addColorStop(0, "#fef08a");
    coreGrad.addColorStop(0.5, "#f97316");
    coreGrad.addColorStop(1, "#7c2d12");
    ctx.fillStyle = coreGrad;
    ctx.beginPath();
    ctx.arc(cx, cy + 4, 8, 0, Math.PI * 2);
    ctx.fill();
    // Armored head & glowing menacing visor
    ctx.fillStyle = "#1f1024";
    ctx.strokeStyle = outline;
    ctx.lineWidth = 2.4;
    roundRectPath(ctx, cx - 12, cy - 23, 24, 15, 6);
    ctx.fill();
    ctx.stroke();
    ctx.fillStyle = "#fb923c";
    ctx.fillRect(cx - 8, cy - 16, 16, 4.5);
    ctx.fillStyle = "#fef08a";
    ctx.fillRect(cx - 5, cy - 15, 10, 2);
  } else {
    // Grunt or Riot-Shield Enforcer
    for (const [lx, ly] of [
      [cx - 6.5, cy + 10 + step * 3.5],
      [cx + 6.5, cy + 10 - step * 3.5],
    ] as const) {
      ctx.fillStyle = "#261224";
      ctx.strokeStyle = outline;
      ctx.lineWidth = 2;
      roundRectPath(ctx, lx - 4, ly - 4, 8, 12, 3.5);
      ctx.fill();
      ctx.stroke();
    }
    // Torso armor
    const torsoGrad = ctx.createLinearGradient(cx - 14, cy - 8, cx + 14, cy + 10);
    torsoGrad.addColorStop(0, "#dc2626");
    torsoGrad.addColorStop(0.55, "#f43f5e");
    torsoGrad.addColorStop(1, "#881337");
    ctx.fillStyle = torsoGrad;
    ctx.strokeStyle = outline;
    ctx.lineWidth = 2.2;
    roundRectPath(ctx, cx - 14, cy - 9, 28, 20, 7);
    ctx.fill();
    ctx.stroke();
    // Jagged dark-crimson pauldrons
    for (const side of [-1, 1] as const) {
      ctx.fillStyle = "#9f1239";
      ctx.beginPath();
      ctx.ellipse(cx + side * 13, cy - 3, 6, 7, -side * 0.25, 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();
    }
    // Head / helmet
    const helmGrad = ctx.createRadialGradient(cx - 2, cy - 14, 1, cx, cy - 10, 12);
    helmGrad.addColorStop(0, "#fda4af");
    helmGrad.addColorStop(0.4, "#be123c");
    helmGrad.addColorStop(1, "#3b0724");
    ctx.fillStyle = helmGrad;
    ctx.beginPath();
    ctx.arc(cx, cy - 11, 10.5, 0, Math.PI * 2);
    ctx.fill();
    ctx.stroke();
    // Angry glowing V-visor facing player (downward!)
    ctx.fillStyle = "#18040e";
    roundRectPath(ctx, cx - 8.5, cy - 12, 17, 6.5, 2.5);
    ctx.fill();
    ctx.strokeStyle = "#fde047";
    ctx.lineWidth = 2.4;
    ctx.beginPath();
    ctx.moveTo(cx - 6.5, cy - 10);
    ctx.lineTo(cx, cy - 7.5);
    ctx.lineTo(cx + 6.5, cy - 10);
    ctx.stroke();

    if (variant === "shield") {
      // Curved glowing crimson Riot Energy Shield in front!
      const sg = ctx.createLinearGradient(cx - 20, cy + 4, cx + 20, cy + 20);
      sg.addColorStop(0, "rgba(255, 99, 116, 0.92)");
      sg.addColorStop(0.5, "rgba(254, 205, 211, 0.88)");
      sg.addColorStop(1, "rgba(225, 29, 72, 0.92)");
      ctx.fillStyle = sg;
      ctx.strokeStyle = "#ffe4e6";
      ctx.lineWidth = 2.2;
      roundRectPath(ctx, cx - 20, cy + 5, 40, 14, 6);
      ctx.fill();
      ctx.stroke();
      // Metallic shield frame clamps
      ctx.fillStyle = "#1e293b";
      ctx.fillRect(cx - 17, cy + 7, 5, 10);
      ctx.fillRect(cx + 12, cy + 7, 5, 10);
      ctx.fillStyle = "#fde047";
      ctx.fillRect(cx - 6, cy + 10, 12, 3.5);
    } else {
      // Forward red plasma carbine
      ctx.fillStyle = "#1e1b2e";
      ctx.strokeStyle = outline;
      ctx.lineWidth = 1.8;
      roundRectPath(ctx, cx - 14, cy + 2, 6, 16, 2);
      ctx.fill();
      ctx.stroke();
      ctx.fillStyle = "#fb7185";
      ctx.fillRect(cx - 12.2, cy + 11, 2.4, 6);
    }
  }

  ctx.restore();

  if (flashWhite) {
    ctx.globalCompositeOperation = "source-atop";
    ctx.fillStyle = "rgba(255, 255, 255, 0.84)";
    ctx.fillRect(0, 0, w, h);
    ctx.globalCompositeOperation = "source-over";
  }
}

function drawExplosiveBarrel(ctx: CanvasRenderingContext2D, w: number, h: number, flashWhite: boolean): void {
  const cx = w * 0.5;
  const topY = 16;
  const bodyH = 44;
  const bw = 38;
  const x0 = cx - bw / 2;

  // Ground shadow
  const sh = ctx.createRadialGradient(cx, topY + bodyH + 4, 2, cx, topY + bodyH + 4, 24);
  sh.addColorStop(0, "rgba(0,0,0,0.62)");
  sh.addColorStop(1, "rgba(0,0,0,0)");
  ctx.fillStyle = sh;
  ctx.beginPath();
  ctx.ellipse(cx, topY + bodyH + 4, 23, 9, 0, 0, Math.PI * 2);
  ctx.fill();

  // Cylindrical 3D red metallic drum body
  const cyl = ctx.createLinearGradient(x0, 0, x0 + bw, 0);
  cyl.addColorStop(0, "#7f1d1d");
  cyl.addColorStop(0.24, "#ef4444");
  cyl.addColorStop(0.4, "#fca5a5");
  cyl.addColorStop(0.62, "#dc2626");
  cyl.addColorStop(1, "#450a0a");
  ctx.fillStyle = cyl;
  ctx.strokeStyle = "#18050a";
  ctx.lineWidth = 2.6;
  roundRectPath(ctx, x0, topY, bw, bodyH, 7);
  ctx.fill();
  ctx.stroke();

  // Yellow-black caution stripe band
  ctx.save();
  ctx.beginPath();
  ctx.rect(x0 + 2, topY + 13, bw - 4, 18);
  ctx.clip();
  ctx.fillStyle = "#facc15";
  ctx.fillRect(x0 + 2, topY + 13, bw - 4, 18);
  ctx.fillStyle = "#111827";
  for (let sx = x0 - 16; sx < x0 + bw + 16; sx += 10) {
    ctx.beginPath();
    ctx.moveTo(sx, topY + 31);
    ctx.lineTo(sx + 5, topY + 31);
    ctx.lineTo(sx + 13, topY + 13);
    ctx.lineTo(sx + 8, topY + 13);
    ctx.closePath();
    ctx.fill();
  }
  ctx.restore();

  // Center explosive flame badge circle
  ctx.fillStyle = "#991b1b";
  ctx.strokeStyle = "#fef08a";
  ctx.lineWidth = 2;
  ctx.beginPath();
  ctx.arc(cx, topY + 22, 9.5, 0, Math.PI * 2);
  ctx.fill();
  ctx.stroke();
  // Inner flame icon
  ctx.fillStyle = "#fef08a";
  ctx.beginPath();
  ctx.moveTo(cx, topY + 15);
  ctx.quadraticCurveTo(cx + 6, topY + 21, cx + 3.5, topY + 27);
  ctx.quadraticCurveTo(cx, topY + 24.5, cx - 3.5, topY + 27);
  ctx.quadraticCurveTo(cx - 6, topY + 21, cx, topY + 15);
  ctx.fill();

  // Top & bottom metallic rim bands
  ctx.fillStyle = "#334155";
  ctx.fillRect(x0 + 1, topY + 6, bw - 2, 4);
  ctx.fillRect(x0 + 1, topY + bodyH - 8, bw - 2, 4);

  // 3D top ellipse cap
  const lid = ctx.createLinearGradient(x0, topY - 5, x0 + bw, topY + 6);
  lid.addColorStop(0, "#475569");
  lid.addColorStop(0.5, "#94a3b8");
  lid.addColorStop(1, "#1e293b");
  ctx.fillStyle = lid;
  ctx.strokeStyle = "#0f172a";
  ctx.lineWidth = 2;
  ctx.beginPath();
  ctx.ellipse(cx, topY + 1, bw * 0.49, 6.5, 0, 0, Math.PI * 2);
  ctx.fill();
  ctx.stroke();

  // Fuse nozzle + hot ember tip
  ctx.fillStyle = "#cbd5e1";
  ctx.fillRect(cx - 2.5, topY - 7, 5, 7);
  ctx.fillStyle = "#fb923c";
  ctx.beginPath();
  ctx.arc(cx, topY - 8, 4.2, 0, Math.PI * 2);
  ctx.fill();
  ctx.fillStyle = "#ffffff";
  ctx.beginPath();
  ctx.arc(cx, topY - 8.5, 2, 0, Math.PI * 2);
  ctx.fill();

  if (flashWhite) {
    ctx.globalCompositeOperation = "source-atop";
    ctx.fillStyle = "rgba(255, 255, 255, 0.85)";
    ctx.fillRect(0, 0, w, h);
    ctx.globalCompositeOperation = "source-over";
  }
}

function drawWeaponCrate(ctx: CanvasRenderingContext2D, w: number, h: number, flashWhite: boolean): void {
  const cx = w * 0.5;
  const cy = h * 0.52;
  const size = 46;
  const x0 = cx - size / 2;
  const y0 = cy - size / 2;

  // Golden aura glow
  const aura = ctx.createRadialGradient(cx, cy, 8, cx, cy, 34);
  aura.addColorStop(0, "rgba(250, 204, 21, 0.45)");
  aura.addColorStop(1, "rgba(250, 204, 21, 0)");
  ctx.fillStyle = aura;
  ctx.beginPath();
  ctx.arc(cx, cy, 34, 0, Math.PI * 2);
  ctx.fill();

  // Outer titanium-gold case
  const bg = ctx.createLinearGradient(x0, y0, x0 + size, y0 + size);
  bg.addColorStop(0, "#334155");
  bg.addColorStop(0.5, "#1e293b");
  bg.addColorStop(1, "#0f172a");
  ctx.fillStyle = bg;
  ctx.strokeStyle = "#facc15";
  ctx.lineWidth = 3;
  roundRectPath(ctx, x0, y0, size, size, 9);
  ctx.fill();
  ctx.stroke();

  // Inner glowing gold-amber energy panel
  const panel = ctx.createLinearGradient(x0 + 6, y0 + 6, x0 + size - 6, y0 + size - 6);
  panel.addColorStop(0, "#fde047");
  panel.addColorStop(0.5, "#f59e0b");
  panel.addColorStop(1, "#b45309");
  ctx.fillStyle = panel;
  roundRectPath(ctx, x0 + 7, y0 + 7, size - 14, size - 14, 6);
  ctx.fill();

  // Stylized bold weapon / lightning chevron icon
  ctx.fillStyle = "#0f172a";
  ctx.beginPath();
  ctx.moveTo(cx + 3, cy - 11);
  ctx.lineTo(cx - 8, cy + 1);
  ctx.lineTo(cx - 1, cy + 1);
  ctx.lineTo(cx - 4, cy + 11);
  ctx.lineTo(cx + 9, cy - 2);
  ctx.lineTo(cx + 1, cy - 2);
  ctx.closePath();
  ctx.fill();

  // Corner gold rivets
  ctx.fillStyle = "#fef9c3";
  for (const [rx, ry] of [
    [x0 + 5, y0 + 5],
    [x0 + size - 5, y0 + 5],
    [x0 + 5, y0 + size - 5],
    [x0 + size - 5, y0 + size - 5],
  ] as const) {
    ctx.beginPath();
    ctx.arc(rx, ry, 2.3, 0, Math.PI * 2);
    ctx.fill();
  }

  if (flashWhite) {
    ctx.globalCompositeOperation = "source-atop";
    ctx.fillStyle = "rgba(255, 255, 255, 0.85)";
    ctx.fillRect(0, 0, w, h);
    ctx.globalCompositeOperation = "source-over";
  }
}

function drawBossChassis(ctx: CanvasRenderingContext2D, w: number, h: number, flashWhite: boolean): void {
  const cx = w * 0.5;
  const cy = h * 0.54;
  const outline = "#09040d";

  // Massive under-shadow
  const sh = ctx.createRadialGradient(cx, cy + 52, 14, cx, cy + 52, 112);
  sh.addColorStop(0, "rgba(4, 2, 12, 0.72)");
  sh.addColorStop(1, "rgba(4, 2, 12, 0)");
  ctx.fillStyle = sh;
  ctx.beginPath();
  ctx.ellipse(cx, cy + 52, 108, 28, 0, 0, Math.PI * 2);
  ctx.fill();

  // Heavy lower stabilizer legs
  for (const side of [-1, 1] as const) {
    const lx = cx + side * 60;
    ctx.fillStyle = "#1e1b2e";
    ctx.strokeStyle = outline;
    ctx.lineWidth = 3.5;
    roundRectPath(ctx, lx - 24, cy + 20, 48, 42, 8);
    ctx.fill();
    ctx.stroke();
    ctx.fillStyle = "#b91c1c";
    roundRectPath(ctx, lx - 16, cy + 28, 32, 16, 4);
    ctx.fill();
    ctx.fillStyle = "#facc15";
    ctx.fillRect(lx - 14, cy + 48, 28, 5);
  }

  // Wide terraced upper dark-steel fortress shoulders
  const hullGrad = ctx.createLinearGradient(cx - 98, cy - 48, cx + 98, cy + 36);
  hullGrad.addColorStop(0, "#1f1229");
  hullGrad.addColorStop(0.28, "#4c1d3d");
  hullGrad.addColorStop(0.5, "#6b1530");
  hullGrad.addColorStop(0.75, "#3b1029");
  hullGrad.addColorStop(1, "#180b1f");
  ctx.fillStyle = hullGrad;
  ctx.strokeStyle = outline;
  ctx.lineWidth = 4;
  ctx.beginPath();
  ctx.moveTo(cx - 94, cy - 28);
  ctx.lineTo(cx - 66, cy - 52);
  ctx.lineTo(cx + 66, cy - 52);
  ctx.lineTo(cx + 94, cy - 28);
  ctx.lineTo(cx + 84, cy + 34);
  ctx.lineTo(cx + 42, cy + 46);
  ctx.lineTo(cx - 42, cy + 46);
  ctx.lineTo(cx - 84, cy + 34);
  ctx.closePath();
  ctx.fill();
  ctx.stroke();

  // Layered crimson beveled chest armor plates
  const plateGrad = ctx.createLinearGradient(cx, cy - 44, cx, cy + 36);
  plateGrad.addColorStop(0, "#ef4444");
  plateGrad.addColorStop(0.5, "#be123c");
  plateGrad.addColorStop(1, "#7f1d1d");
  ctx.fillStyle = plateGrad;
  ctx.strokeStyle = "#fca5a5";
  ctx.lineWidth = 1.6;
  roundRectPath(ctx, cx - 64, cy - 36, 128, 66, 14);
  ctx.fill();
  ctx.stroke();

  // Industrial yellow-black hazard trim along bottom cowling
  ctx.save();
  roundRectPath(ctx, cx - 50, cy + 24, 100, 12, 4);
  ctx.clip();
  ctx.fillStyle = "#facc15";
  ctx.fillRect(cx - 50, cy + 24, 100, 12);
  ctx.fillStyle = "#0f172a";
  for (let hx = cx - 60; hx < cx + 60; hx += 14) {
    ctx.beginPath();
    ctx.moveTo(hx, cy + 36);
    ctx.lineTo(hx + 7, cy + 36);
    ctx.lineTo(hx + 13, cy + 24);
    ctx.lineTo(hx + 6, cy + 24);
    ctx.closePath();
    ctx.fill();
  }
  ctx.restore();

  // Glowing reactor exhaust vents on left & right shoulders
  for (const side of [-1, 1] as const) {
    const vx = cx + side * 66;
    ctx.fillStyle = "#0f172a";
    roundRectPath(ctx, vx - 14, cy - 28, 28, 30, 6);
    ctx.fill();
    for (let r = 0; r < 3; r++) {
      ctx.fillStyle = r === 0 ? "#fef08a" : "#fb923c";
      roundRectPath(ctx, vx - 10, cy - 23 + r * 9, 20, 5, 2);
      ctx.fill();
    }
  }

  // Swept Horned Battle Crown / Crest
  ctx.fillStyle = "#0f172a";
  ctx.strokeStyle = "#f43f5e";
  ctx.lineWidth = 2.5;
  ctx.beginPath();
  ctx.moveTo(cx - 42, cy - 42);
  ctx.lineTo(cx - 56, cy - 72);
  ctx.lineTo(cx - 18, cy - 54);
  ctx.lineTo(cx, cy - 66);
  ctx.lineTo(cx + 18, cy - 54);
  ctx.lineTo(cx + 56, cy - 72);
  ctx.lineTo(cx + 42, cy - 42);
  ctx.closePath();
  ctx.fill();
  ctx.stroke();

  // Central Reactor Eye Socket (iris drawn dynamically in scene for tracking!)
  ctx.fillStyle = "#090d1a";
  ctx.strokeStyle = "#facc15";
  ctx.lineWidth = 3.5;
  ctx.beginPath();
  ctx.arc(cx, cy - 5, 25, 0, Math.PI * 2);
  ctx.fill();
  ctx.stroke();

  const lensRing = ctx.createRadialGradient(cx, cy - 5, 6, cx, cy - 5, 21);
  lensRing.addColorStop(0, "#7c2d12");
  lensRing.addColorStop(0.7, "#991b1b");
  lensRing.addColorStop(1, "#1e1b4b");
  ctx.fillStyle = lensRing;
  ctx.beginPath();
  ctx.arc(cx, cy - 5, 21, 0, Math.PI * 2);
  ctx.fill();

  if (flashWhite) {
    ctx.globalCompositeOperation = "source-atop";
    ctx.fillStyle = "rgba(255, 236, 210, 0.44)";
    ctx.fillRect(0, 0, w, h);
    ctx.globalCompositeOperation = "source-over";
  }
}

function drawBossCannon(
  ctx: CanvasRenderingContext2D,
  w: number,
  h: number,
  side: -1 | 1,
  flashWhite: boolean,
): void {
  const cx = w * 0.5;
  const outline = "#09040d";

  // Heavy shoulder mount joint
  ctx.fillStyle = "#1e293b";
  ctx.strokeStyle = outline;
  ctx.lineWidth = 3;
  roundRectPath(ctx, cx - 22, 10, 44, 38, 10);
  ctx.fill();
  ctx.stroke();

  // Crimson shoulder armor shield
  ctx.fillStyle = "#dc2626";
  ctx.strokeStyle = "#fca5a5";
  ctx.lineWidth = 1.5;
  roundRectPath(ctx, cx - 18 + side * 3, 14, 34, 24, 6);
  ctx.fill();
  ctx.stroke();

  // Dual heavy plasma barrels pointing downward toward squad
  for (const bx of [cx - 11, cx + 3] as const) {
    const bGrad = ctx.createLinearGradient(bx, 0, bx + 9, 0);
    bGrad.addColorStop(0, "#0f172a");
    bGrad.addColorStop(0.5, "#475569");
    bGrad.addColorStop(1, "#0f172a");
    ctx.fillStyle = bGrad;
    ctx.strokeStyle = outline;
    ctx.lineWidth = 2.2;
    roundRectPath(ctx, bx, 42, 10, 56, 3);
    ctx.fill();
    ctx.stroke();
    // Glowing orange thermal cooling slots
    ctx.fillStyle = "#fb923c";
    ctx.fillRect(bx + 2.5, 52, 5, 6);
    ctx.fillRect(bx + 2.5, 64, 5, 6);
    // Glowing plasma muzzle core
    ctx.fillStyle = "#fef08a";
    ctx.fillRect(bx + 2, 92, 6, 5);
  }

  if (flashWhite) {
    ctx.globalCompositeOperation = "source-atop";
    ctx.fillStyle = "rgba(255, 236, 210, 0.44)";
    ctx.fillRect(0, 0, w, h);
    ctx.globalCompositeOperation = "source-over";
  }
}

function drawGlowOrb(ctx: CanvasRenderingContext2D, w: number, h: number): void {
  const cx = w * 0.5;
  const cy = h * 0.5;
  const grad = ctx.createRadialGradient(cx, cy, 1, cx, cy, w * 0.5);
  grad.addColorStop(0, "rgba(255, 255, 255, 1)");
  grad.addColorStop(0.28, "rgba(255, 255, 255, 0.72)");
  grad.addColorStop(0.65, "rgba(255, 255, 255, 0.18)");
  grad.addColorStop(1, "rgba(255, 255, 255, 0)");
  ctx.fillStyle = grad;
  ctx.fillRect(0, 0, w, h);
}

function drawBoltTexture(
  ctx: CanvasRenderingContext2D,
  w: number,
  h: number,
  outerHex: string,
  midHex: string,
): void {
  const cx = w * 0.5;
  const grad = ctx.createLinearGradient(cx, 2, cx, h - 2);
  grad.addColorStop(0, "#ffffff");
  grad.addColorStop(0.28, midHex);
  grad.addColorStop(0.75, outerHex);
  grad.addColorStop(1, "rgba(0,0,0,0)");
  ctx.fillStyle = grad;
  roundRectPath(ctx, cx - w * 0.34, 2, w * 0.68, h - 4, w * 0.34);
  ctx.fill();

  // Bright hot inner tracer filament
  const core = ctx.createLinearGradient(cx, 4, cx, h * 0.72);
  core.addColorStop(0, "#ffffff");
  core.addColorStop(0.6, "#ffffff");
  core.addColorStop(1, "rgba(255,255,255,0)");
  ctx.fillStyle = core;
  roundRectPath(ctx, cx - w * 0.15, 3, w * 0.3, h * 0.66, w * 0.15);
  ctx.fill();
}

export function bakeGateRushSprites(scene: Phaser.Scene): void {
  // 1. Hero Armored Cyber-Troopers (3 weapon tiers × 4 sprint frames)
  for (let tier = 0; tier <= 2; tier++) {
    for (let frame = 0; frame < 4; frame++) {
      bakeTexture(scene, `trooper-t${tier}-f${frame}`, 72, 72, (ctx, w, h) => {
        drawHeroTrooper(ctx, w, h, tier, frame);
      });
    }
  }

  // 2. Enemy Forces (Grunt, Riot-Shield Enforcer, Heavy Juggernaut Mech + Hit Flash)
  for (const variant of ["grunt", "shield", "mech"] as const) {
    const dim = variant === "mech" ? 88 : 72;
    for (let frame = 0; frame < 2; frame++) {
      bakeTexture(scene, `enemy-${variant}-f${frame}`, dim, dim, (ctx, w, h) => {
        drawEnemyUnit(ctx, w, h, variant, frame, false);
      });
    }
    bakeTexture(scene, `enemy-${variant}-hit`, dim, dim, (ctx, w, h) => {
      drawEnemyUnit(ctx, w, h, variant, 0, true);
    });
  }

  // 3. Explosive Red Barrel + Hit Flash
  bakeTexture(scene, "barrel-red", 64, 76, (ctx, w, h) => drawExplosiveBarrel(ctx, w, h, false));
  bakeTexture(scene, "barrel-hit", 64, 76, (ctx, w, h) => drawExplosiveBarrel(ctx, w, h, true));

  // 4. Golden Weapon Supply Crate + Hit Flash
  bakeTexture(scene, "crate-gold", 76, 76, (ctx, w, h) => drawWeaponCrate(ctx, w, h, false));
  bakeTexture(scene, "crate-hit", 76, 76, (ctx, w, h) => drawWeaponCrate(ctx, w, h, true));

  // 5. Giant Cyber-Titan Boss Mech Chassis + Twin Articulated Arm Cannons
  bakeTexture(scene, "boss-chassis", 260, 184, (ctx, w, h) => drawBossChassis(ctx, w, h, false));
  bakeTexture(scene, "boss-chassis-hit", 260, 184, (ctx, w, h) => drawBossChassis(ctx, w, h, true));
  bakeTexture(scene, "boss-arm-l", 80, 112, (ctx, w, h) => drawBossCannon(ctx, w, h, -1, false));
  bakeTexture(scene, "boss-arm-r", 80, 112, (ctx, w, h) => drawBossCannon(ctx, w, h, 1, false));
  bakeTexture(scene, "boss-arm-l-hit", 80, 112, (ctx, w, h) => drawBossCannon(ctx, w, h, -1, true));
  bakeTexture(scene, "boss-arm-r-hit", 80, 112, (ctx, w, h) => drawBossCannon(ctx, w, h, 1, true));

  // 6. FX Glow & Energy Tracer Bolts
  bakeTexture(scene, "fx-glow", 64, 64, drawGlowOrb);
  bakeTexture(scene, "fx-bolt-cyan", 18, 44, (ctx, w, h) => drawBoltTexture(ctx, w, h, "#0284c7", "#38bdf8"));
  bakeTexture(scene, "fx-bolt-gold", 20, 48, (ctx, w, h) => drawBoltTexture(ctx, w, h, "#f97316", "#fde047"));
  bakeTexture(scene, "fx-bolt-plasma", 22, 50, (ctx, w, h) => drawBoltTexture(ctx, w, h, "#a855f7", "#f472b6"));
  bakeTexture(scene, "fx-bolt-pierce", 24, 58, (ctx, w, h) => drawBoltTexture(ctx, w, h, "#ec4899", "#fef08a"));
}
