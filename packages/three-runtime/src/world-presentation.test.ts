import { readFileSync } from "node:fs";
import * as THREE from "three";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SplineRoadTrack } from "./arcade-car-physics.js";
import { createCelLightingController, getCelLightingController } from "./cel-material.js";
import { createWindowFacadeMaterial } from "./facade-material.js";
import { createThreeGameShell } from "./game-shell.js";
import { OceanWaveField } from "./ocean-physics.js";
import { createOceanSurface, sampleRenderedOceanHeight } from "./ocean-surface.js";
import { createPathSurface } from "./path-surface.js";
import { ARENA_LIGHTING_PRESETS } from "./render-pipeline.js";
import { createKitbashDressing, mergeStaticProps, upgradeStylizedAssetMaterial } from "./scene-dressing.js";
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

    it("supports native arena lightingPreset on WorldPresentation & ThreeGameShell without stacking duplicate light rigs", () => {
      const { renderer } = createMockRenderer();
      const scene = new THREE.Scene();
      const shell = createThreeGameShell({
        renderer,
        scene,
        look: "standard-pbr",
        lightingPreset: "arena-crisp",
        registerProbe: false,
      });

      const preset = ARENA_LIGHTING_PRESETS["arena-crisp"];
      expect(shell.world.lightingPreset).toBe("arena-crisp");
      expect(shell.getTelemetry().lightingPreset).toBe("arena-crisp");
      expect(shell.world.rimLight).not.toBeNull();
      expect(shell.world.sunLight.intensity).toBeCloseTo(preset.keyIntensity, 5);
      expect(shell.world.sunLight.castShadow).toBe(true);
      expect(shell.world.hemiLight.intensity).toBeCloseTo(preset.hemiIntensity, 5);
      expect(shell.world.rimLight!.intensity).toBeCloseTo(preset.rimIntensity, 5);
      expect(shell.world.rimLight!.castShadow).toBe(false);
      expect(shell.world.sky).toBeNull();
      expect(scene.fog).toBeInstanceOf(THREE.Fog);

      // Exactly 3 lights total (sun key + hemi fill + rim), zero duplicate rig stacking
      const lightsInScene = scene.children.filter((c) => (c as THREE.Light).isLight);
      expect(lightsInScene).toHaveLength(3);
      const shadowLights = lightsInScene.filter((l) => l.castShadow);
      expect(shadowLights).toHaveLength(1);

      shell.update({ focus: [6, 0, -4] });
      expect(shell.world.rimLight!.target.position.x).toBeCloseTo(6, 4);
      expect(shell.world.rimLight!.target.position.z).toBeCloseTo(-4, 4);

      shell.dispose();
      expect(scene.children.filter((c) => (c as THREE.Light).isLight)).toHaveLength(0);
    });

    it("keeps the world rig and its transparent background when a stylized-cel game turns off sky", () => {
      const { renderer } = createMockRenderer();
      const scene = new THREE.Scene();
      const world = createWorldPresentation(renderer, scene, new THREE.PerspectiveCamera(), { sky: false });
      try {
        expect(world.lightingPreset).toBe("world");
        expect(world.rimLight).toBeNull();
        expect(scene.background).toBeNull();
        expect(scene.fog).toBeInstanceOf(THREE.FogExp2);
        expect(world.sunLight.castShadow).toBe(true);
        expect(world.sunLight.shadow.camera.near).toBe(10);
        expect(world.sunLight.shadow.bias).toBe(-0.00085);
      } finally {
        world.dispose();
      }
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
        "./skill-indicators.ts",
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

    it("builds stylized-circuit tarmac + shared animated merged boostPads with zero primitive spam and clean disposal", async () => {
      const scene = new THREE.Scene();
      const track = makeCurvedTrack({ closed: true });
      const primitiveGeoRe = /^(Icosahedron|Sphere|Octahedron|Dodecahedron|Tetrahedron|Cone|Box|Polyhedron|Cylinder|Plane)(?:Buffer)?Geometry$/i;

      // 1. Headless Node mode (no document): uses bright clean cel base color #5f6f8a & shared boostPads specs.
      const path = createPathSurface(scene, track, {
        look: "stylized-cel",
        surfaceStyle: "stylized-circuit",
        boostPads: true,
        gantry: true,
      });
      await path.ready;

      const celMat = path.material as THREE.MeshToonMaterial & { celUniforms?: { uSurfaceMode: { value: number } } };
      expect(celMat.color.getHexString()).toBe("5f6f8a");
      expect(celMat.celUniforms?.uSurfaceMode.value).toBe(0);
      expect(path.material.userData.pressmakeSurfaceStyle).toBe("stylized-circuit");

      // Shared boostPads specs exist, stay cleanly on the road, and match rendered RaceBoostPadsMerged mesh.
      expect(path.boostPads.length).toBeGreaterThanOrEqual(3);
      for (const pad of path.boostPads) {
        expect(pad.s).toBeGreaterThan(0);
        expect(pad.s).toBeLessThan(track.totalLength);
        expect(pad.length).toBeGreaterThan(2);
        expect(pad.width).toBeGreaterThan(1);
        expect(Math.abs(pad.lateral) + pad.width * 0.5).toBeLessThanOrEqual(track.roadHalfWidth);
        expect(pad.position).toHaveLength(3);
        for (const coord of pad.position) expect(Number.isFinite(coord)).toBe(true);
        const proj = track.projectPoint(pad.position[0], pad.position[2]);
        expect(Math.abs(proj.lateral - pad.lateral)).toBeLessThan(0.5);
      }

      const padsMesh = path.boostPadsMesh;
      expect(padsMesh).toBeInstanceOf(THREE.Mesh);
      expect(padsMesh!.name).toBe("RaceBoostPadsMerged");
      expect(padsMesh!.userData.pressmakeRole).toBe("road");
      expect(padsMesh!.geometry.type).toBe("BufferGeometry");
      expect(padsMesh!.material).toBeInstanceOf(THREE.MeshStandardMaterial);
      const padNorm = padsMesh!.geometry.getAttribute("normal");
      for (let i = 0; i < padNorm.count; i++) {
        expect(padNorm.getY(i)).toBeGreaterThan(0.8);
      }

      // Zero BoxGeometry / PlaneGeometry / raw primitive spam anywhere in path.group.
      path.group.traverse((o) => {
        if (o instanceof THREE.Mesh) {
          expect(o.geometry.type, o.name).not.toMatch(primitiveGeoRe);
        }
      });

      // update(time) animates emissive glow & scroll phase cleanly.
      const padMat = padsMesh!.material as THREE.MeshStandardMaterial;
      path.update(0.1);
      const intensityA = padMat.emissiveIntensity;
      const phaseA = padMat.userData.pressmakeBoostScrollPhase;
      path.update(0.35);
      expect(padMat.emissiveIntensity).not.toBeCloseTo(intensityA, 3);
      expect(padMat.userData.pressmakeBoostScrollPhase).not.toBeCloseTo(phaseA, 3);

      path.dispose();
      expect(scene.children).not.toContain(path.group);
      // Calling update after dispose is a safe no-op.
      const phaseAfterDispose = padMat.userData.pressmakeBoostScrollPhase;
      path.update(2.5);
      expect(padMat.userData.pressmakeBoostScrollPhase).toBe(phaseAfterDispose);

      // 2. Browser-like CanvasTexture path (mock document): creates & disposes procedural tarmac + scrolling chevron textures.
      const createdCanvases: unknown[] = [];
      const fakeGradient = { addColorStop: vi.fn() };
      const fakeCtx = {
        fillStyle: "",
        strokeStyle: "",
        lineWidth: 1,
        font: "",
        textAlign: "",
        textBaseline: "",
        createLinearGradient: vi.fn(() => fakeGradient),
        fillRect: vi.fn(),
        strokeRect: vi.fn(),
        beginPath: vi.fn(),
        moveTo: vi.fn(),
        lineTo: vi.fn(),
        closePath: vi.fn(),
        fill: vi.fn(),
        fillText: vi.fn(),
      };
      const prevDocument = (globalThis as { document?: unknown }).document;
      (globalThis as { document?: unknown }).document = {
        createElement: vi.fn(() => {
          const canvas = { width: 0, height: 0, getContext: () => fakeCtx };
          createdCanvases.push(canvas);
          return canvas;
        }),
      };
      try {
        const browserScene = new THREE.Scene();
        const browserPath = createPathSurface(browserScene, track, {
          look: "stylized-cel",
          surfaceStyle: "stylized-circuit",
          boostPads: { stations: [35, 115], lateral: 1.2, width: 3.0, length: 6.4, color: "#00e5ff" },
          kerbs: false,
          parapets: false,
          chevrons: false,
          gantry: false,
        });
        await browserPath.ready;

        const roadTex = (browserPath.material as THREE.MeshToonMaterial).map;
        const padTex = (browserPath.boostPadsMesh!.material as THREE.MeshStandardMaterial).map;
        expect(roadTex).toBeInstanceOf(THREE.CanvasTexture);
        expect(padTex).toBeInstanceOf(THREE.CanvasTexture);
        expect(createdCanvases.length).toBe(2);
        expect(roadTex!.repeat.x).toBe(1);
        expect(browserPath.boostPads).toHaveLength(2);
        expect(browserPath.boostPads[0]!.s).toBeCloseTo(35, 3);
        expect(browserPath.boostPads[0]!.lateral).toBeCloseTo(1.2, 3);

        const roadDisposeSpy = vi.spyOn(roadTex!, "dispose");
        const padDisposeSpy = vi.spyOn(padTex!, "dispose");

        browserPath.update(0.25);
        expect(padTex!.offset.y).toBeCloseTo(-((0.25 * 1.6) % 1), 5);
        browserPath.update(0.5);
        expect(padTex!.offset.y).toBeCloseTo(-((0.5 * 1.6) % 1), 5);

        browserPath.dispose();
        expect(roadDisposeSpy).toHaveBeenCalledTimes(1);
        expect(padDisposeSpy).toHaveBeenCalledTimes(1);
        expect(browserScene.children).not.toContain(browserPath.group);
      } finally {
        if (prevDocument === undefined) {
          delete (globalThis as { document?: unknown }).document;
        } else {
          (globalThis as { document?: unknown }).document = prevDocument;
        }
      }
    });

    it("keeps open-track endpoint boost pad geometry aligned with specs and preserves dashedMarkings under custom/async albedo", async () => {
      const scene = new THREE.Scene();
      const openTrack = makeCurvedTrack({ closed: false });
      const customAlbedo = new THREE.Texture();
      const loader = {
        loadAsync: vi.fn(async () => customAlbedo),
      };

      const path = createPathSurface(scene, openTrack, {
        look: "stylized-cel",
        materialMode: "cel",
        surfaceStyle: "stylized-circuit",
        dashedMarkings: true,
        maps: { albedoUrl: "/pbr/custom_track_diff.jpg" },
        textureLoader: loader,
        boostPads: { stations: [0, openTrack.totalLength], length: 8.0, width: 3.0, lateral: 0 },
        kerbs: false,
        parapets: false,
        chevrons: false,
        gantry: false,
      });
      await path.ready;

      // Dashed markings mesh overlay stays present even when async albedoUrl replaces circuitTex in cel mode.
      expect(path.markingsMesh).not.toBeNull();
      expect((path.material as THREE.MeshToonMaterial).map).toBe(customAlbedo);

      // Endpoint boost pads on an open track must NOT collapse their first/last half onto a single station!
      expect(path.boostPads).toHaveLength(2);
      const posAttr = path.boostPadsMesh!.geometry.getAttribute("position");
      const vertsPerPad = 7 * 4; // (padSegs + 1) * padCols
      for (let padIdx = 0; padIdx < 2; padIdx++) {
        const pad = path.boostPads[padIdx]!;
        const base = padIdx * vertsPerPad;
        const firstCenter = new THREE.Vector3(posAttr.getX(base + 1), posAttr.getY(base + 1), posAttr.getZ(base + 1));
        const lastIdx = base + 6 * 4 + 1;
        const lastCenter = new THREE.Vector3(posAttr.getX(lastIdx), posAttr.getY(lastIdx), posAttr.getZ(lastIdx));
        const renderedSpan = firstCenter.distanceTo(lastCenter);
        expect(renderedSpan).toBeGreaterThan(pad.length * 0.85);
        expect(renderedSpan).toBeLessThanOrEqual(pad.length + 0.5);
      }

      path.dispose();
      customAlbedo.dispose();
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

    it("builds cartoon-circuit sculpted prefabs (without glbUrl AND on GLB failure), blocks coastal kit leakage, and keeps custom fallback empty", async () => {
      const knownPrimitiveRe = /^(Icosahedron|Sphere|Octahedron|Dodecahedron|Tetrahedron|Cone|Box|Polyhedron|Cylinder|Plane)(?:Buffer)?Geometry$/i;
      const coastalPrefabRe = /\b(?:Mediterranean_Villa|Cliff_Voussoir_Arch|Coastal_Gantry_Arch|Pine_Cluster_A|Cypress_Tall_B)\b/i;
      const expectedCartoonPrefabs = [
        "Cartoon_Town_House",
        "Candy_Windmill",
        "Track_Balloon_Cluster",
        "Circuit_Grandstand",
        "Puffy_Tree_Cluster",
      ];

      const track = makeCurvedTrack();
      const assertCartoonCircuitDressing = (scene: THREE.Scene, handle: ReturnType<typeof createKitbashDressing>) => {
        expect(handle.placements.length).toBeGreaterThan(10);
        expect(handle.instancedMeshes.length).toBeGreaterThan(0);

        const placedNames = new Set(handle.placements.map((p) => p.prefab));
        for (const expected of expectedCartoonPrefabs) {
          expect(placedNames.has(expected), `expected prefab ${expected}`).toBe(true);
        }
        for (let i = 0; i < handle.placements.length; i++) {
          const p = handle.placements[i]!;
          expect(p.prefab).not.toMatch(coastalPrefabRe);
          const proj = track.projectPoint(p.position[0], p.position[2]);
          // Cleanly outside the track clearance with zero overlap on the road.
          expect(Math.abs(proj.lateral)).toBeGreaterThanOrEqual(track.roadHalfWidth + 3.0);
          for (let j = i + 1; j < handle.placements.length; j++) {
            const q = handle.placements[j]!;
            const dist = Math.hypot(p.position[0] - q.position[0], p.position[2] - q.position[2]);
            expect(dist, `non-overlapping placement ${p.prefab} vs ${q.prefab}`).toBeGreaterThanOrEqual(7.0);
          }
        }

        // Verify ZERO coastal prefab names, ZERO raw primitive geometries, ZERO opaque unlit MeshBasicMaterial.
        handle.group.traverse((obj) => {
          expect(obj.name).not.toMatch(coastalPrefabRe);
          if (obj instanceof THREE.Mesh) {
            expect(obj.geometry.type, obj.name).toBe("BufferGeometry");
            expect(obj.geometry.type, obj.name).not.toMatch(knownPrimitiveRe);
            const pos = obj.geometry.getAttribute("position");
            const norm = obj.geometry.getAttribute("normal");
            expect(pos.count, obj.name).toBeGreaterThan(96);
            expect(norm.count, obj.name).toBe(pos.count);
            const mats = Array.isArray(obj.material) ? obj.material : [obj.material];
            for (const m of mats) {
              if (!obj.name.includes("Outline")) {
                expect(m, obj.name).not.toBeInstanceOf(THREE.MeshBasicMaterial);
              }
            }
          }
        });

        for (const inst of handle.instancedMeshes) {
          expect(inst.name).not.toMatch(coastalPrefabRe);
          expect(inst.castShadow).toBe(true);
          expect(inst.receiveShadow).toBe(true);
        }

        handle.dispose();
        expect(scene.children).not.toContain(handle.group);
        expect(handle.instancedMeshes).toHaveLength(0);
      };

      // 1. style: "cartoon-circuit" without glbUrl
      const directScene = new THREE.Scene();
      const directDressing = createKitbashDressing(directScene, {
        look: "stylized-cel",
        style: "cartoon-circuit",
        track,
        seed: 4242,
      });
      await directDressing.ready;
      assertCartoonCircuitDressing(directScene, directDressing);

      // 2. style: "cartoon-circuit" when glbUrl fails to load -> falls back to cartoon-circuit prefabs (NEVER coastal!)
      const failedGlbScene = new THREE.Scene();
      const failingLoader = {
        loadAsync: vi.fn(async () => {
          throw new Error("404 Not Found");
        }),
      };
      const fallbackDressing = createKitbashDressing(failedGlbScene, {
        look: "stylized-cel",
        style: "cartoon-circuit",
        glbUrl: "/assets/missing_cartoon_kit.glb",
        gltfLoader: failingLoader,
        track,
        seed: 4242,
      });
      await fallbackDressing.ready;
      expect(failingLoader.loadAsync).toHaveBeenCalledTimes(1);
      assertCartoonCircuitDressing(failedGlbScene, fallbackDressing);

      // 3. style: "custom" without prefabs AND on GLB failure must NEVER silently spawn Mediterranean villas/pines!
      const customDirectScene = new THREE.Scene();
      const customDirect = createKitbashDressing(customDirectScene, {
        look: "stylized-cel",
        style: "custom",
        track,
      });
      await customDirect.ready;
      expect(customDirect.placements).toHaveLength(0);
      expect(customDirect.instancedMeshes).toHaveLength(0);
      customDirect.dispose();

      const customFailedScene = new THREE.Scene();
      const customFailed = createKitbashDressing(customFailedScene, {
        look: "stylized-cel",
        style: "custom",
        glbUrl: "/assets/missing_custom.glb",
        gltfLoader: failingLoader,
        track,
      });
      await customFailed.ready;
      expect(customFailed.placements).toHaveLength(0);
      expect(customFailed.instancedMeshes).toHaveLength(0);
      customFailed.dispose();
    });

    it("batches repeated static props via mergeStaticProps into a single indexed BufferGeometry & Mesh with vertex colors", () => {
      const scene = new THREE.Scene();
      const cone = new THREE.ConeGeometry(0.9, 2.4, 7);
      const nonIndexedTri = new THREE.BoxGeometry(0.6, 0.6, 0.6).toNonIndexed();
      const meshProp = new THREE.Mesh(new THREE.CylinderGeometry(0.25, 0.35, 1.4, 6), new THREE.MeshStandardMaterial());
      meshProp.position.set(5, 0.7, -3);
      meshProp.updateMatrixWorld(true);

      const foliageMat = new THREE.MeshStandardMaterial({ color: 0xffffff, roughness: 0.85 });
      const entries = [
        ...Array.from({ length: 16 }, (_, idx) => ({
          geometry: cone,
          position: [idx * 2 - 16, 1.2, (idx % 2 === 0 ? -1 : 1) * 9] as const,
          rotation: [0, idx * 0.4, 0] as const,
          scale: idx % 3 === 0 ? [-1, 1, 1] as const : 1 + (idx % 3) * 0.15,
          color: idx % 2 === 0 ? 0x2d6a4f : 0x40916c,
        })),
        { geometry: nonIndexedTri, position: [0, 0.3, 4] as const, color: 0x52b788 },
        meshProp,
      ];

      const merged = mergeStaticProps(entries, {
        material: foliageMat,
        scene,
        name: "MergedArenaFoliage",
        castShadow: true,
        receiveShadow: true,
        disposeInputs: true,
      });

      expect(merged.mergedCount).toBe(18);
      expect(merged.mesh).not.toBeNull();
      expect(merged.mesh!.name).toBe("MergedArenaFoliage");
      expect(merged.geometry.type).toBe("BufferGeometry");
      expect(merged.geometry.index).not.toBeNull();
      expect(merged.geometry.getAttribute("position").count).toBe(merged.vertexCount);
      expect(merged.geometry.getAttribute("normal")).toBeDefined();
      expect(merged.geometry.getAttribute("uv")).toBeDefined();
      expect(merged.geometry.getAttribute("color")).toBeDefined();
      expect(merged.hasVertexColors).toBe(true);
      expect(foliageMat.vertexColors).toBe(true);
      expect(merged.triangleCount).toBeGreaterThan(200);
      expect(scene.children).toContain(merged.mesh);

      // Empty input returns safe empty result without throwing
      const empty = mergeStaticProps([]);
      expect(empty.mergedCount).toBe(0);
      expect(empty.mesh).toBeNull();
      empty.dispose();

      merged.dispose();
      merged.dispose();
      expect(scene.children).not.toContain(merged.mesh);
      foliageMat.dispose();
      (meshProp.material as THREE.Material).dispose();
    });

    it.each([true, false])("preserves outward normals for mirrored props with supplied normals = %s", (hasNormals) => {
      const geometry = new THREE.PlaneGeometry(2, 2);
      if (!hasNormals) geometry.deleteAttribute("normal");
      const material = new THREE.MeshStandardMaterial();
      const parent = new THREE.Group();
      const prop = new THREE.Mesh(geometry, material);
      parent.add(prop);
      parent.position.x = 8;
      prop.scale.x = -1;

      const sourceDisposed = vi.fn();
      const materialDisposed = vi.fn();
      geometry.addEventListener("dispose", sourceDisposed);
      material.addEventListener("dispose", materialDisposed);
      const merged = mergeStaticProps([prop, prop], { disposeInputs: true, disposeMaterial: true });
      const mergedDisposed = vi.fn();
      merged.geometry.addEventListener("dispose", mergedDisposed);
      try {
        expect(sourceDisposed).toHaveBeenCalledOnce();
        expect(merged.geometry.boundingBox?.min.x).toBe(7);
        expect(merged.geometry.boundingBox?.max.x).toBe(9);
        const position = merged.geometry.getAttribute("position");
        const normal = merged.geometry.getAttribute("normal");
        const index = merged.geometry.index!;
        const a = new THREE.Vector3().fromBufferAttribute(position, index.getX(0));
        const b = new THREE.Vector3().fromBufferAttribute(position, index.getX(1));
        const c = new THREE.Vector3().fromBufferAttribute(position, index.getX(2));
        const face = b.sub(a).cross(c.sub(a)).normalize();
        expect(face.z).toBe(1);
        expect(new THREE.Vector3().fromBufferAttribute(normal, index.getX(0)).dot(face)).toBe(1);
      } finally {
        merged.dispose();
        merged.dispose();
      }
      expect(mergedDisposed).toHaveBeenCalledOnce();
      expect(materialDisposed).toHaveBeenCalledOnce();
    });
  });
});
