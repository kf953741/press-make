import * as THREE from "three";
import { Reflector } from "three/addons/objects/Reflector.js";
import { buildBathymetrySamplerGlsl, buildFieldUvGlsl, type ResolvedBathymetry } from "./bathymetry.js";
import { buildCausticsGlsl, type CausticsShaderMode, type ResolvedCausticsConfig } from "./caustics.js";
import {
  bindWaterTarget,
  getWaterGroups,
  isUnsupportedOpticsCamera,
  leaveWaterCapture,
  tryEnterWaterCapture,
  validateWaterMaterial,
  withRestoredRendererState,
} from "./gl-state.js";
import {
  WATER_GPU_RING_COUNT,
  WATER_GPU_TRAIL_POINTS,
  clampNumber,
  type ReactiveWaterReflectionOptions,
  type ResolvedBounds,
  type WaterPalette,
  type WaterStyle,
} from "./types.js";

const RESERVED_UNIFORM_KEYS = new Set([
  "color",
  "tDiffuse",
  "textureMatrix",
  "uHeight",
  "uBed",
  "uDepth",
  "uBathymetry",
  "uBathymetryRange",
  "uUniformDepth",
  "uTexel",
  "uFieldCell",
  "uHeightScale",
  "uNearFar",
  "uAspect",
  "uLight",
  "uTime",
  "uWaves",
  "uWaterY",
  "uUseBedRefraction",
  "uUsePlanarReflection",
  "uInvViewProj",
  "uCausticsIntensity",
  "uCausticsTurbidity",
  "uCausticsTime",
  "uExposure",
  "uWakeBound",
  "uTrailCount",
  "uTrail",
  "uRingBound",
  "uRingCount",
  "uRings",
  "uShallow",
  "uDeep",
  "uSand",
  "uSky",
  "uFoam",
]);

function hashString(text: string): string {
  let h = 2166136261 >>> 0;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 16777619) >>> 0;
  }
  return h.toString(36);
}

export interface GpuWaterSurfaceOptions {
  readonly mode: "gpu-full" | "gpu-lite";
  readonly renderer: THREE.WebGLRenderer;
  readonly fieldBounds: ResolvedBounds;
  readonly surfaceBounds: ResolvedBounds;
  readonly y: number;
  readonly segments: readonly [number, number];
  readonly borrowedGeometry?: THREE.BufferGeometry | undefined;
  readonly clipDry: boolean;
  readonly bathymetry: ResolvedBathymetry;
  readonly waveTexture: THREE.Texture;
  readonly waveTexel: THREE.Vector2;
  readonly fieldCell: readonly [number, number];
  readonly heightScale: number;
  readonly bedTextures: { readonly color: THREE.Texture; readonly depth: THREE.DepthTexture } | null;
  readonly reflection: false | ReactiveWaterReflectionOptions;
  readonly physicalSize: readonly [number, number];
  readonly maxTextureSize: number;
  readonly palette?: WaterPalette | undefined;
  readonly sunDirection: THREE.Vector3;
  readonly style?: WaterStyle | undefined;
  readonly caustics: ResolvedCausticsConfig;
}

function buildGpuSurfaceVertexShader(
  fieldBounds: ResolvedBounds,
  hasPlanarReflection: boolean,
): string {
  const mirrorPars = hasPlanarReflection
    ? `
  varying vec4 vMirror;
  uniform mat4 textureMatrix;
`
    : "";
  const mirrorAssign = hasPlanarReflection ? `  vMirror = textureMatrix * flatWater;\n` : "";

  return /* glsl */ `
  varying vec4 vClip;
  varying vec3 vWorld;
${mirrorPars}
  uniform sampler2D uHeight;
  uniform float uWaves;
  uniform float uHeightScale;
  uniform float uTime;
${buildFieldUvGlsl(fieldBounds)}
#ifdef USE_LOGDEPTHBUF
  #include <common>
  #include <logdepthbuf_pars_vertex>
#endif
  void main() {
    vec4 flatWater = vec4(position, 1.0);
    vec4 world = modelMatrix * flatWater;
    vec2 p = world.xz;
    float swell = .012 * sin(dot(p, vec2(1.69, .87)) - uTime * 1.12)
      + .009 * sin(dot(p, vec2(-1.22, 2.83)) + uTime * .73);
    world.y += uWaves * (swell + uHeightScale * texture2D(uHeight, fieldUV(p)).r);
    vWorld = world.xyz;
${mirrorAssign}    vClip = projectionMatrix * viewMatrix * world;
    gl_Position = vClip;
    #include <logdepthbuf_vertex>
  }
`;
}

function buildGpuSurfaceFragmentShader(options: {
  readonly mode: "gpu-full" | "gpu-lite";
  readonly fieldBounds: ResolvedBounds;
  readonly bathymetry: ResolvedBathymetry;
  readonly hasBedCapture: boolean;
  readonly hasPlanarReflection: boolean;
  readonly clipDry: boolean;
  readonly causticsMode: CausticsShaderMode;
  readonly style?: WaterStyle | undefined;
}): string {
  const {
    mode,
    fieldBounds,
    bathymetry,
    hasBedCapture,
    hasPlanarReflection,
    clipDry,
    causticsMode,
    style,
  } = options;

  const bedUniforms = hasBedCapture
    ? `
  uniform sampler2D uBed;
  uniform sampler2D uDepth;
  uniform vec2 uNearFar;
  uniform float uUseBedRefraction;
  ${causticsMode !== "off" ? "uniform mat4 uInvViewProj;" : ""}
`
    : "";

  const mirrorUniforms = hasPlanarReflection
    ? `
  varying vec4 vMirror;
  uniform sampler2D tDiffuse;
  uniform float uUsePlanarReflection;
`
    : "";

  const waterPathFn = hasBedCapture
    ? `
  float waterPath(vec2 uv, float metresPerViewUnit) {
    float z = texture2D(uDepth, uv).r;
    float distance = uNearFar.x * uNearFar.y / (uNearFar.y - z * (uNearFar.y - uNearFar.x));
    return max(0.0, (distance - vClip.w) * metresPerViewUnit);
  }
`
    : "";

  const causticsDecl = buildCausticsGlsl(causticsMode);
  const cutoutDecl = style?.cutout ? `\n${style.cutout}\n` : "";
  const gpuDecl = style?.gpu?.declarations ? `\n${style.gpu.declarations}\n` : "";

  const cutoutCheck = style?.cutout ? `    if (waterCutout(vWorld)) discard;\n` : "";
  const dryClipCheck = clipDry ? `    if (rawBathymetry < 0.0) discard;\n` : "";

  const causticsBedBlock =
    causticsMode !== "off"
      ? `
      float zBed = texture2D(uDepth, roomUV).r;
      vec4 ndcBed = vec4(roomUV * 2.0 - 1.0, zBed * 2.0 - 1.0, 1.0);
      vec4 worldBedH = uInvViewProj * ndcBed;
      vec3 receiverP = worldBedH.xyz / max(worldBedH.w, 1e-5);
      vec3 dPdx = dFdx(receiverP);
      vec3 dPdy = dFdy(receiverP);
      float dBed = uWaterY - receiverP.y;
      float validHit = step(0.0, zBed) * (1.0 - step(1.0, zBed))
        * step(0.0, dBed) * step(1e-5, worldBedH.w);
      vec3 recCross = cross(dPdx, dPdy);
      float recLen = length(recCross);
      float facingWeight = recLen > 1e-5 ? smoothstep(0.15, 0.85, abs(recCross.y / recLen)) : 1.0;
      float depthDisc = abs(displacedPath - originalPath);
      float causticGain = evalAnalyticalCaustics(receiverP, dBed, validHit, facingWeight, depthDisc, bottom);
      bottom *= (1.0 + causticGain);
`
      : "";

  const causticsProceduralBlock =
    causticsMode !== "off"
      ? `
      float causticGain = evalAnalyticalCaustics(receiverP, shelf, step(0.001, shelf), 1.0, 0.0, bottom);
      bottom *= (1.0 + causticGain);
`
      : "";

  const proceduralFloorBody = `
      vec3 viewRefr = refract(-V, N, 1.0 / 1.333);
      float tBed = max(0.0, vWorld.y - uWaterY + shelf) / max(-viewRefr.y, 0.08);
      vec3 receiverP = vec3(p.x + viewRefr.x * tBed, uWaterY - shelf, p.y + viewRefr.z * tBed);
      float sunFloor = 0.55 + 0.45 * clamp(uLight.y, 0.0, 1.0);
      float bedGrain = 0.90 + 0.20 * noise(receiverP.xz * 1.4);
      vec3 bottom = uSand * sunFloor * bedGrain;
      float wetShelf = smoothstep(.025, .48, tBed) * (1.0 - smoothstep(.64, 1.83, shelf));
      bottom *= 1.0 - vec3(.28, .17, .12) * wetShelf;
${causticsProceduralBlock}
      vec3 absorption = exp(-vec3(.72, .33, .21) * min(7.0, tBed));
      vec3 volume = mix(uShallow, uDeep, smoothstep(.19, 2.76, shelf));
      color = mix(volume, bottom, absorption);
`;

  const bottomAndAbsorptionBlock = hasBedCapture
    ? `
    vec3 color;
    vec2 bend = (mat3(viewMatrix) * vec3(slope.x, 0., slope.y)).xy;
    bend.x /= uAspect;
    if (uUseBedRefraction > 0.5) {
      vec2 baseUV = vClip.xy / vClip.w * .5 + .5;
      float metresPerViewUnit = length(ray) / vClip.w;
      float originalPath = waterPath(baseUV, metresPerViewUnit);
      vec2 displacedUV = clamp(baseUV + bend * .084 * smoothstep(.12, 1.9, originalPath), .002, .998);
      float displacedPath = waterPath(displacedUV, metresPerViewUnit);
      float refraction = smoothstep(.055, .23, displacedPath) * (1. - smoothstep(.69, 1.75, abs(displacedPath - originalPath)));
      vec2 roomUV = mix(baseUV, displacedUV, refraction);
      vec3 bottom = texture2D(uBed, roomUV).rgb;
      float lengthInWater = mix(originalPath, displacedPath, refraction);
      float wetShelf = smoothstep(.025, .48, lengthInWater) * (1. - smoothstep(.64, 1.83, shelf));
      bottom *= 1. - vec3(.28, .17, .12) * wetShelf;
${causticsBedBlock}
      vec3 absorption = exp(-vec3(.72, .33, .21) * min(7.0, lengthInWater));
      vec3 volume = mix(uShallow, uDeep, smoothstep(.19, 2.76, shelf));
      color = mix(volume, bottom, absorption);
    } else {
${proceduralFloorBody}
    }
`
    : `
    vec3 color;
    vec2 bend = (mat3(viewMatrix) * vec3(slope.x, 0., slope.y)).xy;
    bend.x /= uAspect;
    {
${proceduralFloorBody}
    }
`;

  const afterAbsorptionHook = style?.gpu?.afterAbsorption ? `\n    ${style.gpu.afterAbsorption}\n` : "";
  const clipping = cutoutCheck + dryClipCheck;

  const reflectionBlock = hasPlanarReflection
    ? `
    vec3 reflectedDir = reflect(-V, N);
    vec3 atmosphere = uSky * mix(.58, .94, smoothstep(.22, 1., reflectedDir.y));
    float grazing = pow(1. - clamp(dot(N, V), 0., 1.), 3.65);
    if (uUsePlanarReflection > 0.5) {
      vec2 mirrorUV = vMirror.xy / vMirror.w + vec2(-bend.x, bend.y) * .16;
      vec4 mirror = texture2D(tDiffuse, clamp(mirrorUV, .004, .996));
      float frameFade = smoothstep(.002, .085, min(min(mirrorUV.x, mirrorUV.y), min(1. - mirrorUV.x, 1. - mirrorUV.y)));
      vec3 reflected = atmosphere * (1. - mirror.a * frameFade) + mirror.rgb * vec3(.74, .89, .87) * frameFade;
      float reflection = (.022 + .27 * grazing + .071 * mirror.a * frameFade) * mix(.32, 1., openWater);
      color = mix(color, reflected, reflection);
    } else {
      float reflection = (.022 + .27 * grazing) * mix(.32, 1., openWater);
      color = mix(color, atmosphere, reflection);
    }
`
    : `
    vec3 reflectedDir = reflect(-V, N);
    vec3 atmosphere = uSky * mix(.58, .94, smoothstep(.22, 1., reflectedDir.y));
    float grazing = pow(1. - clamp(dot(N, V), 0., 1.), 3.65);
    float reflection = (.022 + .27 * grazing) * mix(.32, 1., openWater);
    color = mix(color, atmosphere, reflection);
`;

  const sheenBlock =
    mode === "gpu-full"
      ? `
    vec2 flow = vec2(dot(p, vec2(.92, -.39)), dot(p, vec2(.39, .92)));
    float grain = noise(flow * vec2(2.3, 4.8) - vec2(.16, -.39) * uTime);
    float lace = smoothstep(.33, .76, noise(flow * vec2(8.1, 13.2) + uTime * vec2(.58, .17)) * .76 + grain * .24);
    float sunDot = max(0., dot(N, normalize(V + uLight)));
    float lightBands = smoothstep(.57, .84, grain * .44 + lowAir * .56);
    float spark = smoothstep(.72, .89, noise(flow * vec2(6.4, 23.5) + uTime * vec2(-.16, .64)));
    float sheen = pow(sunDot, 102.) * (.023 + .065 * lightBands + .15 * spark * lightBands);
    vec3 sheenColor = mix(vec3(.35, .59, .59), vec3(.68, .57, .32), smoothstep(.46, .83, lowAir) * .69);
`
      : `
    vec2 flow = vec2(dot(p, vec2(.92, -.39)), dot(p, vec2(.39, .92)));
    float grain = noise(flow * vec2(2.3, 4.8) - vec2(.16, -.39) * uTime);
    float lace = smoothstep(.33, .76, grain);
    float sunDot = max(0., dot(N, normalize(V + uLight)));
    float sheen = pow(sunDot, 84.) * (.023 + .085 * grain);
    vec3 sheenColor = mix(vec3(.35, .59, .59), vec3(.68, .57, .32), smoothstep(.46, .83, lowAir) * .69);
`;

  const bowFoamBlock = style?.gpu?.bowFoam
    ? `
    float bowFoam = 0.0;
    ${style.gpu.bowFoam}
    float wash = bladeFoam * .23 + (wake.x * .46 + bowFoam * .33) * uWaves;
`
    : `
    float wash = bladeFoam * .23 + (wake.x * .46) * uWaves;
`;

  return /* glsl */ `
  varying vec4 vClip;
  varying vec3 vWorld;
${mirrorUniforms}
${bedUniforms}
  uniform sampler2D uHeight;
  uniform vec2 uTexel;
  uniform float uAspect;
  uniform vec3 uLight;
  uniform float uTime;
  uniform float uWaves;
  uniform float uWaterY;
  uniform vec4 uWakeBound;
  uniform int uTrailCount;
  uniform vec4 uTrail[${WATER_GPU_TRAIL_POINTS}];
  uniform vec4 uRingBound;
  uniform int uRingCount;
  uniform vec4 uRings[${WATER_GPU_RING_COUNT}];
  uniform vec3 uShallow;
  uniform vec3 uDeep;
  uniform vec3 uSand;
  uniform vec3 uSky;
  uniform vec3 uFoam;
  #include <logdepthbuf_pars_fragment>
${buildFieldUvGlsl(fieldBounds)}
${buildBathymetrySamplerGlsl(bathymetry.encoding)}
  float hash(vec2 p) {
    vec3 q = fract(p.xyx * vec3(.1031, .1019, .1099));
    q += dot(q, q.yzx + 28.12);
    return fract((q.x + q.y) * q.z);
  }

  float noise(vec2 p) {
    vec2 i = floor(p), f = fract(p);
    f = f * f * (3.0 - 2.0 * f);
    return mix(mix(hash(i), hash(i + vec2(1, 0)), f.x), mix(hash(i + vec2(0, 1)), hash(i + 1.0), f.x), f.y);
  }

  bool outside(vec2 p, vec4 b) {
    return p.x < b.x || p.y < b.y || p.x > b.z || p.y > b.w;
  }
${waterPathFn}
${causticsDecl}
${cutoutDecl}
${gpuDecl}
  vec2 trailFoam(vec2 p, float grain, float lace) {
    if (outside(p, uWakeBound)) return vec2(0.);
    float distanceSq = 1e4, end = 0.;
    vec3 ribbon = vec3(0.);
    for (int i = 1; i < ${WATER_GPU_TRAIL_POINTS}; ++i) {
      if (i >= uTrailCount) break;
      vec4 a = uTrail[i - 1], b = uTrail[i];
      if (a.w < 0.0 || b.w < 0.0) continue;
      vec2 side = b.xy - a.xy, delta = p - a.xy;
      float len = length(side);
      if (len < .035 || len > 4.5) continue;
      float fraction = dot(side, delta) / (len * len);
      float onPath = clamp(fraction, 0., 1.);
      vec2 gap = delta - side * onPath;
      float d = dot(gap, gap);
      if (d < distanceSq) {
        distanceSq = d;
        ribbon = vec3(abs(delta.x * side.y - delta.y * side.x) / len, mix(a.zw, b.zw, onPath));
        end = 1. - smoothstep(.055, .42, abs(fraction - onPath) * len);
      }
    }
    if (distanceSq == 1e4) return vec2(0.);
    float elapsed = ribbon.y, speed = ribbon.z;
    float spread = .40 + elapsed * (.31 + .097 * speed);
    spread += .057 * sin(elapsed * 12.7 + grain * 2.9);
    float edge = abs(ribbon.x - spread);
    float inner = abs(ribbon.x - spread * .66);
    float fade = smoothstep(.55, 2.9, speed) * exp(-.97 * elapsed) * end;
    float foam = (1. - smoothstep(.027, .095 + elapsed * .033, edge)) * (.35 + .65 * lace);
    foam += .38 * (1. - smoothstep(.009, .048 + elapsed * .037, inner)) * grain;
    foam += .15 * (1. - smoothstep(.03, .31, ribbon.x)) * lace * exp(-1.8 * elapsed);
    return fade * vec2(foam, (1. - smoothstep(.17, .43, edge)) * .65 + .21 * (1. - smoothstep(.07, .6, ribbon.x)));
  }

  float impactRings(vec2 p, float lace) {
    if (outside(p, uRingBound)) return 0.;
    float foam = 0.;
    for (int i = 0; i < ${WATER_GPU_RING_COUNT}; ++i) {
      if (i >= uRingCount) break;
      vec4 hit = uRings[i];
      float radius = .11 + hit.z * (1.13 + .33 * hit.w);
      float distance = length(p - hit.xy);
      float rim = 1. - smoothstep(.023, .058 + hit.z * .025, abs(distance - radius));
      float echo = 1. - smoothstep(.014, .041 + hit.z * .018, abs(distance - radius * .73));
      foam += (rim + .29 * echo) * hit.w * exp(-2.05 * hit.z);
    }
    return foam * (.28 + .72 * lace);
  }

  void main() {
    vec2 p = vWorld.xz;
    vec2 field = fieldUV(p), texelX = vec2(uTexel.x, 0.), texelZ = vec2(0., uTexel.y);
    float rawBathymetry = sampleBathymetry(field);
${causticsMode === "off" ? clipping : ""}
    vec3 ray = cameraPosition - vWorld;
    vec3 V = isOrthographic ? vec3(viewMatrix[0].z, viewMatrix[1].z, viewMatrix[2].z) : normalize(ray);
    float shelf = max(0., rawBathymetry);
    float openWater = smoothstep(.12, .94, shelf);
    float west = texture2D(uHeight, field - texelX).r, east = texture2D(uHeight, field + texelX).r;
    float north = texture2D(uHeight, field - texelZ).r, south = texture2D(uHeight, field + texelZ).r;
    vec2 impulse = vec2(east - west, south - north);
    float crest = max(0., texture2D(uHeight, field).r - (west + east + north + south) * .25);

    float lowAir = noise(p * .29 + vec2(-uTime * .054, uTime * .031));
    vec2 shifted = p + vec2(sin(p.y * .70 - uTime * .28), sin(p.x * .78 + uTime * .35)) * .19;
    vec2 wind = vec2(.91, .41) * cos(dot(shifted, vec2(3.43, 1.51)) - uTime * 1.43) * .064
      + vec2(-.32, .95) * cos(dot(shifted, vec2(-1.38, 4.55)) + uTime * .94) * .046
      + vec2(.58, .82) * cos(dot(shifted, vec2(9.20, 13.04)) - uTime * 2.71) * .026;
    vec2 slope = wind * (.53 + .84 * lowAir) + impulse * (.57 * uWaves);
    vec3 N = normalize(vec3(-slope.x, 1., -slope.y));
${bottomAndAbsorptionBlock}
${causticsMode !== "off" ? clipping : ""}
${afterAbsorptionHook}
${reflectionBlock}
${sheenBlock}
    float bladeFoam = impactRings(p, lace);
    vec2 wake = trailFoam(p, grain, lace);
${bowFoamBlock}
    float whitecaps = smoothstep(.020, .10, crest) * .13 * lace * uWaves;
    color += sheenColor * (sheen + whitecaps) * openWater + vec3(.052, .135, .117) * wake.y * uWaves;
    color = mix(color, uFoam, clamp(wash, 0., .58));

    gl_FragColor = vec4(color, 1.);
    #include <logdepthbuf_fragment>
    #include <tonemapping_fragment>
    #include <colorspace_fragment>
  }
`;
}

/**
 * GPU water surface supporting both `gpu-full` (optional bed refraction + planar `Reflector`)
 * and `gpu-lite` (single mesh, Fresnel sky, procedural floor, zero extra FBOs).
 */
export class GpuWaterSurface {
  readonly mesh: THREE.Mesh;
  readonly reflector: Reflector | null;
  readonly uniforms: Record<string, THREE.IUniform>;
  readonly trail: THREE.Vector4[];
  readonly rings: THREE.Vector4[];
  readonly hasPlanarReflection: boolean;
  readonly hasBedCapture: boolean;
  readonly vertexShader: string;
  readonly fragmentShader: string;

  private readonly ownedGeometry: THREE.BufferGeometry | null;
  private readonly ownedMaterial: THREE.ShaderMaterial | null;
  private readonly reflectionScale: number;
  private readonly reflectionMaxSize: number;
  private readonly reflectionEveryFrames: number;
  private readonly maxTextureSize: number;
  private refreshMirror = true;
  private reflectionValidated = false;
  private mirrorFrameCounter = 0;
  private disposed = false;

  constructor(options: GpuWaterSurfaceOptions) {
    this.hasBedCapture = options.mode === "gpu-full" && options.bedTextures !== null;
    this.hasPlanarReflection = options.mode === "gpu-full" && options.reflection !== false;
    this.maxTextureSize = options.maxTextureSize;

    const reflOpts: ReactiveWaterReflectionOptions =
      options.reflection === false ? {} : options.reflection;
    this.reflectionScale = clampNumber(Number.isFinite(reflOpts.scale) ? reflOpts.scale! : 0.5, 0.15, 1);
    this.reflectionMaxSize = clampNumber(
      Number.isFinite(reflOpts.maxSize) ? Math.round(reflOpts.maxSize!) : 768, 1, this.maxTextureSize,
    );
    this.reflectionEveryFrames = Math.max(1, Number.isFinite(reflOpts.everyFrames) ? Math.round(reflOpts.everyFrames!) : 2);

    this.trail = Array.from({ length: WATER_GPU_TRAIL_POINTS }, () => new THREE.Vector4());
    this.rings = Array.from({ length: WATER_GPU_RING_COUNT }, () => new THREE.Vector4());

    const foamColor = new THREE.Color().setRGB(0.68, 0.84, 0.77, THREE.LinearSRGBColorSpace);
    if (options.palette?.foam !== undefined) {
      foamColor.set(options.palette.foam);
    }

    const causticsMode: CausticsShaderMode = options.caustics.enabled
      ? options.mode === "gpu-full"
        ? "full"
        : "lite"
      : "off";

    this.uniforms = {
      uHeight: { value: options.waveTexture },
      uBed: { value: options.bedTextures?.color ?? null },
      uDepth: { value: options.bedTextures?.depth ?? null },
      uBathymetry: { value: options.bathymetry.texture },
      uBathymetryRange: {
        value: new THREE.Vector2(options.bathymetry.rangeOffset, options.bathymetry.rangeScale),
      },
      uUniformDepth: { value: options.bathymetry.uniformDepth },
      uTexel: { value: options.waveTexel },
      uHeightScale: { value: options.heightScale },
      uNearFar: { value: new THREE.Vector2(0.15, 100) },
      uTime: { value: 0 },
      uWaves: { value: 1 },
      uWaterY: { value: options.y },
      uAspect: { value: 1 },
      uLight: { value: options.sunDirection.clone().normalize() },
      uUseBedRefraction: { value: 0 },
      uUsePlanarReflection: { value: 0 },
      uWakeBound: { value: new THREE.Vector4(1, 1, -1, -1) },
      uTrailCount: { value: 0 },
      uTrail: { value: this.trail },
      uRingBound: { value: new THREE.Vector4(1, 1, -1, -1) },
      uRingCount: { value: 0 },
      uRings: { value: this.rings },
      uShallow: { value: new THREE.Color(options.palette?.shallow ?? "#49a9c5") },
      uDeep: { value: new THREE.Color(options.palette?.deep ?? "#246f98") },
      uSand: { value: new THREE.Color(options.palette?.sand ?? "#caba8c") },
      uSky: { value: new THREE.Color(options.palette?.sky ?? "#9ec8dc") },
      uFoam: { value: foamColor },
    };
    if (options.caustics.enabled) {
      this.uniforms.uFieldCell = { value: new THREE.Vector2(...options.fieldCell) };
      this.uniforms.uCausticsIntensity = { value: options.caustics.intensity };
      this.uniforms.uCausticsTurbidity = { value: options.caustics.turbidity };
      this.uniforms.uCausticsTime = { value: 0 };
      this.uniforms.uExposure = { value: options.renderer.toneMappingExposure };
      if (this.hasBedCapture) this.uniforms.uInvViewProj = { value: new THREE.Matrix4() };
    }

    if (options.style?.uniforms) {
      for (const [key, uniform] of Object.entries(options.style.uniforms)) {
        if (!RESERVED_UNIFORM_KEYS.has(key)) {
          this.uniforms[key] = uniform;
        }
      }
    }

    this.vertexShader = buildGpuSurfaceVertexShader(options.fieldBounds, this.hasPlanarReflection);
    this.fragmentShader = buildGpuSurfaceFragmentShader({
      mode: options.mode,
      fieldBounds: options.fieldBounds,
      bathymetry: options.bathymetry,
      hasBedCapture: this.hasBedCapture,
      hasPlanarReflection: this.hasPlanarReflection,
      clipDry: options.clipDry,
      causticsMode,
      style: options.style,
    });

    const hookSig = hashString(
      `${options.style?.cutout ?? ""}|${options.style?.gpu?.declarations ?? ""}|${options.style?.gpu?.afterAbsorption ?? ""}|${options.style?.gpu?.bowFoam ?? ""}`,
    );
    const cacheKey = `rw-gpu:${options.mode}:${options.bathymetry.encoding}:${options.clipDry ? 1 : 0}:${this.hasBedCapture ? 1 : 0}:${this.hasPlanarReflection ? 1 : 0}:${causticsMode}:${hookSig}`;

    const geometry =
      options.borrowedGeometry ??
      new THREE.PlaneGeometry(
        options.surfaceBounds.spanX,
        options.surfaceBounds.spanZ,
        options.segments[0],
        options.segments[1],
      );
    this.ownedGeometry = options.borrowedGeometry ? null : geometry;

    if (this.hasPlanarReflection) {
      const transparentBackground = reflOpts.transparentBackground ?? true;
      const clipBias = Number.isFinite(reflOpts.clipBias) ? reflOpts.clipBias! : 0.0015;
      const [textureWidth, textureHeight] = this.reflectionDimensions(...options.physicalSize);
      const reflector = new Reflector(geometry, {
        multisample: 0,
        clipBias,
        textureWidth,
        textureHeight,
        shader: {
          name: "ReactiveWaterSurface",
          vertexShader: this.vertexShader,
          fragmentShader: this.fragmentShader,
          uniforms: {
            color: { value: new THREE.Color() },
            tDiffuse: { value: null },
            textureMatrix: { value: new THREE.Matrix4() },
          },
        },
      });
      const material = reflector.material as THREE.ShaderMaterial;
      material.customProgramCacheKey = () => cacheKey;
      // Re-bind live shared uniform references (Reflector clones uniforms in constructor).
      for (const [key, uniform] of Object.entries(this.uniforms)) {
        material.uniforms[key] = uniform;
      }

      if (reflOpts.layers) {
        reflector.camera.layers.disableAll();
        for (const layer of reflOpts.layers) {
          if (Number.isInteger(layer) && layer >= 0 && layer <= 31) reflector.camera.layers.enable(layer);
        }
      }

      const drawMirror = reflector.onBeforeRender.bind(reflector);
      reflector.onBeforeRender = (
        renderRef: THREE.WebGLRenderer,
        sceneRef: THREE.Scene,
        cameraRef: THREE.Camera,
        geoRef: THREE.BufferGeometry,
        matRef: THREE.Material,
        groupRef: THREE.Group,
      ) => {
        if (this.disposed || !this.refreshMirror || (this.uniforms.uUsePlanarReflection!.value as number) <= 0.5 ||
            isUnsupportedOpticsCamera(renderRef, cameraRef)) {
          return;
        }
        if (!tryEnterWaterCapture(renderRef)) return;
        const visible = reflector.visible;
        const extra = {
          sceneBackground: { scene: sceneRef, background: transparentBackground ? null : sceneRef.background },
          hiddenObjects: getWaterGroups(renderRef),
        };
        try {
          withRestoredRendererState(
            renderRef,
            () => {
              renderRef.autoClear = renderRef.autoClearColor = renderRef.autoClearDepth = true;
              renderRef.autoClearStencil = false;
              renderRef.shadowMap.needsUpdate = false;
              renderRef.state.buffers.color?.setMask(true);
              if (transparentBackground) renderRef.setClearColor(0, 0);
              drawMirror(renderRef, sceneRef, cameraRef, geoRef, matRef, groupRef);
            },
            extra,
          );
          this.refreshMirror = false;
        } finally {
          reflector.visible = visible;
          leaveWaterCapture(renderRef);
        }
      };

      this.reflector = reflector;
      this.mesh = reflector;
      this.ownedMaterial = null; // Reflector.dispose() owns its material + render target.
    } else {
      const material = new THREE.ShaderMaterial({
        name: "ReactiveWaterLiteSurface",
        uniforms: this.uniforms,
        vertexShader: this.vertexShader,
        fragmentShader: this.fragmentShader,
      });
      material.customProgramCacheKey = () => cacheKey;
      this.reflector = null;
      this.mesh = new THREE.Mesh(geometry, material);
      this.ownedMaterial = material;
    }

    this.mesh.name = "ReactiveWaterSurface";
    this.mesh.rotation.x = -Math.PI / 2;
    this.mesh.position.set(options.surfaceBounds.centerX, options.y, options.surfaceBounds.centerZ);
    this.mesh.userData.pressmakeRole = "water";
    try {
      validateWaterMaterial(options.renderer, this.mesh, "gpu-water-shader-compile-failed");
    } catch (error) {
      this.dispose();
      throw error;
    }
  }

  armReflectionIfDue(advancing: boolean): void {
    if (!this.hasPlanarReflection) return;
    if (advancing && this.mirrorFrameCounter++ % this.reflectionEveryFrames === 0) {
      this.refreshMirror = true;
    }
  }

  resize(renderer: THREE.WebGLRenderer, physicalWidth: number, physicalHeight: number): void {
    if (this.disposed || !this.reflector) return;
    const [w, h] = this.reflectionDimensions(physicalWidth, physicalHeight);
    const rt = this.reflector.getRenderTarget();
    if (this.reflectionValidated && rt.width === w && rt.height === h) return;
    rt.setSize(w, h);
    withRestoredRendererState(renderer, () => bindWaterTarget(renderer, rt, "incomplete-reflector-fbo"));
    this.reflectionValidated = true;
    this.refreshMirror = true;
  }

  private reflectionDimensions(width: number, height: number): [number, number] {
    const scale = Math.min(this.reflectionScale, this.reflectionMaxSize / Math.max(width, height));
    return [Math.max(1, Math.round(width * scale)), Math.max(1, Math.round(height * scale))];
  }

  setPalette(palette: WaterPalette): void {
    if (this.disposed) return;
    if (palette.shallow !== undefined) (this.uniforms.uShallow!.value as THREE.Color).set(palette.shallow);
    if (palette.deep !== undefined) (this.uniforms.uDeep!.value as THREE.Color).set(palette.deep);
    if (palette.sand !== undefined) (this.uniforms.uSand!.value as THREE.Color).set(palette.sand);
    if (palette.sky !== undefined) (this.uniforms.uSky!.value as THREE.Color).set(palette.sky);
    if (palette.foam !== undefined) (this.uniforms.uFoam!.value as THREE.Color).set(palette.foam);
    this.refreshMirror = true;
  }

  reset(): void {
    this.refreshMirror = true;
    this.uniforms.uTrailCount!.value = 0;
    this.uniforms.uRingCount!.value = 0;
    (this.uniforms.uWakeBound!.value as THREE.Vector4).set(1, 1, -1, -1);
    (this.uniforms.uRingBound!.value as THREE.Vector4).set(1, 1, -1, -1);
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.mesh.removeFromParent();
    if (this.reflector) {
      // Three r174 Reflector.dispose() disposes its renderTarget and material once.
      this.reflector.dispose();
    } else if (this.ownedMaterial) {
      this.ownedMaterial.dispose();
    }
    if (this.ownedGeometry) {
      this.ownedGeometry.dispose();
    }
  }
}
