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

  // Software WebGL (SwiftShader / llvmpipe) already runs at reduced softwareScale with
  // MSAA, bloom, and FXAA disabled; skip default adaptive tier cycling so slow CPU frames
  // do not trigger mid-run render-target disposal/reallocation churn or flip postProcessActive.
  const autoDowngrade = opts?.autoDowngrade ?? !softwareRasterizer;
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
        aaPass.needsSwap = false;
        composer.addPass(aaPass);
      } else {
        // OutputPass renders directly to screen; disable its inherited buffer swap so
        // two-pass pipelines (e.g. standard-pbr on SwiftShader) never lazily allocate
        // an unused second full-screen render target on frame 2.
        outputPass.needsSwap = false;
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

/* -------------------------------------------------------------------------- */
/*  Arena / MOBA Lighting Presets, Grounding Contact Shadows & Rim Clarity    */
/* -------------------------------------------------------------------------- */

export const ARENA_LIGHTING_PRESET_IDS = [
  "arena-crisp",
  "hero-daylight",
  "twilight-clash",
] as const;

export type ArenaLightingPresetId = (typeof ARENA_LIGHTING_PRESET_IDS)[number];

export interface ArenaLightingPreset {
  readonly id: ArenaLightingPresetId;
  readonly keyColor: string;
  readonly keyIntensity: number;
  readonly keyDirection: readonly [number, number, number];
  readonly hemiSkyColor: string;
  readonly hemiGroundColor: string;
  readonly hemiIntensity: number;
  readonly rimColor: string;
  readonly rimIntensity: number;
  readonly rimDirection: readonly [number, number, number];
  readonly exposure: number;
  readonly backgroundColor: string;
  readonly fogColor: string;
  readonly fogNear: number;
  readonly fogFar: number;
  readonly contactShadowColor: string;
  readonly contactShadowOpacity: number;
  readonly contactShadowSoftness: number;
}

export const ARENA_LIGHTING_PRESETS: Readonly<Record<ArenaLightingPresetId, ArenaLightingPreset>> = Object.freeze({
  "arena-crisp": Object.freeze({
    id: "arena-crisp",
    keyColor: "#fff0d4",
    keyIntensity: 2.25,
    keyDirection: Object.freeze([0.52, 0.82, 0.42] as const),
    hemiSkyColor: "#9fd4ff",
    hemiGroundColor: "#1e2f4d",
    hemiIntensity: 0.92,
    rimColor: "#5ce1ff",
    rimIntensity: 1.2,
    rimDirection: Object.freeze([-0.58, 0.46, -0.68] as const),
    exposure: 1.08,
    backgroundColor: "#0f1a2e",
    fogColor: "#162540",
    fogNear: 44,
    fogFar: 135,
    contactShadowColor: "#070d1a",
    contactShadowOpacity: 0.62,
    contactShadowSoftness: 1.75,
  }),
  "hero-daylight": Object.freeze({
    id: "hero-daylight",
    keyColor: "#ffe6b5",
    keyIntensity: 2.45,
    keyDirection: Object.freeze([0.58, 0.78, 0.36] as const),
    hemiSkyColor: "#bde4ff",
    hemiGroundColor: "#3c4f4a",
    hemiIntensity: 0.98,
    rimColor: "#ffe09a",
    rimIntensity: 1.1,
    rimDirection: Object.freeze([-0.6, 0.5, -0.62] as const),
    exposure: 1.05,
    backgroundColor: "#1d3557",
    fogColor: "#8ecae6",
    fogNear: 50,
    fogFar: 155,
    contactShadowColor: "#111b2e",
    contactShadowOpacity: 0.56,
    contactShadowSoftness: 1.65,
  }),
  "twilight-clash": Object.freeze({
    id: "twilight-clash",
    keyColor: "#ffd9a8",
    keyIntensity: 2.15,
    keyDirection: Object.freeze([0.5, 0.8, 0.48] as const),
    hemiSkyColor: "#8ec5ff",
    hemiGroundColor: "#1b1f3b",
    hemiIntensity: 0.95,
    rimColor: "#38d9ff",
    rimIntensity: 1.35,
    rimDirection: Object.freeze([-0.62, 0.44, -0.65] as const),
    exposure: 1.08,
    backgroundColor: "#0b1220",
    fogColor: "#0d172b",
    fogNear: 40,
    fogFar: 128,
    contactShadowColor: "#040814",
    contactShadowOpacity: 0.68,
    contactShadowSoftness: 1.8,
  }),
});

export function getArenaLightingPreset(id?: ArenaLightingPresetId | string): ArenaLightingPreset {
  if (id && Object.hasOwn(ARENA_LIGHTING_PRESETS, id)) {
    return ARENA_LIGHTING_PRESETS[id as ArenaLightingPresetId];
  }
  return ARENA_LIGHTING_PRESETS["arena-crisp"];
}

export interface ArenaLightingRigOptions {
  readonly preset?: ArenaLightingPresetId;
  readonly renderer?: THREE.WebGLRenderer | null;
  /** Enable real-time directional shadows (defaults to true on real GPU, false on SwiftShader software WebGL). */
  readonly enableShadows?: boolean;
  readonly shadowExtent?: number;
  readonly shadowMapSize?: number;
  readonly keyDistance?: number;
  readonly rimDistance?: number;
  readonly applyBackground?: boolean;
  readonly applyFog?: boolean;
}

export interface ArenaLightingRigHandle {
  readonly keyLight: THREE.DirectionalLight;
  readonly hemiLight: THREE.HemisphereLight;
  readonly rimLight: THREE.DirectionalLight;
  readonly shadowsEnabled: boolean;
  readonly softwareRasterizer: boolean;
  getPreset(): ArenaLightingPreset;
  applyPreset(presetId: ArenaLightingPresetId): ArenaLightingPreset;
  setFocus(x: number, y: number, z: number): void;
  dispose(): void;
}

function normalizeTuple(dir: readonly [number, number, number], target: THREE.Vector3): THREE.Vector3 {
  target.set(dir[0], dir[1], dir[2]);
  if (target.lengthSq() <= 1e-8) {
    target.set(0.5, 0.8, 0.4);
  }
  return target.normalize();
}

/**
 * Calibrated 3-point top-down Arena / MOBA lighting rig with warm-key / cool-fill separation,
 * silhouette-carving rim light, ACES Filmic exposure calibration, and SwiftShader-aware shadows.
 */
export function createArenaLightingRig(
  scene: THREE.Scene,
  opts: ArenaLightingRigOptions = {},
): ArenaLightingRigHandle {
  let currentPreset = getArenaLightingPreset(opts.preset);
  const renderer = opts.renderer ?? null;
  const softwareRasterizer = isSoftwareWebGlContext(
    renderer && typeof renderer.getContext === "function" ? renderer.getContext() : null,
  );
  const shadowsEnabled = opts.enableShadows ?? !softwareRasterizer;
  const shadowExtent = Math.max(8, Math.min(120, typeof opts.shadowExtent === "number" && Number.isFinite(opts.shadowExtent) ? opts.shadowExtent : 22));
  const rawMapSize = typeof opts.shadowMapSize === "number" && Number.isFinite(opts.shadowMapSize)
    ? Math.max(256, Math.min(2048, Math.round(opts.shadowMapSize)))
    : softwareRasterizer
      ? 512
      : 1024;
  const shadowMapSize = softwareRasterizer ? Math.min(rawMapSize, 512) : rawMapSize;
  const keyDistance = Math.max(18, typeof opts.keyDistance === "number" && Number.isFinite(opts.keyDistance) ? opts.keyDistance : 38);
  const rimDistance = Math.max(14, typeof opts.rimDistance === "number" && Number.isFinite(opts.rimDistance) ? opts.rimDistance : 28);
  const applyBackground = opts.applyBackground ?? true;
  const applyFog = opts.applyFog ?? true;

  const previousToneMapping = renderer?.toneMapping;
  const previousExposure = renderer?.toneMappingExposure;
  const previousColorSpace = renderer?.outputColorSpace;
  const previousShadowState = renderer?.shadowMap
    ? { enabled: renderer.shadowMap.enabled, type: renderer.shadowMap.type }
    : null;
  const previousBackground = scene.background;
  const previousFog = scene.fog;
  const previousClearColor = applyBackground && typeof renderer?.getClearColor === "function"
    ? renderer.getClearColor(new THREE.Color()) : null;
  const previousClearAlpha = previousClearColor ? renderer?.getClearAlpha?.() : undefined;

  const keyDir = normalizeTuple(currentPreset.keyDirection, new THREE.Vector3());
  const rimDir = normalizeTuple(currentPreset.rimDirection, new THREE.Vector3());
  const focusPos = new THREE.Vector3(0, 0, 0);

  const hemiLight = new THREE.HemisphereLight(
    currentPreset.hemiSkyColor,
    currentPreset.hemiGroundColor,
    currentPreset.hemiIntensity,
  );
  hemiLight.name = "PressMakeArenaHemiLight";
  scene.add(hemiLight);

  const keyLight = new THREE.DirectionalLight(currentPreset.keyColor, currentPreset.keyIntensity);
  keyLight.name = "PressMakeArenaKeyLight";
  keyLight.castShadow = shadowsEnabled;
  keyLight.shadow.mapSize.set(shadowMapSize, shadowMapSize);
  keyLight.shadow.camera.near = 2;
  keyLight.shadow.camera.far = keyDistance * 2.5 + shadowExtent * 2;
  keyLight.shadow.camera.left = -shadowExtent;
  keyLight.shadow.camera.right = shadowExtent;
  keyLight.shadow.camera.top = shadowExtent;
  keyLight.shadow.camera.bottom = -shadowExtent;
  keyLight.shadow.bias = -0.0006;
  keyLight.shadow.normalBias = 0.04;
  keyLight.shadow.camera.updateProjectionMatrix();
  scene.add(keyLight);
  scene.add(keyLight.target);

  const rimLight = new THREE.DirectionalLight(currentPreset.rimColor, currentPreset.rimIntensity);
  rimLight.name = "PressMakeArenaRimLight";
  rimLight.castShadow = false;
  scene.add(rimLight);
  scene.add(rimLight.target);

  let rigBackground: THREE.Color | null = null;
  let rigFog: THREE.Fog | null = null;
  let disposed = false;

  function syncPositions(): void {
    keyLight.target.position.copy(focusPos);
    keyLight.position.copy(focusPos).addScaledVector(keyDir, keyDistance);
    keyLight.target.updateMatrixWorld();
    keyLight.updateMatrixWorld();

    rimLight.target.position.copy(focusPos);
    rimLight.position.copy(focusPos).addScaledVector(rimDir, rimDistance);
    rimLight.target.updateMatrixWorld();
    rimLight.updateMatrixWorld();
  }

  function applyPresetInternal(preset: ArenaLightingPreset): void {
    currentPreset = preset;
    normalizeTuple(preset.keyDirection, keyDir);
    normalizeTuple(preset.rimDirection, rimDir);

    hemiLight.color.set(preset.hemiSkyColor);
    hemiLight.groundColor.set(preset.hemiGroundColor);
    hemiLight.intensity = preset.hemiIntensity;

    keyLight.color.set(preset.keyColor);
    keyLight.intensity = preset.keyIntensity;

    rimLight.color.set(preset.rimColor);
    rimLight.intensity = preset.rimIntensity;

    if (applyBackground) {
      rigBackground = new THREE.Color(preset.backgroundColor);
      scene.background = rigBackground;
    }
    if (applyFog) {
      rigFog = new THREE.Fog(preset.fogColor, preset.fogNear, preset.fogFar);
      scene.fog = rigFog;
    }

    if (renderer) {
      try {
        renderer.toneMapping = THREE.ACESFilmicToneMapping;
        renderer.toneMappingExposure = preset.exposure;
        renderer.outputColorSpace = THREE.SRGBColorSpace;
        if (renderer.shadowMap) {
          renderer.shadowMap.enabled = shadowsEnabled;
          renderer.shadowMap.type = softwareRasterizer ? THREE.BasicShadowMap : THREE.PCFSoftShadowMap;
        }
        if (applyBackground && typeof renderer.setClearColor === "function") {
          renderer.setClearColor(preset.backgroundColor, 1);
        }
      } catch {
        // Allow minimal mock renderers without full property setters
      }
    }

    syncPositions();
  }

  applyPresetInternal(currentPreset);

  return {
    keyLight,
    hemiLight,
    rimLight,
    shadowsEnabled,
    softwareRasterizer,
    getPreset: () => currentPreset,
    applyPreset(presetId: ArenaLightingPresetId): ArenaLightingPreset {
      if (disposed) return currentPreset;
      const next = getArenaLightingPreset(presetId);
      applyPresetInternal(next);
      return next;
    },
    setFocus(x: number, y: number, z: number): void {
      if (disposed) return;
      focusPos.set(
        Number.isFinite(x) ? x : 0,
        Number.isFinite(y) ? y : 0,
        Number.isFinite(z) ? z : 0,
      );
      syncPositions();
    },
    dispose(): void {
      if (disposed) return;
      disposed = true;
      keyLight.shadow.dispose();
      scene.remove(keyLight, keyLight.target, hemiLight, rimLight, rimLight.target);
      if (rigBackground && scene.background === rigBackground) {
        scene.background = previousBackground;
      }
      if (rigFog && scene.fog === rigFog) {
        scene.fog = previousFog;
      }
      if (renderer) {
        try {
          if (previousToneMapping !== undefined) renderer.toneMapping = previousToneMapping;
          if (previousExposure !== undefined) renderer.toneMappingExposure = previousExposure;
          if (previousColorSpace !== undefined) renderer.outputColorSpace = previousColorSpace;
          if (previousShadowState && renderer.shadowMap) {
            renderer.shadowMap.enabled = previousShadowState.enabled;
            renderer.shadowMap.type = previousShadowState.type;
          }
          if (previousClearColor && renderer.getClearAlpha() === 1 &&
              renderer.getClearColor(new THREE.Color()).equals(rigBackground!)) {
            renderer.setClearColor(previousClearColor, previousClearAlpha);
          }
        } catch {
          // Ignore mock renderer teardown errors
        }
      }
    },
  };
}

let cachedContactShadowTexture: THREE.DataTexture | null = null;
let contactShadowTextureUsers = 0;

function acquireGroundingShadowTexture(): THREE.DataTexture {
  contactShadowTextureUsers += 1;
  if (cachedContactShadowTexture) return cachedContactShadowTexture;
  const size = 64;
  const data = new Uint8Array(size * size * 4);
  for (let y = 0; y < size; y++) {
    const ny = ((y + 0.5) / size) * 2 - 1;
    for (let x = 0; x < size; x++) {
      const nx = ((x + 0.5) / size) * 2 - 1;
      const d = Math.hypot(nx, ny);
      // Dense crisp core under the base + smooth natural penumbra falloff
      const alpha = d >= 1 ? 0 : Math.pow(Math.max(0, 1 - d * d), 1.85);
      const idx = (y * size + x) * 4;
      data[idx] = 255;
      data[idx + 1] = 255;
      data[idx + 2] = 255;
      data[idx + 3] = Math.round(Math.max(0, Math.min(1, alpha)) * 255);
    }
  }
  const tex = new THREE.DataTexture(data, size, size, THREE.RGBAFormat);
  tex.magFilter = THREE.LinearFilter;
  tex.minFilter = THREE.LinearFilter;
  tex.generateMipmaps = false;
  tex.needsUpdate = true;
  cachedContactShadowTexture = tex;
  return tex;
}

function releaseGroundingShadowTexture(): void {
  contactShadowTextureUsers -= 1;
  if (contactShadowTextureUsers !== 0) return;
  cachedContactShadowTexture?.dispose();
  cachedContactShadowTexture = null;
}

export interface GroundingContactShadowOptions {
  readonly radiusX?: number;
  readonly radiusZ?: number;
  readonly color?: THREE.ColorRepresentation;
  readonly opacity?: number;
  readonly yOffset?: number;
}

export interface GroundingContactShadowHandle {
  readonly mesh: THREE.Mesh;
  setOpacity(opacity: number): void;
  setRadius(radiusX: number, radiusZ?: number): void;
  dispose(): void;
}

/**
 * Creates a lightweight, zero-DOM-dependency radial-feathered grounding contact shadow decal
 * so characters, towers, and props read as anchored on the arena deck under both real GPUs and SwiftShader.
 */
export function createGroundingContactShadow(
  opts: GroundingContactShadowOptions = {},
): GroundingContactShadowHandle {
  const rx = Math.max(0.1, typeof opts.radiusX === "number" && Number.isFinite(opts.radiusX) ? opts.radiusX : 1.15);
  const rz = Math.max(0.1, typeof opts.radiusZ === "number" && Number.isFinite(opts.radiusZ) ? opts.radiusZ : rx);
  const opacity = Math.max(0, Math.min(1, typeof opts.opacity === "number" && Number.isFinite(opts.opacity) ? opts.opacity : 0.62));
  const yOffset = typeof opts.yOffset === "number" && Number.isFinite(opts.yOffset) ? opts.yOffset : 0.03;

  const geo = new THREE.PlaneGeometry(2, 2);
  geo.rotateX(-Math.PI / 2);
  const mat = new THREE.MeshBasicMaterial({
    color: opts.color ?? 0x050914,
    map: acquireGroundingShadowTexture(),
    transparent: true,
    opacity,
    depthWrite: false,
    polygonOffset: true,
    polygonOffsetFactor: -1,
  });
  mat.userData.pmIgnoreArtRecipe = true;

  const mesh = new THREE.Mesh(geo, mat);
  mesh.name = "PressMakeGroundingContactShadow";
  mesh.userData.pressmakeRole = "contact-shadow";
  mesh.userData.pmIgnoreArtRecipe = true;
  mesh.position.set(0, yOffset, 0);
  mesh.scale.set(rx, 1, rz);
  mesh.renderOrder = 2;
  let disposed = false;

  return {
    mesh,
    setOpacity(nextOpacity: number): void {
      if (Number.isFinite(nextOpacity)) {
        mat.opacity = Math.max(0, Math.min(1, nextOpacity));
      }
    },
    setRadius(nextRx: number, nextRz?: number): void {
      const sx = Math.max(0.1, Number.isFinite(nextRx) ? nextRx : rx);
      const sz = Math.max(0.1, typeof nextRz === "number" && Number.isFinite(nextRz) ? nextRz : sx);
      mesh.scale.set(sx, 1, sz);
    },
    dispose(): void {
      if (disposed) return;
      disposed = true;
      mesh.removeFromParent();
      geo.dispose();
      mat.dispose();
      releaseGroundingShadowTexture();
    },
  };
}

export interface ContactShadowPoolOptions {
  readonly maxShadows?: number;
  readonly color?: THREE.ColorRepresentation;
  readonly opacity?: number;
  readonly yOffset?: number;
}

export interface ContactShadowPoolHandle {
  readonly mesh: THREE.InstancedMesh;
  readonly capacity: number;
  beginFrame(): void;
  pushShadow(x: number, z: number, radiusX: number, radiusZ?: number, yOffset?: number): boolean;
  commit(): number;
  setColor(color: THREE.ColorRepresentation): void;
  setOpacity(opacity: number): void;
  dispose(): void;
}

/**
 * Single-draw-call instanced grounding contact shadow pool for dynamic arena actors
 * (heroes, minions, drones, pylons) with zero per-frame allocations.
 */
export function createContactShadowPool(
  scene: THREE.Scene,
  opts: ContactShadowPoolOptions = {},
): ContactShadowPoolHandle {
  const maxShadows = typeof opts.maxShadows === "number" && Number.isFinite(opts.maxShadows) ? opts.maxShadows : 64;
  const capacity = Math.max(4, Math.min(256, Math.floor(maxShadows)));
  const defaultY = typeof opts.yOffset === "number" && Number.isFinite(opts.yOffset) ? opts.yOffset : 0.032;
  const opacity = Math.max(0, Math.min(1, typeof opts.opacity === "number" && Number.isFinite(opts.opacity) ? opts.opacity : 0.64));

  const geo = new THREE.PlaneGeometry(2, 2);
  geo.rotateX(-Math.PI / 2);
  const mat = new THREE.MeshBasicMaterial({
    color: opts.color ?? 0x050914,
    map: acquireGroundingShadowTexture(),
    transparent: true,
    opacity,
    depthWrite: false,
    polygonOffset: true,
    polygonOffsetFactor: -1,
  });
  mat.userData.pmIgnoreArtRecipe = true;

  const mesh = new THREE.InstancedMesh(geo, mat, capacity);
  mesh.name = "PressMakeContactShadowPool";
  mesh.userData.pressmakeRole = "contact-shadow";
  mesh.userData.pmIgnoreArtRecipe = true;
  mesh.frustumCulled = false;
  mesh.renderOrder = 2;
  mesh.count = 0;
  scene.add(mesh);

  const dummy = new THREE.Object3D();
  let cursor = 0;
  let disposed = false;

  return {
    mesh,
    capacity,
    beginFrame(): void {
      cursor = 0;
    },
    pushShadow(x: number, z: number, radiusX: number, radiusZ?: number, yOffset?: number): boolean {
      if (disposed || cursor >= capacity) return false;
      const sx = Math.max(0.08, Number.isFinite(radiusX) ? radiusX : 1);
      const sz = Math.max(0.08, typeof radiusZ === "number" && Number.isFinite(radiusZ) ? radiusZ : sx);
      const y = typeof yOffset === "number" && Number.isFinite(yOffset) ? yOffset : defaultY;
      dummy.position.set(Number.isFinite(x) ? x : 0, y, Number.isFinite(z) ? z : 0);
      dummy.rotation.set(0, 0, 0);
      dummy.scale.set(sx, 1, sz);
      dummy.updateMatrix();
      mesh.setMatrixAt(cursor, dummy.matrix);
      cursor += 1;
      return true;
    },
    commit(): number {
      if (disposed) return 0;
      mesh.count = cursor;
      mesh.instanceMatrix.needsUpdate = true;
      return cursor;
    },
    setColor(color: THREE.ColorRepresentation): void {
      mat.color.set(color);
    },
    setOpacity(nextOpacity: number): void {
      if (Number.isFinite(nextOpacity)) {
        mat.opacity = Math.max(0, Math.min(1, nextOpacity));
      }
    },
    dispose(): void {
      if (disposed) return;
      disposed = true;
      mesh.removeFromParent();
      mesh.dispose();
      geo.dispose();
      mat.dispose();
      releaseGroundingShadowTexture();
    },
  };
}

export interface CharacterRimReadabilityOptions {
  readonly color?: THREE.ColorRepresentation;
  readonly strength?: number;
  readonly power?: number;
}

export interface CharacterRimUniforms {
  readonly uPmRimColor: THREE.IUniform<THREE.Color>;
  readonly uPmRimStrength: THREE.IUniform<number>;
  readonly uPmRimPower: THREE.IUniform<number>;
}

/**
 * Enhances PBR `MeshStandardMaterial` / `MeshPhysicalMaterial` with a lightweight Fresnel edge rim
 * for crisp character & turret silhouette readability against busy arena backgrounds (zero extra draw calls).
 */
export function applyCharacterRimReadability<T extends THREE.MeshStandardMaterial>(
  material: T,
  opts: CharacterRimReadabilityOptions = {},
): T {
  const existing = material.userData.pressmakeRimUniforms as CharacterRimUniforms | undefined;
  const color = new THREE.Color(opts.color ?? "#7de8ff");
  const strength = Math.max(0, Math.min(2.5, typeof opts.strength === "number" && Number.isFinite(opts.strength) ? opts.strength : 0.42));
  const power = Math.max(1.0, Math.min(6.0, typeof opts.power === "number" && Number.isFinite(opts.power) ? opts.power : 2.6));

  if (existing?.uPmRimColor.value instanceof THREE.Color) {
    existing.uPmRimColor.value.copy(color);
    existing.uPmRimStrength.value = strength;
    existing.uPmRimPower.value = power;
    return material;
  }

  const uniforms: CharacterRimUniforms = {
    uPmRimColor: { value: color },
    uPmRimStrength: { value: strength },
    uPmRimPower: { value: power },
  };
  material.userData.pressmakeRimUniforms = uniforms;

  const prevCompile = material.onBeforeCompile;
  const prevCacheKey = material.customProgramCacheKey;
  material.customProgramCacheKey = () =>
    `${typeof prevCacheKey === "function" ? prevCacheKey.call(material) : "std"}-pm-rim-v1`;

  material.onBeforeCompile = (shader, renderer) => {
    if (typeof prevCompile === "function") {
      prevCompile.call(material, shader, renderer);
    }
    shader.uniforms.uPmRimColor = uniforms.uPmRimColor;
    shader.uniforms.uPmRimStrength = uniforms.uPmRimStrength;
    shader.uniforms.uPmRimPower = uniforms.uPmRimPower;
    shader.fragmentShader = shader.fragmentShader
      .replace(
        "#include <common>",
        `#include <common>
uniform vec3 uPmRimColor;
uniform float uPmRimStrength;
uniform float uPmRimPower;`,
      )
      .replace(
        "#include <dithering_fragment>",
        `{
  vec3 pmViewDir = normalize( vViewPosition + vec3( 1e-5 ) );
  float pmNdv = clamp( dot( normalize( normal ), pmViewDir ), 0.0, 1.0 );
  float pmRim = pow( max( 1.0 - pmNdv, 1e-4 ), uPmRimPower ) * uPmRimStrength;
  gl_FragColor.rgb += uPmRimColor * pmRim;
}
#include <dithering_fragment>`,
      );
  };
  material.needsUpdate = true;
  return material;
}
