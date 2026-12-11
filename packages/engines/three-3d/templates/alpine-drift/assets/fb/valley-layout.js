const mix = (a, b, t) => a + (b - a) * t;
const smooth = (lo, hi, value) => {
  const t = Math.max(0, Math.min(1, (value - lo) / (hi - lo)));
  return t * t * (3 - 2 * t);
};

export const valleyStart = { x: 244, z: 201, heading: 0.08 };
export const valleyBridgeZ = 32;
export const riverLimits = { north: 186, south: -134 };
export const falls = { lip: 148, foot: 142 };
const river = [
  [186, 206, 53, 0], [169, 193, 49, 2.9],
  [falls.lip, 201, 45.9, 3.6], [147, 202, 45.81, 3.7], [144, 203, 41.7, 4.8],
  [falls.foot, 204, 41.3, 5.6],
  [123, 202, 37.8, 4.3], [98, 211, 34.8, 3.7],
  [74, 231, 32.1, 4.2], [58, 256, 28.9, 4.3],
  [40, 284, 24.6, 4.4], [24, 307, 20.3, 4.4],
  [-4, 313, 17.4, 4.9], [-40, 325, 13.8, 4.3],
  [-85, 318, 9.6, 4.6], [-116, 329, 7, 6.1], [-125, 335, 6.6, 7.0], [-134, 339, 5.9, 0],
];

// Interpolated centerline shared by the banks, vegetation and water surface.
// Water level stays linear between stations so it remains downhill at the falls.
export function riverAt(z, out) {
  if (z >= riverLimits.north || z <= riverLimits.south) return null;
  let i = 0;
  while (z < river[i + 1][0]) i++;
  const a = river[i], b = river[i + 1];
  const t = (a[0] - z) / (a[0] - b[0]);
  const prev = river[Math.max(0, i - 1)], next = river[Math.min(i + 2, river.length - 1)];
  const m0 = (b[1] - prev[1]) * (a[0] - b[0]) / (prev[0] - b[0]);
  const m1 = (next[1] - a[1]) * (a[0] - b[0]) / (a[0] - next[0]);
  out.x = mix(a[1], b[1], t * t * (3 - 2 * t)) + t * (1 - t) * ((1 - t) * m0 - t * m1);
  out.y = mix(a[2], b[2], t);
  out.width = mix(a[3], b[3], smooth(0, 1, t));
  return out;
}

export function valleyCenter(z) {
  const d = valleyStart.z - z;
  return valleyStart.x + 16 * Math.sin(d * 0.012) - 8 * Math.sin(d * 0.026);
}

const mesas = [
  [370, 113, 27, 34, 27], [418, 75, 34, 27, 39],
  [393, -36, 27, 41, 31], [455, -93, 37, 32, 32],
];
// The crests share a foothill and descend through saddles. The two sides have
// different widths so the faces on the meadow side read as glacial headwalls.
const snowCrest = [
  [-190, 102, 0, 36, 42], [-146, 94, 21, 48, 46], [-112, 99, 36, 55, 43],
  [-79, 114, 23, 62, 48], [-40, 127, 48, 72, 51], [-17, 120, 34, 67, 56],
  [6, 112, 22, 62, 62], [37, 105, 35, 59, 58], [68, 121, 45, 62, 63],
  [86, 119, 37, 59, 55], [123, 102, 17, 47, 45], [160, 96, 0, 37, 38],
];
const snowSpurs = [
  [-124, 137, 21, 24, -0.63], [-42, 157, 29, 23, 0.55], [23, 144, 26, 29, 0.70],
  [65, 154, 24, 26, -0.60], [97, 137, 19, 24, -0.32],
];

function crestAt(z) {
  if (z <= snowCrest[0][0] || z >= snowCrest.at(-1)[0]) return null;
  let i = 0;
  while (z > snowCrest[i + 1][0]) i++;
  const a = snowCrest[i], b = snowCrest[i + 1];
  const t = (z - a[0]) / (b[0] - a[0]);
  const eased = t * t * (3 - 2 * t);
  return {
    x: mix(a[1], b[1], eased),
    rise: mix(a[2], b[2], eased),
    west: mix(a[3], b[3], t),
    east: mix(a[4], b[4], t),
  };
}

function snowMassif(x, row) {
  if (!row.crest || x <= 73 || x >= 192) return 0;
  const { z, crest } = row;
  const side = x - crest.x;
  const width = side < 0 ? crest.west : crest.east;
  const cross = Math.abs(side + 2.8 * Math.sin(z * 0.093 + x * 0.041)) / width;
  const toe = 1 - smooth(0.79, 1.08, cross);
  const profile = Math.max(0, 1 - (Math.hypot(cross, 0.06) - 0.06)) ** 1.35;
  let rise = crest.rise * profile * toe;
  for (const [cz, cx, h, reach, tilt] of snowSpurs) {
    const along = (x - cx) / 31;
    const across = Math.abs(z - cz + tilt * (x - cx)) / reach;
    const spur = h * (1 - smooth(0.04, 1.15, across)) * (1 - smooth(0.09, 1.25, Math.abs(along)));
    const overlap = Math.min(rise, spur);
    rise = Math.max(rise, spur) + overlap * 0.17;
  }
  // Gullies widen downslope and resolve into the talus at the toe.
  const gully = Math.sin(z * 0.19 + side * 0.30 + 1.12 * Math.sin(x * 0.128 + z * 0.039));
  const drainage = 0.32 + 0.68 * smooth(-0.68, 0.8, Math.sin(z * 0.11 - side * 0.16));
  const drain = (1 - smooth(0.07, 0.74, Math.abs(gully))) * smooth(0.12, 0.65, cross) * drainage;
  rise = Math.max(0, rise - drain * Math.min(1.85, rise * 0.13));
  return rise * smooth(74, 95, x) * (1 - smooth(173, 192, x));
}

function makeRow(z) {
  return {
    z,
    center: valleyCenter(z),
    shoulder: 6 * Math.sin(z * 0.114 + 1.2) + 8 * Math.sin(z * 0.041),
    length: smooth(-208, -118, z) * (1 - smooth(231, 290, z)),
    y: 7.5 + Math.max(0, z + 38) * 0.243
      + 0.23 * Math.max(0, z - 117) * smooth(117, 151, z)
      + 0.88 * Math.sin(z * 0.035 + 0.4),
    river: riverAt(z, {}),
    crest: crestAt(z),
  };
}

function mesaHeight(x, z) {
  let rise = 0;
  for (const [cx, cz, rx, rz, h] of mesas) {
    const dz = (z - cz) / rz;
    const dx = (x - cx + 0.30 * (z - cz) + 4.8 * Math.sin(z * 0.117)) / rx;
    const edge = Math.hypot(dx * (dx < 0 ? 1.22 : 0.82), dz);
    const ribs = 0.05 * Math.sin(dx * 14 + dz * 21);
    const talus = 0.32 * (1 - smooth(0.29, 1.24, edge + ribs));
    const ledge = (1 - smooth(0.39, 0.73, edge + ribs)) * 0.51;
    const crown = (1 - smooth(0.11, 0.53, edge)) * (0.17 + 0.04 * Math.sin(dx * 5 - dz * 4 + cz));
    rise = Math.max(rise, h * (talus + ledge + crown));
  }
  return rise;
}

function sculpt(base, x, row) {
  const d = x - row.center;
  const rolling = (1.65 * Math.sin(x * 0.083 + row.z * 0.026) + 0.65 * Math.sin(x * 0.157 - row.z * 0.068))
    * mix(0.21, 1, smooth(10, 36, Math.abs(d)));
  const bank = 1 - smooth(38, 84, Math.abs(d + row.shoulder * 0.32));
  let height = mix(base, row.y + rolling + 0.049 * Math.max(0, Math.abs(d) - 22), row.length * bank);
  if (x > 323) height += mesaHeight(x, row.z) * smooth(323, 349, x) * (1 - smooth(482, 504, x));
  height += snowMassif(x, row);
  if (row.river) {
    const { x: center, y, width } = row.river;
    const distance = Math.abs(x - center);
    const level = y - 0.78 + 2.15 * smooth(width - 1.1, width + 7, distance);
    const influence = smooth(0, 2.8, width) * (1 - smooth(width + 1, width + 17, distance));
    height = mix(height, level, influence);
  }
  return height;
}

export function valleyHeight(base, x, z) {
  return x < 73 || x > 504 || Math.abs(z) >= 290 ? base : sculpt(base, x, makeRow(z));
}

function paint(material, offset, x, row) {
  const { z, center, shoulder, length, river: channel } = row;
  const edge = x - center + shoulder + 4 * Math.sin(x * 0.24 - z * 0.13);
  const grass = length * smooth(-75, -32, edge) * (1 - smooth(45, 91, edge));
  const left = length * smooth(70, 114, x) * (1 - smooth(-79, -50, edge));
  const rock = x > 323 ? smooth(4, 15, mesaHeight(x, z)) : 0;
  const massif = snowMassif(x, row);
  const steep = massif > 4 ? Math.abs(snowMassif(x + 2, row) - snowMassif(x - 2, row)) / 4 : 0;
  const alpine = smooth(6, 23, massif) * (1 - grass);
  const bare = smooth(0.52, 1.19, steep + 0.05 * Math.sin(x * 0.29 + z * 0.19)) * alpine;
  const shore = channel ? smooth(0, 2.8, channel.width)
    * (1 - smooth(channel.width - 0.8, channel.width + 3.5, Math.abs(x - channel.x))) : 0;
  const m = material;
  m.grass[offset] = mix(m.grass[offset], 245, grass) * (1 - shore) * (1 - left * 0.9);
  m.snow[offset] = mix(mix(mix(m.snow[offset], 246, left), 10, grass), 245, alpine) * (1 - shore) * (1 - bare * 0.46);
  m.rock[offset] = mix(mix(m.rock[offset] * (1 - 0.24 * left), 28, grass * 0.92), 219, Math.max(rock, bare));
  m.ice[offset] *= 1 - Math.max(grass, 0.8 * left, shore);
  m.wet[offset] = Math.max(shore * 241, m.wet[offset] * (1 - grass * 0.7));
  m.depth[offset] = mix(m.depth[offset], 164, left);
  m.water[offset] *= 1 - Math.max(grass, shore);
}

// Shared with the collider bake. The unedited periodic seam stays exact.
export function applyValleyHeights(height, nx, x0, z0) {
  for (let z = -289; z <= 289; z++) {
    const row = makeRow(z);
    let i = (z - z0) * nx + 73 - x0;
    for (let x = 73; x <= 504; x++, i++) height[i] = sculpt(height[i], x, row);
  }
}

export function applyValleyMaterials(material) {
  const { dx, dz, x0, z0, nx: width } = material;
  for (let z = Math.ceil(-289 / dz) * dz; z <= 289; z += dz) {
    const row = makeRow(z);
    const start = Math.ceil(73 / dx) * dx;
    let i = (z - z0) / dz * width + (start - x0) / dx;
    for (let x = start; x <= 504; x += dx, i++) paint(material, i, x, row);

    const rim = smooth(-302, -259, z) * (1 - smooth(205, 284, z));
    const overheadStart = Math.ceil(-335 / dx) * dx;
    i = (z - z0) / dz * width + (overheadStart - x0) / dx;
    for (let x = overheadStart; x <= -185; x += dx, i++) {
      const edge = x + 260 + row.shoulder;
      const turf = (1 - smooth(27, 70, Math.abs(edge))) * rim * (1 - 0.7 * material.rock[i] / 255);
      material.grass[i] = Math.max(material.grass[i], turf * 232);
      material.snow[i] *= 1 - turf;
    }
  }
}
