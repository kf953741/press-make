import * as THREE from "three";
import { probeHalfFloatTargets } from "./half-float-targets.js";
import type { RenderCapabilityTier } from "./render-pipeline.js";

export type PixelDioramaVec3Like = THREE.Vector3 | readonly [number, number, number];

export interface OklabColor {
  readonly L: number;
  readonly a: number;
  readonly b: number;
}

/**
 * Balanced 90-color perceptual palette curated for 3D pixel-art dioramas (HD-2D):
 * 10 ink/neutrals, 14 skies/waters, 14 greens/foliage, 14 terracotta/wood/sand,
 * 10 stone/architecture/metal, 10 skin/warm tones, and 18 neon/team/comic accents.
 */
export const OKLAB_90_PALETTE_HEX: readonly string[] = [
  // Neutrals & Ink (10)
  "#12101d",
  "#1f1d2e",
  "#323047",
  "#4b4a63",
  "#6d6d85",
  "#9192a6",
  "#b6b5c4",
  "#d6d2cc",
  "#ede8dc",
  "#faf7f0",
  // Skies & Waters (14)
  "#0f2447",
  "#183b6e",
  "#235899",
  "#317bc2",
  "#4da3e0",
  "#7dc7f2",
  "#b5e4fa",
  "#14525c",
  "#1c7b82",
  "#2ca8a4",
  "#63cfc2",
  "#a7ebe0",
  "#3c3a75",
  "#7662a8",
  // Greens & Foliage (14)
  "#173828",
  "#215235",
  "#2f6e3f",
  "#418a47",
  "#5ca64c",
  "#82c253",
  "#aed665",
  "#d6eb8a",
  "#4b5e36",
  "#708245",
  "#96a35e",
  "#1e6b54",
  "#389c78",
  "#79d1a7",
  // Terracotta, Earth, Wood & Sand (14)
  "#382019",
  "#543022",
  "#75452e",
  "#995c38",
  "#bd7a48",
  "#d99d62",
  "#8f3b2b",
  "#b84e35",
  "#d96b43",
  "#eb905b",
  "#c28a38",
  "#e0b153",
  "#ebd086",
  "#f5e6b8",
  // Stone, Architecture & Metal (10)
  "#3a3d45",
  "#595d69",
  "#7c808c",
  "#a3a29e",
  "#c9c2b6",
  "#e3d9c8",
  "#8c5652",
  "#b87e74",
  "#4a7d78",
  "#8c6d46",
  // Skin & Warm Character Tones (10)
  "#42271e",
  "#613a2a",
  "#855139",
  "#a86c4d",
  "#c78863",
  "#dba47d",
  "#ebbca0",
  "#f5d3be",
  "#fae3d4",
  "#e08e84",
  // Neon, Team & Comic Accents (18)
  "#9e1928",
  "#d92638",
  "#ff4747",
  "#ff7626",
  "#ffa81c",
  "#ffd929",
  "#fff06b",
  "#b8f22c",
  "#3be057",
  "#14e6b8",
  "#00d4ff",
  "#2673ff",
  "#4d4dff",
  "#803bff",
  "#b84dff",
  "#eb2f96",
  "#ff6bb5",
  "#ffb0d4",
] as const;

function srgbChannelToLinear(c: number): number {
  const clamped = Math.max(0, Math.min(1, Number.isFinite(c) ? c : 0));
  return clamped <= 0.04045 ? clamped / 12.92 : Math.pow((clamped + 0.055) / 1.055, 2.4);
}

/**
 * Converts normalized RGB channels in [0, 1] (sRGB by default, or linear when `isLinear=true`)
 * into perceptual OKLab coordinates (L in [0, 1], a/b roughly in [-0.35, 0.35]).
 */
export function rgbToOklab(r: number, g: number, b: number, isLinear = false): OklabColor {
  const lr = isLinear ? Math.max(0, Number.isFinite(r) ? r : 0) : srgbChannelToLinear(r);
  const lg = isLinear ? Math.max(0, Number.isFinite(g) ? g : 0) : srgbChannelToLinear(g);
  const lb = isLinear ? Math.max(0, Number.isFinite(b) ? b : 0) : srgbChannelToLinear(b);

  const l = 0.4122214708 * lr + 0.5363325363 * lg + 0.0514459929 * lb;
  const m = 0.2119034982 * lr + 0.6806995451 * lg + 0.1073969566 * lb;
  const s = 0.0883024619 * lr + 0.2817188376 * lg + 0.6299787005 * lb;

  const lRoot = Math.cbrt(Math.max(0, l));
  const mRoot = Math.cbrt(Math.max(0, m));
  const sRoot = Math.cbrt(Math.max(0, s));

  return {
    L: 0.2104542553 * lRoot + 0.7936177850 * mRoot - 0.0040720468 * sRoot,
    a: 1.9779984951 * lRoot - 2.4285922050 * mRoot + 0.4505937099 * sRoot,
    b: 0.0259040371 * lRoot + 0.7827717662 * mRoot - 0.8086757660 * sRoot,
  };
}

function parseHexSrgb(hex: string): readonly [number, number, number] {
  const clean = hex.startsWith("#") ? hex.slice(1) : hex;
  const num = Number.parseInt(clean, 16);
  if (!Number.isFinite(num)) return [0, 0, 0];
  return [((num >> 16) & 0xff) / 255, ((num >> 8) & 0xff) / 255, (num & 0xff) / 255];
}

const PRECOMPUTED_PALETTE_OKLAB: readonly OklabColor[] = OKLAB_90_PALETTE_HEX.map((hex) => {
  const [r, g, b] = parseHexSrgb(hex);
  return rgbToOklab(r, g, b, false);
});

/** Finds the index in `OKLAB_90_PALETTE_HEX` closest to the supplied RGB color in OKLab space. */
export function findNearestOklabPaletteIndex(
  r: number,
  g: number,
  b: number,
  isLinear = false,
): number {
  const target = rgbToOklab(r, g, b, isLinear);
  let bestIdx = 0;
  let bestDistSq = Infinity;
  for (let i = 0; i < PRECOMPUTED_PALETTE_OKLAB.length; i++) {
    const p = PRECOMPUTED_PALETTE_OKLAB[i]!;
    const dL = target.L - p.L;
    const da = target.a - p.a;
    const db = target.b - p.b;
    const distSq = dL * dL + da * da + db * db;
    if (distSq < bestDistSq) {
      bestDistSq = distSq;
      bestIdx = i;
    }
  }
  return bestIdx;
}

/**
 * Encodes all 90 palette colors into a 90x2 RGBA UnsignedByte DataTexture:
 * - Row 0 (v = 0.25): exact sRGB color
 * - Row 1 (v = 0.75): perceptual OKLab coordinates (L, a + 0.5, b + 0.5)
 * Avoids float texture extensions and uniform-vector limits across all WebGL1/WebGL2 GPUs.
 */
function createOklabPaletteTexture(): THREE.DataTexture {
  const width = OKLAB_90_PALETTE_HEX.length;
  const height = 2;
  const data = new Uint8Array(width * height * 4);

  for (let i = 0; i < width; i++) {
    const [r, g, b] = parseHexSrgb(OKLAB_90_PALETTE_HEX[i]!);
    const lab = PRECOMPUTED_PALETTE_OKLAB[i]!;

    const row0 = i * 4;
    data[row0] = Math.round(r * 255);
    data[row0 + 1] = Math.round(g * 255);
    data[row0 + 2] = Math.round(b * 255);
    data[row0 + 3] = 255;

    const row1 = (width + i) * 4;
    data[row1] = Math.round(Math.max(0, Math.min(1, lab.L)) * 255);
    data[row1 + 1] = Math.round(Math.max(0, Math.min(1, lab.a + 0.5)) * 255);
    data[row1 + 2] = Math.round(Math.max(0, Math.min(1, lab.b + 0.5)) * 255);
    data[row1 + 3] = 255;
  }

  const tex = new THREE.DataTexture(data, width, height, THREE.RGBAFormat, THREE.UnsignedByteType);
  tex.colorSpace = THREE.NoColorSpace;
  tex.minFilter = THREE.NearestFilter;
  tex.magFilter = THREE.NearestFilter;
  tex.wrapS = THREE.ClampToEdgeWrapping;
  tex.wrapT = THREE.ClampToEdgeWrapping;
  tex.generateMipmaps = false;
  tex.needsUpdate = true;
  return tex;
}

function createFullscreenQuadGeometry(): THREE.BufferGeometry {
  const geo = new THREE.BufferGeometry();
  const positions = new Float32Array([
    -1, -1, 0,
     1, -1, 0,
     1,  1, 0,
    -1,  1, 0,
  ]);
  const uvs = new Float32Array([
    0, 0,
    1, 0,
    1, 1,
    0, 1,
  ]);
  geo.setAttribute("position", new THREE.BufferAttribute(positions, 3));
  geo.setAttribute("uv", new THREE.BufferAttribute(uvs, 2));
  geo.setIndex([0, 1, 2, 0, 2, 3]);
  return geo;
}

export interface PixelDioramaMutableOptions {
  readonly outline?: boolean;
  readonly dither?: boolean;
  readonly rawColor?: boolean;
  readonly chromaBoost?: number;
  readonly outlineColor?: THREE.ColorRepresentation;
  readonly outlineStrength?: number;
  readonly outlineDepthThreshold?: number;
  readonly ditherStrength?: number;
}

export interface PixelDioramaPipelineOptions extends PixelDioramaMutableOptions {
  /** Art-pixel size in CSS pixels (clamped to 1..6; defaults to 2 desktop / 1 mobile). */
  readonly pixelSize?: number;
  readonly tier?: RenderCapabilityTier;
  readonly width?: number;
  readonly height?: number;
  readonly dpr?: number;
  readonly manageOutputSize?: boolean;
  readonly exposure?: number;
  readonly reducedMotion?: boolean;
}

export interface PixelDioramaTelemetry {
  readonly postProcessActive: boolean;
  readonly pixelSize: number;
  readonly lowResWidth: number;
  readonly lowResHeight: number;
  readonly outline: boolean;
  readonly dither: boolean;
  readonly rawColor: boolean;
  readonly chromaBoost: number;
  readonly depthTextureActive: boolean;
  readonly paletteSize: number;
  readonly fallbackReason: string | null;
}

export interface PixelDioramaPipelineHandle {
  readonly renderTarget: THREE.WebGLRenderTarget | null;
  readonly postMaterial: THREE.ShaderMaterial;
  readonly postScene: THREE.Scene;
  readonly postCamera: THREE.OrthographicCamera;
  readonly paletteTexture: THREE.DataTexture;
  setPixelSize(px: number): void;
  setOptions(opts: PixelDioramaMutableOptions): void;
  resize(width: number, height: number, dpr?: number): void;
  render(dt?: number): void;
  getTelemetry(): PixelDioramaTelemetry;
  dispose(): void;
}

const PIXEL_DIORAMA_VERTEX_SHADER = /* glsl */ `
  varying vec2 vUv;
  void main() {
    vUv = uv;
    gl_Position = vec4(position.xy, 0.0, 1.0);
  }
`;

const PIXEL_DIORAMA_FRAGMENT_SHADER = /* glsl */ `
  uniform sampler2D tDiffuse;
  uniform sampler2D tDepth;
  uniform sampler2D uPaletteTex;
  uniform vec2 uLowRes;
  uniform vec2 uTexelSize;
  uniform float uHasDepth;
  uniform float uIsOrtho;
  uniform float uCameraNear;
  uniform float uCameraFar;
  uniform float uExposure;
  uniform float uOutlineEnabled;
  uniform vec3 uOutlineColor;
  uniform float uOutlineStrength;
  uniform float uOutlineThreshold;
  uniform float uDitherEnabled;
  uniform float uDitherStrength;
  uniform float uRawColor;
  uniform float uChromaBoost;
  varying vec2 vUv;

  float linearChanToSrgb(float c) {
    float clamped = clamp(c, 0.0, 1.0);
    return clamped <= 0.0031308
      ? clamped * 12.92
      : 1.055 * pow(max(clamped, 0.0001), 0.41666667) - 0.055;
  }

  vec3 linearToSrgb(vec3 c) {
    return vec3(
      linearChanToSrgb(c.r),
      linearChanToSrgb(c.g),
      linearChanToSrgb(c.b)
    );
  }

  vec3 acesToneMap(vec3 x) {
    vec3 a = x * (2.51 * x + 0.03);
    vec3 b = x * (2.43 * x + 0.59) + 0.14;
    return clamp(a / max(b, vec3(0.0001)), 0.0, 1.0);
  }

  vec3 linearRgbToOklab(vec3 rgb) {
    vec3 c = max(rgb, vec3(0.0));
    float l = 0.4122214708 * c.r + 0.5363325363 * c.g + 0.0514459929 * c.b;
    float m = 0.2119034982 * c.r + 0.6806995451 * c.g + 0.1073969566 * c.b;
    float s = 0.0883024619 * c.r + 0.2817188376 * c.g + 0.6299787005 * c.b;
    float lRoot = pow(max(l, 0.000001), 0.33333333);
    float mRoot = pow(max(m, 0.000001), 0.33333333);
    float sRoot = pow(max(s, 0.000001), 0.33333333);
    return vec3(
      0.2104542553 * lRoot + 0.7936177850 * mRoot - 0.0040720468 * sRoot,
      1.9779984951 * lRoot - 2.4285922050 * mRoot + 0.4505937099 * sRoot,
      0.0259040371 * lRoot + 0.7827717662 * mRoot - 0.8086757660 * sRoot
    );
  }

  vec3 oklabToLinearRgb(vec3 lab) {
    float lRoot = lab.x + 0.3963377774 * lab.y + 0.2158037573 * lab.z;
    float mRoot = lab.x - 0.1055613458 * lab.y - 0.0638541728 * lab.z;
    float sRoot = lab.x - 0.0894841775 * lab.y - 1.2914855480 * lab.z;
    float l = lRoot * lRoot * lRoot;
    float m = mRoot * mRoot * mRoot;
    float s = sRoot * sRoot * sRoot;
    return clamp(vec3(
       4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s,
      -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s,
      -0.0041960863 * l - 0.7034186147 * m + 1.7076147010 * s
    ), 0.0, 1.0);
  }

  float bayer4x4(vec2 pixelCoord) {
    int x = int(mod(floor(pixelCoord.x), 4.0));
    int y = int(mod(floor(pixelCoord.y), 4.0));
    int idx = y * 4 + x;
    float m = 0.0;
    if (idx == 0) m = 0.0;
    else if (idx == 1) m = 8.0;
    else if (idx == 2) m = 2.0;
    else if (idx == 3) m = 10.0;
    else if (idx == 4) m = 12.0;
    else if (idx == 5) m = 4.0;
    else if (idx == 6) m = 14.0;
    else if (idx == 7) m = 6.0;
    else if (idx == 8) m = 3.0;
    else if (idx == 9) m = 11.0;
    else if (idx == 10) m = 1.0;
    else if (idx == 11) m = 9.0;
    else if (idx == 12) m = 15.0;
    else if (idx == 13) m = 7.0;
    else if (idx == 14) m = 13.0;
    else m = 5.0;
    return (m + 0.5) / 16.0 - 0.5;
  }

  float readLinearDepth(vec2 uv) {
    float d = texture2D(tDepth, clamp(uv, vec2(0.0005), vec2(0.9995))).r;
    if (uIsOrtho > 0.5) {
      return mix(uCameraNear, uCameraFar, d);
    }
    float zNdc = d * 2.0 - 1.0;
    return (2.0 * uCameraNear * uCameraFar) / max(uCameraFar + uCameraNear - zNdc * (uCameraFar - uCameraNear), 0.0001);
  }

  float computeDepthOutline(vec2 uv) {
    float dC = readLinearDepth(uv);
    if (dC > uCameraFar * 0.985) return 0.0;
    vec2 tx = uTexelSize;
    // Roberts + cardinal depth discontinuity edge on linearized depth
    float dL = readLinearDepth(uv + vec2(-tx.x, 0.0));
    float dR = readLinearDepth(uv + vec2( tx.x, 0.0));
    float dU = readLinearDepth(uv + vec2(0.0,  tx.y));
    float dD = readLinearDepth(uv + vec2(0.0, -tx.y));
    float dUL = readLinearDepth(uv + vec2(-tx.x,  tx.y));
    float dDR = readLinearDepth(uv + vec2( tx.x, -tx.y));
    float dUR = readLinearDepth(uv + vec2( tx.x,  tx.y));
    float dDL = readLinearDepth(uv + vec2(-tx.x, -tx.y));

    float robertsA = abs(dUL - dDR);
    float robertsB = abs(dUR - dDL);
    float sobelX = abs(dR - dL);
    float sobelY = abs(dU - dD);
    // Foreground-biased silhouette jump so outlines hug the closer subject
    float fgJump = max(max(dL - dC, dR - dC), max(dU - dC, dD - dC));
    float edgeRaw = max(fgJump, 0.45 * max(robertsA + robertsB, sobelX + sobelY));
    float relEdge = edgeRaw / max(dC, 0.65);
    float denom = max(uOutlineThreshold * 1.35, 0.0001);
    return smoothstep(0.0, 1.0, (relEdge - uOutlineThreshold) / denom);
  }

  vec3 snapToOklab90Palette(vec3 targetLab) {
    float bestDist = 1e9;
    int bestIdx = 0;
    for (int i = 0; i < 90; i++) {
      float u = (float(i) + 0.5) / 90.0;
      vec3 encoded = texture2D(uPaletteTex, vec2(u, 0.75)).rgb;
      vec3 palLab = vec3(encoded.x, encoded.y - 0.5, encoded.z - 0.5);
      vec3 diff = targetLab - palLab;
      float d2 = diff.x * diff.x * 1.15 + diff.y * diff.y + diff.z * diff.z;
      if (d2 < bestDist) {
        bestDist = d2;
        bestIdx = i;
      }
    }
    float bestU = (float(bestIdx) + 0.5) / 90.0;
    return texture2D(uPaletteTex, vec2(bestU, 0.25)).rgb;
  }

  void main() {
    // Crisp nearest-neighbor art-pixel center snap
    vec2 pixelCoord = floor(vUv * uLowRes);
    vec2 snappedUv = (pixelCoord + 0.5) / max(uLowRes, vec2(1.0));

    vec3 sceneLinear = texture2D(tDiffuse, snappedUv).rgb;
    vec3 mappedLinear = acesToneMap(sceneLinear * uExposure);
    vec3 lab = linearRgbToOklab(mappedLinear);
    lab.yz *= uChromaBoost;

    vec3 outSrgb;
    if (uRawColor > 0.5) {
      outSrgb = linearToSrgb(oklabToLinearRgb(lab));
    } else {
      vec3 ditheredLab = lab;
      if (uDitherEnabled > 0.5) {
        float b = bayer4x4(pixelCoord);
        ditheredLab.x = clamp(ditheredLab.x + b * uDitherStrength, 0.0, 1.0);
        ditheredLab.yz += b * uDitherStrength * 0.35;
      }
      outSrgb = snapToOklab90Palette(ditheredLab);
    }

    if (uOutlineEnabled > 0.5 && uHasDepth > 0.5) {
      float edge = computeDepthOutline(snappedUv);
      outSrgb = mix(outSrgb, uOutlineColor, clamp(edge * uOutlineStrength, 0.0, 1.0));
    }

    gl_FragColor = vec4(clamp(outSrgb, 0.0, 1.0), 1.0);
  }
`;

function clampPixelSize(px: number): number {
  if (!Number.isFinite(px)) return 2;
  return Math.max(1, Math.min(6, Math.round(px)));
}

function clampChromaBoost(v: number): number {
  if (!Number.isFinite(v)) return 1.22;
  return Math.max(0.7, Math.min(1.9, v));
}

function inferDefaultPixelSize(opts?: PixelDioramaPipelineOptions): number {
  if (opts?.tier === "mobile-portrait") return 1;
  const w = opts?.width ?? (typeof window !== "undefined" ? window.innerWidth : 1280);
  const h = opts?.height ?? (typeof window !== "undefined" ? window.innerHeight : 720);
  const isPortraitNarrow = w > 0 && h > 0 && w < 768 && h >= w;
  const hasTouch =
    typeof navigator !== "undefined" &&
    typeof navigator.maxTouchPoints === "number" &&
    navigator.maxTouchPoints > 1;
  return isPortraitNarrow || (hasTouch && Math.min(w, h) < 600) ? 1 : 2;
}

function probePixelTargetCapabilities(renderer: THREE.WebGLRenderer): {
  readonly canUseTarget: boolean;
  readonly supportsDepthTexture: boolean;
  readonly supportsHalfFloat: boolean;
  readonly reason: string | null;
} {
  const hasRequiredMethods = [
    renderer.getContext,
    renderer.getPixelRatio,
    renderer.getSize,
    renderer.getRenderTarget,
    renderer.setRenderTarget,
    renderer.render,
  ].every((fn) => typeof fn === "function");

  if (!hasRequiredMethods) {
    return {
      canUseTarget: false,
      supportsDepthTexture: false,
      supportsHalfFloat: false,
      reason: "incomplete-renderer",
    };
  }

  try {
    const gl = renderer.getContext() as WebGLRenderingContext | WebGL2RenderingContext | null;
    if (!gl || typeof gl.createFramebuffer !== "function") {
      return {
        canUseTarget: false,
        supportsDepthTexture: false,
        supportsHalfFloat: false,
        reason: "webgl-context-unavailable",
      };
    }
    const isWebGL2 = Boolean(renderer.capabilities?.isWebGL2);
    const supportsDepthTexture = isWebGL2 || Boolean(gl.getExtension?.("WEBGL_depth_texture"));
    const halfFloatProbe = probeHalfFloatTargets(renderer, 0);
    return {
      canUseTarget: true,
      supportsDepthTexture,
      supportsHalfFloat: halfFloatProbe.supported,
      reason: null,
    };
  } catch {
    return {
      canUseTarget: false,
      supportsDepthTexture: false,
      supportsHalfFloat: false,
      reason: "webgl-probe-failed",
    };
  }
}

function syncCameraDepthUniforms(
  camera: THREE.Camera,
  uniforms: Record<string, THREE.IUniform>,
): void {
  const cam = camera as THREE.PerspectiveCamera & THREE.OrthographicCamera;
  const isOrtho = Boolean((camera as THREE.OrthographicCamera).isOrthographicCamera);
  const near = typeof cam.near === "number" && Number.isFinite(cam.near) && cam.near > 0 ? cam.near : 0.1;
  const far = typeof cam.far === "number" && Number.isFinite(cam.far) && cam.far > near ? cam.far : 1000;
  uniforms.uIsOrtho!.value = isOrtho ? 1.0 : 0.0;
  uniforms.uCameraNear!.value = near;
  uniforms.uCameraFar!.value = far;
}

/**
 * Route C 3D Pixel-Art Diorama / HD-2D post-processing pipeline:
 * - Renders the 3D scene to a low-resolution NearestFilter WebGLRenderTarget (with DepthTexture)
 * - Applies linearized depth-based dark outlines, perceptual OKLab chroma boost,
 *   4x4 ordered Bayer dithering, fixed 90-color OKLab palette quantization, and crisp upscale
 * - Gracefully falls back to direct `renderer.render(scene, camera)` on headless/mock WebGL
 */
export function createPixelDioramaPipeline(
  renderer: THREE.WebGLRenderer,
  scene: THREE.Scene,
  camera: THREE.Camera,
  opts?: PixelDioramaPipelineOptions,
): PixelDioramaPipelineHandle {
  const initialSize = (() => {
    if (opts?.width && opts?.height) {
      return {
        width: Math.max(1, Math.floor(opts.width)),
        height: Math.max(1, Math.floor(opts.height)),
      };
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
  let rawDpr = opts?.dpr ?? (() => {
    try {
      return typeof renderer.getPixelRatio === "function" ? renderer.getPixelRatio() || 1 : 1;
    } catch {
      return 1;
    }
  })();
  let outputSizeSpecified = opts?.width !== undefined && opts?.height !== undefined;

  let pixelSize = clampPixelSize(opts?.pixelSize ?? inferDefaultPixelSize(opts));
  let outline = opts?.outline ?? true;
  let dither = opts?.dither ?? true;
  let rawColor = opts?.rawColor ?? false;
  let chromaBoost = clampChromaBoost(opts?.chromaBoost ?? 1.22);
  const exposure = typeof opts?.exposure === "number" && Number.isFinite(opts.exposure) && opts.exposure > 0 ? opts.exposure : 1.0;

  const previousToneMapping = renderer.toneMapping;
  const previousExposure = renderer.toneMappingExposure;
  const previousOutputColorSpace = renderer.outputColorSpace;

  const paletteTexture = createOklabPaletteTexture();
  const quadGeo = createFullscreenQuadGeometry();
  const postCamera = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
  const postScene = new THREE.Scene();
  postScene.name = "PressMakePixelDioramaPostScene";

  const uniforms: Record<string, THREE.IUniform> = {
    tDiffuse: { value: null },
    tDepth: { value: null },
    uPaletteTex: { value: paletteTexture },
    uLowRes: { value: new THREE.Vector2(1, 1) },
    uTexelSize: { value: new THREE.Vector2(1, 1) },
    uHasDepth: { value: 0.0 },
    uIsOrtho: { value: 0.0 },
    uCameraNear: { value: 0.1 },
    uCameraFar: { value: 1000.0 },
    uExposure: { value: exposure },
    uOutlineEnabled: { value: outline ? 1.0 : 0.0 },
    uOutlineColor: { value: new THREE.Color(opts?.outlineColor ?? "#161428") },
    uOutlineStrength: { value: Math.max(0, Math.min(1, opts?.outlineStrength ?? 0.78)) },
    uOutlineThreshold: { value: Math.max(0.0005, opts?.outlineDepthThreshold ?? 0.032) },
    uDitherEnabled: { value: dither ? 1.0 : 0.0 },
    uDitherStrength: { value: Math.max(0, Math.min(0.25, opts?.ditherStrength ?? 0.042)) },
    uRawColor: { value: rawColor ? 1.0 : 0.0 },
    uChromaBoost: { value: chromaBoost },
  };

  syncCameraDepthUniforms(camera, uniforms);

  const postMaterial = new THREE.ShaderMaterial({
    name: "PressMakePixelDioramaPostMat",
    uniforms,
    vertexShader: PIXEL_DIORAMA_VERTEX_SHADER,
    fragmentShader: PIXEL_DIORAMA_FRAGMENT_SHADER,
    depthTest: false,
    depthWrite: false,
    toneMapped: false,
  });

  const postQuad = new THREE.Mesh(quadGeo, postMaterial);
  postQuad.name = "PressMakePixelDioramaQuad";
  postQuad.frustumCulled = false;
  postScene.add(postQuad);

  let caps = probePixelTargetCapabilities(renderer);
  let fallbackReason: string | null = caps.reason;
  let renderTarget: THREE.WebGLRenderTarget | null = null;
  let depthTexture: THREE.DepthTexture | null = null;
  let lowResWidth = Math.max(1, Math.round(viewportWidth / pixelSize));
  let lowResHeight = Math.max(1, Math.round(viewportHeight / pixelSize));
  let disposed = false;
  let contextLost = false;

  const disposeRenderTarget = (): void => {
    if (depthTexture) {
      try {
        depthTexture.dispose();
      } catch {
        // Ignore mock cleanup errors
      }
      depthTexture = null;
    }
    if (renderTarget) {
      try {
        renderTarget.dispose();
      } catch {
        // Ignore mock cleanup errors
      }
      renderTarget = null;
    }
    uniforms.tDiffuse!.value = null;
    uniforms.tDepth!.value = null;
    uniforms.uHasDepth!.value = 0.0;
  };

  const syncLowResDimensions = (): void => {
    lowResWidth = Math.max(1, Math.round(viewportWidth / pixelSize));
    lowResHeight = Math.max(1, Math.round(viewportHeight / pixelSize));
    (uniforms.uLowRes!.value as THREE.Vector2).set(lowResWidth, lowResHeight);
    (uniforms.uTexelSize!.value as THREE.Vector2).set(1 / lowResWidth, 1 / lowResHeight);
    if (renderTarget) {
      if (renderTarget.width !== lowResWidth || renderTarget.height !== lowResHeight) {
        renderTarget.setSize(lowResWidth, lowResHeight);
      }
    }
  };

  const resizeOutput = (): void => {
    if (
      !outputSizeSpecified ||
      opts?.manageOutputSize === false ||
      contextLost ||
      typeof renderer.setDrawingBufferSize !== "function"
    ) {
      return;
    }
    const effDpr = Math.max(0.5, Math.min(rawDpr, 2.0));
    renderer.setDrawingBufferSize(viewportWidth, viewportHeight, effDpr);
  };

  const buildTargetIfNeeded = (): void => {
    if (disposed || contextLost) return;
    syncLowResDimensions();
    if (!caps.canUseTarget) {
      disposeRenderTarget();
      fallbackReason = caps.reason ?? "webgl-target-unavailable";
      return;
    }
    if (renderTarget) {
      fallbackReason = null;
      return;
    }
    try {
      const rt = new THREE.WebGLRenderTarget(lowResWidth, lowResHeight, {
        minFilter: THREE.NearestFilter,
        magFilter: THREE.NearestFilter,
        generateMipmaps: false,
        type: caps.supportsHalfFloat ? THREE.HalfFloatType : THREE.UnsignedByteType,
        depthBuffer: true,
        stencilBuffer: false,
      });
      rt.texture.name = "PressMakePixelDioramaColor";
      if (caps.supportsDepthTexture) {
        const dt = new THREE.DepthTexture(lowResWidth, lowResHeight);
        dt.minFilter = THREE.NearestFilter;
        dt.magFilter = THREE.NearestFilter;
        dt.generateMipmaps = false;
        rt.depthTexture = dt;
        depthTexture = dt;
      }
      renderTarget = rt;
      uniforms.tDiffuse!.value = rt.texture;
      uniforms.tDepth!.value = depthTexture;
      uniforms.uHasDepth!.value = depthTexture ? 1.0 : 0.0;
      fallbackReason = null;
    } catch (err) {
      disposeRenderTarget();
      fallbackReason = err instanceof Error ? err.message : "pixel-target-init-failed";
    }
  };

  try {
    renderer.toneMapping = THREE.ACESFilmicToneMapping;
    renderer.toneMappingExposure = exposure;
    renderer.outputColorSpace = THREE.SRGBColorSpace;
  } catch {
    // Allow partial mock renderers
  }

  const onContextLost = (event: Event) => {
    event.preventDefault();
    contextLost = true;
    disposeRenderTarget();
    fallbackReason = "webgl-context-lost";
  };
  const onContextRestored = () => {
    if (disposed) return;
    contextLost = false;
    caps = probePixelTargetCapabilities(renderer);
    buildTargetIfNeeded();
    resizeOutput();
  };
  const canvas = renderer.domElement;
  canvas?.addEventListener?.("webglcontextlost", onContextLost);
  canvas?.addEventListener?.("webglcontextrestored", onContextRestored);

  buildTargetIfNeeded();
  resizeOutput();

  return {
    get renderTarget() {
      return renderTarget;
    },
    postMaterial,
    postScene,
    postCamera,
    paletteTexture,
    setPixelSize(px: number): void {
      if (disposed) return;
      pixelSize = clampPixelSize(px);
      syncLowResDimensions();
    },
    setOptions(patch: PixelDioramaMutableOptions): void {
      if (disposed) return;
      if (patch.outline !== undefined) {
        outline = Boolean(patch.outline);
        uniforms.uOutlineEnabled!.value = outline ? 1.0 : 0.0;
      }
      if (patch.dither !== undefined) {
        dither = Boolean(patch.dither);
        uniforms.uDitherEnabled!.value = dither ? 1.0 : 0.0;
      }
      if (patch.rawColor !== undefined) {
        rawColor = Boolean(patch.rawColor);
        uniforms.uRawColor!.value = rawColor ? 1.0 : 0.0;
      }
      if (patch.chromaBoost !== undefined) {
        chromaBoost = clampChromaBoost(patch.chromaBoost);
        uniforms.uChromaBoost!.value = chromaBoost;
      }
      if (patch.outlineColor !== undefined) {
        (uniforms.uOutlineColor!.value as THREE.Color).set(patch.outlineColor);
      }
      if (patch.outlineStrength !== undefined && Number.isFinite(patch.outlineStrength)) {
        uniforms.uOutlineStrength!.value = Math.max(0, Math.min(1, patch.outlineStrength));
      }
      if (patch.outlineDepthThreshold !== undefined && Number.isFinite(patch.outlineDepthThreshold)) {
        uniforms.uOutlineThreshold!.value = Math.max(0.0005, patch.outlineDepthThreshold);
      }
      if (patch.ditherStrength !== undefined && Number.isFinite(patch.ditherStrength)) {
        uniforms.uDitherStrength!.value = Math.max(0, Math.min(0.25, patch.ditherStrength));
      }
    },
    resize(width: number, height: number, dpr?: number): void {
      if (disposed || !Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) return;
      outputSizeSpecified = true;
      viewportWidth = Math.max(1, Math.floor(width));
      viewportHeight = Math.max(1, Math.floor(height));
      if (typeof dpr === "number" && Number.isFinite(dpr) && dpr > 0) {
        rawDpr = dpr;
      }
      syncLowResDimensions();
      resizeOutput();
    },
    render(_dt?: number): void {
      if (disposed || contextLost) return;
      syncCameraDepthUniforms(camera, uniforms);
      if (renderTarget && typeof renderer.setRenderTarget === "function" && typeof renderer.render === "function") {
        const prevTarget = typeof renderer.getRenderTarget === "function" ? renderer.getRenderTarget() : null;
        try {
          renderer.setRenderTarget(renderTarget);
          renderer.render(scene, camera);
          renderer.setRenderTarget(prevTarget);
          renderer.render(postScene, postCamera);
          return;
        } catch (err) {
          try {
            renderer.setRenderTarget(null);
          } catch {
            // Ignore lost-context errors
          }
          disposeRenderTarget();
          fallbackReason = err instanceof Error ? err.message : "pixel-diorama-render-failed";
        }
      }
      if (typeof renderer.render === "function") {
        try {
          renderer.setRenderTarget?.(null);
        } catch {
          // Ignore headless mock renderers
        }
        renderer.render(scene, camera);
      }
    },
    getTelemetry(): PixelDioramaTelemetry {
      return {
        postProcessActive: Boolean(renderTarget && !disposed && !contextLost),
        pixelSize,
        lowResWidth,
        lowResHeight,
        outline,
        dither,
        rawColor,
        chromaBoost,
        depthTextureActive: Boolean(depthTexture && renderTarget && !disposed),
        paletteSize: OKLAB_90_PALETTE_HEX.length,
        fallbackReason,
      };
    },
    dispose(): void {
      if (disposed) return;
      disposed = true;
      canvas?.removeEventListener?.("webglcontextlost", onContextLost);
      canvas?.removeEventListener?.("webglcontextrestored", onContextRestored);
      try {
        if (renderTarget && renderer.getRenderTarget?.() === renderTarget) {
          renderer.setRenderTarget?.(null);
        }
      } catch {
        // Ignore mock cleanup errors
      }
      disposeRenderTarget();
      quadGeo.dispose();
      postMaterial.dispose();
      paletteTexture.dispose();
      try {
        renderer.toneMapping = previousToneMapping;
        renderer.toneMappingExposure = previousExposure;
        renderer.outputColorSpace = previousOutputColorSpace;
      } catch {
        // Ignore partial mock renderers
      }
    },
  };
}

// ============================================================================
// Doll's-House Cutaway Controller
// ============================================================================

export type CutawayMode = "fade" | "lift";

export interface CutawayRegisterOptions {
  readonly outwardNormal: PixelDioramaVec3Like;
  readonly mode?: CutawayMode;
  readonly liftHeight?: number;
  readonly minOpacity?: number;
  readonly dotThreshold?: number;
  readonly lerpSpeed?: number;
  /** Treat `outwardNormal` as world-space direction (default true). Set false for object-local normal. */
  readonly worldSpaceNormal?: boolean;
}

export interface CutawayControllerOptions {
  readonly defaultMode?: CutawayMode;
  readonly defaultLiftHeight?: number;
  readonly defaultMinOpacity?: number;
  readonly defaultDotThreshold?: number;
  readonly lerpSpeed?: number;
}

export interface CutawayEntryState {
  readonly object: THREE.Object3D;
  readonly mode: CutawayMode;
  readonly cutawayFactor: number;
  readonly opacity: number;
  readonly isCutAway: boolean;
}

export interface CutawayControllerHandle {
  register(object: THREE.Object3D, opts: CutawayRegisterOptions): () => void;
  unregister(object: THREE.Object3D): void;
  update(dt: number, focalPoint?: PixelDioramaVec3Like): void;
  getEntryState(object: THREE.Object3D): CutawayEntryState | null;
  getCutAwayCount(): number;
  reset(): void;
  dispose(): void;
}

interface SavedMaterialState {
  readonly material: THREE.Material;
  readonly origOpacity: number;
  readonly origTransparent: boolean;
  readonly origDepthWrite: boolean;
}

interface CutawayEntry {
  readonly object: THREE.Object3D;
  readonly outwardNormal: THREE.Vector3;
  readonly worldSpaceNormal: boolean;
  readonly mode: CutawayMode;
  readonly liftHeight: number;
  readonly minOpacity: number;
  readonly dotThreshold: number;
  readonly lerpSpeed: number;
  readonly origY: number;
  readonly materials: SavedMaterialState[];
  factor: number;
  opacity: number;
  isCutAway: boolean;
}

function toVector3(src: PixelDioramaVec3Like, out: THREE.Vector3): THREE.Vector3 {
  if (src instanceof THREE.Vector3) return out.copy(src);
  return out.set(src[0], src[1], src[2]);
}

function snapshotMaterials(root: THREE.Object3D): SavedMaterialState[] {
  const seen = new Set<THREE.Material>();
  const result: SavedMaterialState[] = [];
  root.traverse((node) => {
    const mesh = node as THREE.Mesh;
    if (!mesh.isMesh || !mesh.material) return;
    const list = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
    for (const mat of list) {
      if (!mat || seen.has(mat)) continue;
      seen.add(mat);
      result.push({
        material: mat,
        origOpacity: typeof mat.opacity === "number" && Number.isFinite(mat.opacity) ? mat.opacity : 1,
        origTransparent: Boolean(mat.transparent),
        origDepthWrite: Boolean(mat.depthWrite),
      });
    }
  });
  return result;
}

function applyCutawayToEntry(entry: CutawayEntry): void {
  const f = Math.max(0, Math.min(1, entry.factor));
  const faded = f > 0.002;
  entry.isCutAway = faded;

  if (entry.mode === "lift") {
    entry.object.position.y = entry.origY + entry.liftHeight * f;
    entry.opacity = 1;
    return;
  }

  let avgOpacity = 1;
  if (entry.materials.length > 0) {
    let sum = 0;
    for (const saved of entry.materials) {
      const mat = saved.material;
      if (faded) {
        const targetOp = Math.min(saved.origOpacity, entry.minOpacity);
        const nextOp = saved.origOpacity + (targetOp - saved.origOpacity) * f;
        const transparentChanged = !mat.transparent;
        mat.opacity = nextOp;
        mat.transparent = true;
        mat.depthWrite = false;
        if (transparentChanged) mat.needsUpdate = true;
        sum += nextOp;
      } else {
        const transparentChanged = mat.transparent !== saved.origTransparent;
        mat.opacity = saved.origOpacity;
        mat.transparent = saved.origTransparent;
        mat.depthWrite = saved.origDepthWrite;
        if (transparentChanged) mat.needsUpdate = true;
        sum += saved.origOpacity;
      }
    }
    avgOpacity = sum / entry.materials.length;
  }
  entry.opacity = avgOpacity;
}

function restoreEntry(entry: CutawayEntry): void {
  entry.factor = 0;
  entry.isCutAway = false;
  entry.object.position.y = entry.origY;
  for (const saved of entry.materials) {
    const mat = saved.material;
    const transparentChanged = mat.transparent !== saved.origTransparent;
    mat.opacity = saved.origOpacity;
    mat.transparent = saved.origTransparent;
    mat.depthWrite = saved.origDepthWrite;
    if (transparentChanged) mat.needsUpdate = true;
  }
  entry.opacity = entry.materials.length > 0 ? entry.materials[0]!.origOpacity : 1;
}

/**
 * "Doll's-house cutaway" controller for 3D dioramas & isometric arenas:
 * Checks the dot product between each registered wall/stand's `outwardNormal` and the direction
 * toward the active camera, smoothly fading occluding walls (switching `transparent = true` and
 * `depthWrite = false` while faded, restoring cleanly when solid) or lifting them out of the way.
 */
export function createCutawayController(
  camera: THREE.Camera,
  opts?: CutawayControllerOptions,
): CutawayControllerHandle {
  const defaultMode: CutawayMode = opts?.defaultMode ?? "fade";
  const defaultLiftHeight = Number.isFinite(opts?.defaultLiftHeight) ? opts!.defaultLiftHeight! : 4.0;
  const defaultMinOpacity = Math.max(0, Math.min(1, opts?.defaultMinOpacity ?? 0.14));
  const defaultDotThreshold = Number.isFinite(opts?.defaultDotThreshold) ? opts!.defaultDotThreshold! : 0.18;
  const defaultLerpSpeed = Math.max(0.5, opts?.lerpSpeed ?? 10.0);

  const entries = new Map<THREE.Object3D, CutawayEntry>();
  let disposed = false;

  const camPos = new THREE.Vector3();
  const focalVec = new THREE.Vector3();
  const dirToCam = new THREE.Vector3();
  const worldNormal = new THREE.Vector3();
  const worldQuat = new THREE.Quaternion();

  const unregister = (object: THREE.Object3D): void => {
    const existing = entries.get(object);
    if (!existing) return;
    restoreEntry(existing);
    entries.delete(object);
  };

  return {
    register(object: THREE.Object3D, regOpts: CutawayRegisterOptions): () => void {
      if (disposed) return () => {};
      if (entries.has(object)) {
        unregister(object);
      }
      const n = toVector3(regOpts.outwardNormal, new THREE.Vector3());
      if (n.lengthSq() > 1e-10) n.normalize();
      else n.set(0, 0, 1);

      const entry: CutawayEntry = {
        object,
        outwardNormal: n,
        worldSpaceNormal: regOpts.worldSpaceNormal ?? true,
        mode: regOpts.mode ?? defaultMode,
        liftHeight: Number.isFinite(regOpts.liftHeight) ? regOpts.liftHeight! : defaultLiftHeight,
        minOpacity: Math.max(0, Math.min(1, regOpts.minOpacity ?? defaultMinOpacity)),
        dotThreshold: Number.isFinite(regOpts.dotThreshold) ? regOpts.dotThreshold! : defaultDotThreshold,
        lerpSpeed: Math.max(0.5, regOpts.lerpSpeed ?? defaultLerpSpeed),
        origY: object.position.y,
        materials: snapshotMaterials(object),
        factor: 0,
        opacity: 1,
        isCutAway: false,
      };
      entries.set(object, entry);
      return () => unregister(object);
    },
    unregister,
    update(dt: number, focalPoint?: PixelDioramaVec3Like): void {
      if (disposed || entries.size === 0) return;
      const step = Math.max(0, Math.min(0.25, Number.isFinite(dt) ? dt : 0));

      camera.updateMatrixWorld();
      camera.getWorldPosition(camPos);
      if (focalPoint !== undefined) {
        toVector3(focalPoint, focalVec);
      } else {
        focalVec.set(0, 0, 0);
      }
      dirToCam.subVectors(camPos, focalVec);
      if (dirToCam.lengthSq() > 1e-10) {
        dirToCam.normalize();
      } else {
        camera.getWorldDirection(dirToCam).negate();
      }

      for (const entry of entries.values()) {
        if (entry.worldSpaceNormal) {
          worldNormal.copy(entry.outwardNormal);
        } else {
          entry.object.updateWorldMatrix(true, false);
          entry.object.getWorldQuaternion(worldQuat);
          worldNormal.copy(entry.outwardNormal).applyQuaternion(worldQuat).normalize();
        }

        const facing = worldNormal.dot(dirToCam);
        const target = facing > entry.dotThreshold ? 1 : 0;
        if (step > 0) {
          const alpha = 1 - Math.exp(-entry.lerpSpeed * step);
          entry.factor += (target - entry.factor) * alpha;
          if (Math.abs(entry.factor - target) < 0.002) {
            entry.factor = target;
          }
        }
        applyCutawayToEntry(entry);
      }
    },
    getEntryState(object: THREE.Object3D): CutawayEntryState | null {
      const e = entries.get(object);
      if (!e) return null;
      return {
        object: e.object,
        mode: e.mode,
        cutawayFactor: e.factor,
        opacity: e.opacity,
        isCutAway: e.isCutAway,
      };
    },
    getCutAwayCount(): number {
      let count = 0;
      for (const e of entries.values()) {
        if (e.isCutAway) count += 1;
      }
      return count;
    },
    reset(): void {
      for (const e of entries.values()) {
        restoreEntry(e);
      }
    },
    dispose(): void {
      if (disposed) return;
      disposed = true;
      for (const e of entries.values()) {
        restoreEntry(e);
      }
      entries.clear();
    },
  };
}
