import { readFileSync } from "node:fs";
import * as THREE from "three";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SplineRoadTrack } from "./arcade-car-physics.js";
import { createCelLightingController, getCelLightingController } from "./cel-material.js";
import { createWindowFacadeMaterial } from "./facade-material.js";
import { OceanWaveField } from "./ocean-physics.js";
import { createOceanSurface, sampleRenderedOceanHeight } from "./ocean-surface.js";
import { createPathSurface } from "./path-surface.js";
import { createKitbashDressing, upgradeStylizedAssetMaterial } from "./scene-dressing.js";
import {
  attachPressMakeSceneProbe,
  getActiveSceneProbe,
  registerSceneProbe,
  unregisterSceneProbe,
} from "./scene-probe.js";
import { createTerrainSurface } from "./terrain-surface.js";
import { createCelSky, createWorldPresentation } from "./world-presentation.js";

function createMockRenderer(opts?: { width?: number; height?: number; dpr?: number }) {
  const width = opts?.width ?? 1280;
  const height = opts?.height ?? 720;
  let pixelRatio = opts?.dpr ?? 1;
  let currentRt: THREE.WebGLRenderTarget | null = null;
  const renderCalls = vi.fn();
  const gl = {
    RGBA16F: 0x881a,
    RGBA: 0x1908,
    HALF_FLOAT: 0x140b,
    SAMPLES: 0x80a9,
    MAX_SAMPLES: 0x8d57,
    FRAMEBUFFER: 0x8d40,
    READ_FRAMEBUFFER: 0x8ca8,
    DRAW_FRAMEBUFFER: 0x8ca9,
    DRAW_FRAMEBUFFER_BINDING: 0x8ca6,
    READ_FRAMEBUFFER_BINDING: 0x8caa,
    FRAMEBUFFER_COMPLETE: 0x8cd5,
    RENDERBUFFER: 0x8d41,
    RENDERBUFFER_BINDING: 0x8ca7,
    TEXTURE_2D: 0x0de1,
    TEXTURE_BINDING_2D: 0x8069,
    COLOR_ATTACHMENT0: 0x8ce0,
    DEPTH_ATTACHMENT: 0x8d00,
    DEPTH_COMPONENT24: 0x81a6,
    getExtension: (name: string) => (name === "EXT_color_buffer_float" ? {} : null),
    getParameter: vi.fn((key: number) => (key === 0x8d57 ? 4 : null)),
    getInternalformatParameter: vi.fn(() => Int32Array.from([4, 2])),
    createFramebuffer: () => ({}),
    createRenderbuffer: () => ({}),
    createTexture: () => ({}),
    bindFramebuffer: vi.fn(),
    bindRenderbuffer: vi.fn(),
    bindTexture: vi.fn(),
    texImage2D: vi.fn(),
    framebufferRenderbuffer: vi.fn(),
    framebufferTexture2D: vi.fn(),
    renderbufferStorage: vi.fn(),
    renderbufferStorageMultisample: vi.fn(),
    checkFramebufferStatus: vi.fn(() => 0x8cd5),
    deleteFramebuffer: vi.fn(),
    deleteRenderbuffer: vi.fn(),
    deleteTexture: vi.fn(),
  };

  const mock = {
    toneMapping: THREE.NoToneMapping,
    toneMappingExposure: 1,
    outputColorSpace: THREE.SRGBColorSpace,
    autoClear: true,
    shadowMap: {
      enabled: false,
      type: THREE.PCFShadowMap,
    },
    capabilities: {
      isWebGL2: true,
      maxSamples: 4,
      getMaxAnisotropy: () => 8,
    },
    getContext: () => gl,
    getPixelRatio: () => pixelRatio,
    setPixelRatio: (v: number) => {
      pixelRatio = v;
    },
    getSize: (target: THREE.Vector2) => target.set(width, height),
    getDrawingBufferSize: (target: THREE.Vector2) =>
      target.set(Math.floor(width * pixelRatio), Math.floor(height * pixelRatio)),
    getRenderTarget: () => currentRt,
    setRenderTarget: vi.fn((rt: THREE.WebGLRenderTarget | null) => {
      currentRt = rt;
    }),
    getClearColor: (target: THREE.Color) => target.set(0x000000),
    getClearAlpha: () => 1,
    setClearColor: vi.fn(),
    clear: vi.fn(),
    render: renderCalls,
    domElement: new EventTarget(),
  };

  return { renderer: mock as unknown as THREE.WebGLRenderer, renderCalls };
}

function makeCurvedTrack(opts?: { closed?: boolean; flat?: boolean }): SplineRoadTrack {
  const flat = opts?.flat ?? false;
  return new SplineRoadTrack({
    closed: opts?.closed ?? false,
    roadHalfWidth: 6.7,
    samplesPerSegment: 16,
    points: flat
      ? [
          { x: 0, y: 0, z: 0, bank: 0 },
          { x: 0, y: 0, z: -60, bank: 0 },
          { x: 0, y: 0, z: -120, bank: 0 },
          { x: 0, y: 0, z: -180, bank: 0 },
        ]
      : [
          { x: 0, y: 18, z: 0, bank: 0 },
          { x: 24, y: 21, z: -70, bank: 0.05 },
          { x: -18, y: 19, z: -145, bank: -0.06 },
          { x: 14, y: 22, z: -220, bank: 0.04 },
          { x: -10, y: 20, z: -295, bank: -0.03 },
        ],
  });
}

function extractCallArgs(source: string, start: number): string[] {
  const result: string[] = [];
  let depth = 0;
  let from = start;
  for (let i = start; i < source.length; i++) {
    const ch = source[i];
    if (depth === 0 && (ch === "," || ch === ")")) {
      result.push(source.slice(from, i).replace(/\s/g, ""));
      if (ch === ")") return result;
      from = i + 1;
    }
    if (ch === "(") depth++;
    else if (ch === ")") depth--;
  }
  throw new Error("Unclosed GLSL call");
}

const ORDERED_DYNAMIC_SMOOTHSTEP = new Set([
  "uHorizonRadius*0.62,uHorizonRadius*0.99",
]);

function lintGlslSource(source: string, labelPrefix: string): number {
  const stripped = source.replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*/g, "");
  const literal = /^[-+]?(?:\d+\.?\d*|\.\d+)(?:e[-+]?\d+)?$/i;
  const isNum = (v: string | undefined): v is string => !!v && literal.test(v);
  let checked = 0;
  for (const call of stripped.matchAll(/(?<![.\w])\b(smoothstep|pow)\s*\(/g)) {
    const [a, b] = extractCallArgs(stripped, call.index! + call[0].length);
    const label = `${labelPrefix} ${call[1]}(${a}, ${b}, ...)`;
    if (call[1] === "smoothstep") {
      const ok = (isNum(a) && isNum(b) && Number(a) < Number(b)) || ORDERED_DYNAMIC_SMOOTHSTEP.has(`${a},${b}`);
      expect(ok, label).toBe(true);
    } else {
      const guard = /^(max|clamp|abs)\(/.exec(a ?? "");
      let lower = -Infinity;
      if (guard && a) {
        const args = extractCallArgs(a, guard[0].length);
        if (guard[1] === "abs") lower = 0;
        if (guard[1] === "clamp" && isNum(args[1])) lower = Number(args[1]);
        if (guard[1] === "max") lower = Math.max(...args.filter(isNum).map(Number));
      } else if (isNum(a)) {
        lower = Number(a);
      }
      expect(lower > 0 || (lower === 0 && isNum(b) && Number(b) > 0), label).toBe(true);
      expect(Number(b), label).not.toBe(2);
    }
    checked++;
  }
  return checked;
}

afterEach(() => {
  // Ensure no test leaks global probe state.
  while (getActiveSceneProbe()) {
    unregisterSceneProbe();
  }
});

describe("Phase 4 World Presentation & Lighting Suite", () => {
  it("restores the previous renderer and scene settings when the world is disposed", async () => {
    const { renderer } = createMockRenderer();
    renderer.toneMapping = THREE.ReinhardToneMapping;
    renderer.toneMappingExposure = 0.42;
    renderer.outputColorSpace = THREE.LinearSRGBColorSpace;
    renderer.shadowMap.enabled = true;
    renderer.shadowMap.type = THREE.VSMShadowMap;
    const scene = new THREE.Scene();
    const world = createWorldPresentation(renderer, scene, new THREE.PerspectiveCamera(), {
      look: "unbound-neon", tier: "low-capability", enableShadows: false,
    });
    await world.ready;
    expect(scene.fog).toBeInstanceOf(THREE.FogExp2);
    expect(scene.background).toBeInstanceOf(THREE.Color);
    expect(renderer.toneMapping).toBe(THREE.ACESFilmicToneMapping);
    expect(renderer.shadowMap.enabled).toBe(false);
    expect(renderer.shadowMap.type).toBe(THREE.PCFSoftShadowMap);
    const externalTarget = new THREE.WebGLRenderTarget(8, 8);
    renderer.setRenderTarget(externalTarget);

    world.dispose();
    expect(renderer.getRenderTarget()).toBe(externalTarget);
    expect(renderer.toneMapping).toBe(THREE.ReinhardToneMapping);
    expect(renderer.toneMappingExposure).toBe(0.42);
    expect(renderer.outputColorSpace).toBe(THREE.LinearSRGBColorSpace);
    expect(renderer.shadowMap).toMatchObject({ enabled: true, type: THREE.VSMShadowMap });
    expect(scene.fog).toBeNull();
    expect(scene.background).toBeNull();
    expect(scene.environment).toBeNull();
    externalTarget.dispose();
  });

  it("snaps near-overhead sunlight in the shadow camera's actual view basis", () => {
    const { renderer } = createMockRenderer();
    const world = createWorldPresentation(renderer, new THREE.Scene(), new THREE.PerspectiveCamera(), {
      sunDirection: [0.013, 0.9998, 0.008], shadowExtent: 32, shadowMapSize: 512,
      sky: false, tier: "low-capability",
    });
    const light = world.sunLight;
    const shadowCamera = light.shadow.camera;
    try {
      world.update({ focus: [10.037, 1.893, -6.241] });
      light.shadow.updateMatrices(light);
      const texel = world.getTelemetry().texelWorldSize;
      const origin = new THREE.Vector3().applyMatrix4(shadowCamera.matrixWorldInverse);
      for (const coordinate of [origin.x, origin.y]) expect(coordinate / texel).toBeCloseTo(Math.round(coordinate / texel), 9);

      const cameraRight = new THREE.Vector3().setFromMatrixColumn(shadowCamera.matrixWorld, 0);
      const focus = light.target.position.clone().addScaledVector(cameraRight, 0.4 * texel);
      world.update({ focus });
      light.shadow.updateMatrices(light);
      const moved = new THREE.Vector3().applyMatrix4(shadowCamera.matrixWorldInverse);
      expect(moved.x).toBeCloseTo(origin.x, 9);
      expect(moved.y).toBeCloseTo(origin.y, 9);
    } finally {
      world.dispose();
    }
  });

  describe("scene-probe lifecycle", () => {
    it("registers, stacks, and cleanly deletes globalThis.__PRESSMAKE_SCENE_PROBE__ on detach", () => {
      const { renderer } = createMockRenderer();
      const sceneA = new THREE.Scene();
      const sceneB = new THREE.Scene();
      const camera = new THREE.PerspectiveCamera(50, 16 / 9, 0.2, 2000);
      const heroA = new THREE.Group();

      expect(getActiveSceneProbe()).toBeNull();
      const entryA = registerSceneProbe({
        renderer,
        scene: sceneA,
        camera,
        look: "stylized-cel",
        getHeroObject: () => heroA,
      });
      expect(getActiveSceneProbe()?.scene).toBe(sceneA);
      expect(getActiveSceneProbe()?.getHeroObject?.()).toBe(heroA);
      expect(getActiveSceneProbe()?.roleTags).toBeInstanceOf(WeakMap);
      expect((globalThis as Record<string, unknown>).__PRESSMAKE_SCENE_PROBE__).toBe(entryA);

      const detachB = attachPressMakeSceneProbe({
        renderer,
        scene: sceneB,
        camera,
        look: "unbound-neon",
      });
      expect(getActiveSceneProbe()?.scene).toBe(sceneB);

      // Detaching B restores A; idempotent second call does nothing.
      detachB();
      detachB();
      expect(getActiveSceneProbe()?.scene).toBe(sceneA);

      unregisterSceneProbe(entryA);
      expect(getActiveSceneProbe()).toBeNull();
      expect("__PRESSMAKE_SCENE_PROBE__" in globalThis).toBe(false);
    });
  });

  describe("createWorldPresentation", () => {
    it("wires cast shadows, tier mapSize, texel-snapped focus tracking, cel sync, and scene-probe cleanup", async () => {
      const { renderer } = createMockRenderer();
      const scene = new THREE.Scene();
      const camera = new THREE.PerspectiveCamera(50, 16 / 9, 0.25, 3200);
      const hero = new THREE.Mesh(new THREE.BoxGeometry(2, 1.2, 4.4), new THREE.MeshStandardMaterial());
      scene.add(hero);

      const world = createWorldPresentation(renderer, scene, camera, {
        look: "stylized-cel",
        tier: "high-desktop",
        getHeroObject: () => hero,
      });
      await world.ready;

      expect(renderer.shadowMap.enabled).toBe(true);
      expect(renderer.shadowMap.type).toBe(THREE.PCFSoftShadowMap);
      expect(world.sunLight.castShadow).toBe(true);
      expect(world.sunLight.shadow.mapSize.width).toBe(2048);
      expect(world.sunLight.shadow.mapSize.height).toBe(2048);
      expect(world.sunLight.shadow.camera.right).toBe(34);
      expect(world.sunLight.shadow.camera.left).toBe(-34);
      expect(world.sky).not.toBeNull();

      // Scene probe is automatically registered.
      const probe = getActiveSceneProbe();
      expect(probe?.scene).toBe(scene);
      expect(probe?.sunLight).toBe(world.sunLight);
      expect(probe?.look).toBe("stylized-cel");
      expect(probe?.getHeroObject?.()).toBe(hero);

      // Cel lighting controller is synchronized with world sun & fog.
      const celCtrl = getCelLightingController(scene);
      expect(celCtrl).toBe(world.lighting);
      expect(celCtrl.uniforms.uSunDirWorld.value.length()).toBeCloseTo(1, 5);

      // Verify light-space texel snapping: sub-texel motion keeps target fixed, multi-texel motion snaps cleanly.
      const texelSize = world.getTelemetry().texelWorldSize;
      expect(texelSize).toBeCloseTo((34 * 2) / 2048, 6);

      const sunDir = celCtrl.uniforms.uSunDirWorld.value.clone().normalize();
      const lightX = new THREE.Vector3().crossVectors(new THREE.Vector3(0, 1, 0), sunDir).normalize();
      const lightY = new THREE.Vector3().crossVectors(sunDir, lightX).normalize();

      const baseFocus = lightX.clone().multiplyScalar(10 * texelSize).addScaledVector(lightY, -4 * texelSize);
      world.update({ time: 1.5, focus: baseFocus, boost: 0.8, speedNorm: 0.7 });
      const snapped0 = world.sunLight.target.position.clone();
      expect(celCtrl.uniforms.uTime.value).toBeCloseTo(1.5, 5);

      // Move by 0.25 texel in light X and Y -> snapped target MUST NOT move (zero shadow shimmer!).
      const subTexelFocus = baseFocus.clone().addScaledVector(lightX, texelSize * 0.25).addScaledVector(lightY, -texelSize * 0.22);
      world.update({ time: 1.6, focus: subTexelFocus });
      expect(world.sunLight.target.position.distanceTo(snapped0)).toBeLessThan(1e-5);

      // Move by +3 full texels in light X -> target shifts by exact 3 * texelSize along lightX.
      const shiftedFocus = baseFocus.clone().addScaledVector(lightX, texelSize * 3.0);
      world.update({ time: 1.7, focus: shiftedFocus });
      const delta = world.sunLight.target.position.clone().sub(snapped0);
      expect(delta.dot(lightX)).toBeCloseTo(3 * texelSize, 5);
      expect(Math.abs(delta.dot(lightY))).toBeLessThan(1e-5);

      // Resize & render cleanly.
      world.resize(800, 600, 1.5);
      expect(camera.aspect).toBeCloseTo(800 / 600, 5);
      world.render(0.016, 16);
      world.setReducedMotion(true);
      expect(world.getTelemetry().reducedMotion).toBe(true);

      // Dispose cleans up global scene probe & scene lights.
      world.dispose();
      expect(getActiveSceneProbe()).toBeNull();
      expect("__PRESSMAKE_SCENE_PROBE__" in globalThis).toBe(false);
      expect(scene.children).not.toContain(world.sunLight);
      expect(scene.children).not.toContain(world.hemiLight);
      hero.geometry.dispose();
      (hero.material as THREE.Material).dispose();
    });

    it("scales shadow map to 1024 on mobile-portrait and respects custom bounds", () => {
      const { renderer } = createMockRenderer({ width: 390, height: 844 });
      const scene = new THREE.Scene();
      const camera = new THREE.PerspectiveCamera(50, 390 / 844, 0.2, 1500);

      const world = createWorldPresentation(renderer, scene, camera, {
        look: "stylized-cel",
        tier: "mobile-portrait",
        bounds: { halfExtent: 56 },
      });

      expect(world.sunLight.shadow.mapSize.width).toBe(1024);
      expect(world.sunLight.shadow.mapSize.height).toBe(1024);
      expect(world.sunLight.shadow.camera.right).toBe(56);
      expect(world.sunLight.shadow.camera.top).toBe(56);
      // Mobile portrait automatically uses lighter cloud LOD.
      expect(world.sky?.cloudMeshes.length).toBe(3);

      world.dispose();
    });

    it("configures unbound-neon dark backdrop without sunlit cel sky by default", () => {
      const { renderer } = createMockRenderer();
      const scene = new THREE.Scene();
      const camera = new THREE.PerspectiveCamera(50, 16 / 9, 0.2, 2000);

      const world = createWorldPresentation(renderer, scene, camera, {
        look: "unbound-neon",
      });
      expect(world.sky).toBeNull();
      expect(scene.background).toBeInstanceOf(THREE.Color);
      expect(world.getTelemetry().preset).toBe("unbound-neon");
      world.dispose();
    });
  });

  describe("createCelSky & GLSL ES 3.00 shader compliance", () => {
    it("builds multi-scatter sky dome + sculpted 3D cel cloud banks with LOD support", () => {
      const scene = new THREE.Scene();
      const highSky = createCelSky(scene, { preset: "golden-hour", cloudQuality: "high" });
      expect(highSky.dome.material).toBe(highSky.domeMaterial);
      expect(highSky.domeMaterial.side).toBe(THREE.BackSide);
      expect(highSky.cloudMeshes.length).toBe(6);
      // Cloud banks are merged sculpted non-primitive BufferGeometries (not raw IcosahedronGeometry spam).
      for (const cm of highSky.cloudMeshes) {
        expect(cm.geometry.type).toBe("BufferGeometry");
        expect(cm.userData.pressmakeRole).toBe("sky");
        expect(cm.castShadow).toBe(false);
      }
      highSky.update(3.5, [120, 10, -240]);
      expect(highSky.group.position.x).toBe(120);
      expect(highSky.group.position.z).toBe(-240);
      highSky.dispose();
      expect(scene.children).not.toContain(highSky.group);

      const offSky = createCelSky(scene, { preset: "alpine-day", cloudQuality: "off" });
      expect(offSky.cloudMeshes).toHaveLength(0);
      expect(offSky.cloudMaterial).toBeNull();
      offSky.dispose();
    });

    it("passes GLSL ES 3.00 static lint (no descending smoothstep or negative-base pow) across Phase 4 shaders", () => {
      const files = [
        "./world-presentation.ts",
        "./facade-material.ts",
        "./ocean-surface.ts",
        "./path-surface.ts",
        "./terrain-surface.ts",
      ];
      let totalChecked = 0;
      for (const rel of files) {
        const src = readFileSync(new URL(rel, import.meta.url), "utf8");
        totalChecked += lintGlslSource(src, rel);
      }
      expect(totalChecked).toBeGreaterThan(25);
    });
  });

  describe("createTerrainSurface", () => {
    it("builds chunked shadow-receiving lit grid terrain with zero MeshBasicMaterial", () => {
      const scene = new THREE.Scene();
      const terrain = createTerrainSurface(scene, {
        width: 128,
        depth: 128,
        cellSize: 8,
        chunkSize: 64,
        sampler: (x, z) => ({
          height: 12 + Math.sin(x * 0.06) * 6 + Math.cos(z * 0.05) * 4,
          region: x > 0 ? "meadow" : "cliff",
        }),
        palette: {
          baseColor: "#d97c54",
          meadowColor: "#4d7d44",
          regions: { meadow: "#558c4b", cliff: "#c76b48" },
        },
      });

      expect(terrain.chunks.length).toBe(4);
      expect(terrain.material).not.toBeInstanceOf(THREE.MeshBasicMaterial);
      for (const chunk of terrain.chunks) {
        expect(chunk.receiveShadow).toBe(true);
        expect(chunk.material).not.toBeInstanceOf(THREE.MeshBasicMaterial);
        const norm = chunk.geometry.getAttribute("normal");
        expect(norm.count).toBeGreaterThan(0);
        expect(norm.getY(0)).toBeGreaterThan(0.1);
        expect(chunk.geometry.getAttribute("color")).toBeDefined();
      }
      expect(terrain.sampleHeight(0, 0)).toBeCloseTo(16, 4);

      terrain.dispose();
      expect(scene.children).not.toContain(terrain.group);
    });

    it("builds coastal corridor inland cliffs, seaward bluffs, and sea stacks along a SplineRoadTrack", () => {
      const scene = new THREE.Scene();
      const track = makeCurvedTrack();
      const terrain = createTerrainSurface(scene, {
        track,
        corridor: {
          stepS: 6,
          chunkLength: 100,
          buildInland: true,
          buildSeaward: true,
          buildSeaStacks: true,
        },
      });

      expect(terrain.chunks.length).toBeGreaterThanOrEqual(6);
      terrain.group.traverse((obj) => {
        if (obj instanceof THREE.Mesh) {
          expect(obj.receiveShadow).toBe(true);
          expect(obj.material).not.toBeInstanceOf(THREE.MeshBasicMaterial);
        }
      });
      const start = track.sampleAtS(40, 0);
      const inlandY = terrain.sampleHeight(start.centerX - start.rightX * 30, start.centerZ - start.rightZ * 30);
      const seawardY = terrain.sampleHeight(start.centerX + start.rightX * 35, start.centerZ + start.rightZ * 35);
      expect(inlandY).toBeGreaterThan(start.centerY + 4);
      expect(seawardY).toBeLessThan(start.centerY - 2);

      terrain.dispose();
    });
  });

  describe("createPathSurface", () => {
    it("generates continuous meter-scaled UVs, upward CCW normals, CC0 texture binding, and independent toggles", async () => {
      const scene = new THREE.Scene();
      const track = makeCurvedTrack();
      const albedoTex = new THREE.Texture();
      const normalTex = new THREE.Texture();
      const roughTex = new THREE.Texture();
      const loader = {
        loadAsync: vi.fn(async (url: string) => {
          if (url.includes("diff")) return albedoTex;
          if (url.includes("nor")) return normalTex;
          return roughTex;
        }),
      };

      const path = createPathSurface(scene, track, {
        look: "stylized-cel",
        materialMode: "cel",
        stepMeters: 4,
        maps: {
          albedoUrl: "/pbr/asphalt_diff.jpg",
          normalUrl: "/pbr/asphalt_nor.jpg",
          roughnessUrl: "/pbr/asphalt_rough.jpg",
          tileMeters: 5,
        },
        textureLoader: loader,
        kerbs: true,
        parapets: true,
        dashedMarkings: true,
        chevrons: true,
        gantry: true,
        wetness: { intensity: 0.65 },
      });
      await path.ready;

      expect(loader.loadAsync).toHaveBeenCalledTimes(3);
      expect(path.roadMesh.receiveShadow).toBe(true);
      expect((path.material as THREE.Material).side).toBe(THREE.DoubleSide);
      expect((path.material as THREE.MeshToonMaterial).map).toBe(albedoTex);
      expect((path.material as THREE.MeshToonMaterial).normalMap).toBe(normalTex);
      expect(path.material.userData.roughnessMap).toBe(roughTex);
      expect(albedoTex.wrapS).toBe(THREE.RepeatWrapping);
      expect(albedoTex.colorSpace).toBe(THREE.SRGBColorSpace);
      expect(roughTex.colorSpace).toBe(THREE.NoColorSpace);

      // Verify cel road onBeforeCompile wires roughness map directly into specular sheen.
      const shader = {
        uniforms: {},
        vertexShader: THREE.ShaderLib.toon.vertexShader,
        fragmentShader: THREE.ShaderLib.toon.fragmentShader,
      } as THREE.WebGLProgramParametersWithUniforms;
      path.material.onBeforeCompile(shader, {} as THREE.WebGLRenderer);
      expect(shader.fragmentShader).toContain("uRoadRoughnessMap");
      expect(shader.fragmentShader).toContain("roadGloss");
      expect(shader.uniforms.uRoadHasRoughnessMap?.value).toBe(1.0);

      // Verify meter-scaled continuous UVs and upward CCW winding.
      const uv = path.roadMesh.geometry.getAttribute("uv");
      const norm = path.roadMesh.geometry.getAttribute("normal");
      const rows = uv.count / 4;
      expect(rows).toBeGreaterThan(10);
      expect(uv.getX(0)).toBeCloseTo(0, 5);
      expect(uv.getX(3)).toBeCloseTo(1, 5);
      let prevV = -1;
      for (let r = 0; r < rows; r++) {
        const v = uv.getY(r * 4);
        expect(v).toBeGreaterThan(prevV);
        prevV = v;
        expect(norm.getY(r * 4 + 1)).toBeGreaterThan(0.85);
      }
      expect(uv.getY((rows - 1) * 4)).toBeCloseTo(track.totalLength, 1);

      // Verify optional assemblies cast & receive shadows and use zero raw primitive Box/PlaneGeometry spam.
      expect(path.kerbsGroup).not.toBeNull();
      expect(path.parapetGroup).not.toBeNull();
      expect(path.chevronsGroup).not.toBeNull();
      expect(path.gantryGroup).not.toBeNull();
      path.kerbsGroup!.traverse((o) => {
        if (o instanceof THREE.Mesh) {
          expect(o.castShadow).toBe(true);
          expect(o.receiveShadow).toBe(true);
        }
      });
      const primitiveGeoRe = /^(Icosahedron|Sphere|Octahedron|Dodecahedron|Tetrahedron|Cone|Box|Polyhedron|Cylinder|Plane)(?:Buffer)?Geometry$/i;
      let chevronMeshCount = 0;
      path.chevronsGroup!.traverse((o) => {
        if (o instanceof THREE.Mesh) {
          chevronMeshCount += 1;
          expect(o.castShadow).toBe(true);
          expect(o.receiveShadow).toBe(true);
          expect(o.geometry.type).not.toMatch(primitiveGeoRe);
        }
      });
      expect(chevronMeshCount).toBe(2); // ChevronBoardsMerged + ChevronPostsMerged
      const mergedBoards = path.chevronsGroup!.getObjectByName("ChevronBoardsMerged") as THREE.Mesh;
      expect(mergedBoards).toBeInstanceOf(THREE.Mesh);
      expect(mergedBoards.geometry.getAttribute("uv")?.count).toBeGreaterThan(0);
      expect(mergedBoards.geometry.getAttribute("normal")?.count).toBe(mergedBoards.geometry.getAttribute("position")?.count);

      let gantryMeshCount = 0;
      path.gantryGroup!.traverse((o) => {
        if (o instanceof THREE.Mesh) {
          gantryMeshCount += 1;
          expect(o.castShadow).toBe(true);
          expect(o.receiveShadow).toBe(true);
          expect(o.geometry.type).not.toMatch(primitiveGeoRe);
        }
      });
      expect(gantryMeshCount).toBe(2); // RaceGantryBannersMerged + RaceGantryTrussMerged
      path.group.traverse((o) => {
        if (o instanceof THREE.Mesh) {
          expect(o.geometry.type, o.name).not.toMatch(primitiveGeoRe);
        }
      });
      // Banked track safely avoids coplanar planar mirror clipping.
      expect(path.wetRoad).toBeNull();

      path.dispose();
      expect(scene.children).not.toContain(path.group);
    });

    it("supports PBR mode texture binding, disabling all optional toggles, and coplanar wet reflection", async () => {
      const { renderer } = createMockRenderer();
      const scene = new THREE.Scene();
      const flatTrack = makeCurvedTrack({ flat: true });
      const albedo = new THREE.Texture();
      const normal = new THREE.Texture();
      const roughTex = new THREE.Texture();

      const path = createPathSurface(scene, flatTrack, {
        look: "unbound-neon",
        materialMode: "pbr",
        maps: { albedo, normal, roughness: roughTex },
        kerbs: false,
        parapets: false,
        dashedMarkings: false,
        chevrons: false,
        gantry: false,
        wetness: { intensity: 0.8, coplanar: true, renderer, tier: "high-desktop" },
      });
      await path.ready;

      expect(path.material).toBeInstanceOf(THREE.MeshPhysicalMaterial);
      const pbr = path.material as THREE.MeshPhysicalMaterial;
      expect(pbr.roughnessMap).toBe(roughTex);
      expect(pbr.clearcoat).toBeGreaterThan(0.5);
      expect(path.kerbsGroup).toBeNull();
      expect(path.parapetGroup).toBeNull();
      expect(path.markingsMesh).toBeNull();
      expect(path.chevronsGroup).toBeNull();
      expect(path.gantryGroup).toBeNull();
      expect(path.wetRoad?.isPlanarActive()).toBe(true);
      expect((path.wetRoad!.reflector!.material as THREE.ShaderMaterial).transparent).toBe(true);
      path.wetRoad!.setTier("mobile-portrait");
      expect(path.wetRoad!.isPlanarActive()).toBe(false);
      const visible: THREE.Object3D[] = [];
      path.group.traverseVisible(node => { if ((node as THREE.Mesh).isMesh) visible.push(node); });
      expect(visible).toEqual([path.roadMesh]);
      expect(path.roadMesh.receiveShadow).toBe(true);
      expect(pbr).toMatchObject({ map: albedo, normalMap: normal, roughnessMap: roughTex });
      expect(pbr.envMapIntensity).toBeGreaterThan(1);

      path.update(1.2, { position: [0, 0, -40], speed: 32 });
      path.dispose();
    });

    it("joins a crowned closed loop with integer texture repeats and identical seam normals", () => {
      const scene = new THREE.Scene();
      const track = makeCurvedTrack({ closed: true });
      const map = new THREE.Texture();
      const road = createPathSurface(scene, track, { materialMode: "pbr", maps: { albedo: map, tileMeters: 7.4 } });
      try {
        const { geometry } = road.roadMesh;
        const uv = geometry.getAttribute("uv");
        const normals = geometry.getAttribute("normal");
        const positions = geometry.getAttribute("position");
        for (let column = 0; column < 4; column++) {
          const end = uv.count - 4 + column;
          const tiles = (uv.getY(end) - uv.getY(column)) * map.repeat.y;
          expect(tiles).toBeCloseTo(Math.round(track.totalLength / 7.4), 5);
          expect(new THREE.Vector3().fromBufferAttribute(normals, column).toArray())
            .toEqual(new THREE.Vector3().fromBufferAttribute(normals, end).toArray());
          expect(new THREE.Vector3().fromBufferAttribute(positions, column).toArray())
            .toEqual(new THREE.Vector3().fromBufferAttribute(positions, end).toArray());
        }
      } finally {
        road.dispose();
        map.dispose();
      }
    });
  });

  describe("createWindowFacadeMaterial", () => {
    it("compiles dominant-axis triplanar parallax near and cheap distant window shaders cleanly", () => {
      const nearMat = createWindowFacadeMaterial({ biasWarm: 0.4, quality: "near", roomDepth: 0.32 });
      const nearShader = {
        uniforms: {},
        vertexShader: THREE.ShaderLib.physical.vertexShader,
        fragmentShader: THREE.ShaderLib.physical.fragmentShader,
      } as THREE.WebGLProgramParametersWithUniforms;
      nearMat.onBeforeCompile(nearShader, {} as THREE.WebGLRenderer);

      expect(nearShader.vertexShader).toContain("USE_INSTANCING");
      expect(nearShader.fragmentShader).toContain("uParallaxEnabled");
      expect(nearShader.fragmentShader).toContain("parallaxShift");
      expect(nearShader.uniforms.uParallaxEnabled?.value).toBe(1.0);
      expect(lintGlslSource(nearShader.fragmentShader, "facade-near")).toBeGreaterThan(5);

      const distMat = createWindowFacadeMaterial({ biasWarm: -0.3, quality: "distant", storefront: true });
      const distShader = {
        uniforms: {},
        vertexShader: THREE.ShaderLib.standard.vertexShader,
        fragmentShader: THREE.ShaderLib.standard.fragmentShader,
      } as THREE.WebGLProgramParametersWithUniforms;
      distMat.onBeforeCompile(distShader, {} as THREE.WebGLRenderer);
      expect(distShader.uniforms.uParallaxEnabled?.value).toBe(0.0);
      expect(distShader.uniforms.uStorefront?.value).toBe(1.0);

      nearMat.dispose();
      distMat.dispose();
    });
  });

  describe("createOceanSurface backward compat + Route B sparkle & shore foam", () => {
    it("preserves legacy ocean-skiff-3d signature while wiring sparkleIntensity, shorelineFoam, and lighting", () => {
      const scene = new THREE.Scene();
      const waveField = new OceanWaveField({ seed: 7 });

      // Legacy call signature works identically.
      const legacyOcean = createOceanSurface(scene, waveField);
      legacyOcean.update(10, -20, 1.5, 0.2);
      const h = sampleRenderedOceanHeight(scene, 10, -20, 1.5, waveField);
      expect(typeof h).toBe("number");
      expect(Number.isFinite(h)).toBe(true);
      legacyOcean.dispose();

      // Extended Route B sparkle + shoreline foam + CelLightingController sync.
      const lighting = createCelLightingController({ sunDir: [0.6, 0.25, -0.76] });
      const coastalOcean = createOceanSurface(scene, waveField, {
        sparkleIntensity: 1.15,
        shorelineFoam: { shorelineX: 28, width: 40, intensity: 1.0 },
        lighting,
      });

      expect(coastalOcean.material.uniforms.uSparkleIntensity?.value).toBeCloseTo(1.15, 5);
      expect(coastalOcean.material.uniforms.uShoreFoamEnabled?.value).toBe(1.0);
      expect(coastalOcean.material.uniforms.uUseCelHorizon?.value).toBe(1.0);
      expect(coastalOcean.material.fragmentShader).toContain("sparkle1");
      expect(coastalOcean.material.fragmentShader).toContain("foamRing2");

      lighting.updateSunLight([-0.4, 0.5, -0.76]);
      coastalOcean.update(0, 0, 2.0, 0.1);
      const syncedDir = coastalOcean.material.uniforms.uSunDir?.value as THREE.Vector3;
      expect(syncedDir.x).toBeLessThan(0);
      expect(syncedDir.y).toBeCloseTo(lighting.uniforms.uSunDirWorld.value.y, 4);

      coastalOcean.dispose();
    });
  });

  describe("createKitbashDressing & upgradeStylizedAssetMaterial", () => {
    it("upgrades coastal cel and unbound-neon roles without emitting opaque MeshBasicMaterial", () => {
      const scene = new THREE.Scene();
      const names = ["mat_pine", "mat_terracotta", "mat_stucco", "mat_villa_window", "mat_coastal_banner"];
      for (const name of names) {
        const orig = new THREE.MeshStandardMaterial({ color: "#cc9977", name });
        const upgraded = upgradeStylizedAssetMaterial(orig, { look: "stylized-cel", scene });
        expect(upgraded).not.toBeInstanceOf(THREE.MeshBasicMaterial);
        orig.dispose();
        upgraded.dispose();
      }

      const urbanNames = ["mat_window_warm", "mat_window_cool", "mat_neon_cyan", "mat_steel"];
      for (const name of urbanNames) {
        const orig = new THREE.MeshStandardMaterial({ color: "#888888", name });
        const upgraded = upgradeStylizedAssetMaterial(orig, { look: "unbound-neon", isTower: true });
        expect(upgraded).not.toBeInstanceOf(THREE.MeshBasicMaterial);
        orig.dispose();
        upgraded.dispose();
      }
    });

    it("places deterministic, footprint-grounded, shadow-casting InstancedMesh batches with zero icosahedron spam", async () => {
      const sceneA = new THREE.Scene();
      const sceneB = new THREE.Scene();
      const track = makeCurvedTrack();
      const slopedHeight = (x: number, z: number) => 10 + x * 0.35 + Math.sin(z * 0.04) * 3;
      const fpRadius = 3.0;
      const sink = 0.8;

      const opts = {
        look: "stylized-cel" as const,
        style: "coastal" as const,
        track,
        sampleHeight: slopedHeight,
        footprintRadius: fpRadius,
        seed: 9001,
        zones: [
          {
            name: "SlopedVillas",
            kind: "corridor" as const,
            prefabs: ["Mediterranean_Villa", "Pine_Cluster_A", "Cypress_Tall_B"],
            side: -1 as const,
            stepS: 28,
            lateralMin: 16,
            lateralMax: 26,
            sink,
            footprintRadius: fpRadius,
            castShadow: true,
            receiveShadow: true,
            outline: true,
          },
        ],
      };

      const dressA = createKitbashDressing(sceneA, opts);
      const dressB = createKitbashDressing(sceneB, opts);
      await Promise.all([dressA.ready, dressB.ready]);

      expect(dressA.placements.length).toBeGreaterThan(5);
      expect(dressA.placements).toEqual(dressB.placements);
      expect(dressA.instancedMeshes.length).toBeGreaterThan(0);

      // Every placement sits at or below the 5-point minimum terrain elevation across its footprint.
      for (const p of dressA.placements) {
        const [x, y, z] = p.position;
        const minH = Math.min(
          slopedHeight(x, z),
          slopedHeight(x - fpRadius, z),
          slopedHeight(x + fpRadius, z),
          slopedHeight(x, z - fpRadius),
          slopedHeight(x, z + fpRadius),
        );
        expect(y).toBeCloseTo(minH - sink, 5);
        expect(y).toBeLessThanOrEqual(minH);
      }

      // Verify InstancedMesh batching, cast/receive shadows, and ZERO raw IcosahedronGeometry bush spam.
      for (const inst of dressA.instancedMeshes) {
        expect(inst.castShadow).toBe(true);
        expect(inst.receiveShadow).toBe(true);
        expect(inst.geometry.type).toBe("BufferGeometry");
        expect(inst.geometry.getAttribute("position").count).toBeGreaterThan(96);
      }

      // Verify urban-canyon mode batches foreground + second-row towers + skyline ring.
      const cityScene = new THREE.Scene();
      const city = createKitbashDressing(cityScene, {
        look: "unbound-neon",
        style: "urban-canyon",
        track,
        seed: 2026,
      });
      await city.ready;
      expect(city.instancedMeshes.length).toBeGreaterThan(0);
      expect(city.placements.length).toBeGreaterThan(10);
      city.update(1.0, [25, 0, -80]);

      dressA.dispose();
      dressB.dispose();
      city.dispose();
      expect(sceneA.children).not.toContain(dressA.group);
    });
  });
});
