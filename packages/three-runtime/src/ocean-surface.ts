import * as THREE from "three";
import type { CelLightingController, Vec3Like } from "./cel-material.js";
import { ContactBus } from "./contact-bus.js";
import { OCEAN_FOAM, type OceanWaveField } from "./ocean-physics.js";
import { validateGeometryCount } from "./physics.js";

export interface OceanShorelineFoamOptions {
  /** World X coordinate of the coastal shoreline edge (for coasts along Z). */
  readonly shorelineX?: number;
  /** World Z coordinate of the coastal shoreline edge (for coasts along X). */
  readonly shorelineZ?: number;
  /** +1 means open ocean lies in the positive coordinate direction from shore, -1 negative (default +1). */
  readonly oceanSide?: -1 | 1;
  /** Width of animated surf foam bands extending from shore in meters (default 36). */
  readonly width?: number;
  /** Shoreline foam ribbon intensity in [0, 1.5] (default 0.95). */
  readonly intensity?: number;
  /** Organic cove wobble amplitude along shoreline in meters (default 5.5). */
  readonly waveAmplitude?: number;
  /** Organic cove wobble spatial frequency (default 0.043). */
  readonly waveFrequency?: number;
  /** Foam contour color override (defaults to crestFoamColor). */
  readonly color?: THREE.ColorRepresentation;
}

export interface OceanSurfaceOptions {
  readonly size?: number;
  readonly segments?: number;
  readonly deepColor?: number;
  readonly jadeColor?: number;
  readonly crestFoamColor?: number;
  readonly skyReflectColor?: number;
  readonly sunDirection?: Vec3Like;
  readonly sunColor?: number;
  /** Route B sparkling sun specular glitter path intensity (default 0.35, or 0.85 when `lighting` is provided). */
  readonly sparkleIntensity?: number;
  /** Optional Route B crisp animated white contour shoreline/cliff foam bands. */
  readonly shorelineFoam?: boolean | OceanShorelineFoamOptions;
  /** Optional scene CelLightingController to synchronize sun direction & warm/cool horizon haze. */
  readonly lighting?: CelLightingController;
}

export interface OceanSurfaceHandle {
  readonly mesh: THREE.Mesh;
  readonly material: THREE.ShaderMaterial;
  /** Centers ocean grid smoothly on anchor without vertex swimming and updates wave uniforms. */
  update(anchorX: number, anchorZ: number, time: number, stormFactor?: number): void;
  setWaveField(waveField: OceanWaveField): void;
  dispose(): void;
}

interface RenderedOcean {
  waveField(): OceanWaveField;
  sampleHeight(x: number, z: number, time: number): number | undefined;
}

const renderedOceans = new WeakMap<THREE.Scene, Set<RenderedOcean>>();

export function sampleRenderedOceanHeight(
  scene: THREE.Scene, x: number, z: number, time: number, waveField?: OceanWaveField,
): number | undefined {
  let highest: number | undefined;
  for (const surface of renderedOceans.get(scene) ?? []) {
    if (waveField && surface.waveField() !== waveField) continue;
    const height = surface.sampleHeight(x, z, time);
    if (height !== undefined) highest = highest === undefined ? height : Math.max(highest, height);
  }
  return highest ?? waveField?.sampleOcean(x, z, time).height;
}

/**
 * Animated sunlit jade-turquoise ocean surface synchronized 1:1 with OceanWaveField's
 * 4 directional wave components, featuring subsurface crest glow, animated ivory crest foam,
 * Schlick Fresnel sky reflections, crisp solar glints, and storm-to-sunlight mood blending.
 */
export function createOceanSurface(
  scene: THREE.Scene,
  initialWaveField: OceanWaveField,
  opts?: OceanSurfaceOptions,
): OceanSurfaceHandle {
  let waveField = initialWaveField;
  const size = opts?.size ?? 380;
  if (!Number.isFinite(size) || size <= 0) throw new RangeError("Ocean size must be finite and positive");
  const segments = validateGeometryCount(opts?.segments ?? 128, "Ocean segments", 1, 1024);
  const cellStep = size / segments;

  const geo = new THREE.PlaneGeometry(size, size, segments, segments);
  geo.rotateX(-Math.PI / 2);

  const lighting = opts?.lighting;
  const explicitSunDir = opts?.sunDirection !== undefined;
  const sunDir = new THREE.Vector3();
  if (opts?.sunDirection instanceof THREE.Vector3) {
    sunDir.copy(opts.sunDirection);
  } else if (opts?.sunDirection) {
    sunDir.set(opts.sunDirection[0], opts.sunDirection[1], opts.sunDirection[2]);
  } else if (lighting) {
    sunDir.copy(lighting.uniforms.uSunDirWorld.value);
  } else {
    sunDir.set(0.42, 0.44, -0.78);
  }
  if (sunDir.lengthSq() <= 1e-10) sunDir.set(0.42, 0.44, -0.78);
  sunDir.normalize();

  const sparkleIntensity = Math.max(0, opts?.sparkleIntensity ?? (lighting ? 0.85 : 0.35));
  const shoreCfg: OceanShorelineFoamOptions | null =
    opts?.shorelineFoam === true
      ? {}
      : typeof opts?.shorelineFoam === "object" && opts.shorelineFoam !== null
        ? opts.shorelineFoam
        : null;
  const shoreUseZ = shoreCfg !== null && shoreCfg.shorelineZ !== undefined && shoreCfg.shorelineX === undefined;
  const shoreOrigin = shoreCfg ? (shoreUseZ ? (shoreCfg.shorelineZ ?? 0) : (shoreCfg.shorelineX ?? 0)) : 0;
  const shoreSide = shoreCfg?.oceanSide ?? 1;
  const shoreWidth = Math.max(2, shoreCfg?.width ?? 36);
  const shoreIntensity = Math.max(0, shoreCfg?.intensity ?? 0.95);
  const shoreWaveAmp = Math.max(0, shoreCfg?.waveAmplitude ?? 5.5);
  const shoreWaveFreq = Math.max(0.001, shoreCfg?.waveFrequency ?? 0.043);
  const shoreColor = new THREE.Color(shoreCfg?.color ?? opts?.crestFoamColor ?? 0xfcf8ef);

  const params = waveField.getShaderParams();

  const uWaveA = params.waveA.map((w) => new THREE.Vector4(w[0], w[1], w[2], w[3]));
  const uWaveB = params.waveB.map((w) => new THREE.Vector4(w[0], w[1], w[2], w[3]));

  const material = new THREE.ShaderMaterial({
    uniforms: {
      uTime: { value: 0 },
      uBaseLevel: { value: params.baseLevel },
      uWaveA: { value: uWaveA },
      uWaveB: { value: uWaveB },
      uDeepColor: { value: new THREE.Color(opts?.deepColor ?? 0x062942) },
      uJadeColor: { value: new THREE.Color(opts?.jadeColor ?? 0x108f88) },
      uStormDeepColor: { value: new THREE.Color(0x07172b) },
      uStormJadeColor: { value: new THREE.Color(0x134e63) },
      uFoamColor: { value: new THREE.Color(opts?.crestFoamColor ?? 0xfcf8ef) },
      uSkyColor: { value: new THREE.Color(opts?.skyReflectColor ?? 0x7bc2e6) },
      uStormSkyColor: { value: new THREE.Color(0x284768) },
      uSunDir: { value: sunDir },
      uSunColor: { value: new THREE.Color(opts?.sunColor ?? (lighting ? lighting.uniforms.uSunWarmColor.value : 0xffdda4)) },
      uFogColor: { value: new THREE.Color(0x8ec3d6) },
      uFogWarmColor: { value: lighting ? lighting.uniforms.uFogWarmColor.value.clone() : new THREE.Color(0xf59f5b) },
      uFogCoolColor: { value: lighting ? lighting.uniforms.uFogCoolColor.value.clone() : new THREE.Color(0x7f6594) },
      uUseCelHorizon: { value: lighting ? 1.0 : 0.0 },
      uFogDensity: { value: 0.0024 },
      uHorizonRadius: { value: size * 0.46 },
      uStormFactor: { value: 0.35 },
      uSparkleIntensity: { value: sparkleIntensity },
      uShoreFoamEnabled: { value: shoreCfg ? 1.0 : 0.0 },
      uShoreAxis: { value: shoreUseZ ? 1.0 : 0.0 },
      uShoreOrigin: { value: shoreOrigin },
      uShoreSide: { value: shoreSide },
      uShoreWidth: { value: shoreWidth },
      uShoreIntensity: { value: shoreIntensity },
      uShoreWaveAmp: { value: shoreWaveAmp },
      uShoreWaveFreq: { value: shoreWaveFreq },
      uShoreFoamColor: { value: shoreColor },
    },
    vertexShader: /* glsl */ `
      uniform float uTime;
      uniform float uBaseLevel;
      uniform vec4 uWaveA[4];
      uniform vec4 uWaveB[4];
      varying vec3 vWorldPos;
      varying vec3 vNormal;
      varying float vCrest;
      varying float vFoam;

      void main() {
        vec4 world = modelMatrix * vec4(position, 1.0);
        float x = world.x;
        float z = world.z;
        float h = uBaseLevel;
        float dhdx = 0.0;
        float dhdz = 0.0;
        float maxAmp = 0.0;
        float crestE = 0.0;

        for (int i = 0; i < 4; i++) {
          vec4 wa = uWaveA[i];
          vec4 wb = uWaveB[i];
          float amp = wa.z;
          float k = wa.w;
          float omega = wb.x * k;
          float phase = k * (wa.x * x + wa.y * z) - omega * uTime + wb.z;
          float s = sin(phase);
          float c = cos(phase);
          float sharpened = s + 0.22 * wb.y * (2.0 * s * s - 1.0);
          h += amp * sharpened;
          float dSharp = c + 0.44 * wb.y * 2.0 * s * c;
          dhdx += amp * k * wa.x * dSharp;
          dhdz += amp * k * wa.y * dSharp;
          maxAmp += amp;
          if (i < 2) {
            crestE += amp * clamp((s + 0.35) / 1.35, 0.0, 1.0);
          }
        }

        world.y = h;
        vWorldPos = world.xyz;
        vNormal = normalize(vec3(-dhdx, 1.0, -dhdz));
        float relH = maxAmp > 0.0001 ? (h - uBaseLevel) / maxAmp : 0.0;
        vCrest = clamp(0.55 * clamp((relH + 0.15) / 0.95, 0.0, 1.0) + 0.45 * clamp(crestE / max(0.4, maxAmp * 0.72), 0.0, 1.0), 0.0, 1.0);
        vFoam = clamp((vCrest - ${OCEAN_FOAM.crestThreshold}) * ${OCEAN_FOAM.crestGain} + length(vec2(dhdx, dhdz)) * ${OCEAN_FOAM.slopeGain}, 0.0, 1.0);
        gl_Position = projectionMatrix * viewMatrix * world;
      }
    `,
    fragmentShader: /* glsl */ `
      uniform float uTime;
      uniform vec3 uDeepColor;
      uniform vec3 uJadeColor;
      uniform vec3 uStormDeepColor;
      uniform vec3 uStormJadeColor;
      uniform vec3 uFoamColor;
      uniform vec3 uSkyColor;
      uniform vec3 uStormSkyColor;
      uniform vec3 uSunDir;
      uniform vec3 uSunColor;
      uniform vec3 uFogColor;
      uniform vec3 uFogWarmColor;
      uniform vec3 uFogCoolColor;
      uniform float uUseCelHorizon;
      uniform float uFogDensity;
      uniform float uHorizonRadius;
      uniform float uStormFactor;
      uniform float uSparkleIntensity;
      uniform float uShoreFoamEnabled;
      uniform float uShoreAxis;
      uniform float uShoreOrigin;
      uniform float uShoreSide;
      uniform float uShoreWidth;
      uniform float uShoreIntensity;
      uniform float uShoreWaveAmp;
      uniform float uShoreWaveFreq;
      uniform vec3 uShoreFoamColor;

      varying vec3 vWorldPos;
      varying vec3 vNormal;
      varying float vCrest;
      varying float vFoam;

      float hash21(vec2 p) {
        p = fract(p * vec2(123.34, 456.21));
        p += dot(p, p + 45.32);
        return fract(p.x * p.y);
      }

      float noise2(vec2 p) {
        vec2 i = floor(p);
        vec2 f = fract(p);
        f = f * f * (3.0 - 2.0 * f);
        float a = hash21(i);
        float b = hash21(i + vec2(1.0, 0.0));
        float c = hash21(i + vec2(0.0, 1.0));
        float d = hash21(i + vec2(1.0, 1.0));
        return mix(mix(a, b, f.x), mix(c, d, f.x), f.y);
      }

      void main() {
        vec3 V = normalize(cameraPosition - vWorldPos);
        vec3 L = normalize(uSunDir);

        // Micro capillary ripples for crisp sunlit sparkle
        vec2 uv1 = vWorldPos.xz * 0.24 + vec2(uTime * 0.28, -uTime * 0.36);
        vec2 uv2 = vWorldPos.xz * 0.58 + vec2(-uTime * 0.42, uTime * 0.21);
        float r1 = noise2(uv1) - 0.5;
        float r2 = noise2(uv2) - 0.5;
        vec3 N = normalize(vNormal + vec3(r1 * 0.14 + r2 * 0.08, 0.0, r2 * 0.14 - r1 * 0.08));

        vec3 deepCol = mix(uDeepColor, uStormDeepColor, uStormFactor);
        vec3 jadeCol = mix(uJadeColor, uStormJadeColor, uStormFactor);
        vec3 skyCol = mix(uSkyColor, uStormSkyColor, uStormFactor);

        // Translucent subsurface jade glow when wave crests catch the sun
        float ndl = max(dot(N, L), 0.0);
        float backLit = pow(clamp(dot(V, -L + N * 0.55), 0.0, 1.0), 3.0);
        float sss = (0.35 + 0.65 * vCrest) * (0.35 + backLit * 0.85) * (1.0 - uStormFactor * 0.45);
        vec3 waterCol = mix(deepCol, jadeCol, clamp(vCrest * 0.82 + sss * 0.52, 0.0, 1.0));
        waterCol += vec3(0.12, 0.52, 0.46) * sss * 0.52;

        // Schlick Fresnel sky reflection
        float fresnel = 0.04 + 0.96 * pow(max(1.0 - clamp(dot(N, V), 0.0, 1.0), 0.0), 4.2);
        waterCol = mix(waterCol, skyCol, clamp(fresnel * 0.72, 0.0, 0.82));

        // Crisp sun specular path + Route B sparkling glitter ribbon
        vec3 H = normalize(L + V);
        float ndh = clamp(dot(N, H), 1e-4, 1.0);
        float specBroad = pow(max(ndh, 1e-4), 48.0) * 0.42;
        float specSharp = pow(max(ndh, 1e-4), 260.0) * 1.45;
        waterCol += uSunColor * (specBroad + specSharp) * (1.0 - uStormFactor * 0.55);

        if (uSparkleIntensity > 0.001) {
          float sparkleField = noise2(vWorldPos.xz * 0.48 + vec2(uTime * 0.9, -uTime * 0.55));
          float sunSheen = smoothstep(0.82, 0.95, pow(max(ndh, 1e-4), 14.0));
          float sunBand = pow(max(ndh, 1e-4), 48.0);
          float sparkle1 = smoothstep(0.44, 0.52, sunBand * (0.65 + sparkleField * 0.85));
          float sparkle2 = smoothstep(0.68, 0.74, pow(max(ndh, 1e-4), 110.0) * (0.55 + sparkleField * 1.05));
          float sparkleFade = (1.0 - uStormFactor * 0.62) * uSparkleIntensity;
          waterCol = mix(waterCol, uSunColor * vec3(1.0, 0.90, 0.72), sunSheen * 0.36 * clamp(sparkleFade, 0.0, 1.0));
          waterCol += uSunColor * (sparkle1 * 0.68 + sparkle2 * 1.15) * sparkleFade;
        }

        // Domain-warped FBM crest foam breaks up wave repetition into organic sea-spray lace
        vec2 warp = vec2(
          noise2(vWorldPos.xz * 0.14 + vec2(uTime * 0.12, -uTime * 0.08)),
          noise2(vWorldPos.xz * 0.17 + vec2(-uTime * 0.09, uTime * 0.14))
        ) * 2.4;
        float foamNoise = noise2(vWorldPos.xz * 0.58 + warp + vec2(0.0, uTime * 0.44)) * 0.52
                        + noise2(vWorldPos.xz * 1.65 - warp * 0.6 - vec2(uTime * 0.31, 0.0)) * 0.48;
        float lacyPattern = smoothstep(0.46, 0.78, foamNoise);
        float crestFoam = smoothstep(0.70, 0.93, vFoam * 0.84 + foamNoise * 0.22) * (0.42 + 0.58 * lacyPattern);
        waterCol = mix(waterCol, uFoamColor * (0.88 + 0.12 * ndl), crestFoam * 0.82);

        // Optional Route B crisp hand-drawn contour shoreline/cliff foam ribbons
        if (uShoreFoamEnabled > 0.5) {
          float coord = mix(vWorldPos.x, vWorldPos.z, uShoreAxis);
          float along = mix(vWorldPos.z, vWorldPos.x, uShoreAxis);
          float coveWobble = sin(along * uShoreWaveFreq + 1.1) * uShoreWaveAmp + cos(along * uShoreWaveFreq * 2.07) * (uShoreWaveAmp * 0.62);
          float shoreDist = (coord - (uShoreOrigin + coveWobble)) * uShoreSide;
          float nShoreA = noise2(vWorldPos.xz * 0.055 + vec2(uTime * 0.28, -uTime * 0.16));
          float nShoreB = noise2(vWorldPos.xz * 0.13 + vec2(-uTime * 0.22, uTime * 0.31));
          float warpedShore = shoreDist + (nShoreA - 0.5) * 5.8 + (nShoreB - 0.5) * 2.4;
          float normShore = warpedShore / max(uShoreWidth, 1.0);
          float surfPhase = warpedShore * 0.46 - uTime * 1.45;
          float foamRing1 = (1.0 - smoothstep(1.5, 4.5, abs(warpedShore))) * 0.98;
          float foamRing2 = smoothstep(0.60, 0.70, sin(surfPhase)) * (1.0 - smoothstep(0.06, 0.85, normShore)) * smoothstep(-0.08, 0.04, normShore);
          float foamRing3 = smoothstep(0.76, 0.84, sin(surfPhase * 1.6 + 1.3)) * (1.0 - smoothstep(0.16, 1.22, normShore)) * smoothstep(0.0, 0.12, normShore);
          float shoreMask = clamp((foamRing1 + foamRing2 * 0.92 + foamRing3 * 0.74) * uShoreIntensity, 0.0, 1.0);
          waterCol = mix(waterCol, uShoreFoamColor, shoreMask);
        }

        // Seamless distance mist + edge-radius horizon fade (eliminates razor-sharp sea/sky cutoff!)
        float dist = length(cameraPosition - vWorldPos);
        float fogDepth = dist * uFogDensity;
        float fogFactor = 1.0 - exp(-fogDepth * fogDepth);
        float horizonFade = smoothstep(uHorizonRadius * 0.62, uHorizonRadius * 0.99, dist);
        vec3 horizonTint = uFogColor;
        if (uUseCelHorizon > 0.5) {
          vec3 viewDirW = normalize(vWorldPos - cameraPosition + vec3(1e-5));
          float sunAlign = pow(max(dot(viewDirW, L), 1e-4), 2.2);
          horizonTint = mix(uFogCoolColor, uFogWarmColor, clamp(sunAlign * 0.85 + 0.20, 0.0, 1.0));
        }
        waterCol = mix(waterCol, horizonTint, clamp(max(fogFactor, horizonFade), 0.0, 1.0));

        gl_FragColor = vec4(waterCol, 1.0);
        #include <colorspace_fragment>
      }
    `,
  });

  const mesh = new THREE.Mesh(geo, material);
  mesh.frustumCulled = false;
  mesh.receiveShadow = false;
  mesh.userData.pressmakeRole = "ocean";
  scene.add(mesh);

  const heights = new Map<number, number>();
  let sampledTime = NaN;
  let sampledScale = NaN;
  let sampledX = NaN;
  let sampledZ = NaN;
  const surfaces = renderedOceans.get(scene) ?? new Set<RenderedOcean>();
  renderedOceans.set(scene, surfaces);
  const renderedOcean: RenderedOcean = {
    waveField: () => waveField,
    sampleHeight(x, z, time) {
      if (!mesh.parent || !mesh.visible) return undefined;
      const x0 = mesh.position.x - size * 0.5;
      const z0 = mesh.position.z - size * 0.5;
      const u = (x - x0) / cellStep;
      const v = (z - z0) / cellStep;
      if (u < 0 || u > segments || v < 0 || v > segments) return undefined;
      const scale = waveField.getWaveHeightScale();
      if (sampledTime !== time || sampledScale !== scale || sampledX !== x0 || sampledZ !== z0) {
        heights.clear();
        sampledTime = time;
        sampledScale = scale;
        sampledX = x0;
        sampledZ = z0;
      }
      const heightAt = (col: number, row: number) => {
        const key = row * (segments + 1) + col;
        let height = heights.get(key);
        if (height === undefined) {
          height = waveField.sampleOcean(x0 + col * cellStep, z0 + row * cellStep, time).height;
          heights.set(key, height);
        }
        return height;
      };
      const col = Math.min(segments - 1, Math.floor(u));
      const row = Math.min(segments - 1, Math.floor(v));
      const s = u - col;
      const t = v - row;
      const topRight = heightAt(col + 1, row);
      const bottomLeft = heightAt(col, row + 1);
      // PlaneGeometry indexes the two triangles along the top-right to bottom-left diagonal.
      return s + t <= 1
        ? heightAt(col, row) * (1 - s - t) + topRight * s + bottomLeft * t
        : heightAt(col + 1, row + 1) * (s + t - 1) + topRight * (1 - t) + bottomLeft * (1 - s);
    },
  };
  surfaces.add(renderedOcean);

  function syncWaveUniforms(): void {
    const p = waveField.getShaderParams();
    material.uniforms.uBaseLevel!.value = p.baseLevel;
    for (let i = 0; i < 4; i++) {
      const wa = p.waveA[i]!;
      const wb = p.waveB[i]!;
      uWaveA[i]!.set(wa[0], wa[1], wa[2], wa[3]);
      uWaveB[i]!.set(wb[0], wb[1], wb[2], wb[3]);
    }
  }

  return {
    mesh,
    material,
    update(anchorX: number, anchorZ: number, time: number, stormFactor = 0.25) {
      syncWaveUniforms();
      const snappedX = Math.round(anchorX / cellStep) * cellStep;
      const snappedZ = Math.round(anchorZ / cellStep) * cellStep;
      mesh.position.set(snappedX, 0, snappedZ);
      material.uniforms.uTime!.value = time;
      material.uniforms.uStormFactor!.value = THREE.MathUtils.clamp(stormFactor, 0, 1);
      if (lighting) {
        if (!explicitSunDir) {
          (material.uniforms.uSunDir!.value as THREE.Vector3).copy(lighting.uniforms.uSunDirWorld.value).normalize();
        }
        (material.uniforms.uFogWarmColor!.value as THREE.Color).copy(lighting.uniforms.uFogWarmColor.value);
        (material.uniforms.uFogCoolColor!.value as THREE.Color).copy(lighting.uniforms.uFogCoolColor.value);
      }
      if (scene.fog instanceof THREE.FogExp2) {
        (material.uniforms.uFogColor!.value as THREE.Color).copy(scene.fog.color);
        material.uniforms.uFogDensity!.value = scene.fog.density;
      }
    },
    setWaveField(next: OceanWaveField) {
      waveField = next;
      heights.clear();
      syncWaveUniforms();
    },
    dispose() {
      surfaces.delete(renderedOcean);
      heights.clear();
      scene.remove(mesh);
      geo.dispose();
      material.dispose();
    },
  };
}

export interface RibbonWakeOptions {
  readonly maxPoints?: number;
  readonly baseWidth?: number;
  readonly maxAgeSec?: number;
  readonly color?: number;
}

export interface RibbonWakeHandle {
  readonly mesh: THREE.Mesh;
  addSample(
    x: number,
    z: number,
    heading: number,
    speed: number,
    onWater: boolean,
    time: number,
    carveIntensity?: number,
  ): void;
  update(dt: number, time: number): void;
  setWaveField(waveField: OceanWaveField): void;
  pointCount(): number;
  activeSegmentCount(): number;
  reset(): void;
  dispose(): void;
}

interface WakeSample {
  x: number;
  z: number;
  rightX: number;
  rightZ: number;
  halfWidth: number;
  age: number;
  breakBefore: boolean;
  intensity: number;
}

/**
 * Continuous dynamic triangle-strip ocean wake ribbon that follows live OceanWaveField elevation,
 * widens and fades gracefully with age, and inserts clean zero-area breaks whenever airborne.
 */
export function createRibbonWakeSystem(
  scene: THREE.Scene,
  initialWaveField: OceanWaveField,
  bus: ContactBus,
  opts?: RibbonWakeOptions,
): RibbonWakeHandle {
  let waveField = initialWaveField;
  const maxPoints = validateGeometryCount(opts?.maxPoints ?? 140, "Wake maxPoints", 2, 32_767);
  const baseWidth = opts?.baseWidth ?? 0.65;
  const maxAgeSec = opts?.maxAgeSec ?? 2.4;
  if (![baseWidth, maxAgeSec].every(v => Number.isFinite(v) && v > 0)) {
    throw new RangeError("Wake baseWidth and maxAgeSec must be finite and positive");
  }

  const samples: WakeSample[] = [];
  let totalPointsEmitted = 0;
  let wasOnWater = false;
  let lastX = Number.NaN;
  let lastZ = Number.NaN;

  const positions = new Float32Array(maxPoints * 2 * 3);
  const uvs = new Float32Array(maxPoints * 2 * 2);
  const colors = new Float32Array(maxPoints * 2 * 4);
  const indices = new Uint16Array((maxPoints - 1) * 6);

  const geo = new THREE.BufferGeometry();
  geo.setAttribute("position", new THREE.BufferAttribute(positions, 3));
  geo.setAttribute("uv", new THREE.BufferAttribute(uvs, 2));
  geo.setAttribute("color", new THREE.BufferAttribute(colors, 4));
  geo.setIndex(new THREE.BufferAttribute(indices, 1));
  geo.setDrawRange(0, 0);

  // Soft frothy V-edge wake texture: bright foaming outer V-ridges + soft churned turquoise center + feathered edges!
  let wakeTex: THREE.CanvasTexture | null = null;
  if (typeof document !== "undefined") {
    const c = document.createElement("canvas");
    c.width = 128;
    c.height = 128;
    const ctx = c.getContext("2d");
    if (ctx) {
      const img = ctx.createImageData(128, 128);
      for (let y = 0; y < 128; y++) {
        for (let x = 0; x < 128; x++) {
          const u = x / 127; // 0..1 across wake width
          const edgeDist = Math.abs(u - 0.5) * 2; // 0 at center, 1 at outer edge
          // Dual frothy white V-arms near edgeDist ~0.72 + softer turquoise wash in middle + 0 alpha at borders
          const outerFade = Math.max(0, 1 - Math.pow(edgeDist, 3.2));
          const vRidge = Math.exp(-Math.pow((edgeDist - 0.68) / 0.18, 2));
          const centerWash = 0.42 * (1 - edgeDist * 0.65);
          const speckle = 0.72 + 0.28 * Math.sin(x * 0.9 + y * 0.45) * Math.cos(y * 0.72 - x * 0.35);
          const a = Math.max(0, Math.min(1, (vRidge * 0.92 + centerWash) * outerFade * speckle));
          const idx = (y * 128 + x) * 4;
          img.data[idx] = 248;
          img.data[idx + 1] = 253;
          img.data[idx + 2] = 255;
          img.data[idx + 3] = Math.round(a * 255);
        }
      }
      ctx.putImageData(img, 0, 0);
      wakeTex = new THREE.CanvasTexture(c);
      wakeTex.wrapS = THREE.ClampToEdgeWrapping;
      wakeTex.wrapT = THREE.RepeatWrapping;
      wakeTex.colorSpace = THREE.SRGBColorSpace;
    }
  }

  const foamColor = new THREE.Color(opts?.color ?? 0xf4fbfc);
  const mat = new THREE.MeshBasicMaterial({
    color: 0xffffff,
    map: wakeTex,
    vertexColors: true,
    transparent: true,
    opacity: 0.92,
    depthWrite: false,
    side: THREE.DoubleSide,
  });

  const mesh = new THREE.Mesh(geo, mat);
  mesh.frustumCulled = false;
  mesh.renderOrder = 3;
  mesh.userData.pressmakeRole = "vfx";
  scene.add(mesh);

  const unsubscribe = bus.subscribe((ev) => {
    if (ev.kind === "air_takeoff") {
      wasOnWater = false;
    }
  });

  function rebuildGeometry(time: number): number {
    if (samples.length < 2) {
      geo.setDrawRange(0, 0);
      return 0;
    }

    const clearance = 0.15;
    const surfaceHeight = (x: number, z: number) => sampleRenderedOceanHeight(scene, x, z, time, waveField)!;
    for (let i = 0; i < samples.length; i++) {
      const s = samples[i]!;
      const life = THREE.MathUtils.clamp(1 - s.age / maxAgeSec, 0, 1);
      const spread = s.halfWidth * (1 + (1 - life) * 2.8);
      const lx = s.x - s.rightX * spread;
      const lz = s.z - s.rightZ * spread;
      const rx = s.x + s.rightX * spread;
      const rz = s.z + s.rightZ * spread;
      const ly = surfaceHeight(lx, lz) + clearance;
      const ry = surfaceHeight(rx, rz) + clearance;

      const vIdx = i * 2;
      positions[vIdx * 3] = lx;
      positions[vIdx * 3 + 1] = ly;
      positions[vIdx * 3 + 2] = lz;
      positions[(vIdx + 1) * 3] = rx;
      positions[(vIdx + 1) * 3 + 1] = ry;
      positions[(vIdx + 1) * 3 + 2] = rz;

      uvs[vIdx * 2] = 0;
      uvs[vIdx * 2 + 1] = i * 0.25;
      uvs[(vIdx + 1) * 2] = 1;
      uvs[(vIdx + 1) * 2 + 1] = i * 0.25;

      const alpha = life * life * THREE.MathUtils.clamp(0.45 + s.intensity * 0.55, 0.35, 1.0);
      for (const side of [0, 1]) {
        const cIdx = (vIdx + side) * 4;
        colors[cIdx] = foamColor.r;
        colors[cIdx + 1] = foamColor.g;
        colors[cIdx + 2] = foamColor.b;
        colors[cIdx + 3] = alpha;
      }
    }

    let idxCount = 0;
    let activeSegments = 0;
    for (let i = 1; i < samples.length; i++) {
      if (samples[i]!.breakBefore) continue;
      const a = (i - 1) * 2;
      const b = a + 1;
      const c = i * 2;
      const d = c + 1;
      // A wake span can cross an ocean triangle edge. Check its midpoints and lift the quad
      // together so the shared end vertices stay above a ridge between its sampled corners.
      let extraLift = 0;
      for (const [start, end] of [[a, b], [a, c], [b, c], [b, d], [c, d]] as const) {
        const p = start * 3;
        const q = end * 3;
        const x = (positions[p]! + positions[q]!) * 0.5;
        const y = (positions[p + 1]! + positions[q + 1]!) * 0.5;
        const z = (positions[p + 2]! + positions[q + 2]!) * 0.5;
        extraLift = Math.max(extraLift, surfaceHeight(x, z) + clearance - y);
      }
      for (const vertex of [a, b, c, d]) {
        const yIndex = vertex * 3 + 1;
        positions[yIndex] = positions[yIndex]! + extraLift;
      }
      indices[idxCount++] = a;
      indices[idxCount++] = b;
      indices[idxCount++] = c;
      indices[idxCount++] = b;
      indices[idxCount++] = d;
      indices[idxCount++] = c;
      activeSegments += 1;
    }

    (geo.attributes.position as THREE.BufferAttribute).needsUpdate = true;
    (geo.attributes.uv as THREE.BufferAttribute).needsUpdate = true;
    (geo.attributes.color as THREE.BufferAttribute).needsUpdate = true;
    if (geo.index) geo.index.needsUpdate = true;
    geo.setDrawRange(0, idxCount);
    return activeSegments;
  }

  let cachedActiveSegments = 0;

  return {
    mesh,
    addSample(x, z, heading, speed, onWater, time, carveIntensity = 0.4) {
      if (!onWater || speed < 2.2) {
        wasOnWater = false;
        return;
      }
      const distSq = Number.isFinite(lastX) ? (x - lastX) ** 2 + (z - lastZ) ** 2 : 99;
      if (wasOnWater && distSq < 0.42) return;

      const rightX = Math.cos(heading);
      const rightZ = -Math.sin(heading);
      samples.push({
        x,
        z,
        rightX,
        rightZ,
        halfWidth: baseWidth * (0.7 + THREE.MathUtils.clamp(speed / 26, 0, 1) * 0.6 + carveIntensity * 0.25),
        age: 0,
        breakBefore: !wasOnWater,
        intensity: THREE.MathUtils.clamp(0.4 + carveIntensity * 0.6, 0.3, 1.0),
      });
      if (samples.length > maxPoints) samples.shift();
      totalPointsEmitted += 1;
      wasOnWater = true;
      lastX = x;
      lastZ = z;
      cachedActiveSegments = rebuildGeometry(time);
    },
    update(dt, time) {
      for (let i = samples.length - 1; i >= 0; i--) {
        samples[i]!.age += dt;
        if (samples[i]!.age >= maxAgeSec) {
          samples.splice(0, i + 1);
          break;
        }
      }
      cachedActiveSegments = rebuildGeometry(time);
    },
    setWaveField(next) {
      waveField = next;
    },
    pointCount: () => totalPointsEmitted,
    activeSegmentCount: () => cachedActiveSegments,
    reset() {
      samples.length = 0;
      totalPointsEmitted = 0;
      wasOnWater = false;
      lastX = Number.NaN;
      lastZ = Number.NaN;
      cachedActiveSegments = 0;
      geo.setDrawRange(0, 0);
    },
    dispose() {
      unsubscribe();
      scene.remove(mesh);
      geo.dispose();
      wakeTex?.dispose();
      mat.dispose();
    },
  };
}
