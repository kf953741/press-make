import * as THREE from "three";
import { Reflector } from "three/addons/objects/Reflector.js";
import type { CelLightingController, Vec3Like } from "./cel-material.js";
import type { ContactBus, ContactEvent } from "./contact-bus.js";
import { probeHalfFloatTargets } from "./half-float-targets.js";
import type { RenderCapabilityTier } from "./render-pipeline.js";

export const MAX_MIRROR_WATER_RIPPLES = 16;

export interface MirrorWaterRippleOptions {
  /** Maximum expanding radius in world units (default 4.5). */
  readonly radius?: number;
  /** Ripple crest strength & ray-bend intensity (default 0.85). */
  readonly strength?: number;
  /** Ripple lifetime in seconds before expiring cleanly (default 2.4). */
  readonly duration?: number;
}

export interface MirrorWaterSurfaceOptions {
  readonly width?: number;
  readonly length?: number;
  /** Optional elevation Y of the mirror water plane (default 0). */
  readonly y?: number;
  readonly renderer?: THREE.WebGLRenderer;
  readonly tier?: RenderCapabilityTier;
  /** Optional ContactBus to automatically spawn ripples on land/carve/boost/hazard contacts. */
  readonly bus?: ContactBus | null;
  /** Optional scene CelLightingController to synchronize sun direction & fog hues. */
  readonly lighting?: CelLightingController;
  /** Enable real-time planar Reflector on desktop/balanced tiers (default true). */
  readonly planarReflection?: boolean;
  /** Three.js layer indices rendered into the planar reflection camera (default [0]). */
  readonly reflectionLayers?: readonly number[];
  readonly clipBias?: number;
  readonly shallowColor?: THREE.ColorRepresentation;
  readonly deepColor?: THREE.ColorRepresentation;
  readonly skyReflectColor?: THREE.ColorRepresentation;
  readonly horizonReflectColor?: THREE.ColorRepresentation;
  readonly foamColor?: THREE.ColorRepresentation;
  readonly sunDirection?: Vec3Like;
  readonly sunColor?: THREE.ColorRepresentation;
  readonly glitterIntensity?: number;
  readonly reflectionMix?: number;
  readonly distortionScale?: number;
  readonly windSpeed?: number;
  readonly windStrength?: number;
  readonly fogColor?: THREE.ColorRepresentation;
  readonly fogDensity?: number;
  /** Follow focus XZ snapped to a stable grid (default false for fixed ponds/lagoons). */
  readonly followFocus?: boolean;
  readonly snapGridMeters?: number;
}

export interface MirrorWaterSurfaceHandle {
  readonly group: THREE.Group;
  readonly reflector: Reflector | null;
  readonly fallbackMesh: THREE.Mesh;
  readonly uniforms: Record<string, THREE.IUniform>;
  addRipple(x: number, z: number, opts?: MirrorWaterRippleOptions): void;
  update(time: number, dt?: number, focus?: Vec3Like): void;
  setTier(tier: RenderCapabilityTier): void;
  isPlanarActive(): boolean;
  getTier(): RenderCapabilityTier;
  getReflectionResolution(): number;
  getActiveRippleCount(): number;
  clearRipples(): void;
  dispose(): void;
}

interface TierMirrorSpec {
  readonly enabled: boolean;
  readonly resolution: number;
  readonly multisample: number;
}

const TIER_MIRROR_SPECS: Readonly<Record<RenderCapabilityTier, TierMirrorSpec>> = {
  "high-desktop": { enabled: true, resolution: 1024, multisample: 4 },
  "balanced-laptop": { enabled: true, resolution: 512, multisample: 2 },
  "mobile-portrait": { enabled: false, resolution: 0, multisample: 0 },
  "low-capability": { enabled: false, resolution: 0, multisample: 0 },
};

interface RippleSlot {
  active: boolean;
  x: number;
  z: number;
  startTime: number;
  maxRadius: number;
  strength: number;
  duration: number;
}

const MIRROR_WATER_VERTEX_SHADER = /* glsl */ `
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
    vWorldNormal = normalize(mat3(modelMatrix) * normal);
    gl_Position = projectionMatrix * viewMatrix * worldPosition;
    #include <logdepthbuf_vertex>
  }
`;

const MIRROR_WATER_FRAGMENT_SHADER = /* glsl */ `
  uniform vec3 color;
  uniform sampler2D tDiffuse;
  uniform float uUsePlanarReflection;
  uniform float uTime;
  uniform vec3 uShallowColor;
  uniform vec3 uDeepColor;
  uniform vec3 uSkyReflectColor;
  uniform vec3 uHorizonReflectColor;
  uniform vec3 uFoamColor;
  uniform vec3 uSunDir;
  uniform vec3 uSunColor;
  uniform float uGlitterIntensity;
  uniform float uReflectionMix;
  uniform float uDistortionScale;
  uniform float uWindSpeed;
  uniform float uWindStrength;
  uniform vec3 uFogColor;
  uniform float uFogDensity;
  // Ring-buffer of 16 contact ripple waves:
  // uRippleGeom[i] = (x, z, startTime, maxRadius)
  // uRippleMeta[i] = (strength, duration, active, 0.0)
  uniform vec4 uRippleGeom[16];
  uniform vec4 uRippleMeta[16];

  varying vec4 vReflectUv;
  varying vec3 vWorldPos;
  varying vec3 vWorldNormal;

  #include <logdepthbuf_pars_fragment>

  float waterHash21(vec2 p) {
    p = fract(p * vec2(127.1, 311.7));
    p += dot(p, p + 34.53);
    return fract(p.x * p.y);
  }

  float waterNoise2(vec2 p) {
    vec2 i = floor(p);
    vec2 f = fract(p);
    f = f * f * (3.0 - 2.0 * f);
    float a = waterHash21(i);
    float b = waterHash21(i + vec2(1.0, 0.0));
    float c = waterHash21(i + vec2(0.0, 1.0));
    float d = waterHash21(i + vec2(1.0, 1.0));
    return mix(mix(a, b, f.x), mix(c, d, f.x), f.y);
  }

  vec2 windShimmerNormal(vec2 xz, float t) {
    vec2 p1 = xz * 0.42 + vec2(t * 0.34, -t * 0.21) * uWindSpeed;
    vec2 p2 = xz * 0.88 + vec2(-t * 0.26, t * 0.41) * uWindSpeed;
    float n1 = waterNoise2(p1);
    float n2 = waterNoise2(p2);
    float nx = (n1 - 0.5) * 0.65 + (n2 - 0.5) * 0.35;
    float nz = (waterNoise2(p1 + vec2(13.7, 7.1)) - 0.5) * 0.65 + (waterNoise2(p2 + vec2(5.3, 19.2)) - 0.5) * 0.35;
    return vec2(nx, nz) * uWindStrength;
  }

  vec3 sampleFallbackSkyReflection(vec3 reflDir, vec3 sunDir) {
    float up = clamp(reflDir.y, 0.0, 1.0);
    vec3 sky = mix(uHorizonReflectColor, uSkyReflectColor, smoothstep(0.0, 0.55, up));
    float sunAlign = max(dot(reflDir, sunDir), 0.0001);
    float sunHalo = pow(max(sunAlign, 0.0001), 10.0) * 0.45 + pow(max(sunAlign, 0.0001), 48.0) * 0.85;
    return sky + uSunColor * sunHalo;
  }

  void main() {
    #include <logdepthbuf_fragment>

    vec3 sunDir = normalize(uSunDir + vec3(0.00001));
    vec3 V = normalize(cameraPosition - vWorldPos + vec3(0.00001));
    float viewDist = length(cameraPosition - vWorldPos);

    // Gentle wind shimmer across the mirror surface
    vec2 windNor = windShimmerNormal(vWorldPos.xz, uTime);

    // Evaluate 16-slot ring buffer of contact ripple waves
    vec2 rippleNor = vec2(0.0);
    float rippleFoam = 0.0;
    for (int i = 0; i < 16; i++) {
      vec4 meta = uRippleMeta[i];
      if (meta.z < 0.5 || meta.x <= 0.001) continue;
      vec4 geom = uRippleGeom[i];
      float age = uTime - geom.z;
      float duration = max(meta.y, 0.05);
      if (age < 0.0 || age > duration) continue;

      float progress = clamp(age / duration, 0.0, 1.0);
      float invP = 1.0 - progress;
      float maxR = max(geom.w, 0.25);
      float ringRadius = maxR * (1.0 - invP * invP);

      vec2 d = vWorldPos.xz - geom.xy;
      float dist = length(d);
      float bandWidth = max(0.32, maxR * 0.13);
      float delta = dist - ringRadius;
      float env = exp(-(delta * delta) / max(bandWidth * bandWidth, 0.01));
      float fade = invP * invP * smoothstep(0.0, 0.08, progress);

      float wave = sin(delta * 9.0 - age * 7.5);
      float crest = 0.5 + 0.5 * cos(delta * 6.5);
      vec2 radialDir = d / max(dist, 0.001);

      rippleNor += radialDir * wave * env * fade * meta.x;
      rippleFoam += smoothstep(0.32, 0.92, env * crest) * fade * meta.x;
    }

    vec3 baseUp = normalize(vWorldNormal + vec3(0.0, 0.0001, 0.0));
    vec2 totalPerturb = windNor + rippleNor * 0.42;
    vec3 N = normalize(baseUp + vec3(totalPerturb.x, 0.0, totalPerturb.y));
    float NdotV = clamp(dot(N, V), 0.02, 1.0);

    // Depth & grazing-angle water tint
    float depthMix = clamp(smoothstep(6.0, 110.0, viewDist) * 0.55 + (1.0 - NdotV) * 0.45, 0.0, 1.0);
    vec3 waterBody = mix(uShallowColor, uDeepColor, depthMix) * color;

    // Real-time planar mirror reflection (with ripple ray-bending) OR poetic IBL/Fresnel fallback
    vec3 refl;
    if (uUsePlanarReflection > 0.5) {
      vec2 projUv = vReflectUv.xy / max(vReflectUv.w, 0.0001);
      float invDist = clamp(14.0 / max(vReflectUv.w, 2.0), 0.18, 1.35);
      vec2 uvRef = clamp(projUv + totalPerturb * uDistortionScale * invDist, vec2(0.002), vec2(0.998));
      refl = clamp(texture2D(tDiffuse, uvRef).rgb, vec3(0.0), vec3(4.0));
    } else {
      vec3 reflDir = reflect(-V, N);
      refl = sampleFallbackSkyReflection(reflDir, sunDir);
    }

    // Schlick Fresnel blend favoring poetic mirror reflections at low grazing angles
    float fresnel = 0.08 + 0.92 * pow(max(1.0 - NdotV, 0.0001), 3.6);
    float reflWeight = clamp(mix(0.24, 0.94, fresnel) * uReflectionMix, 0.05, 0.96);
    vec3 col = mix(waterBody, refl, reflWeight);

    // Sun/moon glitter path across wind & ripple micro-facets
    vec3 H = normalize(sunDir + V + vec3(0.00001));
    float ndh = clamp(dot(N, H), 0.0001, 1.0);
    float shimmerSpark = 0.72 + 0.28 * waterNoise2(vWorldPos.xz * 2.1 + vec2(uTime * 1.4, -uTime * 1.1));
    float glitter = (pow(max(ndh, 0.0001), 96.0) * 1.45 + pow(max(ndh, 0.0001), 22.0) * 0.22) * shimmerSpark;
    col += uSunColor * glitter * uGlitterIntensity;

    // Subtle luminous ripple foam crest rings
    float foamMask = clamp(rippleFoam * 0.78, 0.0, 0.92);
    col = mix(col, uFoamColor, foamMask);

    // Distance atmospheric horizon fog
    float fogAmt = 1.0 - exp(-(viewDist * uFogDensity) * (viewDist * uFogDensity));
    col = mix(col, uFogColor, clamp(fogAmt, 0.0, 1.0));

    gl_FragColor = vec4(max(col, vec3(0.0)), 1.0);

    #include <tonemapping_fragment>
    #include <colorspace_fragment>
  }
`;

function readVec3(src: Vec3Like, out: THREE.Vector3): THREE.Vector3 {
  if (src instanceof THREE.Vector3) return out.copy(src);
  return out.set(src[0], src[1], src[2]);
}

function rendererSupportsPlanar(renderer?: THREE.WebGLRenderer): boolean {
  if (!renderer) return true;
  if (typeof renderer.getContext !== "function") return false;
  try {
    const gl = renderer.getContext() as WebGLRenderingContext | null;
    return Boolean(gl && typeof gl.createFramebuffer === "function");
  } catch {
    return false;
  }
}

/**
 * Poetic planar-reflection mirror water surface (lagoon / tide-atlas / lantern-harbor style):
 * - Uses Three.js `Reflector` on desktop/balanced WebGL tiers with graceful IBL/Fresnel fallback
 *   on mobile, low-capability, or headless renderers
 * - 16-slot ring-buffer of expanding contact ripple waves that bend reflected rays & add foam crests
 * - Optional `ContactBus` subscription automatically spawning bootfall/landing/splash ripples
 */
export function createMirrorWaterSurface(
  scene: THREE.Scene,
  opts: MirrorWaterSurfaceOptions = {},
): MirrorWaterSurfaceHandle {
  const width = Math.max(2, opts.width ?? 220);
  const length = Math.max(2, opts.length ?? 220);
  const planeY = Number.isFinite(opts.y) ? opts.y! : 0;
  const clipBias = opts.clipBias ?? 0.003;
  const reflectionLayers = opts.reflectionLayers ?? [0];
  const followFocus = Boolean(opts.followFocus);
  const snapGrid = Math.max(1, opts.snapGridMeters ?? 16);
  const planarAllowedByOption = opts.planarReflection ?? true;
  const planarSupportedByRenderer = rendererSupportsPlanar(opts.renderer);
  const hdr = opts.renderer && planarSupportedByRenderer ? probeHalfFloatTargets(opts.renderer, 4) : undefined;
  const targetType = hdr?.supported ? THREE.HalfFloatType : THREE.UnsignedByteType;

  const waterGeo = new THREE.PlaneGeometry(width, length, 1, 1);

  const sunDir = new THREE.Vector3(0.45, 0.36, -0.82).normalize();
  if (opts.sunDirection) {
    readVec3(opts.sunDirection, sunDir);
    if (sunDir.lengthSq() > 1e-10) sunDir.normalize();
    else sunDir.set(0.45, 0.36, -0.82).normalize();
  } else if (opts.lighting) {
    sunDir.copy(opts.lighting.uniforms.uSunDirWorld.value);
  }

  const rippleGeomUniforms: THREE.Vector4[] = Array.from(
    { length: MAX_MIRROR_WATER_RIPPLES },
    () => new THREE.Vector4(0, 0, -999, 1),
  );
  const rippleMetaUniforms: THREE.Vector4[] = Array.from(
    { length: MAX_MIRROR_WATER_RIPPLES },
    () => new THREE.Vector4(0, 1, 0, 0),
  );

  const slots: RippleSlot[] = Array.from({ length: MAX_MIRROR_WATER_RIPPLES }, () => ({
    active: false,
    x: 0,
    z: 0,
    startTime: -999,
    maxRadius: 4.5,
    strength: 0,
    duration: 2.4,
  }));

  const sharedUniforms: Record<string, THREE.IUniform> = {
    color: { value: new THREE.Color(0xffffff) },
    tDiffuse: { value: null },
    textureMatrix: { value: new THREE.Matrix4() },
    uUsePlanarReflection: { value: 0.0 },
    uTime: { value: 0.0 },
    uShallowColor: { value: new THREE.Color(opts.shallowColor ?? "#2a8f96") },
    uDeepColor: { value: new THREE.Color(opts.deepColor ?? "#12314d") },
    uSkyReflectColor: { value: new THREE.Color(opts.skyReflectColor ?? "#6eb5e5") },
    uHorizonReflectColor: { value: new THREE.Color(opts.horizonReflectColor ?? "#f4c79c") },
    uFoamColor: { value: new THREE.Color(opts.foamColor ?? "#f6f4ec") },
    uSunDir: { value: sunDir },
    uSunColor: { value: new THREE.Color(opts.sunColor ?? "#ffe3b0") },
    uGlitterIntensity: { value: Math.max(0, opts.glitterIntensity ?? 0.95) },
    uReflectionMix: { value: Math.max(0, Math.min(1.5, opts.reflectionMix ?? 1.0)) },
    uDistortionScale: { value: Math.max(0, opts.distortionScale ?? 0.12) },
    uWindSpeed: { value: Math.max(0, opts.windSpeed ?? 0.55) },
    uWindStrength: { value: Math.max(0, opts.windStrength ?? 0.045) },
    uFogColor: { value: new THREE.Color(opts.fogColor ?? "#c4d8e8") },
    uFogDensity: { value: Math.max(0, opts.fogDensity ?? 0.0018) },
    uRippleGeom: { value: rippleGeomUniforms },
    uRippleMeta: { value: rippleMetaUniforms },
  };

  const group = new THREE.Group();
  group.name = "PressMakeMirrorWaterSurface";
  group.position.y = planeY;
  group.userData.pressmakeRole = "water";

  const fallbackMaterial = new THREE.ShaderMaterial({
    name: "PressMakeMirrorWaterFallbackMat",
    uniforms: {
      ...sharedUniforms,
      uUsePlanarReflection: { value: 0.0 },
    },
    vertexShader: MIRROR_WATER_VERTEX_SHADER,
    fragmentShader: MIRROR_WATER_FRAGMENT_SHADER,
  });

  const fallbackMesh = new THREE.Mesh(waterGeo, fallbackMaterial);
  fallbackMesh.name = "MirrorWaterFallbackSurface";
  fallbackMesh.rotation.x = -Math.PI / 2;
  fallbackMesh.frustumCulled = false;
  fallbackMesh.userData.pressmakeRole = "water";
  group.add(fallbackMesh);
  scene.add(group);

  let tier: RenderCapabilityTier = opts.tier ?? "high-desktop";
  let reflector: Reflector | null = null;
  let reflectorResolution = 0;
  let reflectorMultisample = 0;
  let currentTime = 0;
  let ringCursor = 0;
  let disposed = false;

  const syncRippleUniforms = (): void => {
    for (let i = 0; i < MAX_MIRROR_WATER_RIPPLES; i++) {
      const s = slots[i]!;
      rippleGeomUniforms[i]!.set(s.x, s.z, s.startTime, s.maxRadius);
      rippleMetaUniforms[i]!.set(s.strength, s.duration, s.active ? 1.0 : 0.0, 0.0);
    }
  };

  const disposeReflector = (): void => {
    if (!reflector) return;
    reflector.removeFromParent();
    try {
      reflector.dispose();
    } catch {
      // Ignore mock cleanup errors
    }
    reflector = null;
    reflectorResolution = 0;
    reflectorMultisample = 0;
  };

  const syncReflectorState = (): void => {
    if (disposed) return;
    const spec = TIER_MIRROR_SPECS[tier];
    const shouldUsePlanar = planarAllowedByOption && planarSupportedByRenderer && spec.enabled;
    const multisample = hdr?.samples.find((count) => count <= spec.multisample) ?? 0;

    if (!shouldUsePlanar) {
      disposeReflector();
      fallbackMesh.visible = true;
      sharedUniforms.uUsePlanarReflection!.value = 0.0;
      return;
    }

    if (reflector && reflectorResolution === spec.resolution && reflectorMultisample === multisample) {
      reflector.visible = true;
      fallbackMesh.visible = false;
      sharedUniforms.uUsePlanarReflection!.value = 1.0;
      return;
    }

    disposeReflector();

    try {
      const refShader = {
        name: "PressMakeMirrorWaterReflectorMat",
        uniforms: sharedUniforms,
        vertexShader: MIRROR_WATER_VERTEX_SHADER,
        fragmentShader: MIRROR_WATER_FRAGMENT_SHADER,
      };
      const nextReflector = new Reflector(waterGeo, {
        clipBias,
        textureWidth: spec.resolution,
        textureHeight: spec.resolution,
        color: 0xffffff,
        multisample,
        shader: refShader,
      });
      nextReflector.name = "MirrorWaterPlanarReflector";
      nextReflector.getRenderTarget().texture.type = targetType;
      nextReflector.rotation.x = -Math.PI / 2;
      nextReflector.frustumCulled = false;
      nextReflector.userData.pressmakeRole = "water";

      nextReflector.camera.layers.disableAll();
      for (const layer of reflectionLayers) {
        const clamped = Math.max(0, Math.min(31, Math.floor(layer)));
        nextReflector.camera.layers.enable(clamped);
      }

      // Re-bind live shared uniform objects (Reflector deep-clones uniforms in constructor)
      const refMat = nextReflector.material as THREE.ShaderMaterial;
      for (const key of Object.keys(sharedUniforms)) {
        if (key === "tDiffuse" || key === "textureMatrix" || key === "color") continue;
        refMat.uniforms[key] = sharedUniforms[key]!;
      }
      refMat.uniforms.uUsePlanarReflection = { value: 1.0 };

      reflector = nextReflector;
      reflectorResolution = spec.resolution;
      reflectorMultisample = multisample;
      fallbackMesh.visible = false;
      sharedUniforms.uUsePlanarReflection!.value = 1.0;
      group.add(nextReflector);
    } catch {
      disposeReflector();
      fallbackMesh.visible = true;
      sharedUniforms.uUsePlanarReflection!.value = 0.0;
    }
  };

  const addRipple = (x: number, z: number, rippleOpts?: MirrorWaterRippleOptions): void => {
    if (disposed || !Number.isFinite(x) || !Number.isFinite(z)) return;
    // Prefer an inactive slot first; otherwise overwrite oldest ring-buffer slot
    let targetIndex = -1;
    for (let i = 0; i < MAX_MIRROR_WATER_RIPPLES; i++) {
      if (!slots[i]!.active) {
        targetIndex = i;
        break;
      }
    }
    if (targetIndex < 0) {
      let oldestIdx = ringCursor % MAX_MIRROR_WATER_RIPPLES;
      let oldestStart = slots[oldestIdx]!.startTime;
      for (let i = 0; i < MAX_MIRROR_WATER_RIPPLES; i++) {
        const idx = (ringCursor + i) % MAX_MIRROR_WATER_RIPPLES;
        if (slots[idx]!.startTime < oldestStart) {
          oldestStart = slots[idx]!.startTime;
          oldestIdx = idx;
        }
      }
      targetIndex = oldestIdx;
      ringCursor = (oldestIdx + 1) % MAX_MIRROR_WATER_RIPPLES;
    } else {
      ringCursor = (targetIndex + 1) % MAX_MIRROR_WATER_RIPPLES;
    }

    const slot = slots[targetIndex]!;
    slot.active = true;
    slot.x = x;
    slot.z = z;
    slot.startTime = currentTime;
    slot.maxRadius = Math.max(0.35, Number.isFinite(rippleOpts?.radius) ? rippleOpts!.radius! : 4.5);
    slot.strength = Math.max(0.05, Math.min(2.0, Number.isFinite(rippleOpts?.strength) ? rippleOpts!.strength! : 0.85));
    slot.duration = Math.max(0.15, Number.isFinite(rippleOpts?.duration) ? rippleOpts!.duration! : 2.4);
    syncRippleUniforms();
  };

  const onContactEvent = (ev: ContactEvent): void => {
    if (disposed) return;
    const intensity = Math.max(0, Math.min(1.5, Number.isFinite(ev.intensity) ? ev.intensity : 0.5));
    if (ev.kind === "land") {
      addRipple(ev.position[0], ev.position[2], {
        radius: 3.2 + intensity * 3.8,
        strength: Math.max(0.25, 0.45 + intensity * 0.65),
        duration: 2.2 + intensity * 0.8,
      });
    } else if (ev.kind === "ground_carve" && intensity > 0.05) {
      addRipple(ev.position[0], ev.position[2], {
        radius: 2.0 + intensity * 2.2,
        strength: Math.max(0.2, 0.30 + intensity * 0.48),
        duration: 1.6 + intensity * 0.6,
      });
    } else if (ev.kind === "boost_ignite") {
      addRipple(ev.position[0], ev.position[2], {
        radius: 4.5 + intensity * 3.5,
        strength: Math.max(0.4, 0.65 + intensity * 0.55),
        duration: 2.5 + intensity * 0.7,
      });
    } else if (ev.kind === "hazard_hit") {
      addRipple(ev.position[0], ev.position[2], {
        radius: 5.0 + intensity * 4.0,
        strength: Math.max(0.45, 0.75 + intensity * 0.65),
        duration: 2.8 + intensity * 0.8,
      });
    }
  };

  const unsubscribe = opts.bus ? opts.bus.subscribe(onContactEvent) : null;
  syncReflectorState();
  syncRippleUniforms();

  const focusTmp = new THREE.Vector3();

  return {
    group,
    get reflector() {
      return reflector;
    },
    fallbackMesh,
    uniforms: sharedUniforms,
    addRipple,
    update(time: number, dt?: number, focus?: Vec3Like): void {
      if (disposed) return;
      if (Number.isFinite(time)) {
        currentTime = time;
      } else if (typeof dt === "number" && Number.isFinite(dt) && dt > 0) {
        currentTime += dt;
      }
      sharedUniforms.uTime!.value = currentTime;

      if (opts.lighting) {
        sunDir.copy(opts.lighting.uniforms.uSunDirWorld.value);
      }

      let dirty = false;
      for (let i = 0; i < MAX_MIRROR_WATER_RIPPLES; i++) {
        const s = slots[i]!;
        if (!s.active) continue;
        const age = currentTime - s.startTime;
        if (age >= s.duration || age < -0.001) {
          s.active = false;
          dirty = true;
        }
      }
      if (dirty) {
        syncRippleUniforms();
      }

      if (followFocus && focus) {
        readVec3(focus, focusTmp);
        const sx = Math.round(focusTmp.x / snapGrid) * snapGrid;
        const sz = Math.round(focusTmp.z / snapGrid) * snapGrid;
        group.position.set(sx, planeY, sz);
      }
    },
    setTier(nextTier: RenderCapabilityTier): void {
      if (disposed || tier === nextTier) return;
      tier = nextTier;
      syncReflectorState();
    },
    isPlanarActive(): boolean {
      return !disposed && reflector !== null && reflector.visible;
    },
    getTier(): RenderCapabilityTier {
      return tier;
    },
    getReflectionResolution(): number {
      return !disposed && reflector !== null ? reflectorResolution : 0;
    },
    getActiveRippleCount(): number {
      let count = 0;
      for (let i = 0; i < MAX_MIRROR_WATER_RIPPLES; i++) {
        if (slots[i]!.active) count += 1;
      }
      return count;
    },
    clearRipples(): void {
      if (disposed) return;
      for (let i = 0; i < MAX_MIRROR_WATER_RIPPLES; i++) {
        slots[i]!.active = false;
      }
      ringCursor = 0;
      syncRippleUniforms();
    },
    dispose(): void {
      if (disposed) return;
      disposed = true;
      unsubscribe?.();
      disposeReflector();
      group.removeFromParent();
      waterGeo.dispose();
      fallbackMaterial.dispose();
      for (let i = 0; i < MAX_MIRROR_WATER_RIPPLES; i++) {
        slots[i]!.active = false;
      }
    },
  };
}
