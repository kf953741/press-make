export interface Point { x: number; z: number; }

export const WATER_LIMITS = { minX: -28, maxX: 28, minZ: -42, maxZ: 21 };
export const WATER_LEVEL = .058;
export const SUN_OFFSET = [-9,18,-8] as const;
export const BANK_MESH_RADIUS = 1.24;
export const WATER_CENTER = {
  x: (WATER_LIMITS.minX + WATER_LIMITS.maxX) / 2,
  z: (WATER_LIMITS.minZ + WATER_LIMITS.maxZ) / 2,
};
export const BERTH = { x: -4.35, z: -34.05 };
export const PIER = { x: BERTH.x, z: BERTH.z - 2.99, width: 3.2, length: 3.62 };

export const SHOALS = [
  {x:-2.25,z:3.3,rx:2.6,rz:3.4,crest:-.86},
  {x:5.75,z:-7.52,rx:3.2,rz:3.6,crest:-1.01},
  {x:7.58,z:-11.69,rx:2.7,rz:3.0,crest:-1.14},
  {x:9.3,z:-17.64,rx:2.1,rz:2.8,crest:-.81},
  {x:10.9,z:-26.05,rx:2.3,rz:3.2,crest:-.90},
  {x:-3.94,z:-28.79,rx:2.9,rz:2.7,crest:-1.06},
  {x:-7.48,z:-32.15,rx:3.35,rz:4.1,crest:-.92},
  {x:-2.31,z:-34.43,rx:3.04,rz:3.06,crest:-1.02},
] as const;

export const SHORE = [
  { x: -7.1, z: 1.9, rx: 3.9, rz: 4.4, height: 0.86 },
  { x: 9.0, z: 5.8, rx: 4.7, rz: 3.6, height: 0.78 },
  { x: 10.15, z: -5.5, rx: 3.4, rz: 4.64, height: 1.12 },
  { x: -8.4, z: -9.1, rx: 4.2, rz: 4.3, height: 1.0 },
  { x: 0.3, z: -17.65, rx: 6.9, rz: 2.75, height: 0.96 },
  { x: -13.6, z: 11.8, rx: 5.6, rz: 3.9, height: 0.77 },
  { x: 19.1, z: -17.0, rx: 5.8, rz: 7.7, height: 1.15 },
  { x: 17.3, z: -32.0, rx: 5.4, rz: 6.2, height: 1.18 },
  { x: -15.8, z: -22.1, rx: 5.1, rz: 6.0, height: 1.06 },
  { x: -1.1, z: -25.18, rx: 3.9, rz: 2.08, height: .69 },
  { x: 5.5, z: -36.4, rx: 4.9, rz: 3.9, height: .92 },
  { x: -16.7, z: -34.8, rx: 4.9, rz: 4.8, height: .95 },
] as const;

type Island = (typeof SHORE)[number];
const BANK_EDGE = 1.044;
const HULL_PADDING = .13;
const HULL_REACH = 2.19;

export function bankContour(angle: number): number {
  return 1 + Math.sin(angle * 3 + .9) * .088 + Math.cos(angle * 6 - .8) * .051;
}

export function bankShape(x: number, z: number, island: Island): number {
  const px = (x - island.x) / island.rx;
  const pz = (z - island.z) / island.rz;
  return Math.hypot(px, pz) / bankContour(Math.atan2(pz, px));
}

export function bankElevation(x:number,z:number,island:Island,radius:number,riverFloor:number):number {
  const localX=x-island.x, localZ=z-island.z;
  const ripple=Math.sin(localX*1.7+localZ*1.02+island.x)*Math.cos(localZ*1.57-localX*.6);
  const slope=island.height*(1-radius**2.5)+ripple*.072*Math.sin(Math.PI*Math.min(radius,1))-.014;
  const u=Math.max(0,Math.min(1,(radius-1.0)/(BANK_MESH_RADIUS-1.0)));
  return slope+(riverFloor-.048-slope)*u*u*(3-2*u);
}

function shoreLoop(island: Island): Point[] {
  const count = Math.ceil(Math.PI * (island.rx + island.rz) / 1.65);
  return Array.from({ length: count }, (_, i) => {
    const angle = i * Math.PI * 2 / count;
    const edge = bankContour(angle) * BANK_EDGE;
    return { x: island.x + Math.cos(angle) * island.rx * edge, z: island.z + Math.sin(angle) * island.rz * edge };
  });
}

interface Box { minX: number; maxX: number; minZ: number; maxZ: number; }
interface Span extends Box { a: Point; b: Point; }
export type WaterObstacle = "bank" | "fence" | "pier";
interface ObstacleLoop extends Box {
  kind: WaterObstacle;
  spans: Span[];
}

function box(points: Point[]): Box {
  return { minX: Math.min(...points.map((p) => p.x)), maxX: Math.max(...points.map((p) => p.x)),
    minZ: Math.min(...points.map((p) => p.z)), maxZ: Math.max(...points.map((p) => p.z)) };
}

function obstacle(kind: WaterObstacle, points: Point[]): ObstacleLoop {
  return { kind, ...box(points), spans: points.map((a, i) => {
    const b = points[(i + 1) % points.length]!;
    return { a, b, ...box([a, b]) };
  }) };
}

function rectangle(bounds: Box, spacing: number): Point[] {
  const corners = [{ x: bounds.minX, z: bounds.minZ }, { x: bounds.maxX, z: bounds.minZ },
    { x: bounds.maxX, z: bounds.maxZ }, { x: bounds.minX, z: bounds.maxZ }];
  return corners.flatMap((from, i) => {
    const to = corners[(i + 1) % corners.length]!;
    const n = Math.ceil(Math.hypot(to.x - from.x, to.z - from.z) / spacing);
    return Array.from({ length: n }, (_, j) => ({ x: from.x + (to.x - from.x) * j/n, z: from.z + (to.z - from.z) * j/n }));
  });
}

// Only the outer boundary has physical rails. Banks and the pier stop the hull on their own.
export const WATER_RAIL = obstacle("fence", rectangle(WATER_LIMITS, 2.55));
const LAND = [
  ...SHORE.map((island) => obstacle("bank", shoreLoop(island))),
  obstacle("pier", rectangle({ minX: PIER.x - PIER.width / 2, maxX: PIER.x + PIER.width / 2,
    minZ: PIER.z - PIER.length / 2, maxZ: PIER.z + PIER.length / 2 }, 1.48)),
];

export const HULL_SECTIONS: ReadonlyArray<readonly [length:number,beam:number,gunwale:number,keel:number]> = [
  [-1.96,.025,.69,.20],[-1.78,.27,.61,-.27],[-1.52,.47,.54,-.27],[-1.12,.62,.47,-.27],[-.71,.703,.428,-.27],
  [-.23,.75,.425,-.27],[.28,.751,.425,-.27],[.76,.72,.423,-.27],[1.16,.652,.454,-.27],[1.45,.56,.502,-.27],[1.57,.50,.548,-.27],
];

const outline = HULL_SECTIONS.map(([z, beam]) => ({ x: -beam, z }))
  .concat([...HULL_SECTIONS].reverse().map(([z, beam]) => ({ x: beam, z })));
const hullPlanes = outline.map((a, i) => {
  const b = outline[(i+1) % outline.length]!;
  const length = Math.hypot(b.x-a.x, b.z-a.z);
  const nx = (a.z - b.z)/length, nz = (b.x - a.x)/length;
  return { nx, nz, limit: nx*a.x + nz*a.z + HULL_PADDING };
});

function nearby(x: number, z: number, b: Box, margin: number): boolean {
  return x >= b.minX-margin && x <= b.maxX+margin && z >= b.minZ-margin && z <= b.maxZ+margin;
}

function containsPoint(loop: ObstacleLoop, x: number, z: number): boolean {
  let inside = false;
  for (const {a,b} of loop.spans) {
    if ((a.z > z) !== (b.z > z) && x < a.x + (b.x-a.x) * (z-a.z)/(b.z-a.z)) inside = !inside;
  }
  return inside;
}

function pointObstacle(x: number, z: number): WaterObstacle | null {
  const {minX,maxX,minZ,maxZ} = WATER_LIMITS;
  if (x <= minX || x >= maxX || z <= minZ || z >= maxZ) return "fence";
  return LAND.find((loop) => nearby(x,z,loop,0) && containsPoint(loop,x,z))?.kind ?? null;
}

export function inWater(x: number, z: number): boolean { return pointObstacle(x,z) === null; }

function touchesHull(a: Point, b: Point, x: number, z: number, sin: number, cos: number): boolean {
  const ax = cos*(a.x-x) - sin*(a.z-z), az = sin*(a.x-x) + cos*(a.z-z);
  const dx = cos*(b.x-a.x) - sin*(b.z-a.z), dz = sin*(b.x-a.x) + cos*(b.z-a.z);
  let enter = 0, leave = 1;
  for (const {nx,nz,limit} of hullPlanes) {
    const start = nx*ax + nz*az - limit, along = nx*dx + nz*dz;
    if (Math.abs(along) < .0000001) {
      if (start > 0) return false;
    } else if (along > 0) leave = Math.min(leave, -start/along);
    else enter = Math.max(enter, -start/along);
    if (enter > leave) return false;
  }
  return true;
}

export function hullObstacle(x: number, z: number, yaw: number): WaterObstacle | null {
  const center = pointObstacle(x,z);
  if (center) return center;
  const {minX,maxX,minZ,maxZ} = WATER_LIMITS;
  const atBoundary = x-minX < HULL_REACH || maxX-x < HULL_REACH || z-minZ < HULL_REACH || maxZ-z < HULL_REACH;
  const sin = Math.sin(yaw), cos = Math.cos(yaw);
  const intersects = (loop: ObstacleLoop) => loop.spans.some((span) =>
    nearby(x,z,span,HULL_REACH) && touchesHull(span.a,span.b,x,z,sin,cos));
  if (atBoundary && intersects(WATER_RAIL)) return "fence";
  return LAND.find((loop) => nearby(x,z,loop,HULL_REACH) && intersects(loop))?.kind ?? null;
}

export function hullInWater(x: number, z: number, yaw: number): boolean { return hullObstacle(x,z,yaw) === null; }
