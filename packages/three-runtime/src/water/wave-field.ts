import * as THREE from "three";
import { FIXED_DT } from "../physics.js";
import { buildBathymetrySamplerGlsl, type ResolvedBathymetry } from "./bathymetry.js";
import { bindWaterTarget, validateWaterMaterial, withRestoredRendererState } from "./gl-state.js";
import {
  WATER_GPU_RING_COUNT,
  WATER_GPU_TRAIL_POINTS,
  WATER_LEGACY_DEEP_COEFF,
  WATER_LEGACY_SHALLOW_COEFF,
  WATER_MAX_CFL_SUM,
  WATER_MAX_IMPULSES_PER_TICK,
  WATER_MAX_STALL_TICKS,
  WATER_SHALLOW_RATIO,
  WATER_SOFTWARE_RING_COUNT,
  clampNumber,
  type ResolvedBounds,
} from "./types.js";

export interface WaveStencilCoeffs {
  readonly deepX: number;
  readonly deepZ: number;
  readonly shallowX: number;
  readonly shallowZ: number;
  readonly equalCell: boolean;
  readonly dx: number;
  readonly dz: number;
}

/**
 * Computes explicit 2D wave-equation stencil coefficients (Cx, Cz).
 * - Preserves Reedlight's exact equal-cell arithmetic (deep 0.229, shallow 0.08) when cells are square
 *   and no explicit `speedMps` override is passed.
 * - For rectangular domains or explicit `speedMps`, computes Cx,Cz = (c*dt/dx, c*dt/dz)^2 and scales
 *   proportionally so Cx + Cz <= 0.46, keeping propagation isotropic within the CFL limit.
 */
export function computeWaveStencilCoeffs(
  bounds: ResolvedBounds,
  resolution: readonly [number, number],
  speedMps?: number,
): WaveStencilCoeffs {
  const resX = Math.max(2, Math.floor(resolution[0]));
  const resZ = Math.max(2, Math.floor(resolution[1]));
  const dx = bounds.spanX / resX;
  const dz = bounds.spanZ / resZ;
  const isSquareCell = Math.abs(dx - dz) <= 1e-6 * Math.max(dx, dz);

  if (speedMps === undefined && isSquareCell) {
    return {
      deepX: WATER_LEGACY_DEEP_COEFF,
      deepZ: WATER_LEGACY_DEEP_COEFF,
      shallowX: WATER_LEGACY_SHALLOW_COEFF,
      shallowZ: WATER_LEGACY_SHALLOW_COEFF,
      equalCell: true,
      dx,
      dz,
    };
  }

  const smallestCell = Math.min(dx, dz);
  const weightX = (smallestCell / dx) ** 2;
  const weightZ = (smallestCell / dz) ** 2;
  const weightSum = weightX + weightZ;
  const coefficient = speedMps === undefined
    ? (2 * WATER_LEGACY_DEEP_COEFF) / weightSum
    : Math.min(WATER_MAX_CFL_SUM / weightSum, ((speedMps * FIXED_DT) / smallestCell) ** 2);
  const deepX = weightX * coefficient;
  const deepZ = weightZ * coefficient;
  const shallowX = deepX * WATER_SHALLOW_RATIO;
  const shallowZ = deepZ * WATER_SHALLOW_RATIO;

  return {
    deepX,
    deepZ,
    shallowX,
    shallowZ,
    equalCell: isSquareCell,
    dx,
    dz,
  };
}

export interface QueuedImpulse {
  readonly u: number;
  readonly v: number;
  readonly strength: number;
  readonly radius: number;
}

export interface QueuedTickBatch {
  readonly tick: number;
  readonly impulses: readonly QueuedImpulse[];
}

interface OrderedImpulse {
  readonly order: number;
  readonly impulse: QueuedImpulse;
}

interface ContactImpulse extends OrderedImpulse {
  readonly x: number;
  readonly z: number;
  readonly ring: boolean;
}

export interface WakeStamp {
  readonly x: number;
  readonly z: number;
  readonly t: number;
  readonly speed: number;
  readonly emitter: string;
  readonly chainId: number;
}

export interface ImpactRing {
  readonly x: number;
  readonly z: number;
  readonly t: number;
  readonly strength: number;
}

interface EmitterTracker {
  nextStampTime: number;
  lastTime: number;
  lastX: number;
  lastZ: number;
  hasLast: boolean;
  chainId: number;
  stamps: WakeStamp[];
}

const MAX_WAKE_EMITTERS = 8;
const MAX_STAMPS_PER_EMITTER = WATER_GPU_TRAIL_POINTS;
const WAKE_STAMP_INTERVAL = 0.095;
const WAKE_MIN_SPEED = 0.55;
const WAKE_LIFETIME = 3.1;
const WAKE_TELEPORT_DISTANCE = 4.5;
const GPU_RING_LIFETIME = 1.72;
const SOFTWARE_RING_MIN_STRENGTH = 0.085;
const MAX_STORED_TICK_QUEUE = 64;

/**
 * Backend-agnostic simulation queue and CPU presentation effects store (impulses, wake trails,
 * GPU impact rings, software ripples, fixed-dt tick ordering, and stall capping).
 * Survives backend switches and context loss/restoration cleanly.
 */
export class WaterSimulationState {
  private readonly pendingImpulses: OrderedImpulse[] = [];
  private readonly contactImpulses = new Map<number, ContactImpulse[]>();
  private readonly tickQueue: QueuedTickBatch[] = [];
  private readonly emitters = new Map<string, EmitterTracker>();
  private readonly gpuRings: ImpactRing[] = [];
  readonly softwareRipples: THREE.Vector4[] = Array.from(
    { length: WATER_SOFTWARE_RING_COUNT },
    () => new THREE.Vector4(0, 0, -10, 0),
  );
  private nextSoftwareRipple = 0;
  private lastAcceptedTick: number | null = null;
  private simClock = 0;
  private _droppedSteps = 0;
  private nextChainId = 1;
  private nextImpulseOrder = 0;

  constructor(
    private readonly bounds: ResolvedBounds,
    private readonly isWetCheck: (x: number, z: number) => boolean,
  ) {}

  get droppedSteps(): number {
    return this._droppedSteps;
  }

  get simulationTime(): number {
    return this.simClock;
  }

  get pendingImpulseCount(): number {
    return this.pendingImpulses.length;
  }

  get queuedStepCount(): number {
    return this.tickQueue.length;
  }

  private isWet(x: number, z: number): boolean {
    return x >= this.bounds.minX && x <= this.bounds.maxX &&
      z >= this.bounds.minZ && z <= this.bounds.maxZ && this.isWetCheck(x, z);
  }

  addImpulse(
    x: number,
    z: number,
    strength: number,
    radius: number,
    options?: { ring?: boolean; time?: number; tick?: number },
  ): boolean {
    if (
      !Number.isFinite(x) ||
      !Number.isFinite(z) ||
      !Number.isFinite(strength) ||
      !Number.isFinite(radius) ||
      radius <= 0
    ) {
      return false;
    }
    const tick = options?.tick;
    if (tick !== undefined && (!Number.isSafeInteger(tick) ||
        (this.lastAcceptedTick !== null && tick <= this.lastAcceptedTick))) return false;
    if (!this.isWet(x, z)) return false;

    return this.queueWetImpulse(x, z, strength, radius, options);
  }

  private queueWetImpulse(
    x: number, z: number, strength: number, radius: number,
    options?: { ring?: boolean; time?: number; tick?: number },
  ): boolean {
    const tick = options?.tick;
    const impulse: QueuedImpulse = {
      u: 0.5 + (x - this.bounds.centerX) / this.bounds.spanX,
      v: 0.5 + (z - this.bounds.centerZ) / this.bounds.spanZ,
      strength: clampNumber(strength, -2, 2),
      radius: Math.max(0.02, radius),
    };
    const order = this.nextImpulseOrder++;
    const ring = Boolean(options?.ring);
    if (tick !== undefined) {
      let contacts = this.contactImpulses.get(tick);
      if (!contacts) {
        if (this.contactImpulses.size >= MAX_STORED_TICK_QUEUE) return false;
        contacts = [];
        this.contactImpulses.set(tick, contacts);
      }
      if (contacts.length >= WATER_MAX_IMPULSES_PER_TICK) return false;
      contacts.push({ x, z, impulse, order, ring });
      return true;
    }
    if (this.pendingImpulses.length < WATER_MAX_IMPULSES_PER_TICK) {
      this.pendingImpulses.push({ order, impulse });
    }
    const time = options?.time;
    this.recordImpact(x, z, impulse, ring, time !== undefined && Number.isFinite(time) ? time : this.simClock);
    return true;
  }

  private recordImpact(x: number, z: number, impulse: QueuedImpulse, visibleRing: boolean, time: number): void {
    const strength = Math.abs(impulse.strength);
    if (visibleRing) {
      this.gpuRings.unshift({
        x,
        z,
        t: time,
        strength: Math.min(1, strength * 2.3),
      });
      if (this.gpuRings.length > WATER_GPU_RING_COUNT) {
        this.gpuRings.pop();
      }
    }

    if (visibleRing || strength >= SOFTWARE_RING_MIN_STRENGTH) {
      this.softwareRipples[this.nextSoftwareRipple]!.set(
        x,
        z,
        time,
        Math.min(1, strength * (1.5 + impulse.radius)),
      );
      this.nextSoftwareRipple = (this.nextSoftwareRipple + 1) % WATER_SOFTWARE_RING_COUNT;
    }

  }

  recordWakePoint(
    x: number,
    z: number,
    speed: number,
    options?: { emitter?: string; foamOnly?: boolean; time?: number },
  ): boolean {
    if (!Number.isFinite(x) || !Number.isFinite(z) || !Number.isFinite(speed)) return false;
    const absSpeed = Math.abs(speed);
    if (absSpeed <= WAKE_MIN_SPEED) return false;
    if (!options?.foamOnly && !this.isWet(x, z)) return false;

    const emitterKey = options?.emitter ?? "default";
    let tracker = this.emitters.get(emitterKey);
    if (!tracker) {
      if (this.emitters.size >= MAX_WAKE_EMITTERS) {
        const oldestKey = this.emitters.keys().next().value;
        if (oldestKey !== undefined) this.emitters.delete(oldestKey);
      }
      tracker = {
        nextStampTime: -Infinity,
        lastTime: -Infinity,
        lastX: x,
        lastZ: z,
        hasLast: false,
        chainId: this.nextChainId++,
        stamps: [],
      };
      this.emitters.set(emitterKey, tracker);
    }

    const timestamp =
      typeof options?.time === "number" && Number.isFinite(options.time)
        ? options.time
        : this.simClock;

    if (timestamp < tracker.lastTime - 1e-6) {
      // Clock rewound: start a clean chain without interpolating backwards.
      tracker.nextStampTime = -Infinity;
      tracker.hasLast = false;
      tracker.chainId = this.nextChainId++;
    }

    if (timestamp < tracker.nextStampTime) {
      return false;
    }

    let teleported = false;
    if (tracker.hasLast) {
      const dist = Math.hypot(x - tracker.lastX, z - tracker.lastZ);
      if (!options?.foamOnly && dist < 0.035) return false;
      if (dist > WAKE_TELEPORT_DISTANCE) {
        teleported = true;
        tracker.chainId = this.nextChainId++;
      }
    }

    tracker.stamps.unshift({
      x,
      z,
      t: timestamp,
      speed: absSpeed,
      emitter: emitterKey,
      chainId: tracker.chainId,
    });
    if (tracker.stamps.length > MAX_STAMPS_PER_EMITTER) {
      tracker.stamps.pop();
    }

    tracker.lastTime = timestamp;
    tracker.lastX = x;
    tracker.lastZ = z;
    tracker.hasLast = true;
    tracker.nextStampTime = timestamp + WAKE_STAMP_INTERVAL;

    if (!options?.foamOnly && !teleported) {
      const wakeStrength = Math.min(0.24, 0.055 + absSpeed * 0.042);
      const wakeRadius = Math.min(0.52, 0.20 + absSpeed * 0.04);
      this.queueWetImpulse(x, z, wakeStrength, wakeRadius, { time: timestamp });
    }

    return true;
  }

  stepFixed(tick: number): boolean {
    if (!Number.isSafeInteger(tick)) return false;
    if (this.lastAcceptedTick !== null && tick <= this.lastAcceptedTick) {
      // Duplicate or out-of-order tick: discard stale pending impulses without double-stepping.
      this.pendingImpulses.length = 0;
      return false;
    }

    const contacts = this.contactImpulses.get(tick) ?? [];
    const impulseBatch = [...this.pendingImpulses, ...contacts]
      .sort((a, b) => a.order - b.order)
      .slice(0, WATER_MAX_IMPULSES_PER_TICK);
    for (const contact of contacts) {
      this.recordImpact(contact.x, contact.z, contact.impulse, contact.ring, this.simClock);
    }
    for (const pendingTick of this.contactImpulses.keys()) {
      if (pendingTick <= tick) this.contactImpulses.delete(pendingTick);
    }
    this.pendingImpulses.length = 0;
    this.lastAcceptedTick = tick;
    this.simClock += FIXED_DT;

    this.tickQueue.push({ tick, impulses: impulseBatch.map((entry) => entry.impulse) });
    if (this.tickQueue.length > MAX_STORED_TICK_QUEUE) {
      const overflow = this.tickQueue.length - MAX_STORED_TICK_QUEUE;
      this.tickQueue.splice(0, overflow);
      this._droppedSteps += overflow;
    }
    return true;
  }

  /**
   * Caps queued ticks to at most 3 per presentation (counting excess as droppedSteps)
   * and returns a snapshot view of the batches to drain in order.
   * Caller commits each batch via `commitOneStep()` ONLY after the GPU write succeeds.
   */
  prepareBatchesForPresentation(): readonly QueuedTickBatch[] {
    if (this.tickQueue.length > WATER_MAX_STALL_TICKS) {
      const excess = this.tickQueue.length - WATER_MAX_STALL_TICKS;
      this.tickQueue.splice(0, excess);
      this._droppedSteps += excess;
    }
    return this.tickQueue.slice();
  }

  commitOneStep(): void {
    this.tickQueue.shift();
  }

  drainAllStepsWithoutGpu(): number {
    const count = this.tickQueue.length;
    if (count > WATER_MAX_STALL_TICKS) {
      this._droppedSteps += count - WATER_MAX_STALL_TICKS;
    }
    this.tickQueue.length = 0;
    return Math.min(count, WATER_MAX_STALL_TICKS);
  }

  /**
   * Packs live trail points (inserting a negative-speed sentinel between distinct chains/emitters
   * so teleports and distinct boats never interpolate across gaps) and computes the bounding rect.
   */
  packGpuTrail(
    seconds: number,
    outTrail: readonly THREE.Vector4[],
    outBound: THREE.Vector4,
  ): number {
    outBound.set(Infinity, Infinity, -Infinity, -Infinity);
    let writeIndex = 0;
    let activeStampCount = 0;
    let previousChainId: number | null = null;

    const activeEmitters: EmitterTracker[] = [];
    for (const [key, tracker] of this.emitters) {
      while (tracker.stamps.length > 0 && seconds - tracker.stamps[tracker.stamps.length - 1]!.t > WAKE_LIFETIME) {
        tracker.stamps.pop();
      }
      if (tracker.stamps.length === 0) {
        if (seconds - tracker.lastTime > WAKE_LIFETIME) {
          this.emitters.delete(key);
        }
      } else {
        activeEmitters.push(tracker);
      }
    }

    for (const [emitterIndex, tracker] of activeEmitters.entries()) {
      const remainingEmitters = activeEmitters.length - emitterIndex;
      const limit = writeIndex + Math.floor((WATER_GPU_TRAIL_POINTS - writeIndex) / remainingEmitters);
      for (let i = 0; i < tracker.stamps.length && writeIndex < limit; i++) {
        const stamp = tracker.stamps[i]!;
        if (stamp.t > seconds) continue;
        if (previousChainId !== null && previousChainId !== stamp.chainId) {
          // Insert a chain-break sentinel if there is room for at least 1 stamp after it.
          if (writeIndex + 1 >= limit) break;
          outTrail[writeIndex++]!.set(0, 0, 0, -1);
        }
        const age = Math.max(0, seconds - stamp.t);
        outTrail[writeIndex++]!.set(stamp.x, stamp.z, age, stamp.speed);
        outBound.set(
          Math.min(outBound.x, stamp.x - 2.9),
          Math.min(outBound.y, stamp.z - 2.9),
          Math.max(outBound.z, stamp.x + 2.9),
          Math.max(outBound.w, stamp.z + 2.9),
        );
        previousChainId = stamp.chainId;
        activeStampCount += 1;
      }
    }

    if (activeStampCount < 2) {
      outBound.set(1, 1, -1, -1);
    }
    return writeIndex;
  }

  packGpuRings(
    seconds: number,
    outRings: readonly THREE.Vector4[],
    outBound: THREE.Vector4,
  ): number {
    outBound.set(Infinity, Infinity, -Infinity, -Infinity);
    let count = 0;
    for (let i = 0; i < this.gpuRings.length; ) {
      const hit = this.gpuRings[i]!;
      const age = seconds - hit.t;
      if (age > GPU_RING_LIFETIME) {
        this.gpuRings.splice(i, 1);
        continue;
      }
      i++;
      if (age < 0) continue;
      const radius = 0.28 + age * 1.47;
      outRings[count++]!.set(hit.x, hit.z, age, hit.strength);
      outBound.set(
        Math.min(outBound.x, hit.x - radius),
        Math.min(outBound.y, hit.z - radius),
        Math.max(outBound.z, hit.x + radius),
        Math.max(outBound.w, hit.z + radius),
      );
    }
    if (count === 0) {
      outBound.set(1, 1, -1, -1);
    }
    return count;
  }

  reset(): void {
    this.pendingImpulses.length = 0;
    this.contactImpulses.clear();
    this.tickQueue.length = 0;
    this.emitters.clear();
    this.gpuRings.length = 0;
    for (const ripple of this.softwareRipples) {
      ripple.set(0, 0, -10, 0);
    }
    this.nextSoftwareRipple = 0;
    this.lastAcceptedTick = null;
    this.simClock = 0;
    this._droppedSteps = 0;
    this.nextChainId = 1;
    this.nextImpulseOrder = 0;
  }
}

const FULLSCREEN_VERTEX = /* glsl */ `
varying vec2 vUv;
void main() {
  vUv = uv;
  gl_Position = vec4(position.xy, 0.0, 1.0);
}
`;

function buildWaveStepFragmentShader(
  bathymetry: ResolvedBathymetry,
  equalCell: boolean,
  squareBounds: boolean,
): string {
  const bathymetryGlsl = buildBathymetrySamplerGlsl(bathymetry.encoding);
  const laplacianExpr = equalCell
    ? `
  float neighbors = texture2D(previous, vUv + sx).r + texture2D(previous, vUv - sx).r
    + texture2D(previous, vUv + sy).r + texture2D(previous, vUv - sy).r;
  float laplacian = (neighbors - 4.0 * prior.r) * mix(uCoeffShallow.x, uCoeffDeep.x, shoreline);
`
    : `
  float hE = texture2D(previous, vUv + sx).r;
  float hW = texture2D(previous, vUv - sx).r;
  float hS = texture2D(previous, vUv + sy).r;
  float hN = texture2D(previous, vUv - sy).r;
  vec2 coeff = mix(uCoeffShallow, uCoeffDeep, shoreline);
  float laplacian = (hE + hW - 2.0 * prior.r) * coeff.x + (hS + hN - 2.0 * prior.r) * coeff.y;
`;

  return /* glsl */ `
varying vec2 vUv;
uniform sampler2D previous;
uniform vec2 texel;
uniform vec2 uFieldSpan;
uniform vec2 uCoeffDeep;
uniform vec2 uCoeffShallow;
uniform int count;
uniform vec4 dots[${WATER_MAX_IMPULSES_PER_TICK}];
${bathymetryGlsl}

void main() {
  vec2 prior = texture2D(previous, vUv).rg;
  float riverDepth = sampleBathymetry(vUv);
  float shoreline = smoothstep(.015, .55, riverDepth);
  vec2 sx = vec2(texel.x, 0.0), sy = vec2(0.0, texel.y);
${laplacianExpr}
  float edge = min(min(vUv.x, 1.0 - vUv.x), min(vUv.y, 1.0 - vUv.y));
  float speed = (prior.g + laplacian)
    * mix(0.74, 0.977, shoreline * smoothstep(0.007, 0.062, edge));
  for (int n = 0; n < ${WATER_MAX_IMPULSES_PER_TICK}; n++) {
    if (n >= count) break;
    vec2 off = (vUv - dots[n].xy)${squareBounds ? "" : " * uFieldSpan"} / dots[n].w;
    speed += dots[n].z * exp(-dot(off, off) * 1.7);
  }
  gl_FragColor = vec4(clamp((prior.r + speed) * 0.997, -1.3, 1.3), speed, 0., 1.) * shoreline;
}
`;
}

/**
 * GPU HalfFloat ping-pong height/velocity wave field.
 * Owns its two targets, fullscreen quad geometry, and shader material, disposing each exactly once.
 */
export class GpuWaveField {
  readonly resolution: readonly [number, number];
  readonly texel: THREE.Vector2;
  readonly coeffs: WaveStencilCoeffs;
  private front: THREE.WebGLRenderTarget;
  private back: THREE.WebGLRenderTarget;
  private readonly dots: THREE.Vector4[] = Array.from(
    { length: WATER_MAX_IMPULSES_PER_TICK },
    () => new THREE.Vector4(),
  );
  private readonly quadGeometry: THREE.PlaneGeometry;
  private readonly material: THREE.ShaderMaterial;
  private readonly impulseRadiusUnit: number;
  private readonly scene: THREE.Scene;
  private readonly camera = new THREE.Camera();
  private readonly uniforms: Record<string, THREE.IUniform>;
  private disposed = false;

  constructor(
    private readonly renderer: THREE.WebGLRenderer,
    bounds: ResolvedBounds,
    resolution: readonly [number, number],
    bathymetry: ResolvedBathymetry,
    speedMps?: number,
  ) {
    this.resolution = [Math.max(2, Math.floor(resolution[0])), Math.max(2, Math.floor(resolution[1]))];
    this.texel = new THREE.Vector2(1 / this.resolution[0], 1 / this.resolution[1]);
    this.coeffs = computeWaveStencilCoeffs(bounds, this.resolution, speedMps);
    const squareBounds = bounds.spanX === bounds.spanZ;
    this.impulseRadiusUnit = squareBounds ? bounds.spanX : 1;

    this.front = this.createTarget();
    try {
      this.back = this.createTarget();
    } catch (err) {
      this.front.dispose();
      throw err;
    }

    this.uniforms = {
      previous: { value: this.front.texture },
      texel: { value: this.texel },
      uFieldSpan: { value: new THREE.Vector2(bounds.spanX, bounds.spanZ) },
      uCoeffDeep: { value: new THREE.Vector2(this.coeffs.deepX, this.coeffs.deepZ) },
      uCoeffShallow: { value: new THREE.Vector2(this.coeffs.shallowX, this.coeffs.shallowZ) },
      count: { value: 0 },
      dots: { value: this.dots },
      uUniformDepth: { value: bathymetry.uniformDepth },
      uBathymetry: { value: bathymetry.texture },
      uBathymetryRange: { value: new THREE.Vector2(bathymetry.rangeOffset, bathymetry.rangeScale) },
    };

    this.quadGeometry = new THREE.PlaneGeometry(2, 2);
    this.material = new THREE.ShaderMaterial({
      name: "ReactiveWaterWaveStep",
      uniforms: this.uniforms,
      vertexShader: FULLSCREEN_VERTEX,
      fragmentShader: buildWaveStepFragmentShader(bathymetry, this.coeffs.equalCell, squareBounds),
      depthTest: false,
      depthWrite: false,
      toneMapped: false,
    });
    const cacheKey = `rw-wave:${bathymetry.encoding}:${this.coeffs.equalCell ? "eq" : "rect"}`;
    this.material.customProgramCacheKey = () => cacheKey;

    this.scene = new THREE.Scene();
    const quad = new THREE.Mesh(this.quadGeometry, this.material);
    quad.frustumCulled = false;
    this.scene.add(quad);

    try {
      validateWaterMaterial(renderer, quad, "wave-shader-compile-failed");
      this.clearTargets(true);
    } catch (err) {
      this.dispose();
      throw err;
    }
  }

  private createTarget(): THREE.WebGLRenderTarget {
    return new THREE.WebGLRenderTarget(this.resolution[0], this.resolution[1], {
      type: THREE.HalfFloatType,
      depthBuffer: false,
      stencilBuffer: false,
      magFilter: THREE.LinearFilter,
      minFilter: THREE.LinearFilter,
      wrapS: THREE.ClampToEdgeWrapping,
      wrapT: THREE.ClampToEdgeWrapping,
    });
  }

  get texture(): THREE.Texture {
    return this.front.texture;
  }

  reset(): void {
    if (this.disposed) return;
    this.clearTargets(false);
  }

  private clearTargets(validate: boolean): void {
    withRestoredRendererState(this.renderer, () => {
      this.renderer.setClearColor(0x000000, 0);
      this.renderer.state?.buffers?.color?.setMask(true);
      for (const target of [this.back, this.front]) {
        if (validate) bindWaterTarget(this.renderer, target, "incomplete-wave-fbo");
        else this.renderer.setRenderTarget(target);
        this.renderer.clear(true, false, false);
      }
    });
  }

  /**
   * Advances the GPU ping-pong field by one fixed 1/60 s tick.
   * Swaps front/back targets ONLY after the draw succeeds so simulation state never corrupts on throw.
   */
  stepOnce(impulses: readonly QueuedImpulse[]): void {
    if (this.disposed) return;
    const count = Math.min(impulses.length, WATER_MAX_IMPULSES_PER_TICK);
    for (let i = 0; i < count; i++) {
      const imp = impulses[i]!;
      this.dots[i]!.set(imp.u, imp.v, imp.strength, imp.radius / this.impulseRadiusUnit);
    }

    withRestoredRendererState(this.renderer, () => {
      if (this.renderer.xr) this.renderer.xr.enabled = false;
      if (this.renderer.shadowMap) {
        this.renderer.shadowMap.autoUpdate = false;
        this.renderer.shadowMap.needsUpdate = false;
      }
      this.renderer.toneMapping = THREE.NoToneMapping;
      this.renderer.autoClear = true;

      this.uniforms.previous!.value = this.front.texture;
      this.uniforms.count!.value = count;
      this.renderer.setRenderTarget(this.back);
      this.renderer.render(this.scene, this.camera);
    });

    // Commit ping-pong swap ONLY after render succeeded cleanly.
    const nextFront = this.back;
    this.back = this.front;
    this.front = nextFront;
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.front.dispose();
    this.back.dispose();
    this.quadGeometry.dispose();
    this.material.dispose();
  }
}

function smoothstepCpu(edge0: number, edge1: number, x: number): number {
  const t = clampNumber((x - edge0) / (edge1 - edge0), 0, 1);
  return t * t * (3 - 2 * t);
}

/**
 * Pure CPU reference stencil matching `GpuWaveField` equation-for-equation.
 * Used for deterministic solver verification, rectangular CFL stability checks, and CPU/GPU parity tests.
 */
export class CpuWaveFieldReference {
  readonly width: number;
  readonly height: number;
  readonly coeffs: WaveStencilCoeffs;
  private frontH: Float32Array;
  private frontV: Float32Array;
  private backH: Float32Array;
  private backV: Float32Array;
  private readonly depths: Float32Array;

  constructor(
    private readonly bounds: ResolvedBounds,
    resolution: readonly [number, number],
    depthAt: (x: number, z: number) => number,
    speedMps?: number,
  ) {
    this.width = Math.max(2, Math.floor(resolution[0]));
    this.height = Math.max(2, Math.floor(resolution[1]));
    this.coeffs = computeWaveStencilCoeffs(bounds, [this.width, this.height], speedMps);
    const count = this.width * this.height;
    this.frontH = new Float32Array(count);
    this.frontV = new Float32Array(count);
    this.backH = new Float32Array(count);
    this.backV = new Float32Array(count);
    this.depths = new Float32Array(count);
    for (let row = 0; row < this.height; row++) {
      const z = bounds.minZ + ((row + 0.5) / this.height) * bounds.spanZ;
      for (let col = 0; col < this.width; col++) {
        const x = bounds.minX + ((col + 0.5) / this.width) * bounds.spanX;
        this.depths[row * this.width + col] = depthAt(x, z);
      }
    }
  }

  reset(): void {
    this.frontH.fill(0);
    this.frontV.fill(0);
    this.backH.fill(0);
    this.backV.fill(0);
  }

  heightAt(ix: number, iz: number): number {
    const cx = clampNumber(Math.floor(ix), 0, this.width - 1);
    const cz = clampNumber(Math.floor(iz), 0, this.height - 1);
    return this.frontH[cz * this.width + cx] ?? 0;
  }

  velocityAt(ix: number, iz: number): number {
    const cx = clampNumber(Math.floor(ix), 0, this.width - 1);
    const cz = clampNumber(Math.floor(iz), 0, this.height - 1);
    return this.frontV[cz * this.width + cx] ?? 0;
  }

  maxAbsHeight(): number {
    let maxVal = 0;
    for (let i = 0; i < this.frontH.length; i++) {
      const a = Math.abs(this.frontH[i]!);
      if (a > maxVal) maxVal = a;
    }
    return maxVal;
  }

  step(impulses: readonly QueuedImpulse[]): void {
    const w = this.width;
    const h = this.height;
    const count = Math.min(impulses.length, WATER_MAX_IMPULSES_PER_TICK);
    const { deepX, deepZ, shallowX, shallowZ, equalCell } = this.coeffs;

    for (let row = 0; row < h; row++) {
      const v = (row + 0.5) / h;
      const rowN = Math.max(0, row - 1);
      const rowS = Math.min(h - 1, row + 1);
      for (let col = 0; col < w; col++) {
        const u = (col + 0.5) / w;
        const colW = Math.max(0, col - 1);
        const colE = Math.min(w - 1, col + 1);
        const idx = row * w + col;

        const priorR = this.frontH[idx]!;
        const priorG = this.frontV[idx]!;
        const riverDepth = this.depths[idx]!;
        const shoreline = smoothstepCpu(0.015, 0.55, riverDepth);

        const hE = this.frontH[row * w + colE]!;
        const hW = this.frontH[row * w + colW]!;
        const hS = this.frontH[rowS * w + col]!;
        const hN = this.frontH[rowN * w + col]!;

        let laplacian: number;
        if (equalCell) {
          const c = shallowX + (deepX - shallowX) * shoreline;
          laplacian = (hE + hW + hS + hN - 4 * priorR) * c;
        } else {
          const cx = shallowX + (deepX - shallowX) * shoreline;
          const cz = shallowZ + (deepZ - shallowZ) * shoreline;
          laplacian = (hE + hW - 2 * priorR) * cx + (hS + hN - 2 * priorR) * cz;
        }

        const edge = Math.min(Math.min(u, 1 - u), Math.min(v, 1 - v));
        const damp = 0.74 + (0.977 - 0.74) * (shoreline * smoothstepCpu(0.007, 0.062, edge));
        let speed = (priorG + laplacian) * damp;

        for (let n = 0; n < count; n++) {
          const imp = impulses[n]!;
          const offX = ((u - imp.u) * this.bounds.spanX) / imp.radius;
          const offZ = ((v - imp.v) * this.bounds.spanZ) / imp.radius;
          speed += imp.strength * Math.exp(-(offX * offX + offZ * offZ) * 1.7);
        }

        this.backH[idx] = clampNumber((priorR + speed) * 0.997, -1.3, 1.3) * shoreline;
        this.backV[idx] = speed * shoreline;
      }
    }

    const tmpH = this.frontH;
    const tmpV = this.frontV;
    this.frontH = this.backH;
    this.frontV = this.backV;
    this.backH = tmpH;
    this.backV = tmpV;
  }
}
