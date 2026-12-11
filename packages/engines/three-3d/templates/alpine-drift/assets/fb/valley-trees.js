const TAU = 2 * Math.PI;
const GOLDEN = Math.PI * (3 - Math.sqrt(5));

export const conifers = [
  { reach: 3.25, start: 0.19, lean: 0.35, tiers: 10 },
  { reach: 2.35, start: 0.14, lean: -0.42, tiers: 11 },
  { reach: 3.45, start: 0.29, lean: 1.05, tiers: 8 },
];
export const broadleaves = [
  { height: 9.8, reach: 6.3, trunk: 0.47, branches: 11 },
  { height: 11.7, reach: 4.5, trunk: 0.35, branches: 10 },
  { height: 4.8, reach: 3.9, trunk: 0.22, branches: 7 },
];

const add = (a, b) => a.map((v, i) => v + b[i]);
const sub = (a, b) => a.map((v, i) => v - b[i]);
const scale = (a, s) => a.map(v => v * s);
const unit = a => scale(a, 1 / (Math.hypot(...a) || 1));
const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const along = (a, b, t) => add(a, scale(sub(b, a), t));
const radial = (heading, r, y = 0) => [Math.cos(heading) * r, y, Math.sin(heading) * r];

function limb(g, path, sides, height, phase) {
  let previous = null, distance = 0;
  for (let i = 0; i < path.length; i++) {
    const [x, y, z, radius] = path[i];
    const axis = unit(sub(path[Math.min(path.length - 1, i + 1)].slice(0, 3), path[Math.max(0, i - 1)].slice(0, 3)));
    const u = unit(cross(Math.abs(axis[1]) < 0.96 ? [0, 1, 0] : [1, 0, 0], axis));
    const v = cross(axis, u);
    if (i) distance += Math.hypot(...sub([x, y, z], path[i - 1].slice(0, 3)));
    const row = [];
    for (let j = 0; j <= sides; j++) {
      const ang = j * TAU / sides;
      const bevel = 1 + Math.cos(ang * 3 + phase) * 0.085 + Math.sin(ang * 5 + phase) * 0.06;
      const n = add(scale(u, Math.cos(ang)), scale(v, Math.sin(ang)));
      const point = add([x, y, z], scale(n, radius * bevel));
      const shade = 0.64 + 0.31 * Math.min(1, (y + 1) * 0.7);
      row.push(g.v(...point, [shade, 0, -1], [Math.max(0, y / height) ** 2 * 0.32, 0, j / sides * 1.4, distance * 0.72 + phase], n));
    }
    if (previous) for (let j = 0; j < sides; j++) g.quad(previous[j], previous[j + 1], row[j + 1], row[j]);
    previous = row;
  }
}

function spray(g, root, tip, width, roll, tile, height, ao, detailed, flip) {
  const axis = unit(sub(tip, root));
  const across = unit(cross(axis, Math.abs(axis[1]) > 0.92 ? [1, 0, 0] : [0, 1, 0]));
  const up = unit(cross(across, axis));
  const span = add(scale(across, Math.cos(roll)), scale(up, Math.sin(roll)));
  const half = scale(span, width * 0.5);
  // An upright texture has its stem at the bottom of the tile.
  const tx = tile % 4, ty = Math.floor(tile / 4);
  const uv = (u, t) => [(tx + (flip ? 1 - u : u)) / 4 + (u === Number(flip) ? 0.0005 : -0.0005), 1 - (ty + 0.998 - t * 0.996) / 2];
  const normal = unit(add(scale(cross(axis, span), 0.4), [0, 0.83, 0]));
  const point = (t, u) => {
    const p = add(along(root, tip, t), scale(half, (2 * u - 1) * (t === 0.5 ? 1 : 0.98)));
    if (t === 0.5) p[1] += width * 0.08;
    return g.v(...p, [ao * (0.84 + 0.16 * t), roll, tile],
      [Math.min(1.2, (Math.max(0, p[1]) / height) ** 1.7 * 0.66 + t * 0.25), t, ...uv(u, t)], normal);
  };
  const a = point(0, 0), b = point(0, 1), c = point(1, 1), d = point(1, 0);
  if (detailed) {
    const m = point(0.5, 0), n = point(0.5, 1);
    g.quad(a, b, n, m);
    g.quad(m, n, c, d);
  } else {
    g.quad(a, b, c, d);
  }
}

export function makeConifer(g, variant, lod, height, rand) {
  const s = conifers[variant];
  const stem = y => [s.lean * (Math.max(0, y) / height) ** 1.3 + 0.085 * Math.sin(y), y, Math.sin(y * 0.45) * 0.19];
  const near = lod === 0, middle = lod === 1;
  const rings = near ? 10 : middle ? 6 : 3;
  const trunk = [[0, -0.94, 0, 0.35]];
  for (let i = 0; i <= rings; i++) {
    const t = i / rings;
    trunk.push([...stem(t * height), 0.027 + 0.253 * (1 - t) ** 1.28 + 0.06 * Math.exp(-t * 26)]);
  }
  limb(g, trunk, near ? 9 : middle ? 6 : 5, height, variant);
  const tiers = near ? s.tiers : middle ? 8 : 6;
  const sunSide = rand() * TAU;
  for (let tier = 0; tier < tiers; tier++) {
    const t = tier / (tiers - 0.2);
    const base = height * (s.start + t * (0.96 - s.start));
    const count = near ? 5 : 4;
    for (let j = 0; j < count; j++) {
      const a = sunSide + j * TAU / count + tier * GOLDEN + (rand() - 0.5) * 0.65;
      const reach = s.reach * (1 - t * 0.92) ** 0.92 * (0.76 + rand() * 0.49);
      const y = base + (rand() - 0.5) * 0.64;
      const root = stem(y);
      const elbow = add(root, radial(a + 0.09, reach * 0.53, -reach * (0.06 + rand() * 0.1)));
      const tip = add(root, radial(a, reach * 1.11, reach * (0.09 + t * 0.3)));
      if (near && t < 0.9 && j % 5 !== 4) {
        const end = along(elbow, tip, 0.42 + rand() * 0.19);
        limb(g, [[...root, 0.064 * (1 - t) + 0.016], [...elbow, 0.025 * (1 - t) + 0.011],
          [...end, 0.004]], 5, height, a);
      }
      const tile = (j + tier + variant) % 3;
      const snowy = rand() > 0.23 + 0.16 * Math.sin(a);
      spray(g, along(root, elbow, 0.27), tip, reach * (0.68 + rand() * 0.35), (rand() - 0.5) * 1.52, tile + (snowy ? 3 : 0), height, 0.74 + rand() * 0.23, near, (j & 1) !== 0);
      const fine = near ? 4 : middle ? 3 : 2;
      for (let k = 0; k < fine; k++) {
        const sign = k % 2 ? 1 : -1;
        const start = along(root, elbow, 0.21 + k * 0.19);
        const end = add(start, radial(a + sign * (0.28 + rand() * 0.59), reach * (0.73 - k * 0.06),
          reach * ((k % 2 ? 0.34 : -0.23) + rand() * 0.19)));
        spray(g, start, end, reach * (0.43 + rand() * 0.16), sign * (0.56 + rand() * 0.72),
          tile + (snowy && k !== 1 ? 3 : 0), height, 0.65 + rand() * 0.31, near, sign > 0);
      }
    }
  }
  for (let i = 0; i < 3; i++) {
    const a = sunSide + i * TAU / 3;
    const tip = add(stem(height), radial(a, 0.18, 0.34));
    spray(g, add(stem(height * 0.88), radial(a, 0.43)), tip, 0.84, 0.3, (variant + i) % 3 + 3, height, 0.98, near, i > 0);
  }
  return g.build();
}

export function makeBroadleaf(g, variant, lod, rand) {
  const { height, reach, trunk, branches } = broadleaves[variant];
  const scrub = variant === 2, near = lod === 0, middle = lod === 1;
  const angle = rand() * TAU, lean = (0.55 + rand() * 0.75) * (scrub ? 0.58 : 1);
  const stem = t => radial(angle + Math.sin(t * 5) * 0.45, lean * t * t, t * height);
  limb(g, [[0, -1.05, 0, trunk * 1.4], [0, 0.16, 0, trunk * 1.15], ...[0.18, 0.33, 0.51, 0.7, 0.86, 0.95].map(t => [...stem(t), trunk * (1 - t) ** 1.12])],
    near ? 10 : middle ? 7 : 5, height, variant);
  if (near) for (let j = 0; j < (scrub ? 3 : 5); j++) {
    const a = j * GOLDEN + angle;
    const length = trunk * (2.3 + rand() * 1.9);
    limb(g, [[0, 0.35, 0, trunk * 0.52], [...radial(a, length * 0.43, 0), trunk * 0.31],
      [...radial(a + .12, length, -0.54), trunk * 0.08]], 5, height, a);
  }
  const count = near ? branches : middle ? branches - 2 : 6;
  for (let i = 0; i < count; i++) {
    const t = i / (count - 0.5);
    const a = i * GOLDEN + angle + (rand() - 0.5) * 0.4;
    const r = reach * (0.5 + rand() * 0.23) * (1 - t * .47);
    const root = stem((scrub ? .20 : .33) + t * .47);
    const end = add(stem(.65 + t * .29), radial(a, r, (rand() - .58) * height * .13));
    const fork = add(along(root, end, 0.62), radial(a + 0.7, r * 0.16, -height * .08));
    if (near || middle) {
      const joints = near ? 6 : 4;
      const bark = [];
      for (let j = 0; j <= joints; j++) {
        const u = j / joints;
        const center = along(along(root, fork, u), along(fork, end, u), u);
        bark.push([...center, trunk * (0.058 + 0.50 * (1 - t * 0.56) * (1 - u) ** 1.25)]);
      }
      limb(g, bark, near ? 8 : 5, height, a);
    }
    const sprays = near ? (scrub ? 15 : 20) : middle ? 12 : 9;
    for (let j = 0; j < sprays; j++) {
      const sign = j % 2 ? 1 : -1, ja = a + sign * (0.17 + rand() * 1.65);
      const u = j < 3 ? 0.49 + rand() * 0.2 : 0.68 + rand() * 0.44;
      const start = along(along(root, fork, u), along(fork, end, u), u);
      const tip = add(start, radial(ja, reach * (0.17 + rand() * .23), (rand() - 0.46) * height * .26));
      if (near && j % 4 === 0) limb(g, [[...start, trunk * 0.095], [...along(start, tip, 0.71), trunk * 0.009]], 4, height, ja);
      const roll = sign * (0.13 + rand() * 1.15);
      const width = reach * (0.22 + rand() * 0.17) * (lod === 2 ? 1.16 : 1);
      spray(g, start, tip, width, roll, 6 + Number(variant === 1 || (variant === 2 && j % 2 === 0)), height, 0.65 + 0.3 * rand(), near, sign < 0);
    }
  }
  return g.build();
}
