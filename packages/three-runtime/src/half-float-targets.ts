import type { WebGLRenderer } from "three";

/** Detect CPU software WebGL rasterizers (SwiftShader / llvmpipe / lavapipe) without affecting hardware GPUs or mock renderers. */
export function isSoftwareWebGlContext(gl: unknown): boolean {
  if (!gl || typeof gl !== "object" || typeof (gl as WebGLRenderingContext).getParameter !== "function") {
    return false;
  }
  try {
    const ctx = gl as WebGLRenderingContext;
    const dbg = typeof ctx.getExtension === "function" ? ctx.getExtension("WEBGL_debug_renderer_info") : null;
    const raw =
      (dbg ? ctx.getParameter(dbg.UNMASKED_RENDERER_WEBGL) : null) ??
      (typeof ctx.RENDERER === "number" ? ctx.getParameter(ctx.RENDERER) : null);
    return typeof raw === "string" && /swiftshader|llvmpipe|lavapipe|softpipe|software/i.test(raw);
  } catch {
    return false;
  }
}

interface HalfFloatTargetSupport {
  supported: boolean;
  samples: number[];
  reason: string | null;
}

/** Validate the format Three uses for HDR color, together with its depth attachment. */
export function probeHalfFloatTargets(renderer: WebGLRenderer, sampleLimit = 0): HalfFloatTargetSupport {
  const unsupported = (reason: string) => ({ supported: false, samples: [], reason });
  try {
    if (!renderer.capabilities?.isWebGL2) return unsupported("webgl2-required");
    const gl = renderer.getContext() as WebGL2RenderingContext;
    if (!gl?.getExtension("EXT_color_buffer_float") && !gl?.getExtension("EXT_color_buffer_half_float")) {
      return unsupported("webgl2-no-float-fbo");
    }
    const draw = gl.getParameter(gl.DRAW_FRAMEBUFFER_BINDING) as WebGLFramebuffer | null;
    const read = gl.getParameter(gl.READ_FRAMEBUFFER_BINDING) as WebGLFramebuffer | null;
    const renderbuffer = gl.getParameter(gl.RENDERBUFFER_BINDING) as WebGLRenderbuffer | null;
    const texture = gl.getParameter(gl.TEXTURE_BINDING_2D) as WebGLTexture | null;

    const checkTarget = (samples: number): boolean => {
      const framebuffer = gl.createFramebuffer();
      const depth = gl.createRenderbuffer();
      const colorBuffer = samples ? gl.createRenderbuffer() : null;
      const colorTexture = samples ? null : gl.createTexture();
      try {
        if (!framebuffer || !depth || (!colorBuffer && !colorTexture)) return false;
        const size = 4;
        gl.bindFramebuffer(gl.FRAMEBUFFER, framebuffer);
        if (colorBuffer) {
          gl.bindRenderbuffer(gl.RENDERBUFFER, colorBuffer);
          gl.renderbufferStorageMultisample(gl.RENDERBUFFER, samples, gl.RGBA16F, size, size);
          gl.framebufferRenderbuffer(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.RENDERBUFFER, colorBuffer);
        } else {
          gl.bindTexture(gl.TEXTURE_2D, colorTexture);
          gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA16F, size, size, 0, gl.RGBA, gl.HALF_FLOAT, null);
          gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, colorTexture, 0);
        }
        gl.bindRenderbuffer(gl.RENDERBUFFER, depth);
        if (samples) gl.renderbufferStorageMultisample(gl.RENDERBUFFER, samples, gl.DEPTH_COMPONENT24, size, size);
        else gl.renderbufferStorage(gl.RENDERBUFFER, gl.DEPTH_COMPONENT24, size, size);
        gl.framebufferRenderbuffer(gl.FRAMEBUFFER, gl.DEPTH_ATTACHMENT, gl.RENDERBUFFER, depth);
        return gl.checkFramebufferStatus(gl.FRAMEBUFFER) === gl.FRAMEBUFFER_COMPLETE;
      } finally {
        gl.deleteFramebuffer(framebuffer);
        gl.deleteRenderbuffer(depth);
        gl.deleteRenderbuffer(colorBuffer);
        gl.deleteTexture(colorTexture);
      }
    };

    try {
      if (!checkTarget(0)) return unsupported("incomplete-hdr-fbo");
      const max = Math.min(sampleLimit, Number(gl.getParameter(gl.MAX_SAMPLES)));
      const formatSamples = max > 0
        ? typeof gl.getInternalformatParameter === "function"
          ? Array.from(gl.getInternalformatParameter(gl.RENDERBUFFER, gl.RGBA16F, gl.SAMPLES) ?? [], Number)
          : [8, 4, 2, 1]
        : [];
      const samples = [...new Set(formatSamples)]
        .filter(count => Number.isInteger(count) && count > 0 && count <= max)
        .sort((a, b) => b - a)
        .filter(checkTarget);
      return { supported: true, samples, reason: null };
    } finally {
      gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, draw);
      gl.bindFramebuffer(gl.READ_FRAMEBUFFER, read);
      gl.bindRenderbuffer(gl.RENDERBUFFER, renderbuffer);
      gl.bindTexture(gl.TEXTURE_2D, texture);
    }
  } catch {
    return unsupported("hdr-fbo-probe-failed");
  }
}
