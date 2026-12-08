import * as THREE from "three";
import { isSoftwareWebGlContext, probeHalfFloatTargets } from "../half-float-targets.js";

export interface ReactiveWaterCapabilities {
  readonly isWebGL2: boolean;
  readonly isSoftware: boolean;
  readonly contextLost: boolean;
  readonly maxTextureSize: number;
  readonly halfFloatSupported: boolean;
  readonly waveTargetSupported: boolean;
  readonly halfFloatLinearSupported: boolean;
  readonly floatLinearSupported: boolean;
  readonly bedDepthTextureSupported: boolean;
  readonly reflectorTargetSupported: boolean;
  readonly reason: string | null;
}

interface CachedProbeEntry {
  readonly generation: number;
  readonly context: WebGLRenderingContext | WebGL2RenderingContext | null;
  readonly capabilities: ReactiveWaterCapabilities;
}

const probeCache = new WeakMap<THREE.WebGLRenderer, CachedProbeEntry>();
const contextGenerationMap = new WeakMap<THREE.WebGLRenderer, number>();
const activeReflectionRenderers = new WeakSet<THREE.WebGLRenderer>();

export function bumpRendererContextGeneration(renderer: THREE.WebGLRenderer): number {
  const next = (contextGenerationMap.get(renderer) ?? 0) + 1;
  contextGenerationMap.set(renderer, next);
  probeCache.delete(renderer);
  return next;
}

export function getRendererContextGeneration(renderer: THREE.WebGLRenderer): number {
  return contextGenerationMap.get(renderer) ?? 0;
}

export function invalidateReactiveWaterProbeCache(renderer: THREE.WebGLRenderer): void {
  probeCache.delete(renderer);
}

export function tryEnterPlanarReflectionGuard(renderer: THREE.WebGLRenderer): boolean {
  if (activeReflectionRenderers.has(renderer)) return false;
  activeReflectionRenderers.add(renderer);
  return true;
}

export function leavePlanarReflectionGuard(renderer: THREE.WebGLRenderer): void {
  activeReflectionRenderers.delete(renderer);
}

function checkGlFramebuffer(
  gl: WebGL2RenderingContext,
  setup: (fb: WebGLFramebuffer, size: number) => () => void,
): boolean {
  const fb = gl.createFramebuffer();
  if (!fb) return false;
  let cleanup: (() => void) | null = null;
  try {
    gl.bindFramebuffer(gl.FRAMEBUFFER, fb);
    cleanup = setup(fb, 4);
    return gl.checkFramebufferStatus(gl.FRAMEBUFFER) === gl.FRAMEBUFFER_COMPLETE;
  } catch {
    return false;
  } finally {
    try {
      cleanup?.();
    } catch {
      // Ignore partial probe cleanup errors
    }
    try {
      gl.deleteFramebuffer(fb);
    } catch {
      // Ignore partial probe cleanup errors
    }
  }
}

function safeGetGlParameter<T>(gl: WebGL2RenderingContext, pname: number | undefined, fallback: T): T {
  if (typeof pname !== "number") return fallback;
  try {
    const value = gl.getParameter(pname);
    return value === undefined ? fallback : (value as T);
  } catch {
    return fallback;
  }
}

export function probeReactiveWaterCapabilities(
  renderer: THREE.WebGLRenderer,
  options?: { bypassCache?: boolean },
): ReactiveWaterCapabilities {
  const generation = getRendererContextGeneration(renderer);
  let rawGl: WebGLRenderingContext | WebGL2RenderingContext | null = null;
  try {
    rawGl = typeof renderer.getContext === "function"
      ? (renderer.getContext() as WebGLRenderingContext | WebGL2RenderingContext | null)
      : null;
  } catch {
    rawGl = null;
  }

  const contextLost = Boolean(
    rawGl && typeof rawGl.isContextLost === "function" && rawGl.isContextLost(),
  );
  if (contextLost) {
    return {
      isWebGL2: Boolean(renderer.capabilities?.isWebGL2),
      isSoftware: false,
      contextLost: true,
      maxTextureSize: 2048,
      halfFloatSupported: false,
      waveTargetSupported: false,
      halfFloatLinearSupported: false,
      floatLinearSupported: false,
      bedDepthTextureSupported: false,
      reflectorTargetSupported: false,
      reason: "webgl-context-lost",
    };
  }

  if (!options?.bypassCache) {
    const cached = probeCache.get(renderer);
    if (cached && cached.generation === generation && cached.context === rawGl) {
      return cached.capabilities;
    }
  }

  // Always check software rasterizer BEFORE running GPU FBO probes.
  if (isSoftwareWebGlContext(rawGl)) {
    const result: ReactiveWaterCapabilities = {
      isWebGL2: Boolean(renderer.capabilities?.isWebGL2),
      isSoftware: true,
      contextLost: false,
      maxTextureSize: Math.max(
        256,
        Math.min(4096, Number(rawGl ? safeGetGlParameter(rawGl as WebGL2RenderingContext, rawGl.MAX_TEXTURE_SIZE, 2048) : 2048) || 2048),
      ),
      halfFloatSupported: false,
      waveTargetSupported: false,
      halfFloatLinearSupported: Boolean(renderer.capabilities?.isWebGL2),
      floatLinearSupported: Boolean(rawGl?.getExtension?.("OES_texture_float_linear")),
      bedDepthTextureSupported: false,
      reflectorTargetSupported: false,
      reason: "software-webgl-renderer",
    };
    probeCache.set(renderer, { generation, context: rawGl, capabilities: result });
    return result;
  }

  if (
    !renderer.capabilities?.isWebGL2 ||
    !rawGl ||
    typeof renderer.setRenderTarget !== "function" ||
    typeof renderer.render !== "function"
  ) {
    const result: ReactiveWaterCapabilities = {
      isWebGL2: false,
      isSoftware: false,
      contextLost: false,
      maxTextureSize: 1024,
      halfFloatSupported: false,
      waveTargetSupported: false,
      halfFloatLinearSupported: false,
      floatLinearSupported: false,
      bedDepthTextureSupported: false,
      reflectorTargetSupported: false,
      reason: "webgl2-required",
    };
    probeCache.set(renderer, { generation, context: rawGl, capabilities: result });
    return result;
  }

  const gl = rawGl as WebGL2RenderingContext;
  const maxTexRaw = Number(safeGetGlParameter(gl, gl.MAX_TEXTURE_SIZE, 2048));
  const maxTextureSize = Number.isFinite(maxTexRaw) && maxTexRaw >= 64 ? Math.floor(maxTexRaw) : 2048;

  const hasFloatColorExt = Boolean(
    typeof gl.getExtension === "function" &&
      (gl.getExtension("EXT_color_buffer_float") || gl.getExtension("EXT_color_buffer_half_float")),
  );
  const floatLinearSupported = Boolean(typeof gl.getExtension === "function" && gl.getExtension("OES_texture_float_linear"));
  // WebGL2 core guarantees linear filtering for HALF_FLOAT textures (RGBA16F / R16F).
  const halfFloatLinearSupported = true;

  if (!hasFloatColorExt) {
    const result: ReactiveWaterCapabilities = {
      isWebGL2: true,
      isSoftware: false,
      contextLost: false,
      maxTextureSize,
      halfFloatSupported: false,
      waveTargetSupported: false,
      halfFloatLinearSupported,
      floatLinearSupported,
      bedDepthTextureSupported: false,
      reflectorTargetSupported: false,
      reason: "webgl2-no-float-fbo",
    };
    probeCache.set(renderer, { generation, context: rawGl, capabilities: result });
    return result;
  }

  // Note: probeHalfFloatTargets checks RGBA16F WITH a depth renderbuffer (matching Reflector).
  // The wave ping-pong target uses RGBA16F WITHOUT depth, so probe it independently first so
  // GPUs with working no-depth HalfFloat targets still qualify for gpu-lite.
  const baseDepthHdrProbe = probeHalfFloatTargets(renderer, 0);

  const drawBinding = safeGetGlParameter<WebGLFramebuffer | null>(gl, gl.DRAW_FRAMEBUFFER_BINDING, null);
  const readBinding = safeGetGlParameter<WebGLFramebuffer | null>(gl, gl.READ_FRAMEBUFFER_BINDING, null);
  const rbBinding = safeGetGlParameter<WebGLRenderbuffer | null>(gl, gl.RENDERBUFFER_BINDING, null);
  const texBinding = safeGetGlParameter<WebGLTexture | null>(gl, gl.TEXTURE_BINDING_2D, null);

  let waveTargetSupported = false;
  let bedDepthTextureSupported = false;
  let reflectorTargetSupported = false;
  let reason: string | null = null;

  try {
    // 1. Verify actual wave ping-pong target: RGBA16F + LINEAR filtering + NO depth attachment
    waveTargetSupported = checkGlFramebuffer(gl, (_fb, size) => {
      const tex = gl.createTexture();
      if (!tex) throw new Error("no-wave-texture");
      gl.bindTexture(gl.TEXTURE_2D, tex);
      if (typeof gl.texParameteri === "function") {
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      }
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA16F, size, size, 0, gl.RGBA, gl.HALF_FLOAT, null);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0);
      return () => {
        gl.deleteTexture(tex);
      };
    });

    if (!waveTargetSupported) {
      reason = "incomplete-wave-fbo";
    } else {
      // 2. Verify reflector target: RGBA16F color texture + DEPTH_COMPONENT24 renderbuffer
      reflectorTargetSupported =
        baseDepthHdrProbe.supported &&
        checkGlFramebuffer(gl, (_fb, size) => {
          const tex = gl.createTexture();
          const depthRb = gl.createRenderbuffer();
          if (!tex || !depthRb) {
            if (tex) gl.deleteTexture(tex);
            if (depthRb) gl.deleteRenderbuffer(depthRb);
            throw new Error("no-reflector-attachments");
          }
          gl.bindTexture(gl.TEXTURE_2D, tex);
          if (typeof gl.texParameteri === "function") {
            gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
            gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
          }
          gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA16F, size, size, 0, gl.RGBA, gl.HALF_FLOAT, null);
          gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0);
          gl.bindRenderbuffer(gl.RENDERBUFFER, depthRb);
          gl.renderbufferStorage(gl.RENDERBUFFER, gl.DEPTH_COMPONENT24, size, size);
          gl.framebufferRenderbuffer(gl.FRAMEBUFFER, gl.DEPTH_ATTACHMENT, gl.RENDERBUFFER, depthRb);
          return () => {
            gl.deleteTexture(tex);
            gl.deleteRenderbuffer(depthRb);
          };
        });

      // 3. Verify sampled bed capture target: RGBA16F color texture + DEPTH_COMPONENT24 UNSIGNED_INT depth texture
      bedDepthTextureSupported = checkGlFramebuffer(gl, (_fb, size) => {
        const colorTex = gl.createTexture();
        const depthTex = gl.createTexture();
        if (!colorTex || !depthTex) {
          if (colorTex) gl.deleteTexture(colorTex);
          if (depthTex) gl.deleteTexture(depthTex);
          throw new Error("no-bed-attachments");
        }
        gl.bindTexture(gl.TEXTURE_2D, colorTex);
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA16F, size, size, 0, gl.RGBA, gl.HALF_FLOAT, null);
        gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, colorTex, 0);

        gl.bindTexture(gl.TEXTURE_2D, depthTex);
        if (typeof gl.texParameteri === "function") {
          gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
          gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
        }
        const depthInternal = gl.DEPTH_COMPONENT24 ?? 0x81a6;
        const depthFormat = gl.DEPTH_COMPONENT ?? 0x1902;
        const depthType = gl.UNSIGNED_INT ?? 0x1405;
        gl.texImage2D(gl.TEXTURE_2D, 0, depthInternal, size, size, 0, depthFormat, depthType, null);
        gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.DEPTH_ATTACHMENT, gl.TEXTURE_2D, depthTex, 0);
        return () => {
          gl.deleteTexture(colorTex);
          gl.deleteTexture(depthTex);
        };
      });
    }
  } finally {
    try {
      if (typeof gl.bindFramebuffer === "function") {
        gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, drawBinding);
        gl.bindFramebuffer(gl.READ_FRAMEBUFFER, readBinding);
      }
      if (typeof gl.bindRenderbuffer === "function") {
        gl.bindRenderbuffer(gl.RENDERBUFFER, rbBinding);
      }
      if (typeof gl.bindTexture === "function") {
        gl.bindTexture(gl.TEXTURE_2D, texBinding);
      }
    } catch {
      // Ignore mock cleanup failures
    }
  }

  const result: ReactiveWaterCapabilities = {
    isWebGL2: true,
    isSoftware: false,
    contextLost: false,
    maxTextureSize,
    halfFloatSupported: waveTargetSupported || baseDepthHdrProbe.supported,
    waveTargetSupported,
    halfFloatLinearSupported,
    floatLinearSupported,
    bedDepthTextureSupported,
    reflectorTargetSupported,
    reason,
  };
  probeCache.set(renderer, { generation, context: rawGl, capabilities: result });
  return result;
}

export interface RendererStateGuardExtra {
  readonly sceneBackground?: {
    readonly scene: THREE.Scene;
    readonly background: THREE.Scene["background"];
  };
  readonly hiddenObjects?: readonly THREE.Object3D[];
}

/**
 * Strictly saves and restores WebGLRenderer + GL state across private offscreen passes
 * (wave init/reset/step, bed capture, planar reflection), avoiding double DPR viewport scaling
 * and guaranteeing cleanup even when a render or user callback throws.
 */
export function withRestoredRendererState<T>(
  renderer: THREE.WebGLRenderer,
  fn: () => T,
  extra?: RendererStateGuardExtra,
): T {
  const prevTarget = typeof renderer.getRenderTarget === "function" ? renderer.getRenderTarget() : null;
  const prevCubeFace = typeof renderer.getActiveCubeFace === "function" ? renderer.getActiveCubeFace() : 0;
  const prevMipLevel = typeof renderer.getActiveMipmapLevel === "function" ? renderer.getActiveMipmapLevel() : 0;

  const hasViewportApi =
    typeof renderer.getViewport === "function" && typeof renderer.setViewport === "function";
  const prevLogicalViewport = hasViewportApi ? renderer.getViewport(new THREE.Vector4()) : null;
  const prevCurrentViewport =
    typeof renderer.getCurrentViewport === "function"
      ? renderer.getCurrentViewport(new THREE.Vector4())
      : null;

  const hasScissorApi =
    typeof renderer.getScissor === "function" && typeof renderer.setScissor === "function";
  const prevLogicalScissor = hasScissorApi ? renderer.getScissor(new THREE.Vector4()) : null;
  const hasScissorTestApi =
    typeof renderer.getScissorTest === "function" && typeof renderer.setScissorTest === "function";
  const prevScissorTest = hasScissorTestApi ? renderer.getScissorTest() : false;

  const hasClearApi =
    typeof renderer.getClearColor === "function" &&
    typeof renderer.getClearAlpha === "function" &&
    typeof renderer.setClearColor === "function";
  const prevClearColor = hasClearApi ? renderer.getClearColor(new THREE.Color()) : null;
  const prevClearAlpha = hasClearApi ? renderer.getClearAlpha() : 1;

  const prevAutoClear = renderer.autoClear;
  const prevAutoClearColor = renderer.autoClearColor;
  const prevAutoClearDepth = renderer.autoClearDepth;
  const prevAutoClearStencil = renderer.autoClearStencil;
  const prevToneMapping = renderer.toneMapping;
  const prevToneMappingExposure = renderer.toneMappingExposure;
  const prevOutputColorSpace = renderer.outputColorSpace;

  const hasXr = Boolean(renderer.xr && typeof renderer.xr === "object" && "enabled" in renderer.xr);
  const prevXrEnabled = hasXr ? renderer.xr.enabled : false;
  const hasShadowMap = Boolean(
    renderer.shadowMap && typeof renderer.shadowMap === "object" && "autoUpdate" in renderer.shadowMap,
  );
  const prevShadowAutoUpdate = hasShadowMap ? renderer.shadowMap.autoUpdate : true;

  let prevDepthMask: boolean | null = null;
  try {
    const gl = typeof renderer.getContext === "function" ? renderer.getContext() : null;
    if (
      gl &&
      typeof gl.getParameter === "function" &&
      typeof gl.DEPTH_WRITEMASK === "number" &&
      renderer.state?.buffers?.depth &&
      typeof renderer.state.buffers.depth.setMask === "function"
    ) {
      const val = gl.getParameter(gl.DEPTH_WRITEMASK);
      if (typeof val === "boolean") prevDepthMask = val;
    }
  } catch {
    prevDepthMask = null;
  }

  let prevSceneBackground: THREE.Scene["background"] | undefined;
  let changedBackground = false;
  const prevVisibilities: Array<{ object: THREE.Object3D; visible: boolean }> = [];

  try {
    if (extra?.sceneBackground) {
      prevSceneBackground = extra.sceneBackground.scene.background;
      extra.sceneBackground.scene.background = extra.sceneBackground.background;
      changedBackground = true;
    }
    if (extra?.hiddenObjects) {
      for (const obj of extra.hiddenObjects) {
        prevVisibilities.push({ object: obj, visible: obj.visible });
        obj.visible = false;
      }
    }
    return fn();
  } finally {
    if (changedBackground && extra?.sceneBackground) {
      extra.sceneBackground.scene.background = prevSceneBackground ?? null;
    }
    for (let i = prevVisibilities.length - 1; i >= 0; i--) {
      const entry = prevVisibilities[i]!;
      entry.object.visible = entry.visible;
    }

    if (hasXr) renderer.xr.enabled = prevXrEnabled;
    if (hasShadowMap) renderer.shadowMap.autoUpdate = prevShadowAutoUpdate;

    renderer.autoClear = prevAutoClear;
    if (typeof prevAutoClearColor === "boolean") renderer.autoClearColor = prevAutoClearColor;
    if (typeof prevAutoClearDepth === "boolean") renderer.autoClearDepth = prevAutoClearDepth;
    if (typeof prevAutoClearStencil === "boolean") renderer.autoClearStencil = prevAutoClearStencil;
    renderer.toneMapping = prevToneMapping;
    renderer.toneMappingExposure = prevToneMappingExposure;
    renderer.outputColorSpace = prevOutputColorSpace;

    if (hasClearApi && prevClearColor) {
      renderer.setClearColor(prevClearColor, prevClearAlpha);
    }

    if (typeof renderer.setRenderTarget === "function") {
      renderer.setRenderTarget(prevTarget, prevCubeFace, prevMipLevel);
    }

    if (prevTarget === null) {
      if (hasViewportApi && prevLogicalViewport) {
        renderer.setViewport(prevLogicalViewport);
      }
      if (hasScissorApi && prevLogicalScissor) {
        renderer.setScissor(prevLogicalScissor);
      }
      if (hasScissorTestApi) {
        renderer.setScissorTest(prevScissorTest);
      }
    } else if (prevCurrentViewport && renderer.state && typeof renderer.state.viewport === "function") {
      // Restore active target physical viewport directly without multiplying by DPR.
      if (!prevCurrentViewport.equals(prevTarget.viewport)) {
        renderer.state.viewport(prevCurrentViewport);
      }
    }

    if (prevDepthMask !== null && renderer.state?.buffers?.depth?.setMask) {
      renderer.state.buffers.depth.setMask(prevDepthMask);
    }
  }
}

export function isUnsupportedOpticsCamera(
  renderer: THREE.WebGLRenderer,
  camera: THREE.Camera,
): boolean {
  if (renderer.xr?.isPresenting) return true;
  if (!(camera instanceof THREE.PerspectiveCamera)) return true;
  if ((camera as THREE.Camera & { isArrayCamera?: boolean }).isArrayCamera) return true;
  if (
    renderer.capabilities &&
    (renderer.capabilities as THREE.WebGLCapabilities & { reversedDepthBuffer?: boolean }).reversedDepthBuffer
  ) {
    return true;
  }
  return false;
}
