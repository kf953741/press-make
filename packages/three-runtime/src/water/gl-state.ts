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
const activeWaterCaptures = new WeakSet<THREE.WebGLRenderer>();
const waterGroups = new WeakMap<THREE.WebGLRenderer, Set<THREE.Group>>();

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

export function registerWaterGroup(renderer: THREE.WebGLRenderer, group: THREE.Group): () => void {
  let groups = waterGroups.get(renderer);
  if (!groups) {
    groups = new Set();
    waterGroups.set(renderer, groups);
  }
  groups.add(group);
  return () => groups.delete(group);
}

export function getWaterGroups(renderer: THREE.WebGLRenderer): Iterable<THREE.Group> | undefined {
  return waterGroups.get(renderer);
}

export function isWaterCaptureActive(renderer: THREE.WebGLRenderer): boolean {
  return activeWaterCaptures.has(renderer);
}

export function tryEnterWaterCapture(renderer: THREE.WebGLRenderer): boolean {
  if (isWaterCaptureActive(renderer)) return false;
  activeWaterCaptures.add(renderer);
  return true;
}

export function leaveWaterCapture(renderer: THREE.WebGLRenderer): void {
  activeWaterCaptures.delete(renderer);
}

function checkGlFramebuffer(
  gl: WebGL2RenderingContext,
  setup: (size: number, texture: () => WebGLTexture, renderbuffer: () => WebGLRenderbuffer) => void,
): boolean {
  const fb = gl.createFramebuffer();
  if (!fb) return false;
  const textures: WebGLTexture[] = [];
  const renderbuffers: WebGLRenderbuffer[] = [];
  try {
    gl.bindFramebuffer(gl.FRAMEBUFFER, fb);
    setup(4, () => {
      const resource = gl.createTexture();
      if (!resource) throw new Error("Unable to allocate probe texture");
      textures.push(resource);
      return resource;
    }, () => {
      const resource = gl.createRenderbuffer();
      if (!resource) throw new Error("Unable to allocate probe renderbuffer");
      renderbuffers.push(resource);
      return resource;
    });
    return gl.checkFramebufferStatus(gl.FRAMEBUFFER) === gl.FRAMEBUFFER_COMPLETE;
  } catch {
    return false;
  } finally {
    gl.deleteFramebuffer(fb);
    for (const resource of textures) gl.deleteTexture(resource);
    for (const resource of renderbuffers) gl.deleteRenderbuffer(resource);
  }
}

function safeGetGlParameter<T>(
  gl: WebGL2RenderingContext | WebGLRenderingContext,
  pname: number | undefined,
  fallback: T,
): T {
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
  skipGpuProbe = false,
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

  const cached = probeCache.get(renderer);
  if (cached && cached.generation === generation && cached.context === rawGl) {
    return cached.capabilities;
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

  const floatLinearSupported = Boolean(typeof gl.getExtension === "function" && gl.getExtension("OES_texture_float_linear"));
  // WebGL2 core guarantees linear filtering for HALF_FLOAT textures (RGBA16F / R16F).
  const halfFloatLinearSupported = true;
  const hasFloatColorExt = !skipGpuProbe &&
    Boolean(gl.getExtension("EXT_color_buffer_float") || gl.getExtension("EXT_color_buffer_half_float"));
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
      reason: skipGpuProbe ? "low-capability-tier" : "webgl2-no-float-fbo",
    };
    if (!skipGpuProbe) probeCache.set(renderer, { generation, context: rawGl, capabilities: result });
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
    waveTargetSupported = checkGlFramebuffer(gl, (size, texture) => {
      const tex = texture();
      gl.bindTexture(gl.TEXTURE_2D, tex);
      if (typeof gl.texParameteri === "function") {
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      }
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA16F, size, size, 0, gl.RGBA, gl.HALF_FLOAT, null);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0);
    });

    if (!waveTargetSupported) {
      reason = "incomplete-wave-fbo";
    } else {
      // 2. Verify reflector target: RGBA16F color texture + DEPTH_COMPONENT24 renderbuffer
      reflectorTargetSupported =
        baseDepthHdrProbe.supported &&
        checkGlFramebuffer(gl, (size, texture, renderbuffer) => {
          const tex = texture();
          const depthRb = renderbuffer();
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
        });

      // 3. Verify sampled bed capture target: RGBA16F color texture + DEPTH_COMPONENT24 UNSIGNED_INT depth texture
      bedDepthTextureSupported = checkGlFramebuffer(gl, (size, texture) => {
        const colorTex = texture();
        const depthTex = texture();
        gl.bindTexture(gl.TEXTURE_2D, colorTex);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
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
  readonly hiddenObjects?: Iterable<THREE.Object3D> | undefined;
}

function readGlRect(gl: WebGL2RenderingContext | WebGLRenderingContext, parameter: number): THREE.Vector4 | null {
  const rect = safeGetGlParameter<ArrayLike<number> | null>(gl, parameter, null);
  return rect && rect.length === 4 ? new THREE.Vector4(rect[0], rect[1], rect[2], rect[3]) : null;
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
  const prevShadowNeedsUpdate = renderer.shadowMap?.needsUpdate;

  const gl = renderer.getContext?.();
  const prevActiveViewport = gl ? readGlRect(gl, gl.VIEWPORT) : null;
  const prevActiveScissor = gl ? readGlRect(gl, gl.SCISSOR_BOX) : null;
  const prevActiveScissorTest = gl?.isEnabled?.(gl.SCISSOR_TEST);
  const prevDepthMask = gl ? safeGetGlParameter<boolean | null>(gl, gl.DEPTH_WRITEMASK, null) : null;
  const prevColorMask = gl
    ? safeGetGlParameter<readonly boolean[] | null>(gl, gl.COLOR_WRITEMASK, null)
    : null;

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
    if (hasShadowMap) {
      renderer.shadowMap.autoUpdate = prevShadowAutoUpdate;
      if (typeof prevShadowNeedsUpdate === "boolean") renderer.shadowMap.needsUpdate = prevShadowNeedsUpdate;
    }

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

    // Restore logical settings even if the private draw started with an FBO bound.
    // Rebind afterward so Three reapplies that target's pixel-space settings.
    if (prevLogicalViewport && !prevLogicalViewport.equals(renderer.getViewport(new THREE.Vector4()))) {
      renderer.setViewport(prevLogicalViewport);
    }
    if (prevLogicalScissor && !prevLogicalScissor.equals(renderer.getScissor(new THREE.Vector4()))) {
      renderer.setScissor(prevLogicalScissor);
    }
    if (hasScissorTestApi && renderer.getScissorTest() !== prevScissorTest) {
      renderer.setScissorTest(prevScissorTest);
    }
    renderer.setRenderTarget?.(prevTarget, prevCubeFace, prevMipLevel);

    // setViewport may have been called with a target bound. Restore Three's current
    // viewport bookkeeping using the original logical value, then restore the actual
    // GL rectangles, which can differ for camera viewports and split-screen scissor.
    if (prevCurrentViewport && prevLogicalViewport &&
        !prevCurrentViewport.equals(renderer.getCurrentViewport(new THREE.Vector4()))) {
      renderer.setViewport(prevLogicalViewport);
    }
    const activeViewport = prevActiveViewport ?? prevCurrentViewport;
    if (activeViewport) renderer.state?.viewport?.(activeViewport);
    if (prevActiveScissor) renderer.state?.scissor?.(prevActiveScissor);
    if (prevActiveScissorTest !== undefined) renderer.state?.setScissorTest?.(prevActiveScissorTest);

    if (typeof prevDepthMask === "boolean") renderer.state?.buffers?.depth?.setMask(prevDepthMask);
    const colorMask = prevColorMask?.[0];
    if (colorMask !== undefined && prevColorMask?.every((channel) => channel === colorMask)) {
      renderer.state?.buffers?.color?.setMask(colorMask);
    }
  }
}

export class WaterBackendError extends Error {}

/** Validate the actual attachments after Three allocates them at their working size. */
export function bindWaterTarget(
  renderer: THREE.WebGLRenderer,
  target: THREE.WebGLRenderTarget,
  failure: string,
): void {
  try {
    renderer.setRenderTarget(target);
    const gl = renderer.getContext();
    if (gl.checkFramebufferStatus(gl.FRAMEBUFFER) === gl.FRAMEBUFFER_COMPLETE) return;
  } catch (cause) {
    throw new WaterBackendError(failure, { cause });
  }
  throw new WaterBackendError(failure);
}

/** Compile private shaders off-scene and check the link result before installing a backend. */
export function validateWaterMaterial(renderer: THREE.WebGLRenderer, mesh: THREE.Mesh, failure: string): void {
  if (!renderer.compile) return;
  const scene = new THREE.Scene();
  scene.add(new THREE.Mesh(mesh.geometry, mesh.material));
  try {
    renderer.compile(scene, new THREE.PerspectiveCamera());
    const properties = renderer.properties.get(mesh.material) as { currentProgram?: { program: WebGLProgram } };
    const gl = renderer.getContext();
    const program = properties.currentProgram?.program;
    if (program && gl.getProgramParameter(program, gl.LINK_STATUS)) return;
  } catch (cause) {
    throw new WaterBackendError(failure, { cause });
  }
  throw new WaterBackendError(failure);
}

export function isUnsupportedOpticsCamera(
  renderer: THREE.WebGLRenderer,
  camera: THREE.Camera,
): boolean {
  if (renderer.xr?.isPresenting) return true;
  if (!(camera instanceof THREE.PerspectiveCamera)) return true;
  if ((camera as THREE.Camera & { isArrayCamera?: boolean }).isArrayCamera) return true;
  return Boolean(renderer.capabilities?.reverseDepthBuffer || renderer.capabilities?.logarithmicDepthBuffer);
}
