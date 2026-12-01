import { RIDER_STOPS, makePile, stepPile, type Pile } from "./stack.ts";
import { BANK_MESH_RADIUS, BERTH, SHOALS, SHORE, bankElevation, bankShape, hullInWater, hullObstacle, inWater, type WaterObstacle } from "./river.ts";

export const STEP = 1 / 60;
export const SCENE = "main";
export const SPAWN = { x: 0, z: 6.5 };
export const clamp = (v: number, a: number, b: number) => Math.max(a, Math.min(v, b));
export const lerp = (a: number, b: number, t: number) => a + (b - a) * t;
export const smooth = (a: number, b: number, value: number) => {
  const t = clamp((value - a) / (b - a), 0, 1);
  return t * t * (3 - 2 * t);
};

export function randomStream(seed: number): () => number {
  let current = seed >>> 0;
  return () => {
    current = (current + 0x9e3779b9) >>> 0;
    let value = Math.imul(current ^ (current >>> 16), 0x21f0aaad);
    value = Math.imul(value ^ (value >>> 15), 0x735a2d97);
    return ((value ^ (value >>> 15)) >>> 0) / 4294967296;
  };
}

export function bottomAt(x: number, z: number): number {
  const upstreamBend = 8.7 * smooth(8.9, 16.3, -z) * (1 - smooth(22.5, 31.1, -z)) - 3 * smooth(27, 35, -z);
  const channel = Math.exp(-(((x - upstreamBend + .66 * Math.sin(z * .37)) / 5.9) ** 2));
  let bottom = -2.32 - .57 * channel + .31 * Math.cos(x * .23 + z * .19) + .23 * Math.sin(z * .54 - x * .61);
  for (const island of SHORE) {
    if (Math.abs(x-island.x) > island.rx*2 || Math.abs(z-island.z) > island.rz*2) continue;
    const edge = bankShape(x, z, island);
    const slope = 1 - smooth(.91, 1.74, edge);
    bottom = Math.max(bottom, -2.52 + 2.58 * slope);
  }
  for(const shoal of SHOALS){
    const dx=(x-shoal.x)/shoal.rx, dz=(z-shoal.z)/shoal.rz;
    if(Math.abs(dx)>=1||Math.abs(dz)>=1) continue;
    const spread=1-smooth(.02,1,dx*dx+dz*dz);
    bottom+=Math.max(0,shoal.crest-bottom)*spread;
  }
  return bottom;
}

export function bedSurfaceAt(x:number,z:number):number {
  const floor=bottomAt(x,z)-.11;
  let ground=floor;
  for(const bank of SHORE){
    if(Math.abs(x-bank.x)>bank.rx*1.42 || Math.abs(z-bank.z)>bank.rz*1.42) continue;
    const radius=bankShape(x,z,bank);
    if(radius<BANK_MESH_RADIUS) ground=Math.max(ground,bankElevation(x,z,bank,radius,floor));
  }
  return ground;
}

export type Phase = "menu" | "playing" | "paused" | "cleared";
export interface Drive { gas: number; steer: number; }
export interface Tuning { paddlePower: number; glow: number; waves: number; }
export interface Pose { x: number; z: number; yaw: number; speed: number; turn: number; }
export interface Run extends Pose {
  phase: Phase;
  seed: number;
  sceneId: string;
  tick: number;
  fenceContacts: number;
  lastContactTick: number;
  contact: WaterObstacle | null;
  pile: Pile;
  events: string[];
}

export function createRun(seed: number, sceneId: string, phase: Phase = "menu"): Run {
  return { ...SPAWN, yaw: 0, speed: 0, turn: 0, phase, seed, sceneId, tick: 0,
    fenceContacts: 0, lastContactTick: -120, contact: null, pile: makePile(), events: [] };
}

function event(run: Run, name: string): void {
  run.events.push(name);
  if (run.events.length > 10) run.events.shift();
}

export function tickRun(run: Run, input: Drive, tuning: Tuning): void {
  if (run.phase !== "playing") return;
  run.tick++;
  const drive = clamp(input.gas, -1, 1);
  const steer = clamp(input.steer, -1, 1);
  const drag = Math.exp(-STEP * (drive === 0 ? 1.4 : .92));
  const before = run.speed;
  run.speed = clamp((run.speed + drive * tuning.paddlePower * STEP) * drag, -2.5, 6.2);
  run.turn = lerp(run.turn, steer * (1.55 - .45 * clamp(Math.abs(run.speed) / 6, 0, 1)), .12);
  moveBoat(run);

  stepPile(run.pile, run, STEP, (run.speed - before) / STEP, inWater, (name) => event(run, name));
  if (run.pile.order.length === RIDER_STOPS.length && Math.hypot(run.x - BERTH.x, run.z - BERTH.z) < 1.55) {
    run.phase = "cleared";
    event(run, "berthed");
  }
}


function moveBoat(run: Run): void {
  const yaw = run.yaw - run.turn * STEP;
  const travel = run.speed * STEP;
  const x = run.x - Math.sin(yaw) * travel;
  const z = run.z - Math.cos(yaw) * travel;
  const contact = hullObstacle(x,z,yaw);
  if (!contact) {
    run.x = x;
    run.z = z;
    run.yaw = yaw;
    return;
  }

  if (hullInWater(run.x, run.z, yaw)) {
    run.yaw = yaw;
  } else {
    run.turn = 0;
    const straightX = run.x - Math.sin(run.yaw) * travel;
    const straightZ = run.z - Math.cos(run.yaw) * travel;
    if (hullInWater(straightX, straightZ, run.yaw)) {
      run.x = straightX;
      run.z = straightZ;
      return;
    }
  }

  if (Math.abs(run.speed) > .13 && (run.tick - run.lastContactTick > 42 || run.contact !== contact)) {
    run.lastContactTick = run.tick;
    run.contact = contact;
    if (contact === "fence") run.fenceContacts++;
    event(run, contact + "-touch");
  }
  run.speed = Math.abs(run.speed) > 1.25 ? -.18 * run.speed : 0;
}
