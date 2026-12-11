import type { ClosedCircuitTrack } from './track';
import type { RacerState } from './types';

export interface MinimapRenderer {
  render: (racers: RacerState[]) => void;
}

export function createMinimapRenderer(
  canvas: HTMLCanvasElement,
  track: ClosedCircuitTrack,
): MinimapRenderer {
  const ctx = canvas.getContext('2d')!;
  const w = canvas.width;
  const h = canvas.height;
  const pad = 16;

  // Compute track bounding box for auto-centered projection
  let minX = Infinity;
  let maxX = -Infinity;
  let minZ = Infinity;
  let maxZ = -Infinity;
  const stride = 8;
  const pts: Array<{ x: number; z: number }> = [];

  for (let i = 0; i < track.samples.length; i += stride) {
    const p = track.samples[i].pos;
    pts.push({ x: p.x, z: p.z });
    if (p.x < minX) minX = p.x;
    if (p.x > maxX) maxX = p.x;
    if (p.z < minZ) minZ = p.z;
    if (p.z > maxZ) maxZ = p.z;
  }

  const spanX = Math.max(1, maxX - minX);
  const spanZ = Math.max(1, maxZ - minZ);
  const scale = Math.min((w - pad * 2) / spanX, (h - pad * 2) / spanZ);
  const offX = (w - spanX * scale) * 0.5 - minX * scale;
  const offY = (h - spanZ * scale) * 0.5 - minZ * scale;

  const toCanvasX = (wx: number) => wx * scale + offX;
  const toCanvasY = (wz: number) => wz * scale + offY;

  const sfSmp = track.sampleAtS(0);
  const sfX = toCanvasX(sfSmp.pos.x);
  const sfY = toCanvasY(sfSmp.pos.z);
  const sfNx = sfSmp.right.x;
  const sfNy = sfSmp.right.z;

  const render = (racers: RacerState[]) => {
    ctx.clearRect(0, 0, w, h);

    // Subtle dark street-art backing outline
    ctx.lineJoin = 'round';
    ctx.lineCap = 'round';

    ctx.beginPath();
    pts.forEach((p, idx) => {
      const cx = toCanvasX(p.x);
      const cy = toCanvasY(p.z);
      if (idx === 0) ctx.moveTo(cx, cy);
      else ctx.lineTo(cx, cy);
    });
    ctx.closePath();

    ctx.strokeStyle = 'rgba(5, 8, 16, 0.85)';
    ctx.lineWidth = 8.5;
    ctx.stroke();

    ctx.strokeStyle = 'rgba(130, 175, 230, 0.52)';
    ctx.lineWidth = 4.2;
    ctx.stroke();

    // Start/Finish tick
    ctx.beginPath();
    ctx.moveTo(sfX - sfNx * 6, sfY - sfNy * 6);
    ctx.lineTo(sfX + sfNx * 6, sfY + sfNy * 6);
    ctx.strokeStyle = '#c8ff2e';
    ctx.lineWidth = 3;
    ctx.stroke();

    // Draw AI rivals first
    for (const r of racers) {
      if (r.isPlayer) continue;
      const rx = toCanvasX(r.pos.x);
      const ry = toCanvasY(r.pos.z);
      ctx.beginPath();
      ctx.arc(rx, ry, 4.3, 0, Math.PI * 2);
      ctx.fillStyle = r.colorHex;
      ctx.fill();
      ctx.lineWidth = 1.6;
      ctx.strokeStyle = '#05070e';
      ctx.stroke();
    }

    // Draw Player directional arrow on top
    const player = racers.find((r) => r.isPlayer);
    if (player) {
      const px = toCanvasX(player.pos.x);
      const py = toCanvasY(player.pos.z);
      // Forward vector in XZ: (-sin(heading), -cos(heading))
      const fx = -Math.sin(player.heading);
      const fz = -Math.cos(player.heading);
      const ang = Math.atan2(fz, fx);

      ctx.save();
      ctx.translate(px, py);
      ctx.rotate(ang);
      ctx.beginPath();
      ctx.moveTo(7.5, 0);
      ctx.lineTo(-5.5, -5.0);
      ctx.lineTo(-2.8, 0);
      ctx.lineTo(-5.5, 5.0);
      ctx.closePath();
      ctx.fillStyle = '#c8ff2e';
      ctx.fill();
      ctx.lineWidth = 1.8;
      ctx.strokeStyle = '#05070e';
      ctx.stroke();
      ctx.restore();
    }
  };

  return { render };
}
