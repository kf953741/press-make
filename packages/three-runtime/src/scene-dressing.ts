import * as THREE from "three";
import { GLTFLoader } from "three/addons/loaders/GLTFLoader.js";
import type { SplineRoadTrack } from "./arcade-car-physics.js";
import type { AtmosphericSkyRig } from "./atmosphere.js";
import {
  attachSmoothOutline,
  computeSmoothNormalsAttribute,
  createStylizedCelMaterial,
  getCelLightingController,
  type CelLightingController,
  type SmoothOutlineHandle,
  type SmoothOutlineOptions,
  type Vec3Like,
} from "./cel-material.js";
import { createWindowFacadeMaterial } from "./facade-material.js";
import { sampleRenderedOceanHeight } from "./ocean-surface.js";
import { createSeededRng } from "./physics.js";
import type { CinemaLookPreset } from "./render-pipeline.js";

export interface ProceduralTextureSet {
  readonly limestone: THREE.CanvasTexture | null;
  readonly marineHull: THREE.CanvasTexture | null;
  readonly weatheredDeck: THREE.CanvasTexture | null;
  dispose(): void;
}

function makeCanvasTexture(
  size: number,
  draw: (ctx: CanvasRenderingContext2D, size: number) => void,
  repeatX = 1,
  repeatY = 1,
): THREE.CanvasTexture | null {
  if (typeof document === "undefined") return null;
  const canvas = document.createElement("canvas");
  canvas.width = canvas.height = size;
  const ctx = canvas.getContext("2d");
  if (!ctx) return null;
  draw(ctx, size);
  const tex = new THREE.CanvasTexture(canvas);
  tex.wrapS = tex.wrapT = THREE.RepeatWrapping;
  tex.repeat.set(repeatX, repeatY);
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}

/**
 * Generates crisp seeded procedural PBR surface textures (weathered limestone strata,
 * vermilion marine hull lacquer, sunlit teak deck planks) with zero external network assets.
 */
export function createProceduralTextureSet(seed = 42): ProceduralTextureSet {
  const rng = createSeededRng(seed ^ 0x39c12);

  const limestone = makeCanvasTexture(
    256,
    (ctx, s) => {
      ctx.fillStyle = "#dfd5bf";
      ctx.fillRect(0, 0, s, s);
      // Stratified coastal limestone bands
      for (let y = 0; y < s; y += 6) {
        const shade = 205 + Math.floor((Math.sin(y * 0.11) + rng() * 0.6) * 18);
        ctx.fillStyle = `rgb(${shade}, ${shade - 9}, ${shade - 26})`;
        ctx.fillRect(0, y, s, 6);
      }
      // Mineral speckles & weathering cracks
      for (let i = 0; i < 420; i++) {
        const x = rng() * s;
        const y = rng() * s;
        const w = 2 + rng() * 14;
        const h = 1 + rng() * 3;
        ctx.fillStyle = rng() > 0.5 ? "rgba(116,102,82,0.22)" : "rgba(255,248,232,0.28)";
        ctx.fillRect(x, y, w, h);
      }
    },
    3,
    3,
  );

  const marineHull = makeCanvasTexture(
    256,
    (ctx, s) => {
      const grad = ctx.createLinearGradient(0, 0, 0, s);
      grad.addColorStop(0, "#ef4c33");
      grad.addColorStop(0.55, "#d93822");
      grad.addColorStop(1, "#a32215");
      ctx.fillStyle = grad;
      ctx.fillRect(0, 0, s, s);
      ctx.fillStyle = "#fff4df";
      ctx.fillRect(0, Math.floor(s * 0.44), s, 14);
      ctx.fillStyle = "#f2b84b";
      ctx.fillRect(0, Math.floor(s * 0.44) + 14, s, 5);
    },
    1,
    1,
  );

  const weatheredDeck = makeCanvasTexture(
    256,
    (ctx, s) => {
      ctx.fillStyle = "#b8824d";
      ctx.fillRect(0, 0, s, s);
      const planks = 8;
      const pw = s / planks;
      for (let i = 0; i < planks; i++) {
        const tone = 165 + Math.floor((rng() - 0.5) * 26);
        ctx.fillStyle = `rgb(${tone}, ${Math.floor(tone * 0.69)}, ${Math.floor(tone * 0.41)})`;
        ctx.fillRect(i * pw + 1, 0, pw - 2, s);
        ctx.fillStyle = "rgba(44, 24, 12, 0.45)";
        ctx.fillRect(i * pw, 0, 1.5, s);
      }
    },
    1,
    2,
  );

  return {
    limestone,
    marineHull,
    weatheredDeck,
    dispose() {
      limestone?.dispose();
      marineHull?.dispose();
      weatheredDeck?.dispose();
    },
  };
}

export interface VolumetricBeaconHandle {
  readonly root: THREE.Group;
  setLit(lit: boolean, progress?: number): void;
  update(dt: number, time: number): void;
  dispose(): void;
}

/**
 * Iconic lighthouse lantern + sweeping volumetric additive light beam + pulsing halo ring.
 * Smoothly shifts from muted storm-blue standby into a radiant warm-gold beacon on relight.
 */
export function createVolumetricBeacon(
  scene: THREE.Scene,
  opts: {
    readonly position: readonly [number, number, number];
    readonly beamLength?: number;
    readonly beamRadius?: number;
    readonly initialLit?: boolean;
  },
): VolumetricBeaconHandle {
  const root = new THREE.Group();
  root.position.set(opts.position[0], opts.position[1], opts.position[2]);

  const beamLength = opts.beamLength ?? 78;
  const beamRadius = opts.beamRadius ?? 11.5;

  const orbGeo = new THREE.SphereGeometry(1.75, 18, 14);
  const orbMat = new THREE.MeshBasicMaterial({ color: 0x67b7e1 });
  const orb = new THREE.Mesh(orbGeo, orbMat);
  root.add(orb);

  // Soft dual sweeping volumetric light cones with smooth radial/axial fade (zero hard edges!)
  const beamPivot = new THREE.Group();
  const coneGeo = new THREE.ConeGeometry(beamRadius, beamLength, 28, 1, true);
  coneGeo.translate(0, -beamLength * 0.5, 0);
  coneGeo.rotateX(Math.PI * 0.5);

  const beamMat = new THREE.ShaderMaterial({
    transparent: true,
    depthWrite: false,
    blending: THREE.AdditiveBlending,
    side: THREE.DoubleSide,
    uniforms: {
      uColor: { value: new THREE.Color(0xffd27a) },
      uOpacity: { value: 0.0 },
    },
    vertexShader: /* glsl */ `
      varying vec2 vUv;
      varying vec3 vNormalView;
      varying vec3 vViewDir;
      void main() {
        vUv = uv;
        vec4 mvPos = modelViewMatrix * vec4(position, 1.0);
        vNormalView = normalize(normalMatrix * normal);
        vViewDir = normalize(-mvPos.xyz);
        gl_Position = projectionMatrix * mvPos;
      }
    `,
    fragmentShader: /* glsl */ `
      uniform vec3 uColor;
      uniform float uOpacity;
      varying vec2 vUv;
      varying vec3 vNormalView;
      varying vec3 vViewDir;
      void main() {
        float axial = smoothstep(0.0, 0.88, vUv.y) * (1.0 - smoothstep(0.92, 1.0, vUv.y));
        float edgeSoft = pow(abs(dot(normalize(vNormalView), normalize(vViewDir))), 1.6);
        float a = axial * edgeSoft * uOpacity;
        gl_FragColor = vec4(uColor, a);
      }
    `,
  });
  const coneA = new THREE.Mesh(coneGeo, beamMat);
  const coneB = new THREE.Mesh(coneGeo, beamMat);
  coneB.rotation.y = Math.PI;
  beamPivot.add(coneA, coneB);
  root.add(beamPivot);

  // Subtle soft-faded sky halo column (never a solid hard laser needle!)
  const pillarGeo = new THREE.CylinderGeometry(1.1, 2.8, 44, 18, 1, true);
  const pillarMat = new THREE.ShaderMaterial({
    transparent: true,
    depthWrite: false,
    blending: THREE.AdditiveBlending,
    side: THREE.DoubleSide,
    uniforms: {
      uColor: { value: new THREE.Color(0x52c8e8) },
      uOpacity: { value: 0.22 },
    },
    vertexShader: /* glsl */ `
      varying vec2 vUv;
      varying vec3 vN;
      varying vec3 vV;
      void main() {
        vUv = uv;
        vec4 mv = modelViewMatrix * vec4(position, 1.0);
        vN = normalize(normalMatrix * normal);
        vV = normalize(-mv.xyz);
        gl_Position = projectionMatrix * mv;
      }
    `,
    fragmentShader: /* glsl */ `
      uniform vec3 uColor;
      uniform float uOpacity;
      varying vec2 vUv;
      varying vec3 vN;
      varying vec3 vV;
      void main() {
        float verticalFade = smoothstep(0.0, 0.18, vUv.y) * (1.0 - smoothstep(0.15, 1.0, vUv.y));
        float edge = pow(abs(dot(normalize(vN), normalize(vV))), 2.2);
        gl_FragColor = vec4(uColor, verticalFade * edge * uOpacity);
      }
    `,
  });
  const pillar = new THREE.Mesh(pillarGeo, pillarMat);
  pillar.position.y = 18;
  root.add(pillar);

  const ringGeo = new THREE.RingGeometry(4.2, 5.1, 32);
  ringGeo.rotateX(-Math.PI / 2);
  const ringMat = new THREE.MeshBasicMaterial({
    color: 0x38bdf8,
    transparent: true,
    opacity: 0.45,
    side: THREE.DoubleSide,
    depthWrite: false,
  });
  const ring = new THREE.Mesh(ringGeo, ringMat);
  ring.position.y = -opts.position[1] + 1.2;
  root.add(ring);

  let lit = Boolean(opts.initialLit);
  let litBlend = lit ? 1 : 0;
  const colIdle = new THREE.Color(0x52c8e8);
  const colLit = new THREE.Color(0xffd274);

  scene.add(root);

  return {
    root,
    setLit(nextLit: boolean, progress?: number) {
      lit = nextLit;
      if (progress !== undefined) {
        litBlend = THREE.MathUtils.clamp(progress, 0, 1);
      }
    },
    update(dt: number, time: number) {
      const target = lit ? 1 : 0;
      litBlend += (target - litBlend) * Math.min(1, dt * 3.8);
      beamPivot.rotation.y += dt * (0.45 + litBlend * 0.95);
      beamPivot.rotation.x = Math.sin(time * 0.7) * 0.05;

      const pulse = 0.88 + 0.12 * Math.sin(time * (lit ? 4.2 : 2.6));
      orbMat.color.copy(colIdle).lerp(colLit, litBlend);
      orb.scale.setScalar(0.85 + litBlend * 0.45 * pulse);

      beamMat.uniforms.uOpacity!.value = litBlend * 0.34 * pulse;
      (pillarMat.uniforms.uColor!.value as THREE.Color).copy(colIdle).lerp(colLit, litBlend);
      pillarMat.uniforms.uOpacity!.value = (0.20 + litBlend * 0.24) * pulse;
      ringMat.color.copy(colIdle).lerp(colLit, litBlend);
      ringMat.opacity = (0.38 + litBlend * 0.24) * pulse;
      ring.scale.setScalar(1 + 0.14 * Math.sin(time * 3.1));
    },
    dispose() {
      scene.remove(root);
      orbGeo.dispose();
      orbMat.dispose();
      coneGeo.dispose();
      beamMat.dispose();
      pillarGeo.dispose();
      pillarMat.dispose();
      ringGeo.dispose();
      ringMat.dispose();
    },
  };
}

export interface InstancedSeaPropsHandle {
  readonly group: THREE.Group;
  dispose(): void;
}

/**
 * Route-excluded seeded InstancedMesh scatterer for sculpted coastal sea-stacks, rock islets,
 * and vermilion-white harbor channel buoys flanking an ocean course without obstructing the lane.
 */
export function scatterInstancedOceanProps(
  scene: THREE.Scene,
  opts: {
    readonly seed: number;
    readonly courseLength: number;
    readonly corridorHalfWidth?: number;
    readonly exclusions?: ReadonlyArray<{ x: number; z: number; radius: number }>;
    readonly limestoneTexture?: THREE.Texture | null;
  },
): InstancedSeaPropsHandle {
  const rng = createSeededRng(opts.seed ^ 0x714ac);
  const group = new THREE.Group();
  const corridor = opts.corridorHalfWidth ?? 26;
  const exclusions = opts.exclusions ?? [];

  function isExcluded(x: number, z: number, pad: number): boolean {
    if (Math.abs(x) < corridor + pad) return true;
    for (const ex of exclusions) {
      if (Math.hypot(x - ex.x, z - ex.z) < ex.radius + pad) return true;
    }
    return false;
  }

  // 1. Broad stratified coastal limestone rock mesas & cliffs (never pine-tree cones!)
  const stackCount = 26;
  const stackGeo = new THREE.CylinderGeometry(6.8, 11.2, 14, 7);
  const stackMat = new THREE.MeshStandardMaterial({
    color: 0xd8c6a6,
    map: opts.limestoneTexture ?? null,
    roughness: 0.88,
    metalness: 0.02,
    flatShading: true,
  });
  const stacks = new THREE.InstancedMesh(stackGeo, stackMat, stackCount);
  const dummy = new THREE.Object3D();
  const color = new THREE.Color();
  let placedStacks = 0;

  for (let attempt = 0; attempt < 220 && placedStacks < stackCount; attempt++) {
    const side = rng() > 0.5 ? 1 : -1;
    const x = side * (corridor + 18 + rng() * 96);
    const z = 40 - rng() * (opts.courseLength + 140);
    const scaleH = 0.55 + rng() * 1.15;
    const scaleR = 0.85 + rng() * 1.55;
    const pitch = (rng() - 0.5) * 0.08;
    const yaw = rng() * Math.PI * 2;
    const roll = (rng() - 0.5) * 0.08;
    const scaleZ = scaleR * (0.75 + rng() * 0.45);
    const radialScale = Math.max(scaleR, scaleZ);
    const footprint = Math.max(11.2 * radialScale + 7 * scaleH * Math.hypot(pitch, roll), 13.8 * radialScale);
    if (isExcluded(x, z, footprint)) continue;
    dummy.position.set(x, scaleH * 4.5 - 3.0, z);
    dummy.rotation.set(pitch, yaw, roll);
    dummy.scale.set(scaleR, scaleH, scaleZ);
    dummy.updateMatrix();
    stacks.setMatrixAt(placedStacks, dummy.matrix);
    color.setHex(0xe2d2b5).lerp(new THREE.Color(0xb8a382), rng() * 0.55);
    stacks.setColorAt(placedStacks, color);
    placedStacks += 1;
  }
  stacks.count = placedStacks;
  stacks.instanceMatrix.needsUpdate = true;
  if (stacks.instanceColor) stacks.instanceColor.needsUpdate = true;
  group.add(stacks);

  // 2. White shoreline surf foam rings hugging each coastal cliff base!
  const capGeo = new THREE.RingGeometry(10.5, 13.8, 18);
  capGeo.rotateX(-Math.PI / 2);
  const capMat = new THREE.MeshBasicMaterial({
    color: 0xf4fbfc,
    transparent: true,
    opacity: 0.52,
    side: THREE.DoubleSide,
    depthWrite: false,
  });
  const caps = new THREE.InstancedMesh(capGeo, capMat, Math.max(1, placedStacks));
  const matTmp = new THREE.Matrix4();
  const posTmp = new THREE.Vector3();
  const quatTmp = new THREE.Quaternion();
  const sclTmp = new THREE.Vector3();
  for (let i = 0; i < placedStacks; i++) {
    stacks.getMatrixAt(i, matTmp);
    matTmp.decompose(posTmp, quatTmp, sclTmp);
    dummy.position.set(posTmp.x, 0.18, posTmp.z);
    dummy.rotation.set(0, i * 0.9, 0);
    dummy.scale.set(sclTmp.x, 1, sclTmp.z);
    dummy.updateMatrix();
    caps.setMatrixAt(i, dummy.matrix);
  }
  caps.count = placedStacks;
  caps.instanceMatrix.needsUpdate = true;
  group.add(caps);

  scene.add(group);

  return {
    group,
    dispose() {
      scene.remove(group);
      stacks.dispose();
      caps.dispose();
      stackGeo.dispose();
      stackMat.dispose();
      capGeo.dispose();
      capMat.dispose();
    },
  };
}

/**
 * Smoothly blends an AtmosphericSkyRig + Scene fog + sunlight between moody ink-blue squall
 * (`stormFactor = 1`) and radiant sunlit jade-gold harbor (`stormFactor = 0`).
 */
export function blendAtmosphereStormMood(
  skyRig: AtmosphericSkyRig,
  scene: THREE.Scene,
  stormFactor: number,
): void {
  const s = THREE.MathUtils.clamp(stormFactor, 0, 1);
  const mat = skyRig.skyMesh.material as THREE.ShaderMaterial;
  if (!mat.uniforms?.uZenith) return;

  const zenithSunny = new THREE.Color(0x1b6ca8);
  const zenithStorm = new THREE.Color(0x0b1c36);
  const airSunny = new THREE.Color(0x6ec3dc);
  const airStorm = new THREE.Color(0x1c3a5e);
  const horizonSunny = new THREE.Color(0xf7d8a8);
  const horizonStorm = new THREE.Color(0x3a5574);
  const sunSunny = new THREE.Color(0xfff1cc);
  const sunStorm = new THREE.Color(0x9ec0d9);
  const fogSunny = new THREE.Color(0x98cedc);
  const fogStorm = new THREE.Color(0x27405c);

  (mat.uniforms.uZenith.value as THREE.Color).copy(zenithSunny).lerp(zenithStorm, s);
  if (mat.uniforms.uAir) {
    (mat.uniforms.uAir.value as THREE.Color).copy(airSunny).lerp(airStorm, s);
  }
  (mat.uniforms.uHorizon!.value as THREE.Color).copy(horizonSunny).lerp(horizonStorm, s);
  (mat.uniforms.uSunColor!.value as THREE.Color).copy(sunSunny).lerp(sunStorm, s);

  if (scene.background instanceof THREE.Color) {
    scene.background.copy(fogSunny).lerp(fogStorm, s);
  }
  if (scene.fog instanceof THREE.FogExp2) {
    scene.fog.color.copy(fogSunny).lerp(fogStorm, s);
    scene.fog.density = THREE.MathUtils.lerp(0.0017, 0.0044, s);
  }
  skyRig.sunLight.intensity = THREE.MathUtils.lerp(2.55, 1.35, s);
  skyRig.sunLight.color.copy(sunSunny).lerp(sunStorm, s);
  skyRig.hemiLight.intensity = THREE.MathUtils.lerp(1.15, 0.72, s);
}

export interface WhirlpoolVortexHandle {
  readonly group: THREE.Group;
  /** Follows the ocean surface in this scene when no explicit surface height is supplied. */
  update(time: number, surfaceY?: number): void;
  dispose(): void;
}

/**
 * High-contrast dark-indigo ocean whirlpool with concentric rotating white foam vortex rings
 * (always crisp and readable on translucent jade water — never a muddy smoke column!).
 */
export function createWhirlpoolVortex(
  scene: THREE.Scene,
  opts: { readonly position: readonly [number, number, number]; readonly radius?: number },
): WhirlpoolVortexHandle {
  const radius = opts.radius ?? 6.2;
  if (!Number.isFinite(radius) || radius <= 0 || !opts.position.every(Number.isFinite)) {
    throw new RangeError("Whirlpool requires a positive radius and finite position");
  }
  const group = new THREE.Group();
  group.position.set(opts.position[0], opts.position[1], opts.position[2]);

  const coreGeo = new THREE.RingGeometry(0, radius * 0.78, 40, 12);
  coreGeo.rotateX(-Math.PI / 2);
  const coreMat = new THREE.MeshBasicMaterial({
    color: 0x041326,
    transparent: true,
    opacity: 0.88,
    depthWrite: false,
  });
  const core = new THREE.Mesh(coreGeo, coreMat);
  core.position.y = 0.08;
  group.add(core);

  const ringMeshes: THREE.Mesh[] = [];
  const ringGeos: THREE.BufferGeometry[] = [];
  const ringMats: THREE.Material[] = [];
  for (let i = 0; i < 3; i++) {
    const r = radius * (0.42 + i * 0.26);
    const geo = new THREE.TorusGeometry(r, 0.28 - i * 0.05, 8, 64, Math.PI * 1.48);
    const mat = new THREE.MeshBasicMaterial({
      color: i === 2 ? 0xf8fafc : i === 1 ? 0x67e8f9 : 0x0ea5e9,
      transparent: true,
      opacity: 0.88 - i * 0.14,
      depthWrite: false,
    });
    const m = new THREE.Mesh(geo, mat);
    m.rotation.x = Math.PI * 0.5;
    m.rotation.z = i * 2.1;
    m.position.y = 0.14 + i * 0.05;
    group.add(m);
    ringMeshes.push(m);
    ringGeos.push(geo);
    ringMats.push(mat);
  }

  const vortexMeshes = [core, ...ringMeshes].map(mesh => {
    mesh.frustumCulled = false;
    const position = mesh.geometry.getAttribute("position") as THREE.BufferAttribute;
    position.setUsage(THREE.DynamicDrawUsage);
    return { mesh, position, original: position.clone() };
  });
  const vertex = new THREE.Vector3();
  const worldCenter = new THREE.Vector3();
  const inverseMatrix = new THREE.Matrix4();
  let conformed = false;
  scene.add(group);
  return {
    group,
    update(time: number, surfaceY?: number) {
      ringMeshes.forEach((m, idx) => {
        m.rotation.z = time * (2.8 - idx * 0.55) + idx * 2.1;
      });
      group.getWorldPosition(worldCenter);
      const centerHeight = surfaceY === undefined
        ? sampleRenderedOceanHeight(scene, worldCenter.x, worldCenter.z, time)
        : undefined;
      if (centerHeight === undefined) {
        if (surfaceY !== undefined && Number.isFinite(surfaceY)) group.position.y = surfaceY;
        if (conformed) for (const { position, original } of vortexMeshes) {
          position.copyArray(original.array);
          position.needsUpdate = true;
        }
        conformed = false;
        return;
      }
      worldCenter.y = centerHeight;
      group.position.copy(group.parent ? group.parent.worldToLocal(worldCenter) : worldCenter);
      for (const { mesh, position, original } of vortexMeshes) {
        mesh.updateWorldMatrix(true, false);
        inverseMatrix.copy(mesh.matrixWorld).invert();
        for (let i = 0; i < position.count; i++) {
          vertex.fromBufferAttribute(original, i).applyMatrix4(mesh.matrixWorld);
          const height = sampleRenderedOceanHeight(scene, vertex.x, vertex.z, time) ?? centerHeight;
          vertex.y += height - centerHeight + 0.22;
          vertex.applyMatrix4(inverseMatrix);
          position.setXYZ(i, vertex.x, vertex.y, vertex.z);
        }
        position.needsUpdate = true;
      }
      conformed = true;
    },
    dispose() {
      scene.remove(group);
      coreGeo.dispose();
      coreMat.dispose();
      for (const g of ringGeos) g.dispose();
      for (const m of ringMats) m.dispose();
    },
  };
}

export interface UpgradeStylizedAssetMaterialOptions {
  readonly look?: CinemaLookPreset;
  readonly scene?: THREE.Scene;
  readonly lighting?: CelLightingController;
  readonly neonPaletteIndex?: number;
  readonly isTower?: boolean;
  readonly windowQuality?: "near" | "distant";
  readonly bannerTexture?: THREE.Texture | null;
}

interface NeonColorway {
  readonly primary: number;
  readonly secondary: number;
  readonly tertiary: number;
}

const URBAN_NEON_THEMES: readonly NeonColorway[] = [
  { primary: 0x00dcff, secondary: 0xff1884, tertiary: 0xff9614 },
  { primary: 0xb8ff2c, secondary: 0xa028ff, tertiary: 0x00e0ff },
  { primary: 0xff8c18, secondary: 0x00d8c8, tertiary: 0xff2266 },
  { primary: 0x3898ff, secondary: 0xff2088, tertiary: 0xb8ff2c },
];

/**
 * Upgrades an imported GLB / kitbash material to Route B sunlit stylized cel shading
 * or Route A dark-glass + triplanar window + neon PBR shading while preserving albedo
 * and normal textures and NEVER emitting opaque unlit MeshBasicMaterial.
 */
export function upgradeStylizedAssetMaterial(
  orig: THREE.Material,
  opts: UpgradeStylizedAssetMaterialOptions = {},
): THREE.Material {
  const look = opts.look ?? "stylized-cel";
  const std = orig as THREE.MeshStandardMaterial;
  const name = (orig.name || "").toLowerCase();
  const baseColor = std.color ? std.color.clone() : new THREE.Color("#e0d0b8");

  if (look === "unbound-neon") {
    const theme = URBAN_NEON_THEMES[Math.abs(Math.floor(opts.neonPaletteIndex ?? 0)) % URBAN_NEON_THEMES.length]!;
    const quality = opts.windowQuality ?? "near";

    if (name.includes("sign_gantry") || name.includes("banner")) {
      const map = opts.bannerTexture ?? std.map ?? std.emissiveMap ?? null;
      return new THREE.MeshStandardMaterial({
        color: 0xffffff,
        map,
        emissive: new THREE.Color(0xffffff),
        emissiveMap: map,
        emissiveIntensity: 1.28,
        roughness: 0.22,
        metalness: 0.1,
        side: THREE.DoubleSide,
        toneMapped: false,
      });
    }
    if (name.includes("neon_cyan")) {
      return new THREE.MeshStandardMaterial({ color: theme.primary, emissive: theme.primary, emissiveIntensity: 2.3, roughness: 0.15, toneMapped: false });
    }
    if (name.includes("neon_magenta")) {
      return new THREE.MeshStandardMaterial({ color: theme.secondary, emissive: theme.secondary, emissiveIntensity: 2.4, roughness: 0.15, toneMapped: false });
    }
    if (name.includes("neon_amber")) {
      return new THREE.MeshStandardMaterial({ color: theme.tertiary, emissive: theme.tertiary, emissiveIntensity: 2.15, roughness: 0.15, toneMapped: false });
    }
    if (name.includes("beacon")) {
      return new THREE.MeshStandardMaterial({ color: 0xff102c, emissive: 0xff102c, emissiveIntensity: 3.1, roughness: 0.15, toneMapped: false });
    }
    if (name.includes("lamp")) {
      return opts.isTower
        ? createWindowFacadeMaterial({ biasWarm: 0.35, storefront: true, quality })
        : new THREE.MeshStandardMaterial({ color: 0xd4ecff, emissive: 0xd4ecff, emissiveIntensity: 2.8, roughness: 0.15, toneMapped: false });
    }
    if (name.includes("window_warm")) {
      return createWindowFacadeMaterial({ biasWarm: 0.55, storefront: false, quality });
    }
    if (name.includes("window_cool") || name.includes("window")) {
      return createWindowFacadeMaterial({ biasWarm: -0.45, storefront: false, quality });
    }
    if (name.includes("glass")) {
      return new THREE.MeshPhysicalMaterial({
        color: 0x060f1e,
        metalness: 0.86,
        roughness: 0.14,
        clearcoat: 0.9,
        clearcoatRoughness: 0.08,
        envMapIntensity: 1.25,
      });
    }
    if (name.includes("steel_brushed")) {
      return new THREE.MeshStandardMaterial({ color: 0x2c3648, metalness: 0.86, roughness: 0.28, envMapIntensity: 1.4 });
    }
    if (name.includes("steel")) {
      return new THREE.MeshStandardMaterial({ color: 0x171f2e, metalness: 0.80, roughness: 0.34, envMapIntensity: 1.3 });
    }
    return new THREE.MeshStandardMaterial({
      color: std.map ? 0xffffff : baseColor.clone().multiplyScalar(0.35),
      map: std.map ?? null,
      normalMap: std.normalMap ?? null,
      metalness: 0.18,
      roughness: 0.72,
      envMapIntensity: 0.85,
    });
  }

  // Route B sunlit stylized cel material upgrade
  const celLighting = opts.lighting ?? (opts.scene ? getCelLightingController(opts.scene) : undefined);

  if (name.includes("coastal_banner") || name.includes("banner")) {
    const map = opts.bannerTexture ?? std.map ?? std.emissiveMap ?? null;
    return new THREE.MeshStandardMaterial({
      color: "#fff9ed",
      map,
      emissive: "#fff4df",
      emissiveMap: map,
      emissiveIntensity: 0.48,
      roughness: 0.42,
      metalness: 0.05,
      side: THREE.DoubleSide,
      polygonOffset: true,
      polygonOffsetFactor: -1,
    });
  }

  if (name.includes("villa_window") || name.includes("window")) {
    return createStylizedCelMaterial({
      color: "#ffce78",
      ...(opts.scene ? { scene: opts.scene } : {}),
      ...(celLighting ? { lighting: celLighting } : {}),
      emissive: "#ffb84d",
      emissiveIntensity: 0.95,
      shadowTint: "#7a5275",
      rimStrength: 0.35,
    });
  }

  let shadowTint = "#453b70";
  let rimStrength = 0.45;
  let specStrength = 0.0;
  let highlightLift = 0.24;

  if (name.includes("pine") || name.includes("cypress") || name.includes("grass") || name.includes("foliage") || name.includes("leaf")) {
    baseColor.offsetHSL(0.0, 0.12, 0.04);
    shadowTint = "#28365c";
    rimStrength = 0.56;
    highlightLift = 0.28;
  } else if (name.includes("terracotta") || name.includes("roof")) {
    baseColor.offsetHSL(-0.01, 0.10, 0.03);
    shadowTint = "#4e3363";
    rimStrength = 0.48;
  } else if (name.includes("stucco") || name.includes("plaster")) {
    shadowTint = "#5d528a";
    rimStrength = 0.42;
  } else if (name.includes("shutter_blue")) {
    baseColor.set("#2278b8");
    shadowTint = "#2b2d5c";
    rimStrength = 0.44;
  } else if (name.includes("limestone") || name.includes("stone") || name.includes("rock")) {
    shadowTint = "#493c72";
    rimStrength = 0.46;
  } else if (name.includes("rally_red")) {
    baseColor.set("#f0382b");
    shadowTint = "#4e3162";
    rimStrength = 0.45;
  } else if (name.includes("rally_white")) {
    baseColor.set("#fff6e5");
    shadowTint = "#5d538a";
    rimStrength = 0.38;
  } else if (name.includes("rally_steel") || name.includes("steel")) {
    baseColor.set("#474c66");
    shadowTint = "#282644";
    specStrength = 0.42;
    rimStrength = 0.48;
  } else if (name.includes("balloon") || name.includes("candy_cap") || name.includes("canopy")) {
    shadowTint = "#4b4384";
    specStrength = 0.56;
    rimStrength = 0.58;
    highlightLift = 0.3;
  } else if (name.includes("windmill_sail") || name.includes("bleacher") || name.includes("cartoon_trim") || name.includes("candy_tower")) {
    shadowTint = "#4d457c";
    specStrength = 0.2;
    rimStrength = 0.48;
    highlightLift = 0.25;
  }

  return createStylizedCelMaterial({
    color: baseColor,
    ...(opts.scene ? { scene: opts.scene } : {}),
    ...(celLighting ? { lighting: celLighting } : {}),
    map: std.map ?? null,
    normalMap: std.normalMap ?? null,
    shadowTint,
    midTint: "#fff5ea",
    highlightTint: "#ffebd0",
    sunWarmColor: "#ffd99e",
    shadowThreshold: 0.08,
    highlightThreshold: 0.54,
    highlightLift,
    specStrength,
    specPower: 36,
    rimColor: "#ffd182",
    rimStrength,
    rimPower: 2.7,
    rimThreshold: 0.44,
  });
}

export interface KitbashPlacementCluster {
  readonly companionPrefabs: readonly string[];
  readonly count: number;
  readonly radius: number;
  readonly scaleRange?: readonly [number, number];
  readonly sink?: number;
}

export interface KitbashExplicitPoint {
  readonly x: number;
  readonly z: number;
  readonly y?: number;
  readonly yaw?: number;
  readonly scale?: number | readonly [number, number, number];
  readonly prefab?: string;
}

export interface KitbashPlacementZone {
  readonly name?: string;
  readonly kind?: "corridor" | "rect" | "ring" | "points";
  readonly prefabs: readonly string[];
  /** Corridor placement parameters (requires `track`). */
  readonly sStart?: number;
  readonly sEnd?: number;
  readonly stepS?: number;
  readonly side?: -1 | 1 | "both";
  readonly lateralMin?: number;
  readonly lateralMax?: number;
  readonly density?: number;
  /** Rect / ring scatter parameters. */
  readonly center?: readonly [number, number];
  readonly width?: number;
  readonly depth?: number;
  readonly innerRadius?: number;
  readonly outerRadius?: number;
  readonly count?: number;
  readonly minSpacing?: number;
  /** Explicit point placements. */
  readonly points?: readonly KitbashExplicitPoint[];
  /** Shared transform & shading controls. */
  readonly scaleRange?: readonly [number, number];
  readonly heightScaleRange?: readonly [number, number];
  /** Downward embed depth into terrain minimum footprint height (meters, default 0.6). */
  readonly sink?: number;
  readonly yawMode?: "random" | "road" | "face-road" | "cardinal";
  readonly yawOffset?: number;
  readonly footprintRadius?: number;
  readonly castShadow?: boolean;
  readonly receiveShadow?: boolean;
  readonly outline?: boolean;
  readonly windowQuality?: "near" | "distant";
  readonly cluster?: KitbashPlacementCluster;
}

export interface KitbashGltfLoaderLike {
  loadAsync(url: string): Promise<{ scene: THREE.Object3D }>;
}

export interface KitbashDressingOptions {
  readonly look?: CinemaLookPreset;
  readonly style?: "coastal" | "urban-canyon" | "cartoon-circuit" | "custom";
  readonly lighting?: CelLightingController;
  readonly prefabs?: Readonly<Record<string, THREE.Object3D>>;
  readonly glbUrl?: string;
  readonly gltfLoader?: KitbashGltfLoaderLike;
  readonly track?: SplineRoadTrack;
  readonly zones?: readonly KitbashPlacementZone[];
  readonly sampleHeight?: (x: number, z: number) => number;
  readonly footprintRadius?: number;
  readonly exclusions?: ReadonlyArray<{ readonly x: number; readonly z: number; readonly radius: number }>;
  readonly seed?: number;
  readonly castShadow?: boolean;
  readonly receiveShadow?: boolean;
  readonly outline?: boolean | SmoothOutlineOptions;
  readonly useInstancing?: boolean;
  readonly distantSkyline?: boolean;
}

export interface KitbashPlacementRecord {
  readonly prefab: string;
  readonly position: readonly [number, number, number];
  readonly yaw: number;
  readonly scale: readonly [number, number, number];
  readonly groundedY: number;
}

export interface KitbashDressingHandle {
  readonly group: THREE.Group;
  readonly ready: Promise<void>;
  readonly instancedMeshes: readonly THREE.InstancedMesh[];
  readonly placements: readonly KitbashPlacementRecord[];
  update(time: number, focus?: Vec3Like): void;
  dispose(): void;
}

function mergePartGeometries(
  parts: ReadonlyArray<{ readonly geo: THREE.BufferGeometry; readonly matrix?: THREE.Matrix4 }>,
): THREE.BufferGeometry {
  const positions: number[] = [];
  const normals: number[] = [];
  const uvs: number[] = [];
  const v = new THREE.Vector3();
  const n = new THREE.Vector3();
  const nMat = new THREE.Matrix3();

  for (const part of parts) {
    const nonIdx = part.geo.index ? part.geo.toNonIndexed() : part.geo;
    if (!nonIdx.getAttribute("normal")) nonIdx.computeVertexNormals();
    const posAttr = nonIdx.getAttribute("position");
    const normAttr = nonIdx.getAttribute("normal");
    const uvAttr = nonIdx.getAttribute("uv");
    if (part.matrix) nMat.getNormalMatrix(part.matrix);

    for (let i = 0; i < posAttr.count; i++) {
      v.set(posAttr.getX(i), posAttr.getY(i), posAttr.getZ(i));
      n.set(normAttr.getX(i), normAttr.getY(i), normAttr.getZ(i));
      if (part.matrix) {
        v.applyMatrix4(part.matrix);
        n.applyMatrix3(nMat).normalize();
      }
      positions.push(v.x, v.y, v.z);
      normals.push(n.x, n.y, n.z);
      if (uvAttr) {
        uvs.push(uvAttr.getX(i), uvAttr.getY(i));
      } else {
        uvs.push(0, 0);
      }
    }
    if (nonIdx !== part.geo) nonIdx.dispose();
    part.geo.dispose();
  }

  const merged = new THREE.BufferGeometry();
  merged.setAttribute("position", new THREE.Float32BufferAttribute(positions, 3));
  merged.setAttribute("normal", new THREE.Float32BufferAttribute(normals, 3));
  merged.setAttribute("uv", new THREE.Float32BufferAttribute(uvs, 2));
  merged.computeBoundingSphere();
  return merged;
}

/** Sculpted fluted umbrella-pine canopy disc (non-primitive scalloped BufferGeometry). */
function buildUmbrellaCanopyGeo(radius: number, height: number, radialSegs: number, phase: number): THREE.BufferGeometry {
  const rings = 4;
  const positions: number[] = [];
  const indices: number[] = [];
  const ringProfiles: ReadonlyArray<readonly [number, number]> = [
    [0.12, 0.0],
    [0.86, 0.08],
    [1.0, 0.56],
    [0.58, 0.94],
    [0.0, 1.0],
  ];
  for (let r = 0; r <= rings; r++) {
    const [rFrac, yFrac] = ringProfiles[r]!;
    for (let s = 0; s < radialSegs; s++) {
      const ang = (s / radialSegs) * Math.PI * 2;
      const scallop = 1.0 + Math.sin(ang * 5.0 + phase) * 0.11 + Math.cos(ang * 3.0 - phase) * 0.08;
      const rad = radius * rFrac * (r === 0 || r === rings ? 1 : scallop);
      const yBump = r > 0 && r < rings ? Math.sin(ang * 4.0 + phase) * height * 0.08 : 0;
      positions.push(Math.cos(ang) * rad, yFrac * height + yBump, Math.sin(ang) * rad);
    }
  }
  for (let r = 0; r < rings; r++) {
    for (let s = 0; s < radialSegs; s++) {
      const sNext = (s + 1) % radialSegs;
      const a = r * radialSegs + s;
      const b = r * radialSegs + sNext;
      const c = (r + 1) * radialSegs + s;
      const d = (r + 1) * radialSegs + sNext;
      indices.push(a, c, b, b, c, d);
    }
  }
  const geo = new THREE.BufferGeometry();
  geo.setAttribute("position", new THREE.Float32BufferAttribute(positions, 3));
  geo.setIndex(indices);
  geo.computeVertexNormals();
  return geo;
}

/** Sculpted Mediterranean villa fallback prefab (zero raw icosahedron spam). */
function buildSculptedVillaPrefab(): THREE.Object3D {
  const root = new THREE.Group();
  root.name = "Mediterranean_Villa";

  const stuccoGeo = mergePartGeometries([
    { geo: new THREE.BoxGeometry(8.6, 5.2, 6.8), matrix: new THREE.Matrix4().makeTranslation(0, 2.6, 0) },
    { geo: new THREE.BoxGeometry(5.2, 3.2, 4.6), matrix: new THREE.Matrix4().makeTranslation(-1.3, 6.6, -0.4) },
    { geo: new THREE.BoxGeometry(9.4, 2.4, 7.6), matrix: new THREE.Matrix4().makeTranslation(0, -1.1, 0) },
    { geo: new THREE.BoxGeometry(0.9, 2.2, 0.9), matrix: new THREE.Matrix4().makeTranslation(2.4, 6.3, -1.6) },
  ]);
  const stuccoMat = new THREE.MeshStandardMaterial({ color: "#f6e9d2", name: "mat_stucco" });
  root.add(new THREE.Mesh(stuccoGeo, stuccoMat));

  const roofGeo = mergePartGeometries([
    { geo: new THREE.ConeGeometry(6.8, 2.1, 4, 2), matrix: new THREE.Matrix4().makeTranslation(0, 6.1, 0).multiply(new THREE.Matrix4().makeRotationY(Math.PI * 0.25)) },
    { geo: new THREE.ConeGeometry(4.3, 1.65, 4, 2), matrix: new THREE.Matrix4().makeTranslation(-1.3, 8.9, -0.4).multiply(new THREE.Matrix4().makeRotationY(Math.PI * 0.25)) },
    { geo: new THREE.BoxGeometry(9.2, 0.32, 7.4), matrix: new THREE.Matrix4().makeTranslation(0, 5.15, 0) },
    { geo: new THREE.BoxGeometry(5.8, 0.28, 5.2), matrix: new THREE.Matrix4().makeTranslation(-1.3, 8.15, -0.4) },
    { geo: new THREE.BoxGeometry(1.1, 0.35, 1.1), matrix: new THREE.Matrix4().makeTranslation(2.4, 7.5, -1.6) },
  ]);
  const roofMat = new THREE.MeshStandardMaterial({ color: "#d4603a", name: "mat_terracotta" });
  root.add(new THREE.Mesh(roofGeo, roofMat));

  const winGeo = mergePartGeometries([
    { geo: new THREE.BoxGeometry(1.1, 1.45, 0.16), matrix: new THREE.Matrix4().makeTranslation(-2.3, 3.1, 3.42) },
    { geo: new THREE.BoxGeometry(1.1, 1.45, 0.16), matrix: new THREE.Matrix4().makeTranslation(0.2, 3.1, 3.42) },
    { geo: new THREE.BoxGeometry(1.1, 1.45, 0.16), matrix: new THREE.Matrix4().makeTranslation(2.5, 3.1, 3.42) },
    { geo: new THREE.BoxGeometry(1.0, 1.25, 0.16), matrix: new THREE.Matrix4().makeTranslation(-1.3, 6.6, 1.92) },
  ]);
  const winMat = new THREE.MeshStandardMaterial({ color: "#ffce78", name: "mat_villa_window" });
  root.add(new THREE.Mesh(winGeo, winMat));
  return root;
}

/** Sculpted multi-tier Mediterranean umbrella pine fallback prefab. */
function buildSculptedPinePrefab(): THREE.Object3D {
  const root = new THREE.Group();
  root.name = "Pine_Cluster_A";

  const trunkGeo = mergePartGeometries([
    { geo: new THREE.CylinderGeometry(0.24, 0.44, 6.2, 7, 3), matrix: new THREE.Matrix4().makeTranslation(-0.35, 3.0, 0.1).multiply(new THREE.Matrix4().makeRotationZ(-0.07)) },
    { geo: new THREE.CylinderGeometry(0.18, 0.34, 4.8, 7, 2), matrix: new THREE.Matrix4().makeTranslation(0.75, 2.3, -0.35).multiply(new THREE.Matrix4().makeRotationZ(0.11)) },
  ]);
  const trunkMat = new THREE.MeshStandardMaterial({ color: "#6d4c3b", name: "mat_pine_bark" });
  root.add(new THREE.Mesh(trunkGeo, trunkMat));

  const canopyGeo = mergePartGeometries([
    { geo: buildUmbrellaCanopyGeo(3.2, 1.65, 11, 0.4), matrix: new THREE.Matrix4().makeTranslation(-0.55, 5.4, 0.1) },
    { geo: buildUmbrellaCanopyGeo(2.3, 1.3, 11, 2.1), matrix: new THREE.Matrix4().makeTranslation(1.1, 4.35, -0.45) },
    { geo: buildUmbrellaCanopyGeo(1.9, 1.15, 10, 4.0), matrix: new THREE.Matrix4().makeTranslation(-1.35, 4.8, -0.65) },
  ]);
  const canopyMat = new THREE.MeshStandardMaterial({ color: "#326845", name: "mat_pine_foliage" });
  root.add(new THREE.Mesh(canopyGeo, canopyMat));
  return root;
}

/** Sculpted tapered Italian cypress fallback prefab. */
function buildSculptedCypressPrefab(): THREE.Object3D {
  const root = new THREE.Group();
  root.name = "Cypress_Tall_B";

  const trunkGeo = mergePartGeometries([
    { geo: new THREE.CylinderGeometry(0.16, 0.32, 2.4, 8, 3), matrix: new THREE.Matrix4().makeTranslation(0, 1.1, 0) },
    { geo: new THREE.CylinderGeometry(0.32, 0.52, 0.65, 8, 2), matrix: new THREE.Matrix4().makeTranslation(0, 0.15, 0) },
  ]);
  const trunkMat = new THREE.MeshStandardMaterial({ color: "#5f4335", name: "mat_cypress_bark" });
  root.add(new THREE.Mesh(trunkGeo, trunkMat));

  const segs = 12;
  const rings = 8;
  const profile: ReadonlyArray<readonly [number, number]> = [
    [0.24, 1.1],
    [1.05, 2.0],
    [1.24, 3.4],
    [1.16, 5.1],
    [0.96, 6.8],
    [0.72, 8.4],
    [0.44, 9.9],
    [0.18, 11.1],
    [0.0, 11.8],
  ];
  const pos: number[] = [];
  const idx: number[] = [];
  for (let r = 0; r <= rings; r++) {
    const [radBase, y] = profile[r]!;
    for (let s = 0; s < segs; s++) {
      const a = (s / segs) * Math.PI * 2;
      const flute = 1.0 + Math.sin(a * 4.0 + r * 0.9) * 0.14;
      const rad = radBase * (r === rings ? 1 : flute);
      pos.push(Math.cos(a) * rad, y, Math.sin(a) * rad);
    }
  }
  for (let r = 0; r < rings; r++) {
    for (let s = 0; s < segs; s++) {
      const sn = (s + 1) % segs;
      const a = r * segs + s;
      const b = r * segs + sn;
      const c = (r + 1) * segs + s;
      const d = (r + 1) * segs + sn;
      idx.push(a, c, b, b, c, d);
    }
  }
  const spireGeo = new THREE.BufferGeometry();
  spireGeo.setAttribute("position", new THREE.Float32BufferAttribute(pos, 3));
  spireGeo.setIndex(idx);
  spireGeo.computeVertexNormals();
  const spireMat = new THREE.MeshStandardMaterial({ color: "#28593d", name: "mat_cypress_foliage" });
  root.add(new THREE.Mesh(spireGeo, spireMat));
  return root;
}

/** Sculpted setback urban neon skyscraper fallback prefab. */
function buildSculptedTowerPrefab(name: string, warm: boolean): THREE.Object3D {
  const root = new THREE.Group();
  root.name = name;

  const facadeGeo = mergePartGeometries([
    { geo: new THREE.BoxGeometry(16, 10, 16), matrix: new THREE.Matrix4().makeTranslation(0, 5, 0) },
    { geo: new THREE.BoxGeometry(13.2, 34, 13.2), matrix: new THREE.Matrix4().makeTranslation(0, 27, 0) },
    { geo: new THREE.BoxGeometry(9.2, 12, 9.2), matrix: new THREE.Matrix4().makeTranslation(0, 50, 0) },
  ]);
  const facadeMat = new THREE.MeshStandardMaterial({ color: "#101828", name: warm ? "mat_window_warm" : "mat_window_cool" });
  root.add(new THREE.Mesh(facadeGeo, facadeMat));

  const trimGeo = mergePartGeometries([
    { geo: new THREE.BoxGeometry(13.6, 0.45, 13.6), matrix: new THREE.Matrix4().makeTranslation(0, 44.1, 0) },
    { geo: new THREE.BoxGeometry(9.6, 0.45, 9.6), matrix: new THREE.Matrix4().makeTranslation(0, 56.1, 0) },
    { geo: new THREE.BoxGeometry(0.35, 34, 0.35), matrix: new THREE.Matrix4().makeTranslation(6.75, 27, 6.75) },
    { geo: new THREE.BoxGeometry(0.35, 34, 0.35), matrix: new THREE.Matrix4().makeTranslation(-6.75, 27, 6.75) },
  ]);
  const trimMat = new THREE.MeshStandardMaterial({ color: 0x00dcff, name: warm ? "mat_neon_magenta" : "mat_neon_cyan" });
  root.add(new THREE.Mesh(trimGeo, trimMat));
  return root;
}

/** Builds a custom outward-CCW lathed BufferGeometry from (radius, y) profile rings with optional organic wobble. */
function buildLatheProfileGeo(
  profile: ReadonlyArray<readonly [number, number]>,
  radialSegs: number,
  wobble?: (ang: number, ringIdx: number) => readonly [number, number],
  scaleXZ: readonly [number, number] = [1, 1],
): THREE.BufferGeometry {
  const rings = profile.length - 1;
  const positions: number[] = [];
  const uvs: number[] = [];
  const indices: number[] = [];
  for (let r = 0; r <= rings; r++) {
    const [radBase, yBase] = profile[r]!;
    const isCap = radBase <= 1e-4;
    for (let s = 0; s < radialSegs; s++) {
      const ang = (s / radialSegs) * Math.PI * 2;
      const [rMul, yOff] = !isCap && wobble ? wobble(ang, r) : ([1, 0] as const);
      const rad = radBase * rMul;
      positions.push(Math.cos(ang) * rad * scaleXZ[0], yBase + yOff, Math.sin(ang) * rad * scaleXZ[1]);
      uvs.push(s / radialSegs, rings > 0 ? r / rings : 0);
    }
  }
  for (let r = 0; r < rings; r++) {
    for (let s = 0; s < radialSegs; s++) {
      const sn = (s + 1) % radialSegs;
      const a = r * radialSegs + s;
      const b = r * radialSegs + sn;
      const c = (r + 1) * radialSegs + s;
      const d = (r + 1) * radialSegs + sn;
      indices.push(a, c, b, b, c, d);
    }
  }
  const geo = new THREE.BufferGeometry();
  geo.setAttribute("position", new THREE.Float32BufferAttribute(positions, 3));
  geo.setAttribute("uv", new THREE.Float32BufferAttribute(uvs, 2));
  geo.setIndex(indices);
  geo.computeVertexNormals();
  return geo;
}

/** Extrudes a 2D CCW convex/star-shaped polygon outline along Z with outward CCW winding. */
function buildExtrudedPolygonGeo(
  outline: ReadonlyArray<readonly [number, number]>,
  depth: number,
): THREE.BufferGeometry {
  const n = outline.length;
  const hd = depth * 0.5;
  let cx = 0;
  let cy = 0;
  for (const [x, y] of outline) {
    cx += x;
    cy += y;
  }
  cx /= Math.max(1, n);
  cy /= Math.max(1, n);

  const positions: number[] = [];
  const uvs: number[] = [];
  const indices: number[] = [];

  // Front cap (+Z)
  const frontCenter = 0;
  positions.push(cx, cy, hd);
  uvs.push(0.5, 0.5);
  for (let i = 0; i < n; i++) {
    const [x, y] = outline[i]!;
    positions.push(x, y, hd);
    uvs.push(0.5 + x * 0.25, 0.5 + y * 0.25);
  }
  for (let i = 0; i < n; i++) {
    const next = (i + 1) % n;
    indices.push(frontCenter, 1 + i, 1 + next);
  }

  // Back cap (-Z)
  const backCenter = positions.length / 3;
  positions.push(cx, cy, -hd);
  uvs.push(0.5, 0.5);
  const backStart = backCenter + 1;
  for (let i = 0; i < n; i++) {
    const [x, y] = outline[i]!;
    positions.push(x, y, -hd);
    uvs.push(0.5 + x * 0.25, 0.5 + y * 0.25);
  }
  for (let i = 0; i < n; i++) {
    const next = (i + 1) % n;
    indices.push(backCenter, backStart + next, backStart + i);
  }

  // Perimeter side quads (outward CCW = T x +Z)
  for (let i = 0; i < n; i++) {
    const next = (i + 1) % n;
    const [x0, y0] = outline[i]!;
    const [x1, y1] = outline[next]!;
    const base = positions.length / 3;
    positions.push(x0, y0, -hd, x1, y1, -hd, x1, y1, hd, x0, y0, hd);
    uvs.push(0, 0, 1, 0, 1, 1, 0, 1);
    indices.push(base, base + 2, base + 3, base, base + 1, base + 2);
  }

  const geo = new THREE.BufferGeometry();
  geo.setAttribute("position", new THREE.Float32BufferAttribute(positions, 3));
  geo.setAttribute("uv", new THREE.Float32BufferAttribute(uvs, 2));
  geo.setIndex(indices);
  geo.computeVertexNormals();
  return geo;
}

/** Sculpted arched door/panel geometry (rectangular base + semicircular arch top). */
function buildArchedPanelGeo(width: number, rectHeight: number, depth: number, archSegs = 10): THREE.BufferGeometry {
  const hw = width * 0.5;
  const pts: Array<readonly [number, number]> = [[-hw, 0], [hw, 0]];
  for (let i = 0; i <= archSegs; i++) {
    const ang = (i / archSegs) * Math.PI;
    pts.push([Math.cos(ang) * hw, rectHeight + Math.sin(ang) * hw]);
  }
  return buildExtrudedPolygonGeo(pts, depth);
}

/** Sculpted triangular gable wall matching pitched cottage roof slopes. */
function buildPitchedGableGeo(width: number, height: number, depth: number): THREE.BufferGeometry {
  const hw = width * 0.5;
  return buildExtrudedPolygonGeo([[-hw, 0], [hw, 0], [0, height]], depth);
}

/** Sculpted teardrop faceted festive balloon geometry (zero SphereGeometry primitives). */
function buildSculptedBalloonGeo(radius: number, height: number, radialSegs = 10): THREE.BufferGeometry {
  const profile: ReadonlyArray<readonly [number, number]> = [
    [0.0, 0.0],
    [radius * 0.24, height * 0.02],
    [radius * 0.14, height * 0.09],
    [radius * 0.44, height * 0.26],
    [radius * 0.84, height * 0.46],
    [radius * 1.0, height * 0.64],
    [radius * 0.92, height * 0.80],
    [radius * 0.60, height * 0.93],
    [0.0, height],
  ];
  return buildLatheProfileGeo(profile, radialSegs);
}

/** Sculpted multi-lobe rounded cel foliage puff (non-primitive organic cloud lobe). */
function buildPuffyFoliageLobeGeo(
  rx: number,
  ry: number,
  rz: number,
  radialSegs: number,
  phase: number,
): THREE.BufferGeometry {
  const profile: ReadonlyArray<readonly [number, number]> = [
    [0.0, 0.0],
    [0.58, ry * 0.08],
    [0.94, ry * 0.28],
    [1.04, ry * 0.52],
    [0.90, ry * 0.76],
    [0.54, ry * 0.93],
    [0.0, ry],
  ];
  return buildLatheProfileGeo(
    profile,
    radialSegs,
    (ang, ring) => {
      const lobe = 1.0 + Math.sin(ang * 5.0 + phase) * 0.09 + Math.cos(ang * 3.0 - phase * 1.3) * 0.06;
      const yWave = ring > 0 && ring < 6 ? Math.sin(ang * 4.0 + phase) * ry * 0.045 : 0;
      return [lobe, yWave] as const;
    },
    [rx, rz],
  );
}

/** Sculpted pastel cartoon circuit townhouse cottage prefab (zero primitive spam). */
function buildCartoonTownHousePrefab(): THREE.Object3D {
  const root = new THREE.Group();
  root.name = "Cartoon_Town_House";

  const stuccoParts: Array<{ readonly geo: THREE.BufferGeometry; readonly matrix?: THREE.Matrix4 }> = [
    // Deep hill foundation + main pastel stucco body + side alcove
    { geo: new THREE.BoxGeometry(6.8, 1.5, 5.8), matrix: new THREE.Matrix4().makeTranslation(0, -0.7, 0) },
    { geo: new THREE.BoxGeometry(6.4, 4.3, 5.4), matrix: new THREE.Matrix4().makeTranslation(0, 2.15, 0) },
    { geo: new THREE.BoxGeometry(2.1, 3.1, 3.0), matrix: new THREE.Matrix4().makeTranslation(3.8, 1.55, -0.3) },
    // Front & back pitched gable pediments
    { geo: buildPitchedGableGeo(6.4, 2.35, 5.36), matrix: new THREE.Matrix4().makeTranslation(0, 4.3, 0) },
    // Tapered chimney stack
    { geo: new THREE.BoxGeometry(0.95, 3.1, 0.95), matrix: new THREE.Matrix4().makeTranslation(-1.95, 5.95, -1.35) },
    // Projecting recessed-doorway porch jambs
    { geo: new THREE.BoxGeometry(0.36, 1.8, 0.56), matrix: new THREE.Matrix4().makeTranslation(-0.88, 0.9, 2.74) },
    { geo: new THREE.BoxGeometry(0.36, 1.8, 0.56), matrix: new THREE.Matrix4().makeTranslation(0.88, 0.9, 2.74) },
  ];
  // Sculpted curved porch arch voussoirs framing the recessed doorway
  for (let i = 0; i < 7; i++) {
    const ang = ((i + 0.5) / 7) * Math.PI;
    const ax = Math.cos(ang) * 0.88;
    const ay = 1.72 + Math.sin(ang) * 0.88;
    stuccoParts.push({
      geo: new THREE.BoxGeometry(0.42, 0.32, 0.6),
      matrix: new THREE.Matrix4().makeTranslation(ax, ay, 2.74).multiply(new THREE.Matrix4().makeRotationZ(ang - Math.PI * 0.5)),
    });
  }
  const stuccoGeo = mergePartGeometries(stuccoParts);
  root.add(new THREE.Mesh(stuccoGeo, new THREE.MeshStandardMaterial({ color: "#fff3dc", name: "mat_cartoon_stucco" })));

  // Pitched coral-red tiled roof with generous eaves overhang + scalloped tile ribs + porch canopy + chimney cap
  const roofSlopeAngle = Math.atan2(2.35, 3.2);
  const roofParts: Array<{ readonly geo: THREE.BufferGeometry; readonly matrix?: THREE.Matrix4 }> = [
    {
      geo: new THREE.BoxGeometry(4.65, 0.28, 6.75),
      matrix: new THREE.Matrix4().makeTranslation(-1.82, 5.32, 0).multiply(new THREE.Matrix4().makeRotationZ(roofSlopeAngle)),
    },
    {
      geo: new THREE.BoxGeometry(4.65, 0.28, 6.75),
      matrix: new THREE.Matrix4().makeTranslation(1.82, 5.32, 0).multiply(new THREE.Matrix4().makeRotationZ(-roofSlopeAngle)),
    },
    { geo: new THREE.BoxGeometry(0.46, 0.42, 6.9), matrix: new THREE.Matrix4().makeTranslation(0, 6.68, 0) },
    // Side alcove pitched overhang
    {
      geo: new THREE.BoxGeometry(2.6, 0.24, 3.7),
      matrix: new THREE.Matrix4().makeTranslation(3.9, 3.32, -0.3).multiply(new THREE.Matrix4().makeRotationZ(-0.32)),
    },
    // Front porch overhang eave
    {
      geo: new THREE.BoxGeometry(2.55, 0.22, 1.15),
      matrix: new THREE.Matrix4().makeTranslation(0, 2.84, 3.05).multiply(new THREE.Matrix4().makeRotationX(0.26)),
    },
    // Chimney crown cap
    { geo: new THREE.BoxGeometry(1.22, 0.28, 1.22), matrix: new THREE.Matrix4().makeTranslation(-1.95, 7.58, -1.35) },
  ];
  for (let r = -3; r <= 3; r++) {
    const rz = r * 0.94;
    roofParts.push(
      {
        geo: new THREE.BoxGeometry(4.55, 0.14, 0.16),
        matrix: new THREE.Matrix4().makeTranslation(-1.82, 5.46, rz).multiply(new THREE.Matrix4().makeRotationZ(roofSlopeAngle)),
      },
      {
        geo: new THREE.BoxGeometry(4.55, 0.14, 0.16),
        matrix: new THREE.Matrix4().makeTranslation(1.82, 5.46, rz).multiply(new THREE.Matrix4().makeRotationZ(-roofSlopeAngle)),
      },
    );
  }
  const roofGeo = mergePartGeometries(roofParts);
  root.add(new THREE.Mesh(roofGeo, new THREE.MeshStandardMaterial({ color: "#f25444", name: "mat_cartoon_roof" })));

  // Teal recessed arched wooden door, open shutters, sills, doorstep, and corner trim
  const trimParts: Array<{ readonly geo: THREE.BufferGeometry; readonly matrix?: THREE.Matrix4 }> = [
    { geo: buildArchedPanelGeo(1.42, 1.65, 0.18, 10), matrix: new THREE.Matrix4().makeTranslation(0, 0.08, 2.66) },
    { geo: new THREE.BoxGeometry(2.1, 0.18, 0.85), matrix: new THREE.Matrix4().makeTranslation(0, 0.09, 2.95) },
  ];
  for (const wx of [-2.12, 2.12]) {
    // Window sill + angled open shutters on both sides of front windows
    trimParts.push(
      { geo: new THREE.BoxGeometry(1.38, 0.16, 0.28), matrix: new THREE.Matrix4().makeTranslation(wx, 1.72, 2.78) },
      {
        geo: new THREE.BoxGeometry(0.42, 1.26, 0.12),
        matrix: new THREE.Matrix4().makeTranslation(wx - 0.72, 2.4, 2.78).multiply(new THREE.Matrix4().makeRotationY(0.28)),
      },
      {
        geo: new THREE.BoxGeometry(0.42, 1.26, 0.12),
        matrix: new THREE.Matrix4().makeTranslation(wx + 0.72, 2.4, 2.78).multiply(new THREE.Matrix4().makeRotationY(-0.28)),
      },
    );
  }
  // Corner timber pilasters
  for (const cx of [-3.18, 3.18]) {
    for (const cz of [-2.68, 2.68]) {
      trimParts.push({ geo: new THREE.BoxGeometry(0.28, 4.3, 0.28), matrix: new THREE.Matrix4().makeTranslation(cx, 2.15, cz) });
    }
  }
  const trimGeo = mergePartGeometries(trimParts);
  root.add(new THREE.Mesh(trimGeo, new THREE.MeshStandardMaterial({ color: "#24a8a0", name: "mat_cartoon_trim" })));

  // Warm glowing cottage windows (front ground, attic arch, and side windows)
  const winGeo = mergePartGeometries([
    { geo: new THREE.BoxGeometry(1.06, 1.24, 0.14), matrix: new THREE.Matrix4().makeTranslation(-2.12, 2.4, 2.72) },
    { geo: new THREE.BoxGeometry(1.06, 1.24, 0.14), matrix: new THREE.Matrix4().makeTranslation(2.12, 2.4, 2.72) },
    { geo: buildArchedPanelGeo(1.04, 0.78, 0.16, 8), matrix: new THREE.Matrix4().makeTranslation(0, 4.65, 2.72) },
    { geo: new THREE.BoxGeometry(0.14, 1.2, 1.1), matrix: new THREE.Matrix4().makeTranslation(-3.22, 2.4, 0.2) },
    { geo: new THREE.BoxGeometry(0.14, 1.1, 1.05), matrix: new THREE.Matrix4().makeTranslation(4.86, 1.85, -0.3) },
  ]);
  root.add(new THREE.Mesh(winGeo, new THREE.MeshStandardMaterial({ color: "#ffe28a", name: "mat_cartoon_window" })));
  return root;
}

/** Sculpted iconic candy windmill landmark (tapered tower + domed cap + 4 chamfered colorful sails). */
function buildCandyWindmillPrefab(): THREE.Object3D {
  const root = new THREE.Group();
  root.name = "Candy_Windmill";

  // Tapered bright tower + deep plinth + upper observation gallery ledge & balusters
  const towerParts: Array<{ readonly geo: THREE.BufferGeometry; readonly matrix?: THREE.Matrix4 }> = [
    { geo: new THREE.CylinderGeometry(3.25, 3.55, 1.6, 12, 2), matrix: new THREE.Matrix4().makeTranslation(0, -0.7, 0) },
    { geo: new THREE.CylinderGeometry(1.88, 3.15, 10.6, 12, 6), matrix: new THREE.Matrix4().makeTranslation(0, 5.3, 0) },
    { geo: new THREE.CylinderGeometry(2.68, 2.42, 0.36, 12, 1), matrix: new THREE.Matrix4().makeTranslation(0, 7.65, 0) },
    { geo: new THREE.CylinderGeometry(2.62, 2.62, 0.14, 12, 1), matrix: new THREE.Matrix4().makeTranslation(0, 8.45, 0) },
  ];
  for (let i = 0; i < 8; i++) {
    const a = (i / 8) * Math.PI * 2;
    towerParts.push({
      geo: new THREE.BoxGeometry(0.18, 0.78, 0.18),
      matrix: new THREE.Matrix4().makeTranslation(Math.cos(a) * 2.5, 8.06, Math.sin(a) * 2.5),
    });
  }
  const towerGeo = mergePartGeometries(towerParts);
  root.add(new THREE.Mesh(towerGeo, new THREE.MeshStandardMaterial({ color: "#fff7ea", name: "mat_candy_tower" })));

  // Sculpted onion-domed cap + finial + festive candy stripes + rotor nose cone
  const domeProfile: ReadonlyArray<readonly [number, number]> = [
    [2.28, 10.35],
    [2.45, 10.62],
    [2.24, 11.25],
    [1.82, 11.95],
    [1.18, 12.62],
    [0.44, 13.12],
    [0.14, 13.55],
    [0.0, 14.05],
  ];
  const capGeo = mergePartGeometries([
    { geo: buildLatheProfileGeo(domeProfile, 12) },
    { geo: new THREE.CylinderGeometry(2.84, 2.94, 0.58, 12, 1), matrix: new THREE.Matrix4().makeTranslation(0, 2.4, 0) },
    { geo: new THREE.CylinderGeometry(2.42, 2.52, 0.54, 12, 1), matrix: new THREE.Matrix4().makeTranslation(0, 5.4, 0) },
    // Forward rotor hub shaft & nose cone facing +Z (clears gallery balcony cleanly)
    {
      geo: new THREE.CylinderGeometry(0.34, 0.68, 1.65, 10, 2),
      matrix: new THREE.Matrix4().makeTranslation(0, 9.25, 2.48).multiply(new THREE.Matrix4().makeRotationX(Math.PI * 0.5)),
    },
  ]);
  root.add(new THREE.Mesh(capGeo, new THREE.MeshStandardMaterial({ color: "#ff5b6e", name: "mat_candy_cap" })));

  // Build 4 chamfered colorful sails (2 opposing cyan + 2 perpendicular sunshine gold)
  const buildSailPair = (angles: readonly number[]): THREE.BufferGeometry => {
    const parts: Array<{ readonly geo: THREE.BufferGeometry; readonly matrix?: THREE.Matrix4 }> = [];
    const hubZ = 2.96;
    const hubY = 9.25;
    for (const rot of angles) {
      const bladeRoot = new THREE.Matrix4()
        .makeTranslation(0, hubY, hubZ)
        .multiply(new THREE.Matrix4().makeRotationZ(rot));
      // Tapered radial main spar
      parts.push({
        geo: new THREE.BoxGeometry(0.24, 5.3, 0.2),
        matrix: bladeRoot.clone().multiply(new THREE.Matrix4().makeTranslation(0, 2.75, 0)),
      });
      // Chamfered tapered colorful sail slats (aerodynamically pitched around spar)
      const slatSpecs: ReadonlyArray<readonly [number, number, number]> = [
        [1.55, 1.15, 0.85],
        [2.55, 1.38, 0.92],
        [3.6, 1.56, 0.96],
        [4.65, 1.32, 0.88],
      ];
      for (const [sy, sw, sh] of slatSpecs) {
        parts.push({
          geo: new THREE.BoxGeometry(sw, sh, 0.1),
          matrix: bladeRoot
            .clone()
            .multiply(new THREE.Matrix4().makeTranslation(sw * 0.48 + 0.08, sy, 0.08))
            .multiply(new THREE.Matrix4().makeRotationY(0.2)),
        });
      }
      // Outer beveled sail tip rail
      parts.push({
        geo: new THREE.BoxGeometry(0.14, 4.1, 0.14),
        matrix: bladeRoot
          .clone()
          .multiply(new THREE.Matrix4().makeTranslation(1.32, 3.15, 0.16))
          .multiply(new THREE.Matrix4().makeRotationZ(-0.04)),
      });
    }
    return mergePartGeometries(parts);
  };
  root.add(
    new THREE.Mesh(
      buildSailPair([Math.PI * 0.25, Math.PI * 1.25]),
      new THREE.MeshStandardMaterial({ color: "#29c5f6", name: "mat_windmill_sail_cyan" }),
    ),
    new THREE.Mesh(
      buildSailPair([Math.PI * 0.75, Math.PI * 1.75]),
      new THREE.MeshStandardMaterial({ color: "#ffcf33", name: "mat_windmill_sail_gold" }),
    ),
  );

  // Glowing arched doorway & spiral tower windows
  const winGeo = mergePartGeometries([
    { geo: buildArchedPanelGeo(1.26, 1.55, 0.26, 8), matrix: new THREE.Matrix4().makeTranslation(0, 0.08, 3.06) },
    { geo: buildArchedPanelGeo(0.86, 0.75, 0.24, 8), matrix: new THREE.Matrix4().makeTranslation(0, 4.0, 2.66) },
    {
      geo: buildArchedPanelGeo(0.82, 0.7, 0.24, 8),
      matrix: new THREE.Matrix4().makeTranslation(2.42, 6.2, 0).multiply(new THREE.Matrix4().makeRotationY(Math.PI * 0.5)),
    },
    {
      geo: buildArchedPanelGeo(0.82, 0.7, 0.24, 8),
      matrix: new THREE.Matrix4().makeTranslation(-2.42, 6.2, 0).multiply(new THREE.Matrix4().makeRotationY(-Math.PI * 0.5)),
    },
  ]);
  root.add(new THREE.Mesh(winGeo, new THREE.MeshStandardMaterial({ color: "#ffd972", name: "mat_cartoon_window" })));
  return root;
}

/** Sculpted festive trackside balloon cluster (tether pole + 3 faceted yellow/coral/cyan floating balloons). */
function buildTrackBalloonClusterPrefab(): THREE.Object3D {
  const root = new THREE.Group();
  root.name = "Track_Balloon_Cluster";

  const poleTop = new THREE.Vector3(0, 3.65, 0);
  const balloonSpecs: ReadonlyArray<{ readonly pos: [number, number, number]; readonly tilt: [number, number]; readonly r: number; readonly h: number; readonly color: string; readonly matName: string }> = [
    { pos: [-1.05, 6.45, 0.35], tilt: [0.08, 0.16], r: 1.02, h: 2.38, color: "#ffd82b", matName: "mat_balloon_yellow" },
    { pos: [0.22, 7.65, -0.22], tilt: [-0.05, -0.06], r: 1.18, h: 2.72, color: "#ff5768", matName: "mat_balloon_coral" },
    { pos: [1.08, 6.1, 0.45], tilt: [0.1, -0.18], r: 0.96, h: 2.24, color: "#22d3ee", matName: "mat_balloon_cyan" },
  ];

  // Weighted base plinth + tapered tether pole + collar + 3 slender angled tether cords
  const poleParts: Array<{ readonly geo: THREE.BufferGeometry; readonly matrix?: THREE.Matrix4 }> = [
    { geo: new THREE.CylinderGeometry(0.52, 0.76, 0.9, 10, 1), matrix: new THREE.Matrix4().makeTranslation(0, -0.35, 0) },
    { geo: new THREE.CylinderGeometry(0.36, 0.54, 0.32, 10, 1), matrix: new THREE.Matrix4().makeTranslation(0, 0.24, 0) },
    { geo: new THREE.CylinderGeometry(0.085, 0.14, 3.6, 8, 2), matrix: new THREE.Matrix4().makeTranslation(0, 1.9, 0) },
    { geo: new THREE.CylinderGeometry(0.24, 0.24, 0.16, 10, 1), matrix: new THREE.Matrix4().makeTranslation(0, 3.62, 0) },
  ];
  const upAxis = new THREE.Vector3(0, 1, 0);
  for (const b of balloonSpecs) {
    const target = new THREE.Vector3(b.pos[0], b.pos[1] + 0.08, b.pos[2]);
    const delta = target.clone().sub(poleTop);
    const len = delta.length();
    const mid = poleTop.clone().addScaledVector(delta, 0.5);
    const quat = new THREE.Quaternion().setFromUnitVectors(upAxis, delta.clone().normalize());
    const m = new THREE.Matrix4().compose(mid, quat, new THREE.Vector3(1, 1, 1));
    poleParts.push({ geo: new THREE.CylinderGeometry(0.028, 0.032, len, 6, 1), matrix: m });
  }
  root.add(
    new THREE.Mesh(
      mergePartGeometries(poleParts),
      new THREE.MeshStandardMaterial({ color: "#f4f7fc", name: "mat_cartoon_trim" }),
    ),
  );

  // 3 sculpted faceted floating balloons
  for (const b of balloonSpecs) {
    const m = new THREE.Matrix4()
      .makeTranslation(b.pos[0], b.pos[1], b.pos[2])
      .multiply(new THREE.Matrix4().makeRotationX(b.tilt[0]))
      .multiply(new THREE.Matrix4().makeRotationZ(b.tilt[1]));
    const balloonGeo = mergePartGeometries([
      { geo: buildSculptedBalloonGeo(b.r, b.h, 10), matrix: m },
    ]);
    root.add(new THREE.Mesh(balloonGeo, new THREE.MeshStandardMaterial({ color: b.color, name: b.matName })));
  }
  return root;
}

/** Sculpted tiered colorful racing grandstand with striped overhead canopy & support pillars. */
function buildCircuitGrandstandPrefab(): THREE.Object3D {
  const root = new THREE.Group();
  root.name = "Circuit_Grandstand";

  // Stepped concrete foundation, 5 riser decks, back wall, side walls, and front curb (faces +Z)
  const baseParts: Array<{ readonly geo: THREE.BufferGeometry; readonly matrix?: THREE.Matrix4 }> = [
    { geo: new THREE.BoxGeometry(12.8, 1.5, 6.4), matrix: new THREE.Matrix4().makeTranslation(0, -0.7, 0) },
    { geo: new THREE.BoxGeometry(12.6, 4.1, 0.42), matrix: new THREE.Matrix4().makeTranslation(0, 2.05, -2.85) },
    { geo: new THREE.BoxGeometry(0.42, 3.6, 5.9), matrix: new THREE.Matrix4().makeTranslation(-6.15, 1.8, 0) },
    { geo: new THREE.BoxGeometry(0.42, 3.6, 5.9), matrix: new THREE.Matrix4().makeTranslation(6.15, 1.8, 0) },
    { geo: new THREE.BoxGeometry(12.6, 0.85, 0.28), matrix: new THREE.Matrix4().makeTranslation(0, 0.42, 2.86) },
  ];
  for (let tier = 0; tier < 5; tier++) {
    const tz = 2.15 - tier * 1.05;
    const th = 0.62 + tier * 0.56;
    baseParts.push({
      geo: new THREE.BoxGeometry(11.9, th, 1.08),
      matrix: new THREE.Matrix4().makeTranslation(0, th * 0.5, tz),
    });
  }
  root.add(
    new THREE.Mesh(
      mergePartGeometries(baseParts),
      new THREE.MeshStandardMaterial({ color: "#f2f5fb", name: "mat_cartoon_stucco" }),
    ),
  );

  // Alternating bright blue and sunshine gold bleacher seats & backrests
  const blueSeats: Array<{ readonly geo: THREE.BufferGeometry; readonly matrix?: THREE.Matrix4 }> = [];
  const goldSeats: Array<{ readonly geo: THREE.BufferGeometry; readonly matrix?: THREE.Matrix4 }> = [];
  for (let tier = 0; tier < 5; tier++) {
    const tz = 2.15 - tier * 1.05;
    const topY = 0.62 + tier * 0.56;
    const target = tier % 2 === 0 ? blueSeats : goldSeats;
    target.push(
      { geo: new THREE.BoxGeometry(11.5, 0.16, 0.56), matrix: new THREE.Matrix4().makeTranslation(0, topY + 0.12, tz + 0.1) },
      { geo: new THREE.BoxGeometry(11.5, 0.34, 0.12), matrix: new THREE.Matrix4().makeTranslation(0, topY + 0.34, tz - 0.18) },
    );
  }
  // Add decorative end divider rails so both seat meshes are rich & detailed
  for (const dx of [-3.6, 0, 3.6]) {
    goldSeats.push({ geo: new THREE.BoxGeometry(0.18, 0.48, 4.9), matrix: new THREE.Matrix4().makeTranslation(dx, 2.25, 0.1) });
  }
  root.add(
    new THREE.Mesh(mergePartGeometries(blueSeats), new THREE.MeshStandardMaterial({ color: "#2e8bff", name: "mat_bleacher_blue" })),
    new THREE.Mesh(mergePartGeometries(goldSeats), new THREE.MeshStandardMaterial({ color: "#ffbe2e", name: "mat_bleacher_gold" })),
  );

  // Support pillars, cantilevered roof struts, cross-beams & front safety rail
  const steelParts: Array<{ readonly geo: THREE.BufferGeometry; readonly matrix?: THREE.Matrix4 }> = [
    { geo: new THREE.BoxGeometry(12.8, 0.24, 0.24), matrix: new THREE.Matrix4().makeTranslation(0, 5.75, -2.75) },
    { geo: new THREE.BoxGeometry(12.8, 0.22, 0.22), matrix: new THREE.Matrix4().makeTranslation(0, 6.45, 2.55) },
    { geo: new THREE.BoxGeometry(12.4, 0.12, 0.12), matrix: new THREE.Matrix4().makeTranslation(0, 1.38, 2.86) },
  ];
  for (const px of [-5.8, -1.95, 1.95, 5.8]) {
    steelParts.push(
      { geo: new THREE.CylinderGeometry(0.18, 0.22, 6.0, 8, 2), matrix: new THREE.Matrix4().makeTranslation(px, 3.0, -2.75) },
      {
        geo: new THREE.BoxGeometry(0.18, 0.22, 6.1),
        matrix: new THREE.Matrix4().makeTranslation(px, 6.12, -0.05).multiply(new THREE.Matrix4().makeRotationX(-0.13)),
      },
      {
        geo: new THREE.BoxGeometry(0.14, 2.6, 0.14),
        matrix: new THREE.Matrix4().makeTranslation(px, 5.0, -1.75).multiply(new THREE.Matrix4().makeRotationX(0.62)),
      },
    );
  }
  for (const hx of [-5.6, -2.8, 0, 2.8, 5.6]) {
    steelParts.push({ geo: new THREE.BoxGeometry(0.1, 0.62, 0.1), matrix: new THREE.Matrix4().makeTranslation(hx, 1.08, 2.86) });
  }
  root.add(
    new THREE.Mesh(
      mergePartGeometries(steelParts),
      new THREE.MeshStandardMaterial({ color: "#475575", name: "mat_rally_steel" }),
    ),
  );

  // Striped cantilevered overhead race canopy (7 alternating vivid red & crisp white strips + valance)
  const redStrips: Array<{ readonly geo: THREE.BufferGeometry; readonly matrix?: THREE.Matrix4 }> = [];
  const whiteStrips: Array<{ readonly geo: THREE.BufferGeometry; readonly matrix?: THREE.Matrix4 }> = [];
  const stripCount = 7;
  const totalCanopyW = 13.4;
  const stripW = totalCanopyW / stripCount;
  for (let i = 0; i < stripCount; i++) {
    const sx = -totalCanopyW * 0.5 + (i + 0.5) * stripW;
    const list = i % 2 === 0 ? redStrips : whiteStrips;
    list.push(
      {
        geo: new THREE.BoxGeometry(stripW - 0.04, 0.2, 6.55),
        matrix: new THREE.Matrix4().makeTranslation(sx, 6.32, 0.02).multiply(new THREE.Matrix4().makeRotationX(-0.13)),
      },
      {
        geo: new THREE.BoxGeometry(stripW - 0.04, 0.56, 0.16),
        matrix: new THREE.Matrix4().makeTranslation(sx, 6.42, 3.24),
      },
    );
  }
  root.add(
    new THREE.Mesh(mergePartGeometries(redStrips), new THREE.MeshStandardMaterial({ color: "#ff4757", name: "mat_canopy_red" })),
    new THREE.Mesh(mergePartGeometries(whiteStrips), new THREE.MeshStandardMaterial({ color: "#ffffff", name: "mat_canopy_white" })),
  );
  return root;
}

/** Sculpted multi-lobe stylized rounded cel foliage tree cluster + tapered trunks (zero primitive spam). */
function buildPuffyTreeClusterPrefab(): THREE.Object3D {
  const root = new THREE.Group();
  root.name = "Puffy_Tree_Cluster";

  // Tapered hero trunk + root flare + Y-branches + companion trunk
  const trunkGeo = mergePartGeometries([
    { geo: new THREE.CylinderGeometry(0.46, 0.72, 1.4, 9, 2), matrix: new THREE.Matrix4().makeTranslation(-0.35, -0.45, 0.1) },
    {
      geo: new THREE.CylinderGeometry(0.28, 0.52, 4.1, 9, 3),
      matrix: new THREE.Matrix4().makeTranslation(-0.35, 2.0, 0.1).multiply(new THREE.Matrix4().makeRotationZ(-0.05)),
    },
    {
      geo: new THREE.CylinderGeometry(0.16, 0.28, 2.1, 7, 2),
      matrix: new THREE.Matrix4().makeTranslation(-0.98, 3.7, 0.35).multiply(new THREE.Matrix4().makeRotationZ(0.46)),
    },
    {
      geo: new THREE.CylinderGeometry(0.16, 0.26, 1.9, 7, 2),
      matrix: new THREE.Matrix4().makeTranslation(0.25, 3.55, -0.25).multiply(new THREE.Matrix4().makeRotationZ(-0.42)),
    },
    // Companion smaller tree trunk
    { geo: new THREE.CylinderGeometry(0.32, 0.52, 1.2, 8, 1), matrix: new THREE.Matrix4().makeTranslation(1.55, -0.4, -0.55) },
    {
      geo: new THREE.CylinderGeometry(0.2, 0.36, 3.05, 8, 2),
      matrix: new THREE.Matrix4().makeTranslation(1.55, 1.5, -0.55).multiply(new THREE.Matrix4().makeRotationZ(0.08)),
    },
  ]);
  root.add(new THREE.Mesh(trunkGeo, new THREE.MeshStandardMaterial({ color: "#8a5a3c", name: "mat_puffy_bark" })));

  // Lush multi-lobe stylized rounded cel foliage crown
  const mainCrownGeo = mergePartGeometries([
    { geo: buildPuffyFoliageLobeGeo(2.35, 2.55, 2.25, 10, 0.3), matrix: new THREE.Matrix4().makeTranslation(-0.4, 3.45, 0.1) },
    { geo: buildPuffyFoliageLobeGeo(1.75, 1.95, 1.7, 10, 1.4), matrix: new THREE.Matrix4().makeTranslation(-1.75, 3.65, 0.65) },
    { geo: buildPuffyFoliageLobeGeo(1.68, 1.88, 1.65, 10, 2.7), matrix: new THREE.Matrix4().makeTranslation(0.65, 3.5, -0.65) },
    { geo: buildPuffyFoliageLobeGeo(1.52, 1.75, 1.5, 9, 4.1), matrix: new THREE.Matrix4().makeTranslation(-0.95, 3.3, -1.1) },
    // Companion tree lower puffy lobes
    { geo: buildPuffyFoliageLobeGeo(1.62, 1.82, 1.58, 10, 0.9), matrix: new THREE.Matrix4().makeTranslation(1.68, 2.55, -0.55) },
    { geo: buildPuffyFoliageLobeGeo(1.22, 1.42, 1.18, 9, 3.2), matrix: new THREE.Matrix4().makeTranslation(2.45, 2.4, 0.1) },
  ]);
  root.add(new THREE.Mesh(mainCrownGeo, new THREE.MeshStandardMaterial({ color: "#34bd52", name: "mat_puffy_foliage" })));

  // Sunlit bright upper crown tufts
  const brightTuftGeo = mergePartGeometries([
    { geo: buildPuffyFoliageLobeGeo(1.68, 1.75, 1.62, 10, 1.9), matrix: new THREE.Matrix4().makeTranslation(-0.32, 4.95, 0.18) },
    { geo: buildPuffyFoliageLobeGeo(1.18, 1.28, 1.15, 9, 3.8), matrix: new THREE.Matrix4().makeTranslation(1.65, 3.55, -0.45) },
  ]);
  root.add(new THREE.Mesh(brightTuftGeo, new THREE.MeshStandardMaterial({ color: "#64db58", name: "mat_puffy_foliage_bright" })));
  return root;
}

function createDistantSkylineRingMesh(): { mesh: THREE.Mesh; texture: THREE.CanvasTexture | null } {
  let tex: THREE.CanvasTexture | null = null;
  if (typeof document !== "undefined") {
    const w = 1024;
    const h = 256;
    const c = document.createElement("canvas");
    c.width = w;
    c.height = h;
    const ctx = c.getContext("2d");
    if (ctx) {
      const haze = ctx.createLinearGradient(0, h, 0, 0);
      haze.addColorStop(0, "rgba(14, 42, 72, 0.78)");
      haze.addColorStop(0.32, "rgba(26, 22, 54, 0.42)");
      haze.addColorStop(1, "rgba(0, 0, 0, 0)");
      ctx.fillStyle = haze;
      ctx.fillRect(0, 0, w, h);

      const rng = createSeededRng(42);
      const drawLayer = (count: number, minH: number, maxH: number, fill: string, winAlpha: number) => {
        for (let i = 0; i < count; i++) {
          const bw = 12 + rng() * 32;
          const bh = minH + rng() * (maxH - minH);
          const bx = (i / count) * w + (rng() - 0.5) * 14;
          const by = h - bh;
          ctx.fillStyle = fill;
          ctx.fillRect(bx, by, bw, bh);
          for (let wy = by + 6; wy < h - 8; wy += 6) {
            if (rng() < 0.3) continue;
            for (let wx = bx + 2; wx < bx + bw - 4; wx += 5) {
              if (rng() < 0.65) continue;
              ctx.fillStyle = rng() < 0.55 ? `rgba(170,220,255,${winAlpha})` : `rgba(255,196,120,${winAlpha})`;
              ctx.fillRect(wx, wy, 2.2, 3.0);
            }
          }
        }
      };
      drawLayer(56, 70, 195, "#060c18", 0.36);
      drawLayer(44, 42, 132, "#091222", 0.56);
      tex = new THREE.CanvasTexture(c);
      tex.colorSpace = THREE.SRGBColorSpace;
      tex.wrapS = THREE.RepeatWrapping;
      tex.repeat.set(2, 1);
    }
  }
  const geo = new THREE.CylinderGeometry(350, 350, 145, 64, 1, true);
  const mat = new THREE.MeshBasicMaterial({
    color: tex ? 0xffffff : 0x0b152a,
    map: tex,
    side: THREE.BackSide,
    transparent: true,
    opacity: tex ? 1.0 : 0.75,
    depthWrite: false,
    fog: false,
  });
  const mesh = new THREE.Mesh(geo, mat);
  mesh.name = "PressMakeDistantSkylineRing";
  mesh.position.y = 62;
  mesh.userData.pressmakeRole = "sky";
  return { mesh, texture: tex };
}

interface PreparedPrefabPart {
  readonly geometry: THREE.BufferGeometry;
  readonly material: THREE.Material;
  readonly localMatrix: THREE.Matrix4;
}

function sampleFootprintGroundY(
  sampleHeight: (x: number, z: number) => number,
  x: number,
  z: number,
  radius: number,
): number {
  if (radius <= 0) return sampleHeight(x, z);
  return Math.min(
    sampleHeight(x, z),
    sampleHeight(x - radius, z),
    sampleHeight(x + radius, z),
    sampleHeight(x, z - radius),
    sampleHeight(x, z + radius),
  );
}

/**
 * Deterministic seeded kitbash world dressing & spatial InstancedMesh batcher.
 * Ports Route B coastal villa/pine/cypress cliffside clusters (with 5-point minimum
 * footprint grounding, real cast/receive shadows, and smooth outlines) AND Route A
 * foreground/second-row urban neon canyons + distant skyline ring, with zero raw
 * `IcosahedronGeometry` bush spam.
 */
export function createKitbashDressing(
  scene: THREE.Scene,
  opts: KitbashDressingOptions = {},
): KitbashDressingHandle {
  const look: CinemaLookPreset = opts.look ?? "stylized-cel";
  const style = opts.style ?? (look === "unbound-neon" ? "urban-canyon" : "coastal");
  const lighting = opts.lighting ?? getCelLightingController(scene);
  const defaultCastShadow = opts.castShadow ?? (look === "stylized-cel");
  const defaultReceiveShadow = opts.receiveShadow ?? true;
  const defaultOutline = opts.outline !== undefined ? opts.outline !== false : look === "stylized-cel";
  const outlineConfig: SmoothOutlineOptions = typeof opts.outline === "object" ? opts.outline : { thickness: 0.92, minWidth: 0.016, maxWidth: 0.095, maxDistance: 360 };
  const useInstancing = opts.useInstancing ?? true;
  const defaultFootprint = Math.max(0, opts.footprintRadius ?? 2.8);
  const exclusions = opts.exclusions ?? [];

  const group = new THREE.Group();
  group.name = "PressMakeKitbashDressing";
  group.userData.pressmakeRole = "dressing";

  const instancedMeshes: THREE.InstancedMesh[] = [];
  const placements: KitbashPlacementRecord[] = [];
  const ownedGeometries: THREE.BufferGeometry[] = [];
  const ownedMaterials: THREE.Material[] = [];
  const ownedTextures: THREE.Texture[] = [];
  const outlineHandles: SmoothOutlineHandle[] = [];
  const clonedObjects: THREE.Object3D[] = [];

  let skylineMesh: THREE.Mesh | null = null;
  if (opts.distantSkyline ?? (style === "urban-canyon")) {
    const ring = createDistantSkylineRingMesh();
    skylineMesh = ring.mesh;
    ownedGeometries.push(ring.mesh.geometry);
    ownedMaterials.push(ring.mesh.material as THREE.Material);
    if (ring.texture) ownedTextures.push(ring.texture);
    group.add(skylineMesh);
  }

  function clearPopulated(): void {
    for (const h of outlineHandles) h.dispose();
    outlineHandles.length = 0;
    for (const inst of instancedMeshes) {
      group.remove(inst);
      inst.dispose();
    }
    instancedMeshes.length = 0;
    for (const obj of clonedObjects) group.remove(obj);
    clonedObjects.length = 0;
    placements.length = 0;
  }

  function disposePrefabMap(prefabs: Record<string, THREE.Object3D>): void {
    const disposedGeos = new Set<THREE.BufferGeometry>();
    const disposedMats = new Set<THREE.Material>();
    for (const root of Object.values(prefabs)) {
      root.traverse((obj) => {
        if (!(obj instanceof THREE.Mesh)) return;
        if (obj.geometry && !disposedGeos.has(obj.geometry)) {
          disposedGeos.add(obj.geometry);
          obj.geometry.dispose();
        }
        const mats = Array.isArray(obj.material) ? obj.material : obj.material ? [obj.material] : [];
        for (const m of mats) {
          if (!disposedMats.has(m)) {
            disposedMats.add(m);
            m.dispose();
          }
        }
      });
    }
  }

  function buildDefaultPrefabMap(): Record<string, THREE.Object3D> {
    if (style === "urban-canyon") {
      const tA = buildSculptedTowerPrefab("Tower_Glass_A", false);
      const tB = buildSculptedTowerPrefab("Tower_Cyber_B", true);
      return { Tower_Glass_A: tA, Tower_Cyber_B: tB };
    }
    if (style === "cartoon-circuit") {
      return {
        Cartoon_Town_House: buildCartoonTownHousePrefab(),
        Candy_Windmill: buildCandyWindmillPrefab(),
        Track_Balloon_Cluster: buildTrackBalloonClusterPrefab(),
        Circuit_Grandstand: buildCircuitGrandstandPrefab(),
        Puffy_Tree_Cluster: buildPuffyTreeClusterPrefab(),
      };
    }
    if (style === "custom") {
      // Never silently inject Mediterranean villas/pines when caller requested custom dressing.
      return {};
    }
    const villa = buildSculptedVillaPrefab();
    const pine = buildSculptedPinePrefab();
    const cypress = buildSculptedCypressPrefab();
    return {
      Mediterranean_Villa: villa,
      Pine_Cluster_A: pine,
      Cypress_Tall_B: cypress,
    };
  }

  function resolveDefaultZones(availableNames: readonly string[]): KitbashPlacementZone[] {
    if (opts.zones && opts.zones.length > 0) return [...opts.zones];
    const track = opts.track;
    if (style === "urban-canyon") {
      const towerNames = availableNames.filter((n) => n.toLowerCase().includes("tower"));
      const picks = towerNames.length > 0 ? towerNames : availableNames;
      if (track) {
        const hw = track.roadHalfWidth;
        return [
          {
            name: "UrbanFrontCanyon",
            kind: "corridor",
            prefabs: picks,
            side: "both",
            stepS: 26,
            lateralMin: hw + 14.5,
            lateralMax: hw + 20.5,
            scaleRange: [0.92, 1.16],
            heightScaleRange: [0.88, 1.34],
            sink: 0.2,
            yawMode: "face-road",
            castShadow: defaultCastShadow,
            receiveShadow: true,
            outline: false,
            windowQuality: "near",
          },
          {
            name: "UrbanSecondRowSkyline",
            kind: "corridor",
            prefabs: picks,
            side: "both",
            stepS: 36,
            lateralMin: hw + 44,
            lateralMax: hw + 62,
            scaleRange: [1.1, 1.4],
            heightScaleRange: [1.28, 1.88],
            sink: 0.2,
            yawMode: "cardinal",
            castShadow: false,
            receiveShadow: false,
            outline: false,
            windowQuality: "distant",
          },
        ];
      }
      return [
        {
          name: "UrbanRing",
          kind: "ring",
          prefabs: picks,
          innerRadius: 26,
          outerRadius: 95,
          count: 24,
          scaleRange: [0.9, 1.25],
          heightScaleRange: [0.9, 1.65],
          sink: 0.2,
          yawMode: "cardinal",
          windowQuality: "near",
        },
      ];
    }

    if (style === "cartoon-circuit") {
      const pickBy = (needle: string): readonly string[] => {
        const matched = availableNames.filter((n) => n.toLowerCase().includes(needle));
        return matched.length > 0 ? matched : availableNames;
      };
      const grandstands = pickBy("grandstand");
      const windmills = pickBy("windmill");
      const houses = pickBy("house");
      const balloons = pickBy("balloon");
      const trees = pickBy("tree");

      if (track) {
        const hw = track.roadHalfWidth;
        return [
          {
            name: "CartoonCircuitGrandstands",
            kind: "corridor",
            prefabs: grandstands,
            side: -1,
            stepS: 68,
            lateralMin: hw + 11.5,
            lateralMax: hw + 15.0,
            minSpacing: 16,
            footprintRadius: 5.5,
            scaleRange: [0.96, 1.08],
            sink: 0.65,
            yawMode: "face-road",
            castShadow: defaultCastShadow,
            receiveShadow: defaultReceiveShadow,
            outline: defaultOutline,
          },
          {
            name: "CartoonCircuitWindmills",
            kind: "corridor",
            prefabs: windmills,
            side: 1,
            stepS: 82,
            lateralMin: hw + 16.0,
            lateralMax: hw + 21.5,
            minSpacing: 14,
            footprintRadius: 5.2,
            scaleRange: [0.95, 1.12],
            sink: 0.7,
            yawMode: "face-road",
            castShadow: defaultCastShadow,
            receiveShadow: defaultReceiveShadow,
            outline: defaultOutline,
          },
          {
            name: "CartoonCircuitTownHouses",
            kind: "corridor",
            prefabs: houses,
            side: "both",
            stepS: 44,
            lateralMin: hw + 12.5,
            lateralMax: hw + 20.5,
            density: 0.85,
            minSpacing: 11.5,
            footprintRadius: 4.8,
            scaleRange: [0.94, 1.12],
            sink: 0.65,
            yawMode: "face-road",
            castShadow: defaultCastShadow,
            receiveShadow: defaultReceiveShadow,
            outline: defaultOutline,
          },
          {
            name: "CartoonCircuitBalloons",
            kind: "corridor",
            prefabs: balloons,
            side: "both",
            stepS: 30,
            lateralMin: hw + 6.5,
            lateralMax: hw + 10.5,
            density: 0.85,
            minSpacing: 7.5,
            footprintRadius: 3.0,
            scaleRange: [0.92, 1.16],
            sink: 0.3,
            yawMode: "random",
            castShadow: defaultCastShadow,
            receiveShadow: defaultReceiveShadow,
            outline: defaultOutline,
          },
          {
            name: "CartoonCircuitPuffyGroves",
            kind: "corridor",
            prefabs: trees,
            side: "both",
            stepS: 17,
            lateralMin: hw + 7.2,
            lateralMax: hw + 21.0,
            density: 0.85,
            minSpacing: 7.2,
            footprintRadius: 3.8,
            scaleRange: [0.88, 1.22],
            sink: 0.6,
            yawMode: "random",
            castShadow: defaultCastShadow,
            receiveShadow: defaultReceiveShadow,
            outline: defaultOutline,
          },
        ];
      }
      return [
        {
          name: "CartoonCircuitRing",
          kind: "ring",
          prefabs: availableNames,
          innerRadius: 20,
          outerRadius: 85,
          count: 28,
          minSpacing: 9.5,
          scaleRange: [0.9, 1.16],
          sink: 0.6,
          yawMode: "random",
          castShadow: defaultCastShadow,
          receiveShadow: defaultReceiveShadow,
          outline: defaultOutline,
        },
      ];
    }

    if (style === "custom") {
      if (track) {
        const hw = track.roadHalfWidth;
        return [
          {
            name: "CustomCorridorDressing",
            kind: "corridor",
            prefabs: availableNames,
            side: "both",
            stepS: 24,
            lateralMin: hw + 8,
            lateralMax: hw + 22,
            scaleRange: [0.92, 1.16],
            sink: 0.6,
            yawMode: "face-road",
            castShadow: defaultCastShadow,
            receiveShadow: defaultReceiveShadow,
            outline: defaultOutline,
          },
        ];
      }
      return [
        {
          name: "CustomScenicRing",
          kind: "ring",
          prefabs: availableNames,
          innerRadius: 20,
          outerRadius: 90,
          count: 24,
          scaleRange: [0.9, 1.2],
          sink: 0.6,
          yawMode: "random",
          castShadow: defaultCastShadow,
          receiveShadow: defaultReceiveShadow,
          outline: defaultOutline,
        },
      ];
    }

    // Coastal stylized defaults
    const villas = availableNames.filter((n) => n.toLowerCase().includes("villa"));
    const trees = availableNames.filter((n) => n.toLowerCase().includes("pine") || n.toLowerCase().includes("cypress"));
    const treeList = trees.length > 0 ? trees : availableNames;
    const villaList = villas.length > 0 ? villas : availableNames;

    if (track) {
      const hw = track.roadHalfWidth;
      return [
        {
          name: "CoastalVillageClusters",
          kind: "corridor",
          prefabs: villaList,
          side: -1,
          stepS: 54,
          lateralMin: hw + 15,
          lateralMax: hw + 28,
          scaleRange: [1.05, 1.24],
          sink: 0.7,
          yawMode: "face-road",
          castShadow: defaultCastShadow,
          receiveShadow: defaultReceiveShadow,
          outline: defaultOutline,
          cluster: {
            companionPrefabs: treeList,
            count: 3,
            radius: 7.5,
            scaleRange: [0.9, 1.12],
            sink: 1.6,
          },
        },
        {
          name: "CoastalHillsideGroves",
          kind: "corridor",
          prefabs: treeList,
          side: -1,
          stepS: 15,
          lateralMin: hw + 5.4,
          lateralMax: hw + 24,
          density: 0.82,
          scaleRange: [0.86, 1.28],
          sink: 1.5,
          yawMode: "random",
          castShadow: defaultCastShadow,
          receiveShadow: defaultReceiveShadow,
          outline: defaultOutline,
        },
      ];
    }

    return [
      {
        name: "CoastalScenicRing",
        kind: "ring",
        prefabs: availableNames,
        innerRadius: 20,
        outerRadius: 90,
        count: 26,
        scaleRange: [0.88, 1.24],
        sink: 0.8,
        yawMode: "random",
        castShadow: defaultCastShadow,
        receiveShadow: defaultReceiveShadow,
        outline: defaultOutline,
      },
    ];
  }

  function populateFromPrefabs(rawPrefabs: Record<string, THREE.Object3D>): void {
    clearPopulated();
    const availableNames = Object.keys(rawPrefabs);
    if (availableNames.length === 0) return;
    const zones = resolveDefaultZones(availableNames);
    const rng = createSeededRng((opts.seed ?? 2026) ^ 0x4b12a);
    const track = opts.track;

    const findPrefabEntry = (requested: string): { key: string; node: THREE.Object3D } | null => {
      if (rawPrefabs[requested]) return { key: requested, node: rawPrefabs[requested]! };
      const lower = requested.toLowerCase();
      for (const k of availableNames) {
        if (k.toLowerCase() === lower || k.toLowerCase().includes(lower)) {
          return { key: k, node: rawPrefabs[k]! };
        }
      }
      const fallbackKey = availableNames[0]!;
      return { key: fallbackKey, node: rawPrefabs[fallbackKey]! };
    };

    const isExcluded = (x: number, z: number, pad: number): boolean => {
      for (const ex of exclusions) {
        if (Math.hypot(x - ex.x, z - ex.z) < ex.radius + pad) return true;
      }
      if (track) {
        const proj = track.projectPoint(x, z);
        if (Math.abs(proj.lateral) < track.roadHalfWidth + Math.max(1.8, pad)) return true;
      }
      return false;
    };

    interface PendingPlacement {
      readonly prefabKey: string;
      readonly prefabNode: THREE.Object3D;
      readonly x: number;
      readonly y: number;
      readonly z: number;
      readonly yaw: number;
      readonly sx: number;
      readonly sy: number;
      readonly sz: number;
      readonly castShadow: boolean;
      readonly receiveShadow: boolean;
      readonly outline: boolean;
      readonly windowQuality: "near" | "distant";
      readonly paletteIndex: number;
    }

    const pending: PendingPlacement[] = [];
    let paletteCounter = 0;

    const pushPlacement = (
      prefabName: string,
      x: number,
      z: number,
      explicitY: number | undefined,
      yaw: number,
      sx: number,
      sy: number,
      sz: number,
      zone: KitbashPlacementZone,
      sinkOverride?: number,
    ): void => {
      const resolved = findPrefabEntry(prefabName);
      if (!resolved) return;
      const sink = Math.max(0, sinkOverride ?? zone.sink ?? 0.6);
      const fpRadius = zone.footprintRadius ?? defaultFootprint;
      let y: number;
      if (explicitY !== undefined && Number.isFinite(explicitY)) {
        y = explicitY;
      } else if (opts.sampleHeight) {
        y = sampleFootprintGroundY(opts.sampleHeight, x, z, fpRadius) - sink;
      } else if (track) {
        y = track.projectPoint(x, z).centerY - sink;
      } else {
        y = -sink;
      }

      const castShadow = zone.castShadow ?? defaultCastShadow;
      const receiveShadow = zone.receiveShadow ?? defaultReceiveShadow;
      const outline = zone.outline ?? defaultOutline;
      const windowQuality = zone.windowQuality ?? "near";

      pending.push({
        prefabKey: resolved.key,
        prefabNode: resolved.node,
        x,
        y,
        z,
        yaw,
        sx,
        sy,
        sz,
        castShadow,
        receiveShadow,
        outline,
        windowQuality,
        paletteIndex: paletteCounter++,
      });
      placements.push({
        prefab: resolved.key,
        position: [x, y, z],
        yaw,
        scale: [sx, sy, sz],
        groundedY: y,
      });
    };

    const pickScale = (zone: KitbashPlacementZone): [number, number, number] => {
      const [sMin, sMax] = zone.scaleRange ?? [0.9, 1.18];
      const sx = sMin + rng() * Math.max(0, sMax - sMin);
      const [hMin, hMax] = zone.heightScaleRange ?? [sMin, sMax];
      const sy = zone.heightScaleRange ? hMin + rng() * Math.max(0, hMax - hMin) : sx;
      return [sx, sy, sx];
    };

    for (const zone of zones) {
      if (zone.prefabs.length === 0) continue;
      const kind = zone.kind ?? (zone.points ? "points" : track ? "corridor" : "ring");

      if (kind === "points" && zone.points) {
        for (let i = 0; i < zone.points.length; i++) {
          const pt = zone.points[i]!;
          const pName = pt.prefab ?? zone.prefabs[i % zone.prefabs.length]!;
          let sx = 1;
          let sy = 1;
          let sz = 1;
          if (Array.isArray(pt.scale)) {
            [sx, sy, sz] = pt.scale;
          } else if (typeof pt.scale === "number") {
            sx = sy = sz = pt.scale;
          }
          pushPlacement(pName, pt.x, pt.z, pt.y, pt.yaw ?? 0, sx, sy, sz, zone);
        }
        continue;
      }

      if (kind === "corridor" && track) {
        const sStart = zone.sStart ?? 0;
        const sEnd = zone.sEnd ?? track.totalLength;
        const stepS = Math.max(2, zone.stepS ?? 18);
        const density = THREE.MathUtils.clamp(zone.density ?? 1.0, 0.05, 1.0);
        const latMin = zone.lateralMin ?? track.roadHalfWidth + 6;
        const latMax = Math.max(latMin, zone.lateralMax ?? latMin + 14);
        const sides: readonly (-1 | 1)[] = zone.side === "both" ? [-1, 1] : [zone.side ?? -1];
        let idx = 0;

        for (const side of sides) {
          for (let s = sStart + stepS * 0.5; s <= sEnd - stepS * 0.25; s += stepS) {
            if (rng() > density) continue;
            const sJitter = s + (rng() - 0.5) * stepS * 0.35;
            const sample = track.sampleAtS(sJitter, 0);
            const lat = latMin + rng() * (latMax - latMin);
            const wx = sample.centerX + sample.rightX * (side * lat);
            const wz = sample.centerZ + sample.rightZ * (side * lat);
            const trackClearance = zone.footprintRadius !== undefined ? Math.max(1.5, zone.footprintRadius) : 1.5;
            if (isExcluded(wx, wz, trackClearance)) continue;
            if (zone.minSpacing && zone.minSpacing > 0 && pending.some((p) => Math.hypot(p.x - wx, p.z - wz) < zone.minSpacing!)) {
              continue;
            }

            const [sx, sy, sz] = pickScale(zone);
            let yaw = rng() * Math.PI * 2;
            if (zone.yawMode === "road") yaw = sample.heading;
            else if (zone.yawMode === "face-road") yaw = sample.heading + (side < 0 ? Math.PI * 0.5 : -Math.PI * 0.5);
            else if (zone.yawMode === "cardinal") yaw = sample.heading + Math.floor(rng() * 4) * (Math.PI * 0.5);
            yaw += zone.yawOffset ?? 0;

            const pName = zone.prefabs[idx % zone.prefabs.length]!;
            pushPlacement(pName, wx, wz, undefined, yaw, sx, sy, sz, zone);
            idx++;

            if (zone.cluster && zone.cluster.companionPrefabs.length > 0) {
              for (let c = 0; c < zone.cluster.count; c++) {
                const ang = (c / Math.max(1, zone.cluster.count)) * Math.PI * 2 + rng() * 0.9;
                const dist = zone.cluster.radius * (0.55 + rng() * 0.55);
                const cx = wx + Math.cos(ang) * dist;
                const cz = wz + Math.sin(ang) * dist;
                if (isExcluded(cx, cz, 1.2)) continue;
                const [cMin, cMax] = zone.cluster.scaleRange ?? [0.85, 1.15];
                const cs = cMin + rng() * Math.max(0, cMax - cMin);
                const compName = zone.cluster.companionPrefabs[c % zone.cluster.companionPrefabs.length]!;
                pushPlacement(compName, cx, cz, undefined, rng() * Math.PI * 2, cs, cs, cs, zone, zone.cluster.sink);
              }
            }
          }
        }
        continue;
      }

      // World-space rect or radial ring scatter
      const center = zone.center ?? [0, 0];
      const targetCount = Math.max(1, zone.count ?? 20);
      const minSpacing = Math.max(0, zone.minSpacing ?? 4.5);
      const placedPts: Array<[number, number]> = [];
      const maxAttempts = targetCount * 8;

      for (let attempt = 0; attempt < maxAttempts && placedPts.length < targetCount; attempt++) {
        let wx: number;
        let wz: number;
        if (kind === "rect") {
          const w = zone.width ?? 160;
          const d = zone.depth ?? 160;
          wx = center[0] + (rng() - 0.5) * w;
          wz = center[1] + (rng() - 0.5) * d;
        } else {
          const rIn = Math.max(0, zone.innerRadius ?? 18);
          const rOut = Math.max(rIn + 4, zone.outerRadius ?? 85);
          const ang = rng() * Math.PI * 2;
          const rad = Math.sqrt(rIn * rIn + rng() * (rOut * rOut - rIn * rIn));
          wx = center[0] + Math.cos(ang) * rad;
          wz = center[1] + Math.sin(ang) * rad;
        }
        if (isExcluded(wx, wz, 2.0)) continue;
        if (minSpacing > 0 && placedPts.some(([px, pz]) => Math.hypot(px - wx, pz - wz) < minSpacing)) continue;

        placedPts.push([wx, wz]);
        const [sx, sy, sz] = pickScale(zone);
        const yaw = zone.yawMode === "cardinal" ? Math.floor(rng() * 4) * (Math.PI * 0.5) : rng() * Math.PI * 2;
        const pName = zone.prefabs[(placedPts.length - 1) % zone.prefabs.length]!;
        pushPlacement(pName, wx, wz, undefined, yaw + (zone.yawOffset ?? 0), sx, sy, sz, zone);
      }
    }

    if (pending.length === 0) return;

    // Extract & upgrade mesh parts per (prefabKey, windowQuality, themeBucket) for InstancedMesh batching.
    const preparedCache = new Map<string, PreparedPrefabPart[]>();
    const getPreparedParts = (
      prefabKey: string,
      prefabNode: THREE.Object3D,
      windowQuality: "near" | "distant",
      themeBucket: number,
    ): PreparedPrefabPart[] => {
      const cacheKey = `${prefabKey}|${windowQuality}|${themeBucket}`;
      const cached = preparedCache.get(cacheKey);
      if (cached) return cached;

      const clone = prefabNode.clone(true);
      clone.position.set(0, 0, 0);
      clone.rotation.set(0, 0, 0);
      clone.scale.set(1, 1, 1);
      clone.updateMatrixWorld(true);
      const invRoot = new THREE.Matrix4().copy(clone.matrixWorld).invert();
      const isTower = prefabKey.toLowerCase().includes("tower");
      const parts: PreparedPrefabPart[] = [];

      clone.traverse((child) => {
        if (!(child instanceof THREE.Mesh) || !child.geometry) return;
        const geo = child.geometry.clone();
        computeSmoothNormalsAttribute(geo);
        ownedGeometries.push(geo);
        const origMat = Array.isArray(child.material) ? child.material[0] : child.material;
        const upgraded = origMat
          ? upgradeStylizedAssetMaterial(origMat, {
              look,
              scene,
              lighting,
              neonPaletteIndex: themeBucket,
              isTower,
              windowQuality,
            })
          : createStylizedCelMaterial({ color: "#d8c8b0", scene, lighting });
        ownedMaterials.push(upgraded);
        const localMatrix = new THREE.Matrix4().multiplyMatrices(invRoot, child.matrixWorld);
        parts.push({ geometry: geo, material: upgraded, localMatrix });
      });

      preparedCache.set(cacheKey, parts);
      return parts;
    };

    if (useInstancing) {
      interface BatchBucket {
        readonly name: string;
        readonly geometry: THREE.BufferGeometry;
        readonly material: THREE.Material;
        readonly castShadow: boolean;
        readonly receiveShadow: boolean;
        readonly outline: boolean;
        readonly matrices: THREE.Matrix4[];
      }
      const buckets = new Map<string, BatchBucket>();
      const rootDummy = new THREE.Object3D();
      const combinedMat = new THREE.Matrix4();

      for (const item of pending) {
        const themeBucket = look === "unbound-neon" ? item.paletteIndex % URBAN_NEON_THEMES.length : 0;
        const parts = getPreparedParts(item.prefabKey, item.prefabNode, item.windowQuality, themeBucket);
        rootDummy.position.set(item.x, item.y, item.z);
        rootDummy.rotation.set(0, item.yaw, 0);
        rootDummy.scale.set(item.sx, item.sy, item.sz);
        rootDummy.updateMatrix();

        for (let p = 0; p < parts.length; p++) {
          const part = parts[p]!;
          const bKey = `${item.prefabKey}|${item.windowQuality}|${themeBucket}|${p}|${item.castShadow ? 1 : 0}|${item.receiveShadow ? 1 : 0}|${item.outline ? 1 : 0}`;
          let bucket = buckets.get(bKey);
          if (!bucket) {
            bucket = {
              name: `${item.prefabKey}_Part${p}`,
              geometry: part.geometry,
              material: part.material,
              castShadow: item.castShadow,
              receiveShadow: item.receiveShadow,
              outline: item.outline,
              matrices: [],
            };
            buckets.set(bKey, bucket);
          }
          combinedMat.multiplyMatrices(rootDummy.matrix, part.localMatrix);
          bucket.matrices.push(combinedMat.clone());
        }
      }

      for (const bucket of buckets.values()) {
        const inst = new THREE.InstancedMesh(bucket.geometry, bucket.material, bucket.matrices.length);
        inst.name = bucket.name;
        inst.castShadow = bucket.castShadow;
        inst.receiveShadow = bucket.receiveShadow;
        inst.userData.pressmakeRole = "dressing";
        for (let i = 0; i < bucket.matrices.length; i++) {
          inst.setMatrixAt(i, bucket.matrices[i]!);
        }
        inst.instanceMatrix.needsUpdate = true;
        group.add(inst);
        instancedMeshes.push(inst);
        if (bucket.outline && look === "stylized-cel") {
          outlineHandles.push(attachSmoothOutline(inst, outlineConfig));
        }
      }
    } else {
      for (const item of pending) {
        const themeBucket = look === "unbound-neon" ? item.paletteIndex % URBAN_NEON_THEMES.length : 0;
        const parts = getPreparedParts(item.prefabKey, item.prefabNode, item.windowQuality, themeBucket);
        const holder = new THREE.Group();
        holder.name = item.prefabKey;
        holder.position.set(item.x, item.y, item.z);
        holder.rotation.set(0, item.yaw, 0);
        holder.scale.set(item.sx, item.sy, item.sz);
        for (const part of parts) {
          const mesh = new THREE.Mesh(part.geometry, part.material);
          mesh.applyMatrix4(part.localMatrix);
          mesh.castShadow = item.castShadow;
          mesh.receiveShadow = item.receiveShadow;
          mesh.userData.pressmakeRole = "dressing";
          holder.add(mesh);
        }
        if (item.outline && look === "stylized-cel") {
          outlineHandles.push(attachSmoothOutline(holder, outlineConfig));
        }
        group.add(holder);
        clonedObjects.push(holder);
      }
    }
  }

  let disposed = false;
  let ready: Promise<void>;

  if (opts.prefabs && Object.keys(opts.prefabs).length > 0) {
    populateFromPrefabs({ ...opts.prefabs });
    ready = Promise.resolve();
  } else if (opts.glbUrl) {
    // Populate built-in fallback immediately or wait cleanly for GLB kitbash load.
    const glbUrl = opts.glbUrl;
    const loader: KitbashGltfLoaderLike = opts.gltfLoader ?? new GLTFLoader();
    ready = (async () => {
      try {
        const gltf = await loader.loadAsync(glbUrl);
        if (disposed) return;
        const extracted: Record<string, THREE.Object3D> = {};
        for (const child of gltf.scene.children) {
          if (child.name) extracted[child.name] = child;
        }
        if (Object.keys(extracted).length === 0) {
          extracted.KitbashRoot = gltf.scene;
        }
        populateFromPrefabs(extracted);
      } catch {
        if (!disposed) {
          const fallback = buildDefaultPrefabMap();
          if (Object.keys(fallback).length > 0) {
            populateFromPrefabs(fallback);
            disposePrefabMap(fallback);
          }
        }
      }
    })();
  } else {
    const fallback = buildDefaultPrefabMap();
    if (Object.keys(fallback).length > 0) {
      populateFromPrefabs(fallback);
      disposePrefabMap(fallback);
    }
    ready = Promise.resolve();
  }

  scene.add(group);

  return {
    group,
    ready,
    instancedMeshes,
    placements,
    update(_time: number, focus?: Vec3Like): void {
      if (disposed || !skylineMesh || !focus) return;
      if (focus instanceof THREE.Vector3) {
        skylineMesh.position.x = focus.x;
        skylineMesh.position.z = focus.z;
      } else {
        skylineMesh.position.x = focus[0];
        skylineMesh.position.z = focus[2];
      }
    },
    dispose(): void {
      if (disposed) return;
      disposed = true;
      clearPopulated();
      scene.remove(group);
      for (const geo of ownedGeometries) geo.dispose();
      for (const mat of ownedMaterials) mat.dispose();
      for (const tex of ownedTextures) tex.dispose();
    },
  };
}
