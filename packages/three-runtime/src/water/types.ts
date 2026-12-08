import type {
  BufferGeometry,
  Camera,
  ColorRepresentation,
  DataTexture,
  Group,
  IUniform,
  Scene,
  WebGLRenderer,
} from "three";
import type { CelLightingController, Vec3Like } from "../cel-material.js";
import type { ContactBus, ContactEvent } from "../contact-bus.js";
import type { RenderCapabilityTier } from "../render-pipeline.js";

export type WaterBounds = readonly [minX: number, minZ: number, maxX: number, maxZ: number];
export type WaterGrid = readonly [x: number, z: number];

export type WaterDepth =
  | number
  | ((x: number, z: number) => number)
  | { texture: DataTexture; ownership?: "borrow" | "transfer" };

export type WaterPalette = Partial<Record<"shallow" | "deep" | "sand" | "sky" | "foam", ColorRepresentation>>;

export interface WaterStyle {
  uniforms: Readonly<Record<string, IUniform>>;
  /** Defines `bool waterCutout(vec3 world)`. Compiled out when omitted. */
  cutout?: string;
  gpu?: {
    declarations?: string;
    afterAbsorption?: string;
    bowFoam?: string;
  };
  software?: {
    declarations?: string;
    beforeRings?: string;
  };
}

export interface ReactiveWaterReflectionOptions {
  clipBias?: number;
  scale?: number;
  maxSize?: number;
  everyFrames?: number;
  transparentBackground?: boolean;
  layers?: readonly number[];
}

export interface ReactiveWaterOpticsOptions {
  bedScene?: Scene;
  bedScale?: number;
  reflection?: false | ReactiveWaterReflectionOptions;
}

export interface ReactiveWaterCausticsOptions {
  intensity: number;
  turbidity?: number;
}

export interface ReactiveWaterSurfaceOptions {
  bounds?: WaterBounds;
  segments?: WaterGrid;
  geometry?: BufferGeometry;
  clipDry?: boolean;
}

export interface ReactiveWaterWaveOptions {
  resolution?: WaterGrid;
  heightScale?: number;
  speedMps?: number;
}

export interface ReactiveWaterContactsOptions {
  bus: ContactBus;
  map?: (e: ContactEvent) => { strength: number; radius: number } | null;
}

export interface ReactiveWaterOptions {
  renderer: WebGLRenderer;
  bounds: WaterBounds;
  y?: number;
  depth: WaterDepth;
  isWet?: (x: number, z: number) => boolean;
  surface?: ReactiveWaterSurfaceOptions;
  wave?: ReactiveWaterWaveOptions;
  tier?: RenderCapabilityTier;
  optics?: ReactiveWaterOpticsOptions;
  contacts?: ReactiveWaterContactsOptions;
  palette?: WaterPalette;
  sunDirection?: Vec3Like;
  lighting?: CelLightingController;
  style?: WaterStyle;
  caustics?: false | ReactiveWaterCausticsOptions;
}

export type ReactiveWaterBackend = "gpu-full" | "gpu-lite" | "software" | "lost";

export interface ReactiveWaterStatus {
  readonly backend: ReactiveWaterBackend;
  readonly tier: RenderCapabilityTier;
  readonly reason: string | null;
  readonly refraction: boolean;
  readonly planarReflection: boolean;
  readonly droppedSteps: number;
}

export interface ReactiveWaterImpulseOptions {
  ring?: boolean;
  time?: number;
}

export interface ReactiveWaterWakeOptions {
  emitter?: string;
  foamOnly?: boolean;
  time?: number;
}

export interface ReactiveWaterFrameOptions {
  time?: number;
  waves?: number;
  reducedMotion?: boolean;
}

export interface ReactiveWaterHandle {
  readonly group: Group;
  addImpulse(x: number, z: number, strength: number, radius: number, options?: ReactiveWaterImpulseOptions): void;
  recordWakePoint(x: number, z: number, speed: number, options?: ReactiveWaterWakeOptions): void;
  stepFixed(tick: number): void;
  prepare(camera: Camera, frame?: ReactiveWaterFrameOptions): void;
  resize(width: number, height: number, dpr?: number): void;
  setTier(tier: RenderCapabilityTier): void;
  setPalette(palette: WaterPalette): void;
  getStatus(): Readonly<ReactiveWaterStatus>;
  reset(): void;
  dispose(): void;
}

export const WATER_MAX_IMPULSES_PER_TICK = 8;
export const WATER_MAX_STALL_TICKS = 3;
export const WATER_GPU_TRAIL_POINTS = 24;
export const WATER_GPU_RING_COUNT = 12;
export const WATER_SOFTWARE_RING_COUNT = 4;
export const WATER_CONTACT_PLANE_TOLERANCE = 0.35;
export const WATER_MAX_CAUSTIC_GAIN = 0.25;
export const WATER_MAX_SHIMMER_GAIN = 0.02;
export const WATER_DEFAULT_HEIGHT_SCALE = 0.117;
export const WATER_MAX_CFL_SUM = 0.46;
export const WATER_LEGACY_DEEP_COEFF = 0.229;
export const WATER_LEGACY_SHALLOW_COEFF = 0.08;
export const WATER_SHALLOW_RATIO = WATER_LEGACY_SHALLOW_COEFF / WATER_LEGACY_DEEP_COEFF;

export interface ResolvedBounds {
  readonly minX: number;
  readonly minZ: number;
  readonly maxX: number;
  readonly maxZ: number;
  readonly spanX: number;
  readonly spanZ: number;
  readonly centerX: number;
  readonly centerZ: number;
}

export function resolveWaterBounds(bounds: WaterBounds, label = "bounds"): ResolvedBounds {
  const [minX, minZ, maxX, maxZ] = bounds;
  if (
    !Number.isFinite(minX) ||
    !Number.isFinite(minZ) ||
    !Number.isFinite(maxX) ||
    !Number.isFinite(maxZ)
  ) {
    throw new RangeError(`Reactive water ${label} must contain finite coordinates`);
  }
  const spanX = maxX - minX;
  const spanZ = maxZ - minZ;
  if (!Number.isFinite(spanX) || !Number.isFinite(spanZ) || spanX <= 0 || spanZ <= 0) {
    throw new RangeError(`Reactive water ${label} must have positive finite XZ spans`);
  }
  return {
    minX,
    minZ,
    maxX,
    maxZ,
    spanX,
    spanZ,
    centerX: minX + spanX * 0.5,
    centerZ: minZ + spanZ * 0.5,
  };
}

export function resolveWaterGrid(grid: WaterGrid, maxSize: number, label = "grid"): readonly [number, number] {
  const [gx, gz] = grid;
  if (!Number.isFinite(gx) || !Number.isFinite(gz) || gx < 1 || gz < 1) {
    throw new RangeError(`Reactive water ${label} dimensions must be positive finite numbers`);
  }
  const limit = Math.max(1, Math.floor(maxSize));
  return [
    Math.max(1, Math.min(limit, Math.round(gx))),
    Math.max(1, Math.min(limit, Math.round(gz))),
  ];
}

export function clampNumber(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}
