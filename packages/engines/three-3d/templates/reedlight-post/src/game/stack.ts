import type { Pose } from "./state.ts";

export const RIDER_STOPS = [
  { x: .28, z: 1.70, tint: "#df9560", coat: "#ffffff", name: "栗栗", label: "暖沙汀", size: 1.06 },
  { x: -2.05, z: -3.55, tint: "#97af70", coat: "#e9d8b6", name: "豆包", label: "青苇转角", size: .98 },
  { x: 2.78, z: -5.03, tint: "#da7f8a", coat: "#f4d2b5", name: "圆仔", label: "回水弯", size: .95 },
  { x: 3.95, z: -8.43, tint: "#86b9ad", coat: "#fff0d0", name: "糯糯", label: "西风浅滩", size: .90 },
  { x: 8.25, z: -13.15, tint: "#f3b65f", coat: "#feedca", name: "团团", label: "风铃汊口", size: .98 },
  { x: 11.4, z: -22.55, tint: "#739fc0", coat: "#f1d1ab", name: "皮皮", label: "芦花湾", size: .93 },
  { x: 5.72, z: -28.0, tint: "#c398b1", coat: "#fff8e6", name: "米粒", label: "苇影汀", size: .92 },
  { x: -7.05, z: -29.05, tint: "#d08369", coat: "#e5c2a4", name: "饼饼", label: "南边小埠", size: .89 },
] as const;

export const DECK_PILE = { x: -.052, y: .398, z: .746 };
const SCALE = .62;
const JUMP_TIME = .44;
const SWIM_GRACE = 1.05;
const cap = (n: number, bound: number) => Math.max(-bound, Math.min(bound, n));
const mix = (a: number, b: number, t: number) => a + (b - a) * t;

export type RiderMode = "waiting" | "hopping" | "stacked" | "falling" | "swimming";
export interface Rider {
  id: number;
  mode: RiderMode;
  // Stacked riders use coordinates relative to the deck. The remaining modes are in river coordinates.
  x: number; y: number; z: number;
  vx: number; vy: number; vz: number;
  roll: number; pitch: number; spin: number;
  rollSpeed: number; pitchSpeed: number;
  pressure: number; slipTime: number;
  age: number; turn: number;
  from: { x: number; y: number; z: number };
  rescued: boolean;
}

export interface Pile {
  riders: Rider[];
  order: number[];
  drops: number;
  recoveries: number;
}

export function riderScale(id: number): number { return SCALE * RIDER_STOPS[id]!.size; }

export function makePile(): Pile {
  return {
    riders: RIDER_STOPS.map((post, id) => ({ id, mode: "waiting", x: post.x, y: .252, z: post.z,
      vx: 0, vy: 0, vz: 0, roll: 0, pitch: 0, spin: 0, rollSpeed: 0, pitchSpeed: 0,
      pressure: 0, slipTime: 0, age: 0, turn: Math.PI-(id%2 ? .25 : -.16),
      from: { x: post.x, y: .252, z: post.z }, rescued: false,
    })),
    order: [], drops: 0, recoveries: 0,
  };
}

function toRiver(boat: Pose, x: number, z: number) {
  const c = Math.cos(boat.yaw), s = Math.sin(boat.yaw);
  return { x: boat.x + c * x + s * z, z: boat.z - s * x + c * z };
}

function support(pile: Pile, below?: number) {
  if (below === undefined) return { ...DECK_PILE, vx: 0, vy: 0, vz: 0, roll: 0, pitch: 0 };
  const rider = pile.riders[below]!;
  const rise = riderScale(below) * (.67 - rider.pressure * .035);
  return {
    x: rider.x - Math.sin(rider.roll) * rise * .77,
    y: rider.y + rise,
    z: rider.z + Math.sin(rider.pitch) * rise * .64,
    vx: rider.vx, vy: rider.vy, vz: rider.vz, roll: rider.roll, pitch: rider.pitch,
  };
}

function eject(pile: Pile, rank: number, boat: Pose, waterfront: (x: number, z: number) => boolean, event: (name: string) => void): void {
  const c = Math.cos(boat.yaw), s = Math.sin(boat.yaw);
  const loose = pile.order.splice(rank);
  loose.forEach((id, index) => {
    const p = pile.riders[id]!;
    const offDeck = toRiver(boat, p.x, p.z);
    const landing = waterfront(offDeck.x, offDeck.z) ? offDeck : toRiver(boat, DECK_PILE.x, DECK_PILE.z);
    const supportSide = Math.sign(p.vx || p.x - DECK_PILE.x) || 1;
    const vx = p.vx + supportSide * (1.05 + index * .20);
    const vz = p.vz - boat.speed * .77;
    p.vx = c * vx + s * vz;
    p.vz = -s * vx + c * vz;
    p.vy = .74 + Math.max(0, p.vy) * .52;
    p.x = landing.x;
    p.z = landing.z;
    p.y += .06;
    p.turn = boat.yaw + Math.PI;
    p.spin = supportSide * (1.83 + .31 * index);
    p.mode = "falling";
    p.age = 0;
    p.slipTime = 0;
    pile.drops++;
    event("overboard-" + id);
  });
}

export function stepPile(pile: Pile, boat: Pose, dt: number, forwardLoad: number, waterfront: (x: number, z: number) => boolean, event: (name: string) => void): void {
  const sideLoad = cap(-boat.turn * boat.speed, 9);
  const longitudinal = cap(forwardLoad, 11);
  const dangerous = Math.abs(sideLoad) > 4.15 || Math.abs(forwardLoad) > 22;
  let failedRank = -1;
  for (let rank = 0; rank < pile.order.length; rank++) {
    const p = pile.riders[pile.order[rank]!]!;
    const floor = support(pile, pile.order[rank - 1]);
    const dx = p.x - floor.x, dz = p.z - floor.z;
    const tier = Math.min(rank, 3), extra = rank - tier;
    const inertialGain = .63 + tier * .28;
    const resistance = 62 - tier * 9.6 + extra * 2.9;
    const drag = 10.4 - tier * .47 + extra * .49 + (Math.abs(boat.speed) < 1.8 ? 3.2 : 0);
    p.vx += (-dx * resistance - (p.vx - floor.vx) * drag + sideLoad * inertialGain) * dt;
    p.vz += (-dz * (resistance + 4) - (p.vz - floor.vz) * drag + longitudinal * inertialGain * .76) * dt;
    p.x += p.vx * dt;
    p.z += p.vz * dt;
    const weight = Math.max(0,pile.order.length - rank - 1) * .0085;
    const desired = floor.y - weight;
    const advance = 86 * (desired - p.y) - (p.vy - floor.vy) * 13.4;
    p.vy += advance * dt;
    p.y += p.vy * dt;
    if (p.y < desired - .115) {
      p.y = desired - .115;
      p.vy = Math.max(.24, Math.abs(p.vy) * .27);
    }
    p.pressure = Math.max(0, Math.min(.96, (desired - p.y) * 4.8 + Math.max(0, -p.vy) * .064 + weight * 3.1));
    const rollGoal = cap(-dx * .95 - p.vx * .062 + floor.roll * .33, .68);
    const pitchGoal = cap(dz * .91 + p.vz * .068 + floor.pitch * .24, .49);
    p.rollSpeed += ((rollGoal - p.roll) * 58 - p.rollSpeed * 9.4) * dt;
    p.pitchSpeed += ((pitchGoal - p.pitch) * 62 - p.pitchSpeed * 9.6) * dt;
    p.roll += p.rollSpeed * dt;
    p.pitch += p.pitchSpeed * dt;
    p.age += dt;
    const ellipse = Math.hypot(dx / (rank === 0 ? .40 : .31), dz / (rank === 0 ? .47 : .38));
    p.slipTime = dangerous && ellipse > 1.04 && p.age > .37 ? p.slipTime + dt : Math.max(0, p.slipTime - 2 * dt);
    if (p.slipTime > (rank === 0 ? .24 : .105) && failedRank < 0) failedRank = rank;
  }
  if (failedRank >= 0) eject(pile, failedRank, boat, waterfront, event);

  let jumping = false;
  for (const p of pile.riders) {
    if (p.mode === "falling" || p.mode === "swimming") {
      p.age += dt;
      p.pressure *= Math.exp(-5.1 * dt);
      const x = p.x + p.vx * dt, z = p.z + p.vz * dt;
      if (waterfront(x,z)) {
        p.x = x;
        p.z = z;
      } else {
        p.vx *= -.31;
        p.vz *= -.31;
      }
      if (p.mode === "falling") {
        p.vy -= 8.4 * dt;
        p.y += p.vy * dt;
        p.roll += p.spin * dt;
        p.pitch += p.spin * .34 * dt;
        if (p.y <= -.21) {
          p.mode = "swimming";
          p.y = -.21;
          p.vx *= .48;
          p.vz *= .48;
          p.age = 0;
          event("splash-" + p.id);
        }
      } else {
        const drag = Math.exp(-2.75 * dt);
        p.vx *= drag;
        p.vz *= drag;
        p.pitch *= drag;
        p.roll *= drag;
      }
    }
    if (p.mode !== "hopping") continue;
    jumping = true;
    p.age += dt;
    const t = Math.min(1,p.age / JUMP_TIME);
    const horizontal = t * t * (3 - 2 * t);
    const deck = support(pile,pile.order.at(-1));
    const destination = toRiver(boat,deck.x,deck.z);
    p.x = mix(p.from.x,destination.x,horizontal);
    p.z = mix(p.from.z,destination.z,horizontal);
    p.y = mix(p.from.y,deck.y,horizontal) + Math.sin(Math.PI * t) * (.69 + pile.order.length * .09);
    p.pressure = Math.sin(Math.PI * t) * -.44;
    p.pitch = .31 * Math.sin(t * Math.PI * 2);
    p.turn = boat.yaw + Math.PI;
    if (t < 1) continue;
    p.mode = "stacked";
    Object.assign(p, { x: deck.x, y: deck.y, z: deck.z, vx: deck.vx - sideLoad * .044,
      vy: deck.vy - 2.05, vz: deck.vz + longitudinal * .046, pressure: .62,
      rollSpeed: .38 - sideLoad * .056, pitchSpeed: -.63, roll: 0, slipTime: 0, age: 0,
    });
    const bottom = pile.order.at(-1);
    if (bottom !== undefined) pile.riders[bottom]!.vy -= .58;
    pile.order.push(p.id);
    if (p.rescued) pile.recoveries++;
    event((p.rescued ? "rescued-" : "aboard-") + p.id);
  }
  if (jumping || pile.order.length === RIDER_STOPS.length) return;
  const candidate = pile.riders.find((p) => {
    const available = p.mode === "waiting" || p.mode === "swimming" && p.age > SWIM_GRACE;
    const reach = p.mode === "swimming" ? 2.22 : 1.60;
    return available && Math.hypot(boat.x - p.x, boat.z - p.z) < reach;
  });
  if (!candidate) return;
  candidate.rescued = candidate.mode === "swimming";
  candidate.mode = "hopping";
  candidate.age = 0;
  candidate.from = { x: candidate.x, y: candidate.y, z: candidate.z };
  candidate.roll = 0;
  event("hop-" + candidate.id);
}
