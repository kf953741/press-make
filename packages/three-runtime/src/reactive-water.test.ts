import * as THREE from "three";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ContactBus } from "./contact-bus.js";
import { createCelLightingController } from "./cel-material.js";
import { FIXED_DT } from "./physics.js";
import {
  createReactiveWater,
  type ReactiveWaterOptions,
  type WaterBounds,
} from "./reactive-water.js";
import { createBathymetryResource } from "./water/bathymetry.js";
import { evaluateAnalyticalCausticsCpu } from "./water/caustics.js";
import {
  invalidateReactiveWaterProbeCache,
  withRestoredRendererState,
} from "./water/gl-state.js";
import { resolveWaterBounds } from "./water/types.js";
import {
  CpuWaveFieldReference,
  WaterSimulationState,
  computeWaveStencilCoeffs,
} from "./water/wave-field.js";

interface MockRendererConfig {
  isWebGL2?: boolean;
  rendererString?: string;
  hasFloatFbo?: boolean;
  hasFloatLinear?: boolean;
  incompleteWaveFbo?: boolean;
  incompleteBedDepthFbo?: boolean;
  incompleteReflectorFbo?: boolean;
  rejectTarget?: (target: THREE.WebGLRenderTarget) => boolean;
  contextLost?: boolean;
  maxTextureSize?: number;
  width?: number;
  height?: number;
  dpr?: number;
  onRender?: (scene: THREE.Scene, camera: THREE.Camera, target: THREE.WebGLRenderTarget | null) => void;
}

function createMockWebGLRenderer(cfg: MockRendererConfig = {}) {
  let width = cfg.width ?? 1280;
  let height = cfg.height ?? 720;
  let dpr = cfg.dpr ?? 1;
  let currentTarget: THREE.WebGLRenderTarget | null = null;
  let activeCubeFace = 0;
  let activeMipmapLevel = 0;
  let logicalViewport = new THREE.Vector4(0, 0, width, height);
  let currentViewport = new THREE.Vector4(0, 0, Math.floor(width * dpr), Math.floor(height * dpr));
  let activeViewport = currentViewport.clone();
  let logicalScissor = new THREE.Vector4(0, 0, width, height);
  let activeScissor = currentViewport.clone();
  let scissorTest = false;
  let activeScissorTest = false;
  let clearColor = new THREE.Color(0x112233);
  let clearAlpha = 0.75;
  let depthMask = true;
  let colorMask = true;
  let lost = Boolean(cfg.contextLost);

  const canvas = new EventTarget();
  const addListenerSpy = vi.spyOn(canvas, "addEventListener");
  const removeListenerSpy = vi.spyOn(canvas, "removeEventListener");

  let probeHasDepthTex = false;
  let probeHasDepthRb = false;
  let probeHasColorTex = false;
  let rawProbeBound = false;

  const gl = {
    RGBA16F: 0x881a,
    RGBA: 0x1908,
    HALF_FLOAT: 0x140b,
    UNSIGNED_INT: 0x1405,
    DEPTH_COMPONENT: 0x1902,
    DEPTH_COMPONENT24: 0x81a6,
    SAMPLES: 0x80a9,
    MAX_SAMPLES: 0x8d57,
    MAX_TEXTURE_SIZE: 0x0d33,
    FRAMEBUFFER: 0x8d40,
    READ_FRAMEBUFFER: 0x8ca8,
    DRAW_FRAMEBUFFER: 0x8ca9,
    DRAW_FRAMEBUFFER_BINDING: 0x8ca6,
    READ_FRAMEBUFFER_BINDING: 0x8caa,
    FRAMEBUFFER_COMPLETE: 0x8cd5,
    FRAMEBUFFER_INCOMPLETE_ATTACHMENT: 0x8cd6,
    RENDERBUFFER: 0x8d41,
    RENDERBUFFER_BINDING: 0x8ca7,
    TEXTURE_2D: 0x0de1,
    TEXTURE_BINDING_2D: 0x8069,
    TEXTURE_MIN_FILTER: 0x2801,
    TEXTURE_MAG_FILTER: 0x2800,
    TEXTURE_WRAP_S: 0x2802,
    TEXTURE_WRAP_T: 0x2803,
    LINEAR: 0x2601,
    NEAREST: 0x2600,
    CLAMP_TO_EDGE: 0x812f,
    COLOR_ATTACHMENT0: 0x8ce0,
    DEPTH_ATTACHMENT: 0x8d00,
    RENDERER: 0x1f01,
    DEPTH_WRITEMASK: 0x0b72,
    COLOR_WRITEMASK: 0x0c23,
    VIEWPORT: 0x0ba2,
    SCISSOR_BOX: 0x0c10,
    SCISSOR_TEST: 0x0c11,
    isEnabled: () => activeScissorTest,
    isContextLost: () => lost,
    getExtension: vi.fn((name: string) => {
      if (name === "WEBGL_debug_renderer_info") {
        return { UNMASKED_RENDERER_WEBGL: 0x9246 };
      }
      if (name === "EXT_color_buffer_float" || name === "EXT_color_buffer_half_float") {
        return cfg.hasFloatFbo === false ? null : {};
      }
      if (name === "OES_texture_float_linear") {
        return cfg.hasFloatLinear ? {} : null;
      }
      return null;
    }),
    getParameter: vi.fn((key: number) => {
      if (key === 0x9246 || key === 0x1f01) return cfg.rendererString ?? "ANGLE (Apple, Apple M5 Pro, Metal)";
      if (key === 0x0d33) return cfg.maxTextureSize ?? 4096;
      if (key === 0x8d57) return 4;
      if (key === 0x0b72) return depthMask;
      if (key === 0x0c23) return [colorMask, colorMask, colorMask, colorMask];
      if (key === 0x0ba2) return activeViewport.toArray();
      if (key === 0x0c10) return activeScissor.toArray();
      return null;
    }),
    createFramebuffer: vi.fn(() => {
      probeHasDepthTex = false;
      probeHasDepthRb = false;
      probeHasColorTex = false;
      return {};
    }),
    createRenderbuffer: vi.fn(() => ({})),
    createTexture: vi.fn(() => ({})),
    bindFramebuffer: vi.fn((kind: number, framebuffer: object | null) => {
      rawProbeBound = kind === 0x8d40 && framebuffer !== null;
    }),
    bindRenderbuffer: vi.fn(),
    bindTexture: vi.fn(),
    texParameteri: vi.fn(),
    texImage2D: vi.fn(),
    framebufferRenderbuffer: vi.fn((_target: number, attachment: number) => {
      if (attachment === 0x8d00) probeHasDepthRb = true;
    }),
    framebufferTexture2D: vi.fn((_target: number, attachment: number) => {
      if (attachment === 0x8ce0) probeHasColorTex = true;
      if (attachment === 0x8d00) probeHasDepthTex = true;
    }),
    renderbufferStorage: vi.fn(),
    renderbufferStorageMultisample: vi.fn(),
    checkFramebufferStatus: vi.fn(() => {
      if (!rawProbeBound) return currentTarget && cfg.rejectTarget?.(currentTarget) ? 0x8cd6 : 0x8cd5;
      if (probeHasColorTex && !probeHasDepthTex && !probeHasDepthRb && cfg.incompleteWaveFbo) {
        return 0x8cd6;
      }
      if (probeHasColorTex && probeHasDepthTex && cfg.incompleteBedDepthFbo) {
        return 0x8cd6;
      }
      if (probeHasColorTex && probeHasDepthRb && cfg.incompleteReflectorFbo) {
        return 0x8cd6;
      }
      return 0x8cd5;
    }),
    deleteFramebuffer: vi.fn(),
    deleteRenderbuffer: vi.fn(),
    deleteTexture: vi.fn(),
  };

  const renderLog: Array<{ scene: THREE.Scene; camera: THREE.Camera; target: THREE.WebGLRenderTarget | null }> = [];
  const renderCalls = vi.fn((scene: THREE.Scene, camera: THREE.Camera) => {
    renderLog.push({ scene, camera, target: currentTarget });
    cfg.onRender?.(scene, camera, currentTarget);
  });

  const setRenderTarget = vi.fn(
    (target: THREE.WebGLRenderTarget | null, face = 0, mip = 0) => {
      currentTarget = target;
      activeCubeFace = face;
      activeMipmapLevel = mip;
      if (target) {
        currentViewport.copy(target.viewport);
        activeScissor.copy(target.scissor);
        activeScissorTest = target.scissorTest;
      } else {
        currentViewport.copy(logicalViewport).multiplyScalar(dpr).floor();
        activeScissor.copy(logicalScissor).multiplyScalar(dpr).floor();
        activeScissorTest = scissorTest;
      }
      activeViewport.copy(currentViewport);
    },
  );

  const mock = {
    toneMapping: THREE.ACESFilmicToneMapping as THREE.ToneMapping,
    toneMappingExposure: 1.05,
    outputColorSpace: THREE.SRGBColorSpace as THREE.ColorSpace,
    autoClear: true,
    autoClearColor: true,
    autoClearDepth: true,
    autoClearStencil: true,
    xr: { enabled: false, isPresenting: false },
    shadowMap: { enabled: true, autoUpdate: true, needsUpdate: false },
    state: {
      viewport: vi.fn((v: THREE.Vector4) => {
        activeViewport.copy(v);
      }),
      scissor: vi.fn((v: THREE.Vector4) => activeScissor.copy(v)),
      setScissorTest: vi.fn((enabled: boolean) => { activeScissorTest = enabled; }),
      buffers: {
        depth: {
          setMask: vi.fn((flag: boolean) => {
            depthMask = flag;
          }),
        },
        color: {
          setMask: vi.fn((flag: boolean) => { colorMask = flag; }),
        },
      },
    },
    capabilities: {
      isWebGL2: cfg.isWebGL2 ?? true,
      maxSamples: 4,
      reverseDepthBuffer: false,
      logarithmicDepthBuffer: false,
    },
    domElement: canvas,
    getContext: () => gl,
    getSize: (out: THREE.Vector2) => out.set(width, height),
    getPixelRatio: () => dpr,
    setPixelRatio: (v: number) => {
      dpr = v;
    },
    getRenderTarget: () => currentTarget,
    getActiveCubeFace: () => activeCubeFace,
    getActiveMipmapLevel: () => activeMipmapLevel,
    setRenderTarget,
    getViewport: (out: THREE.Vector4) => out.copy(logicalViewport),
    setViewport: vi.fn((x: THREE.Vector4 | number, y?: number, w?: number, h?: number) => {
      if (x instanceof THREE.Vector4) logicalViewport.copy(x);
      else logicalViewport.set(x, y ?? 0, w ?? width, h ?? height);
      currentViewport.copy(logicalViewport).multiplyScalar(dpr).round();
      activeViewport.copy(currentViewport);
    }),
    getCurrentViewport: (out: THREE.Vector4) => out.copy(currentViewport),
    getScissor: (out: THREE.Vector4) => out.copy(logicalScissor),
    setScissor: vi.fn((x: THREE.Vector4 | number, y?: number, w?: number, h?: number) => {
      if (x instanceof THREE.Vector4) logicalScissor.copy(x);
      else logicalScissor.set(x, y ?? 0, w ?? width, h ?? height);
      activeScissor.copy(logicalScissor).multiplyScalar(dpr).round();
    }),
    getScissorTest: () => scissorTest,
    setScissorTest: vi.fn((flag: boolean) => {
      scissorTest = flag;
      activeScissorTest = flag;
    }),
    getClearColor: (out: THREE.Color) => out.copy(clearColor),
    getClearAlpha: () => clearAlpha,
    setClearColor: vi.fn((c: THREE.ColorRepresentation, a = 1) => {
      clearColor.set(c);
      clearAlpha = a;
    }),
    clear: vi.fn(),
    render: renderCalls,
  };

  return {
    renderer: mock as unknown as THREE.WebGLRenderer,
    mock,
    gl,
    canvas,
    renderCalls,
    renderLog,
    setRenderTarget,
    addListenerSpy,
    removeListenerSpy,
    setContextLost(nextLost: boolean) {
      lost = nextLost;
    },
    getStateSnapshot() {
      return {
        target: currentTarget,
        cubeFace: activeCubeFace,
        mipLevel: activeMipmapLevel,
        logicalViewport: logicalViewport.toArray(),
        currentViewport: currentViewport.toArray(),
        activeViewport: activeViewport.toArray(),
        logicalScissor: logicalScissor.toArray(),
        scissorTest,
        activeScissor: activeScissor.toArray(),
        activeScissorTest,
        clearHex: clearColor.getHex(),
        clearAlpha,
        autoClear: mock.autoClear,
        autoClearColor: mock.autoClearColor,
        autoClearDepth: mock.autoClearDepth,
        autoClearStencil: mock.autoClearStencil,
        toneMapping: mock.toneMapping,
        toneMappingExposure: mock.toneMappingExposure,
        outputColorSpace: mock.outputColorSpace,
        xrEnabled: mock.xr.enabled,
        shadowAutoUpdate: mock.shadowMap.autoUpdate,
        shadowNeedsUpdate: mock.shadowMap.needsUpdate,
        depthMask,
        colorMask,
      };
    },
  };
}

function findWaterMesh(group: THREE.Group): THREE.Mesh {
  const mesh = group.children.find((child): child is THREE.Mesh => child instanceof THREE.Mesh);
  if (!mesh) throw new Error("Expected active water mesh in group");
  return mesh;
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("@pressmake/three-runtime/reactive-water", () => {
  describe("fixed-dt invariance, FIFO impulse cap, stall clamping & wake trails", () => {
    it("produces identical executed step batches across 60 Hz, 120 Hz, and jittered presentation schedules", () => {
      const bounds = resolveWaterBounds([-10, -8, 10, 8]);
      const runSchedule = (presentAtTicks: readonly number[]) => {
        const sim = new WaterSimulationState(bounds, () => true);
        const cpu = new CpuWaveFieldReference(bounds, [32, 32], () => 1.5);
        const executedTicks: number[] = [];

        let nextPresentIdx = 0;
        for (let tick = 1; tick <= 18; tick++) {
          if (tick % 3 === 1) {
            sim.addImpulse(-2 + tick * 0.15, 1.2, 0.35, 0.6, { ring: true });
          }
          sim.recordWakePoint(-4 + tick * 0.22, -1.0, 2.4);
          sim.stepFixed(tick);

          while (nextPresentIdx < presentAtTicks.length && presentAtTicks[nextPresentIdx] === tick) {
            const batches = sim.prepareBatchesForPresentation();
            for (const batch of batches) {
              cpu.step(batch.impulses);
              executedTicks.push(batch.tick);
              sim.commitOneStep();
            }
            nextPresentIdx += 1;
          }
        }
        return {
          executedTicks,
          droppedSteps: sim.droppedSteps,
          centerHeight: cpu.heightAt(16, 16),
          sampleHeight: cpu.heightAt(14, 18),
        };
      };

      const hz60 = runSchedule([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18]);
      // 120 Hz presents twice per fixed tick (interleaved zero-step presents)
      const hz120 = runSchedule([1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13, 14, 14, 15, 15, 16, 16, 17, 17, 18, 18]);
      // Jittered 20-60 Hz (always <= 3 ticks between presents, so 0 dropped steps)
      const jittered = runSchedule([2, 3, 6, 8, 9, 12, 14, 15, 18]);

      expect(hz60.droppedSteps).toBe(0);
      expect(hz120).toEqual(hz60);
      expect(jittered).toEqual(hz60);
    });

    it("caps per-tick impulses to oldest 8, ignores duplicate ticks, and clamps stalls to 3 ticks with droppedSteps", () => {
      const bounds = resolveWaterBounds([-10, -10, 10, 10]);
      const sim = new WaterSimulationState(bounds, () => true);

      for (let i = 0; i < 12; i++) {
        sim.addImpulse(i - 5, 0, 0.1 + i * 0.05, 0.4);
      }
      expect(sim.stepFixed(1)).toBe(true);
      // Duplicate tick rejected cleanly
      sim.addImpulse(0, 0, 0.9, 0.5);
      expect(sim.stepFixed(1)).toBe(false);
      // Backwards tick rejected cleanly
      expect(sim.stepFixed(0)).toBe(false);

      // Queue 6 more ticks (total 7 queued before presentation) -> stall cap keeps 3, drops 4
      for (let t = 2; t <= 7; t++) {
        sim.addImpulse(0, 0, 0.2, 0.4);
        expect(sim.stepFixed(t)).toBe(true);
      }

      const batches = sim.prepareBatchesForPresentation();
      expect(batches).toHaveLength(3);
      expect(batches.map((b) => b.tick)).toEqual([5, 6, 7]);
      expect(sim.droppedSteps).toBe(4);

      // Verify oldest 8 retention on a fresh tick
      sim.reset();
      expect(sim.droppedSteps).toBe(0);
      for (let i = 0; i < 11; i++) {
        sim.addImpulse(0, 0, (i + 1) * 0.1, 0.4);
      }
      sim.stepFixed(1);
      const firstBatch = sim.prepareBatchesForPresentation();
      expect(firstBatch).toHaveLength(1);
      expect(firstBatch[0]!.impulses).toHaveLength(8);
      expect(firstBatch[0]!.impulses[0]!.strength).toBeCloseTo(0.1, 6);
      expect(firstBatch[0]!.impulses[7]!.strength).toBeCloseTo(0.8, 6);
    });

    it("merges fixed-tick contacts and manual impulses in arrival order while rejecting dry, late and out-of-bounds input", () => {
      const bounds = resolveWaterBounds([-5, -3, 11, 1]);
      const sim = new WaterSimulationState(bounds, (x, z) => x > 0 && !(x > 2 && z > -1));
      expect(sim.addImpulse(-1, -2, .4, .3)).toBe(false);
      expect(sim.addImpulse(3, 0, .4, .3)).toBe(false);
      expect(sim.addImpulse(12, -2, .4, .3)).toBe(false);
      expect(sim.recordWakePoint(3, 0, 2.2)).toBe(false);
      sim.addImpulse(1, -2, .1, .3, { tick: 2 });
      sim.addImpulse(1, -1, -.2, .5);
      sim.addImpulse(0.5, -.5, .3, .4, { tick: 1 });
      sim.stepFixed(1);
      sim.stepFixed(2);
      expect(sim.addImpulse(1, -2, .6, .3, { tick: 1 })).toBe(false);
      expect(sim.prepareBatchesForPresentation()).toEqual([
        { tick: 1, impulses: [
          { u: .375, v: .5, strength: -.2, radius: .5 },
          { u: .34375, v: .625, strength: .3, radius: .4 },
        ] },
        { tick: 2, impulses: [{ u: .375, v: .25, strength: .1, radius: .3 }] },
      ]);
    });

    it("handles bounded per-emitter wake trails, foamOnly parity, and inserts break sentinels across teleports", () => {
      const bounds = resolveWaterBounds([-20, -20, 20, 20]);
      const sim = new WaterSimulationState(bounds, () => true);

      // foamOnly: true does NOT add wave impulses
      expect(sim.recordWakePoint(0, 0, 2.5, { foamOnly: true, time: 0 })).toBe(true);
      expect(sim.pendingImpulseCount).toBe(0);

      // Default (foamOnly omitted) feeds both foam and wave impulse
      expect(sim.recordWakePoint(0.2, 0.3, 2.5, { time: 0.1 })).toBe(true);
      expect(sim.pendingImpulseCount).toBe(1);

      // Teleport > 4.5 m breaks chain without bridging across the map
      expect(sim.recordWakePoint(15, 15, 2.5, { time: 0.25 })).toBe(true);

      const outTrail = Array.from({ length: 24 }, () => new THREE.Vector4());
      const outBound = new THREE.Vector4();
      const count = sim.packGpuTrail(0.3, outTrail, outBound);
      // 3 stamps + 1 break sentinel (w = -1) between pre-teleport and post-teleport chains
      expect(count).toBe(4);
      expect(outTrail.slice(0, count).some((v) => v.w < 0)).toBe(true);

      sim.reset();
      for (let i = 0; i < 24; i++) {
        sim.recordWakePoint(.1 * i, 1, 2.5, { foamOnly: true, time: i / 8 });
      }
      sim.recordWakePoint(4, 5, 2.5, { emitter: "second", foamOnly: true, time: 2.9 });
      sim.recordWakePoint(4, 5.2, 2.5, { emitter: "second", foamOnly: true, time: 3 });
      const sharedCount = sim.packGpuTrail(3, outTrail, outBound);
      expect(outTrail.slice(0, sharedCount).filter((point) => point.x === 4 && point.w > 0)).toHaveLength(2);
    });
  });

  describe("wave stencil math, rectangular CFL stability & wet/dry boundary damping", () => {
    it("preserves Reedlight equal-cell coefficients and clamps rectangular domains to Cx + Cz <= 0.46", () => {
      const reedBounds = resolveWaterBounds([-37.5, -48.0, 37.5, 27.0]);
      const reedCoeffs = computeWaveStencilCoeffs(reedBounds, [352, 352]);
      expect(reedCoeffs.equalCell).toBe(true);
      expect(reedCoeffs.deepX).toBeCloseTo(0.229, 6);
      expect(reedCoeffs.deepZ).toBeCloseTo(0.229, 6);
      expect(reedCoeffs.shallowX).toBeCloseTo(0.08, 6);
      expect(reedCoeffs.shallowZ).toBeCloseTo(0.08, 6);

      const rectBounds = resolveWaterBounds([-16, -6, 16, 6]); // 32m x 12m
      const rectCoeffs = computeWaveStencilCoeffs(rectBounds, [128, 128]);
      expect(rectCoeffs.equalCell).toBe(false);
      expect(rectCoeffs.deepX + rectCoeffs.deepZ).toBeLessThanOrEqual(0.46 + 1e-9);
      // Isotropic world-space propagation: Cx * dx^2 === Cz * dz^2
      expect(rectCoeffs.deepX * rectCoeffs.dx * rectCoeffs.dx).toBeCloseTo(
        rectCoeffs.deepZ * rectCoeffs.dz * rectCoeffs.dz,
        6,
      );

      // Explicit physical speedMps preserves wave speed when below stability limit
      const physCoeffs = computeWaveStencilCoeffs(rectBounds, [64, 64], 2.4);
      const expectedCx = ((2.4 * FIXED_DT) / (32 / 64)) ** 2;
      const expectedCz = ((2.4 * FIXED_DT) / (12 / 64)) ** 2;
      expect(physCoeffs.deepX).toBeCloseTo(expectedCx, 6);
      expect(physCoeffs.deepZ).toBeCloseTo(expectedCz, 6);
      expect(physCoeffs.deepX + physCoeffs.deepZ).toBeLessThanOrEqual(0.46);
      const fastest = computeWaveStencilCoeffs(rectBounds, [64, 64], Number.MAX_VALUE);
      expect(fastest.deepX + fastest.deepZ).toBeCloseTo(.46, 12);
      expect(fastest.deepX).toBeGreaterThan(0);
    });

    it("keeps rectangular CPU wave reference numerically stable and damps dry shoreline cells to zero", () => {
      const bounds = resolveWaterBounds([-12, -5, 12, 5]);
      // Left half dry (x < -4 => depth -0.5), right half wet (depth 2.0)
      const cpu = new CpuWaveFieldReference(bounds, [48, 32], (x) => (x < -4 ? -0.5 : 2.0), 8.0);
      expect(cpu.coeffs.deepX + cpu.coeffs.deepZ).toBeLessThanOrEqual(0.46 + 1e-9);

      cpu.step([{ u: 0.65, v: 0.5, strength: 0.6, radius: 0.8 }]);
      for (let i = 0; i < 160; i++) {
        cpu.step([]);
      }
      const maxH = cpu.maxAbsHeight();
      expect(Number.isFinite(maxH)).toBe(true);
      expect(maxH).toBeLessThan(1.3);
      // Dry cells stay zeroed
      expect(cpu.heightAt(2, 16)).toBe(0);
      expect(cpu.velocityAt(2, 16)).toBe(0);
    });
  });

  describe("bathymetry baking, repacking, ownership & ContactBus", () => {
    it("omits sampler for uniform depth, validates finite values, and repacks unsupported Float textures", () => {
      const bounds = resolveWaterBounds([-4, -4, 4, 4]);

      const uniform = createBathymetryResource({
        bounds,
        depth: 1.4,
        bakeResolution: [16, 16],
        supportsHalfFloatLinear: true,
        supportsFloatLinear: false,
        isWebGL2: true,
      });
      expect(uniform.encoding).toBe("uniform");
      expect(uniform.texture).toBeNull();
      expect(uniform.sampleDepthCpu(0, 0)).toBe(1.4);
      expect(uniform.isWetCpu(0, 0)).toBe(true);
      expect(uniform.isWetCpu(10, 0)).toBe(false);
      uniform.dispose();

      expect(() =>
        createBathymetryResource({
          bounds,
          depth: Number.NaN,
          bakeResolution: [16, 16],
          supportsHalfFloatLinear: true,
          supportsFloatLinear: false,
          isWebGL2: true,
        }),
      ).toThrow(RangeError);

      expect(() =>
        createBathymetryResource({
          bounds,
          depth: () => Number.POSITIVE_INFINITY,
          bakeResolution: [8, 8],
          supportsHalfFloatLinear: true,
          supportsFloatLinear: false,
          isWebGL2: true,
        }),
      ).toThrow(RangeError);

      // Float32 prebuilt texture without OES_texture_float_linear repacks into normalized u8 signed range
      const rawFloats = new Float32Array([-0.8, 0.0, 1.2, 2.4]);
      const floatTex = new THREE.DataTexture(rawFloats, 2, 2, THREE.RedFormat, THREE.FloatType);
      const floatDisposeSpy = vi.spyOn(floatTex, "dispose");

      const borrowed = createBathymetryResource({
        bounds,
        depth: { texture: floatTex, ownership: "borrow" },
        bakeResolution: [8, 8],
        supportsHalfFloatLinear: true,
        supportsFloatLinear: false,
        isWebGL2: true,
      });
      expect(borrowed.encoding).toBe("normalized-u8");
      expect(borrowed.texture).not.toBe(floatTex);
      expect(borrowed.rangeOffset).toBeCloseTo(-0.8, 5);
      expect(borrowed.rangeScale).toBeCloseTo(3.2, 5);
      expect(borrowed.sampleDepthCpu(-2, -2)).toBeCloseTo(-0.8, 4);
      expect(borrowed.sampleDepthCpu(2, 2)).toBeCloseTo(2.4, 4);
      borrowed.dispose();
      // Borrowed source texture is NEVER disposed
      expect(floatDisposeSpy).not.toHaveBeenCalled();

      // Transfer ownership disposes source texture once on dispose
      const transferred = createBathymetryResource({
        bounds,
        depth: { texture: floatTex, ownership: "transfer" },
        bakeResolution: [8, 8],
        supportsHalfFloatLinear: true,
        supportsFloatLinear: true,
        isWebGL2: true,
      });
      expect(transferred.encoding).toBe("raw");
      expect(transferred.texture?.image.data).toBe(rawFloats);
      expect(transferred.texture?.minFilter).toBe(THREE.LinearFilter);
      expect(floatTex.minFilter).toBe(THREE.NearestFilter);
      expect(floatTex.version).toBe(0);
      const privateTextureDispose = vi.spyOn(transferred.texture!, "dispose");
      transferred.dispose();
      transferred.dispose(); // idempotent
      expect(floatDisposeSpy).toHaveBeenCalledTimes(1);
      expect(privateTextureDispose).toHaveBeenCalledTimes(1);
    });

    it("bakes signed texel centers once and revisits the upload format when sampling support changes", () => {
      const bounds = resolveWaterBounds([-4, 2, 4, 6]);
      const depth = vi.fn((x, z) => x + z - 4);
      const support = { supportsHalfFloatLinear: true, supportsFloatLinear: false, isWebGL2: true };
      const baked = createBathymetryResource({ bounds, depth, bakeResolution: [4, 2], ...support });
      expect(depth.mock.calls).toEqual([
        [-3, 3], [-1, 3], [1, 3], [3, 3],
        [-3, 5], [-1, 5], [1, 5], [3, 5],
      ]);
      expect(baked.texture?.type).toBe(THREE.HalfFloatType);
      expect(baked.sampleDepthCpu(-2, 4)).toBe(-2);
      expect(baked.isWetCpu(0, 4)).toBe(false);
      const half = vi.spyOn(baked.texture!, "dispose");
      baked.configure({ ...support, supportsHalfFloatLinear: false });
      expect(baked.encoding).toBe("normalized-u8");
      expect(baked.sampleDepthCpu(2, 4)).toBe(2);
      expect(half).toHaveBeenCalledTimes(1);
      expect(depth).toHaveBeenCalledTimes(8);
      baked.dispose();

      const texture = new THREE.DataTexture(new Uint16Array([0x7e00]), 1, 1, THREE.RedFormat, THREE.HalfFloatType);
      expect(() => createBathymetryResource({ bounds, depth: { texture }, bakeResolution: [4, 2], ...support }))
        .toThrow("non-finite samples");
    });

    it("filters ContactBus water events within 0.35 m of y and unsubscribes on dispose", () => {
      const env = createMockWebGLRenderer();
      const scene = new THREE.Scene();
      const bus = new ContactBus();
      const water = createReactiveWater(scene, {
        renderer: env.renderer,
        bounds: [-10, -10, 10, 10],
        y: 1.0,
        depth: 1.5,
        tier: "low-capability",
        contacts: { bus },
      });

      const camera = new THREE.PerspectiveCamera(45, 16 / 9, 0.1, 100);
      const mesh = findWaterMesh(water.group);
      const ripples = (mesh.material as THREE.ShaderMaterial).uniforms.uRipples!.value as THREE.Vector4[];

      // Ignored: wrong surface ("stone")
      bus.emit({
        kind: "land",
        tick: 1,
        position: [1, 1.0, 2],
        normal: [0, 1, 0],
        velocity: [0, -3, 0],
        speed: 3,
        surface: "stone",
        intensity: 1,
      });
      // Ignored: water surface but > 0.35 m from y = 1.0
      bus.emit({
        kind: "land",
        tick: 2,
        position: [1, 1.6, 2],
        normal: [0, 1, 0],
        velocity: [0, -3, 0],
        speed: 3,
        surface: "water",
        intensity: 1,
      });
      expect(ripples[0]!.z).toBe(-10);

      // Accepted on its fixed tick even when emitted ahead of the presentation clock.
      water.prepare(camera, { time: 2.0 });
      bus.emit({
        kind: "land",
        tick: 3,
        position: [3, 1.2, -2],
        normal: [0, 1, 0],
        velocity: [0, -4, 0],
        speed: 4,
        surface: "water",
        intensity: 0.8,
      });
      water.stepFixed(1);
      water.stepFixed(2);
      expect(ripples[0]!.z).toBe(-10);
      water.stepFixed(3);
      expect(ripples[0]!.x).toBe(3);
      expect(ripples[0]!.y).toBe(-2);
      expect(ripples[0]!.z).toBeCloseTo(2 * FIXED_DT);

      // Unsubscribe on dispose
      water.dispose();
      bus.emit({
        kind: "land",
        tick: 4,
        position: [5, 1.0, 5],
        normal: [0, 1, 0],
        velocity: [0, -4, 0],
        speed: 4,
        surface: "water",
        intensity: 0.9,
      });
      water.stepFixed(4);
      expect(ripples[1]!.z).toBe(-10);
    });
  });

  describe("3-tier selection, zero software FBOs, state guards, context loss & disposal", () => {
    it("allocates ZERO WebGLRenderTargets on SwiftShader even when HalfFloat is advertised, and on low-capability", () => {
      const rtSetSizeSpy = vi.spyOn(THREE.WebGLRenderTarget.prototype, "setSize");
      const rtDisposeSpy = vi.spyOn(THREE.WebGLRenderTarget.prototype, "dispose");

      const swEnv = createMockWebGLRenderer({
        rendererString: "ANGLE (Google, Vulkan 1.3.0 (SwiftShader Device (Subzero)))",
        hasFloatFbo: true,
      });
      const scene = new THREE.Scene();
      const bedScene = new THREE.Scene();
      const camera = new THREE.PerspectiveCamera(45, 16 / 9, 0.1, 100);

      const water = createReactiveWater(scene, {
        renderer: swEnv.renderer,
        bounds: [-8, -8, 8, 8],
        depth: 1.5,
        tier: "high-desktop", // overridden by software WebGL rasterizer detection!
        optics: { bedScene },
      });

      expect(water.getStatus()).toMatchObject({
        backend: "software",
        tier: "low-capability",
        reason: "software-webgl-renderer",
        refraction: false,
        planarReflection: false,
      });
      // Probe MUST NOT run framebuffer creation when software rasterizer is detected first!
      expect(swEnv.gl.createFramebuffer).not.toHaveBeenCalled();

      water.resize(1280, 720, 2);
      water.addImpulse(0, 0, 0.4, 0.5, { ring: true });
      water.stepFixed(1);
      water.prepare(camera, { time: 0.016 });

      // ZERO offscreen render calls and ZERO render target operations!
      expect(swEnv.renderCalls).not.toHaveBeenCalled();
      expect(swEnv.setRenderTarget).not.toHaveBeenCalled();
      expect(rtSetSizeSpy).not.toHaveBeenCalled();

      water.dispose();
      expect(rtDisposeSpy).not.toHaveBeenCalled();
      expect(scene.children).toHaveLength(0);
    });

    it("falls back cleanly from gpu-full -> gpu-lite on incomplete bed/reflector FBO and -> software on incomplete wave FBO", () => {
      const bedScene = new THREE.Scene();

      // Incomplete bed depth texture -> gpu-lite
      const badBedEnv = createMockWebGLRenderer({ incompleteBedDepthFbo: true });
      const scene1 = new THREE.Scene();
      const w1 = createReactiveWater(scene1, {
        renderer: badBedEnv.renderer,
        bounds: [-8, -8, 8, 8],
        depth: 1.5,
        tier: "high-desktop",
        optics: { bedScene },
      });
      expect(w1.getStatus()).toMatchObject({
        backend: "gpu-lite",
        reason: "incomplete-bed-depth-fbo",
        refraction: false,
        planarReflection: false,
      });
      w1.dispose();

      // Incomplete reflector target -> gpu-lite
      const badReflEnv = createMockWebGLRenderer({ incompleteReflectorFbo: true });
      const scene2 = new THREE.Scene();
      const w2 = createReactiveWater(scene2, {
        renderer: badReflEnv.renderer,
        bounds: [-8, -8, 8, 8],
        depth: 1.5,
        tier: "high-desktop",
      });
      expect(w2.getStatus()).toMatchObject({
        backend: "gpu-lite",
        reason: "incomplete-reflector-fbo",
        planarReflection: false,
      });
      w2.dispose();

      // Incomplete wave target -> software with zero persistent water FBOs
      const badWaveEnv = createMockWebGLRenderer({ incompleteWaveFbo: true });
      const scene3 = new THREE.Scene();
      const w3 = createReactiveWater(scene3, {
        renderer: badWaveEnv.renderer,
        bounds: [-8, -8, 8, 8],
        depth: 1.5,
        tier: "high-desktop",
      });
      expect(w3.getStatus()).toMatchObject({
        backend: "software",
        reason: "incomplete-wave-fbo",
        refraction: false,
        planarReflection: false,
      });
      w3.dispose();
    });

    it("revalidates actual attachments at their working size and recovers at a supported size", () => {
      const env = createMockWebGLRenderer({
        rejectTarget: (target) => target.depthTexture !== null && target.width > 1000,
      });
      const water = createReactiveWater(new THREE.Scene(), {
        renderer: env.renderer, bounds: [-6, -4, 6, 4], depth: 1.2, tier: "high-desktop",
        wave: { resolution: [48, 24] }, optics: { bedScene: new THREE.Scene() },
      });
      const wave = (findWaterMesh(water.group).material as THREE.ShaderMaterial).uniforms.uHeight!.value;
      water.resize(1600, 900);
      expect(water.getStatus()).toMatchObject({ backend: "gpu-lite", reason: "incomplete-bed-depth-fbo" });
      expect((findWaterMesh(water.group).material as THREE.ShaderMaterial).uniforms.uHeight!.value).toBe(wave);
      water.resize(720, 420);
      expect(water.getStatus()).toMatchObject({ backend: "gpu-full", reason: null });
      expect((findWaterMesh(water.group).material as THREE.ShaderMaterial).uniforms.uHeight!.value).toBe(wave);
      water.dispose();
    });

    it("uses the actual viewport for auto tiers and skips HDR probes on an explicitly low tier", () => {
      const env = createMockWebGLRenderer({ width: 1280, height: 720 });
      const create = (tier?: "low-capability") => createReactiveWater(new THREE.Scene(), {
        renderer: env.renderer, bounds: [-6, -4, 6, 4], depth: 1.2, ...(tier ? { tier } : {}),
      });
      const low = create("low-capability");
      expect(env.gl.createFramebuffer).not.toHaveBeenCalled();
      expect(low.getStatus().backend).toBe("software");
      low.dispose();

      const auto = create();
      auto.resize(390, 810);
      expect(auto.getStatus()).toMatchObject({ backend: "gpu-lite", tier: "mobile-portrait" });
      auto.setTier("high-desktop");
      auto.resize(400, 820);
      expect(auto.getStatus()).toMatchObject({ backend: "gpu-full", tier: "high-desktop" });
      auto.dispose();
    });

    it("keeps the active backend retryable if a staged tier change throws", () => {
      const env = createMockWebGLRenderer();
      const water = createReactiveWater(new THREE.Scene(), {
        renderer: env.renderer, bounds: [-6, -4, 6, 4], depth: 1.2, tier: "low-capability",
      });
      const originalMesh = findWaterMesh(water.group);
      env.mock.clear.mockImplementationOnce(() => { throw new Error("host renderer failure"); });
      expect(() => water.setTier("high-desktop")).toThrow("host renderer failure");
      expect(water.getStatus().backend).toBe("software");
      expect(findWaterMesh(water.group)).toBe(originalMesh);
      water.setTier("high-desktop");
      expect(water.getStatus().backend).toBe("gpu-full");
      water.dispose();
    });

    it("restores ALL renderer & GL state via try/finally across normal passes and throwing callbacks", () => {
      let shouldThrowInBed = false;
      const bedScene = new THREE.Scene();
      const env = createMockWebGLRenderer({
        dpr: 2,
        onRender(renderedScene) {
          if (renderedScene === bedScene && shouldThrowInBed) {
            throw new Error("Simulated bed callback failure");
          }
        },
      });
      const scene = new THREE.Scene();
      scene.background = new THREE.Color("#224466");
      const water = createReactiveWater(scene, {
        renderer: env.renderer,
        bounds: [-10, -10, 10, 10],
        depth: 1.2,
        tier: "high-desktop",
        optics: { bedScene },
      });
      expect(water.getStatus()).toMatchObject({
        backend: "gpu-full",
        refraction: false,
        planarReflection: false,
      });

      const hostRt = new THREE.WebGLRenderTarget(512, 512);
      env.renderer.setViewport(10, 20, 640, 360);
      env.renderer.setScissor(4, 8, 300, 200);
      env.renderer.setScissorTest(true);
      env.renderer.setClearColor("#abcdef", 0.42);
      env.mock.xr.enabled = true;
      env.mock.shadowMap.autoUpdate = true;
      env.mock.shadowMap.needsUpdate = true;
      env.mock.toneMapping = THREE.ACESFilmicToneMapping;
      env.mock.toneMappingExposure = 1.25;
      env.renderer.setRenderTarget(hostRt, 3, 2);
      env.renderer.setViewport(2, 5, 31, 39);
      env.renderer.state.viewport(new THREE.Vector4(9, 7, 24, 31));
      env.renderer.state.scissor(new THREE.Vector4(3, 4, 10, 11));
      env.renderer.state.setScissorTest(true);
      env.renderer.state.buffers.color.setMask(false);

      const before = env.getStateSnapshot();
      const camera = new THREE.PerspectiveCamera(45, 16 / 9, 0.1, 100);
      water.addImpulse(0, 0, 0.4, 0.5, { ring: true });
      water.stepFixed(1);
      water.prepare(camera, { time: 0.016 });
      expect(env.getStateSnapshot()).toEqual(before);
      expect(water.getStatus()).toMatchObject({ refraction: true, planarReflection: true });

      // Now throw during bed capture -> renderer state MUST STILL be 100% restored, including water visibility!
      shouldThrowInBed = true;
      expect(() => water.prepare(camera, { time: 0.032 })).toThrow("Simulated bed callback failure");
      expect(env.getStateSnapshot()).toEqual(before);
      expect(water.group.visible).toBe(true);

      // Also test withRestoredRendererState directly on screen target (null) with DPR=2 to prove no double DPR scaling
      env.renderer.setRenderTarget(null);
      env.renderer.setViewport(12, 24, 600, 400);
      env.renderer.setScissor(2, 4, 300, 200);
      env.renderer.setScissorTest(true);
      const screenBefore = env.getStateSnapshot();
      expect(() =>
        withRestoredRendererState(
          env.renderer,
          () => {
            env.renderer.setClearColor("#000000", 0);
            env.renderer.setRenderTarget(hostRt);
            throw new Error("boom");
          },
          { sceneBackground: { scene, background: null } },
        ),
      ).toThrow("boom");
      expect(env.getStateSnapshot()).toEqual(screenBefore);
      expect(scene.background).toEqual(new THREE.Color("#224466"));

      hostRt.dispose();
      water.dispose();
    });

    it("handles webglcontextlost/webglcontextrestored, tier switching, XR/ortho fallback, and zero-leak disposal", () => {
      const env = createMockWebGLRenderer();
      const scene = new THREE.Scene();
      const bedScene = new THREE.Scene();
      const borrowedGeo = new THREE.PlaneGeometry(16, 16, 4, 4);
      const borrowedGeoDisposeSpy = vi.spyOn(borrowedGeo, "dispose");
      const lighting = createCelLightingController({ sunDir: [0.3, 0.8, 0.5] });

      const water = createReactiveWater(scene, {
        renderer: env.renderer,
        bounds: [-8, -8, 8, 8],
        depth: (x, z) => 1.5 - 0.05 * Math.hypot(x, z),
        surface: { geometry: borrowedGeo },
        tier: "high-desktop",
        optics: { bedScene },
        lighting,
      });
      expect(water.getStatus().backend).toBe("gpu-full");

      // Orthographic camera disables bed/planar optics cleanly for that frame
      const ortho = new THREE.OrthographicCamera(-5, 5, 5, -5, 0.1, 100);
      water.prepare(ortho, { time: 0.1 });
      expect(water.getStatus()).toMatchObject({
        backend: "gpu-full",
        refraction: false,
        planarReflection: false,
      });

      // Perspective camera re-enables optics cleanly
      const persp = new THREE.PerspectiveCamera(45, 16 / 9, 0.1, 100);
      water.prepare(persp, { time: 0.2 });
      expect(water.getStatus()).toMatchObject({
        backend: "gpu-full",
        refraction: true,
        planarReflection: true,
      });
      env.mock.capabilities.reverseDepthBuffer = true;
      water.prepare(persp, { time: 0.25 });
      expect(water.getStatus()).toMatchObject({ refraction: false, planarReflection: false });
      env.mock.capabilities.reverseDepthBuffer = false;
      env.mock.capabilities.logarithmicDepthBuffer = true;
      water.prepare(persp, { time: 0.26 });
      expect(water.getStatus()).toMatchObject({ refraction: false, planarReflection: false });
      env.mock.capabilities.logarithmicDepthBuffer = false;

      // Context loss prevents default, transitions to "lost", pauses draws
      const lostEvent = new Event("webglcontextlost", { cancelable: true });
      env.setContextLost(true);
      env.canvas.dispatchEvent(lostEvent);
      expect(lostEvent.defaultPrevented).toBe(true);
      expect(water.getStatus()).toMatchObject({
        backend: "lost",
        reason: "webgl-context-lost",
      });
      const renderCountWhileLost = env.renderCalls.mock.calls.length;
      water.stepFixed(2);
      water.prepare(persp, { time: 0.3 });
      expect(env.renderCalls.mock.calls.length).toBe(renderCountWhileLost);

      // Context restored reprobes and rebuilds cleanly
      env.setContextLost(false);
      env.canvas.dispatchEvent(new Event("webglcontextrestored"));
      expect(water.getStatus().backend).toBe("gpu-full");

      // Tier switch high-desktop -> balanced-laptop -> low-capability -> high-desktop
      water.setTier("balanced-laptop");
      expect(water.getStatus().backend).toBe("gpu-lite");
      water.setTier("low-capability");
      expect(water.getStatus().backend).toBe("software");
      water.setTier("high-desktop");
      expect(water.getStatus().backend).toBe("gpu-full");

      // Idempotent disposal removes listeners, detaches group, never disposes borrowed geometry
      water.dispose();
      water.dispose();
      expect(scene.children).toHaveLength(0);
      expect(borrowedGeoDisposeSpy).not.toHaveBeenCalled();
      expect(env.removeListenerSpy).toHaveBeenCalledWith("webglcontextlost", expect.any(Function));
      expect(env.removeListenerSpy).toHaveBeenCalledWith("webglcontextrestored", expect.any(Function));
      borrowedGeo.dispose();
    });

    it("disposes every owned GPU resource exactly once (no redundant Reflector target or depthTexture double-disposal)", () => {
      const env = createMockWebGLRenderer();
      const scene = new THREE.Scene();
      const bedScene = new THREE.Scene();
      const disposedTargets = new Map<THREE.WebGLRenderTarget, number>();
      const origDispose = THREE.WebGLRenderTarget.prototype.dispose;
      vi.spyOn(THREE.WebGLRenderTarget.prototype, "dispose").mockImplementation(function (
        this: THREE.WebGLRenderTarget,
      ) {
        disposedTargets.set(this, (disposedTargets.get(this) ?? 0) + 1);
        return origDispose.call(this);
      });

      const water = createReactiveWater(scene, {
        renderer: env.renderer,
        bounds: [-8, -8, 8, 8],
        depth: 1.2,
        tier: "high-desktop",
        optics: { bedScene },
      });
      water.dispose();

      // 2 wave ping-pong targets + 1 bed target + 1 reflector target = 4 owned targets, each disposed ONCE!
      expect(disposedTargets.size).toBe(4);
      for (const count of disposedTargets.values()) {
        expect(count).toBe(1);
      }
      invalidateReactiveWaterProbeCache(env.renderer);
    });

    it("guards Reflector onBeforeRender against exceptions and re-entrant recursion, and preserves wave state when step render throws", () => {
      let throwOnWave = false;
      let throwOnMirror = false;
      const hostScene = new THREE.Scene();
      hostScene.background = new THREE.Color("#336699");
      const env = createMockWebGLRenderer({
        onRender(renderedScene) {
          if (renderedScene === hostScene && throwOnMirror) {
            throw new Error("Simulated mirror scene failure");
          }
          if (renderedScene !== hostScene && throwOnWave) {
            throw new Error("Simulated wave step failure");
          }
        },
      });
      const waterA = createReactiveWater(hostScene, {
        renderer: env.renderer,
        bounds: [-8, -8, 8, 8],
        depth: 1.2,
        tier: "high-desktop",
      });
      const waterB = createReactiveWater(hostScene, {
        renderer: env.renderer,
        bounds: [10, -8, 26, 8],
        depth: 1.2,
        tier: "high-desktop",
      });

      const camera = new THREE.PerspectiveCamera(45, 16 / 9, 0.1, 100);
      camera.position.set(0, 6, 10);
      camera.lookAt(0, 0, 0);
      camera.updateMatrixWorld(true);

      const meshA = findWaterMesh(waterA.group);
      const meshB = findWaterMesh(waterB.group);
      meshA.updateMatrixWorld(true);
      meshB.updateMatrixWorld(true);

      // 1. Wave step throw does NOT commit step or corrupt front/back texture
      const matA = meshA.material as THREE.ShaderMaterial;
      const beforeWaveTex = matA.uniforms.uHeight!.value;
      waterA.addImpulse(0, 0, 0.4, 0.5);
      waterA.stepFixed(1);
      throwOnWave = true;
      expect(() => waterA.prepare(camera, { time: 0.016 })).toThrow("Simulated wave step failure");
      expect(matA.uniforms.uHeight!.value).toBe(beforeWaveTex);
      throwOnWave = false;
      // Retry succeeds and commits the queued step cleanly
      waterA.prepare(camera, { time: 0.016 });
      expect(matA.uniforms.uHeight!.value).not.toBe(beforeWaveTex);

      // 2. Reflector onBeforeRender throw restores scene.background, clearColor, and meshA.visible = true
      waterA.setPalette({ sky: "#88aacc" }); // invalidates mirror
      throwOnMirror = true;
      const beforeMirror = env.getStateSnapshot();
      expect(() =>
        meshA.onBeforeRender(env.renderer, hostScene, camera, meshA.geometry, meshA.material as THREE.Material, null as never),
      ).toThrow("Simulated mirror scene failure");
      expect(meshA.visible).toBe(true);
      expect(hostScene.background).toEqual(new THREE.Color("#336699"));
      expect(env.getStateSnapshot()).toEqual(beforeMirror);
      throwOnMirror = false;

      // 3. Re-entrant planar reflection from sibling water instance inside Reflector pass is blocked cleanly
      let nestedMirrorDraws = 0;
      const origOnRender = env.mock.render;
      env.mock.render = vi.fn((s: THREE.Scene, c: THREE.Camera) => {
        if (s === hostScene) {
          const callsBefore = nestedMirrorDraws;
          meshB.onBeforeRender(env.renderer, hostScene, c, meshB.geometry, meshB.material as THREE.Material, null as never);
          expect(nestedMirrorDraws).toBe(callsBefore);
          nestedMirrorDraws += 1;
        }
        origOnRender(s, c);
      });
      waterA.setPalette({ shallow: "#4499aa" });
      waterB.setPalette({ shallow: "#4499aa" });
      meshA.onBeforeRender(env.renderer, hostScene, camera, meshA.geometry, meshA.material as THREE.Material, null as never);
      expect(nestedMirrorDraws).toBe(1);

      waterA.dispose();
      waterB.dispose();
      expect(hostScene.children).toHaveLength(0);
    });

    it("survives repeated create/resize/downgrade/dispose cycles without leaking targets or listeners", () => {
      const env = createMockWebGLRenderer();
      const scene = new THREE.Scene();
      const bedScene = new THREE.Scene();
      const camera = new THREE.PerspectiveCamera(45, 16 / 9, 0.1, 100);

      for (let cycle = 0; cycle < 5; cycle++) {
        const water = createReactiveWater(scene, {
          renderer: env.renderer,
          bounds: [-6, -6, 6, 6],
          depth: (x, z) => 1.0 + 0.1 * Math.sin(x + z),
          tier: "high-desktop",
          optics: { bedScene },
          caustics: { intensity: 0.3, turbidity: 0.05 },
        });
        water.resize(800 + cycle * 40, 600, 1.5);
        water.addImpulse(0, 0, 0.3, 0.4, { ring: true });
        water.stepFixed(1);
        water.prepare(camera, { time: 0.016 });
        water.setTier("balanced-laptop");
        water.prepare(camera, { time: 0.032 });
        water.setTier("low-capability");
        water.prepare(camera, { time: 0.048 });
        water.dispose();
      }
      expect(scene.children).toHaveLength(0);
      expect(env.addListenerSpy.mock.calls.length).toBe(env.removeListenerSpy.mock.calls.length);
    });
  });

  describe("Option A analytical shallow-water caustics math & shader contract", () => {
    it("matches finite-differenced Snell projection for oblique sunlight and a rectangular mixed-curvature stencil", () => {
      const light = new THREE.Vector3(.42, .85, -.31).normalize();
      const dx = .23, dz = .37, depth = .7, eta = 1 / 1.333;
      const h = (x: number, z: number, mixed = .11) => .04 - .16 * x * x + mixed * x * z - .21 * z * z;
      const hit = (x: number, z: number, mixed: number) => {
        const N = new THREE.Vector3(.32 * x - mixed * z, 1, -mixed * x + .42 * z).normalize();
        const mu = N.dot(light);
        const refracted = light.clone().multiplyScalar(-eta)
          .addScaledVector(N, eta * mu - Math.sqrt(1 - eta * eta * (1 - mu * mu)));
        const distance = (depth + h(x, z, mixed)) / -refracted.y;
        return new THREE.Vector2(x + refracted.x * distance, z + refracted.z * distance);
      };
      const eps = 1e-5;
      const columns = (mixed: number) => [
        hit(eps, 0, mixed).sub(hit(-eps, 0, mixed)).multiplyScalar(.5 / eps),
        hit(0, eps, mixed).sub(hit(0, -eps, mixed)).multiplyScalar(.5 / eps),
      ] as const;
      const [Jx, Jz] = columns(.11);
      const [liteJx, liteJz] = columns(0);
      const options = {
        hC: h(0, 0), hE: h(dx, 0), hW: h(-dx, 0), hS: h(0, dz), hN: h(0, -dz),
        hPP: h(dx, dz), hPM: h(dx, -dz), hMP: h(-dx, dz), hMM: h(-dx, -dz),
        dx, dz, depth, sunDir: light.toArray(), intensity: .5, receiverMaxRgb: .4,
      };
      const full = evaluateAnalyticalCausticsCpu(options);
      const lite = evaluateAnalyticalCausticsCpu({ ...options, mode: "lite" });
      expect(full.j).toBeCloseTo(Jx.x * Jz.y - Jx.y * Jz.x, 7);
      expect(lite.j).toBeCloseTo(liteJx.x + liteJz.y - 1, 7);
      expect(full.j).not.toBeCloseTo(lite.j, 3);
    });

    it("is neutral on flat water, focuses on convex crests, rejects concave troughs, and respects depth/turbidity/sun/headroom caps", () => {
      // Flat water => j = 1, focus = 0, focusGain = 0
      const flat = evaluateAnalyticalCausticsCpu({
        hC: 0, hE: 0, hW: 0, hS: 0, hN: 0, hPP: 0, hPM: 0, hMP: 0, hMM: 0,
        dx: 0.2, dz: 0.2, depth: 0.7, sunDir: [0, 1, 0], intensity: 0.8, receiverMaxRgb: 0.35,
      });
      expect(flat.j).toBeCloseTo(1, 6);
      expect(flat.focus).toBe(0);
      expect(flat.focusGain).toBe(0);
      expect(flat.totalGain).toBe(0);

      // Convex wave crest => Hxx < 0, Hzz < 0 => j < 1 => focus > 0!
      const crestFull = evaluateAnalyticalCausticsCpu({
        hC: 0.08, hE: 0.04, hW: 0.04, hS: 0.04, hN: 0.04,
        hPP: 0.02, hPM: 0.02, hMP: 0.02, hMM: 0.02,
        dx: 0.2, dz: 0.2, depth: 0.75, sunDir: [-0.3, 0.9, -0.3], intensity: 0.7, receiverMaxRgb: 0.3,
        mode: "full",
      });
      expect(crestFull.j).toBeLessThan(1);
      expect(crestFull.focus).toBeGreaterThan(0.1);
      expect(crestFull.focusGain).toBeGreaterThan(0.05);
      expect(crestFull.totalGain).toBeGreaterThan(0.05);
      expect(crestFull.totalGain).toBeLessThanOrEqual(0.25);

      // Lite 5-tap trace also focuses on convex crest
      const crestLite = evaluateAnalyticalCausticsCpu({
        hC: 0.08, hE: 0.04, hW: 0.04, hS: 0.04, hN: 0.04,
        dx: 0.2, dz: 0.2, depth: 0.75, sunDir: [-0.3, 0.9, -0.3], intensity: 0.7, receiverMaxRgb: 0.3,
        mode: "lite",
      });
      expect(crestLite.j).toBeLessThan(1);
      expect(crestLite.focus).toBeGreaterThan(0.1);

      // Concave trough => j > 1 => focus = 0
      const trough = evaluateAnalyticalCausticsCpu({
        hC: -0.08, hE: -0.04, hW: -0.04, hS: -0.04, hN: -0.04,
        hPP: -0.02, hPM: -0.02, hMP: -0.02, hMM: -0.02,
        dx: 0.2, dz: 0.2, depth: 0.75, sunDir: [0, 1, 0], intensity: 0.7, receiverMaxRgb: 0.3,
      });
      expect(trough.j).toBeGreaterThan(1);
      expect(trough.focus).toBe(0);

      // Deep water (>= 2.5 m), turbid water (turbidity = 1), low sun (mu <= 0.06) all attenuate to 0
      const deep = evaluateAnalyticalCausticsCpu({
        hC: 0.08, hE: 0.04, hW: 0.04, hS: 0.04, hN: 0.04,
        dx: 0.2, dz: 0.2, depth: 2.6, sunDir: [0, 1, 0], intensity: 0.8, receiverMaxRgb: 0.3,
      });
      expect(deep.totalGain).toBe(0);

      const turbid = evaluateAnalyticalCausticsCpu({
        hC: 0.08, hE: 0.04, hW: 0.04, hS: 0.04, hN: 0.04,
        dx: 0.2, dz: 0.2, depth: 0.75, sunDir: [0, 1, 0], intensity: 0.8, turbidity: 1.0, receiverMaxRgb: 0.3,
      });
      expect(turbid.totalGain).toBe(0);

      const lowSun = evaluateAnalyticalCausticsCpu({
        hC: 0.08, hE: 0.04, hW: 0.04, hS: 0.04, hN: 0.04,
        dx: 0.2, dz: 0.2, depth: 0.75, sunDir: [0.999, 0.04, 0], intensity: 0.8, receiverMaxRgb: 0.3,
      });
      expect(lowSun.totalGain).toBe(0);

      // Bright-daylight non-clipping exposure headroom cap prevents washout
      const brightDaylight = evaluateAnalyticalCausticsCpu({
        hC: 0.08, hE: 0.03, hW: 0.03, hS: 0.03, hN: 0.03,
        dx: 0.2, dz: 0.2, depth: 0.75, sunDir: [0, 1, 0], intensity: 1.5,
        receiverMaxRgb: 0.86, exposure: 1.0, shimmer: 1.0,
      });
      expect(brightDaylight.totalGain).toBeLessThanOrEqual(brightDaylight.headroomCap + 1e-9);
      expect(0.86 * (1 + brightDaylight.totalGain)).toBeLessThanOrEqual(0.9 + 1e-6);

      // Shimmer alone never exceeds 0.02
      const shimmerOnly = evaluateAnalyticalCausticsCpu({
        hC: 0, hE: 0, hW: 0, hS: 0, hN: 0,
        dx: 0.2, dz: 0.2, depth: 0.7, sunDir: [0, 1, 0], intensity: 2.0,
        receiverMaxRgb: 0.2, shimmer: 1.0,
      });
      expect(shimmerOnly.shimmerGain).toBeGreaterThan(0);
      expect(shimmerOnly.shimmerGain).toBeLessThanOrEqual(0.02 + 1e-9);
    });

    it("compiles caustics and unused style hooks completely out when disabled, and tiers shaders across full/lite/software", () => {
      const env = createMockWebGLRenderer();
      const baseOpts = (overrides: Partial<ReactiveWaterOptions>): ReactiveWaterOptions => ({
        renderer: env.renderer,
        bounds: [-8, -8, 8, 8],
        depth: 1.2,
        ...overrides,
      });

      // Caustics off + no style => zero caustic code, zero cutout/bowFoam code
      const sceneOff = new THREE.Scene();
      const wOff = createReactiveWater(sceneOff, baseOpts({ tier: "high-desktop", caustics: false }));
      const fragOff = (findWaterMesh(wOff.group).material as THREE.ShaderMaterial).fragmentShader;
      expect(fragOff).not.toContain("evalAnalyticalCaustics");
      expect(fragOff).not.toContain("evalCausticShimmerOnly");
      expect(fragOff).not.toContain("waterCutout");
      expect(fragOff).not.toContain("bowFoam");
      expect((findWaterMesh(wOff.group).material as THREE.ShaderMaterial).uniforms).not.toHaveProperty("uCausticsIntensity");
      wOff.dispose();

      // Caustics on, gpu-full => 9-tap full Jacobian determinant
      const sceneFull = new THREE.Scene();
      const wFull = createReactiveWater(
        sceneFull,
        baseOpts({ tier: "high-desktop", caustics: { intensity: 0.4, turbidity: 0.1 } }),
      );
      const fullMat = findWaterMesh(wFull.group).material as THREE.ShaderMaterial;
      expect(fullMat.fragmentShader).toContain("evalAnalyticalCaustics");
      expect(fullMat.fragmentShader).toContain("float hPP =");
      expect(fullMat.fragmentShader).toContain("J00 * J11 - J01 * J10");

      // reducedMotion freezes uCausticsTime
      const camera = new THREE.PerspectiveCamera(45, 16 / 9, 0.1, 100);
      wFull.prepare(camera, { time: 1.5, reducedMotion: false });
      expect(fullMat.uniforms.uCausticsTime!.value).toBe(1.5);
      wFull.prepare(camera, { time: 3.0, reducedMotion: true });
      expect(fullMat.uniforms.uCausticsTime!.value).toBe(1.5);
      wFull.dispose();

      // Caustics on, gpu-lite => 5-tap trace approximation (no diagonal taps!)
      const sceneLite = new THREE.Scene();
      const wLite = createReactiveWater(
        sceneLite,
        baseOpts({ tier: "balanced-laptop", caustics: { intensity: 0.4 } }),
      );
      const fragLite = (findWaterMesh(wLite.group).material as THREE.ShaderMaterial).fragmentShader;
      expect(fragLite).toContain("evalAnalyticalCaustics");
      expect(fragLite).toContain("1.0 + dot(A0, g) + effD * (Kxx * Hxx + Kzz * Hzz)");
      expect(fragLite).not.toContain("float hPP =");
      wLite.dispose();

      // Caustics on, software => shimmer-only with ZERO wave-field texture fetches!
      const sceneSw = new THREE.Scene();
      const wSw = createReactiveWater(
        sceneSw,
        baseOpts({ tier: "low-capability", caustics: { intensity: 0.4 } }),
      );
      const fragSw = (findWaterMesh(wSw.group).material as THREE.ShaderMaterial).fragmentShader;
      expect(fragSw).toContain("evalCausticShimmerOnly");
      expect(fragSw).not.toContain("uHeight");
      expect(fragSw).not.toContain("evalAnalyticalCaustics");
      wSw.dispose();
    });
  });
});
