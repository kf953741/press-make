import * as THREE from "three";
import { attachSmoothOutline, type SmoothOutlineHandle } from "../cel-material.js";
import {
  RUNTIME_ART_RECIPE_BINDINGS,
  type BoundArtRecipe,
  type BoundArtRecipeFamilyId,
} from "../look-spec-adapter.js";
import { createSeededRng } from "../physics.js";

export type CraftRenderQuality = "high" | "balanced" | "low-capability";
export type CraftSurfaceRole = "primary" | "secondary" | "accent" | "ground" | "hero";

export interface CraftProceduralTextureOptions {
  readonly role?: CraftSurfaceRole;
  readonly seed?: number;
  readonly quality?: CraftRenderQuality;
  readonly repeat?: readonly [number, number];
  readonly baseColor?: THREE.ColorRepresentation;
  readonly accentColor?: THREE.ColorRepresentation;
}

export interface CraftProceduralTextureSet {
  readonly family: BoundArtRecipeFamilyId;
  readonly role: CraftSurfaceRole;
  readonly seed: number;
  readonly quality: CraftRenderQuality;
  readonly resolution: number;
  readonly albedoMap: THREE.Texture;
  readonly roughnessMap: THREE.Texture;
  readonly normalMap: THREE.Texture | null;
  readonly pixelDigest: string;
  dispose(): void;
}

export interface CraftMaterialOptions extends CraftProceduralTextureOptions {
  readonly recipe: BoundArtRecipe | BoundArtRecipeFamilyId;
  readonly rimStrength?: number;
  readonly rimColor?: THREE.ColorRepresentation;
  readonly roughnessOverride?: number;
  readonly metalnessOverride?: number;
  readonly flatShading?: boolean;
}

export interface CraftMaterialHandle {
  readonly material: THREE.MeshStandardMaterial;
  readonly textures: CraftProceduralTextureSet;
  readonly family: BoundArtRecipeFamilyId;
  readonly quality: CraftRenderQuality;
  readonly rimColor: string;
  readonly rimStrength: number;
  setRimStrength(strength: number): void;
  setBaseColor(color: THREE.ColorRepresentation): void;
  applyRecipe(recipeOrFamily: BoundArtRecipe | BoundArtRecipeFamilyId): void;
  dispose(): void;
}

export interface CraftSkyBackdropOptions {
  readonly radius?: number;
  readonly quality?: CraftRenderQuality;
}

export interface CraftSkyBackdropHandle {
  readonly mesh: THREE.Mesh<THREE.SphereGeometry, THREE.ShaderMaterial>;
  readonly family: BoundArtRecipeFamilyId;
  applyRecipe(recipeOrFamily: BoundArtRecipe | BoundArtRecipeFamilyId): void;
  update(focus?: readonly [number, number, number] | THREE.Vector3): void;
  dispose(): void;
}

export interface ApplyCraftFinishOptions extends Omit<CraftMaterialOptions, "recipe"> {
  readonly scene?: THREE.Scene;
  readonly enableOutline?: boolean;
  readonly outlineThickness?: number;
  readonly preserveTexturedMaterials?: boolean;
}

export interface CraftObjectFinishHandle {
  readonly materials: readonly CraftMaterialHandle[];
  readonly outline: SmoothOutlineHandle | null;
  dispose(): void;
}

interface RgbByte {
  readonly r: number;
  readonly g: number;
  readonly b: number;
}

function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

function clampByte(v: number): number {
  return Math.max(0, Math.min(255, Math.round(v)));
}

function resolveRecipe(recipeOrFamily: BoundArtRecipe | BoundArtRecipeFamilyId): BoundArtRecipe {
  return typeof recipeOrFamily === "string" ? RUNTIME_ART_RECIPE_BINDINGS[recipeOrFamily] : recipeOrFamily;
}

function resolveResolution(quality: CraftRenderQuality): number {
  switch (quality) {
    case "high":
      return 256;
    case "low-capability":
      return 64;
    default:
      return 128;
  }
}

function colorToRgb(color: THREE.ColorRepresentation): RgbByte {
  const c = new THREE.Color(color);
  return {
    r: clampByte(c.r * 255),
    g: clampByte(c.g * 255),
    b: clampByte(c.b * 255),
  };
}

function mixRgb(a: RgbByte, b: RgbByte, t: number): RgbByte {
  const k = clamp(t, 0, 1);
  return {
    r: clampByte(a.r + (b.r - a.r) * k),
    g: clampByte(a.g + (b.g - a.g) * k),
    b: clampByte(a.b + (b.b - a.b) * k),
  };
}

function fnv1aHex(bytes: Uint8Array, seed: number): string {
  let hash = (0x811c9dc5 ^ (seed >>> 0)) >>> 0;
  for (let i = 0; i < bytes.length; i += 3) {
    hash ^= bytes[i]!;
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, "0");
}

function resolveRoleColorHex(recipe: BoundArtRecipe, role: CraftSurfaceRole): string {
  switch (role) {
    case "secondary":
      return recipe.palette.secondary;
    case "accent":
      return recipe.palette.accent;
    case "ground":
      return recipe.palette.surfaceBase;
    case "hero":
      return recipe.palette.primary;
    default:
      return recipe.palette.primary;
  }
}

function buildNormalBufferFromHeight(heights: Float32Array, size: number, strength: number): Uint8Array {
  const out = new Uint8Array(size * size * 4);
  for (let y = 0; y < size; y++) {
    const yUp = (y - 1 + size) % size;
    const yDown = (y + 1) % size;
    for (let x = 0; x < size; x++) {
      const xLeft = (x - 1 + size) % size;
      const xRight = (x + 1) % size;
      const dx = (heights[y * size + xRight]! - heights[y * size + xLeft]!) * strength;
      const dy = (heights[yDown * size + x]! - heights[yUp * size + x]!) * strength;
      const nx = -dx;
      const ny = -dy;
      const nz = 1.0;
      const invLen = 1 / Math.hypot(nx, ny, nz);
      const idx = (y * size + x) * 4;
      out[idx] = clampByte((nx * invLen * 0.5 + 0.5) * 255);
      out[idx + 1] = clampByte((ny * invLen * 0.5 + 0.5) * 255);
      out[idx + 2] = clampByte((nz * invLen * 0.5 + 0.5) * 255);
      out[idx + 3] = 255;
    }
  }
  return out;
}

function createTextureFromRgba(
  rgba: Uint8Array,
  size: number,
  colorSpace: THREE.ColorSpace,
  repeat: readonly [number, number],
  drawVectorOverlay?: (ctx: CanvasRenderingContext2D, size: number) => void,
): THREE.Texture {
  if (typeof document !== "undefined") {
    const canvas = document.createElement("canvas");
    canvas.width = size;
    canvas.height = size;
    const ctx = canvas.getContext("2d");
    if (ctx) {
      if (typeof ctx.createImageData === "function" && typeof ctx.putImageData === "function") {
        const img = ctx.createImageData(size, size);
        img.data.set(rgba);
        ctx.putImageData(img, 0, 0);
      } else {
        ctx.fillStyle = `rgb(${rgba[0] ?? 128}, ${rgba[1] ?? 128}, ${rgba[2] ?? 128})`;
        ctx.fillRect(0, 0, size, size);
      }
      drawVectorOverlay?.(ctx, size);
      const tex = new THREE.CanvasTexture(canvas);
      tex.wrapS = THREE.RepeatWrapping;
      tex.wrapT = THREE.RepeatWrapping;
      tex.repeat.set(repeat[0], repeat[1]);
      tex.colorSpace = colorSpace;
      tex.needsUpdate = true;
      return tex;
    }
  }
  const tex = new THREE.DataTexture(rgba, size, size, THREE.RGBAFormat);
  tex.wrapS = THREE.RepeatWrapping;
  tex.wrapT = THREE.RepeatWrapping;
  tex.repeat.set(repeat[0], repeat[1]);
  tex.colorSpace = colorSpace;
  tex.magFilter = THREE.LinearFilter;
  tex.minFilter = THREE.LinearMipmapLinearFilter;
  tex.generateMipmaps = true;
  tex.needsUpdate = true;
  return tex;
}

/**
 * Deterministically synthesizes seeded procedural micro-albedo, roughness, and tangent-space normal maps
 * tailored to each of the 4 curated `ArtRecipe` visual families with zero external network dependencies.
 * Automatically scales texture resolution and skips heavy maps under `low-capability` software rendering.
 */
export function createCraftProceduralTextures(
  recipeOrFamily: BoundArtRecipe | BoundArtRecipeFamilyId,
  opts: CraftProceduralTextureOptions = {},
): CraftProceduralTextureSet {
  const recipe = resolveRecipe(recipeOrFamily);
  const role: CraftSurfaceRole = opts.role ?? "primary";
  const quality: CraftRenderQuality = opts.quality ?? "balanced";
  const seed = Math.floor(opts.seed ?? 1337) >>> 0;
  const size = resolveResolution(quality);
  const repeat: readonly [number, number] = opts.repeat ?? [
    recipe.materialRules.textureScale,
    recipe.materialRules.textureScale,
  ];

  const rng = createSeededRng((seed ^ (size << 8) ^ (role.charCodeAt(0) << 16) ^ recipe.family.length) >>> 0);
  const primaryRgb = colorToRgb(opts.baseColor ?? resolveRoleColorHex(recipe, role));
  const secondaryRgb = colorToRgb(recipe.palette.secondary);
  const accentRgb = colorToRgb(opts.accentColor ?? recipe.palette.accent);
  const shadowRgb = colorToRgb(recipe.palette.shadowTint);
  const highlightRgb = colorToRgb(recipe.palette.highlightWarmth);
  const [roughLo, roughHi] = recipe.materialRules.baseRoughnessRange;

  const albedo = new Uint8Array(size * size * 4);
  const roughness = new Uint8Array(size * size * 4);
  const heights = new Float32Array(size * size);

  // Pre-generate deterministic micro-speckle grid so tiled seams wrap cleanly
  const noiseGrid = new Float32Array(size * size);
  for (let i = 0; i < noiseGrid.length; i++) {
    noiseGrid[i] = rng();
  }

  let normalStrength = 2.0;

  for (let y = 0; y < size; y++) {
    const v = y / size;
    for (let x = 0; x < size; x++) {
      const u = x / size;
      const cell = y * size + x;
      const n0 = noiseGrid[cell]!;
      const nSmooth =
        (n0 +
          noiseGrid[y * size + ((x + 1) % size)]! +
          noiseGrid[((y + 1) % size) * size + x]! +
          noiseGrid[((y + 1) % size) * size + ((x + 1) % size)]!) *
        0.25;

      let rgb: RgbByte = primaryRgb;
      let roughNorm = roughLo + (roughHi - roughLo) * 0.55;
      let heightVal = nSmooth * 0.35;

      if (recipe.family === "sunlit-craft-ceramic") {
        // Wheel-thrown horizontal lathe throw grooves + mineral terracotta speckle + satin kiln glaze band
        normalStrength = 2.4;
        const groove = Math.sin(v * Math.PI * 2 * 18 + Math.sin(u * Math.PI * 2) * 0.6) * 0.5 + 0.5;
        const microClay = (n0 - 0.5) * 0.16;
        const mineralFleck = n0 > 0.965 ? 0.42 : n0 < 0.025 ? -0.25 : 0;
        const glazeMask =
          role === "ground"
            ? 0
            : clamp((Math.sin((v - 0.52) * Math.PI * 3.1) - 0.38) * 2.6, 0, 1);

        let clayColor = mixRgb(primaryRgb, highlightRgb, groove * 0.14 + Math.max(0, microClay));
        clayColor = mixRgb(clayColor, shadowRgb, Math.max(0, -microClay) + (mineralFleck > 0 ? mineralFleck * 0.55 : 0));
        if (mineralFleck < 0) {
          clayColor = mixRgb(clayColor, highlightRgb, 0.28);
        }
        rgb = glazeMask > 0.05 ? mixRgb(clayColor, accentRgb, glazeMask * 0.72) : clayColor;
        roughNorm = glazeMask > 0.05
          ? clamp(roughLo * 0.62 + (1 - glazeMask) * 0.24, 0.14, 0.92)
          : clamp(roughLo + (roughHi - roughLo) * (0.45 + groove * 0.25 + nSmooth * 0.22), 0.35, 0.95);
        heightVal = groove * 0.55 + nSmooth * 0.35 - glazeMask * 0.22;
      } else if (recipe.family === "kinetic-arcade-coastal") {
        // Bold arcade livery racing stripes / track markings + crisp surface grit
        normalStrength = 1.6;
        if (role === "ground") {
          const laneEdge = u < 0.07 || u > 0.93;
          const kerbBand = laneEdge && Math.floor(v * 8) % 2 === 0;
          const centerDash = Math.abs(u - 0.5) < 0.024 && v % 0.25 < 0.13;
          const grit = (n0 - 0.5) * 0.12;
          rgb = mixRgb(primaryRgb, shadowRgb, 0.18 + Math.max(0, -grit));
          if (kerbBand) rgb = secondaryRgb;
          else if (laneEdge) rgb = highlightRgb;
          else if (centerDash) rgb = accentRgb;
          roughNorm = clamp(roughLo + (roughHi - roughLo) * (0.65 + nSmooth * 0.25), 0.4, 0.88);
          heightVal = nSmooth * 0.45 + (laneEdge ? 0.15 : 0);
        } else {
          const stripeCenter = Math.abs(u - 0.5) < 0.085;
          const pinStripe = Math.abs(Math.abs(u - 0.5) - 0.115) < 0.016;
          const chevronPhase = (v * 6 + Math.abs(u - 0.5) * 3.5) % 1;
          const subtleSheen = Math.sin(v * Math.PI * 2) * 0.06;
          rgb = mixRgb(primaryRgb, highlightRgb, Math.max(0, subtleSheen) + nSmooth * 0.06);
          if (stripeCenter) {
            rgb = chevronPhase < 0.5 ? highlightRgb : mixRgb(highlightRgb, accentRgb, 0.35);
          } else if (pinStripe) {
            rgb = accentRgb;
          }
          roughNorm = stripeCenter
            ? clamp(roughLo * 0.72, 0.18, 0.55)
            : clamp(roughLo + (roughHi - roughLo) * (0.28 + nSmooth * 0.2), 0.22, 0.75);
          heightVal = nSmooth * 0.16 + (stripeCenter ? 0.12 : 0);
        }
      } else if (recipe.family === "tactile-clockwork-diorama") {
        // Anisotropic brushed warm brass radial/linear grain + engraved dial vignette OR satin walnut grain
        normalStrength = 2.6;
        const dx = u - 0.5;
        const dy = v - 0.5;
        const dist = Math.hypot(dx, dy);
        const angle = Math.atan2(dy, dx);
        const vignette = clamp((dist - 0.34) * 2.2, 0, 1);

        if (role === "secondary" || role === "ground") {
          // Satin walnut hardwood grain with dovetail bevel framing
          const woodWave = Math.sin(u * Math.PI * 2 * 10 + Math.sin(v * Math.PI * 2 * 3) * 1.4) * 0.5 + 0.5;
          rgb = mixRgb(primaryRgb, shadowRgb, woodWave * 0.28 + vignette * 0.32);
          rgb = mixRgb(rgb, highlightRgb, (1 - woodWave) * 0.09);
          roughNorm = clamp(roughLo + (roughHi - roughLo) * (0.55 + woodWave * 0.24), 0.38, 0.82);
          heightVal = woodWave * 0.48 + nSmooth * 0.22;
        } else {
          // Brushed brass metallic radial sheen + crisp dial tick engravings
          const radialBrush = Math.sin(dist * 96 + n0 * 1.8) * 0.5 + 0.5;
          const tickRing = Math.abs(dist - 0.39) < 0.032 && Math.cos(angle * 24) > 0.72;
          const bevelRim = Math.abs(dist - 0.45) < 0.015;
          rgb = mixRgb(primaryRgb, highlightRgb, radialBrush * 0.22);
          rgb = mixRgb(rgb, shadowRgb, vignette * 0.36 + (tickRing ? 0.48 : 0));
          if (bevelRim) rgb = mixRgb(rgb, accentRgb, 0.45);
          roughNorm = tickRing
            ? clamp(roughHi * 0.95, 0.55, 0.92)
            : clamp(roughLo + radialBrush * (roughHi - roughLo) * 0.42 + vignette * 0.12, 0.16, 0.68);
          heightVal = radialBrush * 0.32 - (tickRing ? 0.55 : 0) + (bevelRim ? 0.25 : 0);
        }
      } else {
        // atmospheric-twilight-noir: rain-slicked wet puddles, brushed dark slate, amber/cyan micro-puddle contrast
        normalStrength = 2.2;
        const puddleField =
          Math.sin(u * Math.PI * 2 * 2 + v * Math.PI * 2) * 0.5 +
          Math.cos(v * Math.PI * 2 * 3 - u * Math.PI * 2) * 0.35 +
          (nSmooth - 0.5) * 0.4;
        const isWetPuddle = puddleField > 0.26;
        const rainStreak = Math.abs(Math.sin(u * Math.PI * 2 * 28 + n0 * 2.2)) > 0.94 ? 0.18 : 0;
        const edgeGlow = role === "accent" || role === "hero" ? clamp(1 - Math.abs(v - 0.5) * 2.4, 0, 1) * 0.24 : 0;

        rgb = mixRgb(primaryRgb, shadowRgb, isWetPuddle ? 0.42 : 0.18 + nSmooth * 0.18);
        if (edgeGlow > 0.05) {
          rgb = mixRgb(rgb, accentRgb, edgeGlow);
        } else if (rainStreak > 0) {
          rgb = mixRgb(rgb, highlightRgb, rainStreak * 0.35);
        }
        roughNorm = isWetPuddle
          ? clamp(roughLo * 0.65, 0.08, 0.22)
          : clamp(roughLo + (roughHi - roughLo) * (0.55 + nSmooth * 0.32), 0.28, 0.72);
        heightVal = isWetPuddle ? 0.08 : 0.35 + nSmooth * 0.42 + rainStreak * 0.2;
      }

      const idx = cell * 4;
      albedo[idx] = rgb.r;
      albedo[idx + 1] = rgb.g;
      albedo[idx + 2] = rgb.b;
      albedo[idx + 3] = 255;

      const rByte = clampByte(roughNorm * 255);
      roughness[idx] = rByte;
      roughness[idx + 1] = rByte;
      roughness[idx + 2] = rByte;
      roughness[idx + 3] = 255;

      heights[cell] = heightVal;
    }
  }

  const digestInput = new Uint8Array(albedo.length + roughness.length);
  digestInput.set(albedo, 0);
  digestInput.set(roughness, albedo.length);
  const pixelDigest = `${recipe.family}:${role}:${quality}:${size}:${fnv1aHex(digestInput, seed)}`;

  const albedoMap = createTextureFromRgba(albedo, size, THREE.SRGBColorSpace, repeat);
  const roughnessMap = createTextureFromRgba(roughness, size, THREE.NoColorSpace, repeat);
  const normalMap =
    quality === "low-capability"
      ? null
      : createTextureFromRgba(
          buildNormalBufferFromHeight(heights, size, normalStrength),
          size,
          THREE.NoColorSpace,
          repeat,
        );

  let disposed = false;
  return {
    family: recipe.family,
    role,
    seed,
    quality,
    resolution: size,
    albedoMap,
    roughnessMap,
    normalMap,
    pixelDigest,
    dispose() {
      if (disposed) return;
      disposed = true;
      albedoMap.dispose();
      roughnessMap.dispose();
      normalMap?.dispose();
    },
  };
}

function defaultRimForFamily(recipe: BoundArtRecipe): { readonly color: string; readonly strength: number } {
  switch (recipe.family) {
    case "sunlit-craft-ceramic":
      return { color: recipe.palette.highlightWarmth, strength: 0.28 };
    case "kinetic-arcade-coastal":
      return { color: recipe.palette.highlightWarmth, strength: 0.42 };
    case "tactile-clockwork-diorama":
      return { color: recipe.palette.highlightWarmth, strength: 0.34 };
    case "atmospheric-twilight-noir":
      return { color: recipe.palette.primary, strength: 0.62 };
  }
}

function injectCraftRimShader(
  mat: THREE.MeshStandardMaterial,
  rimUniforms: {
    readonly uCraftRimColor: { value: THREE.Color };
    readonly uCraftRimStrength: { value: number };
    readonly uCraftRimPower: { value: number };
  },
): void {
  const prevCompile = mat.onBeforeCompile;
  const prevCacheKey = mat.customProgramCacheKey?.bind(mat);
  mat.customProgramCacheKey = () => `${prevCacheKey ? prevCacheKey() : "std"}::pressmake-craft-rim-v1`;
  mat.onBeforeCompile = (shader, renderer) => {
    prevCompile?.(shader, renderer);
    shader.uniforms.uCraftRimColor = rimUniforms.uCraftRimColor;
    shader.uniforms.uCraftRimStrength = rimUniforms.uCraftRimStrength;
    shader.uniforms.uCraftRimPower = rimUniforms.uCraftRimPower;

    shader.vertexShader = shader.vertexShader
      .replace(
        "#include <common>",
        `#include <common>
varying vec3 vCraftWorldNormal;
varying vec3 vCraftWorldPos;`,
      )
      .replace(
        "#include <worldpos_vertex>",
        `#include <worldpos_vertex>
vCraftWorldNormal = normalize( mat3( modelMatrix ) * objectNormal );
vCraftWorldPos = ( modelMatrix * vec4( transformed, 1.0 ) ).xyz;`,
      );

    shader.fragmentShader = shader.fragmentShader
      .replace(
        "#include <common>",
        `#include <common>
uniform vec3 uCraftRimColor;
uniform float uCraftRimStrength;
uniform float uCraftRimPower;
varying vec3 vCraftWorldNormal;
varying vec3 vCraftWorldPos;`,
      )
      .replace(
        "#include <dithering_fragment>",
        `{
  vec3 cN = normalize( vCraftWorldNormal + vec3( 1e-5 ) );
  vec3 cV = normalize( cameraPosition - vCraftWorldPos + vec3( 1e-5 ) );
  float cNdv = clamp( dot( cN, cV ), 0.0, 1.0 );
  float cRim = pow( max( 1.0 - cNdv, 1e-4 ), uCraftRimPower );
  float cBand = smoothstep( 0.28, 0.78, cRim );
  gl_FragColor.rgb += uCraftRimColor * cBand * uCraftRimStrength;
}
#include <dithering_fragment>`,
      );
  };
}

/**
 * Builds a cohesive, zero-network procedural PBR + Fresnel rim material directly from any `ArtRecipe` family.
 * Automatically degrades cleanly on `low-capability` 2-core software WebGL renderers.
 */
export function createCraftMaterial(opts: CraftMaterialOptions): CraftMaterialHandle {
  let activeRecipe = resolveRecipe(opts.recipe);
  const role: CraftSurfaceRole = opts.role ?? "primary";
  const quality: CraftRenderQuality = opts.quality ?? "balanced";
  const seed = opts.seed ?? 1337;
  let textures = createCraftProceduralTextures(activeRecipe, {
    role,
    seed,
    quality,
    ...(opts.repeat ? { repeat: opts.repeat } : {}),
    ...(opts.baseColor !== undefined ? { baseColor: opts.baseColor } : {}),
    ...(opts.accentColor !== undefined ? { accentColor: opts.accentColor } : {}),
  });

  const rimDefaults = defaultRimForFamily(activeRecipe);
  let rimStrength = opts.rimStrength ?? rimDefaults.strength;
  let rimColorHex =
    opts.rimColor !== undefined ? `#${new THREE.Color(opts.rimColor).getHexString()}` : rimDefaults.color;

  const [mLo, mHi] = activeRecipe.materialRules.baseMetalnessRange;
  const defaultMetalness =
    role === "ground"
      ? mLo
      : activeRecipe.family === "tactile-clockwork-diorama" && (role === "primary" || role === "hero")
        ? mHi * 0.92
        : (mLo + mHi) * 0.5;
  const defaultRoughness = opts.roughnessOverride ?? 1.0;

  const material = new THREE.MeshStandardMaterial({
    name: `PressMakeCraft_${activeRecipe.family}_${role}`,
    color: 0xffffff,
    map: textures.albedoMap,
    roughnessMap: textures.roughnessMap,
    ...(textures.normalMap ? { normalMap: textures.normalMap, normalScale: new THREE.Vector2(0.45, 0.45) } : {}),
    roughness: defaultRoughness,
    metalness: opts.metalnessOverride ?? defaultMetalness,
    envMapIntensity: quality === "low-capability" ? 0.85 : activeRecipe.lightingRig.iblIntensity * 1.15,
    flatShading: Boolean(opts.flatShading),
  });
  material.userData.pressmakeCraftFamily = activeRecipe.family;
  material.userData.pressmakeCraftRole = role;
  material.userData.pressmakeCraftQuality = quality;

  const rimUniforms = {
    uCraftRimColor: { value: new THREE.Color(rimColorHex) },
    uCraftRimStrength: { value: quality === "low-capability" ? 0 : rimStrength },
    uCraftRimPower: { value: activeRecipe.family === "atmospheric-twilight-noir" ? 2.4 : 2.9 },
  };
  if (quality !== "low-capability" && rimStrength > 0.001) {
    injectCraftRimShader(material, rimUniforms);
  }

  let disposed = false;

  return {
    material,
    get textures() {
      return textures;
    },
    get family() {
      return activeRecipe.family;
    },
    quality,
    get rimColor() {
      return rimColorHex;
    },
    get rimStrength() {
      return rimStrength;
    },
    setRimStrength(next: number) {
      if (disposed || !Number.isFinite(next)) return;
      rimStrength = clamp(next, 0, 2);
      rimUniforms.uCraftRimStrength.value = quality === "low-capability" ? 0 : rimStrength;
    },
    setBaseColor(color: THREE.ColorRepresentation) {
      if (disposed) return;
      material.color.set(color);
      material.needsUpdate = true;
    },
    applyRecipe(nextRecipeOrFamily: BoundArtRecipe | BoundArtRecipeFamilyId) {
      if (disposed) return;
      const nextRecipe = resolveRecipe(nextRecipeOrFamily);
      const nextTextures = createCraftProceduralTextures(nextRecipe, {
        role,
        seed,
        quality,
        ...(opts.repeat ? { repeat: opts.repeat } : {}),
        ...(opts.accentColor !== undefined ? { accentColor: opts.accentColor } : {}),
      });
      textures.dispose();
      textures = nextTextures;
      activeRecipe = nextRecipe;
      material.map = textures.albedoMap;
      material.roughnessMap = textures.roughnessMap;
      material.normalMap = textures.normalMap;
      const [nextMLo, nextMHi] = nextRecipe.materialRules.baseMetalnessRange;
      material.metalness =
        opts.metalnessOverride ??
        (role === "ground"
          ? nextMLo
          : nextRecipe.family === "tactile-clockwork-diorama" && (role === "primary" || role === "hero")
            ? nextMHi * 0.92
            : (nextMLo + nextMHi) * 0.5);
      const nextRim = defaultRimForFamily(nextRecipe);
      rimColorHex = nextRim.color;
      rimStrength = opts.rimStrength ?? nextRim.strength;
      rimUniforms.uCraftRimColor.value.set(rimColorHex);
      rimUniforms.uCraftRimStrength.value = quality === "low-capability" ? 0 : rimStrength;
      rimUniforms.uCraftRimPower.value = nextRecipe.family === "atmospheric-twilight-noir" ? 2.4 : 2.9;
      material.userData.pressmakeCraftFamily = nextRecipe.family;
      material.needsUpdate = true;
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      textures.dispose();
      material.dispose();
    },
  };
}

/**
 * Creates a lightweight, zero-network gradient sky backdrop dome driven directly by `ArtRecipe.palette`,
 * giving every visual family an instant atmospheric horizon and silhouette separation without external HDRIs.
 */
export function createCraftSkyBackdrop(
  scene: THREE.Scene,
  recipeOrFamily: BoundArtRecipe | BoundArtRecipeFamilyId,
  opts: CraftSkyBackdropOptions = {},
): CraftSkyBackdropHandle {
  let activeRecipe = resolveRecipe(recipeOrFamily);
  const quality: CraftRenderQuality = opts.quality ?? "balanced";
  const radius = Math.max(40, opts.radius ?? 420);
  const segs = quality === "low-capability" ? 16 : 28;

  const geometry = new THREE.SphereGeometry(radius, segs, Math.max(10, Math.floor(segs * 0.65)));
  const material = new THREE.ShaderMaterial({
    name: `PressMakeCraftSky_${activeRecipe.family}`,
    side: THREE.BackSide,
    depthWrite: false,
    fog: false,
    uniforms: {
      uZenith: { value: new THREE.Color(activeRecipe.palette.skyZenith) },
      uHorizon: { value: new THREE.Color(activeRecipe.palette.skyHorizon) },
      uGround: { value: new THREE.Color(activeRecipe.palette.fogColor) },
      uSunGlow: { value: new THREE.Color(activeRecipe.palette.highlightWarmth) },
      uSunDir: {
        value: new THREE.Vector3(
          activeRecipe.lightingRig.sunDirection[0],
          activeRecipe.lightingRig.sunDirection[1],
          activeRecipe.lightingRig.sunDirection[2],
        ).normalize(),
      },
      uNocturnal: { value: activeRecipe.lightingRig.lighting === "nocturnal" ? 1.0 : 0.0 },
    },
    vertexShader: /* glsl */ `
      varying vec3 vLocalDir;
      void main() {
        vLocalDir = normalize( position );
        gl_Position = projectionMatrix * modelViewMatrix * vec4( position, 1.0 );
      }
    `,
    fragmentShader: /* glsl */ `
      uniform vec3 uZenith;
      uniform vec3 uHorizon;
      uniform vec3 uGround;
      uniform vec3 uSunGlow;
      uniform vec3 uSunDir;
      uniform float uNocturnal;
      varying vec3 vLocalDir;
      void main() {
        vec3 dir = normalize( vLocalDir + vec3( 1e-5 ) );
        float elev = clamp( dir.y, -1.0, 1.0 );
        float upperT = smoothstep( 0.0, 0.72, max( elev, 0.0 ) );
        float lowerT = smoothstep( 0.0, 0.35, max( -elev, 0.0 ) );
        vec3 sky = mix( uHorizon, uZenith, upperT );
        sky = mix( sky, uGround, lowerT );
        float sunAlign = max( dot( dir, normalize( uSunDir + vec3( 1e-5 ) ) ), 0.0 );
        float glow = pow( max( sunAlign, 1e-4 ), 5.5 ) * mix( 0.34, 0.22, uNocturnal );
        float horizonBand = ( 1.0 - smoothstep( 0.0, 0.22, abs( elev ) ) ) * mix( 0.14, 0.22, uNocturnal );
        sky += uSunGlow * ( glow + horizonBand );
        gl_FragColor = vec4( sky, 1.0 );
      }
    `,
  });

  const mesh = new THREE.Mesh(geometry, material);
  mesh.name = "PressMakeCraftSkyBackdrop";
  mesh.userData.pressmakeRole = "sky";
  mesh.frustumCulled = false;
  mesh.renderOrder = -10;
  scene.add(mesh);

  let disposed = false;

  return {
    mesh,
    get family() {
      return activeRecipe.family;
    },
    applyRecipe(nextRecipeOrFamily) {
      if (disposed) return;
      activeRecipe = resolveRecipe(nextRecipeOrFamily);
      (material.uniforms.uZenith!.value as THREE.Color).set(activeRecipe.palette.skyZenith);
      (material.uniforms.uHorizon!.value as THREE.Color).set(activeRecipe.palette.skyHorizon);
      (material.uniforms.uGround!.value as THREE.Color).set(activeRecipe.palette.fogColor);
      (material.uniforms.uSunGlow!.value as THREE.Color).set(activeRecipe.palette.highlightWarmth);
      (material.uniforms.uSunDir!.value as THREE.Vector3)
        .set(
          activeRecipe.lightingRig.sunDirection[0],
          activeRecipe.lightingRig.sunDirection[1],
          activeRecipe.lightingRig.sunDirection[2],
        )
        .normalize();
      material.uniforms.uNocturnal!.value = activeRecipe.lightingRig.lighting === "nocturnal" ? 1.0 : 0.0;
    },
    update(focus) {
      if (disposed || !focus) return;
      if (focus instanceof THREE.Vector3) {
        mesh.position.set(focus.x, focus.y * 0.2, focus.z);
      } else {
        mesh.position.set(focus[0], focus[1] * 0.2, focus[2]);
      }
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      mesh.removeFromParent();
      geometry.dispose();
      material.dispose();
    },
  };
}

/**
 * Applies a cohesive `ArtRecipe` procedural craft finish + optional smooth outline onto any Object3D tree,
 * skipping already-textured meshes when `preserveTexturedMaterials !== false`.
 */
export function applyCraftFinishToObject(
  object: THREE.Object3D,
  recipeOrFamily: BoundArtRecipe | BoundArtRecipeFamilyId,
  opts: ApplyCraftFinishOptions = {},
): CraftObjectFinishHandle {
  const recipe = resolveRecipe(recipeOrFamily);
  const quality = opts.quality ?? "balanced";
  const preserveTextured = opts.preserveTexturedMaterials ?? true;
  const craftMat = createCraftMaterial({
    ...opts,
    recipe,
    quality,
  });

  const originals = new Map<THREE.Mesh, THREE.Material | THREE.Material[]>();
  object.traverse((node) => {
    const mesh = node as THREE.Mesh;
    if (!mesh.isMesh) return;
    const mat = Array.isArray(mesh.material) ? mesh.material[0] : mesh.material;
    if (preserveTextured && mat && (mat as THREE.MeshStandardMaterial).map instanceof THREE.Texture) {
      return;
    }
    originals.set(mesh, mesh.material);
    mesh.material = craftMat.material;
    mesh.castShadow = true;
    mesh.receiveShadow = true;
  });

  const wantOutline =
    (opts.enableOutline ?? recipe.materialRules.outlines === "hero-and-landmarks") &&
    quality !== "low-capability";
  const outline = wantOutline
    ? attachSmoothOutline(object, {
        ...(opts.scene ? { scene: opts.scene } : {}),
        thickness: opts.outlineThickness ?? 0.72,
        color: recipe.palette.shadowTint,
      })
    : null;

  let disposed = false;
  return {
    materials: [craftMat],
    outline,
    dispose() {
      if (disposed) return;
      disposed = true;
      outline?.dispose();
      for (const [mesh, orig] of originals) {
        mesh.material = orig;
      }
      originals.clear();
      craftMat.dispose();
    },
  };
}
