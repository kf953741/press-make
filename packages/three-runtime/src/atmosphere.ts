import * as THREE from "three";
import { ContactBus } from "./contact-bus.js";
import { isSoftwareWebGlContext } from "./half-float-targets.js";

export type AtmospherePresetId =
  | "alpine-sun"
  | "aurora-night"
  | "desert-gold"
  | "dusk-river"
  | "coastal-squall"
  | "midnight-neon";

export interface AtmospherePalette {
  readonly skyZenith: number;
  readonly skyHorizon: number;
  readonly sunColor: number;
  readonly sunDirection: readonly [number, number, number];
  readonly hemiSky: number;
  readonly hemiGround: number;
  readonly rimColor: number;
  readonly fogColor: number;
  readonly fogDensity: number;
  readonly exposure: number;
  readonly groundPrimary: number;
  readonly groundAccent: number;
}

export const ATMOSPHERE_PRESETS: Readonly<Record<AtmospherePresetId, AtmospherePalette>> = {
  "alpine-sun": {
    skyZenith: 0x163b7a,
    skyHorizon: 0xbce3ff,
    sunColor: 0xfff3d6,
    sunDirection: [0.55, 0.72, 0.42],
    hemiSky: 0xd8f0ff,
    hemiGround: 0x627c9c,
    rimColor: 0x7ce6ff,
    fogColor: 0xcbe8ff,
    fogDensity: 0.0042,
    exposure: 1.12,
    groundPrimary: 0xeef6ff,
    groundAccent: 0xb8d4f2,
  },
  "aurora-night": {
    skyZenith: 0x070d24,
    skyHorizon: 0x163c5e,
    sunColor: 0x8ef7d4,
    sunDirection: [-0.3, 0.62, -0.72],
    hemiSky: 0x5be7c4,
    hemiGround: 0x1b2442,
    rimColor: 0x9b7bff,
    fogColor: 0x102847,
    fogDensity: 0.0052,
    exposure: 1.18,
    groundPrimary: 0xcfe8ff,
    groundAccent: 0x5a7fa8,
  },
  "desert-gold": {
    skyZenith: 0x23589a,
    skyHorizon: 0xf9c784,
    sunColor: 0xffe0a6,
    sunDirection: [0.64, 0.52, -0.56],
    hemiSky: 0xe2efff,
    hemiGround: 0xdbac7d,
    rimColor: 0xff9248,
    fogColor: 0xf4c38c,
    fogDensity: 0.0046,
    exposure: 1.14,
    groundPrimary: 0xebb977,
    groundAccent: 0xc98249,
  },
  "coastal-squall": {
    skyZenith: 0x0e2a4c,
    skyHorizon: 0x5c89a8,
    sunColor: 0xffe4b3,
    sunDirection: [0.42, 0.44, -0.78],
    hemiSky: 0x8cc9e8,
    hemiGround: 0x154b5c,
    rimColor: 0x4de6d2,
    fogColor: 0x456e8c,
    fogDensity: 0.0029,
    exposure: 1.15,
    groundPrimary: 0x1aa69a,
    groundAccent: 0x0b3650,
  },
  "midnight-neon": {
    skyZenith: 0x060918,
    skyHorizon: 0x1a1740,
    sunColor: 0xff70a6,
    sunDirection: [0.18, 0.24, -0.95],
    hemiSky: 0x38bdf8,
    hemiGround: 0x1e1338,
    rimColor: 0xf43f5e,
    fogColor: 0x0c1026,
    fogDensity: 0.0026,
    exposure: 1.24,
    groundPrimary: 0x111827,
    groundAccent: 0x1e293b,
  },
  "dusk-river": {
    skyZenith: 0x243b6b,
    skyHorizon: 0xf2a679,
    sunColor: 0xffc082,
    sunDirection: [-0.52, 0.36, -0.77],
    hemiSky: 0xffcfa8,
    hemiGround: 0x35536b,
    rimColor: 0x6ad4e8,
    fogColor: 0xdca58a,
    fogDensity: 0.005,
    exposure: 1.08,
    groundPrimary: 0x457b9d,
    groundAccent: 0xd9c298,
  },
};

export interface TieredRendererHandle {
  readonly backend: "webgl2" | "canvas2d";
  readonly degraded: boolean;
  readonly degradedReason: string | null;
  readonly software?: boolean;
  readonly renderer: THREE.WebGLRenderer | null;
  readonly canvas: HTMLCanvasElement;
  readonly ctx2d: CanvasRenderingContext2D | null;
  resize(width: number, height: number): void;
  dispose(): void;
}

/**
 * Tiered renderer bootstrap: initializes hardware WebGL2 with ACES filmic tone mapping and soft
 * shadows, and gracefully degrades to Canvas2D in headless/no-GPU environments while reporting
 * truthful backend telemetry (never spoofing hardware rendering).
 */
export function createTieredRenderer(
  container: HTMLElement,
  opts?: { maxDpr?: number; exposure?: number; forceCanvas2d?: boolean },
): TieredRendererHandle {
  const maxDpr = opts?.maxDpr ?? 2;
  const exposure = opts?.exposure ?? 1.12;
  let renderer: THREE.WebGLRenderer | null = null;
  let degradedReason: string | null = null;
  let software = false;

  const lowCore =
    typeof navigator !== "undefined" &&
    typeof navigator.hardwareConcurrency === "number" &&
    navigator.hardwareConcurrency <= 2;

  if (!opts?.forceCanvas2d) {
    try {
      const canvas = document.createElement("canvas");
      const context = canvas.getContext("webgl2", { alpha: false, antialias: !lowCore, powerPreference: "high-performance" });
      if (context) {
        software = isSoftwareWebGlContext(context);
        renderer = new THREE.WebGLRenderer({ canvas, context });
        renderer.setPixelRatio(software ? 0.5 : Math.min(window.devicePixelRatio || 1, maxDpr));
        renderer.toneMapping = THREE.ACESFilmicToneMapping;
        renderer.toneMappingExposure = exposure;
        renderer.shadowMap.enabled = true;
        renderer.shadowMap.type = software ? THREE.BasicShadowMap : THREE.PCFSoftShadowMap;
        renderer.outputColorSpace = THREE.SRGBColorSpace;
      } else degradedReason = "webgl2-context-unavailable";
    } catch (err) {
      degradedReason = err instanceof Error ? err.message : "webgl2-init-failed";
      renderer = null;
    }
  } else {
    degradedReason = "forced-canvas2d-fallback";
  }

  let canvas: HTMLCanvasElement;
  let ctx2d: CanvasRenderingContext2D | null = null;
  if (renderer) {
    canvas = renderer.domElement;
  } else {
    canvas = document.createElement("canvas");
    ctx2d = canvas.getContext("2d");
  }
  canvas.style.display = "block";
  canvas.style.width = "100%";
  canvas.style.height = "100%";
  container.replaceChildren(canvas);

  const resize = (width: number, height: number) => {
    const w = Math.max(1, Math.floor(width));
    const h = Math.max(1, Math.floor(height));
    if (renderer) {
      renderer.setSize(w, h, false);
    } else {
      const dpr = Math.min(window.devicePixelRatio || 1, maxDpr);
      canvas.width = Math.max(1, Math.floor(w * dpr));
      canvas.height = Math.max(1, Math.floor(h * dpr));
    }
  };
  resize(container.clientWidth || window.innerWidth || 1280, container.clientHeight || window.innerHeight || 720);

  return {
    backend: renderer ? "webgl2" : "canvas2d",
    degraded: !renderer,
    degradedReason,
    software,
    renderer,
    canvas,
    ctx2d,
    resize,
    dispose() {
      renderer?.dispose();
      renderer?.forceContextLoss();
      canvas.remove();
    },
  };
}

export interface AtmosphericSkyRig {
  readonly preset: AtmospherePresetId;
  readonly palette: AtmospherePalette;
  readonly skyMesh: THREE.Mesh;
  readonly sunLight: THREE.DirectionalLight;
  readonly hemiLight: THREE.HemisphereLight;
  readonly rimLight: THREE.DirectionalLight;
  updateAnchor(x: number, y: number, z: number): void;
  dispose(): void;
}

/**
 * Procedural atmospheric sky dome shader + calibrated 3-point lighting rig + exponential distance fog.
 */
export function createAtmosphericSkyRig(
  scene: THREE.Scene,
  preset: AtmospherePresetId = "alpine-sun",
): AtmosphericSkyRig {
  const palette = ATMOSPHERE_PRESETS[preset];
  scene.background = new THREE.Color(palette.skyHorizon);
  scene.fog = new THREE.FogExp2(palette.fogColor, palette.fogDensity);

  const sunDir = new THREE.Vector3(...palette.sunDirection).normalize();
  const skyGeo = new THREE.SphereGeometry(950, 32, 20);
  const skyMat = new THREE.ShaderMaterial({
    side: THREE.BackSide,
    depthWrite: false,
    fog: false,
    uniforms: {
      uZenith: { value: new THREE.Color(palette.skyZenith) },
      uHorizon: { value: new THREE.Color(palette.skyHorizon) },
      uAir: { value: preset === "desert-gold" ? new THREE.Color(0x9ac6d7) : new THREE.Color(palette.skyHorizon).lerp(new THREE.Color(palette.skyZenith), 0.5) },
      uZenithHeight: { value: preset === "desert-gold" ? 0.32 : 0.85 },
      uSunColor: { value: new THREE.Color(palette.sunColor) },
      uSunDir: { value: sunDir.clone() },
    },
    vertexShader: /* glsl */ `
      varying vec3 vWorldDir;
      void main() {
        vWorldDir = normalize(position);
        gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
      }
    `,
    fragmentShader: /* glsl */ `
      uniform vec3 uZenith;
      uniform vec3 uHorizon;
      uniform vec3 uSunColor;
      uniform vec3 uAir;
      uniform float uZenithHeight;
      uniform vec3 uSunDir;
      varying vec3 vWorldDir;
      void main() {
        vec3 d = normalize(vWorldDir);
        float altitude = d.y / uZenithHeight;
        vec3 col = mix(uHorizon, uAir, smoothstep(-0.08, 0.45, altitude));
        col = mix(col, uZenith, smoothstep(0.20, 1.0, altitude));
        float sunDot = max(dot(d, normalize(uSunDir)), 0.0);
        col += uSunColor * (pow(max(sunDot, 0.0), 24.0) * 0.45 + pow(max(sunDot, 0.0), 220.0) * 1.15);
        gl_FragColor = vec4(col, 1.0);
        #include <colorspace_fragment>
      }
    `,
  });
  const skyMesh = new THREE.Mesh(skyGeo, skyMat);
  skyMesh.frustumCulled = false;
  scene.add(skyMesh);

  const hemiLight = new THREE.HemisphereLight(palette.hemiSky, palette.hemiGround, 1.05);
  scene.add(hemiLight);

  const lowCore =
    typeof navigator !== "undefined" &&
    typeof navigator.hardwareConcurrency === "number" &&
    navigator.hardwareConcurrency <= 2;
  const sunLight = new THREE.DirectionalLight(palette.sunColor, 2.3);
  sunLight.position.copy(sunDir).multiplyScalar(90);
  sunLight.castShadow = true;
  const shadowSize = lowCore ? 512 : 1024;
  sunLight.shadow.mapSize.set(shadowSize, shadowSize);
  sunLight.shadow.camera.near = 10;
  sunLight.shadow.camera.far = 260;
  const sBound = 65;
  sunLight.shadow.camera.left = -sBound;
  sunLight.shadow.camera.right = sBound;
  sunLight.shadow.camera.top = sBound;
  sunLight.shadow.camera.bottom = -sBound;
  sunLight.shadow.bias = -0.0005;
  scene.add(sunLight);
  scene.add(sunLight.target);

  const rimLight = new THREE.DirectionalLight(palette.rimColor, 0.95);
  rimLight.position.copy(sunDir).multiplyScalar(-55).setY(38);
  scene.add(rimLight);

  return {
    preset,
    palette,
    skyMesh,
    sunLight,
    hemiLight,
    rimLight,
    updateAnchor(x: number, y: number, z: number) {
      skyMesh.position.set(x, y, z);
      sunLight.position.set(x + sunDir.x * 90, y + sunDir.y * 90, z + sunDir.z * 90);
      sunLight.target.position.set(x, y, z);
    },
    dispose() {
      sunLight.shadow.dispose();
      rimLight.shadow.dispose();
      skyGeo.dispose();
      skyMat.dispose();
      scene.remove(skyMesh, sunLight, sunLight.target, hemiLight, rimLight);
    },
  };
}

export interface SurfaceTrailHandle {
  readonly mesh: THREE.InstancedMesh;
  pointCount(): number;
  reset(): void;
  dispose(): void;
}

/**
 * Persistent terrain contact track system (snow grooves, sand trenches, water wakes)
 * driven directly from ContactBus ground-contact events. Marks stay visible behind the player.
 */
export function createSurfaceTrailSystem(
  scene: THREE.Scene,
  bus: ContactBus,
  opts?: { maxPoints?: number; color?: number; width?: number; length?: number },
): SurfaceTrailHandle {
  const maxPoints = Math.max(32, opts?.maxPoints ?? 360);
  const width = opts?.width ?? 0.65;
  const length = opts?.length ?? 1.45;
  const geo = new THREE.PlaneGeometry(width, length);
  geo.rotateX(-Math.PI / 2);
  const canvas = typeof document === "undefined" ? undefined : document.createElement("canvas");
  let feather: THREE.CanvasTexture | null = null;
  if (canvas) {
    canvas.width = canvas.height = 64;
    const ctx = canvas.getContext("2d");
    if (ctx) {
      const fade = ctx.createRadialGradient(32, 32, 1, 32, 32, 32);
      fade.addColorStop(0, "#fff"); fade.addColorStop(0.42, "#bbb"); fade.addColorStop(1, "#000");
      ctx.fillStyle = fade;
      ctx.fillRect(0, 0, 64, 64);
      feather = new THREE.CanvasTexture(canvas);
    }
  }
  const mat = new THREE.MeshBasicMaterial({
    color: opts?.color ?? 0x7b5632,
    transparent: true,
    opacity: 0.38,
    alphaMap: feather,
    depthWrite: false,
    polygonOffset: true,
    polygonOffsetFactor: -2,
  });

  const mesh = new THREE.InstancedMesh(geo, mat, maxPoints);
  mesh.userData.pressmakeRole = "vfx";
  mesh.count = 0;
  mesh.frustumCulled = false;
  scene.add(mesh);

  const dummy = new THREE.Object3D();
  const up = new THREE.Vector3(0, 1, 0);
  const normalVec = new THREE.Vector3();
  const alignQuat = new THREE.Quaternion();
  const yawQuat = new THREE.Quaternion();
  let cursor = 0;
  let activeCount = 0;

  const unsubscribe = bus.subscribe((ev) => {
    if (ev.kind !== "ground_carve" && ev.kind !== "land") return;
    normalVec.set(ev.normal[0], ev.normal[1], ev.normal[2]).normalize();
    alignQuat.setFromUnitVectors(up, normalVec);
    const yaw = Math.atan2(-ev.velocity[0], -ev.velocity[2]);
    yawQuat.setFromAxisAngle(up, Number.isFinite(yaw) ? yaw : 0);

    dummy.position.set(
      ev.position[0] + normalVec.x * 0.06,
      ev.position[1] + normalVec.y * 0.06,
      ev.position[2] + normalVec.z * 0.06,
    );
    dummy.quaternion.copy(alignQuat).multiply(yawQuat);
    const scaleBoost = ev.kind === "land" ? 1.55 : 0.85 + Math.min(0.65, ev.intensity * 0.45);
    dummy.scale.set(scaleBoost, 1, ev.kind === "land" ? 1.35 : 1.0);
    dummy.updateMatrix();
    mesh.setMatrixAt(cursor, dummy.matrix);
    cursor = (cursor + 1) % maxPoints;
    activeCount = Math.min(maxPoints, activeCount + 1);
    mesh.count = activeCount;
    mesh.instanceMatrix.needsUpdate = true;
  });

  return {
    mesh,
    pointCount: () => activeCount,
    reset() {
      cursor = 0;
      activeCount = 0;
      mesh.count = 0;
      mesh.instanceMatrix.needsUpdate = true;
    },
    dispose() {
      unsubscribe();
      feather?.dispose();
      mesh.dispose();
      geo.dispose();
      mat.dispose();
      scene.remove(mesh);
    },
  };
}
