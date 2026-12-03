import * as THREE from "three";

export type Vec3Like = THREE.Vector3 | readonly [number, number, number];

export const DEFAULT_CEL_SUN_DIR = new THREE.Vector3(0.54, 0.2, -0.818).normalize();
export const DEFAULT_CEL_SUN_COLOR = new THREE.Color("#ffd494");
export const DEFAULT_CEL_SUN_INTENSITY = 2.6;
export const DEFAULT_CEL_SHADOW_TINT = new THREE.Color("#3f386d");
export const DEFAULT_CEL_FOG_WARM = new THREE.Color("#f59f5b");
export const DEFAULT_CEL_FOG_COOL = new THREE.Color("#7f6594");
export const DEFAULT_CEL_INK_COLOR = new THREE.Color("#161529");

export interface CelLightingUniforms {
  readonly uTime: THREE.IUniform<number>;
  readonly uSunDirWorld: THREE.IUniform<THREE.Vector3>;
  readonly uSunWarmColor: THREE.IUniform<THREE.Color>;
  readonly uSunColorLen: THREE.IUniform<number>;
  readonly uShadowTint: THREE.IUniform<THREE.Color>;
  readonly uFogWarmColor: THREE.IUniform<THREE.Color>;
  readonly uFogCoolColor: THREE.IUniform<THREE.Color>;
  readonly uFogStart: THREE.IUniform<number>;
  readonly uFogEnd: THREE.IUniform<number>;
  readonly uInkColor: THREE.IUniform<THREE.Color>;
  readonly uHeroInvMatrix: THREE.IUniform<THREE.Matrix4>;
}

export interface CelLightingController {
  readonly uniforms: CelLightingUniforms;
  updateSunLight(
    dir: Vec3Like,
    color?: THREE.ColorRepresentation,
    shadowTint?: THREE.ColorRepresentation,
    intensity?: number,
  ): void;
  updateFog(
    warmColor?: THREE.ColorRepresentation,
    coolColor?: THREE.ColorRepresentation,
    fogStart?: number,
    fogEnd?: number,
  ): void;
  updateTime(time: number): void;
  updateHeroMatrix(matrixWorld: THREE.Matrix4): void;
}

export interface CelLightingOptions {
  readonly sunDir?: Vec3Like;
  readonly sunColor?: THREE.ColorRepresentation;
  readonly sunIntensity?: number;
  readonly shadowTint?: THREE.ColorRepresentation;
  readonly fogWarmColor?: THREE.ColorRepresentation;
  readonly fogCoolColor?: THREE.ColorRepresentation;
  readonly fogStart?: number;
  readonly fogEnd?: number;
  readonly inkColor?: THREE.ColorRepresentation;
}

function setVector3FromLike(target: THREE.Vector3, source: Vec3Like): THREE.Vector3 {
  if (source instanceof THREE.Vector3) {
    target.copy(source);
  } else {
    target.set(source[0], source[1], source[2]);
  }
  if (target.lengthSq() > 1e-10) {
    target.normalize();
  } else {
    target.copy(DEFAULT_CEL_SUN_DIR);
  }
  return target;
}

function computeSunColorLength(color: THREE.Color, intensity: number): number {
  const safeIntensity = Number.isFinite(intensity) && intensity > 0 ? intensity : DEFAULT_CEL_SUN_INTENSITY;
  return Math.max(
    0.001,
    Math.hypot(color.r * safeIntensity, color.g * safeIntensity, color.b * safeIntensity),
  );
}

export function createCelLightingController(opts?: CelLightingOptions): CelLightingController {
  const sunDir = setVector3FromLike(new THREE.Vector3(), opts?.sunDir ?? DEFAULT_CEL_SUN_DIR);
  const sunColor = new THREE.Color(opts?.sunColor ?? DEFAULT_CEL_SUN_COLOR);
  let sunIntensity = opts?.sunIntensity ?? DEFAULT_CEL_SUN_INTENSITY;

  const uniforms: CelLightingUniforms = {
    uTime: { value: 0 },
    uSunDirWorld: { value: sunDir },
    uSunWarmColor: { value: sunColor },
    uSunColorLen: { value: computeSunColorLength(sunColor, sunIntensity) },
    uShadowTint: { value: new THREE.Color(opts?.shadowTint ?? DEFAULT_CEL_SHADOW_TINT) },
    uFogWarmColor: { value: new THREE.Color(opts?.fogWarmColor ?? DEFAULT_CEL_FOG_WARM) },
    uFogCoolColor: { value: new THREE.Color(opts?.fogCoolColor ?? DEFAULT_CEL_FOG_COOL) },
    uFogStart: { value: opts?.fogStart ?? 185.0 },
    uFogEnd: { value: opts?.fogEnd ?? 1180.0 },
    uInkColor: { value: new THREE.Color(opts?.inkColor ?? DEFAULT_CEL_INK_COLOR) },
    uHeroInvMatrix: { value: new THREE.Matrix4() },
  };

  return {
    uniforms,
    updateSunLight(dir, color, shadowTint, intensity) {
      setVector3FromLike(uniforms.uSunDirWorld.value, dir);
      if (typeof intensity === "number" && Number.isFinite(intensity) && intensity > 0) {
        sunIntensity = intensity;
      }
      if (color !== undefined) {
        uniforms.uSunWarmColor.value.set(color);
      }
      uniforms.uSunColorLen.value = computeSunColorLength(uniforms.uSunWarmColor.value, sunIntensity);
      if (shadowTint !== undefined) {
        uniforms.uShadowTint.value.set(shadowTint);
      }
    },
    updateFog(warmColor, coolColor, fogStart, fogEnd) {
      if (warmColor !== undefined) uniforms.uFogWarmColor.value.set(warmColor);
      if (coolColor !== undefined) uniforms.uFogCoolColor.value.set(coolColor);
      if (typeof fogStart === "number" && Number.isFinite(fogStart)) uniforms.uFogStart.value = fogStart;
      if (typeof fogEnd === "number" && Number.isFinite(fogEnd)) uniforms.uFogEnd.value = fogEnd;
    },
    updateTime(time: number) {
      if (Number.isFinite(time)) uniforms.uTime.value = time;
    },
    updateHeroMatrix(matrixWorld: THREE.Matrix4) {
      uniforms.uHeroInvMatrix.value.copy(matrixWorld).invert();
    },
  };
}

const sceneLightingControllers = new WeakMap<THREE.Scene, CelLightingController>();

/**
 * Returns (or lazily creates) the scene-scoped CelLightingController so multiple scenes
 * never leak or overwrite each other's sun direction, sun color, or shadow tint uniforms.
 */
export function getCelLightingController(
  scene: THREE.Scene,
  opts?: CelLightingOptions,
): CelLightingController {
  let controller = sceneLightingControllers.get(scene);
  if (!controller) {
    controller = createCelLightingController(opts);
    sceneLightingControllers.set(scene, controller);
  }
  return controller;
}

export interface CelHalftoneShadowsOptions {
  /** Screen-space pixel spacing per halftone dot cell (default 6.0, clamped 1.5..32.0). */
  readonly scale?: number;
  /** Subtle halftone shadow dot contrast strength in [0, 1] (default 0.28). */
  readonly intensity?: number;
}

export interface StylizedCelMaterialOptions {
  readonly color: THREE.ColorRepresentation;
  readonly scene?: THREE.Scene;
  readonly lighting?: CelLightingController;
  readonly shadowTint?: THREE.ColorRepresentation;
  readonly midTint?: THREE.ColorRepresentation;
  readonly highlightTint?: THREE.ColorRepresentation;
  readonly sunWarmColor?: THREE.ColorRepresentation;
  readonly shadowThreshold?: number;
  readonly highlightThreshold?: number;
  readonly highlightLift?: number;
  readonly specStrength?: number;
  readonly specPower?: number;
  readonly specThreshold?: number;
  readonly specColor?: THREE.ColorRepresentation;
  readonly animeStreak?: number;
  readonly rimColor?: THREE.ColorRepresentation;
  readonly rimStrength?: number;
  readonly rimPower?: number;
  readonly rimThreshold?: number;
  readonly emissive?: THREE.ColorRepresentation;
  readonly emissiveIntensity?: number;
  readonly map?: THREE.Texture | null;
  readonly normalMap?: THREE.Texture | null;
  readonly normalScale?: THREE.Vector2;
  /** 0 = standard cel, 1 = car livery stripes, 2 = cliff strata, 3 = stylized tarmac, 4 = anime glass */
  readonly surfaceMode?: 0 | 1 | 2 | 3 | 4;
  readonly side?: THREE.Side;
  readonly fogFactor?: number;
  readonly opacity?: number;
  readonly transparent?: boolean;
  readonly polygonOffset?: boolean;
  readonly polygonOffsetFactor?: number;
  readonly polygonOffsetUnits?: number;
  /** Optional subtle screen-space comic halftone dots strictly inside the cel shadow band (default false). */
  readonly halftoneShadows?: boolean | CelHalftoneShadowsOptions;
}

export interface StylizedCelMaterialUniforms {
  readonly uShadowTint: THREE.IUniform<THREE.Color>;
  readonly uMidTint: THREE.IUniform<THREE.Color>;
  readonly uHighlightTint: THREE.IUniform<THREE.Color>;
  readonly uSunWarmColor: THREE.IUniform<THREE.Color>;
  readonly uShadowThreshold: THREE.IUniform<number>;
  readonly uHighlightThreshold: THREE.IUniform<number>;
  readonly uHighlightLift: THREE.IUniform<number>;
  readonly uSpecStrength: THREE.IUniform<number>;
  readonly uSpecPower: THREE.IUniform<number>;
  readonly uSpecThreshold: THREE.IUniform<number>;
  readonly uSpecColor: THREE.IUniform<THREE.Color>;
  readonly uAnimeStreak: THREE.IUniform<number>;
  readonly uRimColor: THREE.IUniform<THREE.Color>;
  readonly uRimStrength: THREE.IUniform<number>;
  readonly uRimPower: THREE.IUniform<number>;
  readonly uRimThreshold: THREE.IUniform<number>;
  readonly uSunColorLen: THREE.IUniform<number>;
  readonly uSurfaceMode: THREE.IUniform<number>;
  readonly uFogFactor: THREE.IUniform<number>;
  readonly uTime: THREE.IUniform<number>;
  readonly uSunDirWorld: THREE.IUniform<THREE.Vector3>;
  readonly uFogWarmColor: THREE.IUniform<THREE.Color>;
  readonly uFogCoolColor: THREE.IUniform<THREE.Color>;
  readonly uFogStart: THREE.IUniform<number>;
  readonly uFogEnd: THREE.IUniform<number>;
  readonly uHeroInvMatrix: THREE.IUniform<THREE.Matrix4>;
  readonly uHalftoneStrength: THREE.IUniform<number>;
  readonly uHalftoneScale: THREE.IUniform<number>;
}

export interface StylizedCelMaterial extends THREE.MeshToonMaterial {
  readonly celUniforms: StylizedCelMaterialUniforms;
  readonly lightingController: CelLightingController;
  updateSunLight(
    dir: Vec3Like,
    color?: THREE.ColorRepresentation,
    shadowTint?: THREE.ColorRepresentation,
    intensity?: number,
  ): void;
}

/**
 * Route B proven 3-step sunlit cel-shading material:
 * luminous indigo-violet colored shadows (never muddy black!), cool azure sky fill wrap,
 * crisp stylized Blinn specular band, optional Auto Modellista reflection streak,
 * warm golden Fresnel rim light, and scene-scoped lighting uniform updates.
 */
export function createStylizedCelMaterial(opts: StylizedCelMaterialOptions): StylizedCelMaterial {
  const lightingController = opts.lighting
    ? opts.lighting
    : opts.scene
      ? getCelLightingController(opts.scene)
      : createCelLightingController();

  const mat = new THREE.MeshToonMaterial({
    color: opts.color,
    emissive: opts.emissive ?? "#000000",
    emissiveIntensity: opts.emissiveIntensity ?? 1.0,
    map: opts.map ?? null,
    normalMap: opts.normalMap ?? null,
    normalScale: opts.normalScale ?? new THREE.Vector2(1, 1),
    side: opts.side ?? THREE.FrontSide,
    opacity: opts.opacity ?? 1.0,
    transparent: opts.transparent ?? false,
    polygonOffset: opts.polygonOffset ?? false,
    polygonOffsetFactor: opts.polygonOffsetFactor ?? 0,
    polygonOffsetUnits: opts.polygonOffsetUnits ?? 0,
  });

  const shared = lightingController.uniforms;
  const hasCustomShadowTint = opts.shadowTint !== undefined;
  const hasCustomSunWarm = opts.sunWarmColor !== undefined;
  const halftoneCfg: CelHalftoneShadowsOptions | null =
    opts.halftoneShadows === true
      ? {}
      : typeof opts.halftoneShadows === "object" && opts.halftoneShadows !== null
        ? opts.halftoneShadows
        : null;
  const halftoneEnabled = halftoneCfg !== null;
  const halftoneStrength = halftoneEnabled
    ? Math.max(0, Math.min(1, Number.isFinite(halftoneCfg.intensity) ? halftoneCfg.intensity! : 0.28))
    : 0.0;
  const halftoneScale = halftoneEnabled
    ? Math.max(1.5, Math.min(32.0, Number.isFinite(halftoneCfg.scale) ? halftoneCfg.scale! : 6.0))
    : 6.0;

  const celUniforms: StylizedCelMaterialUniforms = {
    uShadowTint: hasCustomShadowTint
      ? { value: new THREE.Color(opts.shadowTint) }
      : shared.uShadowTint,
    uMidTint: { value: new THREE.Color(opts.midTint ?? "#fff6ee") },
    uHighlightTint: { value: new THREE.Color(opts.highlightTint ?? "#fff0d6") },
    uSunWarmColor: hasCustomSunWarm
      ? { value: new THREE.Color(opts.sunWarmColor) }
      : shared.uSunWarmColor,
    uShadowThreshold: { value: opts.shadowThreshold ?? 0.08 },
    uHighlightThreshold: { value: opts.highlightThreshold ?? 0.56 },
    uHighlightLift: { value: opts.highlightLift ?? 0.24 },
    uSpecStrength: { value: opts.specStrength ?? 0.28 },
    uSpecPower: { value: opts.specPower ?? 42.0 },
    uSpecThreshold: { value: opts.specThreshold ?? 0.52 },
    uSpecColor: { value: new THREE.Color(opts.specColor ?? "#fff5dc") },
    uAnimeStreak: { value: opts.animeStreak ?? 0.0 },
    uRimColor: { value: new THREE.Color(opts.rimColor ?? "#ffcf80") },
    uRimStrength: { value: opts.rimStrength ?? 0.45 },
    uRimPower: { value: opts.rimPower ?? 2.7 },
    uRimThreshold: { value: opts.rimThreshold ?? 0.44 },
    uSunColorLen: shared.uSunColorLen,
    uSurfaceMode: { value: opts.surfaceMode ?? 0 },
    uFogFactor: { value: opts.fogFactor ?? 1.0 },
    uTime: shared.uTime,
    uSunDirWorld: shared.uSunDirWorld,
    uFogWarmColor: shared.uFogWarmColor,
    uFogCoolColor: shared.uFogCoolColor,
    uFogStart: shared.uFogStart,
    uFogEnd: shared.uFogEnd,
    uHeroInvMatrix: shared.uHeroInvMatrix,
    uHalftoneStrength: { value: halftoneStrength },
    uHalftoneScale: { value: halftoneScale },
  };

  const surfaceMode = opts.surfaceMode ?? 0;
  mat.customProgramCacheKey = () =>
    halftoneEnabled
      ? `pressmake-stylized-cel-v1-mode-${surfaceMode}-halftone`
      : `pressmake-stylized-cel-v1-mode-${surfaceMode}`;

  mat.onBeforeCompile = (shader) => {
    Object.assign(shader.uniforms, celUniforms);

    shader.vertexShader = shader.vertexShader
      .replace(
        "#include <common>",
        `#include <common>
varying vec3 vCelWorldPos;
varying vec3 vCelLocalPos;
varying vec3 vCelWorldNormal;
varying vec2 vCelUv;`,
      )
      .replace(
        "#include <project_vertex>",
        `#include <project_vertex>
vec4 celWp = vec4( transformed, 1.0 );
#ifdef USE_INSTANCING
  celWp = instanceMatrix * celWp;
#endif
celWp = modelMatrix * celWp;
vCelWorldPos = celWp.xyz;
vCelLocalPos = transformed;
mat3 celNMat = mat3( modelMatrix );
#ifdef USE_INSTANCING
  celNMat = celNMat * mat3( instanceMatrix );
#endif
vCelWorldNormal = normalize( celNMat * objectNormal );
#if defined( USE_UV ) || defined( USE_MAP ) || defined( USE_NORMALMAP )
  vCelUv = uv;
#else
  vCelUv = vec2(0.0);
#endif`,
      );

    shader.fragmentShader = shader.fragmentShader
      .replace(
        "#include <common>",
        `#include <common>
uniform vec3 uShadowTint;
uniform vec3 uMidTint;
uniform vec3 uHighlightTint;
uniform vec3 uSunWarmColor;
uniform float uShadowThreshold;
uniform float uHighlightThreshold;
uniform float uHighlightLift;
uniform float uSpecStrength;
uniform float uSpecPower;
uniform float uSpecThreshold;
uniform vec3 uSpecColor;
uniform float uAnimeStreak;
uniform vec3 uRimColor;
uniform float uRimStrength;
uniform float uRimPower;
uniform float uRimThreshold;
uniform float uSunColorLen;
uniform float uSurfaceMode;
uniform float uFogFactor;
uniform float uTime;
uniform vec3 uSunDirWorld;
uniform vec3 uFogWarmColor;
uniform vec3 uFogCoolColor;
uniform float uFogStart;
uniform float uFogEnd;
uniform mat4 uHeroInvMatrix;${halftoneEnabled ? "\nuniform float uHalftoneStrength;\nuniform float uHalftoneScale;" : ""}

varying vec3 vCelWorldPos;
varying vec3 vCelLocalPos;
varying vec3 vCelWorldNormal;
varying vec2 vCelUv;

float celSquare(float x) { return x * x; }

float celHash21(vec2 p) {
  p = fract(p * vec2(123.34, 456.21));
  p += dot(p, p + 45.32);
  return fract(p.x * p.y);
}

float celNoise2(vec2 p) {
  vec2 i = floor(p);
  vec2 f = fract(p);
  f = f * f * (3.0 - 2.0 * f);
  float a = celHash21(i);
  float b = celHash21(i + vec2(1.0, 0.0));
  float c = celHash21(i + vec2(0.0, 1.0));
  float d = celHash21(i + vec2(1.0, 1.0));
  return mix(mix(a, b, f.x), mix(c, d, f.x), f.y);
}`,
      )
      .replace(
        "#include <lights_toon_pars_fragment>",
        `varying vec3 vViewPosition;
struct ToonMaterial {
  vec3 diffuseColor;
};
void RE_Direct_Toon( const in IncidentLight directLight, const in vec3 geometryPosition, const in vec3 geometryNormal, const in vec3 geometryViewDir, const in vec3 geometryClearcoatNormal, const in ToonMaterial material, inout ReflectedLight reflectedLight ) {
  // Three supplies color after distance, spot cone and shadow attenuation.
  vec3 irradiance = max( directLight.color, vec3( 0.0 ) );
  if ( all( lessThanEqual( irradiance, vec3( 0.0 ) ) ) ) return;
  float shadowVis = clamp( length( irradiance ) / max( uSunColorLen, 0.001 ), 0.0, 1.0 );
  float ndl = dot( geometryNormal, directLight.direction );
  float celMetric = min( ndl, mix( uShadowThreshold - 0.14, 1.0, shadowVis ) );

  // Crisp anti-aliased 3-step sunlit cel ramp with luminous colored shadows
  float bandMid = smoothstep( uShadowThreshold - 0.032, uShadowThreshold + 0.032, celMetric );
  float bandHigh = smoothstep( uHighlightThreshold - 0.042, uHighlightThreshold + 0.042, celMetric );

  vec3 shadowCol = material.diffuseColor * uShadowTint;
  vec3 midCol = material.diffuseColor * uMidTint;
  vec3 highCol = mix( material.diffuseColor * uHighlightTint, uSunWarmColor, uHighlightLift );

  vec3 celDiffuse = mix( shadowCol, midCol, bandMid );
  celDiffuse = mix( celDiffuse, highCol, bandHigh );${halftoneEnabled ? `

  // Subtle 45-degree screen-space comic halftone dots strictly inside the cel shadow band
  float halftoneShadowMask = 1.0 - bandMid;
  if ( uHalftoneStrength > 0.001 && halftoneShadowMask > 0.01 ) {
    float htCell = max( uHalftoneScale, 1.5 );
    vec2 htRot = mat2( 0.70710678, -0.70710678, 0.70710678, 0.70710678 ) * gl_FragCoord.xy / htCell;
    vec2 htLocal = fract( htRot ) - 0.5;
    float htDist = length( htLocal );
    float htRadius = mix( 0.14, 0.34, halftoneShadowMask );
    float htDot = 1.0 - smoothstep( 0.0, 1.0, ( htDist - ( htRadius - 0.06 ) ) / 0.12 );
    celDiffuse = mix( celDiffuse, celDiffuse * ( 1.0 - 0.42 * uHalftoneStrength ), htDot * halftoneShadowMask );
  }` : ""}

  // Crisp stylized Blinn specular highlight (safe pow base for Apple Metal ANGLE)
  vec3 halfVec = normalize( directLight.direction + geometryViewDir + vec3( 1e-5 ) );
  float ndh = clamp( dot( geometryNormal, halfVec ), 1e-4, 1.0 );
  float specVal = pow( max( ndh, 1e-4 ), uSpecPower );
  float specBand = smoothstep( uSpecThreshold - 0.03, uSpecThreshold + 0.03, specVal ) * shadowVis * bandMid;
  vec3 specContrib = uSpecColor * specBand * uSpecStrength;

  // Optional graphic reflection ribbon along curved vehicle fenders & glass
  if ( uAnimeStreak > 0.01 ) {
    vec3 worldV = normalize( cameraPosition - vCelWorldPos );
    vec3 worldN = normalize( vCelWorldNormal );
    vec3 reflW = reflect( -worldV, worldN );
    float ribbonA = smoothstep( 0.09, 0.125, reflW.y ) * ( 1.0 - smoothstep( 0.25, 0.285, reflW.y ) );
    float ribbonB = smoothstep( 0.36, 0.385, reflW.y ) * ( 1.0 - smoothstep( 0.43, 0.455, reflW.y ) );
    float sunBias = smoothstep( -0.2, 0.75, dot( reflW, uSunDirWorld ) );
    float streak = ( ribbonA * 0.65 + ribbonB * 1.0 ) * ( 0.35 + 0.65 * sunBias ) * mix( 0.25, 1.0, shadowVis );
    specContrib += mix( vec3( 1.0, 0.94, 0.84 ), vec3( 1.0, 0.82, 0.56 ), sunBias ) * streak * uAnimeStreak;
  }

  // Cool azure-sky fill wrap on shadowed upward/side curves (prevents muddy flat shadows)
  vec3 worldNormFill = normalize( vCelWorldNormal + vec3( 1e-5 ) );
  float skyFillMask = ( 1.0 - bandMid ) * smoothstep( -0.25, 0.65, worldNormFill.y );
  vec3 skyFillContrib = material.diffuseColor * vec3( 0.24, 0.32, 0.52 ) * skyFillMask * 0.42;

  // Warm golden Fresnel rim light kissing silhouettes
  float ndv = clamp( dot( geometryNormal, geometryViewDir ), 0.0, 0.9999 );
  float fres = pow( max( 1.0 - ndv, 1e-4 ), uRimPower );
  float rimBand = smoothstep( uRimThreshold - 0.055, uRimThreshold + 0.055, fres );
  float sunRimMask = smoothstep( -0.45, 0.38, ndl + 0.32 ) * mix( 0.42, 1.0, shadowVis );
  vec3 rimContrib = uRimColor * rimBand * sunRimMask * uRimStrength;

  reflectedLight.directDiffuse += irradiance * ( celDiffuse + skyFillContrib + specContrib + rimContrib ) * RECIPROCAL_PI;
}
void RE_IndirectDiffuse_Toon( const in vec3 irradiance, const in vec3 geometryPosition, const in vec3 geometryNormal, const in vec3 geometryViewDir, const in vec3 geometryClearcoatNormal, const in ToonMaterial material, inout ReflectedLight reflectedLight ) {
  // Luminous colored cel shadow fill driven strictly by scene hemisphere/ambient irradiance.
  // Remains strictly zero when a scene has no ambient/hemisphere fill, preserving point/spot attenuation.
  vec3 indIrr = max( irradiance, vec3( 0.0 ) );
  float indLum = dot( indIrr, vec3( 0.2126, 0.7152, 0.0722 ) );
  vec3 shadowFill = material.diffuseColor * mix( uShadowTint, vec3( 0.48, 0.56, 0.84 ), 0.28 ) * clamp( indLum * 0.64, 0.0, 0.94 );
  reflectedLight.indirectDiffuse += shadowFill + indIrr * material.diffuseColor * 0.24;
}
#define RE_Direct RE_Direct_Toon
#define RE_IndirectDiffuse RE_IndirectDiffuse_Toon`,
      )
      .replace(
        "#include <lights_toon_fragment>",
        `if ( uSurfaceMode > 0.5 && uSurfaceMode < 1.5 ) {
  vec3 carP = ( uHeroInvMatrix * vec4( vCelWorldPos, 1.0 ) ).xyz;
  vec3 carN = normalize( mat3( uHeroInvMatrix ) * vCelWorldNormal );
  float ax = abs( carP.x );
  float topMask = smoothstep( 0.34, 0.48, carP.y ) * smoothstep( 0.12, 0.38, carN.y );
  float stripeMain = smoothstep( 0.042, 0.048, ax ) * ( 1.0 - smoothstep( 0.175, 0.183, ax ) ) * topMask;
  float pinStripe = smoothstep( 0.205, 0.211, ax ) * ( 1.0 - smoothstep( 0.232, 0.238, ax ) ) * topMask;
  float sideZoneZ = smoothstep( -0.92, -0.78, carP.z ) * ( 1.0 - smoothstep( 0.98, 1.12, carP.z ) );
  float sideMask = smoothstep( 0.72, 0.84, ax ) * sideZoneZ * ( 1.0 - smoothstep( 0.32, 0.48, abs( carN.y ) ) );
  float rockerStripe = smoothstep( 0.27, 0.282, carP.y ) * ( 1.0 - smoothstep( 0.345, 0.358, carP.y ) ) * sideMask;
  diffuseColor.rgb = mix( diffuseColor.rgb, vec3( 1.0, 0.955, 0.865 ), clamp( stripeMain + rockerStripe * 0.92, 0.0, 1.0 ) );
  diffuseColor.rgb = mix( diffuseColor.rgb, vec3( 1.0, 0.76, 0.34 ), pinStripe * 0.95 );
} else if ( uSurfaceMode > 1.5 && uSurfaceMode < 2.5 ) {
  vec3 wn = normalize( vCelWorldNormal );
  float wave = sin( vCelWorldPos.z * 0.042 ) * 2.6 + cos( vCelWorldPos.x * 0.055 ) * 1.8 + celNoise2( vCelWorldPos.xz * 0.05 ) * 3.5;
  float sy = vCelWorldPos.y + wave;
  float bandIdx = fract( sy * 0.085 );
  vec3 strata = vec3( 0.89, 0.77, 0.62 );
  strata = mix( strata, vec3( 0.84, 0.57, 0.36 ), smoothstep( 0.18, 0.22, bandIdx ) );
  strata = mix( strata, vec3( 0.77, 0.40, 0.29 ), smoothstep( 0.42, 0.46, bandIdx ) );
  strata = mix( strata, vec3( 0.69, 0.37, 0.36 ), smoothstep( 0.66, 0.70, bandIdx ) );
  strata = mix( strata, vec3( 0.55, 0.29, 0.27 ), smoothstep( 0.84, 0.88, bandIdx ) );
  float crease = 1.0 - smoothstep( 0.0, 0.03, abs( fract( sy * 0.17 ) - 0.5 ) );
  strata *= ( 1.0 - crease * 0.26 );
  float grassNoise = celNoise2( vCelWorldPos.xz * 0.12 );
  float grassMask = smoothstep( 0.64, 0.76, wn.y + grassNoise * 0.14 ) * smoothstep( 6.0, 14.0, vCelWorldPos.y );
  vec3 scrubCol = mix( vec3( 0.33, 0.50, 0.30 ), vec3( 0.54, 0.63, 0.31 ), smoothstep( 0.38, 0.62, grassNoise ) );
  float wetMask = 1.0 - smoothstep( 1.2, 4.4, vCelWorldPos.y );
  strata = mix( strata, vec3( 0.24, 0.27, 0.36 ), wetMask * 0.65 );
  diffuseColor.rgb = mix( strata, scrubCol, grassMask * 0.88 );
} else if ( uSurfaceMode > 2.5 && uSurfaceMode < 3.5 ) {
  float texLuma = dot( diffuseColor.rgb, vec3( 0.299, 0.587, 0.114 ) );
  float microGrain = celNoise2( vec2( vCelUv.x * 58.0, vCelUv.y * 3.8 ) ) * 0.55 + celNoise2( vec2( vCelUv.x * 135.0, vCelUv.y * 9.5 ) ) * 0.45;
  float macroPatch = celNoise2( vec2( vCelUv.x * 4.5, vCelUv.y * 0.18 ) );
  vec3 tarmacBase = mix( vec3( 0.145, 0.135, 0.215 ), vec3( 0.285, 0.248, 0.320 ), clamp( texLuma * 1.25 + ( microGrain - 0.5 ) * 0.22 + ( macroPatch - 0.5 ) * 0.12, 0.0, 1.0 ) );
  float grooveL = exp( -celSquare( ( vCelUv.x - 0.24 ) * 16.0 ) ) + exp( -celSquare( ( vCelUv.x - 0.38 ) * 16.0 ) );
  float grooveR = exp( -celSquare( ( vCelUv.x - 0.62 ) * 16.0 ) ) + exp( -celSquare( ( vCelUv.x - 0.76 ) * 16.0 ) );
  tarmacBase *= ( 1.0 - ( grooveL + grooveR ) * 0.22 );
  float centerX = 1.0 - smoothstep( 0.014, 0.019, abs( vCelUv.x - 0.5 ) );
  float dashZ = step( 0.44, fract( vCelUv.y * 0.092 ) );
  float edgeL = 1.0 - smoothstep( 0.012, 0.017, abs( vCelUv.x - 0.064 ) );
  float edgeR = 1.0 - smoothstep( 0.012, 0.017, abs( vCelUv.x - 0.936 ) );
  tarmacBase = mix( tarmacBase, vec3( 0.98, 0.93, 0.80 ), clamp( centerX * dashZ + edgeL + edgeR, 0.0, 1.0 ) * 0.96 );
  diffuseColor.rgb = tarmacBase;
} else if ( uSurfaceMode > 3.5 ) {
  vec3 worldV = normalize( cameraPosition - vCelWorldPos );
  vec3 worldN = normalize( vCelWorldNormal );
  vec3 r = reflect( -worldV, worldN );
  float slash1 = smoothstep( 0.18, 0.21, r.y + r.x * 0.45 ) * ( 1.0 - smoothstep( 0.30, 0.33, r.y + r.x * 0.45 ) );
  float slash2 = smoothstep( 0.37, 0.39, r.y + r.x * 0.45 ) * ( 1.0 - smoothstep( 0.42, 0.44, r.y + r.x * 0.45 ) );
  diffuseColor.rgb = mix( vec3( 0.10, 0.14, 0.27 ), vec3( 1.0, 0.90, 0.72 ), clamp( slash1 * 0.72 + slash2 * 0.95, 0.0, 1.0 ) );
}
#include <lights_toon_fragment>`,
      )
      .replace(
        "#include <fog_fragment>",
        `if ( uFogFactor > 0.001 ) {
  float dist = distance( cameraPosition, vCelWorldPos );
  vec3 viewDirW = normalize( vCelWorldPos - cameraPosition + vec3( 1e-5 ) );
  float sunAlign = pow( max( dot( viewDirW, uSunDirWorld ), 1e-4 ), 2.2 );
  vec3 hazeCol = mix( uFogCoolColor, uFogWarmColor, clamp( sunAlign * 0.85 + 0.22, 0.0, 1.0 ) );
  float distFade = smoothstep( uFogStart, max( uFogEnd, uFogStart + 0.01 ), dist );
  float heightRelief = 1.0 - smoothstep( 25.0, 150.0, vCelWorldPos.y ) * 0.35;
  float fogAmt = clamp( distFade * heightRelief * 0.68 * uFogFactor, 0.0, 0.82 );
  gl_FragColor.rgb = mix( gl_FragColor.rgb, hazeCol, fogAmt );
}`,
      );
  };

  const celMat = mat as unknown as StylizedCelMaterial;
  Object.defineProperties(celMat, {
    celUniforms: { value: celUniforms, enumerable: true },
    lightingController: { value: lightingController, enumerable: true },
    updateSunLight: {
      enumerable: true,
      value(
        dir: Vec3Like,
        color?: THREE.ColorRepresentation,
        shadowTint?: THREE.ColorRepresentation,
        intensity?: number,
      ): void {
        lightingController.updateSunLight(dir, color, shadowTint, intensity);
        if (hasCustomSunWarm && color !== undefined) {
          celUniforms.uSunWarmColor.value.set(color);
        }
        if (hasCustomShadowTint && shadowTint !== undefined) {
          celUniforms.uShadowTint.value.set(shadowTint);
        }
      },
    },
  });

  return celMat;
}

export interface ComputeSmoothNormalsOptions {
  readonly quantizeScale?: number;
  readonly maxVertices?: number;
}

const BAKED_SMOOTH_NORMAL_ATTRIBUTES = [
  "_SMOOTH_NORMAL",
  "_smooth_normal",
  "_SMOOTHNORMAL",
  "_smoothnormal",
] as const;

function computeTemporaryVertexNormals(geometry: THREE.BufferGeometry): Float32Array {
  const posAttr = geometry.getAttribute("position")!;
  const count = posAttr.count;
  const out = new Float32Array(count * 3);
  const index = geometry.getIndex();
  const a = new THREE.Vector3();
  const b = new THREE.Vector3();
  const c = new THREE.Vector3();
  const ab = new THREE.Vector3();
  const ac = new THREE.Vector3();
  const faceN = new THREE.Vector3();

  const accumTri = (i0: number, i1: number, i2: number): void => {
    a.fromBufferAttribute(posAttr, i0);
    b.fromBufferAttribute(posAttr, i1);
    c.fromBufferAttribute(posAttr, i2);
    ab.subVectors(b, a);
    ac.subVectors(c, a);
    faceN.crossVectors(ab, ac);
    for (const idx of [i0, i1, i2]) {
      out[idx * 3] = (out[idx * 3] ?? 0) + faceN.x;
      out[idx * 3 + 1] = (out[idx * 3 + 1] ?? 0) + faceN.y;
      out[idx * 3 + 2] = (out[idx * 3 + 2] ?? 0) + faceN.z;
    }
  };

  if (index) {
    for (let i = 0; i + 2 < index.count; i += 3) {
      accumTri(index.getX(i), index.getX(i + 1), index.getX(i + 2));
    }
  } else {
    for (let i = 0; i + 2 < count; i += 3) {
      accumTri(i, i + 1, i + 2);
    }
  }

  for (let i = 0; i < count; i++) {
    const nx = out[i * 3] ?? 0;
    const ny = out[i * 3 + 1] ?? 0;
    const nz = out[i * 3 + 2] ?? 0;
    const len = Math.hypot(nx, ny, nz);
    if (len > 1e-6) {
      out[i * 3] = nx / len;
      out[i * 3 + 1] = ny / len;
      out[i * 3 + 2] = nz / len;
    } else {
      out[i * 3] = 0;
      out[i * 3 + 1] = 1;
      out[i * 3 + 2] = 0;
    }
  }
  return out;
}

/**
 * Computes position-averaged `aSmoothNormal` attribute on geometry (or zero-copy aliases glTF
 * `_SMOOTH_NORMAL` / `_SMOOTHNORMAL` when already baked!) without mutating original shading normals.
 */
export function computeSmoothNormalsAttribute(
  geometry: THREE.BufferGeometry,
  opts?: ComputeSmoothNormalsOptions,
): THREE.BufferAttribute | THREE.InterleavedBufferAttribute | null {
  const existing = geometry.getAttribute("aSmoothNormal");
  if (existing) return existing;

  // Alias pre-baked glTF smooth normals when present without touching original `normal`
  for (const attrName of BAKED_SMOOTH_NORMAL_ATTRIBUTES) {
    const baked = geometry.getAttribute(attrName);
    if (baked) {
      geometry.setAttribute("aSmoothNormal", baked);
      return baked;
    }
  }

  const posAttr = geometry.getAttribute("position");
  if (!posAttr) return null;

  const count = posAttr.count;
  const maxVertices = opts?.maxVertices ?? 120000;
  const existingNormal = geometry.getAttribute("normal");
  if (count > maxVertices) {
    if (existingNormal) {
      geometry.setAttribute("aSmoothNormal", existingNormal);
      return existingNormal;
    }
    return null;
  }

  const tempNormals = existingNormal ? null : computeTemporaryVertexNormals(geometry);
  const quant = opts?.quantizeScale ?? 10000;
  const accumMap = new Map<string, [number, number, number]>();
  const keys = new Array<string>(count);

  for (let i = 0; i < count; i++) {
    const kx = Math.round(posAttr.getX(i) * quant);
    const ky = Math.round(posAttr.getY(i) * quant);
    const kz = Math.round(posAttr.getZ(i) * quant);
    const key = `${kx},${ky},${kz}`;
    keys[i] = key;

    const nx = existingNormal ? existingNormal.getX(i) : (tempNormals?.[i * 3] ?? 0);
    const ny = existingNormal ? existingNormal.getY(i) : (tempNormals?.[i * 3 + 1] ?? 1);
    const nz = existingNormal ? existingNormal.getZ(i) : (tempNormals?.[i * 3 + 2] ?? 0);

    const acc = accumMap.get(key);
    if (acc) {
      acc[0] += nx;
      acc[1] += ny;
      acc[2] += nz;
    } else {
      accumMap.set(key, [nx, ny, nz]);
    }
  }

  const smooth = new Float32Array(count * 3);
  for (let i = 0; i < count; i++) {
    const acc = accumMap.get(keys[i]!)!;
    const len = Math.hypot(acc[0], acc[1], acc[2]);
    if (len > 1e-6) {
      smooth[i * 3] = acc[0] / len;
      smooth[i * 3 + 1] = acc[1] / len;
      smooth[i * 3 + 2] = acc[2] / len;
    } else if (existingNormal) {
      smooth[i * 3] = existingNormal.getX(i);
      smooth[i * 3 + 1] = existingNormal.getY(i);
      smooth[i * 3 + 2] = existingNormal.getZ(i);
    } else {
      smooth[i * 3] = tempNormals?.[i * 3] ?? 0;
      smooth[i * 3 + 1] = tempNormals?.[i * 3 + 1] ?? 1;
      smooth[i * 3 + 2] = tempNormals?.[i * 3 + 2] ?? 0;
    }
  }

  const smoothAttr = new THREE.BufferAttribute(smooth, 3);
  geometry.setAttribute("aSmoothNormal", smoothAttr);
  return smoothAttr;
}

export interface SmoothOutlineOptions {
  readonly thickness?: number;
  readonly minWidth?: number;
  readonly maxWidth?: number;
  readonly color?: THREE.ColorRepresentation;
  readonly maxDistance?: number;
  readonly fogFactor?: number;
  readonly scene?: THREE.Scene;
  readonly lighting?: CelLightingController;
  readonly skipTransparent?: boolean;
  readonly filter?: (mesh: THREE.Mesh) => boolean;
}

export interface SmoothOutlineHandle {
  readonly outlines: readonly THREE.Mesh[];
  readonly material: THREE.ShaderMaterial;
  setThickness(thickness: number): void;
  setColor(color: THREE.ColorRepresentation): void;
  setMaxDistance(maxDistance: number): void;
  setVisible(visible: boolean): void;
  dispose(): void;
}

export function createSmoothOutlineMaterial(opts: SmoothOutlineOptions = {}): THREE.ShaderMaterial {
  const lighting = opts.lighting
    ? opts.lighting
    : opts.scene
      ? getCelLightingController(opts.scene)
      : createCelLightingController();
  const shared = lighting.uniforms;

  return new THREE.ShaderMaterial({
    name: "PressMakeSmoothOutline",
    side: THREE.BackSide,
    depthWrite: true,
    depthTest: true,
    uniforms: {
      uInkColor: { value: new THREE.Color(opts.color ?? DEFAULT_CEL_INK_COLOR) },
      uThickness: { value: opts.thickness ?? 1.0 },
      uMinWidth: { value: opts.minWidth ?? 0.012 },
      uMaxWidth: { value: opts.maxWidth ?? 0.085 },
      uMaxDistance: { value: Math.max(1, opts.maxDistance ?? 360.0) },
      uFogFactor: { value: opts.fogFactor ?? 1.0 },
      uSunDirWorld: shared.uSunDirWorld,
      uFogWarmColor: shared.uFogWarmColor,
      uFogCoolColor: shared.uFogCoolColor,
      uFogStart: shared.uFogStart,
      uFogEnd: shared.uFogEnd,
    },
    vertexShader: /* glsl */ `
      #include <common>
      #include <morphtarget_pars_vertex>
      #include <skinning_pars_vertex>

      attribute vec3 aSmoothNormal;
      uniform float uThickness;
      uniform float uMinWidth;
      uniform float uMaxWidth;
      uniform float uMaxDistance;

      varying vec3 vWorldPos;
      varying float vDist;

      void main() {
        #include <morphinstance_vertex>
        vec3 smoothN = length( aSmoothNormal ) > 0.001 ? normalize( aSmoothNormal ) : normalize( normal );
        vec3 objectNormal = smoothN;
        #ifdef USE_TANGENT
          vec3 objectTangent = vec3( tangent.xyz );
        #endif

        #include <morphnormal_vertex>
        #include <skinbase_vertex>
        #include <skinnormal_vertex>

        vec3 transformed = vec3( position );
        #include <morphtarget_vertex>
        #include <skinning_vertex>

        #ifdef USE_INSTANCING
          mat4 instMat = modelMatrix * instanceMatrix;
        #else
          mat4 instMat = modelMatrix;
        #endif

        vec4 baseWp = instMat * vec4( transformed, 1.0 );
        float dist = distance( cameraPosition, baseWp.xyz );
        vDist = dist;

        mat3 worldTransform = mat3( instMat );
        vec3 worldN = vec3( 0.0 );
        if ( abs( determinant( worldTransform ) ) > 1e-12 ) {
          worldN = normalize( transpose( inverse( worldTransform ) ) * objectNormal + vec3( 1e-6 ) );
        }
        float distFade = 1.0 - smoothstep( uMaxDistance * 0.65, uMaxDistance, dist );
        float worldThick = clamp( dist * 0.0023, uMinWidth, uMaxWidth ) * uThickness * distFade;

        vec4 outWp = vec4( baseWp.xyz + worldN * worldThick, 1.0 );
        vWorldPos = outWp.xyz;

        vec4 clipPos = projectionMatrix * viewMatrix * outWp;
        clipPos.z += 0.00018 * clipPos.w;
        gl_Position = clipPos;
      }
    `,
    fragmentShader: /* glsl */ `
      uniform vec3 uInkColor;
      uniform float uFogFactor;
      uniform vec3 uSunDirWorld;
      uniform vec3 uFogWarmColor;
      uniform vec3 uFogCoolColor;
      uniform float uFogStart;
      uniform float uFogEnd;

      varying vec3 vWorldPos;
      varying float vDist;

      void main() {
        vec3 col = uInkColor;
        if ( uFogFactor > 0.001 ) {
          vec3 viewDirW = normalize( vWorldPos - cameraPosition + vec3( 1e-5 ) );
          float sunAlign = pow( max( dot( viewDirW, uSunDirWorld ), 1e-4 ), 2.2 );
          vec3 hazeCol = mix( uFogCoolColor, uFogWarmColor, clamp( sunAlign * 0.85 + 0.22, 0.0, 1.0 ) );
          float fogAmt = clamp( smoothstep( uFogStart * 0.85, max( uFogEnd, uFogStart + 0.01 ) * 0.85, vDist ) * 0.85 * uFogFactor, 0.0, 0.92 );
          col = mix( col, hazeCol, fogAmt );
        }
        gl_FragColor = vec4( col, 1.0 );
      }
    `,
  });
}

function isMaterialTransparent(material: THREE.Material | THREE.Material[]): boolean {
  if (Array.isArray(material)) {
    return material.length > 0 && material.every((m) => m.transparent);
  }
  return Boolean(material?.transparent);
}

/**
 * Attaches distance-compensated inverted-hull dark ink outlines (BackSide) to hero & landmark
 * meshes under `root`, WITH full USE_SKINNING & morph target support for animated characters
 * as well as static and instanced meshes.
 */
export function attachSmoothOutline(
  root: THREE.Object3D,
  opts: SmoothOutlineOptions = {},
): SmoothOutlineHandle {
  const skipTransparent = opts.skipTransparent ?? true;
  const outlineMat = createSmoothOutlineMaterial(opts);

  // Snapshot target meshes first so adding outline children never recurses into them
  const targets: THREE.Mesh[] = [];
  root.traverse((obj) => {
    const mesh = obj as THREE.Mesh;
    if (!mesh.isMesh) return;
    if (mesh.userData && mesh.userData.__pressmakeOutline === true) return;
    if (!mesh.geometry || !mesh.geometry.getAttribute("position")) return;
    if (skipTransparent && mesh.material && isMaterialTransparent(mesh.material)) return;
    if (opts.filter && !opts.filter(mesh)) return;
    targets.push(mesh);
  });

  const outlines: THREE.Mesh[] = [];

  for (const mesh of targets) {
    computeSmoothNormalsAttribute(mesh.geometry);

    let outline: THREE.Mesh;
    if ((mesh as THREE.SkinnedMesh).isSkinnedMesh) {
      const skinnedSrc = mesh as THREE.SkinnedMesh;
      const skinnedOutline = new THREE.SkinnedMesh(mesh.geometry, outlineMat);
      skinnedOutline.bindMode = skinnedSrc.bindMode;
      if (skinnedSrc.skeleton) {
        skinnedOutline.bind(skinnedSrc.skeleton, skinnedSrc.bindMatrix);
      }
      outline = skinnedOutline;
    } else if ((mesh as THREE.InstancedMesh).isInstancedMesh) {
      const instSrc = mesh as THREE.InstancedMesh;
      const instOutline = new THREE.InstancedMesh(mesh.geometry, outlineMat, instSrc.count);
      instOutline.instanceMatrix = instSrc.instanceMatrix;
      instOutline.morphTexture = instSrc.morphTexture;
      instOutline.onBeforeRender = () => {
        // setMorphAt can allocate or replace the shared texture after attachment.
        instOutline.morphTexture = instSrc.morphTexture;
        instOutline.count = instSrc.count;
      };
      outline = instOutline;
    } else {
      outline = new THREE.Mesh(mesh.geometry, outlineMat);
    }
    if (mesh.morphTargetInfluences) outline.morphTargetInfluences = mesh.morphTargetInfluences;
    if (mesh.morphTargetDictionary) outline.morphTargetDictionary = mesh.morphTargetDictionary;

    outline.name = `${mesh.name || "mesh"}__outline`;
    outline.userData.__pressmakeOutline = true;
    outline.castShadow = false;
    outline.receiveShadow = false;
    outline.frustumCulled = mesh.frustumCulled;
    mesh.add(outline);
    outlines.push(outline);
  }

  let disposed = false;

  return {
    outlines,
    material: outlineMat,
    setThickness(thickness: number): void {
      if (disposed || !Number.isFinite(thickness)) return;
      (outlineMat.uniforms.uThickness as THREE.IUniform<number>).value = Math.max(0, thickness);
    },
    setColor(color: THREE.ColorRepresentation): void {
      if (disposed) return;
      (outlineMat.uniforms.uInkColor as THREE.IUniform<THREE.Color>).value.set(color);
    },
    setMaxDistance(maxDistance: number): void {
      if (disposed || !Number.isFinite(maxDistance)) return;
      (outlineMat.uniforms.uMaxDistance as THREE.IUniform<number>).value = Math.max(1, maxDistance);
    },
    setVisible(visible: boolean): void {
      if (disposed) return;
      for (const o of outlines) o.visible = visible;
    },
    dispose(): void {
      if (disposed) return;
      disposed = true;
      for (const o of outlines) {
        o.removeFromParent();
      }
      outlines.length = 0;
      outlineMat.dispose();
    },
  };
}
