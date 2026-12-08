import * as THREE from "three";
import {
  bindWaterTarget,
  getWaterGroups,
  leaveWaterCapture,
  tryEnterWaterCapture,
  withRestoredRendererState,
} from "./gl-state.js";
import { clampNumber } from "./types.js";

export interface BedCaptureOptions {
  readonly renderer: THREE.WebGLRenderer;
  readonly bedScene: THREE.Scene;
  readonly physicalSize: readonly [number, number];
  readonly scale: number;
  readonly maxTextureSize: number;
}

/**
 * Owns the HalfFloat color + DepthTexture render target used to refract a caller-provided
 * underwater `bedScene`. Borrows `bedScene` and `renderer`; disposes only its own render target
 * (Three r174 `WebGLRenderTarget.dispose()` releases the attached `depthTexture` automatically).
 */
export class BedCapturePass {
  readonly target: THREE.WebGLRenderTarget;
  private readonly scale: number;
  private readonly maxTextureSize: number;
  private validated = false;
  private disposed = false;

  constructor(private readonly options: BedCaptureOptions) {
    this.scale = Number.isFinite(options.scale) ? clampNumber(options.scale, 0.25, 1) : 0.75;
    this.maxTextureSize = options.maxTextureSize;
    const [width, height] = this.dimensions(...options.physicalSize);
    this.target = new THREE.WebGLRenderTarget(width, height, {
      type: THREE.HalfFloatType,
      depthTexture: new THREE.DepthTexture(width, height, THREE.UnsignedIntType),
    });
  }

  get colorTexture(): THREE.Texture {
    return this.target.texture;
  }

  get depthTexture(): THREE.DepthTexture {
    return this.target.depthTexture!;
  }

  resize(physicalWidth: number, physicalHeight: number): void {
    if (this.disposed) return;
    const [w, h] = this.dimensions(physicalWidth, physicalHeight);
    if (this.validated && this.target.width === w && this.target.height === h) return;
    this.target.setSize(w, h);
    const { renderer } = this.options;
    withRestoredRendererState(renderer, () => bindWaterTarget(renderer, this.target, "incomplete-bed-depth-fbo"));
    this.validated = true;
  }

  private dimensions(physicalWidth: number, physicalHeight: number): [number, number] {
    const scale = Math.min(this.scale, this.maxTextureSize / Math.max(physicalWidth, physicalHeight));
    return [Math.max(1, Math.round(physicalWidth * scale)), Math.max(1, Math.round(physicalHeight * scale))];
  }

  capture(camera: THREE.Camera): void {
    if (this.disposed) return;
    const { renderer, bedScene } = this.options;
    if (!tryEnterWaterCapture(renderer)) return;
    try {
      withRestoredRendererState(renderer, () => {
        renderer.xr.enabled = false;
        renderer.shadowMap.autoUpdate = false;
        renderer.shadowMap.needsUpdate = false;
        renderer.autoClear = renderer.autoClearColor = renderer.autoClearDepth = true;
        renderer.autoClearStencil = false;
        renderer.state.buffers.color?.setMask(true);
        renderer.state.buffers.depth.setMask(true);
        renderer.setClearColor(0, 0);
        renderer.setRenderTarget(this.target);
        renderer.render(bedScene, camera);
      }, {
        sceneBackground: { scene: bedScene, background: bedScene.background },
        hiddenObjects: getWaterGroups(renderer),
      });
    } finally {
      leaveWaterCapture(renderer);
    }
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    // Three r174 WebGLTextures.deallocateRenderTarget disposes target.depthTexture automatically.
    this.target.dispose();
  }
}
