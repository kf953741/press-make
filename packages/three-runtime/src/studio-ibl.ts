import * as THREE from "three";
import { RGBELoader } from "three/addons/loaders/RGBELoader.js";

export type StudioIblPreset = "golden-coast" | "night-city" | "alpine-day";

export type StudioIblSource = "hdr" | "procedural" | "none";

export interface StudioIblLoaderLike {
  loadAsync(url: string): Promise<THREE.DataTexture>;
}

export interface StudioIblOptions {
  readonly preset?: StudioIblPreset;
  readonly hdrUrl?: string;
  readonly intensity?: number;
  readonly applyBackground?: boolean;
  readonly backgroundBlurriness?: number;
  readonly backgroundIntensity?: number;
  readonly loader?: StudioIblLoaderLike;
}

export interface StudioIblHandle {
  readonly ready: Promise<void>;
  readonly preset: StudioIblPreset;
  readonly cacheHit: boolean;
  readonly texture: () => THREE.Texture | null;
  readonly source: () => StudioIblSource;
  iblLoaded(): boolean;
  setIntensity(intensity: number): void;
  dispose(): void;
}

interface StudioIblPalette {
  readonly zenith: readonly [number, number, number];
  readonly horizon: readonly [number, number, number];
  readonly ground: readonly [number, number, number];
  readonly keyDir: readonly [number, number, number];
  readonly keyColor: readonly [number, number, number];
  readonly keyPower: number;
  readonly rimDir: readonly [number, number, number];
  readonly rimColor: readonly [number, number, number];
  readonly rimPower: number;
  readonly defaultIntensity: number;
}

const STUDIO_IBL_PALETTES: Readonly<Record<StudioIblPreset, StudioIblPalette>> = {
  "golden-coast": {
    zenith: [0.16, 0.22, 0.48],
    horizon: [1.18, 0.64, 0.34],
    ground: [0.22, 0.18, 0.26],
    keyDir: [0.54, 0.24, -0.80],
    keyColor: [3.6, 2.35, 1.32],
    keyPower: 28,
    rimDir: [-0.62, 0.32, 0.72],
    rimColor: [0.55, 0.78, 1.15],
    rimPower: 8,
    defaultIntensity: 1.0,
  },
  "night-city": {
    zenith: [0.03, 0.06, 0.14],
    horizon: [0.12, 0.20, 0.36],
    ground: [0.03, 0.04, 0.08],
    keyDir: [0.42, 0.22, -0.88],
    keyColor: [0.32, 2.45, 3.15],
    keyPower: 18,
    rimDir: [-0.68, 0.26, 0.68],
    rimColor: [2.85, 0.36, 1.48],
    rimPower: 16,
    defaultIntensity: 0.92,
  },
  "alpine-day": {
    zenith: [0.12, 0.34, 0.82],
    horizon: [0.82, 0.94, 1.08],
    ground: [0.46, 0.56, 0.72],
    keyDir: [0.55, 0.68, 0.48],
    keyColor: [3.8, 3.55, 2.95],
    keyPower: 36,
    rimDir: [-0.52, 0.42, -0.74],
    rimColor: [0.65, 0.92, 1.25],
    rimPower: 10,
    defaultIntensity: 1.05,
  },
};

interface CachedIblRecord {
  readonly key: string;
  readonly cacheMap: Map<string, CachedIblRecord>;
  refCount: number;
  disposed: boolean;
  loaded: boolean;
  source: StudioIblSource;
  envTexture: THREE.Texture | null;
  backgroundTexture: THREE.Texture | null;
  pmremTarget: THREE.WebGLRenderTarget | null;
  ownedTextures: Set<THREE.Texture>;
  ready: Promise<void>;
}

const rendererIblCache = new WeakMap<object, Map<string, CachedIblRecord>>();

function canUsePmrem(renderer: THREE.WebGLRenderer | null | undefined): renderer is THREE.WebGLRenderer {
  if (!renderer) return false;
  const r = renderer as unknown as Record<string, unknown>;
  if (
    typeof r.getContext !== "function" ||
    typeof r.getRenderTarget !== "function" ||
    typeof r.setRenderTarget !== "function" ||
    typeof r.render !== "function"
  ) {
    return false;
  }
  try {
    return Boolean(renderer.getContext());
  } catch {
    return false;
  }
}

function buildProceduralStudioEquirectTexture(preset: StudioIblPreset): THREE.DataTexture {
  const pal = STUDIO_IBL_PALETTES[preset];
  const width = 64;
  const height = 32;
  const data = new Uint16Array(width * height * 4);

  const keyLen = Math.hypot(pal.keyDir[0], pal.keyDir[1], pal.keyDir[2]) || 1;
  const kx = pal.keyDir[0] / keyLen;
  const ky = pal.keyDir[1] / keyLen;
  const kz = pal.keyDir[2] / keyLen;

  const rimLen = Math.hypot(pal.rimDir[0], pal.rimDir[1], pal.rimDir[2]) || 1;
  const rx = pal.rimDir[0] / rimLen;
  const ry = pal.rimDir[1] / rimLen;
  const rz = pal.rimDir[2] / rimLen;

  const toHalf = THREE.DataUtils.toHalfFloat;

  for (let y = 0; y < height; y++) {
    const v = (y + 0.5) / height;
    const theta = (1 - v) * Math.PI; // 0 = zenith, PI = nadir
    const sinTheta = Math.sin(theta);
    const cosTheta = Math.cos(theta);

    for (let x = 0; x < width; x++) {
      const u = (x + 0.5) / width;
      const phi = u * Math.PI * 2;
      const dx = sinTheta * Math.cos(phi);
      const dy = cosTheta;
      const dz = sinTheta * Math.sin(phi);

      let r: number;
      let g: number;
      let b: number;
      if (dy >= 0) {
        const t = Math.pow(dy, 0.55);
        r = pal.horizon[0] * (1 - t) + pal.zenith[0] * t;
        g = pal.horizon[1] * (1 - t) + pal.zenith[1] * t;
        b = pal.horizon[2] * (1 - t) + pal.zenith[2] * t;
      } else {
        const t = Math.pow(-dy, 0.65);
        r = pal.horizon[0] * (1 - t) + pal.ground[0] * t;
        g = pal.horizon[1] * (1 - t) + pal.ground[1] * t;
        b = pal.horizon[2] * (1 - t) + pal.ground[2] * t;
      }

      const keyDot = Math.max(0, dx * kx + dy * ky + dz * kz);
      const keyLobe = Math.pow(keyDot, pal.keyPower);
      r += pal.keyColor[0] * keyLobe;
      g += pal.keyColor[1] * keyLobe;
      b += pal.keyColor[2] * keyLobe;

      const rimDot = Math.max(0, dx * rx + dy * ry + dz * rz);
      const rimLobe = Math.pow(rimDot, pal.rimPower);
      r += pal.rimColor[0] * rimLobe;
      g += pal.rimColor[1] * rimLobe;
      b += pal.rimColor[2] * rimLobe;

      const idx = (y * width + x) * 4;
      data[idx] = toHalf(Math.min(16, Math.max(0, r)));
      data[idx + 1] = toHalf(Math.min(16, Math.max(0, g)));
      data[idx + 2] = toHalf(Math.min(16, Math.max(0, b)));
      data[idx + 3] = toHalf(1);
    }
  }

  const tex = new THREE.DataTexture(data, width, height, THREE.RGBAFormat, THREE.HalfFloatType);
  tex.mapping = THREE.EquirectangularReflectionMapping;
  tex.colorSpace = THREE.LinearSRGBColorSpace;
  tex.magFilter = THREE.LinearFilter;
  tex.minFilter = THREE.LinearFilter;
  tex.generateMipmaps = false;
  tex.needsUpdate = true;
  return tex;
}

function prefilterEquirectangular(
  renderer: THREE.WebGLRenderer | null | undefined,
  equirect: THREE.Texture,
  keepSourceTexture: boolean,
): { envTexture: THREE.Texture; pmremTarget: THREE.WebGLRenderTarget | null; disposedSource: boolean } {
  equirect.mapping = THREE.EquirectangularReflectionMapping;
  if (canUsePmrem(renderer)) {
    let pmrem: THREE.PMREMGenerator | null = null;
    try {
      pmrem = new THREE.PMREMGenerator(renderer);
      pmrem.compileEquirectangularShader();
      const rt = pmrem.fromEquirectangular(equirect);
      pmrem.dispose();
      if (!keepSourceTexture) {
        equirect.dispose();
        return { envTexture: rt.texture, pmremTarget: rt, disposedSource: true };
      }
      return { envTexture: rt.texture, pmremTarget: rt, disposedSource: false };
    } catch {
      try {
        pmrem?.dispose();
      } catch {
        // Ignore cleanup errors on partial mocks
      }
    }
  }
  return { envTexture: equirect, pmremTarget: null, disposedSource: false };
}

// A renderer cache owns textures. Only the newest handle for a scene owns its binding.
const sceneIblOwners = new WeakMap<THREE.Scene, { release: () => void }>();

function disposeRecordResources(record: CachedIblRecord): void {
  if (record.disposed) return;
  record.disposed = true;
  record.loaded = false;
  record.source = "none";
  if (record.pmremTarget) {
    try {
      record.pmremTarget.dispose();
    } catch {
      // Ignore cleanup errors
    }
    record.pmremTarget = null;
  }
  for (const tex of record.ownedTextures) {
    try {
      tex.dispose();
    } catch {
      // Ignore cleanup errors
    }
  }
  record.ownedTextures.clear();
  record.envTexture = null;
  record.backgroundTexture = null;
  if (record.cacheMap.get(record.key) === record) {
    record.cacheMap.delete(record.key);
  }
}

/**
 * Loads a local RGBE .hdr environment via RGBELoader + PMREMGenerator with renderer-scoped WeakMap
 * caching and synchronous procedural HDR fallback when hdrUrl is omitted, offline, or in Node tests.
 */
export function createStudioIblEnvironment(
  renderer: THREE.WebGLRenderer | null | undefined,
  scene: THREE.Scene,
  opts?: StudioIblOptions,
): StudioIblHandle {
  const preset: StudioIblPreset = opts?.preset ?? "golden-coast";
  const palette = STUDIO_IBL_PALETTES[preset];
  const hdrUrl = opts?.hdrUrl?.trim() ? opts.hdrUrl.trim() : undefined;
  const applyBackground = Boolean(opts?.applyBackground);
  const backgroundBlurriness = opts?.backgroundBlurriness ?? 0.08;
  const backgroundIntensity = opts?.backgroundIntensity ?? 0.35;
  let intensity = Math.max(0, opts?.intensity ?? palette.defaultIntensity);

  const cacheOwner: object = renderer && typeof renderer === "object" ? renderer : {};
  let cacheMap = rendererIblCache.get(cacheOwner);
  if (!cacheMap) {
    cacheMap = new Map<string, CachedIblRecord>();
    rendererIblCache.set(cacheOwner, cacheMap);
  }

  const cacheKey = `${preset}::${hdrUrl ?? "__procedural__"}::bg=${applyBackground ? 1 : 0}`;
  const existing = cacheMap.get(cacheKey);
  const cacheHit = Boolean(existing && !existing.disposed);

  let released = false;
  let record: CachedIblRecord;
  if (existing && !existing.disposed) {
    record = existing;
    record.refCount += 1;
  } else {
    const newRecord: CachedIblRecord = {
      key: cacheKey,
      cacheMap,
      refCount: 1,
      disposed: false,
      loaded: false,
      source: "none",
      envTexture: null,
      backgroundTexture: null,
      pmremTarget: null,
      ownedTextures: new Set<THREE.Texture>(),
      ready: Promise.resolve(),
    };
    cacheMap.set(cacheKey, newRecord);
    record = newRecord;

    const installProcedural = (): void => {
      if (newRecord.disposed) return;
      const equirect = buildProceduralStudioEquirectTexture(preset);
      const { envTexture, pmremTarget, disposedSource } = prefilterEquirectangular(
        renderer,
        equirect,
        applyBackground,
      );
      if (newRecord.disposed) {
        pmremTarget?.dispose();
        if (!disposedSource) equirect.dispose();
        return;
      }
      newRecord.pmremTarget = pmremTarget;
      newRecord.envTexture = envTexture;
      newRecord.backgroundTexture = applyBackground ? equirect : null;
      if (!disposedSource) newRecord.ownedTextures.add(equirect);
      newRecord.loaded = true;
      newRecord.source = "procedural";
    };

    if (!hdrUrl) {
      // Synchronous procedural PMREM fallback for zero-latency offline / Node usage
      installProcedural();
      newRecord.ready = Promise.resolve();
    } else {
      const loader: StudioIblLoaderLike = opts?.loader ?? new RGBELoader();
      newRecord.ready = loader
        .loadAsync(hdrUrl)
        .then((hdrTex) => {
          if (newRecord.disposed) {
            hdrTex.dispose();
            return;
          }
          const { envTexture, pmremTarget, disposedSource } = prefilterEquirectangular(
            renderer,
            hdrTex,
            applyBackground,
          );
          if (newRecord.disposed) {
            pmremTarget?.dispose();
            if (!disposedSource) hdrTex.dispose();
            return;
          }
          newRecord.pmremTarget = pmremTarget;
          newRecord.envTexture = envTexture;
          newRecord.backgroundTexture = applyBackground ? hdrTex : null;
          if (!disposedSource) newRecord.ownedTextures.add(hdrTex);
          newRecord.loaded = true;
          newRecord.source = "hdr";
        })
        .catch(() => {
          // Graceful offline / 404 / Node fallback to synchronous procedural studio IBL
          installProcedural();
        });
    }
  }

  let restoreScene: (() => void) | undefined;
  const owner = {
    release() {
      if (released) return;
      released = true;
      if (sceneIblOwners.get(scene) === owner) {
        restoreScene?.();
        sceneIblOwners.delete(scene);
      }
      record.refCount -= 1;
      if (record.refCount === 0) disposeRecordResources(record);
    },
  };
  // Acquire the record first so two handles can share a single texture and in-flight load.
  sceneIblOwners.get(scene)?.release();
  sceneIblOwners.set(scene, owner);
  const isOwner = () => !released && sceneIblOwners.get(scene) === owner && !record.disposed;
  const applyToScene = () => {
    const environment = record.envTexture;
    if (!isOwner() || !environment) return;
    const previousEnvironment = scene.environment;
    const previousIntensity = scene.environmentIntensity;
    const previousBackground = scene.background;
    const previousBlurriness = scene.backgroundBlurriness;
    const previousBackgroundIntensity = scene.backgroundIntensity;
    const background = applyBackground ? record.backgroundTexture : null;
    scene.environment = environment;
    scene.environmentIntensity = intensity;
    if (background) {
      scene.background = background;
      scene.backgroundBlurriness = backgroundBlurriness;
      scene.backgroundIntensity = backgroundIntensity;
    }
    restoreScene = () => {
      if (scene.environment === environment) {
        scene.environment = previousEnvironment;
        scene.environmentIntensity = previousIntensity;
      }
      if (background && scene.background === background) {
        scene.background = previousBackground;
        scene.backgroundBlurriness = previousBlurriness;
        scene.backgroundIntensity = previousBackgroundIntensity;
      }
    };
  };

  if (record.loaded) applyToScene();
  const ready = record.loaded ? record.ready : record.ready.then(applyToScene);
  const iblLoaded = () => isOwner() && record.loaded && record.envTexture !== null && scene.environment === record.envTexture;
  return {
    ready,
    preset,
    cacheHit,
    texture: () => isOwner() ? record.envTexture : null,
    source: () => isOwner() ? record.source : "none",
    iblLoaded,
    setIntensity(nextIntensity: number): void {
      if (!isOwner()) return;
      intensity = Number.isFinite(nextIntensity) ? Math.max(0, nextIntensity) : intensity;
      if (iblLoaded()) scene.environmentIntensity = intensity;
    },
    dispose: owner.release,
  };
}
