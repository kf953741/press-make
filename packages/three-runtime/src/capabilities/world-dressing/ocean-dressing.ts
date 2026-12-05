import * as THREE from "three";
import type { AtmosphericSkyRig } from "../../atmosphere.js";
import { sampleRenderedOceanHeight } from "../../ocean-surface.js";
import { createSeededRng } from "../../physics.js";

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
      for (let y = 0; y < s; y += 6) {
        const shade = 205 + Math.floor((Math.sin(y * 0.11) + rng() * 0.6) * 18);
        ctx.fillStyle = `rgb(${shade}, ${shade - 9}, ${shade - 26})`;
        ctx.fillRect(0, y, s, 6);
      }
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

export interface InstancedSeaPropsHandle {
  readonly group: THREE.Group;
  dispose(): void;
}

/**
 * Route-excluded seeded InstancedMesh scatterer for sculpted coastal sea-stacks, rock islets,
 * and surf foam collars flanking an ocean course without obstructing the lane.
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
 * High-contrast dark-indigo ocean whirlpool with concentric rotating white foam vortex rings.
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

  const vortexMeshes = [core, ...ringMeshes].map((mesh) => {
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
      const centerHeight =
        surfaceY === undefined ? sampleRenderedOceanHeight(scene, worldCenter.x, worldCenter.z, time) : undefined;
      if (centerHeight === undefined) {
        if (surfaceY !== undefined && Number.isFinite(surfaceY)) group.position.y = surfaceY;
        if (conformed) {
          for (const { position, original } of vortexMeshes) {
            position.copyArray(original.array);
            position.needsUpdate = true;
          }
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
