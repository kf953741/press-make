import * as THREE from "three";
import { buildBathymetrySamplerGlsl, buildFieldUvGlsl, type ResolvedBathymetry } from "./bathymetry.js";
import { buildCausticsGlsl, type ResolvedCausticsConfig } from "./caustics.js";
import { validateWaterMaterial } from "./gl-state.js";
import {
  WATER_SOFTWARE_RING_COUNT,
  type ResolvedBounds,
  type WaterPalette,
  type WaterStyle,
} from "./types.js";

const RESERVED_SOFTWARE_KEYS = new Set([
  "uBathymetry",
  "uBathymetryRange",
  "uUniformDepth",
  "uTime",
  "uWaves",
  "uWaterY",
  "uLight",
  "uCausticsIntensity",
  "uCausticsTurbidity",
  "uCausticsTime",
  "uExposure",
  "uRipples",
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

export interface SoftwareWaterSurfaceOptions {
  readonly renderer: THREE.WebGLRenderer;
  readonly fieldBounds: ResolvedBounds;
  readonly surfaceBounds: ResolvedBounds;
  readonly y: number;
  readonly segments: readonly [number, number];
  readonly borrowedGeometry?: THREE.BufferGeometry | undefined;
  readonly clipDry: boolean;
  readonly bathymetry: ResolvedBathymetry;
  readonly ripples: readonly THREE.Vector4[];
  readonly palette?: WaterPalette | undefined;
  readonly sunDirection: THREE.Vector3;
  readonly style?: WaterStyle | undefined;
  readonly caustics: ResolvedCausticsConfig;
}

const SOFTWARE_VERTEX_SHADER = /* glsl */ `
  varying vec3 vWorld;
#ifdef USE_LOGDEPTHBUF
  #include <common>
  #include <logdepthbuf_pars_vertex>
#endif
  void main() {
    vec4 world = modelMatrix * vec4(position, 1.0);
    vWorld = world.xyz;
    gl_Position = projectionMatrix * viewMatrix * world;
    #include <logdepthbuf_vertex>
  }
`;

function buildSoftwareFragmentShader(options: {
  readonly fieldBounds: ResolvedBounds;
  readonly bathymetry: ResolvedBathymetry;
  readonly clipDry: boolean;
  readonly causticsEnabled: boolean;
  readonly style?: WaterStyle | undefined;
}): string {
  const { fieldBounds, bathymetry, clipDry, causticsEnabled, style } = options;

  const causticsDecl = buildCausticsGlsl(causticsEnabled ? "software" : "off");
  const cutoutDecl = style?.cutout ? `\n${style.cutout}\n` : "";
  const softDecl = style?.software?.declarations ? `\n${style.software.declarations}\n` : "";
  const cutoutCheck = style?.cutout ? `    if (waterCutout(vWorld)) discard;\n` : "";
  const dryClipCheck = clipDry ? `    if (depth < 0.0) discard;\n` : "";
  const clipping = cutoutCheck + dryClipCheck;
  const shimmerApply = causticsEnabled
    ? `
    vec3 V = isOrthographic ? vec3(viewMatrix[0].z, viewMatrix[1].z, viewMatrix[2].z)
      : normalize(cameraPosition - vWorld);
    vec3 viewRefr = refract(-V, vec3(0.0, 1.0, 0.0), 1.0 / 1.333);
    float shelf = max(0.0, depth);
    vec2 receiver = p + viewRefr.xz * shelf / max(-viewRefr.y, 0.08);
    color *= 1.0 + evalCausticShimmerOnly(receiver, shelf, color);
`
    : "";
  const beforeRingsHook = style?.software?.beforeRings ? `\n    ${style.software.beforeRings}\n` : "";

  return /* glsl */ `
  varying vec3 vWorld;
  uniform float uTime, uWaves;
  uniform vec4 uRipples[${WATER_SOFTWARE_RING_COUNT}];
  uniform vec3 uShallow, uDeep, uSand;
  #include <logdepthbuf_pars_fragment>
${buildFieldUvGlsl(fieldBounds)}
${buildBathymetrySamplerGlsl(bathymetry.encoding)}
${causticsDecl}
${cutoutDecl}
${softDecl}
  void main() {
    vec2 p = vWorld.xz;
    float depth = sampleBathymetry(fieldUV(p));
${causticsEnabled ? "" : clipping}
    vec3 color = mix(uShallow, uDeep, smoothstep(.3, 3.0, depth));
    color = mix(color, uSand, .69 * (1.0 - smoothstep(.03, .94, depth)));
${shimmerApply}
${causticsEnabled ? clipping : ""}
    float bands = sin(dot(p, vec2(3.0, 1.4)) - uTime * 1.75)
                * sin(dot(p, vec2(-1.1, 3.5)) + uTime * 1.11);
    float glint = smoothstep(.62, .98, bands);
    color += vec3(.045, .08, .07) * (.52 * bands * uWaves + glint);
${beforeRingsHook}
    for (int index = 0; index < ${WATER_SOFTWARE_RING_COUNT}; ++index) {
      vec4 ripple = uRipples[index];
      float age = uTime - ripple.z;
      vec2 diff = p - ripple.xy;
      if (age >= 0.0 && age < 1.1 && dot(diff, diff) < 3.3) {
        float ring = abs(length(diff) - (.13 + age * 1.38));
        color += vec3(.19, .26, .22) * (1.0 - smoothstep(.012, .07, ring))
          * (1.0 - age / 1.1) * ripple.w;
      }
    }
    gl_FragColor = vec4(color, 1.0);
    #include <logdepthbuf_fragment>
    #include <tonemapping_fragment>
    #include <colorspace_fragment>
  }
`;
}

/**
 * Software WebGL2 / low-capability water surface.
 * Allocates ZERO persistent FBOs and renders as a single mesh inside the host scene pass.
 */
export class SoftwareWaterSurface {
  readonly mesh: THREE.Mesh;
  readonly uniforms: Record<string, THREE.IUniform>;
  readonly vertexShader: string;
  readonly fragmentShader: string;
  private readonly ownedGeometry: THREE.BufferGeometry | null;
  private readonly material: THREE.ShaderMaterial;
  private disposed = false;

  constructor(options: SoftwareWaterSurfaceOptions) {
    this.uniforms = {
      uBathymetry: { value: options.bathymetry.texture },
      uBathymetryRange: {
        value: new THREE.Vector2(options.bathymetry.rangeOffset, options.bathymetry.rangeScale),
      },
      uUniformDepth: { value: options.bathymetry.uniformDepth },
      uTime: { value: 0 },
      uWaves: { value: 1 },
      uRipples: { value: options.ripples },
      uShallow: { value: new THREE.Color(options.palette?.shallow ?? "#57afad") },
      uDeep: { value: new THREE.Color(options.palette?.deep ?? "#246f98") },
      uSand: { value: new THREE.Color(options.palette?.sand ?? "#caba8c") },
    };
    if (options.caustics.enabled) {
      this.uniforms.uLight = { value: options.sunDirection.clone().normalize() };
      this.uniforms.uCausticsIntensity = { value: options.caustics.intensity };
      this.uniforms.uCausticsTurbidity = { value: options.caustics.turbidity };
      this.uniforms.uCausticsTime = { value: 0 };
      this.uniforms.uExposure = { value: options.renderer.toneMappingExposure };
    }

    if (options.style?.uniforms) {
      for (const [key, uniform] of Object.entries(options.style.uniforms)) {
        if (!RESERVED_SOFTWARE_KEYS.has(key)) {
          this.uniforms[key] = uniform;
        }
      }
    }

    this.vertexShader = SOFTWARE_VERTEX_SHADER;
    this.fragmentShader = buildSoftwareFragmentShader({
      fieldBounds: options.fieldBounds,
      bathymetry: options.bathymetry,
      clipDry: options.clipDry,
      causticsEnabled: options.caustics.enabled,
      style: options.style,
    });

    const hookSig = hashString(
      `${options.style?.cutout ?? ""}|${options.style?.software?.declarations ?? ""}|${options.style?.software?.beforeRings ?? ""}`,
    );
    const cacheKey = `rw-sw:${options.bathymetry.encoding}:${options.clipDry ? 1 : 0}:${options.caustics.enabled ? 1 : 0}:${hookSig}`;

    const geometry =
      options.borrowedGeometry ??
      new THREE.PlaneGeometry(
        options.surfaceBounds.spanX,
        options.surfaceBounds.spanZ,
        options.segments[0],
        options.segments[1],
      );
    this.ownedGeometry = options.borrowedGeometry ? null : geometry;

    this.material = new THREE.ShaderMaterial({
      name: "ReactiveWaterSoftwareSurface",
      uniforms: this.uniforms,
      vertexShader: this.vertexShader,
      fragmentShader: this.fragmentShader,
    });
    this.material.customProgramCacheKey = () => cacheKey;

    this.mesh = new THREE.Mesh(geometry, this.material);
    this.mesh.name = "ReactiveWaterSurface";
    this.mesh.rotation.x = -Math.PI / 2;
    this.mesh.position.set(options.surfaceBounds.centerX, options.y, options.surfaceBounds.centerZ);
    this.mesh.userData.pressmakeRole = "water";
    try {
      validateWaterMaterial(options.renderer, this.mesh, "software-water-shader-compile-failed");
    } catch (error) {
      this.dispose();
      throw error;
    }
  }

  setPalette(palette: WaterPalette): void {
    if (this.disposed) return;
    if (palette.shallow !== undefined) (this.uniforms.uShallow!.value as THREE.Color).set(palette.shallow);
    if (palette.deep !== undefined) (this.uniforms.uDeep!.value as THREE.Color).set(palette.deep);
    if (palette.sand !== undefined) (this.uniforms.uSand!.value as THREE.Color).set(palette.sand);
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.mesh.removeFromParent();
    this.material.dispose();
    if (this.ownedGeometry) {
      this.ownedGeometry.dispose();
    }
  }
}
