import { readdirSync, readFileSync } from "node:fs";
import * as THREE from "three";
import { describe, expect, it, vi } from "vitest";
import {
  ContactBus,
  attachSmoothOutline,
  computeSmoothNormalsAttribute,
  createCinemaPostPipeline,
  createMergedCelSmoke,
  createPlanarWetRoad,
  createStudioIblEnvironment,
  createStylizedCelMaterial,
  createUnboundGraffitiVfx,
  getCelLightingController,
  type RenderCapabilityTier,
} from "./index.js";

function createMockWebGL2Renderer(opts?: {
  hasFloatFbo?: boolean;
  maxSamples?: number;
  width?: number;
  height?: number;
  dpr?: number;
  sampleCounts?: number[];
  incompleteSamples?: number[];
}) {
  let width = opts?.width ?? 1280;
  let height = opts?.height ?? 720;
  let pixelRatio = opts?.dpr ?? 1;
  let currentRt: THREE.WebGLRenderTarget | null = null;
  const renderCalls = vi.fn();
  let boundSamples = 0;
  const canvas = new EventTarget();
  const gl = {
    RGBA16F: 0x881a, RGBA: 0x1908, HALF_FLOAT: 0x140b, SAMPLES: 0x80a9, MAX_SAMPLES: 0x8d57,
    FRAMEBUFFER: 0x8d40, READ_FRAMEBUFFER: 0x8ca8, DRAW_FRAMEBUFFER: 0x8ca9,
    DRAW_FRAMEBUFFER_BINDING: 0x8ca6, READ_FRAMEBUFFER_BINDING: 0x8caa,
    FRAMEBUFFER_COMPLETE: 0x8cd5, RENDERBUFFER: 0x8d41, RENDERBUFFER_BINDING: 0x8ca7,
    TEXTURE_2D: 0x0de1, TEXTURE_BINDING_2D: 0x8069, COLOR_ATTACHMENT0: 0x8ce0, DEPTH_ATTACHMENT: 0x8d00,
    DEPTH_COMPONENT24: 0x81a6,
    getExtension: (name: string) => opts?.hasFloatFbo === false || name !== "EXT_color_buffer_float" ? null : {},
    getParameter: vi.fn((key: number) => key === 0x8d57 ? opts?.maxSamples ?? 4 : null),
    getInternalformatParameter: vi.fn(() => Int32Array.from(opts?.sampleCounts ?? [4, 2])),
    createFramebuffer: () => ({}), createRenderbuffer: () => ({}), createTexture: () => ({}),
    bindFramebuffer: vi.fn(() => { boundSamples = 0; }),
    bindRenderbuffer: vi.fn(), bindTexture: vi.fn(), texImage2D: vi.fn(),
    framebufferRenderbuffer: vi.fn(), framebufferTexture2D: vi.fn(),
    renderbufferStorage: vi.fn(),
    renderbufferStorageMultisample: vi.fn((_target: number, samples: number) => { boundSamples = samples; }),
    checkFramebufferStatus: vi.fn(() => opts?.incompleteSamples?.includes(boundSamples) ? 0x8cd6 : 0x8cd5),
    deleteFramebuffer: vi.fn(), deleteRenderbuffer: vi.fn(), deleteTexture: vi.fn(),
  };
  const setRenderTarget = vi.fn((rt: THREE.WebGLRenderTarget | null) => { currentRt = rt; });

  const mock = {
    toneMapping: THREE.NoToneMapping,
    toneMappingExposure: 1,
    outputColorSpace: THREE.SRGBColorSpace,
    autoClear: true,
    capabilities: {
      isWebGL2: true,
      maxSamples: opts?.maxSamples ?? 4,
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

  return { renderer: mock as unknown as THREE.WebGLRenderer, renderCalls, canvas, gl, setRenderTarget };
}

describe("Web 3D rendering primitives (@pressmake/three-runtime)", () => {
  describe("computeSmoothNormalsAttribute & attachSmoothOutline", () => {
    it("averages split corner normals on hard-edged geometry without mutating original shading normals", () => {
      const box = new THREE.BoxGeometry(2, 2, 2);
      const origNormalAttr = box.getAttribute("normal");
      const origNormalsSnapshot = Array.from(origNormalAttr.array);

      const smoothAttr = computeSmoothNormalsAttribute(box);
      expect(smoothAttr).not.toBeNull();
      expect(box.getAttribute("aSmoothNormal")).toBe(smoothAttr);

      // Original shading normals must remain 100% untouched
      expect(Array.from(box.getAttribute("normal").array)).toEqual(origNormalsSnapshot);

      // All 3 split vertices sitting at (+1, +1, +1) must share identical normalized diagonal normal
      const pos = box.getAttribute("position");
      const cornerNormals: THREE.Vector3[] = [];
      for (let i = 0; i < pos.count; i++) {
        if (
          Math.abs(pos.getX(i) - 1) < 1e-4 &&
          Math.abs(pos.getY(i) - 1) < 1e-4 &&
          Math.abs(pos.getZ(i) - 1) < 1e-4
        ) {
          cornerNormals.push(
            new THREE.Vector3(smoothAttr!.getX(i), smoothAttr!.getY(i), smoothAttr!.getZ(i)),
          );
        }
      }
      expect(cornerNormals).toHaveLength(3);
      const expected = 1 / Math.sqrt(3);
      for (const n of cornerNormals) {
        expect(n.x).toBeCloseTo(expected, 5);
        expect(n.y).toBeCloseTo(expected, 5);
        expect(n.z).toBeCloseTo(expected, 5);
      }
      box.dispose();
    });

    it("zero-copy aliases pre-baked glTF _SMOOTH_NORMAL without mutating normal", () => {
      const geo = new THREE.BoxGeometry(1, 1, 1);
      const baked = new THREE.BufferAttribute(new Float32Array(geo.getAttribute("position").count * 3).fill(0.5), 3);
      geo.setAttribute("_SMOOTH_NORMAL", baked);

      const out = computeSmoothNormalsAttribute(geo);
      expect(out).toBe(baked);
      expect(geo.getAttribute("aSmoothNormal")).toBe(baked);
      geo.dispose();
    });

    it("attaches and cleanly disposes outlines for static, transparent-filtered, instanced, and rigged SkinnedMesh hierarchies", () => {
      const root = new THREE.Group();

      // Static opaque mesh
      const staticGeo = new THREE.BoxGeometry(1, 1, 1);
      const staticMat = new THREE.MeshStandardMaterial({ color: 0xcc3322 });
      const staticMesh = new THREE.Mesh(staticGeo, staticMat);
      staticMesh.name = "HeroBody";
      root.add(staticMesh);

      // Transparent windshield (should be skipped by default)
      const glassGeo = new THREE.PlaneGeometry(1, 1);
      const glassMat = new THREE.MeshStandardMaterial({ transparent: true, opacity: 0.4 });
      const glassMesh = new THREE.Mesh(glassGeo, glassMat);
      glassMesh.name = "Windshield";
      root.add(glassMesh);

      // Rigged SkinnedMesh with bones + morph targets
      const skinnedGeo = new THREE.CylinderGeometry(0.3, 0.3, 2, 8, 2);
      const vertCount = skinnedGeo.getAttribute("position").count;
      const skinIndices = new Uint16Array(vertCount * 4);
      const skinWeights = new Float32Array(vertCount * 4);
      for (let i = 0; i < vertCount; i++) {
        skinIndices[i * 4] = 0;
        skinWeights[i * 4] = 1;
      }
      skinnedGeo.setAttribute("skinIndex", new THREE.Uint16BufferAttribute(skinIndices, 4));
      skinnedGeo.setAttribute("skinWeight", new THREE.Float32BufferAttribute(skinWeights, 4));
      skinnedGeo.morphAttributes.position = [
        new THREE.Float32BufferAttribute(new Float32Array(vertCount * 3), 3),
      ];

      const rootBone = new THREE.Bone();
      const childBone = new THREE.Bone();
      childBone.position.set(0, 1, 0);
      rootBone.add(childBone);
      const skeleton = new THREE.Skeleton([rootBone, childBone]);

      const skinnedMesh = new THREE.SkinnedMesh(skinnedGeo, new THREE.MeshStandardMaterial());
      skinnedMesh.name = "RiggedCharacter";
      skinnedMesh.add(rootBone);
      skinnedMesh.bind(skeleton);
      skinnedMesh.morphTargetInfluences = [0.25];
      skinnedMesh.morphTargetDictionary = { smile: 0 };
      root.add(skinnedMesh);

      // InstancedMesh
      const instGeo = new THREE.BoxGeometry(0.5, 0.5, 0.5);
      const instMesh = new THREE.InstancedMesh(instGeo, new THREE.MeshStandardMaterial(), 4);
      instMesh.name = "FencePosts";
      root.add(instMesh);

      const handle = attachSmoothOutline(root, {
        thickness: 1.35,
        color: "#141126",
        maxDistance: 240,
      });

      expect(handle.outlines).toHaveLength(3); // static + skinned + instanced (glass skipped)
      expect(glassMesh.children).toHaveLength(0);
      expect(handle.material.side).toBe(THREE.BackSide);
      expect(handle.material.vertexShader).toContain("#include <skinning_pars_vertex>");
      expect(handle.material.vertexShader).toContain("#include <skinbase_vertex>");
      expect(handle.material.vertexShader).toContain("#include <skinnormal_vertex>");
      expect(handle.material.vertexShader).toContain("#include <skinning_vertex>");
      expect(handle.material.vertexShader).toContain("#include <morphtarget_vertex>");

      // Verify SkinnedMesh outline shares the exact live skeleton & morph influences
      const skinnedOutline = skinnedMesh.children.find(
        (c) => (c as THREE.SkinnedMesh).isSkinnedMesh,
      ) as THREE.SkinnedMesh | undefined;
      expect(skinnedOutline).toBeDefined();
      expect(skinnedOutline!.skeleton).toBe(skeleton);
      expect(skinnedOutline!.morphTargetInfluences).toBe(skinnedMesh.morphTargetInfluences);
      expect(skinnedGeo.getAttribute("aSmoothNormal")).toBeDefined();

      // Verify InstancedMesh outline shares instanceMatrix
      const instOutline = instMesh.children.find(
        (c) => (c as THREE.InstancedMesh).isInstancedMesh,
      ) as THREE.InstancedMesh | undefined;
      expect(instOutline).toBeDefined();
      expect(instOutline!.instanceMatrix).toBe(instMesh.instanceMatrix);

      // Live uniform mutators
      handle.setThickness(2.0);
      handle.setColor("#221b3a");
      handle.setMaxDistance(180);
      handle.setVisible(false);
      expect((handle.material.uniforms.uThickness as THREE.IUniform<number>).value).toBe(2.0);
      expect((handle.material.uniforms.uMaxDistance as THREE.IUniform<number>).value).toBe(180);
      expect(handle.outlines.every((o) => !o.visible)).toBe(true);

      // Clean dispose detaches all outlines without destroying source meshes
      const staticDisposeSpy = vi.spyOn(staticGeo, "dispose");
      const skeletonDisposeSpy = vi.spyOn(skeleton, "dispose");
      handle.dispose();
      handle.dispose(); // idempotent
      expect(handle.outlines).toHaveLength(0);
      expect(staticMesh.children).toHaveLength(0);
      expect(skinnedMesh.children.filter((c) => c.userData.__pressmakeOutline)).toHaveLength(0);
      expect(staticDisposeSpy).not.toHaveBeenCalled();
      expect(skeletonDisposeSpy).not.toHaveBeenCalled();

      staticGeo.dispose();
      staticMat.dispose();
      glassGeo.dispose();
      glassMat.dispose();
      skinnedGeo.dispose();
      skeleton.dispose();
      instGeo.dispose();
      instMesh.dispose();
    });
  });

  describe("createStylizedCelMaterial", () => {
    it("configures 3-step sunlit cel shader with luminous shadows and scene-scoped sun updates", () => {
      const sceneA = new THREE.Scene();
      const sceneB = new THREE.Scene();

      const matA1 = createStylizedCelMaterial({ color: "#e84a36", scene: sceneA, animeStreak: 0.4 });
      const matA2 = createStylizedCelMaterial({ color: "#f6c982", scene: sceneA });
      const matB = createStylizedCelMaterial({ color: "#2b9eb3", scene: sceneB });

      // Default shadow tint must be luminous colored shadow, never muddy pure black
      const sh = matA1.celUniforms.uShadowTint.value;
      expect(sh.r + sh.g + sh.b).toBeGreaterThan(0.15);

      // Scene-scoped update propagates across sceneA materials without touching sceneB
      matA1.updateSunLight([0, 1, 0], "#ffdf99", "#4f3a7c");
      expect(matA2.celUniforms.uSunDirWorld.value.y).toBeCloseTo(1, 5);
      expect(matA2.celUniforms.uShadowTint.value.getHexString()).toBe(new THREE.Color("#4f3a7c").getHexString());
      expect(matB.celUniforms.uSunDirWorld.value.y).not.toBeCloseTo(1, 3);
      expect(getCelLightingController(sceneA)).toBe(matA1.lightingController);

      // Verify onBeforeCompile injects cel shader chunks cleanly
      const fakeShader: THREE.WebGLProgramParametersWithUniforms = {
        uniforms: {},
        vertexShader: ["#include <common>", "void main() {", "#include <project_vertex>", "}"].join("\n"),
        fragmentShader: [
          "#include <common>",
          "#include <lights_toon_pars_fragment>",
          "void main() {",
          "#include <lights_toon_fragment>",
          "#include <fog_fragment>",
          "}",
        ].join("\n"),
      } as unknown as THREE.WebGLProgramParametersWithUniforms;
      matA1.onBeforeCompile(fakeShader, {} as THREE.WebGLRenderer);
      expect(fakeShader.fragmentShader).toContain("RE_Direct_Toon");
      expect(fakeShader.fragmentShader).toContain("uShadowTint");
      expect(fakeShader.fragmentShader).toContain("uRimColor");
      expect(fakeShader.vertexShader).toContain("vCelWorldNormal");

      matA1.dispose();
      matA2.dispose();
      matB.dispose();
    });
  });

  describe("createCinemaPostPipeline", () => {
    it("downshifts on slow rendering even when simulation uses a fixed 60 Hz step", () => {
      const { renderer } = createMockWebGL2Renderer();
      const pipeline = createCinemaPostPipeline(renderer, new THREE.Scene(), new THREE.PerspectiveCamera(), {
        tier: "high-desktop", frameBudgetMs: 22, downgradeWindowFrames: 10, downgradeCooldownFrames: 10,
      });
      // Isolate the pacing estimator from GPU behavior, which is covered separately.
      vi.spyOn(pipeline.composer!, "render").mockImplementation(() => {});
      let now = 0;
      const clock = vi.spyOn(performance, "now").mockImplementation(() => now);
      try {
        for (let i = 0; i <= 10; i++) {
          now += 40;
          pipeline.render(1 / 60);
        }
        expect(pipeline.getTelemetry().tier).toBe("balanced-laptop");
      } finally {
        clock.mockRestore();
        pipeline.dispose();
      }
    });

    it("scales the visible canvas independently of the scene target and allows an integration to own its output size", () => {
      const { renderer } = createMockWebGL2Renderer({ width: 300, height: 150 });
      const scene = new THREE.Scene();
      const camera = new THREE.PerspectiveCamera();
      const pipeline = createCinemaPostPipeline(renderer, scene, camera, { tier: "mobile-portrait" });
      const output = new THREE.Vector2();
      expect(renderer.getDrawingBufferSize(output).toArray()).toEqual([300, 150]);
      pipeline.resize(390, 560, 2);
      expect(renderer.getDrawingBufferSize(output).toArray()).toEqual([585, 840]);
      expect(pipeline.composer?.readBuffer).toMatchObject({ width: 537, height: 772.5 });
      pipeline.resize(390, 560, 2);
      expect(renderer.setDrawingBufferSize).toHaveBeenCalledTimes(1);
      pipeline.setTier("low-capability");
      expect(renderer.getDrawingBufferSize(output).toArray()).toEqual([273, 392]);
      pipeline.dispose();

      const managed = createCinemaPostPipeline(renderer, scene, camera, {
        tier: "high-desktop", width: 1280, height: 720, manageOutputSize: false,
      });
      managed.resize(1280, 720, 2);
      expect(renderer.getDrawingBufferSize(output).toArray()).toEqual([273, 392]);
      managed.dispose();
    });

    it("does not churn HDR/bloom targets when a layout observer repeats the same effective viewport", () => {
      const { renderer } = createMockWebGL2Renderer({ width: 300, height: 150 });
      const pipeline = createCinemaPostPipeline(renderer, new THREE.Scene(), new THREE.PerspectiveCamera(), {
        preset: "standard-pbr", tier: "mobile-portrait",
      });
      pipeline.resize(390, 560, 2);
      const composer = pipeline.composer!;
      const hdr = vi.spyOn(composer, "setSize");
      const ratio = vi.spyOn(composer, "setPixelRatio");
      const bloom = vi.spyOn(pipeline.bloomPass!, "setSize");
      const backingBefore = composer.readBuffer.width;
      for (let repeat = 0; repeat < 10; repeat++) pipeline.resize(390, 560, repeat % 2 ? 3 : 2);
      expect(hdr).not.toHaveBeenCalled();
      expect(ratio).not.toHaveBeenCalled();
      expect(bloom).not.toHaveBeenCalled();

      pipeline.resize(420, 560, 2);
      expect(hdr).toHaveBeenCalledTimes(1);
      expect(ratio).not.toHaveBeenCalled();
      expect(composer.readBuffer.width).toBeGreaterThan(backingBefore);
      const widthAfterResize = composer.readBuffer.width;
      pipeline.resize(420, 560, 1);
      expect(ratio).toHaveBeenCalledTimes(1);
      expect(composer.readBuffer.width).toBeLessThan(widthAfterResize);
      pipeline.dispose();
    });

    it("keeps standard PBR neutral with restrained bloom and no cel or neon grading pass", () => {
      const { renderer } = createMockWebGL2Renderer();
      const pipeline = createCinemaPostPipeline(renderer, new THREE.Scene(), new THREE.PerspectiveCamera(), {
        preset: "standard-pbr",
        tier: "high-desktop",
      });
      const initialBloom = pipeline.getTelemetry().bloomStrength;
      expect(pipeline.getTelemetry().postProcessActive).toBe(true);
      expect(initialBloom).toBeGreaterThan(0);
      expect(initialBloom).toBeLessThan(0.2);
      expect(pipeline.gradePass).toBeNull();
      expect(pipeline.composer?.passes.at(-1)?.constructor.name).toBe("OutputPass");
      pipeline.setActionIntensity(1);
      expect(pipeline.getTelemetry().bloomStrength).toBe(initialBloom);
      pipeline.dispose();
    });

    it("falls back cleanly to direct renderer.render when WebGL2 float FBOs are unavailable", () => {
      const { renderer, renderCalls } = createMockWebGL2Renderer({ hasFloatFbo: false });
      const scene = new THREE.Scene();
      const camera = new THREE.PerspectiveCamera(60, 16 / 9, 0.1, 200);

      const pipeline = createCinemaPostPipeline(renderer, scene, camera, {
        preset: "stylized-cel",
        tier: "high-desktop",
      });

      const tel = pipeline.getTelemetry();
      expect(tel.postProcessActive).toBe(false);
      expect(tel.bloomStrength).toBe(0);
      expect(tel.fallbackReason).toBe("webgl2-no-float-fbo");

      pipeline.resize(1440, 810, 2);
      pipeline.setActionIntensity(0.8);
      pipeline.setReducedMotion(true);
      pipeline.render(1 / 60);
      expect(renderCalls).toHaveBeenCalledTimes(1);

      pipeline.dispose();
      pipeline.dispose();
    });

    it("unbinds the failed composer before disposing it and restores autoClear before direct rendering", () => {
      const { renderer, renderCalls, setRenderTarget } = createMockWebGL2Renderer();
      const pipeline = createCinemaPostPipeline(renderer, new THREE.Scene(), new THREE.PerspectiveCamera(), { tier: "high-desktop" });
      const target = pipeline.composer!.readBuffer;
      const beforeDispose = vi.fn(() => {
        expect(renderer.getRenderTarget()).toBeNull();
        expect(renderer.autoClear).toBe(true);
      });
      target.addEventListener("dispose", beforeDispose);
      renderCalls.mockImplementationOnce(() => {
        expect(renderer.getRenderTarget()).toBe(target);
        expect(renderer.autoClear).toBe(false);
        throw new Error("injected compositor pass failure");
      });
      renderCalls.mockImplementationOnce(() => {
        expect(renderer.getRenderTarget()).toBeNull();
        expect(renderer.autoClear).toBe(true);
      });
      pipeline.render();
      expect(beforeDispose).toHaveBeenCalledOnce();
      expect(renderCalls).toHaveBeenCalledTimes(2);
      expect(setRenderTarget).toHaveBeenLastCalledWith(null);
      expect(pipeline.getTelemetry()).toMatchObject({
        postProcessActive: false, tier: "low-capability", fallbackReason: "injected compositor pass failure",
      });
      renderer.setRenderTarget(target);
      renderer.autoClear = false;
      pipeline.dispose();
      expect(renderer.getRenderTarget()).toBeNull();
      expect(renderer.autoClear).toBe(false);
    });

    it("clamps MSAA to the complete RGBA16F sample counts and rejects an incomplete base framebuffer", () => {
      const { renderer, gl } = createMockWebGL2Renderer({ maxSamples: 8, sampleCounts: [8, 2, 1], incompleteSamples: [2] });
      const scene = new THREE.Scene();
      const camera = new THREE.PerspectiveCamera();
      const pipeline = createCinemaPostPipeline(renderer, scene, camera, { tier: "high-desktop" });
      expect(gl.getInternalformatParameter).toHaveBeenCalledWith(gl.RENDERBUFFER, gl.RGBA16F, gl.SAMPLES);
      expect(gl.checkFramebufferStatus).toHaveBeenCalledTimes(3);
      expect(pipeline.composer?.renderTarget1.samples).toBe(1);
      pipeline.dispose();

      const broken = createMockWebGL2Renderer({ incompleteSamples: [0] });
      const fallback = createCinemaPostPipeline(broken.renderer, scene, camera, { tier: "high-desktop" });
      expect(fallback.composer).toBeNull();
      expect(fallback.getTelemetry().fallbackReason).toBe("incomplete-hdr-fbo");
      fallback.render();
      expect(broken.renderCalls).toHaveBeenCalledOnce();
      fallback.dispose();
    });

    it("reprobes framebuffer support and rebuilds composer targets on WebGL context restoration", () => {
      const options = { hasFloatFbo: true, sampleCounts: [4, 2] };
      const { renderer, canvas, gl, renderCalls } = createMockWebGL2Renderer(options);
      const pipeline = createCinemaPostPipeline(renderer, new THREE.Scene(), new THREE.PerspectiveCamera(), { tier: "high-desktop" });
      const previous = pipeline.composer!;
      const disposed = vi.fn();
      previous.renderTarget1.addEventListener("dispose", disposed);
      const loss = new Event("webglcontextlost", { cancelable: true });
      canvas.dispatchEvent(loss);
      expect(loss.defaultPrevented).toBe(true);
      expect(disposed).toHaveBeenCalledOnce();
      pipeline.render();
      expect(renderCalls).not.toHaveBeenCalled();

      options.sampleCounts = [2];
      canvas.dispatchEvent(new Event("webglcontextrestored"));
      expect(pipeline.composer).not.toBe(previous);
      expect(pipeline.composer?.renderTarget1.samples).toBe(2);
      expect(gl.getInternalformatParameter).toHaveBeenCalledTimes(2);
      pipeline.dispose();
      canvas.dispatchEvent(new Event("webglcontextlost", { cancelable: true }));
      canvas.dispatchEvent(new Event("webglcontextrestored"));
      expect(gl.getInternalformatParameter).toHaveBeenCalledTimes(2);
      expect(pipeline.composer).toBeNull();
    });

    it("runs half-res bloom, reducedMotion gating, tier switching, and rolling frame-budget auto-downgrade", () => {
      const { renderer, renderCalls } = createMockWebGL2Renderer({
        hasFloatFbo: true,
        maxSamples: 4,
        width: 1280,
        height: 720,
        dpr: 1,
      });
      const scene = new THREE.Scene();
      const camera = new THREE.PerspectiveCamera(60, 16 / 9, 0.1, 200);

      const downgrades: Array<{ next: RenderCapabilityTier; prev: RenderCapabilityTier }> = [];
      const pipeline = createCinemaPostPipeline(renderer, scene, camera, {
        preset: "unbound-neon",
        tier: "high-desktop",
        width: 1280,
        height: 720,
        dpr: 1,
        frameBudgetMs: 22,
        downgradeWindowFrames: 10,
        downgradeCooldownFrames: 10,
        onTierDowngrade: (next, prev) => downgrades.push({ next, prev }),
      });

      expect(renderer.toneMapping).toBe(THREE.ACESFilmicToneMapping);
      expect(pipeline.getTelemetry().postProcessActive).toBe(true);
      expect(pipeline.bloomPass).not.toBeNull();
      // Half-resolution bloom verification (1280x720 -> 640x360)
      expect(pipeline.bloomPass!.resolution.x).toBe(640);
      expect(pipeline.bloomPass!.resolution.y).toBe(360);
      expect(pipeline.bloomPass!.renderTargetBright).toMatchObject({ width: 640, height: 360 });
      expect(pipeline.bloomPass!.renderTargetsHorizontal[0]).toMatchObject({ width: 640, height: 360 });
      pipeline.resize(1000, 600, 1);
      expect(pipeline.bloomPass!.renderTargetBright).toMatchObject({ width: 500, height: 300 });
      expect(pipeline.bloomPass!.renderTargetsVertical[0]).toMatchObject({ width: 500, height: 300 });

      // Action intensity ramps bloom & lens shader, while reducedMotion disables radial blur & CA
      pipeline.setActionIntensity(0.95);
      const highBloom = pipeline.getTelemetry().bloomStrength;
      expect(highBloom).toBeGreaterThan(0.35);
      const lensUniforms = pipeline.gradePass!.uniforms as Record<string, THREE.IUniform<number>>;
      expect(lensUniforms.uBoost!.value).toBeCloseTo(0.95, 4);

      pipeline.setReducedMotion(true);
      expect(lensUniforms.uReducedMotion!.value).toBe(1);
      expect(lensUniforms.uBoost!.value).toBe(0);
      expect(lensUniforms.uSpeedNorm!.value).toBe(0);

      // Sustained over-budget unclamped frames trigger automatic tier downgrade
      for (let i = 0; i < 10; i++) {
        pipeline.recordFrameTimeMs(36);
      }
      expect(pipeline.getTelemetry().tier).toBe("balanced-laptop");
      expect(pipeline.getTelemetry().renderScale).toBe(0.9);
      expect(downgrades).toEqual([{ prev: "high-desktop", next: "balanced-laptop" }]);

      // Low-capability tier disables post-processing cleanly and falls back to direct render
      pipeline.setTier("low-capability");
      expect(pipeline.getTelemetry().postProcessActive).toBe(false);
      expect(pipeline.getTelemetry().bloomStrength).toBe(0);
      expect(pipeline.getTelemetry().renderScale).toBe(0.7);
      renderCalls.mockClear();
      pipeline.render(1 / 60);
      expect(renderCalls).toHaveBeenCalledTimes(1);

      pipeline.dispose();
      expect(pipeline.getTelemetry().postProcessActive).toBe(false);
    });

    it("restores authored tier on unchanged cadence instead of repeatedly shedding quality", () => {
      const { renderer } = createMockWebGL2Renderer({ hasFloatFbo: true, maxSamples: 4, width: 800, height: 450, dpr: 2 });
      const tried = vi.fn();
      const pipeline = createCinemaPostPipeline(renderer, new THREE.Scene(), new THREE.PerspectiveCamera(), {
        preset: "standard-pbr", tier: "high-desktop", width: 800, height: 450, dpr: 2,
        frameBudgetMs: 24, downgradeWindowFrames: 10, downgradeCooldownFrames: 10, onTierDowngrade: tried,
      });
      const sample = (ms: number, count: number) => {
        for (let i = 0; i < count; i++) pipeline.recordFrameTimeMs(ms);
      };
      sample(50, 10);
      expect(pipeline.getTelemetry()).toMatchObject({ tier: "balanced-laptop", adaptiveQuality: "trial-lower-tier" });
      sample(50, 10);
      expect(pipeline.getTelemetry()).toMatchObject({
        tier: "high-desktop", postProcessActive: true, adaptiveQuality: "paused-unchanged-cadence",
      });
      pipeline.resize(800, 450, 2); // repeat notification is not a new environment.
      sample(50, 40);
      expect(tried).toHaveBeenCalledTimes(1);
      sample(16, 10);
      expect(pipeline.getTelemetry().adaptiveQuality).toBe("sampling");
      sample(50, 10);
      expect(tried).toHaveBeenCalledTimes(2);
      sample(21, 10);
      expect(pipeline.getTelemetry()).toMatchObject({ tier: "balanced-laptop", adaptiveQuality: "sampling" });
      pipeline.dispose();
    });

    it("can further lower after a measurable improvement while a workload remains over budget", () => {
      const { renderer } = createMockWebGL2Renderer({ hasFloatFbo: true, maxSamples: 4, width: 800, height: 450, dpr: 1 });
      const pipeline = createCinemaPostPipeline(renderer, new THREE.Scene(), new THREE.PerspectiveCamera(), {
        tier: "high-desktop", width: 800, height: 450, dpr: 1,
        frameBudgetMs: 24, downgradeWindowFrames: 10, downgradeCooldownFrames: 10,
      });
      for (const ms of [50, 37, 20]) for (let i = 0; i < 10; i++) pipeline.recordFrameTimeMs(ms);
      expect(pipeline.getTelemetry()).toMatchObject({
        tier: "mobile-portrait", postProcessActive: true, adaptiveQuality: "sampling",
      });
      pipeline.dispose();
    });

    it("escalates past mobile-portrait to low-capability for GPU-bound balanced-laptop workloads, yet restores balanced-laptop on flat CPU caps", () => {
      const { renderer } = createMockWebGL2Renderer({ hasFloatFbo: true, maxSamples: 4, width: 800, height: 450, dpr: 2 });
      const gpuBound = createCinemaPostPipeline(renderer, new THREE.Scene(), new THREE.PerspectiveCamera(), {
        tier: "balanced-laptop", width: 800, height: 450, dpr: 2,
        frameBudgetMs: 24, downgradeWindowFrames: 10, downgradeCooldownFrames: 10,
      });
      const sample = (p: ReturnType<typeof createCinemaPostPipeline>, ms: number, count: number) => {
        for (let i = 0; i < count; i++) p.recordFrameTimeMs(ms);
      };
      // balanced-laptop -> mobile-portrait (still 50ms because renderScale 0.92 >= 0.90) -> escalates to low-capability -> drops to 18ms.
      sample(gpuBound, 50, 10);
      expect(gpuBound.getTelemetry().tier).toBe("mobile-portrait");
      sample(gpuBound, 51, 10);
      expect(gpuBound.getTelemetry()).toMatchObject({ tier: "low-capability", adaptiveQuality: "trial-lower-tier" });
      sample(gpuBound, 18, 10);
      expect(gpuBound.getTelemetry()).toMatchObject({ tier: "low-capability", adaptiveQuality: "sampling" });
      gpuBound.dispose();

      // Flat display/CPU cap across mobile-portrait and low-capability restores authored balanced-laptop and pauses.
      const cpuCapped = createCinemaPostPipeline(renderer, new THREE.Scene(), new THREE.PerspectiveCamera(), {
        tier: "balanced-laptop", width: 800, height: 450, dpr: 2,
        frameBudgetMs: 24, downgradeWindowFrames: 10, downgradeCooldownFrames: 10,
      });
      sample(cpuCapped, 50, 10);
      sample(cpuCapped, 50, 10);
      expect(cpuCapped.getTelemetry().tier).toBe("low-capability");
      sample(cpuCapped, 50, 10);
      expect(cpuCapped.getTelemetry()).toMatchObject({ tier: "balanced-laptop", adaptiveQuality: "paused-unchanged-cadence" });
      cpuCapped.dispose();
    });

    it("supports opt-in restrained standard-pbr color grading and vignette without altering default neutrality", () => {
      const { renderer } = createMockWebGL2Renderer({ width: 1280, height: 720, dpr: 1 });
      const graded = createCinemaPostPipeline(renderer, new THREE.Scene(), new THREE.PerspectiveCamera(), {
        preset: "standard-pbr",
        tier: "high-desktop",
        width: 1280,
        height: 720,
        dpr: 1,
        standardPbrGrade: { contrast: 1.06, saturation: 1.05, splitTone: 0.3, vignette: 0.16 },
      });
      expect(graded.gradePass).not.toBeNull();
      expect(graded.gradePass!.material.name).toBe("PressMakeStandardPbrGrade");
      expect(graded.composer?.passes.at(-1)?.constructor.name).toBe("OutputPass");
      const u = graded.gradePass!.uniforms as Record<string, THREE.IUniform>;
      expect(u.uContrast!.value).toBeCloseTo(1.06, 5);
      expect(u.uSaturation!.value).toBeCloseTo(1.05, 5);
      expect(u.uSplitTone!.value).toBeCloseTo(0.3, 5);
      expect(u.uVignette!.value).toBeCloseTo(0.16, 5);
      expect((u.uResolution!.value as THREE.Vector2).toArray()).toEqual([1280, 720]);

      graded.resize(390, 844, 2);
      expect((u.uResolution!.value as THREE.Vector2).toArray()).toEqual([780, 1688]);
      graded.dispose();

      // Extreme values are clamped to keep PBR assets restrained and faithful
      const clamped = createCinemaPostPipeline(renderer, new THREE.Scene(), new THREE.PerspectiveCamera(), {
        preset: "standard-pbr",
        tier: "high-desktop",
        standardPbrGrade: { contrast: 5, saturation: 0.1, splitTone: 9, vignette: 2 },
      });
      const cu = clamped.gradePass!.uniforms as Record<string, THREE.IUniform>;
      expect(cu.uContrast!.value).toBe(1.25);
      expect(cu.uSaturation!.value).toBe(0.8);
      expect(cu.uSplitTone!.value).toBe(1);
      expect(cu.uVignette!.value).toBe(0.5);
      clamped.dispose();
    });

    it("attaches FXAAShader anti-aliasing fallback when msaa === 0 and syncs resolution uniform on resize", () => {
      const { renderer } = createMockWebGL2Renderer({ maxSamples: 0, sampleCounts: [], width: 1000, height: 500, dpr: 1 });
      const pipeline = createCinemaPostPipeline(renderer, new THREE.Scene(), new THREE.PerspectiveCamera(), {
        preset: "stylized-cel",
        tier: "balanced-laptop",
        width: 1000,
        height: 500,
        dpr: 1,
      });
      expect(pipeline.getTelemetry()).toMatchObject({ postProcessActive: true, msaaSamples: 0, aaFallback: "fxaa" });
      expect(pipeline.composer?.renderTarget1.samples).toBe(0);
      expect(pipeline.aaPass).not.toBeNull();
      expect(pipeline.composer?.passes.at(-2)).toBe(pipeline.outputPass);
      expect(pipeline.composer?.passes.at(-1)).toBe(pipeline.aaPass);

      // balanced-laptop renderScale=0.9 => 900x450 at dpr=1
      const res = (pipeline.aaPass!.uniforms as Record<string, THREE.IUniform>).resolution!.value as THREE.Vector2;
      expect(res.x).toBeCloseTo(1 / 900, 6);
      expect(res.y).toBeCloseTo(1 / 450, 6);

      // resize updates effective physical resolution (maxDpr for balanced-laptop is 1.5)
      pipeline.resize(800, 600, 2);
      const scaledW = Math.floor(800 * 0.9);
      const scaledH = Math.floor(600 * 0.9);
      expect(res.x).toBeCloseTo(1 / (scaledW * 1.5), 6);
      expect(res.y).toBeCloseTo(1 / (scaledH * 1.5), 6);
      pipeline.render(1 / 60);
      pipeline.dispose();
      expect(pipeline.aaPass).toBeNull();

      // Tier transition from MSAA=4 to MSAA=0 automatically enables FXAA fallback
      const fourOnly = createMockWebGL2Renderer({ maxSamples: 4, sampleCounts: [4], width: 1000, height: 500, dpr: 1 });
      const switched = createCinemaPostPipeline(fourOnly.renderer, new THREE.Scene(), new THREE.PerspectiveCamera(), {
        preset: "standard-pbr",
        tier: "high-desktop",
        width: 1000,
        height: 500,
        dpr: 1,
      });
      expect(switched.aaPass).toBeNull();
      expect(switched.getTelemetry()).toMatchObject({ msaaSamples: 4, aaFallback: "none" });
      switched.setTier("balanced-laptop");
      expect(switched.aaPass).not.toBeNull();
      expect(switched.getTelemetry()).toMatchObject({ msaaSamples: 0, aaFallback: "fxaa" });
      switched.dispose();

      // Explicit opt-out disables FXAA even when msaa === 0
      const optedOut = createCinemaPostPipeline(renderer, new THREE.Scene(), new THREE.PerspectiveCamera(), {
        preset: "stylized-cel",
        tier: "high-desktop",
        antialiasFallback: false,
      });
      expect(optedOut.aaPass).toBeNull();
      expect(optedOut.outputPass?.needsSwap).toBe(false);
      expect(optedOut.getTelemetry()).toMatchObject({ msaaSamples: 0, aaFallback: "none" });
      optedOut.dispose();
    });

    it("avoids redundant final-pass buffer swaps and disables default autoDowngrade churn on software WebGL", () => {
      const { renderer, gl } = createMockWebGL2Renderer({ maxSamples: 0, sampleCounts: [], width: 1280, height: 720, dpr: 1 });
      (gl as unknown as { RENDERER: number }).RENDERER = 0x1f01;
      gl.getParameter.mockImplementation((key: number) =>
        key === 0x1f01 ? "ANGLE (Google, Vulkan 1.3.0 (SwiftShader Device (Subzero)), SwiftShader driver)" : null,
      );

      const pipeline = createCinemaPostPipeline(renderer, new THREE.Scene(), new THREE.PerspectiveCamera(), {
        preset: "standard-pbr",
        tier: "balanced-laptop",
        width: 1280,
        height: 720,
        dpr: 1,
        frameBudgetMs: 24,
        downgradeWindowFrames: 10,
        downgradeCooldownFrames: 10,
      });
      expect(pipeline.bloomPass).toBeNull();
      expect(pipeline.aaPass).toBeNull();
      expect(pipeline.outputPass?.needsSwap).toBe(false);
      expect(pipeline.getTelemetry()).toMatchObject({
        postProcessActive: true,
        tier: "balanced-laptop",
        adaptiveQuality: "disabled",
      });
      const setSizeSpy = vi.spyOn(pipeline.composer!, "setSize");
      for (let i = 0; i < 60; i++) pipeline.recordFrameTimeMs(80);
      expect(setSizeSpy).not.toHaveBeenCalled();
      expect(pipeline.getTelemetry()).toMatchObject({
        postProcessActive: true,
        tier: "balanced-laptop",
        adaptiveQuality: "disabled",
      });
      pipeline.dispose();

      // Explicit autoDowngrade: true is still honored even on software WebGL.
      const explicit = createCinemaPostPipeline(renderer, new THREE.Scene(), new THREE.PerspectiveCamera(), {
        preset: "standard-pbr",
        tier: "balanced-laptop",
        autoDowngrade: true,
        frameBudgetMs: 24,
        downgradeWindowFrames: 10,
        downgradeCooldownFrames: 10,
      });
      expect(explicit.getTelemetry().adaptiveQuality).toBe("sampling");
      for (let i = 0; i < 10; i++) explicit.recordFrameTimeMs(80);
      expect(explicit.getTelemetry().tier).toBe("mobile-portrait");
      explicit.dispose();
    });
  });

  describe("createStudioIblEnvironment", () => {
    it("builds synchronous procedural studio IBL when hdrUrl is omitted and updates intensity", async () => {
      const scene = new THREE.Scene();
      const ibl = createStudioIblEnvironment(null, scene, { preset: "golden-coast", intensity: 1.15 });

      expect(ibl.preset).toBe("golden-coast");
      expect(ibl.iblLoaded()).toBe(true);
      expect(ibl.source()).toBe("procedural");
      expect(scene.environment).toBe(ibl.texture());
      expect(scene.environmentIntensity).toBeCloseTo(1.15, 5);

      await ibl.ready;
      ibl.setIntensity(0.72);
      expect(scene.environmentIntensity).toBeCloseTo(0.72, 5);

      ibl.dispose();
      expect(ibl.iblLoaded()).toBe(false);
      expect(scene.environment).toBeNull();
    });

    it("keeps the newest scene binding when an older handle is disposed and restores the original on active disposal", async () => {
      const renderer = {} as THREE.WebGLRenderer;
      const scene = new THREE.Scene();
      const previousEnv = new THREE.Texture();
      const previousBg = new THREE.Color("navy");
      scene.environment = previousEnv;
      scene.environmentIntensity = 0.51;
      scene.background = previousBg;
      const older = createStudioIblEnvironment(renderer, scene, { applyBackground: true, intensity: 0.6 });
      const env = older.texture()!;
      const released = vi.fn();
      env.addEventListener("dispose", released);
      const active = createStudioIblEnvironment(renderer, scene, { applyBackground: true, intensity: 1.3 });
      await active.ready;
      expect(active.cacheHit).toBe(true);
      expect(older.iblLoaded()).toBe(false);
      older.dispose();
      older.setIntensity(9);
      expect(scene.environment).toBe(env);
      expect(scene.environmentIntensity).toBe(1.3);
      expect(active.iblLoaded()).toBe(true);
      expect(released).not.toHaveBeenCalled();
      active.dispose();
      expect(active.iblLoaded()).toBe(false);
      expect(released).toHaveBeenCalledOnce();
      expect(scene.environment).toBe(previousEnv);
      expect(scene.environmentIntensity).toBe(0.51);
      expect(scene.background).toBe(previousBg);
    });

    it("discards superseded and disposed HDR loads that resolve out of order", async () => {
      const scene = new THREE.Scene();
      const pending = new Map<string, (value: THREE.DataTexture) => void>();
      const loader = { loadAsync: (url: string) => new Promise<THREE.DataTexture>(resolve => pending.set(url, resolve)) };
      const older = createStudioIblEnvironment(null, scene, { loader, hdrUrl: "old.hdr" });
      const active = createStudioIblEnvironment(null, scene, { loader, hdrUrl: "new.hdr" });
      const latest = new THREE.DataTexture();
      pending.get("new.hdr")!(latest);
      await active.ready;
      const stale = new THREE.DataTexture();
      const staleDispose = vi.fn();
      stale.addEventListener("dispose", staleDispose);
      pending.get("old.hdr")!(stale);
      await older.ready;
      expect(staleDispose).toHaveBeenCalledOnce();
      expect(older.iblLoaded()).toBe(false);
      expect(scene.environment).toBe(latest);
      expect(active.iblLoaded()).toBe(true);
      active.dispose();

      const cancelled = createStudioIblEnvironment(null, scene, { loader, hdrUrl: "cancelled.hdr" });
      cancelled.dispose();
      const neverBound = new THREE.DataTexture();
      const cancelDispose = vi.fn();
      neverBound.addEventListener("dispose", cancelDispose);
      pending.get("cancelled.hdr")!(neverBound);
      await cancelled.ready;
      expect(cancelDispose).toHaveBeenCalledOnce();
      expect(cancelled.iblLoaded()).toBe(false);
      expect(scene.environment).toBeNull();
    });

    it("caches per-renderer HDR environments with ref-counted GPU disposal and offline fallback", async () => {
      const rendererKey = {} as THREE.WebGLRenderer;
      const scene1 = new THREE.Scene();
      const scene2 = new THREE.Scene();

      const fakeHdr = new THREE.DataTexture(new Uint8Array(16), 2, 2, THREE.RGBAFormat);
      const disposeSpy = vi.spyOn(fakeHdr, "dispose");
      const loadAsync = vi.fn(async () => fakeHdr);

      const h1 = createStudioIblEnvironment(rendererKey, scene1, {
        preset: "night-city",
        hdrUrl: "/local/night.hdr",
        loader: { loadAsync },
      });
      const h2 = createStudioIblEnvironment(rendererKey, scene2, {
        preset: "night-city",
        hdrUrl: "/local/night.hdr",
        loader: { loadAsync },
      });

      expect(h1.cacheHit).toBe(false);
      expect(h2.cacheHit).toBe(true);
      expect(loadAsync).toHaveBeenCalledTimes(1);

      await Promise.all([h1.ready, h2.ready]);
      expect(h1.iblLoaded()).toBe(true);
      expect(h2.iblLoaded()).toBe(true);
      expect(h1.texture()).toBe(h2.texture());
      expect(scene1.environment).toBe(fakeHdr);
      expect(scene2.environment).toBe(fakeHdr);

      // Disposing first handle keeps cached texture alive for second handle
      h1.dispose();
      expect(scene1.environment).toBeNull();
      expect(h2.iblLoaded()).toBe(true);
      expect(disposeSpy).not.toHaveBeenCalled();

      // Disposing final handle disposes GPU texture cleanly
      h2.dispose();
      expect(scene2.environment).toBeNull();
      expect(disposeSpy).toHaveBeenCalledTimes(1);

      // Offline / failing loader falls back cleanly to procedural studio IBL
      const offlineScene = new THREE.Scene();
      const offline = createStudioIblEnvironment(rendererKey, offlineScene, {
        preset: "alpine-day",
        hdrUrl: "/missing/offline.hdr",
        loader: { loadAsync: async () => Promise.reject(new Error("offline")) },
      });
      await offline.ready;
      expect(offline.iblLoaded()).toBe(true);
      expect(offline.source()).toBe("procedural");
      expect(offlineScene.environment).not.toBeNull();
      offline.dispose();

      // Disposing an in-flight async HDR load disposes the late texture without leaking into scene
      let resolveLate!: (tex: THREE.DataTexture) => void;
      const lateScene = new THREE.Scene();
      const lateHandle = createStudioIblEnvironment(rendererKey, lateScene, {
        preset: "golden-coast",
        hdrUrl: "/slow/late.hdr",
        loader: {
          loadAsync: () => new Promise<THREE.DataTexture>((res) => { resolveLate = res; }),
        },
      });
      lateHandle.dispose();
      const lateTex = new THREE.DataTexture(new Uint8Array(16), 2, 2, THREE.RGBAFormat);
      const lateDisposeSpy = vi.spyOn(lateTex, "dispose");
      resolveLate(lateTex);
      await lateHandle.ready;
      expect(lateDisposeSpy).toHaveBeenCalledTimes(1);
      expect(lateScene.environment).toBeNull();
    });
  });

  describe("createPlanarWetRoad", () => {
    it("switches cleanly between desktop planar reflections, mobile IBL fallback, and curved coplanar safety", () => {
      const scene = new THREE.Scene();
      const road = createPlanarWetRoad({
        tier: "high-desktop",
        coplanarReflection: true,
        reflectionLayers: [0, 3],
      });
      scene.add(road.group);

      expect(road.isPlanarActive()).toBe(true);
      expect(road.getReflectionResolution()).toBe(1024);
      expect(road.reflector).not.toBeNull();
      expect(road.reflector!.camera.layers.test(new THREE.Layers())).toBe(true); // layer 0 enabled
      const layer1 = new THREE.Layers();
      layer1.set(1);
      expect(road.reflector!.camera.layers.test(layer1)).toBe(false);
      const layer3 = new THREE.Layers();
      layer3.set(3);
      expect(road.reflector!.camera.layers.test(layer3)).toBe(true);

      // Balanced laptop steps down planar resolution to 512px
      road.setTier("balanced-laptop");
      expect(road.isPlanarActive()).toBe(true);
      expect(road.getReflectionResolution()).toBe(512);

      // Mobile tier disables planar Reflector cleanly and activates fallback surface
      road.setTier("mobile-portrait");
      expect(road.isPlanarActive()).toBe(false);
      expect(road.getReflectionResolution()).toBe(0);
      expect(road.reflector).toBeNull();
      expect(road.fallbackMesh.visible).toBe(true);

      // Update hero uniforms and snapping
      road.update(2.5, {
        position: [24, 0, -45],
        forward: [0, 0, -1],
        right: [1, 0, 0],
        nitro: 0.8,
        drift: 0.5,
        underglowIntensity: 0.7,
      });
      expect(road.uniforms.uTime!.value).toBe(2.5);
      expect(road.uniforms.uNitro!.value).toBe(0.8);
      expect(road.fallbackMesh.position.x).toBe(20);
      expect(road.fallbackMesh.position.z).toBe(-40);

      road.dispose();
      road.dispose();
      expect(scene.children).toHaveLength(0);

      // Curved/banked custom geometry defaults coplanarReflection=false safely
      const curvedGeo = new THREE.PlaneGeometry(24, 100, 4, 20);
      const curvedRoad = createPlanarWetRoad({ geometry: curvedGeo, tier: "high-desktop" });
      expect(curvedRoad.isPlanarActive()).toBe(false);
      expect(curvedRoad.fallbackMesh.visible).toBe(true);
      const geoDisposeSpy = vi.spyOn(curvedGeo, "dispose");
      curvedRoad.dispose();
      expect(geoDisposeSpy).not.toHaveBeenCalled(); // User-owned geometry preserved
      curvedGeo.dispose();
    });

    it("loads optional albedoUrl/normalUrl/roughnessUrl asynchronously and disposes loaded maps cleanly", async () => {
      const loadedDiff = new THREE.DataTexture(new Uint8Array(16), 2, 2, THREE.RGBAFormat);
      const loadedNor = new THREE.DataTexture(new Uint8Array(16), 2, 2, THREE.RGBAFormat);
      const loadedRough = new THREE.DataTexture(new Uint8Array(16), 2, 2, THREE.RGBAFormat);
      const diffDisposeSpy = vi.spyOn(loadedDiff, "dispose");
      const mapByUrl: Record<string, THREE.Texture> = {
        "./assets/art-kit/pbr/asphalt_diff.jpg": loadedDiff,
        "./assets/art-kit/pbr/asphalt_nor.jpg": loadedNor,
        "./assets/art-kit/pbr/asphalt_rough.jpg": loadedRough,
      };
      const road = createPlanarWetRoad({
        coplanarReflection: true,
        albedoUrl: "./assets/art-kit/pbr/asphalt_diff.jpg",
        normalUrl: "./assets/art-kit/pbr/asphalt_nor.jpg",
        roughnessUrl: "./assets/art-kit/pbr/asphalt_rough.jpg",
        textureLoader: {
          loadAsync: async (url) => mapByUrl[url] ?? Promise.reject(new Error("missing")),
        },
      });
      await Promise.resolve();
      await Promise.resolve();
      expect(road.uniforms.tAsphaltDiff!.value).toBe(loadedDiff);
      expect(road.uniforms.tAsphaltNor!.value).toBe(loadedNor);
      expect(road.uniforms.tAsphaltRough!.value).toBe(loadedRough);
      expect(loadedDiff.colorSpace).toBe(THREE.SRGBColorSpace);
      expect(loadedNor.wrapS).toBe(THREE.RepeatWrapping);

      road.dispose();
      expect(diffDisposeSpy).toHaveBeenCalledTimes(1);
    });
  });

  describe("createMergedCelSmoke & createUnboundGraffitiVfx", () => {
    it("renders pooled two-pass merged cel smoke driven by ContactBus & manual emit with clean reset/dispose", () => {
      const scene = new THREE.Scene();
      const bus = new ContactBus();
      const smoke = createMergedCelSmoke(scene, bus, { maxPuffs: 32, seed: 42 });

      // Two-pass merged silhouette invariant: ink shell BackSide depthWrite:false BEFORE cel fill depthWrite:true
      expect(smoke.outlineMesh.renderOrder).toBeLessThan(smoke.fillMesh.renderOrder);
      const outMat = smoke.outlineMesh.material as THREE.ShaderMaterial;
      const fillMat = smoke.fillMesh.material as THREE.ShaderMaterial;
      expect(outMat.side).toBe(THREE.BackSide);
      expect(outMat.depthWrite).toBe(false);
      expect(fillMat.side).toBe(THREE.FrontSide);
      expect(fillMat.depthWrite).toBe(true);

      smoke.emit([0, 0.2, 0], [0, 1.5, 2], 0.65, 0.5);
      expect(smoke.activeCount()).toBe(1);
      expect(smoke.outlineMesh.count).toBe(1);
      expect(smoke.fillMesh.count).toBe(1);

      bus.emit({
        kind: "ground_carve",
        tick: 1,
        position: [1, 0, -2],
        normal: [0, 1, 0],
        velocity: [0, 0, -14],
        speed: 14,
        surface: "asphalt",
        intensity: 0.85,
      });
      expect(smoke.activeCount()).toBeGreaterThan(1);

      // Expire puffs over time
      for (let i = 0; i < 25; i++) smoke.update(0.08);
      expect(smoke.activeCount()).toBe(0);

      // Reset clears immediately
      smoke.emit([0, 0, 0], [0, 1, 0], 0.5, 2.0);
      expect(smoke.activeCount()).toBe(1);
      smoke.reset();
      expect(smoke.activeCount()).toBe(0);
      expect(smoke.outlineMesh.count).toBe(0);

      smoke.dispose();
      expect(scene.children).toHaveLength(0);
      // Bus listener must be unsubscribed after dispose
      bus.emit({
        kind: "land",
        tick: 2,
        position: [0, 0, 0],
        normal: [0, 1, 0],
        velocity: [0, -3, 0],
        speed: 3,
        surface: "asphalt",
        intensity: 0.9,
      });
      expect(smoke.activeCount()).toBe(0);
    });

    it("drives 3D slipstream graffiti wings, triple/dual cel plasma exhausts, and parabolic spark arcs", () => {
      const scene = new THREE.Scene();
      const carRoot = new THREE.Group();
      scene.add(carRoot);
      const bus = new ContactBus();

      const vfx = createUnboundGraffitiVfx(carRoot, bus, {
        exhaustLayout: "triple",
        worldParent: scene,
        maxSparks: 32,
        seed: 101,
      });

      // Verify triple exhaust cluster count & 3D curved slipstream wing geometry
      expect(vfx.flameGroup.children).toHaveLength(3);
      const wingPivot = vfx.wingGroup.children[1] as THREE.Group;
      const wingMesh = wingPivot.children[0] as THREE.Mesh;
      const wingPos = wingMesh.geometry.getAttribute("position");
      let maxZ = -Infinity;
      let minZ = Infinity;
      for (let i = 0; i < wingPos.count; i++) {
        maxZ = Math.max(maxZ, wingPos.getZ(i));
        minZ = Math.min(minZ, wingPos.getZ(i));
      }
      expect(maxZ - minZ).toBeGreaterThan(1.5); // Truly 3D swept-back wing, not a flat plane

      // Activate nitro + drift
      vfx.update(0.05, { nitro: 0.9, drift: 0.85, speedNorm: 0.8 });
      expect(vfx.wingGroup.visible).toBe(true);
      expect(vfx.flameGroup.visible).toBe(true);
      expect(vfx.activeSparkCount()).toBeGreaterThan(0);

      // Verify explicit parabolic spark falls under gravity & bounces at groundY
      vfx.reset();
      vfx.emitSpark([0, 0.3, 0], [0, -2.5, 4], true);
      expect(vfx.activeSparkCount()).toBe(1);
      for (let step = 0; step < 6; step++) {
        vfx.update(0.04, { nitro: 0, drift: 0 });
      }
      const posArr = (vfx.sparkLines.geometry.getAttribute("position") as THREE.BufferAttribute).array;
      expect(posArr[1]).toBeGreaterThanOrEqual(0.025);

      // Verify dual exhaust layout option too
      const dualParent = new THREE.Group();
      const dualVfx = createUnboundGraffitiVfx(dualParent, null, { exhaustLayout: "dual" });
      expect(dualVfx.flameGroup.children).toHaveLength(2);
      dualVfx.dispose();
      expect(dualParent.children).toHaveLength(0);

      // Reset clears nitro wings, exhausts, and active sparks
      vfx.reset();
      expect(vfx.wingGroup.visible).toBe(false);
      expect(vfx.flameGroup.visible).toBe(false);
      expect(vfx.activeSparkCount()).toBe(0);

      // Dispose detaches both car & world groups and unsubscribes from ContactBus
      vfx.dispose();
      expect(carRoot.children).toHaveLength(0);
      expect(scene.children).toEqual([carRoot]);
      bus.emit({
        kind: "hazard_hit",
        tick: 5,
        position: [0, 0.2, 0],
        normal: [0, 1, 0],
        velocity: [0, 0, -10],
        speed: 10,
        surface: "asphalt",
        intensity: 1,
      });
      expect(vfx.activeSparkCount()).toBe(0);
    });
  });
});


it("aligns a horizontal custom XZ surface to Reflector's local Z plane without moving its vertices", () => {
  const geometry = new THREE.PlaneGeometry(12, 40).rotateX(-Math.PI / 2).translate(3, 2, -4);
  const { renderer } = createMockWebGL2Renderer();
  const road = createPlanarWetRoad({ geometry, renderer, coplanarReflection: true });
  const reflector = road.reflector!;
  expect(road.isPlanarActive()).toBe(true);
  expect(new THREE.Vector3(0, 0, 1).applyQuaternion(reflector.quaternion).dot(new THREE.Vector3(0, 1, 0))).toBeCloseTo(1);
  reflector.updateMatrixWorld(true);
  const local = reflector.geometry.getAttribute("position");
  const source = geometry.getAttribute("position");
  for (let i = 0; i < local.count; i++) {
    expect(local.getZ(i)).toBeCloseTo(0);
    const world = new THREE.Vector3().fromBufferAttribute(local, i).applyMatrix4(reflector.matrixWorld);
    expect(world.distanceTo(new THREE.Vector3().fromBufferAttribute(source, i))).toBeLessThan(1e-5);
  }
  expect(reflector.getRenderTarget().texture.type).toBe(THREE.HalfFloatType);
  road.dispose();
  geometry.dispose();
});

it("falls back on curved and degenerate roads and uses an LDR target when half-float is incomplete", () => {
  const bumpy = new THREE.PlaneGeometry(4, 4).rotateX(-Math.PI / 2);
  bumpy.getAttribute("position").setY(0, 0.5);
  const line = new THREE.BufferGeometry().setAttribute("position",
    new THREE.Float32BufferAttribute([0, 0, 0, 1, 0, 0, 2, 0, 0], 3));
  for (const geometry of [bumpy, line]) {
    const road = createPlanarWetRoad({ geometry, coplanarReflection: true });
    expect(road.isPlanarActive()).toBe(false);
    expect(road.fallbackMesh.visible).toBe(true);
    expect(road.fallbackMesh.geometry).toBe(geometry);
    road.dispose();
    geometry.dispose();
  }
  const { renderer } = createMockWebGL2Renderer({ incompleteSamples: [0] });
  const road = createPlanarWetRoad({ renderer, coplanarReflection: true });
  expect(road.reflector?.getRenderTarget().texture.type).toBe(THREE.UnsignedByteType);
  expect(road.reflector?.getRenderTarget().samples).toBe(0);
  road.dispose();
});

it("uses incident irradiance for all direct cel terms including zero and attenuated point or spot lights", () => {
  const material = createStylizedCelMaterial({ color: 0xffffff });
  const shader = {
    uniforms: {},
    vertexShader: THREE.ShaderLib.toon.vertexShader,
    fragmentShader: THREE.ShaderLib.toon.fragmentShader,
  } as THREE.WebGLProgramParametersWithUniforms;
  material.onBeforeCompile(shader, {} as THREE.WebGLRenderer);
  const direct = shader.fragmentShader.split("void RE_Direct_Toon")[1]!.split("void RE_IndirectDiffuse_Toon")[0]!;
  // Three supplies each positional light's color after distance/spot attenuation.
  expect(THREE.ShaderChunk.lights_pars_begin).toContain("light.color *= getDistanceAttenuation");
  expect(THREE.ShaderChunk.lights_pars_begin).toContain("spotLight.color * spotAttenuation");
  expect(direct).toContain("irradiance = max( directLight.color, vec3( 0.0 ) )");
  expect(direct).toContain("if ( all( lessThanEqual( irradiance, vec3( 0.0 ) ) ) ) return;");
  expect(direct.match(/reflectedLight\.directDiffuse\s*\+=\s*irradiance/g)).toHaveLength(1);
  expect(direct).toContain("irradiance * ( celDiffuse + skyFillContrib + specContrib + rimContrib )");
  material.dispose();
});

it("uses inverse-transpose instance normals and consumes the shared instanced morph texture", () => {
  const geometry = new THREE.BoxGeometry();
  geometry.morphAttributes.position = [geometry.getAttribute("position").clone()];
  geometry.morphAttributes.normal = [geometry.getAttribute("normal").clone()];
  const material = new THREE.MeshBasicMaterial();
  const instanced = new THREE.InstancedMesh(geometry, material, 2);
  instanced.setMatrixAt(0, new THREE.Matrix4().makeScale(2, 5, 1));
  const proxy = new THREE.Mesh(geometry, material);
  proxy.morphTargetInfluences![0] = 0.75;
  const attached = attachSmoothOutline(instanced);
  const outline = attached.outlines[0] as THREE.InstancedMesh;
  expect(outline.geometry.morphAttributes).toBe(geometry.morphAttributes);
  expect(outline.instanceMatrix).toBe(instanced.instanceMatrix);
  instanced.setMorphAt(0, proxy);
  outline.onBeforeRender(...[] as unknown as Parameters<typeof outline.onBeforeRender>);
  expect(outline.morphTexture).toBe(instanced.morphTexture);
  expect(outline.morphTexture?.image.data[1]).toBeCloseTo(0.75);
  const shader = attached.material.vertexShader;
  expect(shader).toContain("modelMatrix * instanceMatrix");
  expect(shader).toContain("transpose( inverse( worldTransform ) ) * objectNormal");
  for (const include of ["morphtarget_pars_vertex", "morphinstance_vertex", "morphnormal_vertex", "morphtarget_vertex"]) {
    expect(shader).toContain(`#include <${include}>`);
  }
  expect(shader.indexOf("<morphinstance_vertex>")).toBeLessThan(shader.indexOf("<morphnormal_vertex>"));
  attached.dispose();
  instanced.dispose();
  geometry.dispose();
  material.dispose();
});

it("keeps world-space sparks at their contacts beneath a translated hero and clears them on disposal", () => {
  const hero = new THREE.Group();
  hero.position.x = 25;
  const vfx = createUnboundGraffitiVfx(hero);
  vfx.emitSpark([26, 1, 2], [0, 0, 0]);
  vfx.update(0);
  const point = () => vfx.sparkLines.localToWorld(new THREE.Vector3().fromBufferAttribute(
    vfx.sparkLines.geometry.getAttribute("position"), 0));
  expect(point().toArray()).toEqual([26, 1, 2]);
  hero.position.x = 50;
  vfx.update(0);
  expect(point().toArray()).toEqual([26, 1, 2]);
  expect(vfx.activeSparkCount()).toBe(1);
  vfx.dispose();
  vfx.emitSpark([26, 1, 2], [0, 0, 0]);
  expect(vfx.activeSparkCount()).toBe(0);
  expect(vfx.sparkLines.geometry.drawRange.count).toBe(0);
  expect(hero.children).toEqual([]);
});

function shaderArguments(source: string, start: number): string[] {
  const result: string[] = [];
  let depth = 0;
  let from = start;
  for (let i = start; i < source.length; i++) {
    const char = source[i];
    if (depth === 0 && (char === "," || char === ")")) {
      result.push(source.slice(from, i).replace(/\s/g, ""));
      if (char === ")") return result;
      from = i + 1;
    }
    if (char === "(") depth++;
    else if (char === ")") depth--;
  }
  throw new Error("Unclosed shader call");
}

it("keeps smoothstep edges ordered and pow inputs defined in all local Three and Forward+ shaders", () => {
  const directories = [
    new URL("./", import.meta.url),
    new URL("../../engines/godot-4/templates/forward-plus-3d/shaders/", import.meta.url),
  ];
  // Each variable edge pair below is ordered by a positive offset, a bounded
  // random value, or a positive radius/distance enforced by the host.
  const orderedDynamicEdges = new Set([
    "uShadowThreshold-0.032,uShadowThreshold+0.032", "uHighlightThreshold-0.042,uHighlightThreshold+0.042",
    "uSpecThreshold-0.03,uSpecThreshold+0.03", "uRimThreshold-0.055,uRimThreshold+0.055",
    "uFogStart,max(uFogEnd,uFogStart+0.01)", "uFogStart*0.85,max(uFogEnd,uFogStart+0.01)*0.85",
    "uMaxDistance*0.65,uMaxDistance", "uHorizonRadius*0.62,uHorizonRadius*0.99",
    "hw-0.25,hw+0.05", "hw+3.8,hw+4.4", "vUv.x-0.16,vUv.x+0.04",
    "0.58+randA*0.18,0.90", "0.62+randB*0.16,0.94",
    "1.0-room_density,1.0-room_density+0.14", "road_half_width-2.1,road_half_width-0.1",
  ]);
  const literal = /^[-+]?(?:\d+\.?\d*|\.\d+)(?:e[-+]?\d+)?$/i;
  const isNumber = (value: string | undefined): value is string => !!value && literal.test(value);
  let checked = 0;
  for (const dir of directories) {
    for (const file of readdirSync(dir)) {
      if (!/\.(?:gdshader|ts)$/.test(file) || file.endsWith(".test.ts")) continue;
      const source = readFileSync(new URL(file, dir), "utf8").replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*/g, "");
      for (const call of source.matchAll(/(?<![.\w])\b(smoothstep|pow)\s*\(/g)) {
        const [a, b] = shaderArguments(source, call.index! + call[0].length);
        const label = `${file} ${call[1]}(${a}, ${b}, …)`;
        if (call[1] === "smoothstep") {
          expect(isNumber(a) && isNumber(b) ? Number(a) < Number(b) : orderedDynamicEdges.has(a + "," + b), label).toBe(true);
        } else {
          const base = /^(max|clamp|abs)\(/.exec(a ?? "");
          let lowerBound = -Infinity;
          if (base && a) {
            const args = shaderArguments(a, base[0].length);
            if (base[1] === "abs") lowerBound = 0;
            if (base[1] === "clamp" && isNumber(args[1])) lowerBound = Number(args[1]);
            if (base[1] === "max") lowerBound = Math.max(...args.filter(isNumber).map(Number));
          } else if (isNumber(a)) {
            lowerBound = Number(a);
          }
          expect(lowerBound > 0 || (lowerBound === 0 && isNumber(b) && Number(b) > 0), label).toBe(true);
          expect(Number(b), label).not.toBe(2);
        }
        checked++;
      }
    }
  }
  expect(checked).toBeGreaterThan(100);
});
