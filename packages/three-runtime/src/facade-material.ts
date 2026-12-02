import * as THREE from "three";

export interface WindowFacadeMaterialOptions {
  /** Warm-vs-cool room lighting bias in [-1, 1]; positive favors warm tungsten interiors. */
  readonly biasWarm?: number;
  /** Wider street-level storefront glazing with slightly higher lit ratio. */
  readonly storefront?: boolean;
  /** "near" enables bounded view-dependent parallax room depth & blinds; "distant" uses cheap emissive mode. */
  readonly quality?: "near" | "distant";
  /** Horizontal window bay width in meters (default 1.75m office / 3.4m storefront). */
  readonly cellWidth?: number;
  /** Vertical floor-to-floor height in meters (default 3.15m office / 4.6m storefront). */
  readonly cellHeight?: number;
  /** Fraction of windows lit in [0.05, 0.92] (default 0.39 office / 0.52 storefront). */
  readonly litRatio?: number;
  /** Bounded interior parallax depth factor in [0, 0.45] for near facades (default 0.30). */
  readonly roomDepth?: number;
  /** Emissive brightness multiplier (default 1.0). */
  readonly emissiveIntensity?: number;
  /** Base dark-glass tint color (default #0a1324). */
  readonly glassColor?: THREE.ColorRepresentation;
  /** Aluminum mullion frame color (default #0e121a). */
  readonly mullionColor?: THREE.ColorRepresentation;
  /** Environment reflection multiplier (default 1.45 near / 0.75 distant). */
  readonly envMapIntensity?: number;
  /** Seed offset to vary window patterns between adjacent towers. */
  readonly seed?: number;
}

/**
 * Dominant-axis world-space triplanar architectural window facade material.
 * Works cleanly on UV-less GLB towers and InstancedMesh skyline canyons:
 * dark reflective glazing + crisp aluminum mullions + varied warm/cool lit interiors
 * with bounded view-dependent parallax room depth for near facades and a lightweight
 * emissive mode for distant skyline tiers.
 */
export function createWindowFacadeMaterial(
  opts: WindowFacadeMaterialOptions = {},
): THREE.MeshStandardMaterial {
  const quality = opts.quality ?? "near";
  const isDistant = quality === "distant";
  const isStorefront = Boolean(opts.storefront);
  const biasWarm = THREE.MathUtils.clamp(opts.biasWarm ?? 0.0, -1, 1);
  const cellWidth = Math.max(0.5, opts.cellWidth ?? (isStorefront ? 3.4 : 1.75));
  const cellHeight = Math.max(0.8, opts.cellHeight ?? (isStorefront ? 4.6 : 3.15));
  const litRatio = THREE.MathUtils.clamp(opts.litRatio ?? (isStorefront ? 0.52 : 0.39), 0.05, 0.92);
  const litThreshold = THREE.MathUtils.clamp(1.0 - litRatio, 0.05, 0.95);
  const roomDepth = isDistant ? 0.0 : THREE.MathUtils.clamp(opts.roomDepth ?? 0.3, 0.0, 0.45);
  const emissiveIntensity = Math.max(0.0, opts.emissiveIntensity ?? 1.0);
  const seedOffset = Number.isFinite(opts.seed) ? (opts.seed as number) : 0.0;

  const glassColor = new THREE.Color(opts.glassColor ?? 0x0a1324);
  const mullionColor = new THREE.Color(opts.mullionColor ?? 0x0e121a);

  const mat: THREE.MeshStandardMaterial = isDistant
    ? new THREE.MeshStandardMaterial({
        color: glassColor,
        emissive: new THREE.Color(0xffffff),
        emissiveIntensity,
        metalness: 0.68,
        roughness: 0.24,
        envMapIntensity: opts.envMapIntensity ?? 0.75,
      })
    : new THREE.MeshPhysicalMaterial({
        color: glassColor,
        emissive: new THREE.Color(0xffffff),
        emissiveIntensity,
        metalness: 0.84,
        roughness: 0.12,
        clearcoat: 0.92,
        clearcoatRoughness: 0.08,
        envMapIntensity: opts.envMapIntensity ?? 1.45,
      });

  const facadeUniforms = {
    uBiasWarm: { value: biasWarm },
    uStorefront: { value: isStorefront ? 1.0 : 0.0 },
    uCellSize: { value: new THREE.Vector2(cellWidth, cellHeight) },
    uLitThreshold: { value: litThreshold },
    uRoomDepth: { value: roomDepth },
    uParallaxEnabled: { value: isDistant ? 0.0 : 1.0 },
    uGlassTint: { value: glassColor.clone() },
    uMullionTint: { value: mullionColor.clone() },
    uSeedOffset: { value: seedOffset },
  };

  mat.userData.pressmakeFacadeUniforms = facadeUniforms;
  mat.userData.pressmakeFacadeQuality = quality;

  mat.onBeforeCompile = (shader) => {
    Object.assign(shader.uniforms, facadeUniforms);

    shader.vertexShader = shader.vertexShader
      .replace(
        "#include <common>",
        `#include <common>
varying vec3 vArchWorldPos;
varying vec3 vArchWorldNor;`,
      )
      .replace(
        "#include <worldpos_vertex>",
        `#include <worldpos_vertex>
vec4 archLocalPos = vec4( transformed, 1.0 );
mat3 archNMat = mat3( modelMatrix );
#ifdef USE_INSTANCING
  archLocalPos = instanceMatrix * archLocalPos;
  archNMat = archNMat * mat3( instanceMatrix );
#endif
vArchWorldPos = ( modelMatrix * archLocalPos ).xyz;
vArchWorldNor = normalize( archNMat * objectNormal );`,
      );

    shader.fragmentShader = shader.fragmentShader
      .replace(
        "#include <common>",
        `#include <common>
uniform float uBiasWarm;
uniform float uStorefront;
uniform vec2 uCellSize;
uniform float uLitThreshold;
uniform float uRoomDepth;
uniform float uParallaxEnabled;
uniform vec3 uGlassTint;
uniform vec3 uMullionTint;
uniform float uSeedOffset;
varying vec3 vArchWorldPos;
varying vec3 vArchWorldNor;
float archHash21( vec2 p ) {
  p = fract( p * vec2( 234.34, 435.345 ) );
  p += dot( p, p + 34.23 );
  return fract( p.x * p.y );
}`,
      )
      .replace(
        "#include <color_fragment>",
        `#include <color_fragment>
vec3 archNor = normalize( vArchWorldNor + vec3( 1e-5 ) );
vec3 aNor = abs( archNor );
float useXFace = step( aNor.z, aNor.x );
float isRoof = step( 0.72, aNor.y );
float faceU = mix( vArchWorldPos.x, vArchWorldPos.z, useXFace );
float faceV = vArchWorldPos.y;
vec2 winGrid = vec2( faceU / uCellSize.x, faceV / uCellSize.y );
vec2 winCell = floor( winGrid );
vec2 winUv = fract( winGrid );

float mullionX = step( winUv.x, 0.09 ) + step( 0.91, winUv.x );
float mullionY = step( winUv.y, 0.16 ) + step( 0.90, winUv.y );
float subMullion = step( abs( winUv.x - 0.5 ), 0.025 );
float mullionMask = clamp( mullionX + mullionY + subMullion * 0.75 + isRoof, 0.0, 1.0 );

vec3 glassBase = uGlassTint * 0.35 + vec3( 0.014, 0.026, 0.050 );
vec3 mullionBase = uMullionTint * 0.65 + vec3( 0.032, 0.040, 0.056 );
diffuseColor.rgb = mix( glassBase, mullionBase, mullionMask );`,
      )
      .replace(
        "#include <roughnessmap_fragment>",
        `#include <roughnessmap_fragment>
roughnessFactor = mix( mix( 0.07, 0.22, 1.0 - uParallaxEnabled ), 0.62, mullionMask );`,
      )
      .replace(
        "#include <emissivemap_fragment>",
        `#include <emissivemap_fragment>
vec2 seedShift = vec2( mix( 29.7, 11.3, useXFace ) + uSeedOffset, floor( vArchWorldPos.x * 0.04 ) );
float roomRnd = archHash21( winCell + seedShift );
float tintRnd = archHash21( winCell * 1.7 + vec2( 7.1 + uSeedOffset, 3.3 ) );
float blindRnd = archHash21( winCell * 2.3 + vec2( 19.4, 5.7 ) );

float isLit = smoothstep( 0.0, 0.03, roomRnd - uLitThreshold ) * ( 1.0 - isRoof );

vec2 interiorUv = winUv;
float roomDepthCue = 1.0;
if ( uParallaxEnabled > 0.5 && uRoomDepth > 0.001 ) {
  vec3 viewDirW = normalize( cameraPosition - vArchWorldPos + vec3( 1e-5 ) );
  vec3 tanU = mix( vec3( 1.0, 0.0, 0.0 ), vec3( 0.0, 0.0, 1.0 ), useXFace );
  vec3 tanV = vec3( 0.0, 1.0, 0.0 );
  float ndv = max( abs( dot( viewDirW, archNor ) ), 0.32 );
  vec2 parallaxShift = vec2( dot( viewDirW, tanU ), dot( viewDirW, tanV ) ) / ndv;
  parallaxShift = clamp( parallaxShift * uRoomDepth, vec2( -0.34 ), vec2( 0.34 ) );
  interiorUv = clamp( winUv - parallaxShift, vec2( 0.04 ), vec2( 0.96 ) );

  float backWallX = 1.0 - smoothstep( 0.34, 0.48, abs( interiorUv.x - 0.5 ) );
  float ceilingStrip = smoothstep( 0.72, 0.88, interiorUv.y ) * ( 0.75 + 0.25 * backWallX );
  float floorBounce = 1.0 - smoothstep( 0.14, 0.32, interiorUv.y );
  roomDepthCue = mix( 0.58, 1.18, clamp( backWallX * 0.65 + ceilingStrip * 0.45 - floorBounce * 0.22, 0.0, 1.0 ) );
}

float ceilingGrad = mix( 0.32, 1.15, smoothstep( 0.16, 0.88, interiorUv.y ) );
float blinds = 1.0;
float furniture = 1.0;
if ( uParallaxEnabled > 0.5 ) {
  float slat = 0.45 + 0.55 * step( 0.38, fract( winUv.y * 14.0 ) );
  blinds = mix( 1.0, slat, step( 0.45, blindRnd ) * smoothstep( 0.42, 0.88, winUv.y ) );
  furniture = mix( 0.38, 1.0, smoothstep( 0.18, 0.36, interiorUv.y + 0.08 * sin( interiorUv.x * 9.0 + roomRnd * 12.0 ) ) );
}

vec3 warmCol = vec3( 1.00, 0.68, 0.34 );
vec3 coolCol = vec3( 0.46, 0.78, 1.00 );
vec3 tealCol = vec3( 0.18, 0.88, 0.96 );
vec3 amberCol = vec3( 0.96, 0.48, 0.18 );
float warmPick = step( 0.5 - uBiasWarm * 0.32, tintRnd );
vec3 roomCol = mix( coolCol, warmCol, warmPick );
if ( tintRnd > 0.88 ) roomCol = tealCol;
else if ( tintRnd < 0.08 ) roomCol = amberCol;

float intensity = ( 0.34 + 0.56 * fract( roomRnd * 17.3 ) ) * mix( 1.0, 0.78, uStorefront );
totalEmissiveRadiance = roomCol * isLit * ceilingGrad * blinds * furniture * roomDepthCue * intensity * ( 1.0 - mullionMask );`,
      );
  };

  mat.customProgramCacheKey = () =>
    `pressmake-window-facade-v1-${quality}-${isStorefront ? 1 : 0}-${biasWarm.toFixed(2)}`;
  return mat;
}
