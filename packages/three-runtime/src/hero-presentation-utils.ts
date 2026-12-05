import * as THREE from "three";
import type { ActorLoadStatus } from "./actor-loader.js";
import type { CelLightingController } from "./cel-material.js";
import type { CinemaLookPreset } from "./render-pipeline.js";
import type { ActorContract } from "./rig-ik.js";
import type { VfxVec3Like } from "./stylized-vfx.js";

export type HeroLookMode = CinemaLookPreset | "pbr";
export type HeroAssetKind = "vehicle" | "character" | "prop";
export type HeroRigStatus =
  | "articulated-wheels"
  | "skinned-rig"
  | "fused-single-mesh"
  | "static-prop";
export type HeroWheelFallbackMode = "none" | "accent-rims" | "auto";

export interface HeroActorContract extends ActorContract {
  readonly wheelNodes?: readonly string[];
  readonly wheelNodeIndices?: readonly number[];
  readonly meshCount?: number;
  readonly materialCount?: number;
  readonly rigStatus?: HeroRigStatus;
}

export interface HeroWheelRigInfo {
  readonly rigStatus: HeroRigStatus;
  readonly articulated: boolean;
  readonly wheelCount: number;
  readonly frontWheelCount: number;
  readonly rearWheelCount: number;
  readonly wheelNodeNames: readonly string[];
  readonly usingFallbackAccents: boolean;
  readonly frontSteerPivots: readonly THREE.Group[];
  readonly wheelSpinPivots: readonly THREE.Group[];
  readonly wheelRadius: number;
}

export interface HeroMotionState {
  readonly speed: number;
  readonly steer?: number;
  readonly slip?: number;
  readonly brake?: number;
  readonly boost?: number;
  readonly dt: number;
  readonly groundNormal?: VfxVec3Like;
  readonly reducedMotion?: boolean;
}

export interface HeroPresentationInfo {
  readonly assetKind: HeroAssetKind;
  readonly rigStatus: HeroRigStatus;
  readonly triangleCount: number;
  readonly wheelCount: number;
  readonly texturesPreserved: number;
  readonly meshCount: number;
  readonly materialCount: number;
  readonly loadStatus: ActorLoadStatus;
  readonly articulatedWheels: boolean;
  readonly usingFallbackAccents: boolean;
  readonly outlineCount: number;
  readonly outlineThickness: number;
  readonly hasContactShadow: boolean;
  readonly hasHeadlightHaze: boolean;
  readonly hasTaillightGlow: boolean;
}

export interface HeroLocalTransformSnapshot {
  readonly node: THREE.Object3D;
  readonly parent: THREE.Object3D | null;
  readonly siblingIndex: number;
  readonly position: THREE.Vector3;
  readonly rotation: THREE.Euler;
  readonly scale: THREE.Vector3;
  readonly matrix: THREE.Matrix4;
  readonly matrixAutoUpdate: boolean;
}

export interface HeroLocalBoundsResult {
  readonly bounds: Map<THREE.Object3D, THREE.Box3>;
  readonly matrices: Map<THREE.Object3D, THREE.Matrix4>;
  readonly modelBox: THREE.Box3;
}

export function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

export function readVec3(src: VfxVec3Like, out: THREE.Vector3): THREE.Vector3 {
  if (src instanceof THREE.Vector3) return out.copy(src);
  return out.set(src[0], src[1], src[2]);
}

export function isAuthoredOutline(mesh: THREE.Mesh): boolean {
  const materials = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
  return (
    /outline|ink[_ -]?shell/i.test(mesh.name) ||
    mesh.userData.pressmakeOutline === true ||
    mesh.userData.__pressmakeOutline === true ||
    materials.every((material) => material.side === THREE.BackSide && !material.transparent)
  );
}

export function snapshotLocalTransform(node: THREE.Object3D): HeroLocalTransformSnapshot {
  return {
    node,
    parent: node.parent,
    siblingIndex: node.parent?.children.indexOf(node) ?? -1,
    position: node.position.clone(),
    rotation: node.rotation.clone(),
    scale: node.scale.clone(),
    matrix: node.matrix.clone(),
    matrixAutoUpdate: node.matrixAutoUpdate,
  };
}

export function restoreLocalTransform(snapshot: HeroLocalTransformSnapshot): void {
  const { node, parent, siblingIndex, position, rotation, scale, matrix, matrixAutoUpdate } = snapshot;
  node.removeFromParent();
  if (parent) {
    parent.add(node);
    const addedIndex = parent.children.indexOf(node);
    if (addedIndex >= 0 && addedIndex !== siblingIndex) {
      parent.children.splice(addedIndex, 1);
      parent.children.splice(siblingIndex, 0, node);
    }
  }
  node.position.copy(position);
  node.rotation.copy(rotation);
  node.scale.copy(scale);
  node.matrix.copy(matrix);
  node.matrixAutoUpdate = matrixAutoUpdate;
  node.matrixWorldNeedsUpdate = true;
}

export function collectHeroLocalBounds(model: THREE.Object3D): HeroLocalBoundsResult {
  const bounds = new Map<THREE.Object3D, THREE.Box3>();
  const matrices = new Map<THREE.Object3D, THREE.Matrix4>();
  const visit = (node: THREE.Object3D, parentMatrix: THREE.Matrix4): THREE.Box3 => {
    const box = new THREE.Box3();
    const mesh = node as THREE.Mesh;
    if (
      (mesh.isMesh && isAuthoredOutline(mesh)) ||
      ["vfx", "effect", "contact-shadow"].includes(node.userData.pressmakeRole)
    ) {
      return box;
    }
    if (node.matrixAutoUpdate) node.updateMatrix();
    const matrix = new THREE.Matrix4().multiplyMatrices(parentMatrix, node.matrix);
    matrices.set(node, matrix);
    if (mesh.isMesh && mesh.geometry) {
      const bounded = mesh as THREE.SkinnedMesh | THREE.InstancedMesh;
      if ((mesh as THREE.SkinnedMesh).isSkinnedMesh || (mesh as THREE.InstancedMesh).isInstancedMesh) {
        bounded.computeBoundingBox();
        if (bounded.boundingBox) box.copy(bounded.boundingBox).applyMatrix4(matrix);
      } else {
        if (!mesh.geometry.boundingBox) mesh.geometry.computeBoundingBox();
        if (mesh.geometry.boundingBox) box.copy(mesh.geometry.boundingBox).applyMatrix4(matrix);
      }
    }
    for (const child of node.children) box.union(visit(child, matrix));
    bounds.set(node, box);
    return box;
  };
  const modelBox = visit(model, new THREE.Matrix4());
  return { bounds, matrices, modelBox };
}

export function collectMaterialPbrTextures(mat: THREE.Material): THREE.Texture[] {
  const std = mat as THREE.MeshStandardMaterial & THREE.MeshPhysicalMaterial;
  const candidates = [
    std.map,
    std.normalMap,
    std.roughnessMap,
    std.metalnessMap,
    std.emissiveMap,
    std.aoMap,
    std.alphaMap,
    std.bumpMap,
    std.clearcoatMap,
    std.clearcoatNormalMap,
    std.clearcoatRoughnessMap,
  ];
  const out: THREE.Texture[] = [];
  for (const t of candidates) {
    if (t instanceof THREE.Texture) out.push(t);
  }
  return out;
}

export function countMeshTriangles(mesh: THREE.Mesh): number {
  const geo = mesh.geometry;
  if (!geo) return 0;
  const idx = geo.getIndex();
  if (idx) return Math.floor(idx.count / 3);
  const pos = geo.getAttribute("position");
  return pos ? Math.floor(pos.count / 3) : 0;
}

/**
 * Contrast-preserving stylized specular/rim upgrade for textured PBR assets (e.g. Voxa3D GLBs).
 * Preserves ALL existing PBR maps (albedo, normal, roughness, metalness, emissive, alphaTest/transparent),
 * deep darks, and albedo saturation while adding a crisp sunlit Fresnel rim kiss so textured heroes
 * never wash out into flat monochrome pastel paint.
 */
export function applyContrastPreservingStylizedRim(
  mat: THREE.MeshStandardMaterial,
  lighting: CelLightingController,
): void {
  if (mat.userData.__pressmakeHeroStylized) return;
  mat.userData.__pressmakeHeroStylized = true;
  mat.envMapIntensity = Math.max(mat.envMapIntensity ?? 1, 1.22);
  if (!mat.roughnessMap && Number.isFinite(mat.roughness)) {
    mat.roughness = Math.min(mat.roughness, 0.54);
  }

  const prevCompile = mat.onBeforeCompile;
  const prevCacheKey = mat.customProgramCacheKey?.bind(mat);
  mat.customProgramCacheKey = () =>
    `${prevCacheKey ? prevCacheKey() : "std"}::pressmake-hero-contrast-cel-v1`;
  mat.onBeforeCompile = (shader, renderer) => {
    prevCompile?.(shader, renderer);
    shader.uniforms.uHeroSunDirWorld = lighting.uniforms.uSunDirWorld;
    shader.uniforms.uHeroRimColor = { value: new THREE.Color("#ffd682") };

    shader.vertexShader = shader.vertexShader
      .replace(
        "#include <common>",
        `#include <common>
varying vec3 vHeroWorldNormal;
varying vec3 vHeroWorldPos;`,
      )
      .replace(
        "#include <worldpos_vertex>",
        `#include <worldpos_vertex>
vHeroWorldNormal = normalize( mat3( modelMatrix ) * objectNormal );
vHeroWorldPos = ( modelMatrix * vec4( transformed, 1.0 ) ).xyz;`,
      );

    shader.fragmentShader = shader.fragmentShader
      .replace(
        "#include <common>",
        `#include <common>
uniform vec3 uHeroSunDirWorld;
uniform vec3 uHeroRimColor;
varying vec3 vHeroWorldNormal;
varying vec3 vHeroWorldPos;`,
      )
      .replace(
        "#include <dithering_fragment>",
        `{
  vec3 hN = normalize( vHeroWorldNormal + vec3( 1e-5 ) );
  vec3 hV = normalize( cameraPosition - vHeroWorldPos + vec3( 1e-5 ) );
  float hNdv = clamp( dot( hN, hV ), 0.0, 1.0 );
  float hNdl = dot( hN, normalize( uHeroSunDirWorld + vec3( 1e-5 ) ) );
  // Gentle contrast & saturation preserve deep shadows and baked paint detail without washing out.
  float luma = dot( gl_FragColor.rgb, vec3( 0.299, 0.587, 0.114 ) );
  vec3 sat = mix( vec3( luma ), gl_FragColor.rgb, 1.08 );
  gl_FragColor.rgb = max( vec3( 0.0 ), sat );
  float fres = pow( max( 1.0 - hNdv, 1e-4 ), 2.6 );
  float rimBand = smoothstep( 0.34, 0.62, fres ) * smoothstep( -0.25, 0.45, hNdl + 0.2 );
  gl_FragColor.rgb += uHeroRimColor * rimBand * 0.28;
}
#include <dithering_fragment>`,
      );
  };
  mat.needsUpdate = true;
}

export function upgradeTexturedMaterialForUnboundNeon(
  orig: THREE.MeshStandardMaterial,
): THREE.MeshPhysicalMaterial {
  if (orig instanceof THREE.MeshPhysicalMaterial) {
    orig.clearcoat = Math.max(orig.clearcoat ?? 0, 0.85);
    orig.clearcoatRoughness = Math.min(orig.clearcoatRoughness ?? 0.12, 0.06);
    orig.envMapIntensity = Math.max(orig.envMapIntensity ?? 1, 1.55);
    orig.needsUpdate = true;
    return orig;
  }
  const phys = new THREE.MeshPhysicalMaterial({
    name: orig.name,
    color: orig.color.clone(),
    map: orig.map,
    normalMap: orig.normalMap,
    normalScale: orig.normalScale.clone(),
    roughnessMap: orig.roughnessMap,
    metalnessMap: orig.metalnessMap,
    emissive: orig.emissive.clone(),
    emissiveMap: orig.emissiveMap,
    emissiveIntensity: orig.emissiveIntensity,
    aoMap: orig.aoMap,
    aoMapIntensity: orig.aoMapIntensity,
    alphaMap: orig.alphaMap,
    bumpMap: orig.bumpMap,
    bumpScale: orig.bumpScale,
    alphaTest: orig.alphaTest,
    transparent: orig.transparent,
    opacity: orig.opacity,
    side: orig.side,
    roughness: orig.roughnessMap ? orig.roughness : Math.min(orig.roughness, 0.32),
    metalness: orig.metalnessMap ? orig.metalness : Math.max(orig.metalness, 0.35),
    clearcoat: 0.88,
    clearcoatRoughness: 0.06,
    envMapIntensity: Math.max(orig.envMapIntensity ?? 1, 1.55),
  });
  phys.userData.__pressmakeOwnedMaterial = true;
  return phys;
}

export function createFeatheredContactShadowTexture(
  look: HeroLookMode,
  includeCornerPads = false,
): THREE.Texture {
  const isCel = look === "stylized-cel";
  if (typeof document !== "undefined") {
    const canvas = document.createElement("canvas");
    canvas.width = 256;
    canvas.height = 512;
    const ctx = canvas.getContext("2d");
    if (ctx) {
      ctx.clearRect(0, 0, 256, 512);
      const grad = ctx.createRadialGradient(128, 256, 22, 128, 256, 122);
      if (isCel) {
        grad.addColorStop(0.0, "rgba(18, 22, 42, 0.72)");
        grad.addColorStop(0.55, "rgba(22, 26, 48, 0.40)");
        grad.addColorStop(0.84, "rgba(24, 30, 52, 0.12)");
        grad.addColorStop(1.0, "rgba(24, 30, 52, 0.0)");
      } else {
        grad.addColorStop(0.0, "rgba(0, 0, 0, 0.96)");
        grad.addColorStop(0.58, "rgba(0, 0, 0, 0.88)");
        grad.addColorStop(0.84, "rgba(0, 0, 0, 0.38)");
        grad.addColorStop(1.0, "rgba(0, 0, 0, 0.0)");
      }
      ctx.save();
      ctx.translate(128, 256);
      ctx.scale(1.0, 1.88);
      ctx.translate(-128, -256);
      ctx.fillStyle = grad;
      ctx.fillRect(0, 0, 256, 512);
      ctx.restore();

      if (!isCel && includeCornerPads) {
        const cornerPads: readonly [number, number][] = [
          [56, 134],
          [200, 134],
          [56, 376],
          [200, 376],
        ];
        for (const [tx, ty] of cornerPads) {
          const tg = ctx.createRadialGradient(tx, ty, 6, tx, ty, 38);
          tg.addColorStop(0, "rgba(0, 0, 0, 1.0)");
          tg.addColorStop(0.65, "rgba(0, 0, 0, 0.82)");
          tg.addColorStop(1, "rgba(0, 0, 0, 0.0)");
          ctx.fillStyle = tg;
          ctx.beginPath();
          ctx.ellipse(tx, ty, 32, 46, 0, 0, Math.PI * 2);
          ctx.fill();
        }
      }

      const tex = new THREE.CanvasTexture(canvas);
      tex.needsUpdate = true;
      return tex;
    }
  }

  // Deterministic radial-feathered DataTexture fallback for headless/Node environments (zero hard edges).
  const w = 64;
  const h = 128;
  const data = new Uint8Array(w * h * 4);
  const rCol = isCel ? 30 : 4;
  const gCol = isCel ? 25 : 5;
  const bCol = isCel ? 62 : 10;
  const peak = isCel ? 0.84 : 0.96;
  for (let y = 0; y < h; y++) {
    const ny = ((y + 0.5) / h) * 2 - 1;
    for (let x = 0; x < w; x++) {
      const nx = ((x + 0.5) / w) * 2 - 1;
      const d = Math.hypot(nx, ny);
      const alpha = d >= 1 ? 0 : peak * Math.pow(Math.max(0, 1 - d * d), 1.65);
      const idx = (y * w + x) * 4;
      data[idx] = rCol;
      data[idx + 1] = gCol;
      data[idx + 2] = bCol;
      data[idx + 3] = Math.round(clamp(alpha, 0, 1) * 255);
    }
  }
  const dt = new THREE.DataTexture(data, w, h, THREE.RGBAFormat);
  dt.needsUpdate = true;
  return dt;
}

export function buildContactShadowMesh(
  look: HeroLookMode,
  opacity?: number,
  includeCornerPads = false,
): { mesh: THREE.Mesh; texture: THREE.Texture } {
  const texture = createFeatheredContactShadowTexture(look, includeCornerPads);
  const geo = new THREE.PlaneGeometry(1, 1);
  geo.rotateX(-Math.PI / 2);
  const mat = new THREE.MeshBasicMaterial({
    map: texture,
    transparent: true,
    opacity: opacity ?? (look === "stylized-cel" ? 0.92 : 0.96),
    depthWrite: false,
    polygonOffset: true,
    polygonOffsetFactor: -1,
  });
  const mesh = new THREE.Mesh(geo, mat);
  mesh.name = "HeroContactShadow";
  mesh.userData.pressmakeRole = "contact-shadow";
  mesh.position.set(0, 0.022, 0);
  mesh.renderOrder = 2;
  mesh.scale.set(2.55, 1, 4.9);
  return { mesh, texture };
}
