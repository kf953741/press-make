import * as THREE from "three";
import {
  DEFAULT_CEL_FOG_COOL,
  DEFAULT_CEL_FOG_WARM,
  DEFAULT_CEL_SHADOW_TINT,
  DEFAULT_CEL_SUN_COLOR,
  DEFAULT_CEL_SUN_DIR,
  DEFAULT_CEL_SUN_INTENSITY,
  getCelLightingController,
  type CelLightingController,
  type Vec3Like,
} from "./cel-material.js";
import { isSoftwareWebGlContext } from "./half-float-targets.js";
import { createSeededRng } from "./physics.js";
import {
  createPixelDioramaPipeline,
  type PixelDioramaPipelineHandle,
  type PixelDioramaPipelineOptions,
  type PixelDioramaTelemetry,
} from "./pixel-diorama.js";
import {
  createCinemaPostPipeline,
  detectRenderCapabilityTier,
  getArenaLightingPreset,
  type ArenaLightingPresetId,
  type CinemaLookPreset,
  type CinemaPostPipelineHandle,
  type CinemaPostTelemetry,
  type RenderCapabilityTier,
} from "./render-pipeline.js";
import { attachPressMakeSceneProbe } from "./scene-probe.js";
import {
  createStudioIblEnvironment,
  type StudioIblHandle,
  type StudioIblLoaderLike,
  type StudioIblPreset,
  type StudioIblSource,
} from "./studio-ibl.js";

export type CelSkyMood = "golden-hour" | "alpine-day" | "desert-dusk" | "night-city";

export type WorldLightingPresetId = "world" | ArenaLightingPresetId;

export interface CelSkyOptions {
  readonly preset?: CelSkyMood;
  readonly sunDirection?: Vec3Like;
  readonly lighting?: CelLightingController;
  readonly radius?: number;
  readonly cloudQuality?: "high" | "mobile" | "off";
  readonly cloudCount?: number;
  readonly seed?: number;
  readonly sunDiscIntensity?: number;
}

export interface CelSkyHandle {
  readonly group: THREE.Group;
  readonly dome: THREE.Mesh;
  readonly domeMaterial: THREE.ShaderMaterial;
  readonly cloudMeshes: readonly THREE.Mesh[];
  readonly cloudMaterial: THREE.ShaderMaterial | null;
  readonly sunDirection: THREE.Vector3;
  setSunDirection(dir: Vec3Like): void;
  update(time: number, focus?: Vec3Like): void;
  dispose(): void;
}

export interface WorldPresentationAssets {
  readonly hdriUrl?: string;
  readonly hdrUrl?: string;
}

export interface WorldPresentationUpdateParams {
  readonly time?: number;
  readonly dt?: number;
  readonly focus?: Vec3Like;
  readonly actionIntensity?: number;
  readonly boost?: number;
  readonly drift?: number;
  readonly speedNorm?: number;
  readonly heroObject?: THREE.Object3D | null;
}

export interface WorldPresentationOptions {
  readonly look?: CinemaLookPreset;
  readonly preset?: StudioIblPreset | CelSkyMood;
  /**
   * Lighting rig preset: `"world"` (default sun + hemi) or an arena 3-point preset
   * (`"arena-crisp"` | `"hero-daylight"` | `"twilight-clash"`). Selecting an arena preset
   * configures key/hemi/rim directly on the presentation rig so games never stack duplicate light rigs.
   */
  readonly lightingPreset?: WorldLightingPresetId;
  readonly tier?: RenderCapabilityTier;
  readonly width?: number;
  readonly height?: number;
  readonly dpr?: number;
  readonly manageOutputSize?: boolean;
  readonly exposure?: number;
  readonly reducedMotion?: boolean;
  readonly bloom?: boolean;
  readonly autoDowngrade?: boolean;
  readonly assets?: WorldPresentationAssets;
  readonly hdrUrl?: string;
  readonly iblIntensity?: number;
  readonly iblLoader?: StudioIblLoaderLike;
  readonly sunDirection?: Vec3Like;
  readonly sunColor?: THREE.ColorRepresentation;
  readonly sunIntensity?: number;
  readonly sunDistance?: number;
  readonly shadowExtent?: number;
  readonly bounds?: number | { readonly halfExtent?: number; readonly radius?: number };
  readonly shadowMapSize?: number;
  readonly shadowBias?: number;
  readonly shadowNormalBias?: number;
  readonly enableShadows?: boolean;
  readonly hemiSkyColor?: THREE.ColorRepresentation;
  readonly hemiGroundColor?: THREE.ColorRepresentation;
  readonly hemiIntensity?: number;
  readonly shadowTint?: THREE.ColorRepresentation;
  readonly fogWarmColor?: THREE.ColorRepresentation;
  readonly fogCoolColor?: THREE.ColorRepresentation;
  readonly fogStart?: number;
  readonly fogEnd?: number;
  readonly fogColor?: THREE.ColorRepresentation;
  readonly fogDensity?: number;
  readonly sky?: boolean | CelSkyOptions;
  readonly pixelDiorama?: PixelDioramaPipelineOptions;
  readonly getHeroObject?: () => THREE.Object3D | null | undefined;
  readonly registerProbe?: boolean;
  readonly auditOriginalGeometry?: boolean;
}

export interface WorldPresentationTelemetry extends CinemaPostTelemetry {
  readonly lookPreset: CinemaLookPreset;
  readonly lightingPreset: WorldLightingPresetId;
  readonly pixelDiorama: PixelDioramaTelemetry | null;
  readonly iblLoaded: boolean;
  readonly iblSource: StudioIblSource;
  readonly shadowsEnabled: boolean;
  readonly shadowMapSize: number;
  readonly shadowExtent: number;
  readonly texelWorldSize: number;
  readonly skyActive: boolean;
  readonly probeRegistered: boolean;
  readonly lastSnappedTarget: readonly [number, number, number];
}

export interface WorldPresentationHandle {
  readonly ready: Promise<void>;
  readonly look: CinemaLookPreset;
  readonly lightingPreset: WorldLightingPresetId;
  readonly sunLight: THREE.DirectionalLight;
  readonly hemiLight: THREE.HemisphereLight;
  readonly rimLight: THREE.DirectionalLight | null;
  readonly lighting: CelLightingController;
  readonly post: CinemaPostPipelineHandle;
  readonly pixelDiorama: PixelDioramaPipelineHandle | null;
  readonly ibl: StudioIblHandle;
  readonly sky: CelSkyHandle | null;
  readonly roleTags: WeakMap<THREE.Object3D, string>;
  setHeroObject(hero: THREE.Object3D | null): void;
  update(params?: WorldPresentationUpdateParams): void;
  render(dt?: number, unclampedFrameTimeMs?: number): void;
  resize(width: number, height: number, dpr?: number): void;
  setReducedMotion(reduced: boolean): void;
  getTelemetry(): WorldPresentationTelemetry;
  dispose(): void;
}

interface SkyPalette {
  readonly zenith: readonly [number, number, number];
  readonly midSky: readonly [number, number, number];
  readonly roseBand: readonly [number, number, number];
  readonly horizonGold: readonly [number, number, number];
  readonly horizonCool: readonly [number, number, number];
  readonly cloudShadow: readonly [number, number, number];
  readonly cloudMid: readonly [number, number, number];
  readonly cloudHighlight: readonly [number, number, number];
  readonly sunGlowWide: readonly [number, number, number];
  readonly sunGlowTight: readonly [number, number, number];
  readonly sunDisc: readonly [number, number, number];
  readonly defaultSunDir: readonly [number, number, number];
  readonly sunColor: string;
  readonly sunIntensity: number;
  readonly hemiSky: string;
  readonly hemiGround: string;
  readonly hemiIntensity: number;
  readonly shadowTint: string;
  readonly fogWarm: string;
  readonly fogCool: string;
  readonly fogHex: string;
  readonly fogDensity: number;
  readonly iblPreset: StudioIblPreset;
}

const SKY_PALETTES: Readonly<Record<CelSkyMood, SkyPalette>> = {
  "golden-hour": {
    zenith: [0.08, 0.21, 0.50],
    midSky: [0.29, 0.33, 0.60],
    roseBand: [0.82, 0.41, 0.39],
    horizonGold: [0.95, 0.58, 0.30],
    horizonCool: [0.54, 0.41, 0.58],
    cloudShadow: [0.34, 0.26, 0.48],
    cloudMid: [0.92, 0.62, 0.46],
    cloudHighlight: [1.02, 0.88, 0.68],
    sunGlowWide: [0.75, 0.36, 0.14],
    sunGlowTight: [1.15, 0.74, 0.34],
    sunDisc: [2.45, 1.88, 0.96],
    defaultSunDir: [DEFAULT_CEL_SUN_DIR.x, DEFAULT_CEL_SUN_DIR.y, DEFAULT_CEL_SUN_DIR.z],
    sunColor: `#${DEFAULT_CEL_SUN_COLOR.getHexString()}`,
    sunIntensity: DEFAULT_CEL_SUN_INTENSITY,
    hemiSky: "#ffd8a6",
    hemiGround: "#5d5494",
    hemiIntensity: 0.92,
    shadowTint: `#${DEFAULT_CEL_SHADOW_TINT.getHexString()}`,
    fogWarm: `#${DEFAULT_CEL_FOG_WARM.getHexString()}`,
    fogCool: `#${DEFAULT_CEL_FOG_COOL.getHexString()}`,
    fogHex: "#e69b74",
    fogDensity: 0.00055,
    iblPreset: "golden-coast",
  },
  "alpine-day": {
    zenith: [0.07, 0.25, 0.62],
    midSky: [0.24, 0.50, 0.84],
    roseBand: [0.58, 0.78, 0.94],
    horizonGold: [0.94, 0.95, 0.98],
    horizonCool: [0.64, 0.82, 0.96],
    cloudShadow: [0.46, 0.58, 0.76],
    cloudMid: [0.88, 0.93, 0.98],
    cloudHighlight: [1.04, 1.04, 1.01],
    sunGlowWide: [0.56, 0.54, 0.44],
    sunGlowTight: [1.10, 1.02, 0.82],
    sunDisc: [2.55, 2.40, 2.02],
    defaultSunDir: [0.52, 0.42, -0.74],
    sunColor: "#fff2d6",
    sunIntensity: 2.75,
    hemiSky: "#cfe8ff",
    hemiGround: "#5b6d94",
    hemiIntensity: 0.95,
    shadowTint: "#3c4e7c",
    fogWarm: "#c6ddf0",
    fogCool: "#8cb6dc",
    fogHex: "#b2d2ec",
    fogDensity: 0.00048,
    iblPreset: "alpine-day",
  },
  "desert-dusk": {
    zenith: [0.10, 0.14, 0.38],
    midSky: [0.38, 0.25, 0.45],
    roseBand: [0.88, 0.42, 0.28],
    horizonGold: [1.02, 0.54, 0.22],
    horizonCool: [0.58, 0.34, 0.46],
    cloudShadow: [0.36, 0.22, 0.40],
    cloudMid: [0.94, 0.54, 0.36],
    cloudHighlight: [1.06, 0.84, 0.58],
    sunGlowWide: [0.82, 0.34, 0.12],
    sunGlowTight: [1.22, 0.68, 0.28],
    sunDisc: [2.50, 1.72, 0.82],
    defaultSunDir: [0.62, 0.18, -0.76],
    sunColor: "#ffc682",
    sunIntensity: 2.65,
    hemiSky: "#ffbe86",
    hemiGround: "#4a3154",
    hemiIntensity: 0.62,
    shadowTint: "#442f5c",
    fogWarm: "#eb8a52",
    fogCool: "#7a4f74",
    fogHex: "#d47f58",
    fogDensity: 0.00062,
    iblPreset: "golden-coast",
  },
  "night-city": {
    zenith: [0.015, 0.028, 0.075],
    midSky: [0.032, 0.055, 0.130],
    roseBand: [0.070, 0.100, 0.200],
    horizonGold: [0.120, 0.220, 0.360],
    horizonCool: [0.060, 0.110, 0.220],
    cloudShadow: [0.030, 0.050, 0.110],
    cloudMid: [0.070, 0.130, 0.240],
    cloudHighlight: [0.160, 0.280, 0.420],
    sunGlowWide: [0.10, 0.18, 0.32],
    sunGlowTight: [0.24, 0.42, 0.62],
    sunDisc: [0.95, 1.15, 1.45],
    defaultSunDir: [0.38, 0.28, -0.88],
    sunColor: "#8cb8ff",
    sunIntensity: 0.75,
    hemiSky: "#38598a",
    hemiGround: "#121626",
    hemiIntensity: 0.48,
    shadowTint: "#18203a",
    fogWarm: "#18324e",
    fogCool: "#0c162b",
    fogHex: "#0c1528",
    fogDensity: 0.0022,
    iblPreset: "night-city",
  },
};

function toVector3(source: Vec3Like, target = new THREE.Vector3()): THREE.Vector3 {
  if (source instanceof THREE.Vector3) {
    return target.copy(source);
  }
  return target.set(source[0], source[1], source[2]);
}

function toNormalizedDir(source: Vec3Like, fallback: readonly [number, number, number]): THREE.Vector3 {
  const v = toVector3(source);
  if (v.lengthSq() <= 1e-10) {
    v.set(fallback[0], fallback[1], fallback[2]);
  }
  return v.normalize();
}

function resolveSkyMood(
  look: CinemaLookPreset,
  preset?: StudioIblPreset | CelSkyMood,
): CelSkyMood {
  if (preset === "golden-hour" || preset === "alpine-day" || preset === "desert-dusk" || preset === "night-city") {
    return preset;
  }
  if (preset === "golden-coast") return "golden-hour";
  return look === "unbound-neon"
    ? "night-city"
    : look === "standard-pbr" || look === "pixel-diorama-3d"
      ? "alpine-day"
      : "golden-hour";
}

/**
 * Builds a single merged, sculpted multi-lobe volumetric cumulus cloud bank geometry
 * (flat convective base + fBm-sculpted billowing cauliflower upper lobes, zero raw
 * repeated primitive spam) so cel clouds read as 3D painted sky forms from every angle.
 */
function buildSculptedCloudBankGeometry(
  lobeCount: number,
  bankScale: number,
  detail: number,
  rng: () => number,
): THREE.BufferGeometry {
  const positions: number[] = [];
  const normals: number[] = [];
  const template = new THREE.IcosahedronGeometry(1, detail);
  const nonIndexed = template.index ? template.toNonIndexed() : template;
  if (nonIndexed !== template) template.dispose();
  const basePos = nonIndexed.getAttribute("position");
  const v = new THREE.Vector3();

  for (let i = 0; i < lobeCount; i++) {
    const t = lobeCount > 1 ? i / (lobeCount - 1) - 0.5 : 0;
    const domeFactor = 1.0 - Math.abs(t) * 1.08;
    const radius = bankScale * (0.64 + Math.max(0, domeFactor) * 0.56 + rng() * 0.24);
    const sx = radius * (1.38 + rng() * 0.24);
    const sy = radius * (0.56 + rng() * 0.28);
    const sz = radius * (0.92 + rng() * 0.22);
    const ox = t * bankScale * 4.15 + (rng() - 0.5) * bankScale * 0.45;
    const oy = (rng() - 0.34) * bankScale * 0.62 + Math.max(0, domeFactor) * bankScale * 0.28;
    const oz = (rng() - 0.5) * bankScale * 1.35;
    const phase = rng() * Math.PI * 2;

    for (let k = 0; k < basePos.count; k++) {
      const bx = basePos.getX(k);
      const by = basePos.getY(k);
      const bz = basePos.getZ(k);
      // Sculpt organic cumulus ridges on top and gently flatten the convective cloud underside.
      const puffNoise =
        Math.sin(bx * 3.4 + phase) * Math.cos(bz * 2.9 - phase) * 0.14 +
        Math.sin((bx + by) * 5.1 + phase * 1.7) * 0.07;
      const ySculpt = by < 0 ? by * 0.58 : by * (1.0 + puffNoise * 0.9);
      const rSculpt = 1.0 + puffNoise;
      v.set(ox + bx * sx * rSculpt, oy + ySculpt * sy, oz + bz * sz * rSculpt);
      positions.push(v.x, v.y, v.z);

      const nx = bx / Math.max(0.1, sx);
      const ny = (by < 0 ? by * 1.45 : by) / Math.max(0.1, sy);
      const nz = bz / Math.max(0.1, sz);
      const len = Math.hypot(nx, ny, nz) || 1;
      normals.push(nx / len, ny / len, nz / len);
    }
  }
  nonIndexed.dispose();

  const merged = new THREE.BufferGeometry();
  merged.setAttribute("position", new THREE.Float32BufferAttribute(positions, 3));
  merged.setAttribute("normal", new THREE.Float32BufferAttribute(normals, 3));
  merged.computeBoundingSphere();
  return merged;
}

/**
 * Multi-scatter stylized cel sky dome + 3D sculpted sun-lit fBm cel cloud banks
 * ported from Route B (`shaders/sky.ts`), strictly GLSL ES 3.00 compliant.
 */
export function createCelSky(scene: THREE.Scene, opts: CelSkyOptions = {}): CelSkyHandle {
  const mood = opts.preset ?? "golden-hour";
  const pal = SKY_PALETTES[mood];
  const lighting = opts.lighting ?? getCelLightingController(scene);
  const sunDir = toNormalizedDir(opts.sunDirection ?? pal.defaultSunDir, pal.defaultSunDir);
  const radius = Math.max(300, opts.radius ?? 2400);
  const cloudQuality = opts.cloudQuality ?? "high";
  const sunDiscIntensity = Math.max(0, opts.sunDiscIntensity ?? 1.0);

  const group = new THREE.Group();
  group.name = "PressMakeCelSkyGroup";
  group.userData.pressmakeRole = "sky";

  const uTime: THREE.IUniform<number> = { value: lighting.uniforms.uTime.value };
  const uSunDirWorld: THREE.IUniform<THREE.Vector3> = { value: sunDir.clone() };

  const lowCoreSky =
    typeof navigator !== "undefined" &&
    typeof navigator.hardwareConcurrency === "number" &&
    navigator.hardwareConcurrency <= 2;
  const skyGeo = new THREE.SphereGeometry(radius, lowCoreSky ? 24 : 48, lowCoreSky ? 16 : 32);
  const domeMaterial = new THREE.ShaderMaterial({
    side: THREE.BackSide,
    depthFunc: THREE.LessEqualDepth,
    depthWrite: false,
    fog: false,
    uniforms: {
      uTime,
      uSunDirWorld,
      uZenithCol: { value: new THREE.Vector3(...pal.zenith) },
      uMidSkyCol: { value: new THREE.Vector3(...pal.midSky) },
      uRoseBandCol: { value: new THREE.Vector3(...pal.roseBand) },
      uHorizonGold: { value: new THREE.Vector3(...pal.horizonGold) },
      uHorizonCool: { value: new THREE.Vector3(...pal.horizonCool) },
      uCloudShadow: { value: new THREE.Vector3(...pal.cloudShadow) },
      uCloudMid: { value: new THREE.Vector3(...pal.cloudMid) },
      uCloudHighlight: { value: new THREE.Vector3(...pal.cloudHighlight) },
      uSunGlowWide: { value: new THREE.Vector3(...pal.sunGlowWide) },
      uSunGlowTight: { value: new THREE.Vector3(...pal.sunGlowTight) },
      uSunDisc: { value: new THREE.Vector3(...pal.sunDisc) },
      uSunDiscIntensity: { value: sunDiscIntensity },
      uSkyCloudAmount: { value: cloudQuality === "off" ? 0.0 : cloudQuality === "mobile" ? 0.72 : 0.90 },
    },
    vertexShader: /* glsl */ `
      varying vec3 vDir;
      void main() {
        vDir = normalize(position);
        vec3 ray = mat3(viewMatrix) * mat3(modelMatrix) * position;
        vec4 clipPos = projectionMatrix * vec4(ray, 1.0);
        gl_Position = clipPos.xyww;
      }
    `,
    fragmentShader: /* glsl */ `
      uniform float uTime;
      uniform vec3 uSunDirWorld;
      uniform vec3 uZenithCol;
      uniform vec3 uMidSkyCol;
      uniform vec3 uRoseBandCol;
      uniform vec3 uHorizonGold;
      uniform vec3 uHorizonCool;
      uniform vec3 uCloudShadow;
      uniform vec3 uCloudMid;
      uniform vec3 uCloudHighlight;
      uniform vec3 uSunGlowWide;
      uniform vec3 uSunGlowTight;
      uniform vec3 uSunDisc;
      uniform float uSunDiscIntensity;
      uniform float uSkyCloudAmount;
      varying vec3 vDir;

      float skyHash21(vec2 p) {
        p = fract(p * vec2(234.34, 435.345));
        p += dot(p, p + 34.23);
        return fract(p.x * p.y);
      }

      float skyNoise2(vec2 p) {
        vec2 i = floor(p);
        vec2 f = fract(p);
        f = f * f * (3.0 - 2.0 * f);
        return mix(
          mix(skyHash21(i), skyHash21(i + vec2(1.0, 0.0)), f.x),
          mix(skyHash21(i + vec2(0.0, 1.0)), skyHash21(i + vec2(1.0, 1.0)), f.x),
          f.y
        );
      }

      float skyFbm(vec2 p) {
        float v = 0.0;
        float a = 0.5;
        for (int i = 0; i < 4; i++) {
          v += a * skyNoise2(p);
          p = p * 2.05 + vec2(17.3, 9.1);
          a *= 0.5;
        }
        return v;
      }

      void main() {
        vec3 d = normalize(vDir);
        vec3 sunDir = normalize(uSunDirWorld);
        float h = clamp(d.y, -0.1, 1.0);
        float sunDot = max(dot(d, sunDir), 1e-4);

        vec3 horCol = mix(uHorizonCool, uHorizonGold, pow(max(sunDot, 1e-4), 1.45) * 0.86 + 0.18);
        vec3 col = mix(horCol, uRoseBandCol, smoothstep(0.0, 0.14, h));
        col = mix(col, uMidSkyCol, smoothstep(0.12, 0.36, h));
        col = mix(col, uZenithCol, smoothstep(0.32, 0.72, h));

        float sunGlowWide = pow(max(sunDot, 1e-4), 7.0);
        float sunGlowTight = pow(max(sunDot, 1e-4), 48.0);
        col += uSunGlowWide * sunGlowWide * 0.38;
        col += uSunGlowTight * sunGlowTight * 0.62;

        if (d.y > 0.025 && uSkyCloudAmount > 0.01) {
          vec2 cloudUv = d.xz / (d.y + 0.16) * 0.72 + vec2(uTime * 0.004, -uTime * 0.002);
          float cBase = skyFbm(cloudUv * 1.45);
          float cDetail = skyFbm(cloudUv * 3.1 + vec2(4.2, 1.7));
          float cloudDensity = cBase * 0.72 + cDetail * 0.28;
          float bandMask = smoothstep(0.03, 0.13, d.y) * (1.0 - smoothstep(0.45, 0.78, d.y));

          float cloudAlpha = smoothstep(0.50, 0.56, cloudDensity) * bandMask;
          float litShift = skyFbm(cloudUv * 1.45 - sunDir.xz * 0.14);
          float cloudLit = smoothstep(0.45, 0.62, cloudDensity - litShift * 0.42 + 0.22 + sunDot * 0.22);
          vec3 cloudShadow = mix(uCloudShadow, uRoseBandCol * 0.90, sunDot * 0.65);
          vec3 cloudCol = mix(cloudShadow, uCloudMid, smoothstep(0.24, 0.54, cloudLit));
          cloudCol = mix(cloudCol, uCloudHighlight, smoothstep(0.62, 0.78, cloudLit));
          cloudCol += uSunGlowTight * pow(max(sunDot, 1e-4), 5.0) * smoothstep(0.50, 0.62, cloudDensity) * 0.28;

          col = mix(col, cloudCol, cloudAlpha * uSkyCloudAmount);
        }

        float sunAngle = acos(clamp(dot(d, sunDir), -0.9999, 0.9999));
        float sunDisc = (1.0 - smoothstep(0.040, 0.046, sunAngle)) * uSunDiscIntensity;
        float sunRing = (1.0 - smoothstep(0.044, 0.088, sunAngle)) * 0.52 * uSunDiscIntensity;
        col += uSunGlowTight * sunRing;
        col = mix(col, uSunDisc, clamp(sunDisc, 0.0, 1.0));

        gl_FragColor = vec4(col, 1.0);
      }
    `,
  });

  const dome = new THREE.Mesh(skyGeo, domeMaterial);
  dome.name = "PressMakeCelSkyDome";
  dome.castShadow = false;
  dome.receiveShadow = false;
  dome.frustumCulled = false;
  dome.userData.pressmakeRole = "sky";
  group.add(dome);

  const cloudMeshes: THREE.Mesh[] = [];
  const cloudGeos: THREE.BufferGeometry[] = [];
  let cloudMaterial: THREE.ShaderMaterial | null = null;

  if (cloudQuality !== "off") {
    cloudMaterial = new THREE.ShaderMaterial({
      fog: false,
      uniforms: {
        uTime,
        uSunDirWorld,
        uCloudShadow: { value: new THREE.Vector3(...pal.cloudShadow) },
        uCloudMid: { value: new THREE.Vector3(...pal.cloudMid) },
        uCloudHighlight: { value: new THREE.Vector3(...pal.cloudHighlight) },
      },
      vertexShader: /* glsl */ `
        varying vec3 vNormalW;
        varying vec3 vWorldPos;
        void main() {
          vNormalW = normalize(mat3(modelMatrix) * normal);
          vec4 wp = modelMatrix * vec4(position, 1.0);
          vWorldPos = wp.xyz;
          gl_Position = projectionMatrix * viewMatrix * wp;
        }
      `,
      fragmentShader: /* glsl */ `
        uniform float uTime;
        uniform vec3 uSunDirWorld;
        uniform vec3 uCloudShadow;
        uniform vec3 uCloudMid;
        uniform vec3 uCloudHighlight;
        varying vec3 vNormalW;
        varying vec3 vWorldPos;

        float puffHash(vec2 p) {
          p = fract(p * vec2(127.1, 311.7));
          p += dot(p, p + 34.12);
          return fract(p.x * p.y);
        }

        float puffNoise(vec2 p) {
          vec2 i = floor(p);
          vec2 f = fract(p);
          f = f * f * (3.0 - 2.0 * f);
          return mix(
            mix(puffHash(i), puffHash(i + vec2(1.0, 0.0)), f.x),
            mix(puffHash(i + vec2(0.0, 1.0)), puffHash(i + vec2(1.0, 1.0)), f.x),
            f.y
          );
        }

        void main() {
          vec3 n = normalize(vNormalW);
          vec3 sunDir = normalize(uSunDirWorld);
          float detail = puffNoise(vWorldPos.xz * 0.018 + vec2(uTime * 0.012, -uTime * 0.008));
          float ndl = dot(n, sunDir) * 0.5 + 0.5;
          float up = n.y * 0.5 + 0.5;
          float lightVal = ndl * 0.66 + up * 0.34 + (detail - 0.5) * 0.12;
          float band1 = smoothstep(0.40, 0.48, lightVal);
          float band2 = smoothstep(0.70, 0.78, ndl * 0.72 + up * 0.28 + (detail - 0.5) * 0.08);
          vec3 col = mix(uCloudShadow, uCloudMid, band1);
          col = mix(col, uCloudHighlight, band2);
          vec3 viewDir = normalize(cameraPosition - vWorldPos + vec3(1e-5));
          float rim = pow(max(1.0 - max(dot(n, viewDir), 0.0), 1e-4), 3.2);
          float sunRim = smoothstep(0.25, 0.85, dot(n, sunDir) * 0.5 + 0.5);
          col += uCloudHighlight * rim * sunRim * 0.16;
          gl_FragColor = vec4(col, 1.0);
        }
      `,
    });

    // Keep 3D sculpted cel cloud banks well inside typical gameplay far planes (e.g. far=1000)
    // and distribute varied asymmetric clusters across BOTH the coastal cliff and open-ocean
    // horizon so desktop and portrait mobile skies always show layered cel clouds.
    const defaultBanks: ReadonlyArray<{ readonly pos: readonly [number, number, number]; readonly scale: number; readonly lobes: number }> = [
      { pos: [-280, 74, -350], scale: 25, lobes: 8 },
      { pos: [-135, 108, -460], scale: 16, lobes: 6 },
      { pos: [-30, 84, -410], scale: 28, lobes: 8 },
      { pos: [145, 78, -340], scale: 17, lobes: 6 },
      { pos: [280, 100, -475], scale: 24, lobes: 8 },
      { pos: [-215, 64, -520], scale: 21, lobes: 7 },
    ];

    const targetCount = opts.cloudCount !== undefined
      ? Math.max(0, Math.min(12, Math.floor(opts.cloudCount)))
      : cloudQuality === "mobile"
        ? 3
        : defaultBanks.length;
    const detail = cloudQuality === "mobile" ? 1 : 2;
    const rng = createSeededRng((opts.seed ?? 1337) ^ 0x51a7c);
    const scaleRatio = Math.min(1.0, radius / 1200);

    for (let i = 0; i < targetCount; i++) {
      const spec = defaultBanks[i % defaultBanks.length]!;
      const lobes = cloudQuality === "mobile" ? Math.max(4, spec.lobes - 2) : spec.lobes;
      const geo = buildSculptedCloudBankGeometry(lobes, spec.scale * scaleRatio, detail, rng);
      cloudGeos.push(geo);
      const bankMesh = new THREE.Mesh(geo, cloudMaterial);
      bankMesh.name = `PressMakeCelCloudBank_${i}`;
      const angleOffset = i >= defaultBanks.length ? (i - defaultBanks.length + 1) * 0.72 : 0;
      const cosA = Math.cos(angleOffset);
      const sinA = Math.sin(angleOffset);
      const px = (spec.pos[0] * cosA - spec.pos[2] * sinA) * scaleRatio;
      const py = spec.pos[1] * scaleRatio;
      const pz = (spec.pos[0] * sinA + spec.pos[2] * cosA) * scaleRatio;
      bankMesh.position.set(px, py, pz);
      bankMesh.castShadow = false;
      bankMesh.receiveShadow = false;
      bankMesh.userData.pressmakeRole = "sky";
      group.add(bankMesh);
      cloudMeshes.push(bankMesh);
    }
  }

  group.userData.sunDir = sunDir.clone();
  scene.add(group);

  let disposed = false;
  const focusTmp = new THREE.Vector3();

  return {
    group,
    dome,
    domeMaterial,
    cloudMeshes,
    cloudMaterial,
    sunDirection: sunDir,
    setSunDirection(dir: Vec3Like): void {
      if (disposed) return;
      const next = toNormalizedDir(dir, pal.defaultSunDir);
      sunDir.copy(next);
      uSunDirWorld.value.copy(next);
      group.userData.sunDir = sunDir.clone();
    },
    update(time: number, focus?: Vec3Like): void {
      if (disposed) return;
      if (Number.isFinite(time)) {
        uTime.value = time;
      }
      if (focus) {
        toVector3(focus, focusTmp);
        group.position.set(focusTmp.x, 0, focusTmp.z);
      }
    },
    dispose(): void {
      if (disposed) return;
      disposed = true;
      scene.remove(group);
      skyGeo.dispose();
      domeMaterial.dispose();
      for (const geo of cloudGeos) geo.dispose();
      cloudMaterial?.dispose();
    },
  };
}

function resolveShadowMapSize(tier: RenderCapabilityTier, override?: number): number {
  if (typeof override === "number" && Number.isFinite(override) && override >= 256) {
    return Math.round(override);
  }
  if (tier === "mobile-portrait") return 1024;
  if (tier === "low-capability") return 512;
  return 2048;
}

function resolveShadowExtent(opts: WorldPresentationOptions): number {
  if (typeof opts.shadowExtent === "number" && Number.isFinite(opts.shadowExtent) && opts.shadowExtent > 0) {
    return opts.shadowExtent;
  }
  if (typeof opts.bounds === "number" && Number.isFinite(opts.bounds) && opts.bounds > 0) {
    return Math.max(10, opts.bounds);
  }
  if (opts.bounds && typeof opts.bounds === "object") {
    const raw = opts.bounds.halfExtent ?? opts.bounds.radius;
    if (typeof raw === "number" && Number.isFinite(raw) && raw > 0) {
      return Math.max(10, raw);
    }
  }
  return 34;
}

/**
 * Composable Phase 4 World Presentation rig wiring:
 * - Cinema post-processing pipeline (`createCinemaPostPipeline`)
 * - Studio HDRI / procedural PMREM IBL (`createStudioIblEnvironment`)
 * - Raking directional `sunLight` with PCFSoftShadowMap + texel-snapped focus-following frustum
 * - Restrained `HemisphereLight` fill + `getCelLightingController(scene)` sync
 * - Multi-scatter `createCelSky` dome & sculpted 3D cel cloud banks (for sunlit presets)
 * - Automatic live `registerSceneProbe` / cleanup on `dispose()` for host V2 craft auditing
 */
export function createWorldPresentation(
  renderer: THREE.WebGLRenderer,
  scene: THREE.Scene,
  camera: THREE.Camera,
  opts: WorldPresentationOptions = {},
): WorldPresentationHandle {
  const look: CinemaLookPreset = opts.look ?? "stylized-cel";
  const arenaPreset =
    opts.lightingPreset && opts.lightingPreset !== "world"
      ? getArenaLightingPreset(opts.lightingPreset)
      : null;
  const resolvedLightingPreset: WorldLightingPresetId = arenaPreset ? arenaPreset.id : "world";
  const skyMood = resolveSkyMood(look, opts.preset);
  const pal = SKY_PALETTES[skyMood];
  const tier = opts.tier ?? detectRenderCapabilityTier(renderer, {
    ...(opts.width !== undefined ? { width: opts.width } : {}),
    ...(opts.height !== undefined ? { height: opts.height } : {}),
  });
  const softwareRasterizer = isSoftwareWebGlContext(
    typeof renderer.getContext === "function" ? renderer.getContext() : null,
  );
  const shadowsEnabled = opts.enableShadows ?? true;
  const resolvedShadowMapSize = resolveShadowMapSize(tier, opts.shadowMapSize);
  const shadowMapSize = softwareRasterizer ? Math.min(resolvedShadowMapSize, 512) : resolvedShadowMapSize;
  const shadowExtent = resolveShadowExtent(opts);
  const sunDistance = Math.max(30, opts.sunDistance ?? (arenaPreset ? 42 : 95));
  const rimDistance = Math.max(18, Math.min(sunDistance, 34));
  const texelWorldSize = (shadowExtent * 2) / shadowMapSize;
  const resolvedExposure = opts.exposure ?? arenaPreset?.exposure;

  const previousShadows = renderer.shadowMap && { enabled: renderer.shadowMap.enabled, type: renderer.shadowMap.type };
  const previousFog = scene.fog;
  const previousBackground = scene.background;
  if (renderer.shadowMap) {
    renderer.shadowMap.enabled = shadowsEnabled;
    renderer.shadowMap.type = softwareRasterizer ? THREE.BasicShadowMap : THREE.PCFSoftShadowMap;
  }

  const isPixelDiorama = look === "pixel-diorama-3d";
  const post = createCinemaPostPipeline(renderer, scene, camera, {
    preset: look,
    tier: isPixelDiorama ? "low-capability" : tier,
    ...(opts.width !== undefined ? { width: opts.width } : {}),
    ...(opts.height !== undefined ? { height: opts.height } : {}),
    ...(opts.dpr !== undefined ? { dpr: opts.dpr } : {}),
    manageOutputSize: isPixelDiorama ? false : (opts.manageOutputSize ?? true),
    ...(resolvedExposure !== undefined ? { exposure: resolvedExposure } : {}),
    ...(opts.reducedMotion !== undefined ? { reducedMotion: opts.reducedMotion } : {}),
    ...(opts.bloom !== undefined ? { bloom: opts.bloom } : {}),
    ...(isPixelDiorama
      ? { autoDowngrade: false }
      : opts.autoDowngrade !== undefined
        ? { autoDowngrade: opts.autoDowngrade }
        : {}),
  });

  const pixelDiorama: PixelDioramaPipelineHandle | null = isPixelDiorama
    ? createPixelDioramaPipeline(renderer, scene, camera, {
        tier,
        ...(opts.width !== undefined ? { width: opts.width } : {}),
        ...(opts.height !== undefined ? { height: opts.height } : {}),
        ...(opts.dpr !== undefined ? { dpr: opts.dpr } : {}),
        ...(opts.manageOutputSize !== undefined ? { manageOutputSize: opts.manageOutputSize } : {}),
        ...(resolvedExposure !== undefined ? { exposure: resolvedExposure } : {}),
        ...(opts.reducedMotion !== undefined ? { reducedMotion: opts.reducedMotion } : {}),
        ...(opts.pixelDiorama ?? {}),
      })
    : null;

  const iblPreset: StudioIblPreset =
    opts.preset === "golden-coast" || opts.preset === "night-city" || opts.preset === "alpine-day"
      ? opts.preset
      : pal.iblPreset;
  const resolvedHdrUrl = opts.hdrUrl ?? opts.assets?.hdriUrl ?? opts.assets?.hdrUrl;

  const ibl = createStudioIblEnvironment(renderer, scene, {
    preset: iblPreset,
    ...(resolvedHdrUrl !== undefined ? { hdrUrl: resolvedHdrUrl } : {}),
    ...(opts.iblIntensity !== undefined ? { intensity: opts.iblIntensity } : {}),
    ...(opts.iblLoader !== undefined ? { loader: opts.iblLoader } : {}),
  });

  const sunDir = toNormalizedDir(
    opts.sunDirection ?? arenaPreset?.keyDirection ?? pal.defaultSunDir,
    arenaPreset?.keyDirection ?? pal.defaultSunDir,
  );
  const sunColor = new THREE.Color(opts.sunColor ?? arenaPreset?.keyColor ?? pal.sunColor);
  const sunIntensity = opts.sunIntensity ?? arenaPreset?.keyIntensity ?? pal.sunIntensity;
  const shadowTint = opts.shadowTint ?? pal.shadowTint;
  const fogWarmColor = opts.fogWarmColor ?? arenaPreset?.fogColor ?? pal.fogWarm;
  const fogCoolColor = opts.fogCoolColor ?? arenaPreset?.fogColor ?? pal.fogCool;
  const fogStart = opts.fogStart ?? arenaPreset?.fogNear ?? 185;
  const fogEnd = opts.fogEnd ?? arenaPreset?.fogFar ?? 1180;

  const sunLight = new THREE.DirectionalLight(sunColor, sunIntensity);
  sunLight.name = "PressMakeWorldSunLight";
  sunLight.castShadow = shadowsEnabled;
  sunLight.shadow.mapSize.set(shadowMapSize, shadowMapSize);
  sunLight.shadow.camera.near = arenaPreset ? 2 : 10;
  sunLight.shadow.camera.far = Math.max(260, sunDistance * 2.6 + shadowExtent * 2);
  sunLight.shadow.camera.left = -shadowExtent;
  sunLight.shadow.camera.right = shadowExtent;
  sunLight.shadow.camera.top = shadowExtent;
  sunLight.shadow.camera.bottom = -shadowExtent;
  sunLight.shadow.bias = opts.shadowBias ?? (arenaPreset ? -0.0006 : -0.00085);
  sunLight.shadow.normalBias = opts.shadowNormalBias ?? (arenaPreset ? 0.04 : 0.085);
  sunLight.shadow.camera.updateProjectionMatrix();
  scene.add(sunLight);
  scene.add(sunLight.target);

  const hemiLight = new THREE.HemisphereLight(
    opts.hemiSkyColor ?? arenaPreset?.hemiSkyColor ?? pal.hemiSky,
    opts.hemiGroundColor ?? arenaPreset?.hemiGroundColor ?? pal.hemiGround,
    opts.hemiIntensity ?? arenaPreset?.hemiIntensity ?? pal.hemiIntensity,
  );
  hemiLight.name = "PressMakeWorldHemiLight";
  scene.add(hemiLight);

  let rimLight: THREE.DirectionalLight | null = null;
  const rimDir = arenaPreset ? toNormalizedDir(arenaPreset.rimDirection, [-0.58, 0.46, -0.68]) : null;
  if (arenaPreset) {
    rimLight = new THREE.DirectionalLight(arenaPreset.rimColor, arenaPreset.rimIntensity);
    rimLight.name = "PressMakeWorldRimLight";
    rimLight.castShadow = false;
    scene.add(rimLight);
    scene.add(rimLight.target);
  }

  const lighting = getCelLightingController(scene);
  lighting.updateSunLight(sunDir, sunColor, shadowTint, sunIntensity);
  lighting.updateFog(fogWarmColor, fogCoolColor, fogStart, fogEnd);

  const shouldCreateSky =
    opts.sky !== undefined
      ? opts.sky !== false
      : arenaPreset
        ? arenaPreset.id === "hero-daylight" && look === "stylized-cel"
        : look === "stylized-cel";

  if (!scene.fog) {
    if (arenaPreset && opts.fogDensity === undefined) {
      scene.fog = new THREE.Fog(
        new THREE.Color(opts.fogColor ?? arenaPreset.fogColor),
        opts.fogStart ?? arenaPreset.fogNear,
        opts.fogEnd ?? arenaPreset.fogFar,
      );
    } else {
      const fogColor = new THREE.Color(opts.fogColor ?? arenaPreset?.fogColor ?? pal.fogHex);
      scene.fog = new THREE.FogExp2(fogColor, opts.fogDensity ?? pal.fogDensity);
    }
  }
  if (!scene.background && (look !== "stylized-cel" || (arenaPreset && !shouldCreateSky))) {
    scene.background = new THREE.Color(opts.fogColor ?? arenaPreset?.backgroundColor ?? pal.fogHex);
  }
  const worldFog = scene.fog;
  const worldBackground = scene.background;

  let sky: CelSkyHandle | null = null;
  if (shouldCreateSky) {
    const skyOpts: CelSkyOptions = typeof opts.sky === "object" ? opts.sky : {};
    const defaultCloudQuality = softwareRasterizer || tier === "mobile-portrait" || tier === "low-capability" ? "mobile" : "high";
    sky = createCelSky(scene, {
      preset: skyOpts.preset ?? skyMood,
      sunDirection: skyOpts.sunDirection ?? sunDir,
      lighting,
      cloudQuality: skyOpts.cloudQuality ?? defaultCloudQuality,
      ...(skyOpts.radius !== undefined ? { radius: skyOpts.radius } : {}),
      ...(skyOpts.cloudCount !== undefined ? { cloudCount: skyOpts.cloudCount } : {}),
      ...(skyOpts.seed !== undefined ? { seed: skyOpts.seed } : {}),
      ...(skyOpts.sunDiscIntensity !== undefined ? { sunDiscIntensity: skyOpts.sunDiscIntensity } : {}),
    });
  }

  // Precomputed light-space orthonormal basis for shimmer-free shadow texel snapping.
  const lightZ = sunDir.clone().normalize();
  const upRef = Math.abs(lightZ.y) > 0.98 ? new THREE.Vector3(1, 0, 0) : new THREE.Vector3(0, 1, 0);
  sunLight.shadow.camera.up.copy(upRef);
  const lightX = new THREE.Vector3().crossVectors(sunLight.shadow.camera.up, lightZ).normalize();
  const lightY = new THREE.Vector3().crossVectors(lightZ, lightX).normalize();
  const focusVec = new THREE.Vector3();
  const snappedTarget = new THREE.Vector3();

  function snapSunToFocus(focus: Vec3Like): void {
    toVector3(focus, focusVec);
    const px = focusVec.dot(lightX);
    const py = focusVec.dot(lightY);
    const pz = focusVec.dot(lightZ);
    const snappedX = Math.round(px / texelWorldSize) * texelWorldSize;
    const snappedY = Math.round(py / texelWorldSize) * texelWorldSize;
    snappedTarget
      .set(0, 0, 0)
      .addScaledVector(lightX, snappedX)
      .addScaledVector(lightY, snappedY)
      .addScaledVector(lightZ, pz);

    sunLight.target.position.copy(snappedTarget);
    sunLight.position.copy(snappedTarget).addScaledVector(lightZ, sunDistance);
    sunLight.target.updateMatrixWorld();
    sunLight.updateMatrixWorld();

    if (rimLight && rimDir) {
      rimLight.target.position.copy(focusVec);
      rimLight.position.copy(focusVec).addScaledVector(rimDir, rimDistance);
      rimLight.target.updateMatrixWorld();
      rimLight.updateMatrixWorld();
    }
  }

  snapSunToFocus([0, 0, 0]);

  const roleTags = new WeakMap<THREE.Object3D, string>();
  if (sky) {
    roleTags.set(sky.group, "sky");
    roleTags.set(sky.dome, "sky");
    for (const cm of sky.cloudMeshes) roleTags.set(cm, "sky");
  }

  let activeHero: THREE.Object3D | null = null;
  const resolveHero = (): THREE.Object3D | null | undefined =>
    opts.getHeroObject ? opts.getHeroObject() : activeHero;
  const setHeroObject = (hero: THREE.Object3D | null): void => {
    if (activeHero && activeHero !== hero && roleTags.get(activeHero) === "hero") roleTags.delete(activeHero);
    activeHero = hero;
    if (hero) roleTags.set(hero, "hero");
  };

  let probeRegistered = opts.registerProbe !== false;
  const detachProbe = probeRegistered
    ? attachPressMakeSceneProbe({
        renderer,
        scene,
        camera,
        sunLight,
        look,
        getHeroObject: resolveHero,
        roleTags,
        ...(opts.auditOriginalGeometry ? { auditOriginalGeometry: true } : {}),
      })
    : null;

  let disposed = false;
  let elapsedTime = 0;

  return {
    ready: ibl.ready,
    look,
    lightingPreset: resolvedLightingPreset,
    sunLight,
    hemiLight,
    rimLight,
    lighting,
    post,
    pixelDiorama,
    ibl,
    sky,
    roleTags,
    setHeroObject,
    update(params: WorldPresentationUpdateParams = {}): void {
      if (disposed) return;
      if (typeof params.time === "number" && Number.isFinite(params.time)) {
        elapsedTime = params.time;
      } else if (typeof params.dt === "number" && Number.isFinite(params.dt)) {
        elapsedTime += Math.max(0, params.dt);
      }
      lighting.updateTime(elapsedTime);

      if (params.heroObject !== undefined) {
        setHeroObject(params.heroObject);
      }
      const hero = resolveHero();
      if (hero) {
        hero.updateMatrixWorld();
        lighting.updateHeroMatrix(hero.matrixWorld);
      }

      const focus = params.focus ?? (hero ? hero.position : undefined);
      if (focus) {
        snapSunToFocus(focus);
        sky?.update(elapsedTime, focus);
      } else {
        sky?.update(elapsedTime);
      }

      if (
        params.actionIntensity !== undefined ||
        params.boost !== undefined ||
        params.drift !== undefined ||
        params.speedNorm !== undefined
      ) {
        const intensity = params.actionIntensity ?? Math.max(params.boost ?? 0, params.drift ?? 0);
        post.setActionIntensity(intensity, {
          ...(params.boost !== undefined ? { boost: params.boost } : {}),
          ...(params.drift !== undefined ? { drift: params.drift } : {}),
          ...(params.speedNorm !== undefined ? { speedNorm: params.speedNorm } : {}),
        });
      }
    },
    render(dt?: number, unclampedFrameTimeMs?: number): void {
      if (disposed) return;
      if (pixelDiorama) {
        pixelDiorama.render(dt);
      } else {
        post.render(dt, unclampedFrameTimeMs);
      }
    },
    resize(width: number, height: number, dpr?: number): void {
      if (disposed) return;
      if (camera instanceof THREE.PerspectiveCamera && width > 0 && height > 0) {
        camera.aspect = width / height;
        camera.updateProjectionMatrix();
      }
      if (pixelDiorama) {
        pixelDiorama.resize(width, height, dpr);
      } else {
        post.resize(width, height, dpr);
      }
    },
    setReducedMotion(reduced: boolean): void {
      if (disposed) return;
      post.setReducedMotion(reduced);
    },
    getTelemetry(): WorldPresentationTelemetry {
      const postTel = post.getTelemetry();
      const pixelTel = pixelDiorama ? pixelDiorama.getTelemetry() : null;
      return {
        ...postTel,
        ...(pixelTel
          ? {
              postProcessActive: pixelTel.postProcessActive,
              tier: pixelTel.postProcessActive ? tier : "low-capability",
              fallbackReason: pixelTel.fallbackReason,
            }
          : {}),
        lookPreset: look,
        lightingPreset: resolvedLightingPreset,
        pixelDiorama: pixelTel,
        iblLoaded: ibl.iblLoaded(),
        iblSource: ibl.source(),
        shadowsEnabled: Boolean(renderer.shadowMap?.enabled && sunLight.castShadow),
        shadowMapSize,
        shadowExtent,
        texelWorldSize,
        skyActive: sky !== null,
        probeRegistered,
        lastSnappedTarget: [snappedTarget.x, snappedTarget.y, snappedTarget.z],
      };
    },
    dispose(): void {
      if (disposed) return;
      disposed = true;
      if (detachProbe) {
        detachProbe();
        probeRegistered = false;
      }
      sky?.dispose();
      pixelDiorama?.dispose();
      post.dispose();
      ibl.dispose();
      scene.remove(sunLight);
      scene.remove(sunLight.target);
      scene.remove(hemiLight);
      if (rimLight) {
        scene.remove(rimLight);
        scene.remove(rimLight.target);
        rimLight.shadow.dispose();
      }
      sunLight.shadow.dispose();
      if (previousShadows) Object.assign(renderer.shadowMap, previousShadows);
      if (scene.fog === worldFog) scene.fog = previousFog;
      if (scene.background === worldBackground) scene.background = previousBackground;
    },
  };
}
