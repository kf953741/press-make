import * as T from "three";
import type { DriftTier } from "./race";

interface Particle {
  active: boolean;
  x: number;
  y: number;
  z: number;
  vx: number;
  vy: number;
  vz: number;
  life: number;
  maxLife: number;
  scale: number;
  gravity: number;
  mesh: T.Mesh;
  mat: T.MeshBasicMaterial;
}

export type BoostFlamePalette = "none" | "blue" | "gold" | "purple";

export const DRIFT_TIER_COLORS: Record<DriftTier, number> = {
  0: 0xffe8a3,
  1: 0x38e8ff, // Lv1 Blue sparks
  2: 0xff9d2e, // Lv2 Orange-Gold sparks
  3: 0xd95cff, // Lv3 Purple-Gold ultra sparks
};

const FLAME_COLORS: Record<Exclude<BoostFlamePalette, "none">, { outer: number; inner: number }> = {
  blue: { outer: 0x2de5ff, inner: 0xe6ffff },
  gold: { outer: 0xff8c24, inner: 0xfff099 },
  purple: { outer: 0xc84bff, inner: 0xffd86b },
};

export type ArcadeEffects = ReturnType<typeof createArcadeEffects>;

export function createArcadeEffects(
  scene: T.Scene,
  heroBody: T.Object3D,
  carRoots: readonly T.Object3D[],
  speedCanvas: HTMLCanvasElement,
  reducedMotion: boolean,
) {
  const root = new T.Group();
  root.name = "ArcadeRaceVFX";
  scene.add(root);

  // Deterministic visual PRNG for particle scatter
  let rng = 0x9e3779b9;
  const rand = () => {
    rng = (Math.imul(rng, 1664525) + 1013904223) >>> 0;
    return rng / 4294967296;
  };

  // 1. Pooled 3D sparks / shatter shards / pulse explosion particles
  const particleGeo = new T.OctahedronGeometry(0.14, 0);
  const particles: Particle[] = Array.from({ length: 96 }, () => {
    const mat = new T.MeshBasicMaterial({
      color: 0xffffff,
      transparent: true,
      opacity: 1,
      blending: T.AdditiveBlending,
      depthWrite: false,
    });
    const mesh = new T.Mesh(particleGeo, mat);
    mesh.visible = false;
    root.add(mesh);
    return {
      active: false,
      x: 0, y: 0, z: 0,
      vx: 0, vy: 0, vz: 0,
      life: 0, maxLife: 0.4,
      scale: 1, gravity: 9,
      mesh, mat,
    };
  });

  function spawnParticle(
    x: number, y: number, z: number,
    vx: number, vy: number, vz: number,
    colorHex: number,
    life = 0.35,
    scale = 1,
    gravity = 9.5,
  ) {
    const slot = particles.find((p) => !p.active);
    if (!slot) return;
    slot.active = true;
    slot.x = x; slot.y = y; slot.z = z;
    slot.vx = vx; slot.vy = vy; slot.vz = vz;
    slot.life = life; slot.maxLife = life;
    slot.scale = scale; slot.gravity = gravity;
    slot.mat.color.setHex(colorHex);
    slot.mat.opacity = 1;
    slot.mesh.position.set(x, y, z);
    slot.mesh.scale.setScalar(scale);
    slot.mesh.visible = true;
  }

  // 1b. Subtle translucent tire smoke mist (lightweight, stays low near road, never obstructs camera)
  const smokeGeo = new T.SphereGeometry(0.24, 7, 6);
  const smokes = Array.from({ length: 24 }, () => {
    const mat = new T.MeshBasicMaterial({
      color: 0xdce6f5,
      transparent: true,
      opacity: 0,
      depthWrite: false,
    });
    const mesh = new T.Mesh(smokeGeo, mat);
    mesh.visible = false;
    root.add(mesh);
    return { active: false, x: 0, y: 0, z: 0, vx: 0, vy: 0, vz: 0, life: 0, maxLife: 0.38, mesh, mat };
  });

  function spawnSmoke(x: number, y: number, z: number, vx: number, vy: number, vz: number) {
    const slot = smokes.find((s) => !s.active);
    if (!slot) return;
    slot.active = true;
    slot.x = x; slot.y = y; slot.z = z;
    slot.vx = vx; slot.vy = vy; slot.vz = vz;
    slot.life = 0.34;
    slot.maxLife = 0.34;
    slot.mesh.position.set(x, y, z);
    slot.mesh.scale.setScalar(0.55);
    slot.mat.opacity = 0.24;
    slot.mesh.visible = true;
  }

  // 2. Dual Exhaust Turbo Flames attached directly to hero kart body
  const flameGroup = new T.Group();
  flameGroup.name = "HeroExhaustFlames";
  heroBody.add(flameGroup);

  const outerFlameGeo = new T.ConeGeometry(0.17, 1.05, 8, 1, true);
  outerFlameGeo.rotateX(Math.PI / 2);
  outerFlameGeo.translate(0, 0, 0.52);

  const innerFlameGeo = new T.ConeGeometry(0.095, 0.68, 8, 1, true);
  innerFlameGeo.rotateX(Math.PI / 2);
  innerFlameGeo.translate(0, 0, 0.34);

  const outerFlameMat = new T.MeshBasicMaterial({
    color: 0x2de5ff,
    transparent: true,
    opacity: 0.88,
    blending: T.AdditiveBlending,
    depthWrite: false,
    side: T.DoubleSide,
  });
  const innerFlameMat = new T.MeshBasicMaterial({
    color: 0xffffff,
    transparent: true,
    opacity: 0.95,
    blending: T.AdditiveBlending,
    depthWrite: false,
    side: T.DoubleSide,
  });

  const exhaustOffsets: readonly [number, number, number][] = [
    [-0.46, 0.48, 1.48],
    [0.46, 0.48, 1.48],
  ];
  const flamePairs = exhaustOffsets.map(([x, y, z]) => {
    const holder = new T.Group();
    holder.position.set(x, y, z);
    const outer = new T.Mesh(outerFlameGeo, outerFlameMat);
    const inner = new T.Mesh(innerFlameGeo, innerFlameMat);
    holder.add(outer, inner);
    holder.visible = false;
    flameGroup.add(holder);
    return holder;
  });

  // 3. Expanding ring burst (boost pad / pulse hit / shield block)
  const ringGeo = new T.TorusGeometry(0.85, 0.085, 8, 28);
  ringGeo.rotateX(Math.PI / 2);
  const rings = Array.from({ length: 4 }, () => {
    const mat = new T.MeshBasicMaterial({
      color: 0x52f7d8,
      transparent: true,
      opacity: 0,
      blending: T.AdditiveBlending,
      depthWrite: false,
    });
    const mesh = new T.Mesh(ringGeo, mat);
    mesh.visible = false;
    root.add(mesh);
    return { active: false, life: 0, maxLife: 0.45, mesh, mat };
  });

  function spawnRing(x: number, y: number, z: number, colorHex: number, duration = 0.42) {
    const r = rings.find((item) => !item.active);
    if (!r) return;
    r.active = true;
    r.life = duration;
    r.maxLife = duration;
    r.mat.color.setHex(colorHex);
    r.mat.opacity = 0.92;
    r.mesh.position.set(x, y, z);
    r.mesh.scale.setScalar(0.5);
    r.mesh.visible = true;
  }

  // 4. Translucent Plasma Shield domes for all 4 karts
  const shieldGeo = new T.IcosahedronGeometry(1.58, 2);
  const shieldWireGeo = new T.EdgesGeometry(new T.IcosahedronGeometry(1.61, 1));
  const shieldDomes = carRoots.map((carRoot) => {
    const g = new T.Group();
    g.position.set(0, 0.92, 0);
    const shellMat = new T.MeshBasicMaterial({
      color: 0x4effc6,
      transparent: true,
      opacity: 0.22,
      blending: T.AdditiveBlending,
      depthWrite: false,
      side: T.DoubleSide,
    });
    const wireMat = new T.LineBasicMaterial({
      color: 0x8dffee,
      transparent: true,
      opacity: 0.52,
    });
    g.add(new T.Mesh(shieldGeo, shellMat), new T.LineSegments(shieldWireGeo, wireMat));
    g.visible = false;
    carRoot.add(g);
    return { group: g, shellMat, wireMat };
  });

  // 5. Screen-space radial speed lines overlay
  const speedCtx = speedCanvas.getContext("2d");
  const speedLines = Array.from({ length: 28 }, (_, i) => ({
    angle: (i / 28) * Math.PI * 2 + (i % 3) * 0.04,
    phase: (i * 0.37) % 1,
    width: 1.2 + (i % 3) * 0.75,
    length: 0.14 + (i % 4) * 0.055,
  }));

  let clock = 0;
  let sparkAccum = 0;
  let pulseTrailAccum = 0;

  function emitDriftSparks(
    x: number, y: number, z: number,
    heading: number,
    tier: DriftTier,
    dt: number,
  ) {
    const rate = tier === 3 ? 72 : tier === 2 ? 56 : tier === 1 ? 42 : 24;
    sparkAccum += dt * rate;
    const fwdX = -Math.sin(heading);
    const fwdZ = -Math.cos(heading);
    const rightX = Math.cos(heading);
    const rightZ = -Math.sin(heading);
    const mainColor = DRIFT_TIER_COLORS[tier];

    while (sparkAccum >= 1) {
      sparkAccum -= 1;
      for (const side of [-1, 1] as const) {
        const wx = x - fwdX * 1.05 + rightX * side * 0.92;
        const wy = y + 0.22;
        const wz = z - fwdZ * 1.05 + rightZ * side * 0.92;
        const spread = (rand() - 0.5) * 4.2;
        const back = 5.0 + rand() * 5.2;
        const vx = -fwdX * back + rightX * (side * 2.1 + spread);
        const vy = 2.0 + rand() * (tier >= 2 ? 4.4 : 2.8);
        const vz = -fwdZ * back + rightZ * (side * 2.1 + spread);
        const color = tier === 3 && rand() > 0.5 ? 0xffd84d : mainColor;
        const size = tier === 3 ? 1.65 : tier === 2 ? 1.38 : tier === 1 ? 1.15 : 0.85;
        spawnParticle(wx, wy, wz, vx, vy, vz, color, 0.24 + rand() * 0.16, size, 10.5);
        if (rand() < 0.22) {
          spawnSmoke(wx, wy + 0.08, wz, -fwdX * 1.6 + rightX * side * 0.8, 0.65, -fwdZ * 1.6 + rightZ * side * 0.8);
        }
      }
    }
  }

  function emitRevSparks(x: number, y: number, z: number, heading: number, dt: number) {
    sparkAccum += dt * 24;
    const fwdX = -Math.sin(heading);
    const fwdZ = -Math.cos(heading);
    const rightX = Math.cos(heading);
    const rightZ = -Math.sin(heading);
    while (sparkAccum >= 1) {
      sparkAccum -= 1;
      const side = rand() > 0.5 ? 1 : -1;
      const ex = x - fwdX * 1.48 + rightX * side * 0.46;
      const ey = y + 0.48;
      const ez = z - fwdZ * 1.48 + rightZ * side * 0.46;
      spawnParticle(
        ex, ey, ez,
        -fwdX * (4 + rand() * 3) + (rand() - 0.5) * 2,
        1.2 + rand() * 1.8,
        -fwdZ * (4 + rand() * 3) + (rand() - 0.5) * 2,
        rand() > 0.4 ? 0xffbb44 : 0x55f0ff,
        0.18 + rand() * 0.1,
        0.75,
        8,
      );
    }
  }

  function emitItemBoxShatter(x: number, y: number, z: number) {
    const palette = [0x38f3ff, 0xc56bff, 0xff68a8, 0xffda55, 0x58ffbf];
    for (let i = 0; i < 14; i++) {
      const a = (i / 14) * Math.PI * 2 + rand() * 0.3;
      const spd = 3.5 + rand() * 5.5;
      spawnParticle(
        x, y, z,
        Math.cos(a) * spd,
        2.6 + rand() * 4.2,
        Math.sin(a) * spd,
        palette[i % palette.length]!,
        0.42 + rand() * 0.22,
        1.25,
        12,
      );
    }
    spawnRing(x, y - 0.3, z, 0x52f7ff, 0.36);
  }

  function emitImpactSparks(x: number, y: number, z: number, colorHex = 0xffc84a, count = 12) {
    for (let i = 0; i < count; i++) {
      const a = rand() * Math.PI * 2;
      const spd = 3.2 + rand() * 6.4;
      spawnParticle(
        x, y, z,
        Math.cos(a) * spd,
        2.0 + rand() * 4.5,
        Math.sin(a) * spd,
        colorHex,
        0.28 + rand() * 0.18,
        1.05,
        13,
      );
    }
  }

  function emitPulseExplosion(x: number, y: number, z: number, blockedByShield: boolean) {
    emitImpactSparks(x, y, z, blockedByShield ? 0x58ffbf : 0x38f3ff, 14);
    emitImpactSparks(x, y, z, blockedByShield ? 0xffffff : 0xff5ac8, 10);
    spawnRing(x, y, z, blockedByShield ? 0x58ffbf : 0xff5ac8, 0.48);
  }

  function emitBoostPadPulse(x: number, y: number, z: number) {
    spawnRing(x, y + 0.15, z, 0x52f7d8, 0.38);
    emitImpactSparks(x, y + 0.3, z, 0x52f7d8, 8);
  }

  function drawSpeedLines(intensity: number, palette: BoostFlamePalette, dt: number) {
    if (!speedCtx) return;
    const w = speedCanvas.width;
    const h = speedCanvas.height;
    speedCtx.clearRect(0, 0, w, h);
    if (reducedMotion || intensity <= 0.04 || w <= 0 || h <= 0) return;

    const cx = w * 0.5;
    const cy = h * 0.48;
    const maxR = Math.hypot(cx, cy);
    const stroke =
      palette === "purple" ? "rgba(218, 128, 255," :
      palette === "gold" ? "rgba(255, 206, 98," :
      "rgba(122, 245, 255,";

    speedCtx.save();
    speedCtx.lineCap = "round";
    for (const line of speedLines) {
      line.phase = (line.phase + dt * (2.6 + intensity * 3.4)) % 1;
      const outer = maxR * (0.68 + line.phase * 0.42);
      const inner = Math.max(maxR * 0.48, outer - maxR * line.length * (0.6 + intensity * 0.8));
      const alpha = Math.sin(line.phase * Math.PI) * intensity * 0.52;
      if (alpha <= 0.01) continue;
      const cos = Math.cos(line.angle);
      const sin = Math.sin(line.angle);
      speedCtx.strokeStyle = `${stroke}${alpha.toFixed(3)})`;
      speedCtx.lineWidth = line.width * (0.85 + intensity * 0.65);
      speedCtx.beginPath();
      speedCtx.moveTo(cx + cos * inner, cy + sin * inner);
      speedCtx.lineTo(cx + cos * outer, cy + sin * outer);
      speedCtx.stroke();
    }
    speedCtx.restore();
  }

  function update(params: {
    dt: number;
    playerX: number;
    playerY: number;
    playerZ: number;
    playerHeading: number;
    playerSpeedKmh: number;
    playerDrifting: boolean;
    playerDriftTier: DriftTier;
    playerRevving: boolean;
    boostIntensity: number;
    flamePalette: BoostFlamePalette;
    shieldTimers: readonly number[];
    projectiles: ReadonlyArray<{ x: number; y: number; z: number }>;
  }) {
    const dt = params.dt;
    clock += dt;

    // 1. Drift sparks or countdown rev sparks
    if (params.playerDrifting && params.playerSpeedKmh > 35) {
      emitDriftSparks(params.playerX, params.playerY, params.playerZ, params.playerHeading, params.playerDriftTier, dt);
    } else if (params.playerRevving) {
      emitRevSparks(params.playerX, params.playerY, params.playerZ, params.playerHeading, dt);
    } else {
      sparkAccum = 0;
    }

    // 2. Projectile neon trail
    if (params.projectiles.length > 0) {
      pulseTrailAccum += dt * 42;
      while (pulseTrailAccum >= 1) {
        pulseTrailAccum -= 1;
        for (const proj of params.projectiles) {
          spawnParticle(
            proj.x + (rand() - 0.5) * 0.25,
            proj.y + (rand() - 0.5) * 0.2,
            proj.z + (rand() - 0.5) * 0.25,
            (rand() - 0.5) * 1.4,
            0.5 + rand() * 0.8,
            (rand() - 0.5) * 1.4,
            rand() > 0.4 ? 0x38f3ff : 0xff5ac8,
            0.22,
            0.85,
            1.5,
          );
        }
      }
    } else {
      pulseTrailAccum = 0;
    }

    // 3. Exhaust turbo flames
    const showFlames = params.boostIntensity > 0.08 && params.flamePalette !== "none";
    if (showFlames) {
      const colors = FLAME_COLORS[params.flamePalette as Exclude<BoostFlamePalette, "none">];
      outerFlameMat.color.setHex(colors.outer);
      innerFlameMat.color.setHex(colors.inner);
      const flicker = 0.84 + Math.sin(clock * 48) * 0.16;
      const lenScale = (0.72 + params.boostIntensity * 1.05) * flicker;
      const radScale = 0.85 + params.boostIntensity * 0.45;
      for (const holder of flamePairs) {
        holder.visible = true;
        holder.scale.set(radScale, radScale, lenScale);
      }
    } else {
      for (const holder of flamePairs) holder.visible = false;
    }

    // 4. Plasma shield domes
    for (let i = 0; i < shieldDomes.length; i++) {
      const dome = shieldDomes[i]!;
      const t = params.shieldTimers[i] ?? 0;
      if (t > 0) {
        dome.group.visible = true;
        dome.group.rotation.y += dt * 1.6;
        dome.group.rotation.x += dt * 0.7;
        const blink = t < 1.3 ? 0.5 + 0.5 * Math.sin(clock * 26) : 1;
        dome.shellMat.opacity = (0.18 + 0.06 * Math.sin(clock * 7)) * blink;
        dome.wireMat.opacity = 0.52 * blink;
      } else {
        dome.group.visible = false;
      }
    }

    // 5. Update pooled 3D particles
    for (const p of particles) {
      if (!p.active) continue;
      p.life -= dt;
      if (p.life <= 0) {
        p.active = false;
        p.mesh.visible = false;
        continue;
      }
      p.vy -= p.gravity * dt;
      p.x += p.vx * dt;
      p.y = Math.max(0.06, p.y + p.vy * dt);
      p.z += p.vz * dt;
      const frac = p.life / p.maxLife;
      p.mesh.position.set(p.x, p.y, p.z);
      p.mesh.scale.setScalar(p.scale * (0.35 + frac * 0.85));
      p.mesh.rotation.x += dt * 8;
      p.mesh.rotation.y += dt * 10;
      p.mat.opacity = frac;
    }

    // 5b. Update subtle drift smoke puffs
    for (const sm of smokes) {
      if (!sm.active) continue;
      sm.life -= dt;
      if (sm.life <= 0) {
        sm.active = false;
        sm.mesh.visible = false;
        continue;
      }
      const p = 1 - sm.life / sm.maxLife;
      sm.x += sm.vx * dt;
      sm.y += sm.vy * dt;
      sm.z += sm.vz * dt;
      sm.mesh.position.set(sm.x, sm.y, sm.z);
      sm.mesh.scale.setScalar(0.55 + p * 0.95);
      sm.mat.opacity = (1 - p) * 0.22;
    }

    // 6. Update ring bursts
    for (const r of rings) {
      if (!r.active) continue;
      r.life -= dt;
      if (r.life <= 0) {
        r.active = false;
        r.mesh.visible = false;
        continue;
      }
      const progress = 1 - r.life / r.maxLife;
      r.mesh.scale.setScalar(0.55 + progress * 2.8);
      r.mat.opacity = (1 - progress) * 0.85;
    }

    // 7. Screen-space speed lines
    const speedFactor = Math.max(0, (params.playerSpeedKmh - 145) / 85);
    const lineIntensity = Math.min(1, Math.max(params.boostIntensity * 0.95, speedFactor * 0.55));
    drawSpeedLines(lineIntensity, params.flamePalette === "none" ? "blue" : params.flamePalette, dt);
  }

  function resizeSpeedCanvas(width: number, height: number) {
    speedCanvas.width = Math.max(1, Math.floor(width));
    speedCanvas.height = Math.max(1, Math.floor(height));
  }

  function reset() {
    sparkAccum = 0;
    pulseTrailAccum = 0;
    for (const p of particles) {
      p.active = false;
      p.mesh.visible = false;
    }
    for (const sm of smokes) {
      sm.active = false;
      sm.mesh.visible = false;
    }
    for (const r of rings) {
      r.active = false;
      r.mesh.visible = false;
    }
    for (const holder of flamePairs) holder.visible = false;
    for (const dome of shieldDomes) dome.group.visible = false;
    if (speedCtx) speedCtx.clearRect(0, 0, speedCanvas.width, speedCanvas.height);
  }

  return {
    update,
    emitItemBoxShatter,
    emitImpactSparks,
    emitPulseExplosion,
    emitBoostPadPulse,
    resizeSpeedCanvas,
    reset,
  };
}
