import * as THREE from "three";
import { Reflector } from "three/addons/objects/Reflector.js";
import type { RenderCapabilityTier } from "./render-pipeline.js";
import { probeHalfFloatTargets } from "./half-float-targets.js";

export type WetRoadVec3Like = THREE.Vector3 | readonly [number, number, number];

export interface PlanarWetRoadMaps {
  readonly albedo?: THREE.Texture | null;
  readonly normal?: THREE.Texture | null;
  readonly roughness?: THREE.Texture | null;
}

export interface TextureLoaderLike {
  loadAsync(url: string): Promise<THREE.Texture>;
}

export interface WetRoadHeroState {
  readonly position?: WetRoadVec3Like;
  readonly forward?: WetRoadVec3Like;
  readonly right?: WetRoadVec3Like;
  readonly nitro?: number;
  readonly drift?: number;
  readonly braking?: number;
  readonly speed?: number;
  readonly underglowColor?: THREE.ColorRepresentation;
  readonly underglowIntensity?: number;
}

export interface PlanarWetRoadOptions {
  readonly width?: number;
  readonly length?: number;
  /** Optional curved/banked geometry. When provided, coplanarReflection defaults to false safely. */
  readonly geometry?: THREE.BufferGeometry;
  /** Supply the active renderer to enable HDR reflection targets when supported. */
  readonly renderer?: THREE.WebGLRenderer;
  readonly tier?: RenderCapabilityTier;
  /** Enable planar mirror Reflector on flat/coplanar road sections (desktop/balanced tiers only). */
  readonly coplanarReflection?: boolean;
  /** Project reflections over a lit road that already supplies the wet IBL fallback. */
  readonly reflectionOnly?: boolean;
  /** Three.js layer indices rendered by the planar reflection camera (default: [0]). */
  readonly reflectionLayers?: readonly number[];
  readonly maps?: PlanarWetRoadMaps;
  /** Optional PBR texture URLs loaded asynchronously over procedural fallbacks. */
  readonly albedoUrl?: string;
  readonly normalUrl?: string;
  readonly roughnessUrl?: string;
  readonly textureLoader?: TextureLoaderLike;
  readonly fogColor?: THREE.ColorRepresentation;
  readonly fogDensity?: number;
  readonly roadHalfWidth?: number;
  readonly lampSpacing?: number;
  /** 0 = straight avenue along Z, 1 = Route A S-curve boulevard. */
  readonly roadCurvature?: number;
  readonly snapToHero?: boolean;
  readonly snapGridMeters?: number;
  readonly underglowColor?: THREE.ColorRepresentation;
  readonly underglowIntensity?: number;
  readonly clipBias?: number;
  readonly maxAnisotropy?: number;
}

export interface PlanarWetRoadHandle {
  readonly group: THREE.Group;
  readonly reflector: Reflector | null;
  readonly fallbackMesh: THREE.Mesh;
  readonly uniforms: Record<string, THREE.IUniform>;
  isPlanarActive(): boolean;
  getTier(): RenderCapabilityTier;
  getReflectionResolution(): number;
  update(time: number, heroState?: WetRoadHeroState): void;
  setTier(tier: RenderCapabilityTier): void;
  setCoplanarReflection(enabled: boolean): void;
  dispose(): void;
}

interface TierReflectionSpec {
  readonly enabled: boolean;
  readonly resolution: number;
  readonly multisample: number;
}

const TIER_REFLECTION_SPECS: Readonly<Record<RenderCapabilityTier, TierReflectionSpec>> = {
  "high-desktop": { enabled: true, resolution: 1024, multisample: 4 },
  "balanced-laptop": { enabled: true, resolution: 512, multisample: 2 },
  "mobile-portrait": { enabled: false, resolution: 0, multisample: 0 },
  "low-capability": { enabled: false, resolution: 0, multisample: 0 },
};

const WET_ASPHALT_VERTEX_SHADER = /* glsl */ `
  uniform mat4 textureMatrix;
  varying vec4 vReflectUv;
  varying vec3 vWorldPos;
  varying vec3 vWorldNormal;

  #include <common>
  #include <logdepthbuf_pars_vertex>

  void main() {
    vReflectUv = textureMatrix * vec4(position, 1.0);
    vec4 worldPosition = modelMatrix * vec4(position, 1.0);
    vWorldPos = worldPosition.xyz;
    vWorldNormal = normalize(transpose(inverse(mat3(modelMatrix))) * normal);
    gl_Position = projectionMatrix * viewMatrix * worldPosition;
    #include <logdepthbuf_vertex>
  }
`;

const WET_ASPHALT_FRAGMENT_SHADER = /* glsl */ `
  uniform vec3 color;
  uniform sampler2D tDiffuse;
  uniform sampler2D tAsphaltDiff;
  uniform sampler2D tAsphaltNor;
  uniform sampler2D tAsphaltRough;
  uniform float uUsePlanarReflection;
  uniform float uTime;
  uniform vec3 uCarPos;
  uniform vec3 uCarForward;
  uniform vec3 uCarRight;
  uniform float uNitro;
  uniform float uDrift;
  uniform float uBraking;
  uniform float uSpeed;
  uniform vec3 uUnderglowColor;
  uniform float uUnderglowIntensity;
  uniform vec3 uFogColor;
  uniform float uFogDensity;
  uniform float uRoadHalfWidth;
  uniform float uLampSpacing;
  uniform float uRoadCurvature;

  varying vec4 vReflectUv;
  varying vec3 vWorldPos;
  varying vec3 vWorldNormal;

  #include <logdepthbuf_pars_fragment>

  const float K1 = 6.28318530718 / 640.0;
  const float K2 = 12.56637061436 / 640.0;

  float roadCenterX(float z) {
    return (18.0 * sin(z * K1) + 7.0 * cos(z * K2)) * uRoadCurvature;
  }

  float square(float x) { return x * x; }

  float hash21(vec2 p) {
    p = fract(p * vec2(123.34, 456.21));
    p += dot(p, p + 45.32);
    return fract(p.x * p.y);
  }

  float vnoise(vec2 p) {
    vec2 i = floor(p);
    vec2 f = fract(p);
    f = f * f * (3.0 - 2.0 * f);
    float a = hash21(i);
    float b = hash21(i + vec2(1.0, 0.0));
    float c = hash21(i + vec2(0.0, 1.0));
    float d = hash21(i + vec2(1.0, 1.0));
    return mix(mix(a, b, f.x), mix(c, d, f.x), f.y);
  }

  float fbm(vec2 p) {
    float v = 0.0;
    float a = 0.5;
    mat2 m = mat2(0.8, 0.6, -0.6, 0.8);
    for (int i = 0; i < 4; i++) {
      v += a * vnoise(p);
      p = m * p * 2.02 + vec2(17.1, 31.7);
      a *= 0.5;
    }
    return v;
  }

  vec3 rainRipples(vec2 uv, float t) {
    vec2 n = vec2(0.0);
    float ringSparkle = 0.0;
    for (int layer = 0; layer < 2; layer++) {
      float scale = layer == 0 ? 1.15 : 1.95;
      vec2 p = uv * scale + vec2(float(layer) * 19.3, float(layer) * 7.7);
      vec2 cell = floor(p);
      vec2 f = fract(p);
      float rnd = hash21(cell + float(layer) * 37.0);
      float phase = fract(t * (1.2 + rnd * 0.65) + rnd * 6.2831);
      vec2 center = vec2(hash21(cell + 1.3), hash21(cell + 5.7)) * 0.60 + 0.20;
      vec2 d = f - center;
      float dist = length(d);
      float radius = phase * 0.44;
      float env = exp(-square((dist - radius) * 34.0));
      float wave = sin((dist - radius) * 72.0);
      float fade = pow(max(1.0 - phase, 0.0001), 1.8) * smoothstep(0.0, 0.07, phase);
      n += normalize(d + 1e-4) * env * wave * fade * (layer == 0 ? 0.052 : 0.036);
      ringSparkle += env * fade * (layer == 0 ? 0.22 : 0.14);
    }
    return vec3(n, ringSparkle);
  }

  // Fallback IBL + neon-skyline specular approximation for curved/banked roads & mobile tier
  vec3 sampleProceduralCityIbl(vec3 reflDir, float puddle) {
    float horizon = exp(-abs(reflDir.y) * mix(3.2, 6.5, puddle));
    float az = atan(reflDir.x, -reflDir.z);
    float towerBands = smoothstep(0.35, 0.85, sin(az * 14.0) * 0.5 + 0.5);
    float magentaBands = smoothstep(0.45, 0.90, cos(az * 9.0 + 1.4) * 0.5 + 0.5);
    vec3 sky = mix(vec3(0.03, 0.06, 0.14), vec3(0.08, 0.18, 0.34), clamp(reflDir.y * 1.4 + 0.2, 0.0, 1.0));
    vec3 neon = vec3(0.14, 0.72, 1.10) * towerBands * horizon * 0.85
              + vec3(1.05, 0.18, 0.62) * magentaBands * horizon * 0.62;
    return sky + neon * mix(0.45, 1.15, puddle);
  }

  void main() {
    #include <logdepthbuf_fragment>

    float rx = roadCenterX(vWorldPos.z);
    float lateral = vWorldPos.x - rx;
    float absLat = abs(lateral);
    float hw = max(uRoadHalfWidth, 2.0);
    float isRoad = 1.0 - smoothstep(hw - 0.25, hw + 0.05, absLat);
    float isSidewalk = smoothstep(hw - 0.25, hw + 0.05, absLat) * (1.0 - smoothstep(hw + 3.8, hw + 4.4, absLat));
    float viewDist = length(cameraPosition - vWorldPos);

    // Multi-scale PBR asphalt aggregate sampling
    vec2 uvFine = vec2(lateral, vWorldPos.z) * 0.52;
    vec2 uvMicro = vec2(lateral * 1.18 + vWorldPos.z * 0.14, vWorldPos.z * 1.18 - lateral * 0.14);
    vec2 uvMacro = vec2(lateral * 0.095 + vWorldPos.z * 0.02, vWorldPos.z * 0.095 - lateral * 0.02);

    vec3 diffFine = texture2D(tAsphaltDiff, uvFine).rgb;
    vec3 diffMacro = texture2D(tAsphaltDiff, uvMacro).rgb;
    vec3 asphaltAlbedo = mix(diffFine, diffMacro, 0.28);

    vec3 norFine = texture2D(tAsphaltNor, uvFine).xyz * 2.0 - 1.0;
    vec3 norMicro = texture2D(tAsphaltNor, uvMicro).xyz * 2.0 - 1.0;
    float closeWeight = 1.0 - smoothstep(4.0, 24.0, viewDist);
    vec2 microNor = mix(norFine.xy, norFine.xy * 0.55 + norMicro.xy * 0.45, closeWeight);
    float roughMap = mix(texture2D(tAsphaltRough, uvFine).r, texture2D(tAsphaltRough, uvMacro).r, 0.25);

    // High-contrast multi-octave puddle mask (gritty damp tire tracks vs glassy standing puddles)
    float pNoise = fbm(vec2(lateral * 0.17, vWorldPos.z * 0.068));
    float pDetail = vnoise(vec2(lateral * 0.52, vWorldPos.z * 0.24)) * 0.16;
    float wheelRutPool = exp(-square((absLat - hw * 0.45) * 0.72)) * 0.15
                       + exp(-square((absLat - hw * 0.82) * 0.85)) * 0.24
                       + exp(-square((absLat - 0.6) * 0.80)) * 0.14;
    float puddleRaw = pNoise + pDetail + wheelRutPool - roughMap * 0.24;
    float puddle = smoothstep(0.49, 0.61, puddleRaw);
    float plazaPuddle = smoothstep(0.50, 0.64, pNoise + pDetail);
    puddle = mix(plazaPuddle * 0.82, puddle, isRoad);

    float surfaceRough = mix(0.72 + roughMap * 0.16, 0.04, puddle);
    float wetness = mix(0.28, 1.0, puddle);

    // Raindrop splash ripples in standing puddles
    vec3 rip = rainRipples(vWorldPos.xz * 1.15, uTime);
    float puddleFade = smoothstep(0.35, 0.85, puddle) * (1.0 - smoothstep(16.0, 62.0, viewDist));
    vec2 rippleNor = rip.xy * puddleFade;
    float rippleRing = rip.z * puddleFade;

    float grainStrength = mix(0.46, 0.025, puddle) * mix(0.65, 1.0, isRoad);
    vec3 baseUp = normalize(vWorldNormal + vec3(0.0, 1e-4, 0.0));
    vec3 N = normalize(baseUp + vec3(microNor.x * grainStrength + rippleNor.x, 0.0, microNor.y * grainStrength + rippleNor.y));
    vec3 V = normalize(cameraPosition - vWorldPos + vec3(1e-5));
    float NdotV = clamp(dot(N, V), 0.02, 1.0);

    // Wet asphalt albedo + worn painted lane markings
    vec3 baseAlbedo = asphaltAlbedo * mix(0.54, 0.17, wetness) * color;
    if (isRoad > 0.01) {
      float c1 = 1.0 - smoothstep(0.06, 0.11, abs(lateral - 0.18));
      float c2 = 1.0 - smoothstep(0.06, 0.11, abs(lateral + 0.18));
      float centerLine = clamp(c1 + c2, 0.0, 1.0);

      float dashPattern = smoothstep(0.44, 0.49, fract(vWorldPos.z * 0.075))
                        * (1.0 - smoothstep(0.92, 0.97, fract(vWorldPos.z * 0.075)));
      float lane1 = (1.0 - smoothstep(0.055, 0.105, abs(absLat - hw * 0.34))) * dashPattern;
      float lane2 = (1.0 - smoothstep(0.055, 0.105, abs(absLat - hw * 0.68))) * dashPattern;
      float edgeLine = 1.0 - smoothstep(0.08, 0.14, abs(absLat - (hw - 0.75)));

      float paintWear = smoothstep(0.16, 0.62, asphaltAlbedo.r + 0.34) * mix(0.90, 0.32, puddle);
      baseAlbedo = mix(baseAlbedo, vec3(0.90, 0.56, 0.07) * paintWear, centerLine * isRoad * 0.88);
      baseAlbedo = mix(baseAlbedo, vec3(0.78, 0.84, 0.92) * paintWear, clamp(lane1 + lane2, 0.0, 1.0) * isRoad * 0.80);
      baseAlbedo = mix(baseAlbedo, vec3(0.84, 0.89, 0.96) * paintWear, edgeLine * isRoad * 0.82);
    }

    if (isSidewalk > 0.01) {
      float slab = smoothstep(0.02, 0.05, abs(fract(vWorldPos.z * 0.25) - 0.5))
                 * smoothstep(0.02, 0.05, abs(fract(absLat * 0.45) - 0.5));
      vec3 concreteCol = vec3(0.070, 0.082, 0.110) * (0.78 + 0.22 * slab) * mix(0.78, 0.36, puddle);
      baseAlbedo = mix(baseAlbedo, concreteCol, isSidewalk);
    } else if (isRoad < 0.01) {
      baseAlbedo *= 0.40;
    }

    // Coplanar planar mirror reflection with vertical anisotropic streak blur, OR curved/mobile IBL fallback
    vec3 refl;
    if (uUsePlanarReflection > 0.5) {
      vec2 projUv = vReflectUv.xy / max(vReflectUv.w, 0.0001);
      float invDist = clamp(12.0 / max(vReflectUv.w, 2.0), 0.16, 1.25);
      vec2 distort = vec2(N.x, N.z) * mix(0.105, 0.012, puddle) * invDist;
      vec2 uvRef = clamp(projUv + distort, vec2(0.002), vec2(0.998));

      float blurScale = mix(0.022, 0.0008, puddle) * (0.65 + 0.65 * roughMap);
      refl = texture2D(tDiffuse, uvRef).rgb * 0.36;
      refl += texture2D(tDiffuse, clamp(uvRef + vec2(0.0, blurScale * 1.5), 0.002, 0.998)).rgb * 0.20;
      refl += texture2D(tDiffuse, clamp(uvRef - vec2(0.0, blurScale * 1.5), 0.002, 0.998)).rgb * 0.20;
      refl += texture2D(tDiffuse, clamp(uvRef + vec2(blurScale * 0.48, blurScale * 3.0), 0.002, 0.998)).rgb * 0.12;
      refl += texture2D(tDiffuse, clamp(uvRef - vec2(blurScale * 0.48, blurScale * 3.0), 0.002, 0.998)).rgb * 0.12;
      refl = clamp(refl, vec3(0.0), vec3(4.0));
      refl *= mix(vec3(0.68, 0.76, 0.90), vec3(0.96, 0.99, 1.04), puddle);
    } else {
      vec3 reflDir = reflect(-V, N);
      refl = sampleProceduralCityIbl(reflDir, puddle);
    }

    vec3 rippleGlint = vec3(0.55, 0.78, 1.05) * rippleRing * (0.28 + 0.45 * length(refl) * 0.35);

    // Roughness-driven Schlick Fresnel
    float f0 = mix(0.04, 0.32, puddle);
    float fresnel = f0 + (1.0 - f0) * pow(max(1.0 - NdotV, 0.0001), mix(4.8, 3.2, puddle));
    float reflStrength = clamp(fresnel * mix(0.32, 1.06, puddle), 0.03, 0.95);

    #ifdef PRESSMAKE_REFLECTION_ONLY
      float reflectionFade = exp(-square(viewDist * uFogDensity));
      gl_FragColor = vec4(refl + rippleGlint, min(reflStrength, 0.65) * reflectionFade);
      #include <tonemapping_fragment>
      #include <colorspace_fragment>
      return;
    #endif

    // Analytical dynamic local light pools
    vec2 relCar = vWorldPos.xz - uCarPos.xz;
    float localFwd = dot(relCar, uCarForward.xz);
    float localRight = dot(relCar, uCarRight.xz);
    vec3 dynamicLight = vec3(0.0);

    // 1. Dual Car Headlights
    if (localFwd > 0.6 && localFwd < 62.0) {
      float beamDist = localFwd - 1.6;
      float spread = 0.28 + max(beamDist, 0.0) * 0.145;
      float beamL = exp(-square((localRight + 0.72) / spread));
      float beamR = exp(-square((localRight - 0.72) / spread));
      float cone = clamp(beamL + beamR, 0.0, 1.35);
      float atten = smoothstep(0.6, 2.5, localFwd) * exp(-max(beamDist, 0.0) * 0.045);
      vec3 hlDir = normalize(vec3(uCarPos.x - vWorldPos.x, 0.75, uCarPos.z - vWorldPos.z));
      vec3 H = normalize(hlDir + V);
      float specPow = mix(16.0, 110.0, 1.0 - surfaceRough);
      float spec = pow(max(dot(N, H), 0.0001), specPow) * mix(0.35, 1.25, puddle);
      dynamicLight += vec3(0.84, 0.93, 1.05) * cone * atten * (0.34 + spec * 0.80);
    }

    // 2. Crimson LED Taillights
    {
      float tailFwd = -localFwd - 1.85;
      float tailSpread = 0.80 + max(tailFwd, 0.0) * 0.30;
      float tailPool = exp(-square(localRight / tailSpread)) * smoothstep(-0.6, 0.4, tailFwd) * exp(-max(tailFwd, 0.0) * 0.24);
      float tailBoost = 1.0 + uBraking * 0.7 + uDrift * 0.35;
      vec3 tailDir = normalize(vec3((uCarPos.x - uCarForward.x * 2.1) - vWorldPos.x, 0.8, (uCarPos.z - uCarForward.z * 2.1) - vWorldPos.z));
      float tailSpec = pow(max(dot(N, normalize(tailDir + V)), 0.0001), mix(14.0, 75.0, puddle));
      dynamicLight += vec3(1.25, 0.06, 0.15) * tailPool * tailBoost * (0.45 + tailSpec * 1.05);
    }

    // 3. Focused Cobalt-Cyan & Magenta Nitro Specular
    if (uNitro > 0.01) {
      float jetFwd = -localFwd - 2.05;
      float jetMask = exp(-square(localRight / 0.85)) * smoothstep(-0.4, 0.5, jetFwd) * exp(-max(jetFwd, 0.0) * 0.32);
      vec3 nitroCol = mix(vec3(0.05, 0.68, 1.35), vec3(0.95, 0.12, 0.58), clamp(abs(localRight) * 0.9, 0.0, 1.0));
      dynamicLight += nitroCol * jetMask * 0.58 * uNitro;
    }

    // 4. Periodic Overhead Streetlamp Light Pools
    {
      float spacing = max(uLampSpacing, 8.0);
      float lampZ = floor(vWorldPos.z / spacing + 0.5) * spacing;
      float lampSide = lateral >= 0.0 ? 1.0 : -1.0;
      float lampX = roadCenterX(lampZ) + lampSide * (hw * 0.76);
      vec3 lampPos = vec3(lampX, 8.9, lampZ);
      vec3 toLamp = lampPos - vWorldPos;
      float d2 = dot(toLamp, toLamp);
      float atten = 1.0 / (1.0 + d2 * 0.0085);
      vec3 L = normalize(toLamp);
      float diff = max(dot(N, L), 0.0);
      float spec = pow(max(dot(N, normalize(L + V)), 0.0001), mix(18.0, 115.0, puddle));
      float lampIndex = floor(lampZ / spacing + 0.5);
      float isMagenta = step(0.5, fract(lampIndex * 0.5));
      vec3 lampCol = mix(vec3(0.28, 0.76, 1.15), vec3(0.96, 0.36, 0.72), isMagenta * 0.42);
      dynamicLight += lampCol * atten * (diff * 0.28 + spec * mix(0.32, 1.45, puddle));
    }

    // 5. Feathered Car Underglow Ring + Pitch-Black Chassis & 4-Tire Contact AO
    vec2 boxDist = abs(vec2(localRight, localFwd)) - vec2(0.88, 2.06);
    float sdf = length(max(boxDist, 0.0)) + min(max(boxDist.x, boxDist.y), 0.0);
    if (uUnderglowIntensity > 0.001) {
      float halo = exp(-max(sdf, 0.0) * 1.45) * smoothstep(-0.32, 0.28, sdf);
      dynamicLight += uUnderglowColor * halo * uUnderglowIntensity * mix(0.55, 1.25, puddle);
    }

    vec3 ambient = baseAlbedo * vec3(0.11, 0.16, 0.26);
    vec3 surface = ambient + baseAlbedo * dynamicLight * 1.15 + dynamicLight * mix(0.10, 0.40, puddle);
    vec3 finalCol = mix(surface, refl, reflStrength) + refl * puddle * 0.08 + rippleGlint;

    {
      float chassisAO = smoothstep(-0.22, 0.76, sdf);
      float dFL = length((vec2(localRight, localFwd) - vec2(-0.84, 1.16)) * vec2(1.8, 1.2));
      float dFR = length((vec2(localRight, localFwd) - vec2(0.83, 1.16)) * vec2(1.8, 1.2));
      float dRL = length((vec2(localRight, localFwd) - vec2(-0.82, -1.50)) * vec2(1.7, 1.15));
      float dRR = length((vec2(localRight, localFwd) - vec2(0.82, -1.50)) * vec2(1.7, 1.15));
      float tireAO = min(
        min(smoothstep(0.28, 0.85, dFL), smoothstep(0.28, 0.85, dFR)),
        min(smoothstep(0.28, 0.85, dRL), smoothstep(0.28, 0.85, dRR))
      );
      float totalAO = min(chassisAO, tireAO);
      finalCol *= mix(0.03, 1.0, totalAO);
    }

    float fogFactor = 1.0 - exp(-square(viewDist * uFogDensity));
    finalCol = mix(finalCol, uFogColor, clamp(fogFactor, 0.0, 1.0));

    gl_FragColor = vec4(finalCol, 1.0);

    #include <tonemapping_fragment>
    #include <colorspace_fragment>
  }
`;

function hash2d(x: number, y: number): number {
  const s = Math.sin(x * 127.1 + y * 311.7) * 43758.5453123;
  return s - Math.floor(s);
}

function createProceduralAsphaltTextures(maxAnisotropy: number): {
  albedo: THREE.DataTexture;
  normal: THREE.DataTexture;
  roughness: THREE.DataTexture;
} {
  const size = 64;
  const albedoData = new Uint8Array(size * size * 4);
  const normalData = new Uint8Array(size * size * 4);
  const roughData = new Uint8Array(size * size * 4);
  const heights = new Float32Array(size * size);

  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const fine = hash2d(x, y);
      const med = hash2d(Math.floor(x / 2), Math.floor(y / 2));
      const h = fine * 0.62 + med * 0.38;
      heights[y * size + x] = h;

      const idx = (y * size + x) * 4;
      const base = Math.floor(42 + h * 36);
      albedoData[idx] = base;
      albedoData[idx + 1] = Math.min(255, base + 3);
      albedoData[idx + 2] = Math.min(255, base + 9);
      albedoData[idx + 3] = 255;

      const rVal = Math.floor(148 + (1 - h) * 85);
      roughData[idx] = rVal;
      roughData[idx + 1] = rVal;
      roughData[idx + 2] = rVal;
      roughData[idx + 3] = 255;
    }
  }

  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const xm = (x - 1 + size) % size;
      const xp = (x + 1) % size;
      const ym = (y - 1 + size) % size;
      const yp = (y + 1) % size;
      const dx = ((heights[y * size + xp] ?? 0.5) - (heights[y * size + xm] ?? 0.5)) * 2.2;
      const dy = ((heights[yp * size + x] ?? 0.5) - (heights[ym * size + x] ?? 0.5)) * 2.2;
      const len = Math.hypot(-dx, -dy, 1.0) || 1;
      const idx = (y * size + x) * 4;
      normalData[idx] = Math.floor(((-dx / len) * 0.5 + 0.5) * 255);
      normalData[idx + 1] = Math.floor(((-dy / len) * 0.5 + 0.5) * 255);
      normalData[idx + 2] = Math.floor(((1.0 / len) * 0.5 + 0.5) * 255);
      normalData[idx + 3] = 255;
    }
  }

  const setup = (data: Uint8Array, colorSpace: THREE.ColorSpace): THREE.DataTexture => {
    const tex = new THREE.DataTexture(data, size, size, THREE.RGBAFormat, THREE.UnsignedByteType);
    tex.colorSpace = colorSpace;
    tex.wrapS = THREE.RepeatWrapping;
    tex.wrapT = THREE.RepeatWrapping;
    tex.magFilter = THREE.LinearFilter;
    tex.minFilter = THREE.LinearMipmapLinearFilter;
    tex.generateMipmaps = true;
    tex.anisotropy = maxAnisotropy;
    tex.needsUpdate = true;
    return tex;
  };

  return {
    albedo: setup(albedoData, THREE.SRGBColorSpace),
    normal: setup(normalData, THREE.NoColorSpace),
    roughness: setup(roughData, THREE.NoColorSpace),
  };
}

function copyVec3Like(target: THREE.Vector3, source: WetRoadVec3Like): void {
  if (source instanceof THREE.Vector3) {
    target.copy(source);
  } else {
    target.set(source[0], source[1], source[2]);
  }
}

function findReflectorPlane(geometry: THREE.BufferGeometry) {
  const positions = geometry.getAttribute("position");
  if (!positions || positions.itemSize < 3 || positions.count < 3) return null;
  const bounds = new THREE.Box3();
  const origin = new THREE.Vector3();
  const vertex = new THREE.Vector3();
  for (let i = 0; i < positions.count; i++) {
    vertex.fromBufferAttribute(positions, i);
    if (![vertex.x, vertex.y, vertex.z].every(Number.isFinite)) return null;
    bounds.expandByPoint(vertex);
  }
  const extent = bounds.getSize(new THREE.Vector3()).length();
  if (!Number.isFinite(extent) || extent <= 0) return null;
  const tolerance = Math.max(1e-6, extent * 1e-6);
  const normal = new THREE.Vector3();
  const u = new THREE.Vector3();
  const v = new THREE.Vector3();
  const index = geometry.getIndex();
  const vertexIndex = (i: number) => index ? index.getX(i) : i;
  let found = false;
  for (let i = 0; i + 2 < (index?.count ?? positions.count); i += 3) {
    const ids = [vertexIndex(i), vertexIndex(i + 1), vertexIndex(i + 2)];
    if (ids.some(id => !Number.isInteger(id) || id < 0 || id >= positions.count)) return null;
    origin.fromBufferAttribute(positions, ids[0]!);
    u.fromBufferAttribute(positions, ids[1]!).sub(origin);
    v.fromBufferAttribute(positions, ids[2]!).sub(origin);
    normal.crossVectors(u, v);
    if (normal.lengthSq() > 1e-12 * u.lengthSq() * v.lengthSq()) {
      found = true;
      break;
    }
  }
  if (!found) return null;
  normal.normalize();
  for (let i = 0; i < positions.count; i++) {
    if (Math.abs(vertex.fromBufferAttribute(positions, i).sub(origin).dot(normal)) > tolerance) return null;
  }
  const rotation = new THREE.Quaternion().setFromUnitVectors(new THREE.Vector3(0, 0, 1), normal);
  return { origin, rotation };
}

export function isCoplanarWetRoadGeometry(geometry: THREE.BufferGeometry): boolean {
  return findReflectorPlane(geometry) !== null;
}

/**
 * Route A planar wet-asphalt road with PBR micro-aggregate, multi-octave puddles, raindrop ripples,
 * anisotropic streak reflection blur, lane markings, feathered underglow, and contact AO.
 * Coplanar-safe: uses a cull-masked 512–1024px Reflector on flat/coplanar desktop/balanced tiers,
 * and seamlessly falls back to IBL + analytical light pools on curved/banked roads & mobile/low tiers.
 */
export function createPlanarWetRoad(opts?: PlanarWetRoadOptions): PlanarWetRoadHandle {
  const customGeometry = opts?.geometry ?? null;
  const width = Math.max(4, opts?.width ?? 260);
  const length = Math.max(4, opts?.length ?? 720);
  const roadGeometry = customGeometry ?? new THREE.PlaneGeometry(width, length, 1, 1);
  const ownsGeometry = customGeometry === null;
  let plane: { origin: THREE.Vector3; rotation: THREE.Quaternion; geometry: THREE.BufferGeometry } | null | undefined;
  const hdr = opts?.renderer ? probeHalfFloatTargets(opts.renderer, 4) : undefined;
  const targetType = hdr?.supported ? THREE.HalfFloatType : THREE.UnsignedByteType;

  const reflectionLayers = opts?.reflectionLayers ?? [0];
  const clipBias = opts?.clipBias ?? 0.004;
  const snapToHero = opts?.snapToHero ?? !customGeometry;
  const snapGrid = Math.max(1, opts?.snapGridMeters ?? 20);
  const maxAniso = Math.max(1, Math.min(16, opts?.maxAnisotropy ?? 8));

  const ownedTextures: THREE.Texture[] = [];
  const needsFallback = !opts?.maps?.albedo || !opts?.maps?.normal || !opts?.maps?.roughness;
  const fallbackPack = needsFallback ? createProceduralAsphaltTextures(maxAniso) : null;

  const albedoTex = opts?.maps?.albedo ?? fallbackPack!.albedo;
  const normalTex = opts?.maps?.normal ?? fallbackPack!.normal;
  const roughTex = opts?.maps?.roughness ?? fallbackPack!.roughness;

  if (fallbackPack) {
    if (opts?.maps?.albedo) fallbackPack.albedo.dispose();
    else ownedTextures.push(fallbackPack.albedo);
    if (opts?.maps?.normal) fallbackPack.normal.dispose();
    else ownedTextures.push(fallbackPack.normal);
    if (opts?.maps?.roughness) fallbackPack.roughness.dispose();
    else ownedTextures.push(fallbackPack.roughness);
  }

  const sharedUniforms: Record<string, THREE.IUniform> = {
    color: { value: new THREE.Color(0xffffff) },
    tDiffuse: { value: null },
    textureMatrix: { value: new THREE.Matrix4() },
    tAsphaltDiff: { value: albedoTex },
    tAsphaltNor: { value: normalTex },
    tAsphaltRough: { value: roughTex },
    uUsePlanarReflection: { value: 0.0 },
    uTime: { value: 0 },
    uCarPos: { value: new THREE.Vector3(0, 0, 0) },
    uCarForward: { value: new THREE.Vector3(0, 0, -1) },
    uCarRight: { value: new THREE.Vector3(1, 0, 0) },
    uNitro: { value: 0 },
    uDrift: { value: 0 },
    uBraking: { value: 0 },
    uSpeed: { value: 0 },
    uUnderglowColor: { value: new THREE.Color(opts?.underglowColor ?? 0x00e5ff) },
    uUnderglowIntensity: { value: opts?.underglowIntensity ?? 0.45 },
    uFogColor: { value: new THREE.Color(opts?.fogColor ?? 0x06101e) },
    uFogDensity: { value: opts?.fogDensity ?? 0.0054 },
    uRoadHalfWidth: { value: opts?.roadHalfWidth ?? 11.4 },
    uLampSpacing: { value: opts?.lampSpacing ?? 34.0 },
    uRoadCurvature: { value: opts?.roadCurvature ?? 0.0 },
  };

  const group = new THREE.Group();
  group.name = "PressMakePlanarWetRoad";

  // Fallback non-planar mesh (used on curved/banked sections & mobile/low-capability tiers)
  const fallbackMaterial = new THREE.ShaderMaterial({
    name: "PressMakeWetAsphaltFallback",
    uniforms: {
      ...sharedUniforms,
      uUsePlanarReflection: { value: 0.0 },
    },
    vertexShader: WET_ASPHALT_VERTEX_SHADER,
    fragmentShader: WET_ASPHALT_FRAGMENT_SHADER,
  });

  const fallbackMesh = new THREE.Mesh(roadGeometry, fallbackMaterial);
  fallbackMesh.name = "WetAsphaltFallbackSurface";
  if (!customGeometry) {
    fallbackMesh.rotation.x = -Math.PI / 2;
  }
  fallbackMesh.frustumCulled = false;
  group.add(fallbackMesh);

  let tier: RenderCapabilityTier = opts?.tier ?? "high-desktop";
  let coplanarEnabled = opts?.coplanarReflection ?? !customGeometry;
  let reflector: Reflector | null = null;
  let reflectorResolution = 0;
  let reflectorMultisample = 0;
  let disposed = false;

  const disposeReflector = (): void => {
    if (!reflector) return;
    reflector.removeFromParent();
    try {
      reflector.dispose();
    } catch {
      // Ignore cleanup errors on partial mocks
    }
    reflector = null;
    reflectorResolution = 0;
    reflectorMultisample = 0;
  };

  const syncReflectorState = (): void => {
    if (disposed) return;
    const spec = TIER_REFLECTION_SPECS[tier];
    if (customGeometry && coplanarEnabled && spec.enabled && plane === undefined) {
      const pose = findReflectorPlane(customGeometry);
      const toPlane = pose && new THREE.Matrix4().compose(pose.origin, pose.rotation, new THREE.Vector3(1, 1, 1)).invert();
      plane = pose && toPlane ? { ...pose, geometry: customGeometry.clone().applyMatrix4(toPlane) } : null;
    }
    const shouldUsePlanar = coplanarEnabled && spec.enabled && (!customGeometry || !!plane);
    const multisample = hdr?.samples.find(count => count <= spec.multisample) ?? 0;

    if (!shouldUsePlanar) {
      disposeReflector();
      fallbackMesh.visible = !opts?.reflectionOnly;
      sharedUniforms.uUsePlanarReflection!.value = 0.0;
      return;
    }

    // Reuse existing reflector if resolution & multisample already match
    if (reflector && reflectorResolution === spec.resolution && reflectorMultisample === multisample) {
      reflector.visible = true;
      fallbackMesh.visible = false;
      sharedUniforms.uUsePlanarReflection!.value = 1.0;
      return;
    }

    // Rebuild reflector cleanly for new resolution / multisample count
    disposeReflector();

    const refShader = {
      name: "PressMakePlanarWetAsphaltReflector",
      uniforms: sharedUniforms,
      vertexShader: WET_ASPHALT_VERTEX_SHADER,
      fragmentShader: WET_ASPHALT_FRAGMENT_SHADER,
    };

    const nextReflector = new Reflector(plane?.geometry ?? roadGeometry, {
      clipBias,
      textureWidth: spec.resolution,
      textureHeight: spec.resolution,
      color: 0xffffff,
      multisample,
      shader: refShader,
    });
    nextReflector.name = "WetAsphaltPlanarReflector";
    // Reflector allocates its GL storage on first render, after this format is selected.
    nextReflector.getRenderTarget().texture.type = targetType;
    nextReflector.quaternion.copy(fallbackMesh.quaternion);
    if (plane) nextReflector.quaternion.multiply(plane.rotation);
    const offset = plane?.origin.clone().applyQuaternion(fallbackMesh.quaternion);
    nextReflector.position.copy(fallbackMesh.position);
    if (offset) nextReflector.position.add(offset);
    nextReflector.frustumCulled = false;

    // Cull-mask reflection camera strictly to requested layers (skipping particles/VFX/HUD)
    nextReflector.camera.layers.disableAll();
    for (const layer of reflectionLayers) {
      const clamped = Math.max(0, Math.min(31, Math.floor(layer)));
      nextReflector.camera.layers.enable(clamped);
    }

    // Re-bind shared live uniform references (Reflector clones uniforms in constructor)
    const reflectionMaterial = nextReflector.material as THREE.ShaderMaterial;
    if (opts?.reflectionOnly) {
      reflectionMaterial.defines.PRESSMAKE_REFLECTION_ONLY = 1;
      reflectionMaterial.transparent = true;
      reflectionMaterial.depthWrite = false;
      reflectionMaterial.polygonOffset = true;
      reflectionMaterial.polygonOffsetFactor = -1;
      reflectionMaterial.polygonOffsetUnits = -1;
    }
    const refUniforms = reflectionMaterial.uniforms;
    for (const key of Object.keys(sharedUniforms)) {
      if (key === "tDiffuse" || key === "textureMatrix" || key === "color") continue;
      refUniforms[key] = sharedUniforms[key]!;
    }
    refUniforms.uUsePlanarReflection = { value: 1.0 };

    reflector = nextReflector;
    reflectorResolution = spec.resolution;
    reflectorMultisample = multisample;
    fallbackMesh.visible = false;
    sharedUniforms.uUsePlanarReflection!.value = 1.0;
    group.add(nextReflector);
  };

  syncReflectorState();

  // Optional async PBR texture URL loading (upgrades procedural fallbacks seamlessly without blocking boot)
  const loadPbrUrl = (
    url: string | undefined,
    uniformKey: "tAsphaltDiff" | "tAsphaltNor" | "tAsphaltRough",
    colorSpace: THREE.ColorSpace,
    alreadySupplied: boolean,
  ): void => {
    if (!url || !url.trim() || alreadySupplied) return;
    const loader: TextureLoaderLike = opts?.textureLoader ?? new THREE.TextureLoader();
    void loader
      .loadAsync(url.trim())
      .then((tex) => {
        if (disposed) {
          tex.dispose();
          return;
        }
        tex.colorSpace = colorSpace;
        tex.wrapS = THREE.RepeatWrapping;
        tex.wrapT = THREE.RepeatWrapping;
        tex.anisotropy = maxAniso;
        tex.needsUpdate = true;
        sharedUniforms[uniformKey]!.value = tex;
        ownedTextures.push(tex);
      })
      .catch(() => {
        // Keep crisp procedural fallback textures if offline or headless
      });
  };

  loadPbrUrl(opts?.albedoUrl, "tAsphaltDiff", THREE.SRGBColorSpace, Boolean(opts?.maps?.albedo));
  loadPbrUrl(opts?.normalUrl, "tAsphaltNor", THREE.NoColorSpace, Boolean(opts?.maps?.normal));
  loadPbrUrl(opts?.roughnessUrl, "tAsphaltRough", THREE.NoColorSpace, Boolean(opts?.maps?.roughness));

  return {
    group,
    get reflector() {
      return reflector;
    },
    fallbackMesh,
    uniforms: sharedUniforms,
    isPlanarActive(): boolean {
      return !disposed && reflector !== null && reflector.visible;
    },
    getTier(): RenderCapabilityTier {
      return tier;
    },
    getReflectionResolution(): number {
      return !disposed && reflector !== null ? reflectorResolution : 0;
    },
    update(time: number, heroState?: WetRoadHeroState): void {
      if (disposed) return;
      if (Number.isFinite(time)) {
        sharedUniforms.uTime!.value = time;
      }
      if (heroState) {
        const carPos = sharedUniforms.uCarPos!.value as THREE.Vector3;
        if (heroState.position) {
          copyVec3Like(carPos, heroState.position);
          if (snapToHero) {
            const snapX = Math.round(carPos.x / snapGrid) * snapGrid;
            const snapZ = Math.round(carPos.z / snapGrid) * snapGrid;
            if (reflector) {
              reflector.position.x += snapX - fallbackMesh.position.x;
              reflector.position.z += snapZ - fallbackMesh.position.z;
            }
            fallbackMesh.position.x = snapX;
            fallbackMesh.position.z = snapZ;
          }
        }
        if (heroState.forward) {
          const fwd = sharedUniforms.uCarForward!.value as THREE.Vector3;
          copyVec3Like(fwd, heroState.forward);
          if (fwd.lengthSq() > 1e-8) fwd.normalize();
        }
        if (heroState.right) {
          const right = sharedUniforms.uCarRight!.value as THREE.Vector3;
          copyVec3Like(right, heroState.right);
          if (right.lengthSq() > 1e-8) right.normalize();
        }
        if (typeof heroState.nitro === "number" && Number.isFinite(heroState.nitro)) {
          sharedUniforms.uNitro!.value = Math.max(0, Math.min(1, heroState.nitro));
        }
        if (typeof heroState.drift === "number" && Number.isFinite(heroState.drift)) {
          sharedUniforms.uDrift!.value = Math.max(0, Math.min(1, heroState.drift));
        }
        if (typeof heroState.braking === "number" && Number.isFinite(heroState.braking)) {
          sharedUniforms.uBraking!.value = Math.max(0, Math.min(1, heroState.braking));
        }
        if (typeof heroState.speed === "number" && Number.isFinite(heroState.speed)) {
          sharedUniforms.uSpeed!.value = Math.max(0, heroState.speed);
        }
        if (heroState.underglowColor !== undefined) {
          (sharedUniforms.uUnderglowColor!.value as THREE.Color).set(heroState.underglowColor);
        }
        if (
          typeof heroState.underglowIntensity === "number" &&
          Number.isFinite(heroState.underglowIntensity)
        ) {
          sharedUniforms.uUnderglowIntensity!.value = Math.max(0, heroState.underglowIntensity);
        }
      }
    },
    setTier(nextTier: RenderCapabilityTier): void {
      if (disposed) return;
      tier = nextTier;
      syncReflectorState();
    },
    setCoplanarReflection(enabled: boolean): void {
      if (disposed) return;
      coplanarEnabled = Boolean(enabled);
      syncReflectorState();
    },
    dispose(): void {
      if (disposed) return;
      disposed = true;
      disposeReflector();
      fallbackMesh.removeFromParent();
      fallbackMaterial.dispose();
      plane?.geometry.dispose();
      if (ownsGeometry) {
        roadGeometry.dispose();
      }
      for (const tex of ownedTextures) {
        tex.dispose();
      }
      ownedTextures.length = 0;
      group.removeFromParent();
    },
  };
}
