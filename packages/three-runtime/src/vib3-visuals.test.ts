import * as THREE from "three";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  ContactBus,
  MAX_MIRROR_WATER_RIPPLES,
  OKLAB_90_PALETTE_HEX,
  createComicOnomatopoeiaSystem,
  createCutawayController,
  createMirrorWaterSurface,
  createPixelDioramaPipeline,
  createStylizedCelMaterial,
  createWorldPresentation,
  findNearestOklabPaletteIndex,
  getActiveSceneProbe,
  rgbToOklab,
  unregisterSceneProbe,
} from "./index.js";

function createMockWebGL2Renderer(opts?: {
  hasContext?: boolean;
  isWebGL2?: boolean;
  hasFloatFbo?: boolean;
  width?: number;
  height?: number;
  dpr?: number;
  throwOnRenderTarget?: boolean;
}) {
  let width = opts?.width ?? 1280;
  let height = opts?.height ?? 720;
  let pixelRatio = opts?.dpr ?? 1;
  let currentRt: THREE.WebGLRenderTarget | null = null;
  const renderHistory: Array<{ scene: THREE.Object3D; camera: THREE.Camera; target: THREE.WebGLRenderTarget | null }> = [];
  const canvas = new EventTarget();

  const gl =
    opts?.hasContext === false
      ? null
      : {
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
          getExtension: (name: string) => {
            if (name === "WEBGL_depth_texture") return {};
            if (opts?.hasFloatFbo === false) return null;
            return name === "EXT_color_buffer_float" ? {} : null;
          },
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

  const renderCalls = vi.fn((scene: THREE.Object3D, camera: THREE.Camera) => {
    if (opts?.throwOnRenderTarget && currentRt !== null) {
      throw new Error("simulated-rt-failure");
    }
    renderHistory.push({ scene, camera, target: currentRt });
  });

  const setRenderTarget = vi.fn((rt: THREE.WebGLRenderTarget | null) => {
    currentRt = rt;
  });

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
      isWebGL2: opts?.isWebGL2 ?? true,
      maxSamples: 4,
      getMaxAnisotropy: () => 8,
    },
    getContext: () => gl,
    getPixelRatio: () => pixelRatio,
    setPixelRatio: (v: number) => {
      pixelRatio = v;
    },
    setDrawingBufferSize: vi.fn((w: number, h: number, dpr: number) => {
      width = w;
      height = h;
      pixelRatio = dpr;
    }),
    getSize: (target: THREE.Vector2) => target.set(width, height),
    getDrawingBufferSize: (target: THREE.Vector2) =>
      target.set(Math.floor(width * pixelRatio), Math.floor(height * pixelRatio)),
    getRenderTarget: () => currentRt,
    setRenderTarget,
    getClearColor: (target: THREE.Color) => target.set(0x000000),
    getClearAlpha: () => 1,
    setClearColor: vi.fn(),
    clear: vi.fn(),
    render: renderCalls,
    domElement: canvas,
  };

  return {
    renderer: mock as unknown as THREE.WebGLRenderer,
    renderCalls,
    renderHistory,
    setRenderTarget,
    canvas,
  };
}

afterEach(() => {
  while (getActiveSceneProbe()) {
    unregisterSceneProbe();
  }
});

describe("Vib3 Visual Kits (@pressmake/three-runtime)", () => {
  describe("OKLAB_90_PALETTE_HEX & rgbToOklab", () => {
    it("exports a valid, unique 90-color perceptual OKLab palette and accurate RGB-to-OKLab conversion", () => {
      expect(OKLAB_90_PALETTE_HEX).toHaveLength(90);
      expect(new Set(OKLAB_90_PALETTE_HEX).size).toBe(90);
      for (const hex of OKLAB_90_PALETTE_HEX) {
        expect(hex).toMatch(/^#[0-9a-f]{6}$/i);
      }

      const black = rgbToOklab(0, 0, 0);
      expect(black.L).toBeCloseTo(0, 5);
      expect(black.a).toBeCloseTo(0, 5);
      expect(black.b).toBeCloseTo(0, 5);

      const white = rgbToOklab(1, 1, 1);
      expect(white.L).toBeCloseTo(1, 4);
      expect(Math.abs(white.a)).toBeLessThan(1e-4);
      expect(Math.abs(white.b)).toBeLessThan(1e-4);

      const red = rgbToOklab(1, 0, 0);
      expect(red.L).toBeCloseTo(0.627955, 3);
      expect(red.a).toBeCloseTo(0.224863, 3);
      expect(red.b).toBeCloseTo(0.125846, 3);

      const blue = rgbToOklab(0, 0, 1);
      expect(blue.b).toBeLessThan(-0.2);

      // Every palette entry should snap back to its exact index in OKLab space.
      for (let i = 0; i < OKLAB_90_PALETTE_HEX.length; i++) {
        const c = new THREE.Color(OKLAB_90_PALETTE_HEX[i]);
        // Color.r/g/b are linear in Three.js r174
        expect(findNearestOklabPaletteIndex(c.r, c.g, c.b, true)).toBe(i);
      }
    });
  });

  describe("createPixelDioramaPipeline", () => {
    it("renders into a NearestFilter low-res WebGLRenderTarget with DepthTexture, clamps pixelSize, and updates post uniforms", () => {
      const { renderer, renderHistory } = createMockWebGL2Renderer({ width: 1280, height: 720 });
      const scene = new THREE.Scene();
      const camera = new THREE.PerspectiveCamera(45, 1280 / 720, 0.5, 250);

      const pipeline = createPixelDioramaPipeline(renderer, scene, camera, {
        width: 1280,
        height: 720,
      });

      const tel = pipeline.getTelemetry();
      expect(tel.postProcessActive).toBe(true);
      expect(tel.pixelSize).toBe(2);
      expect(tel.lowResWidth).toBe(640);
      expect(tel.lowResHeight).toBe(360);
      expect(tel.depthTextureActive).toBe(true);
      expect(tel.paletteSize).toBe(90);
      expect(tel.chromaBoost).toBeCloseTo(1.22, 4);
      expect(tel.outline).toBe(true);
      expect(tel.dither).toBe(true);
      expect(tel.rawColor).toBe(false);

      expect(pipeline.renderTarget).not.toBeNull();
      expect(pipeline.renderTarget!.texture.minFilter).toBe(THREE.NearestFilter);
      expect(pipeline.renderTarget!.texture.magFilter).toBe(THREE.NearestFilter);
      expect(pipeline.renderTarget!.depthTexture).toBeInstanceOf(THREE.DepthTexture);
      expect(pipeline.paletteTexture.image.width).toBe(90);
      expect(pipeline.paletteTexture.image.height).toBe(2);

      // Verify GLSL shader structure covers depth outlines, chroma boost, Bayer dither, and 90-color OKLab snap.
      const frag = pipeline.postMaterial.fragmentShader;
      expect(frag).toContain("readLinearDepth");
      expect(frag).toContain("computeDepthOutline");
      expect(frag).toContain("linearRgbToOklab");
      expect(frag).toContain("bayer4x4");
      expect(frag).toContain("snapToOklab90Palette");
      expect(frag).toContain("uChromaBoost");

      // Clamp pixelSize strictly into [1, 6].
      pipeline.setPixelSize(0);
      expect(pipeline.getTelemetry().pixelSize).toBe(1);
      expect(pipeline.renderTarget!.width).toBe(1280);
      pipeline.setPixelSize(12);
      expect(pipeline.getTelemetry().pixelSize).toBe(6);
      expect(pipeline.renderTarget!.width).toBe(Math.round(1280 / 6));
      expect(pipeline.renderTarget!.height).toBe(Math.round(720 / 6));

      // Mutate options & clamp chromaBoost into [0.7, 1.9].
      pipeline.setOptions({ outline: false, dither: false, rawColor: true, chromaBoost: 3.5 });
      expect(pipeline.postMaterial.uniforms.uOutlineEnabled!.value).toBe(0);
      expect(pipeline.postMaterial.uniforms.uDitherEnabled!.value).toBe(0);
      expect(pipeline.postMaterial.uniforms.uRawColor!.value).toBe(1);
      expect(pipeline.postMaterial.uniforms.uChromaBoost!.value).toBe(1.9);
      pipeline.setOptions({ chromaBoost: 0.2 });
      expect(pipeline.postMaterial.uniforms.uChromaBoost!.value).toBe(0.7);

      // Render pass executes scene into low-res target, then fullscreen post quad to screen.
      pipeline.render(1 / 60);
      expect(renderHistory).toHaveLength(2);
      expect(renderHistory[0]!.scene).toBe(scene);
      expect(renderHistory[0]!.target).toBe(pipeline.renderTarget);
      expect(renderHistory[1]!.scene).toBe(pipeline.postScene);
      expect(renderHistory[1]!.target).toBeNull();

      // Resize updates low-res dimensions.
      pipeline.setPixelSize(2);
      pipeline.resize(800, 600, 2);
      expect(pipeline.getTelemetry().lowResWidth).toBe(400);
      expect(pipeline.getTelemetry().lowResHeight).toBe(300);

      // Mobile tier defaults pixelSize to 1.
      const mobilePipeline = createPixelDioramaPipeline(renderer, scene, camera, {
        tier: "mobile-portrait",
        width: 390,
        height: 844,
      });
      expect(mobilePipeline.getTelemetry().pixelSize).toBe(1);
      mobilePipeline.dispose();

      // Dispose is clean and idempotent.
      const rtDisposeSpy = vi.spyOn(pipeline.renderTarget!, "dispose");
      const palDisposeSpy = vi.spyOn(pipeline.paletteTexture, "dispose");
      pipeline.dispose();
      pipeline.dispose();
      expect(rtDisposeSpy).toHaveBeenCalledTimes(1);
      expect(palDisposeSpy).toHaveBeenCalledTimes(1);
      expect(pipeline.renderTarget).toBeNull();
      expect(pipeline.getTelemetry().postProcessActive).toBe(false);
    });

    it("falls back cleanly to direct rendering on headless/mock WebGL without crashing", () => {
      const { renderer, renderHistory } = createMockWebGL2Renderer({ hasContext: false });
      const scene = new THREE.Scene();
      const camera = new THREE.OrthographicCamera(-10, 10, 10, -10, 0.1, 100);

      const pipeline = createPixelDioramaPipeline(renderer, scene, camera);
      expect(pipeline.renderTarget).toBeNull();
      expect(pipeline.getTelemetry().postProcessActive).toBe(false);
      expect(pipeline.getTelemetry().fallbackReason).toBe("webgl-context-unavailable");

      pipeline.render(1 / 60);
      expect(renderHistory).toHaveLength(1);
      expect(renderHistory[0]!.scene).toBe(scene);
      expect(renderHistory[0]!.target).toBeNull();
      pipeline.dispose();

      // Minimal bare-bones headless renderer mock (missing getContext/getSize/setRenderTarget) never crashes.
      const bareRender = vi.fn();
      const barePipeline = createPixelDioramaPipeline(
        { render: bareRender } as unknown as THREE.WebGLRenderer,
        scene,
        camera,
      );
      expect(barePipeline.getTelemetry().postProcessActive).toBe(false);
      expect(barePipeline.getTelemetry().fallbackReason).toBe("incomplete-renderer");
      barePipeline.render(1 / 60);
      expect(bareRender).toHaveBeenCalledTimes(1);
      barePipeline.dispose();

      // Also gracefully recovers if mid-frame RT rendering throws.
      const throwing = createMockWebGL2Renderer({ throwOnRenderTarget: true });
      const p2 = createPixelDioramaPipeline(throwing.renderer, scene, camera);
      expect(p2.getTelemetry().postProcessActive).toBe(true);
      p2.render(1 / 60);
      expect(p2.getTelemetry().postProcessActive).toBe(false);
      expect(p2.getTelemetry().fallbackReason).toBe("simulated-rt-failure");
      expect(throwing.renderHistory[throwing.renderHistory.length - 1]!.target).toBeNull();
      p2.dispose();
    });
  });

  describe("createCutawayController", () => {
    it("smoothly fades camera-occluding walls with transparent/depthWrite toggling and lifts stands in lift mode", () => {
      const camera = new THREE.PerspectiveCamera(45, 16 / 9, 0.1, 200);
      camera.position.set(0, 8, 20);
      camera.lookAt(0, 0, 0);

      const fadeMat = new THREE.MeshStandardMaterial({ color: 0xccaa88, opacity: 1, transparent: false, depthWrite: true });
      const fadeGeo = new THREE.BoxGeometry(8, 4, 0.4);
      const southWall = new THREE.Mesh(fadeGeo, fadeMat);
      southWall.position.set(0, 2, 6);

      const liftStand = new THREE.Group();
      liftStand.position.set(0, 1.5, 8);

      const cutaway = createCutawayController(camera, { lerpSpeed: 20 });
      cutaway.register(southWall, { outwardNormal: [0, 0, 1], mode: "fade", minOpacity: 0.12, dotThreshold: 0.2 });
      cutaway.register(liftStand, { outwardNormal: [0, 0, 1], mode: "lift", liftHeight: 5.0, dotThreshold: 0.2 });

      // Camera on +Z side faces outwardNormal [0, 0, 1] -> both fade and lift activate.
      for (let i = 0; i < 30; i++) {
        cutaway.update(0.05, [0, 0, 0]);
      }
      expect(cutaway.getCutAwayCount()).toBe(2);
      expect(fadeMat.transparent).toBe(true);
      expect(fadeMat.depthWrite).toBe(false);
      expect(fadeMat.opacity).toBeCloseTo(0.12, 2);
      expect(liftStand.position.y).toBeCloseTo(6.5, 2);

      // Orbit camera to -Z side -> walls restore to solid (transparent=false, depthWrite=true, origY).
      camera.position.set(0, 8, -20);
      camera.lookAt(0, 0, 0);
      for (let i = 0; i < 40; i++) {
        cutaway.update(0.05, [0, 0, 0]);
      }
      expect(cutaway.getCutAwayCount()).toBe(0);
      expect(fadeMat.transparent).toBe(false);
      expect(fadeMat.depthWrite).toBe(true);
      expect(fadeMat.opacity).toBeCloseTo(1.0, 3);
      expect(liftStand.position.y).toBeCloseTo(1.5, 3);

      // Trigger cutaway again and verify reset() & dispose() restore cleanly.
      camera.position.set(0, 8, 20);
      cutaway.update(0.1, [0, 0, 0]);
      expect(cutaway.getCutAwayCount()).toBe(2);
      cutaway.reset();
      expect(cutaway.getCutAwayCount()).toBe(0);
      expect(fadeMat.transparent).toBe(false);
      expect(fadeMat.depthWrite).toBe(true);
      expect(liftStand.position.y).toBe(1.5);

      cutaway.update(0.1, [0, 0, 0]);
      cutaway.dispose();
      expect(fadeMat.transparent).toBe(false);
      expect(fadeMat.depthWrite).toBe(true);
      expect(liftStand.position.y).toBe(1.5);

      fadeGeo.dispose();
      fadeMat.dispose();
    });
  });

  describe("createMirrorWaterSurface", () => {
    it("manages the 16-slot ContactBus ripple ring buffer, expiration, tier fallback, and disposal", () => {
      const scene = new THREE.Scene();
      const bus = new ContactBus();
      const { renderer } = createMockWebGL2Renderer();

      const water = createMirrorWaterSurface(scene, {
        renderer,
        tier: "high-desktop",
        bus,
        width: 120,
        length: 120,
      });

      expect(water.isPlanarActive()).toBe(true);
      expect(water.reflector).not.toBeNull();
      expect(water.getReflectionResolution()).toBe(1024);
      expect(water.getActiveRippleCount()).toBe(0);

      // Emit all 4 supported ContactBus event kinds -> each spawns a ripple.
      const emitEv = (kind: "land" | "ground_carve" | "boost_ignite" | "hazard_hit", x: number, z: number) => {
        bus.emit({
          kind,
          tick: 1,
          position: [x, 0, z],
          normal: [0, 1, 0],
          velocity: [0, -2, 0],
          speed: 5,
          surface: "water",
          intensity: 0.75,
        });
      };

      emitEv("land", 2, 3);
      emitEv("ground_carve", 4, 5);
      emitEv("boost_ignite", -3, 1);
      emitEv("hazard_hit", 0, -4);
      expect(water.getActiveRippleCount()).toBe(4);
      const refGeom = (water.reflector!.material as THREE.ShaderMaterial).uniforms.uRippleGeom!.value as THREE.Vector4[];
      expect(refGeom[0]!.x).toBe(2);
      expect(refGeom[0]!.y).toBe(3);

      // Ring buffer strictly caps at MAX_MIRROR_WATER_RIPPLES (16) when flooded.
      for (let i = 0; i < 20; i++) {
        water.update(i * 0.05);
        water.addRipple(i, -i, { radius: 4, strength: 0.8, duration: 1.5 });
      }
      expect(water.getActiveRippleCount()).toBe(MAX_MIRROR_WATER_RIPPLES);

      // Advance time past all ripple durations -> all expire cleanly.
      water.update(10.0);
      expect(water.getActiveRippleCount()).toBe(0);

      // Tier downgrade drops Reflector and activates IBL/Fresnel fallback cleanly.
      water.setTier("balanced-laptop");
      expect(water.isPlanarActive()).toBe(true);
      expect(water.getReflectionResolution()).toBe(512);

      water.setTier("mobile-portrait");
      expect(water.isPlanarActive()).toBe(false);
      expect(water.reflector).toBeNull();
      expect(water.fallbackMesh.visible).toBe(true);

      // Dispose unsubscribes ContactBus and removes surface from scene.
      water.dispose();
      water.dispose();
      expect(scene.children).not.toContain(water.group);
      emitEv("land", 9, 9);
      expect(water.getActiveRippleCount()).toBe(0);

      // Headless renderer without WebGL context falls back cleanly to IBL/Fresnel.
      const headless = createMockWebGL2Renderer({ hasContext: false });
      const headlessWater = createMirrorWaterSurface(scene, { renderer: headless.renderer, tier: "high-desktop" });
      expect(headlessWater.isPlanarActive()).toBe(false);
      expect(headlessWater.fallbackMesh.visible).toBe(true);
      headlessWater.dispose();
    });
  });

  describe("createStylizedCelMaterial comic halftone shadows", () => {
    it("leaves default cel material unchanged and injects halftone shadow code + distinct cache key when enabled", () => {
      const compileMat = (mat: THREE.MeshToonMaterial) => {
        const shader = {
          uniforms: {},
          vertexShader: THREE.ShaderLib.toon.vertexShader,
          fragmentShader: THREE.ShaderLib.toon.fragmentShader,
        } as THREE.WebGLProgramParametersWithUniforms;
        mat.onBeforeCompile(shader, {} as THREE.WebGLRenderer);
        return shader;
      };

      const defaultMat = createStylizedCelMaterial({ color: 0xff8844 });
      const defaultShader = compileMat(defaultMat);
      expect(defaultMat.customProgramCacheKey()).toBe("pressmake-stylized-cel-v1-mode-0");
      expect(defaultMat.celUniforms.uHalftoneStrength.value).toBe(0);
      expect(defaultShader.fragmentShader).not.toContain("uHalftoneStrength");
      expect(defaultShader.fragmentShader).not.toContain("uHalftoneScale");

      const halftoneMat = createStylizedCelMaterial({
        color: 0xff8844,
        halftoneShadows: { scale: 8, intensity: 0.42 },
      });
      const halftoneShader = compileMat(halftoneMat);
      expect(halftoneMat.customProgramCacheKey()).toBe("pressmake-stylized-cel-v1-mode-0-halftone");
      expect(halftoneMat.customProgramCacheKey()).not.toBe(defaultMat.customProgramCacheKey());
      expect(halftoneMat.celUniforms.uHalftoneStrength.value).toBeCloseTo(0.42, 4);
      expect(halftoneMat.celUniforms.uHalftoneScale.value).toBeCloseTo(8, 4);
      expect(halftoneShader.fragmentShader).toContain("uniform float uHalftoneStrength;");
      expect(halftoneShader.fragmentShader).toContain("uniform float uHalftoneScale;");
      expect(halftoneShader.fragmentShader).toContain("float halftoneShadowMask = 1.0 - bandMid;");

      const boolHalftoneMat = createStylizedCelMaterial({ color: 0x44aaff, halftoneShadows: true });
      expect(boolHalftoneMat.celUniforms.uHalftoneStrength.value).toBeGreaterThan(0);
      expect(boolHalftoneMat.customProgramCacheKey()).toContain("-halftone");

      defaultMat.dispose();
      halftoneMat.dispose();
      boolHalftoneMat.dispose();
    });
  });

  describe("createComicOnomatopoeiaSystem", () => {
    it("pools custom 4-vertex BufferGeometry quads, responds to ContactBus, respects reducedMotion, and disposes cleanly", () => {
      const scene = new THREE.Scene();
      const bus = new ContactBus();
      const camera = new THREE.PerspectiveCamera(50, 16 / 9, 0.1, 100);
      camera.position.set(0, 5, 12);
      camera.lookAt(0, 1, 0);

      const popups = createComicOnomatopoeiaSystem(scene, bus, {
        maxPopups: 4,
        defaultDuration: 0.6,
        defaultScale: 1.5,
      });

      // Zero primitive geometry spam: custom 4-vertex BufferGeometry quad!
      expect(popups.poolMeshes).toHaveLength(4);
      for (const mesh of popups.poolMeshes) {
        expect(mesh.geometry.type).toBe("BufferGeometry");
        expect(mesh.geometry.getAttribute("position").count).toBe(4);
      }

      // ContactBus triggers expected comic bursts.
      const emitContact = (kind: "boost_ignite" | "hazard_hit" | "objective_hit", intensity = 0.7) => {
        bus.emit({
          kind,
          tick: 1,
          position: [0, 1, 0],
          normal: [0, 1, 0],
          velocity: [0, 0, -5],
          speed: 5,
          surface: "asphalt",
          intensity,
        });
      };

      emitContact("boost_ignite");
      emitContact("hazard_hit", 0.95);
      emitContact("objective_hit");
      expect(popups.getActiveCount()).toBe(3);

      const spawnedTexts = popups.poolMeshes
        .filter((m) => m.visible)
        .map((m) => String(m.userData.comicText));
      expect(spawnedTexts.some((t) => t === "WHOOSH!" || t === "BOOST!")).toBe(true);
      expect(spawnedTexts).toContain("KA-BOOM!");
      expect(spawnedTexts.some((t) => t === "NICE!" || t === "ZAP!")).toBe(true);

      // Pooling recycles oldest slots cleanly when spawning past maxPopups.
      popups.spawn("ZAP!", [1, 2, 0]);
      popups.spawn("POW!", [2, 2, 0]);
      popups.spawn("DRIFT!", [3, 2, 0]);
      expect(popups.getActiveCount()).toBe(4);

      // Update billboards toward camera & expires after duration.
      popups.update(0.1, camera);
      const activeMesh = popups.poolMeshes.find((m) => m.visible)!;
      expect(activeMesh.scale.x).toBeGreaterThan(1.5); // elastic pop-in overshoot when reducedMotion=false
      for (let i = 0; i < 10; i++) popups.update(0.1, camera);
      expect(popups.getActiveCount()).toBe(0);

      // Reduced motion suppresses overshoot and comic tilt.
      popups.setReducedMotion(true);
      expect(popups.isReducedMotion()).toBe(true);
      popups.spawn("WHAM!", [0, 1, 0], { scale: 1.5, duration: 0.6, tilt: 0.35 });
      popups.update(0.08, camera);
      const calmMesh = popups.poolMeshes.find((m) => m.visible)!;
      expect(calmMesh.scale.x).toBeLessThanOrEqual(1.5001);
      expect(calmMesh.quaternion.equals(camera.quaternion)).toBe(true);

      // Dispose unsubscribes bus and removes group cleanly.
      popups.dispose();
      popups.dispose();
      expect(scene.children).not.toContain(popups.group);
      emitContact("boost_ignite");
      expect(popups.getActiveCount()).toBe(0);
    });
  });

  describe('createWorldPresentation({ look: "pixel-diorama-3d" })', () => {
    it("delegates rendering to createPixelDioramaPipeline, exposes pixelDiorama handle, publishes lookPreset telemetry, and restores state on dispose", async () => {
      const { renderer, renderHistory } = createMockWebGL2Renderer({ width: 1024, height: 576 });
      renderer.toneMapping = THREE.LinearToneMapping;
      renderer.toneMappingExposure = 0.77;
      renderer.outputColorSpace = THREE.LinearSRGBColorSpace;

      const scene = new THREE.Scene();
      const camera = new THREE.PerspectiveCamera(40, 1024 / 576, 0.5, 300);

      const world = createWorldPresentation(renderer, scene, camera, {
        look: "pixel-diorama-3d",
        width: 1024,
        height: 576,
        pixelDiorama: { pixelSize: 3, chromaBoost: 1.35 },
      });
      await world.ready;

      expect(world.look).toBe("pixel-diorama-3d");
      expect(world.pixelDiorama).not.toBeNull();
      expect(world.post.composer).toBeNull();
      expect(getActiveSceneProbe()?.look).toBe("pixel-diorama-3d");

      const tel = world.getTelemetry();
      expect(tel.lookPreset).toBe("pixel-diorama-3d");
      expect(tel.preset).toBe("pixel-diorama-3d");
      expect(tel.postProcessActive).toBe(true);
      expect(tel.pixelDiorama).not.toBeNull();
      expect(tel.pixelDiorama!.pixelSize).toBe(3);
      expect(tel.pixelDiorama!.chromaBoost).toBeCloseTo(1.35, 4);
      expect(tel.pixelDiorama!.paletteSize).toBe(90);

      // Render delegates directly to pixelDiorama low-res RT + fullscreen post-pass.
      world.render(1 / 60);
      expect(renderHistory).toHaveLength(2);
      expect(renderHistory[0]!.target).toBe(world.pixelDiorama!.renderTarget);
      expect(renderHistory[1]!.scene).toBe(world.pixelDiorama!.postScene);
      expect(renderHistory[1]!.target).toBeNull();

      // Resize forwards to pixelDiorama.
      world.resize(600, 300, 1);
      expect(world.pixelDiorama!.getTelemetry().lowResWidth).toBe(200);
      expect(world.pixelDiorama!.getTelemetry().lowResHeight).toBe(100);

      // Dispose cleanly restores previous renderer settings and detaches probe.
      world.dispose();
      expect(getActiveSceneProbe()).toBeNull();
      expect(renderer.toneMapping).toBe(THREE.LinearToneMapping);
      expect(renderer.toneMappingExposure).toBeCloseTo(0.77, 5);
      expect(renderer.outputColorSpace).toBe(THREE.LinearSRGBColorSpace);

      // Non-diorama looks leave pixelDiorama null while still publishing lookPreset telemetry.
      const celWorld = createWorldPresentation(renderer, scene, camera, {
        look: "stylized-cel",
        tier: "low-capability",
        enableShadows: false,
      });
      await celWorld.ready;
      expect(celWorld.pixelDiorama).toBeNull();
      expect(celWorld.getTelemetry().lookPreset).toBe("stylized-cel");
      expect(celWorld.getTelemetry().pixelDiorama).toBeNull();
      celWorld.dispose();
    });
  });
});
