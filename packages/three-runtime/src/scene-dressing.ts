import * as THREE from "three";

export {
  blendAtmosphereStormMood,
  createKitbashDressing,
  createProceduralTextureSet,
  createWhirlpoolVortex,
  mergeStaticProps,
  scatterInstancedOceanProps,
  upgradeStylizedAssetMaterial,
  type InstancedSeaPropsHandle,
  type KitbashDressingHandle,
  type KitbashDressingOptions,
  type KitbashExplicitPoint,
  type KitbashGltfLoaderLike,
  type KitbashPlacementCluster,
  type KitbashPlacementRecord,
  type KitbashPlacementZone,
  type MergeStaticPropEntry,
  type MergeStaticPropsOptions,
  type MergedStaticPropsResult,
  type ProceduralTextureSet,
  type StaticPropMergeInput,
  type UpgradeStylizedAssetMaterialOptions,
  type WhirlpoolVortexHandle,
} from "./capabilities/world-dressing/index.js";

export interface VolumetricBeaconHandle {
  readonly root: THREE.Group;
  setLit(lit: boolean, progress?: number): void;
  update(dt: number, time: number): void;
  dispose(): void;
}

/**
 * Generic volumetric landmark beacon (lantern orb + sweeping additive light beam + pulsing halo ring).
 * Smoothly transitions from cool standby to warm illuminated goal state with zero genre hardcoding.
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
      pillarMat.uniforms.uOpacity!.value = (0.2 + litBlend * 0.24) * pulse;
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
