import * as THREE from "three";
import { withRestoredRendererState } from "./gl-state.js";
import { clampNumber } from "./types.js";

export interface BedCaptureOptions {
  readonly renderer: THREE.WebGLRenderer;
  readonly bedScene: THREE.Scene;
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
  private disposed = false;

  constructor(private readonly options: BedCaptureOptions) {
    this.scale = clampNumber(options.scale, 0.25, 1.0);
    this.maxTextureSize = Math.max(64, Math.floor(options.maxTextureSize));
    this.target = new THREE.WebGLRenderTarget(1, 1, {
      type: THREE.HalfFloatType,
      depthTexture: new THREE.DepthTexture(1, 1, THREE.UnsignedIntType),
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
    const w = Math.max(1, Math.min(this.maxTextureSize, Math.round(physicalWidth * this.scale)));
    const h = Math.max(1, Math.min(this.maxTextureSize, Math.round(physicalHeight * this.scale)));
    if (this.target.width !== w || this.target.height !== h) {
      this.target.setSize(w, h);
    }
  }

  capture(camera: THREE.Camera, hiddenObjects?: readonly THREE.Object3D[]): void {
    if (this.disposed) return;
    const { renderer, bedScene } = this.options;
    withRestoredRendererState(
      renderer,
      () => {
        if (renderer.xr) renderer.xr.enabled = false;
        if (renderer.shadowMap) renderer.shadowMap.autoUpdate = false;
        renderer.setRenderTarget(this.target);
        renderer.render(bedScene, camera);
      },
      hiddenObjects && hiddenObjects.length > 0 ? { hiddenObjects } : undefined,
    );
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    // Three r174 WebGLTextures.deallocateRenderTarget disposes target.depthTexture automatically.
    this.target.dispose();
  }
}
