export const RADIUS = 83;
export const CIRCUMFERENCE = Math.PI * 2 * RADIUS;
export const LENGTH = 465;
export const BUMPER = 5.8;
export const START = 67.0;
export const START_ARC = 0.0;

export type Biome = "snow" | "meadow" | "sand";
export const CLIMATES = [
  { id: "snow", name: "雪地", index: 0, center: 0, color: "#b8e0f0" },
  { id: "meadow", name: "草甸", index: 1, center: RADIUS * 2.05, color: "#cae8a2" },
  { id: "sand", name: "沙地", index: 2, center: RADIUS * -2.08, color: "#f4b381" },
] as const;

export const POSTS = [
  { id: "snow-anemometer", name: "雪坡测风点", climate: "snow", u: .4, s: 208, color: "#b9edf5" },
  { id: "meadow-anemometer", name: "草谷测风点", climate: "meadow", u: 150, s: 189, color: "#daf29b" },
  { id: "sand-anemometer", name: "赤沙测风点", climate: "sand", u: -169, s: 282, color: "#ffb978" },
] as const;
export const POST_RADIUS = 10.8;

export const RAILS = [
  { id: "snow-service-rail", name: "雪坡导轨", start: 104, end: 170, from: .05, to: -11.4, lift: 1.9 },
  { id: "meadow-flyover", name: "草谷跨轨", start: 202, end: 273, from: 152, to: 173, lift: 5.1 },
  { id: "sand-siding", name: "赤沙侧轨", start: 117, end: 181, from: -160, to: -179, lift: 3.5 },
] as const;
export type Rail = (typeof RAILS)[number];

export function clamp(value: number, low: number, high: number) {
  return Math.min(high, Math.max(value, low));
}

export function mix(a: number, b: number, amount: number) {
  return a + (b - a) * amount;
}

export function smooth(low: number, high: number, value: number) {
  const t = clamp((value - low) / (high - low), 0, 1);
  return t * t * (3 - 2 * t);
}

export function damp(a: number, b: number, response: number, dt: number) {
  return mix(a, b, 1 - Math.exp(-response * dt));
}

export function wrapDelta(value: number, period = CIRCUMFERENCE) {
  return value - Math.floor(value / period + .5) * period;
}

export function randomFor(seed: number) {
  let value = seed >>> 0;
  return () => {
    value += 0x6d2b79f5;
    let bits = Math.imul(value ^ (value >>> 15), value | 1);
    bits ^= bits + Math.imul(bits ^ (bits >>> 7), bits | 61);
    return ((bits ^ (bits >>> 14)) >>> 0) / 4_294_967_296;
  };
}

export function climateBend(s: number) {
  return 8.4 * Math.sin(s * .0108 - .62) + 4.2 * Math.sin(s * .0271 + .4);
}

export function climateWeights(u: number, s: number): [number, number, number] {
  const phase = (u - climateBend(s)) / RADIUS;
  const a = (.50 + .50 * Math.cos(phase)) ** 6;
  const b = (.50 + .50 * Math.cos(phase - 2.05)) ** 6;
  const c = (.50 + .50 * Math.cos(phase + 2.08)) ** 6;
  const inv = 1 / (a + b + c);
  return [a * inv, b * inv, c * inv];
}

export function climateIndex(u: number, s: number) {
  const [a, b, c] = climateWeights(u, s);
  return a >= b && a >= c ? 0 : b >= c ? 1 : 2;
}

export function biomeAt(u: number, s: number): Biome {
  return CLIMATES[climateIndex(u, s)]!.id;
}

function swell(x: number, width: number) {
  return Math.exp(-((x / width) ** 2));
}

export function heightAt(u: number, s: number, weights = climateWeights(u, s)) {
  const angle = u / RADIUS;
  const bank = 2.8 + 1.75 * Math.cos(angle * 2.0 + s * .019)
    + 1.3 * Math.sin(s * .038 - angle * 3);
  const snow = 3.4 + 2.45 * Math.sin(s * .038 + .62 + angle * 6)
    + 2.2 * Math.cos(angle * 8 - s * .021)
    + 5.4 * swell(s - 65, 35)
    + 3.8 * swell(s - 189, 20)
    + .26 * Math.sin(angle * 29 + s * .173);
  const meadow = 3.25 + 2.45 * Math.sin(angle * 6 + .35) * Math.cos(s * .043)
    + 1.08 * Math.sin(s * .093 + angle * 9)
    + 5.6 * swell(s - 224, 47) * (.51 + .49 * Math.cos(angle * 7));
  const sandy = (Math.sin(s * .063 + angle * 7 + .55 * Math.sin(angle * 4 - s * .022)) * .5 + .5);
  const desert = 2.8 + 5.1 * sandy ** 2.55 + 2.15 * Math.cos(angle * 7 - s * .041)
    + 1.15 * Math.sin(angle * 14 + s * .072);
  const bankedEnd = 8.2 * (1 - smooth(0, 23, Math.min(s, LENGTH - s)));
  return bank + snow * weights[0] + meadow * weights[1] + desert * weights[2] + bankedEnd;
}

export function worldPoint(u: number, s: number, h: number): [number, number, number] {
  const theta = u / RADIUS;
  const radial = RADIUS - h;
  return [Math.sin(theta) * radial, RADIUS - Math.cos(theta) * radial, -s];
}

export function railLane(rail: Rail, s: number) {
  const t = clamp((s - rail.start) / (rail.end - rail.start), 0, 1);
  return mix(rail.from, rail.to, smooth(0, 1, t)) + .62 * Math.sin(t * Math.PI * 2);
}

export function railHeight(rail: Rail, s: number) {
  const t = clamp((s - rail.start) / (rail.end - rail.start), 0, 1);
  return heightAt(railLane(rail, s), s) + .39 + rail.lift * Math.sin(t * Math.PI) ** 1.36;
}

export function targetBearing(u: number, s: number, heading: number, mask: number) {
  let proximity = Infinity;
  let bearing = 0;
  let index = -1;
  POSTS.forEach((post, i) => {
    if ((mask & (1 << i)) !== 0) return;
    const du = wrapDelta(post.u - u);
    const ds = post.s - s;
    const distance = Math.hypot(du, ds);
    if (distance < proximity) {
      proximity = distance;
      bearing = wrapDelta(Math.atan2(du, ds) - heading, Math.PI * 2);
      index = i;
    }
  });
  return { distance: index < 0 ? 0 : proximity, bearing, index };
}
