import * as THREE from "three";
import { EffectComposer } from "three/addons/postprocessing/EffectComposer.js";
import { RenderPass } from "three/addons/postprocessing/RenderPass.js";
import { UnrealBloomPass } from "three/addons/postprocessing/UnrealBloomPass.js";
import { ShaderPass } from "three/addons/postprocessing/ShaderPass.js";
import { OutputPass } from "three/addons/postprocessing/OutputPass.js";
import { FXAAShader } from "three/addons/shaders/FXAAShader.js";
import { isSoftwareWebGlContext, probeHalfFloatTargets } from "./half-float-targets.js";

export type CinemaLookPreset = "stylized-cel" | "unbound-neon" | "standard-pbr" | "pixel-diorama-3d";

export type RenderCapabilityTier =
  | "high-desktop"
  | "balanced-laptop"
  | "mobile-portrait"
  | "low-capability";

export interface RenderTierConfig {
  readonly renderScale: number;
  readonly maxDpr: number;
  readonly msaaSamples: number;
  readonly bloomEnabled: boolean;
  readonly bloomScale: number;
  readonly bloomStrengthScale: number;
  readonly postProcessEnabled: boolean;
}

export const RENDER_TIER_ORDER: readonly RenderCapabilityTier[] = [
  "high-desktop",
  "balanced-laptop",
  "mobile-portrait",
  "low-capability",
];

export const RENDER_TIER_CONFIGS: Readonly<Record<RenderCapabilityTier, RenderTierConfig>> = {
  "high-desktop": {
    renderScale: 1.0,
    maxDpr: 2.0,
    msaaSamples: 4,
    bloomEnabled: true,
    bloomScale: 0.5,
    bloomStrengthScale: 1.0,
    postProcessEnabled: true,
  },
  "balanced-laptop": {
    renderScale: 0.9,
    maxDpr: 1.5,
    msaaSamples: 2,
    bloomEnabled: true,
    bloomScale: 0.5,
    bloomStrengthScale: 0.92,
    postProcessEnabled: true,
  },
  "mobile-portrait": {
    renderScale: 0.92,
    maxDpr: 1.5,
    msaaSamples: 2,
    bloomEnabled: true,
    bloomScale: 0.4,
    bloomStrengthScale: 0.8,
    postProcessEnabled: true,
  },
  "low-capability": {
    renderScale: 0.7,
    maxDpr: 1.0,
    msaaSamples: 0,
    bloomEnabled: false,
    bloomScale: 0.25,
    bloomStrengthScale: 0.0,
    postProcessEnabled: false,
  },
};

export interface ActionIntensityDetail {
  readonly boost?: number;
  readonly speedNorm?: number;
  readonly drift?: number;
}

export interface CinemaPostTelemetry {
  readonly postProcessActive: boolean;
  readonly tier: RenderCapabilityTier;
  readonly preset: CinemaLookPreset;
  readonly bloomStrength: number;
  readonly renderScale: number;
  readonly reducedMotion: boolean;
  readonly actionIntensity: number;
  readonly avgFrameTimeMs: number;
  readonly fallbackReason: string | null;
  readonly adaptiveQuality: "disabled" | "sampling" | "trial-lower-tier" | "paused-unchanged-cadence";
  readonly msaaSamples?: number;
  readonly aaFallback?: "none" | "fxaa";
}

export interface StandardPbrGradeOptions {
  /** Subtle midtone tonal contrast around 0.18 linear grey (default 1.04, clamped 0.85..1.25). */
  readonly contrast?: number;
  /** Subtle color saturation multiplier (default 1.03, clamped 0.80..1.25). */
  readonly saturation?: number;
  /** Subtle cool-shadow / warm-highlight split toning weight in [0, 1] (default 0.25). */
  readonly splitTone?: number;
  /** Subtle optical perimeter vignette darkening in [0, 0.5] (default 0.14). */
  readonly vignette?: number;
}

export interface CinemaPostPipelineOptions {
  readonly preset?: CinemaLookPreset;
  readonly tier?: RenderCapabilityTier;
  readonly width?: number;
  readonly height?: number;
  readonly dpr?: number;
  /** Set false when another integration owns the renderer's output viewport or drawing buffer. */
  readonly manageOutputSize?: boolean;
  readonly exposure?: number;
  readonly reducedMotion?: boolean;
  readonly bloom?: boolean;
  readonly bloomStrength?: number;
  readonly bloomRadius?: number;
  readonly bloomThreshold?: number;
  /**
   * Optional restrained color-grade & vignette fine-tuning for `standard-pbr`.
   * Off by default so `standard-pbr` stays neutral with `gradePass === null`.
   */
  readonly standardPbrGrade?: boolean | StandardPbrGradeOptions;
  /**
   * Enable post-tonemap FXAA fallback when active post-processing resolves `msaaSamples === 0`
   * (default true for non-pixel presets).
   */
  readonly antialiasFallback?: boolean;
  readonly autoDowngrade?: boolean;
  readonly frameBudgetMs?: number;
  readonly downgradeWindowFrames?: number;
  readonly downgradeCooldownFrames?: number;
  /** Fires when a lower tier is tried. The renderer can revert an ineffective trial. */
  readonly onTierDowngrade?: (
    nextTier: RenderCapabilityTier,
    prevTier: RenderCapabilityTier,
    avgFrameMs: number,
  ) => void;
}

export interface CinemaPostPipelineHandle {
  readonly preset: CinemaLookPreset;
  readonly composer: EffectComposer | null;
  readonly bloomPass: UnrealBloomPass | null;
  readonly gradePass: ShaderPass | null;
  readonly outputPass: OutputPass | null;
  readonly aaPass: ShaderPass | null;
  resize(width: number, height: number, dpr?: number): void;
  setActionIntensity(intensity: number, detail?: ActionIntensityDetail): void;
  setReducedMotion(reduced: boolean): void;
  setTier(tier: RenderCapabilityTier): void;
  recordFrameTimeMs(frameTimeMs: number): void;
  render(dt?: number, unclampedFrameTimeMs?: number): void;
  getTelemetry(): CinemaPostTelemetry;
  dispose(): void;
}

interface PresetBloomDefaults {
  readonly exposure: number;
  readonly bloomStrength: number;
  readonly bloomRadius: number;
  readonly bloomThreshold: number;
}

const PRESET_DEFAULTS: Readonly<Record<CinemaLookPreset, PresetBloomDefaults>> = {
  "stylized-cel": {
    exposure: 0.96,
    bloomStrength: 0.28,
    bloomRadius: 0.48,
    bloomThreshold: 1.34,
  },
  "unbound-neon": {
    exposure: 1.0,
    bloomStrength: 0.30,
    bloomRadius: 0.36,
    bloomThreshold: 1.34,
  },
  "standard-pbr": {
    exposure: 1.0,
    bloomStrength: 0.12,
    bloomRadius: 0.36,
    bloomThreshold: 1.65,
  },
  "pixel-diorama-3d": {
    exposure: 1.0,
    bloomStrength: 0.0,
    bloomRadius: 0.25,
    bloomThreshold: 2.0,
  },
};

function createStylizedCelGradePass(): ShaderPass {
  return new ShaderPass({
    name: "PressMakeStylizedCelGrade",
    uniforms: {
      tDiffuse: { value: null },
      uTime: { value: 0 },
      uActionIntensity: { value: 0 },
      uReducedMotion: { value: 0 },
      uResolution: { value: new THREE.Vector2(1280, 720) },
    },
    vertexShader: /* glsl */ `
      varying vec2 vUv;
      void main() {
        vUv = uv;
        gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
      }
    `,
    fragmentShader: /* glsl */ `
      uniform sampler2D tDiffuse;
      uniform float uTime;
      uniform float uActionIntensity;
      uniform float uReducedMotion;
      uniform vec2 uResolution;
      varying vec2 vUv;

      float hash12(vec2 p) {
        vec3 p3 = fract(vec3(p.xyx) * 0.1031);
        p3 += dot(p3, p3.yzx + 33.33);
        return fract((p3.x + p3.y) * p3.z);
      }

      void main() {
        vec2 centered = vUv - 0.5;
        float aspect = uResolution.x / max(uResolution.y, 1.0);
        vec2 aspectC = vec2(centered.x * aspect, centered.y);
        float radial = length(aspectC);
        float motionScale = 1.0 - clamp(uReducedMotion, 0.0, 1.0);
        float action = clamp(uActionIntensity, 0.0, 1.0) * motionScale;

        vec3 col;
        if (action > 0.01) {
          float ca = 0.0011 * action * smoothstep(0.24, 0.78, radial);
          vec2 dir = normalize(centered + vec2(1e-5));
          col.r = texture2D(tDiffuse, clamp(vUv + dir * ca, 0.001, 0.999)).r;
          col.g = texture2D(tDiffuse, vUv).g;
          col.b = texture2D(tDiffuse, clamp(vUv - dir * ca, 0.001, 0.999)).b;
        } else {
          col = texture2D(tDiffuse, vUv).rgb;
        }

        // Route B warm anime split-toning: cool teal-lavender nuance in shadows, apricot-gold highlights
        float luma = dot(col, vec3(0.2126, 0.7152, 0.0722));
        float shadowW = 1.0 - smoothstep(0.05, 0.45, luma);
        float highW = smoothstep(0.45, 1.05, luma);
        col += vec3(-0.008, 0.003, 0.020) * shadowW;
        col += vec3(0.032, 0.014, -0.014) * highW;

        // Crisp anime vibrance lift
        float maxC = max(col.r, max(col.g, col.b));
        float minC = min(col.r, min(col.g, col.b));
        float sat = maxC - minC;
        float vib = (1.0 - sat) * 0.14;
        col = mix(vec3(luma), col, 1.08 + vib);

        // Soft paper warmth grain (static under reducedMotion to prevent flicker)
        float timeStep = motionScale > 0.5 ? floor(uTime * 12.0) * 1.7 : 0.0;
        float grain = (hash12(vUv * uResolution * 0.55 + vec2(timeStep)) - 0.5) * 0.015;
        col += vec3(grain * 1.08, grain * 0.98, grain * 0.85);

        // Outer perimeter manga speed lines strictly during peak action & non-reduced-motion
        if (action > 0.01) {
          float angle = atan(aspectC.y, aspectC.x);
          float sectorA = floor((angle + 3.14159265) * 26.0);
          float sectorB = floor((angle + 3.14159265) * 44.0 + 7.3);
          float randA = hash12(vec2(sectorA, floor(uTime * 16.0) * 0.13 + 3.1));
          float randB = hash12(vec2(sectorB, floor(uTime * 22.0) * 0.19 + 9.7));
          float localA = abs(fract((angle + 3.14159265) * 26.0) - 0.5);
          float localB = abs(fract((angle + 3.14159265) * 44.0 + 7.3) - 0.5);

          float radiusGateA = smoothstep(0.58 + randA * 0.18, 0.90, radial);
          float radiusGateB = smoothstep(0.62 + randB * 0.16, 0.94, radial);
          float strokeA = (1.0 - smoothstep(0.025, 0.075, localA)) * step(0.52, randA) * radiusGateA;
          float strokeB = (1.0 - smoothstep(0.020, 0.055, localB)) * step(0.62, randB) * radiusGateB;

          col = mix(col, vec3(0.08, 0.07, 0.15), strokeB * 0.42 * action);
          col = mix(col, vec3(1.18, 0.95, 0.64), strokeA * 0.72 * action);
        }

        // Warm cinematic framing vignette
        float vig = smoothstep(0.48, 1.08, radial);
        col = mix(col, col * vec3(0.76, 0.70, 0.82), vig * 0.34);

        gl_FragColor = vec4(max(col, vec3(0.0)), 1.0);
      }
    `,
  });
}

function createStandardPbrGradePass(opts?: StandardPbrGradeOptions): ShaderPass {
  const clampNum = (v: number | undefined, fallback: number, min: number, max: number) =>
    typeof v === "number" && Number.isFinite(v) ? Math.max(min, Math.min(max, v)) : fallback;
  return new ShaderPass({
    name: "PressMakeStandardPbrGrade",
    uniforms: {
      tDiffuse: { value: null },
      uResolution: { value: new THREE.Vector2(1280, 720) },
      uContrast: { value: clampNum(opts?.contrast, 1.04, 0.85, 1.25) },
      uSaturation: { value: clampNum(opts?.saturation, 1.03, 0.8, 1.25) },
      uSplitTone: { value: clampNum(opts?.splitTone, 0.25, 0, 1) },
      uVignette: { value: clampNum(opts?.vignette, 0.14, 0, 0.5) },
    },
    vertexShader: /* glsl */ `
      varying vec2 vUv;
      void main() {
        vUv = uv;
        gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
      }
    `,
    fragmentShader: /* glsl */ `
      uniform sampler2D tDiffuse;
      uniform vec2 uResolution;
      uniform float uContrast;
      uniform float uSaturation;
      uniform float uSplitTone;
      uniform float uVignette;
      varying vec2 vUv;

      void main() {
        vec3 col = max(texture2D(tDiffuse, vUv).rgb, vec3(0.0));
        float luma = dot(col, vec3(0.2126, 0.7152, 0.0722));
        col = max(mix(vec3(luma), col, uSaturation), vec3(0.0));

        // Restrained tonal contrast pivoted at 0.18 linear mid-grey; fades out above 1.0 to preserve HDR speculars.
        float pivot = 0.18;
        vec3 contrasted = pivot * pow(max(col / pivot, 0.0001), vec3(uContrast));
        col = mix(contrasted, col, clamp((luma - 1.0) * 0.5, 0.0, 1.0));

        // Subtle filmic split-tone: cool shadows, gently warm highlights.
        float shadowW = 1.0 - smoothstep(0.02, 0.35, luma);
        float highW = smoothstep(0.30, 1.10, luma);
        col += vec3(-0.004, 0.001, 0.008) * shadowW * uSplitTone;
        col += vec3(0.012, 0.006, -0.005) * highW * uSplitTone;

        // Restrained optical lens vignette scaled by aspect ratio.
        vec2 centered = vUv - 0.5;
        float aspect = uResolution.x / max(uResolution.y, 1.0);
        float radial = length(vec2(centered.x * aspect, centered.y));
        float vig = 1.0 - smoothstep(0.45, 1.05, radial) * uVignette;
        col *= vig;

        gl_FragColor = vec4(max(col, vec3(0.0)), 1.0);
      }
    `,
  });
}

function createUnboundNeonLensPass(): ShaderPass {
  return new ShaderPass({
    name: "PressMakeUnboundNeonLens",
    uniforms: {
      tDiffuse: { value: null },
      uTime: { value: 0 },
      uBoost: { value: 0 },
      uSpeedNorm: { value: 0 },
      uDrift: { value: 0 },
      uReducedMotion: { value: 0 },
      uResolution: { value: new THREE.Vector2(1280, 720) },
    },
    vertexShader: /* glsl */ `
      varying vec2 vUv;
      void main() {
        vUv = uv;
        gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
      }
    `,
    fragmentShader: /* glsl */ `
      uniform sampler2D tDiffuse;
      uniform float uTime;
      uniform float uBoost;
      uniform float uSpeedNorm;
      uniform float uDrift;
      uniform float uReducedMotion;
      uniform vec2 uResolution;
      varying vec2 vUv;

      float rand(vec2 co) {
        return fract(sin(dot(co, vec2(12.9898, 78.233))) * 43758.5453);
      }

      void main() {
        vec2 centered = vUv - 0.5;
        float dist = length(centered);
        vec2 dir = centered / max(dist, 1e-4);
        float motionScale = 1.0 - clamp(uReducedMotion, 0.0, 1.0);

        // Action-only outer perimeter radial speed blur & RGB chromatic dispersion (disabled under reducedMotion)
        float edgeMask = pow(max(smoothstep(0.18, 0.78, dist), 0.0001), 1.8);
        float blurStrength = (uSpeedNorm * 0.008 + uBoost * 0.022) * edgeMask * motionScale;
        float caStrength = (uSpeedNorm * 0.0018 + uBoost * 0.0058 + uDrift * 0.0020) * edgeMask * motionScale;

        vec3 col;
        if (blurStrength > 0.0001 || caStrength > 0.0001) {
          vec3 acc = vec3(0.0);
          float weights[5];
          weights[0] = 0.34;
          weights[1] = 0.24;
          weights[2] = 0.18;
          weights[3] = 0.14;
          weights[4] = 0.10;

          for (int i = 0; i < 5; i++) {
            float f = float(i) * 0.25;
            vec2 uvTap = vUv - centered * (blurStrength * f);
            float r = texture2D(tDiffuse, clamp(uvTap + dir * caStrength, 0.001, 0.999)).r;
            float g = texture2D(tDiffuse, clamp(uvTap, 0.001, 0.999)).g;
            float b = texture2D(tDiffuse, clamp(uvTap - dir * caStrength, 0.001, 0.999)).b;
            acc += vec3(r, g, b) * weights[i];
          }
          col = acc;
        } else {
          col = texture2D(tDiffuse, vUv).rgb;
        }

        // Sanitize HDR & apply subtle boost perimeter neon energy rim
        col = clamp(col, vec3(0.0), vec3(16.0));
        float rimMask = smoothstep(0.45, 0.85, dist);
        float rimGlow = rimMask * rimMask * uBoost * motionScale;
        col += vec3(0.0, 0.08, 0.14) * rimGlow;

        // Cinematic vignette preserving wet reflections
        float vig = 1.0 - smoothstep(0.48, 1.02, dist) * (0.28 + uBoost * 0.08 * motionScale);
        col *= vig;

        // Fine cinema film grain (frozen under reducedMotion)
        float grainSeed = motionScale > 0.5 ? fract(uTime * 17.3) : 0.0;
        float grain = (rand(vUv * uResolution + grainSeed) - 0.5) * (0.013 * mix(0.35, 1.0, motionScale));
        col = max(col + grain, 0.0);

        gl_FragColor = vec4(col, 1.0);
      }
    `,
  });
}

function probePostCapabilities(renderer: THREE.WebGLRenderer) {
  if (![renderer.getContext, renderer.getPixelRatio, renderer.getSize, renderer.getRenderTarget,
    renderer.setRenderTarget, renderer.render].every(method => typeof method === "function")) {
    return { supported: false, samples: [], reason: "incomplete-renderer" };
  }
  return probeHalfFloatTargets(renderer, Math.max(...Object.values(RENDER_TIER_CONFIGS).map(config => config.msaaSamples)));
}

export function detectRenderCapabilityTier(
  renderer?: THREE.WebGLRenderer | null,
  viewport?: { readonly width?: number; readonly height?: number },
): RenderCapabilityTier {
  return renderer && !probePostCapabilities(renderer).supported ? "low-capability" : preferredTier(viewport);
}

function preferredTier(viewport?: { readonly width?: number; readonly height?: number }): RenderCapabilityTier {
  const width = viewport?.width ?? (typeof window !== "undefined" ? window.innerWidth : 1280);
  const height = viewport?.height ?? (typeof window !== "undefined" ? window.innerHeight : 720);
  const isPortraitNarrow = width > 0 && height > 0 && width < 768 && height >= width;
  const hasTouch =
    typeof navigator !== "undefined" &&
    typeof navigator.maxTouchPoints === "number" &&
    navigator.maxTouchPoints > 1;
  if (isPortraitNarrow || (hasTouch && Math.min(width, height) < 600)) {
    return "mobile-portrait";
  }

  const cores =
    typeof navigator !== "undefined" && typeof navigator.hardwareConcurrency === "number"
      ? navigator.hardwareConcurrency
      : 8;
  if (cores <= 2) return "low-capability";
  if (cores <= 6) return "balanced-laptop";
  return "high-desktop";
}

function detectPrefersReducedMotion(): boolean {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") return false;
  try {
    return window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  } catch {
    return false;
  }
}

function clamp01(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(1, value));
}

function getNextLowerTier(tier: RenderCapabilityTier): RenderCapabilityTier | null {
  const idx = RENDER_TIER_ORDER.indexOf(tier);
  if (idx < 0 || idx >= RENDER_TIER_ORDER.length - 1) return null;
  return RENDER_TIER_ORDER[idx + 1] ?? null;
}

/**
 * Unified linear HDR post-processing pipeline:
 * RenderPass -> half-res UnrealBloomPass -> optional color-grade/lens pass -> single OutputPass (ACESFilmic).
 * Probing WebGL2 float FBO & MSAA gracefully; falls back cleanly to direct renderer.render(scene, camera)
 * on headless/mock WebGL or low-capability devices, with automatic rolling frame-budget tier downgrade.
 */
export function createCinemaPostPipeline(
  renderer: THREE.WebGLRenderer,
  scene: THREE.Scene,
  camera: THREE.Camera,
  opts?: CinemaPostPipelineOptions,
): CinemaPostPipelineHandle {
  const preset: CinemaLookPreset = opts?.preset ?? "stylized-cel";
  const presetDefaults = PRESET_DEFAULTS[preset];

  const baseBloomStrength = opts?.bloomStrength ?? presetDefaults.bloomStrength;
  const baseBloomRadius = opts?.bloomRadius ?? presetDefaults.bloomRadius;
  const baseBloomThreshold = opts?.bloomThreshold ?? presetDefaults.bloomThreshold;
  const exposure = opts?.exposure ?? presetDefaults.exposure;
  const previousToneMapping = renderer.toneMapping;
  const previousExposure = renderer.toneMappingExposure;
  const previousOutputColorSpace = renderer.outputColorSpace;

  // Enforce unified ACESFilmicToneMapping + sRGB output across both composer & direct fallback
  try {
    renderer.toneMapping = THREE.ACESFilmicToneMapping;
    renderer.toneMappingExposure = exposure;
    renderer.outputColorSpace = THREE.SRGBColorSpace;
  } catch {
    // Allow minimal mock renderers with readonly/missing properties
  }

  let caps = probePostCapabilities(renderer);
  const softwareRasterizer = isSoftwareWebGlContext(
    typeof renderer.getContext === "function" ? renderer.getContext() : null,
  );
  const softwareScale = softwareRasterizer ? 0.35 : 1;
  let tier: RenderCapabilityTier = opts?.tier ?? preferredTier({
    ...(opts?.width !== undefined ? { width: opts.width } : {}),
    ...(opts?.height !== undefined ? { height: opts.height } : {}),
  });

  const initialSize = (() => {
    if (opts?.width && opts?.height) {
      return { width: Math.max(1, Math.floor(opts.width)), height: Math.max(1, Math.floor(opts.height)) };
    }
    try {
      const v = new THREE.Vector2();
      renderer.getSize(v);
      if (v.x > 0 && v.y > 0) {
        return { width: Math.max(1, Math.floor(v.x)), height: Math.max(1, Math.floor(v.y)) };
      }
    } catch {
      // Fallback below
    }
    const w = typeof window !== "undefined" && window.innerWidth > 0 ? window.innerWidth : 1280;
    const h = typeof window !== "undefined" && window.innerHeight > 0 ? window.innerHeight : 720;
    return { width: Math.floor(w), height: Math.floor(h) };
  })();

  let viewportWidth = initialSize.width;
  let viewportHeight = initialSize.height;
  let outputSizeSpecified = opts?.width !== undefined && opts?.height !== undefined;
  let rawDpr = opts?.dpr ?? (() => {
    try {
      return typeof renderer.getPixelRatio === "function" ? renderer.getPixelRatio() || 1 : 1;
    } catch {
      return 1;
    }
  })();

  let reducedMotion = opts?.reducedMotion ?? detectPrefersReducedMotion();
  let actionIntensity = 0;
  let boostAmount = 0;
  let speedNormAmount = 0;
  let driftAmount = 0;
  let elapsed = 0;
  let disposed = false;
  let contextLost = false;

  let composer: EffectComposer | null = null;
  let composerDpr = 1;
  let appliedPostSize: { width: number; height: number; dpr: number; bloomScale: number } | null = null;
  const composerTargets = new WeakSet<THREE.WebGLRenderTarget>();
  let renderPass: RenderPass | null = null;
  let bloomPass: UnrealBloomPass | null = null;
  let gradePass: ShaderPass | null = null;
  let outputPass: OutputPass | null = null;
  let aaPass: ShaderPass | null = null;
  let activeMsaaSamples = 0;
  let fallbackReason: string | null = caps.reason;
  let currentBloomStrength = 0;

  const autoDowngrade = opts?.autoDowngrade ?? true;
  const frameBudgetMs = Math.max(8, opts?.frameBudgetMs ?? 24.0);
  const windowFrames = Math.max(10, Math.floor(opts?.downgradeWindowFrames ?? 45));
  const cooldownFrames = Math.max(10, Math.floor(opts?.downgradeCooldownFrames ?? 45));
  const frameRing = new Float64Array(windowFrames);
  let frameRingCursor = 0;
  let frameRingCount = 0;
  let framesSinceDowngrade = cooldownFrames;
  let lastRenderWallMs: number | null = null;
  let downgradeTrial: { previousTier: RenderCapabilityTier; avgBeforeMs: number; testedLowerGpuWork: boolean } | null = null;
  let adaptivePaused = false;
  let recoveredFrameCount = 0;

  const reducesGpuWork = (prev: RenderCapabilityTier, next: RenderCapabilityTier): boolean => {
    const a = RENDER_TIER_CONFIGS[prev];
    const b = RENDER_TIER_CONFIGS[next];
    return b.renderScale < a.renderScale || b.maxDpr < a.maxDpr ||
      b.msaaSamples < a.msaaSamples || (a.postProcessEnabled && !b.postProcessEnabled);
  };

  const getActiveConfig = (): RenderTierConfig => RENDER_TIER_CONFIGS[tier];
  const samplesForTier = () =>
    softwareRasterizer ? 0 : (caps.samples.find(count => count <= getActiveConfig().msaaSamples) ?? 0);

  const computeEffectiveDpr = (): number => {
    const cfg = getActiveConfig();
    const maxDpr = softwareRasterizer ? Math.min(cfg.maxDpr, 1) : cfg.maxDpr;
    return Math.max(0.5, Math.min(rawDpr, maxDpr));
  };

  const syncUniformsAndBloom = (): void => {
    const cfg = getActiveConfig();
    const active = Boolean(composer && cfg.postProcessEnabled && !disposed);
    const motionGate = reducedMotion ? 0 : 1;

    let targetBloom = 0;
    if (active && bloomPass && cfg.bloomEnabled) {
      if (preset === "unbound-neon") {
        targetBloom = (baseBloomStrength + boostAmount * 0.10 + driftAmount * 0.04) * cfg.bloomStrengthScale;
      } else if (preset === "stylized-cel") {
        targetBloom = (baseBloomStrength + actionIntensity * 0.05) * cfg.bloomStrengthScale;
      } else {
        targetBloom = baseBloomStrength * cfg.bloomStrengthScale;
      }
    }
    currentBloomStrength = Number(targetBloom.toFixed(4));

    if (bloomPass) {
      bloomPass.enabled = active && cfg.bloomEnabled && targetBloom > 0.0005;
      bloomPass.strength = targetBloom;
      if (preset === "unbound-neon") {
        bloomPass.radius = baseBloomRadius + boostAmount * 0.08;
        bloomPass.threshold = Math.max(0.8, baseBloomThreshold - boostAmount * 0.04);
      } else {
        bloomPass.radius = baseBloomRadius;
        bloomPass.threshold = baseBloomThreshold;
      }
    }

    if (gradePass) {
      const u = gradePass.uniforms as Record<string, THREE.IUniform>;
      if (u.uTime) u.uTime.value = elapsed;
      if (u.uReducedMotion) u.uReducedMotion.value = reducedMotion ? 1.0 : 0.0;
      if (preset === "stylized-cel") {
        if (u.uActionIntensity) u.uActionIntensity.value = actionIntensity * motionGate;
      } else if (preset === "unbound-neon") {
        if (u.uBoost) u.uBoost.value = boostAmount * motionGate;
        if (u.uSpeedNorm) u.uSpeedNorm.value = speedNormAmount * motionGate;
        if (u.uDrift) u.uDrift.value = driftAmount * motionGate;
      }
    }
  };

  const outputSize = new THREE.Vector2();
  const resizeOutput = (): void => {
    if (!outputSizeSpecified || opts?.manageOutputSize === false || contextLost ||
        typeof renderer.setDrawingBufferSize !== "function") return;
    const cfg = getActiveConfig();
    // The compositor's scene target is scaled independently. Keep its final canvas
    // sharp; for direct rendering honor the tier's rendering budget on the canvas.
    const scale = (composer ? 1 : cfg.renderScale) * softwareScale;
    const width = Math.max(1, Math.floor(viewportWidth * scale));
    const height = Math.max(1, Math.floor(viewportHeight * scale));
    const dpr = computeEffectiveDpr();
    renderer.getSize(outputSize);
    if (outputSize.x === width && outputSize.y === height && renderer.getPixelRatio() === dpr) return;
    // Unlike setPixelRatio/setSize with updateStyle=true, this does not write CSS dimensions.
    renderer.setDrawingBufferSize(width, height, dpr);
  };

  const applySizes = (): void => {
    const cfg = getActiveConfig();
    const effDpr = computeEffectiveDpr();
    const scaledW = Math.max(1, Math.floor(viewportWidth * cfg.renderScale * softwareScale));
    const scaledH = Math.max(1, Math.floor(viewportHeight * cfg.renderScale * softwareScale));

    resizeOutput();
    if (composer) {
      const last = appliedPostSize;
      if (last?.width === scaledW && last.height === scaledH && last.dpr === effDpr &&
          last.bloomScale === cfg.bloomScale) return;
      // EffectComposer.setPixelRatio internally calls setSize, so never call it
      // for duplicate layout notifications or when only viewport dimensions changed.
      const ratioChanged = composerDpr !== effDpr;
      if (ratioChanged) {
        composer.setPixelRatio(effDpr);
        composerDpr = effDpr;
      }
      if (last?.width !== scaledW || last.height !== scaledH) composer.setSize(scaledW, scaledH);
      if (bloomPass) {
        const bloomW = Math.max(1, Math.floor(scaledW * effDpr * cfg.bloomScale));
        const bloomH = Math.max(1, Math.floor(scaledH * effDpr * cfg.bloomScale));
        // UnrealBloomPass halves its input dimensions internally.
        bloomPass.setSize(bloomW * 2, bloomH * 2);
        bloomPass.resolution.set(bloomW, bloomH);
      }
      if (gradePass) {
        const uRes = (gradePass.uniforms as Record<string, THREE.IUniform>).uResolution;
        if (uRes && uRes.value instanceof THREE.Vector2) {
          uRes.value.set(scaledW * effDpr, scaledH * effDpr);
        }
      }
      if (aaPass) {
        const uAaRes = (aaPass.uniforms as Record<string, THREE.IUniform>).resolution;
        if (uAaRes && uAaRes.value instanceof THREE.Vector2) {
          uAaRes.value.set(1 / Math.max(1, scaledW * effDpr), 1 / Math.max(1, scaledH * effDpr));
        }
      }
      appliedPostSize = { width: scaledW, height: scaledH, dpr: effDpr, bloomScale: cfg.bloomScale };
    }
  };

  const restoreScreenTarget = (autoClear: boolean): void => {
    try {
      renderer.setRenderTarget?.(null);
    } finally {
      renderer.autoClear = autoClear;
    }
  };

  const disposeComposerInternal = (autoClear = renderer.autoClear, restoreScreen = true): boolean => {
    let screenRestored = true;
    try {
      if (restoreScreen) restoreScreenTarget(autoClear);
    } catch {
      // A lost context can no longer bind a render target.
      screenRestored = false;
    }
    if (bloomPass) {
      try {
        bloomPass.dispose();
      } catch {
        // Ignore mock cleanup errors
      }
      bloomPass = null;
    }
    if (gradePass) {
      try {
        gradePass.dispose();
      } catch {
        // Ignore mock cleanup errors
      }
      gradePass = null;
    }
    if (aaPass) {
      try {
        aaPass.dispose();
      } catch {
        // Ignore mock cleanup errors
      }
      aaPass = null;
    }
    if (outputPass) {
      try {
        outputPass.dispose();
      } catch {
        // Ignore mock cleanup errors
      }
      outputPass = null;
    }
    activeMsaaSamples = 0;
    if (renderPass) {
      try {
        renderPass.dispose();
      } catch {
        // Ignore mock cleanup errors
      }
      renderPass = null;
    }
    if (composer) {
      try {
        composer.dispose();
      } catch {
        // Ignore mock cleanup errors
      }
      composer = null;
    }
    appliedPostSize = null;
    return screenRestored;
  };

  const buildComposerIfNeeded = (): void => {
    const cfg = getActiveConfig();
    if (contextLost || disposed) return;
    if (!cfg.postProcessEnabled) {
      disposeComposerInternal();
      fallbackReason = caps.supported ? "low-capability-tier" : caps.reason;
      return;
    }
    if (!caps.supported) {
      disposeComposerInternal();
      fallbackReason = caps.reason ?? "hdr-fbo-unavailable";
      return;
    }
    if (composer) {
      fallbackReason = null;
      applySizes();
      return;
    }

    try {
      const effDpr = computeEffectiveDpr();
      const scaledW = Math.max(1, Math.floor(viewportWidth * cfg.renderScale * softwareScale));
      const scaledH = Math.max(1, Math.floor(viewportHeight * cfg.renderScale * softwareScale));
      const samples = samplesForTier();

      const rt = new THREE.WebGLRenderTarget(
        Math.max(1, Math.floor(scaledW * effDpr)),
        Math.max(1, Math.floor(scaledH * effDpr)),
        {
          type: THREE.HalfFloatType,
          samples,
        },
      );

      try {
        composerDpr = renderer.getPixelRatio();
        composer = new EffectComposer(renderer, rt);
        composerTargets.add(composer.renderTarget1).add(composer.renderTarget2);
      } catch (error) {
        rt.dispose();
        throw error;
      }
      renderPass = new RenderPass(scene, camera);
      composer.addPass(renderPass);

      if (opts?.bloom !== false && !softwareRasterizer) {
        const bloomW = Math.max(1, Math.floor(scaledW * effDpr * cfg.bloomScale));
        const bloomH = Math.max(1, Math.floor(scaledH * effDpr * cfg.bloomScale));
        bloomPass = new UnrealBloomPass(
          new THREE.Vector2(bloomW * 2, bloomH * 2),
          baseBloomStrength * cfg.bloomStrengthScale,
          baseBloomRadius,
          baseBloomThreshold,
        );
        composer.addPass(bloomPass);
      }

      if (preset === "stylized-cel") {
        gradePass = createStylizedCelGradePass();
        composer.addPass(gradePass);
      } else if (preset === "unbound-neon") {
        gradePass = createUnboundNeonLensPass();
        composer.addPass(gradePass);
      } else if (preset === "standard-pbr" && opts?.standardPbrGrade) {
        gradePass = createStandardPbrGradePass(
          typeof opts.standardPbrGrade === "object" ? opts.standardPbrGrade : undefined,
        );
        composer.addPass(gradePass);
      }
      outputPass = new OutputPass();
      composer.addPass(outputPass);
      activeMsaaSamples = samples;
      const enableAaFallback = !softwareRasterizer && samples === 0 && (opts?.antialiasFallback ?? preset !== "pixel-diorama-3d");
      if (enableAaFallback) {
        aaPass = new ShaderPass(FXAAShader);
        composer.addPass(aaPass);
      }
      applySizes();
      fallbackReason = null;
    } catch (err) {
      disposeComposerInternal();
      fallbackReason = err instanceof Error ? err.message : "composer-init-failed";
    }
  };

  const computeRollingAvgMs = (): number => {
    if (frameRingCount === 0) return 0;
    let sum = 0;
    for (let i = 0; i < frameRingCount; i++) {
      sum += frameRing[i] ?? 0;
    }
    return Number((sum / frameRingCount).toFixed(2));
  };

  const applyTier = (nextTier: RenderCapabilityTier): void => {
    if (disposed) return;
    tier = nextTier;
    if (composer && composer.renderTarget1.samples !== samplesForTier()) disposeComposerInternal();
    buildComposerIfNeeded();
    resizeOutput();
    syncUniformsAndBloom();
  };

  const resetPacingSamples = (): void => {
    frameRingCount = 0;
    frameRingCursor = 0;
    framesSinceDowngrade = 0;
  };
  const resetAdaptiveQuality = (): void => {
    resetPacingSamples();
    downgradeTrial = null;
    adaptivePaused = false;
    recoveredFrameCount = 0;
  };
  const setTier = (nextTier: RenderCapabilityTier): void => {
    resetAdaptiveQuality();
    applyTier(nextTier);
  };

  const recordFrameTimeMs = (frameTimeMs: number): void => {
    if (disposed || !Number.isFinite(frameTimeMs) || frameTimeMs <= 0) return;
    // Keep genuine unclamped frame time (only ignore multi-second tab background pauses > 500ms)
    if (frameTimeMs > 500) return;

    frameRing[frameRingCursor] = frameTimeMs;
    frameRingCursor = (frameRingCursor + 1) % windowFrames;
    if (frameRingCount < windowFrames) frameRingCount += 1;
    framesSinceDowngrade += 1;

    if (adaptivePaused) {
      // A new full window of within-budget frames re-arms future trials.
      // A display cap or continuing CPU stall cannot cause an endless cycle.
      recoveredFrameCount = frameTimeMs <= frameBudgetMs ? recoveredFrameCount + 1 : 0;
      if (recoveredFrameCount >= windowFrames) resetAdaptiveQuality();
      return;
    }
    if (!autoDowngrade || frameRingCount < windowFrames || framesSinceDowngrade < cooldownFrames) {
      return;
    }

    const avgMs = computeRollingAvgMs();
    if (downgradeTrial) {
      const trial = downgradeTrial;
      downgradeTrial = null;
      const meaningfulGainMs = Math.max(2, trial.avgBeforeMs * 0.08);
      if (avgMs > frameBudgetMs && trial.avgBeforeMs - avgMs < meaningfulGainMs) {
        if (!trial.testedLowerGpuWork) {
          const nextLower = getNextLowerTier(tier);
          if (nextLower) {
            const prevTier = tier;
            downgradeTrial = {
              previousTier: trial.previousTier,
              avgBeforeMs: trial.avgBeforeMs,
              testedLowerGpuWork: reducesGpuWork(trial.previousTier, nextLower),
            };
            resetPacingSamples();
            applyTier(nextLower);
            opts?.onTierDowngrade?.(nextLower, prevTier, avgMs);
            return;
          }
        }
        // Interval is evidence of pacing, not of GPU load. If it did not
        // respond to fewer pixels, restore authored quality instead of
        // repeatedly degrading the picture.
        applyTier(trial.previousTier);
        adaptivePaused = true;
        resetPacingSamples();
        return;
      }
    }
    if (avgMs > frameBudgetMs) {
      const nextTier = getNextLowerTier(tier);
      if (nextTier) {
        const prevTier = tier;
        downgradeTrial = {
          previousTier: prevTier,
          avgBeforeMs: avgMs,
          testedLowerGpuWork: reducesGpuWork(prevTier, nextTier),
        };
        resetPacingSamples();
        applyTier(nextTier);
        opts?.onTierDowngrade?.(nextTier, prevTier, avgMs);
      }
    }
  };

  const onContextLost = (event: Event) => {
    event.preventDefault();
    contextLost = true;
    disposeComposerInternal();
    fallbackReason = "webgl-context-lost";
    syncUniformsAndBloom();
  };
  const onContextRestored = () => {
    if (disposed) return;
    contextLost = false;
    caps = probePostCapabilities(renderer);
    lastRenderWallMs = null;
    resetAdaptiveQuality();
    buildComposerIfNeeded();
    resizeOutput();
    syncUniformsAndBloom();
  };
  const canvas = renderer.domElement;
  canvas?.addEventListener?.("webglcontextlost", onContextLost);
  canvas?.addEventListener?.("webglcontextrestored", onContextRestored);

  buildComposerIfNeeded();
  resizeOutput();
  syncUniformsAndBloom();

  return {
    preset,
    get composer() {
      return composer;
    },
    get bloomPass() {
      return bloomPass;
    },
    get gradePass() {
      return gradePass;
    },
    get outputPass() {
      return outputPass;
    },
    get aaPass() {
      return aaPass;
    },
    resize(width: number, height: number, dpr?: number): void {
      if (disposed || !Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) return;
      const previousWidth = viewportWidth, previousHeight = viewportHeight, previousDpr = computeEffectiveDpr();
      outputSizeSpecified = true;
      viewportWidth = Math.max(1, Math.floor(width));
      viewportHeight = Math.max(1, Math.floor(height));
      if (typeof dpr === "number" && Number.isFinite(dpr) && dpr > 0) {
        rawDpr = dpr;
      }
      if (viewportWidth !== previousWidth || viewportHeight !== previousHeight || computeEffectiveDpr() !== previousDpr) {
        resetAdaptiveQuality();
      }
      applySizes();
    },
    setActionIntensity(intensity: number, detail?: ActionIntensityDetail): void {
      if (disposed) return;
      actionIntensity = clamp01(intensity);
      boostAmount = clamp01(detail?.boost ?? actionIntensity);
      speedNormAmount = clamp01(detail?.speedNorm ?? actionIntensity);
      driftAmount = clamp01(detail?.drift ?? actionIntensity * 0.65);
      syncUniformsAndBloom();
    },
    setReducedMotion(reduced: boolean): void {
      if (disposed) return;
      reducedMotion = Boolean(reduced);
      syncUniformsAndBloom();
    },
    setTier,
    recordFrameTimeMs,
    render(dt?: number, unclampedFrameTimeMs?: number): void {
      if (disposed || contextLost) return;

      const nowMs = typeof performance !== "undefined" && typeof performance.now === "function"
        ? performance.now()
        : Date.now();
      const wallDeltaMs = lastRenderWallMs !== null ? nowMs - lastRenderWallMs : 0;
      lastRenderWallMs = nowMs;

      // Advance shader time safely (clamped for visual stability)
      const simDt = typeof dt === "number" && Number.isFinite(dt) && dt >= 0 ? Math.min(dt, 0.1) : 1 / 60;
      if (!reducedMotion) {
        elapsed += simDt;
      }
      syncUniformsAndBloom();

      const cfg = getActiveConfig();
      const originalAutoClear = renderer.autoClear;
      if (composer && cfg.postProcessEnabled) {
        try {
          composer.render(simDt);
        } catch (err) {
          // Graceful runtime fallback if composer pass fails mid-frame (e.g. context loss / incomplete mock)
          const screenRestored = disposeComposerInternal(originalAutoClear);
          fallbackReason = err instanceof Error ? err.message : "composer-render-failed";
          resizeOutput();
          syncUniformsAndBloom();
          if (screenRestored && !contextLost) renderer.render(scene, camera);
        }
      } else if (typeof renderer.render === "function") {
        restoreScreenTarget(originalAutoClear);
        renderer.render(scene, camera);
      }
      if (softwareRasterizer && !contextLost) {
        const gl = typeof renderer.getContext === "function" ? renderer.getContext() : null;
        if (gl && typeof gl.finish === "function") gl.finish();
      }

      // The simulation/shader dt may be fixed or clamped. Only an explicit
      // un-clamped sample or the interval between actual renders describes pacing.
      const sampleMs =
        typeof unclampedFrameTimeMs === "number" && Number.isFinite(unclampedFrameTimeMs)
          ? unclampedFrameTimeMs
          : wallDeltaMs;
      if (sampleMs > 0) {
        recordFrameTimeMs(sampleMs);
      }
    },
    getTelemetry(): CinemaPostTelemetry {
      const cfg = getActiveConfig();
      const postProcessActive = Boolean(composer && cfg.postProcessEnabled && !disposed);
      return {
        postProcessActive,
        tier: postProcessActive ? tier : "low-capability",
        preset,
        bloomStrength: postProcessActive ? currentBloomStrength : 0,
        renderScale: cfg.renderScale,
        reducedMotion,
        actionIntensity,
        avgFrameTimeMs: computeRollingAvgMs(),
        fallbackReason,
        adaptiveQuality: !autoDowngrade ? "disabled" : adaptivePaused ? "paused-unchanged-cadence"
          : downgradeTrial ? "trial-lower-tier" : "sampling",
        msaaSamples: postProcessActive ? activeMsaaSamples : 0,
        aaFallback: postProcessActive && aaPass ? "fxaa" : "none",
      };
    },
    dispose(): void {
      if (disposed) return;
      disposed = true;
      canvas?.removeEventListener?.("webglcontextlost", onContextLost);
      canvas?.removeEventListener?.("webglcontextrestored", onContextRestored);
      const activeTarget = renderer.getRenderTarget?.();
      disposeComposerInternal(renderer.autoClear, Boolean(activeTarget && composerTargets.has(activeTarget)));
      renderer.toneMapping = previousToneMapping;
      renderer.toneMappingExposure = previousExposure;
      renderer.outputColorSpace = previousOutputColorSpace;
      currentBloomStrength = 0;
    },
  };
}
