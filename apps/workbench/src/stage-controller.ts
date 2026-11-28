import { PreviewBridgeClient, type BridgeConnectResult, type BridgeMode } from "./bridge-client.js";
import type { PreviewSessionInfo, StageProjectionSnapshot } from "./types.js";

export interface StageMountOptions {
  preview: PreviewSessionInfo;
  enableBridge?: boolean;
  captureFreezeFrame?: boolean;
  onFreezeFrame?: (dataUrl: string | null) => void;
  captureRect?: () => Promise<string | null>;
}

export interface AbCompareState {
  active: boolean;
  revA: number;
  revB: number;
  showing: "A" | "B";
  seed: number;
  sceneId: string;
}

/**
 * Single-stage, single-active-iframe controller for Press Make Workbench.
 * Enforces strictly ONE active game iframe at all times — including during A/B comparisons —
 * by capturing a smooth freeze-frame, tearing down the outgoing game (clearing audio & input),
 * unmounting it (`about:blank`), and mounting the incoming revision at the exact same seed & scene.
 */
export class SingleStageController {
  readonly bridge = new PreviewBridgeClient();
  private currentPreview: PreviewSessionInfo | null = null;
  private mountSeq = 0;
  private abState: AbCompareState | null = null;

  getCurrentPreview(): PreviewSessionInfo | null {
    return this.currentPreview;
  }

  getBridgeMode(): BridgeMode {
    return this.bridge.getMode();
  }

  getLastProjection(): StageProjectionSnapshot | null {
    return this.bridge.getLastProjection();
  }

  getAbState(): AbCompareState | null {
    return this.abState ? { ...this.abState } : null;
  }

  setAbState(state: AbCompareState | null): void {
    this.abState = state ? { ...state } : null;
  }

  buildPreviewUrl(preview: PreviewSessionInfo, enableBridge = true): string {
    const query = new URLSearchParams();
    query.set("seed", String(preview.seed));
    query.set("scene", preview.sceneId);
    if (enableBridge) {
      query.set("pm_bridge", "1");
    }
    return `${preview.baseUrl}/?${query.toString()}`;
  }

  async mount(
    iframe: HTMLIFrameElement,
    opts: StageMountOptions,
  ): Promise<{ preview: PreviewSessionInfo; bridge: BridgeConnectResult; mounted: boolean }> {
    const seq = ++this.mountSeq;

    // 1. Optional smooth freeze-frame capture before tearing down outgoing revision
    if (opts.captureFreezeFrame && opts.captureRect && opts.onFreezeFrame) {
      const frozen = await opts.captureRect().catch(() => null);
      if (seq !== this.mountSeq) {
        return { preview: opts.preview, bridge: { mode: "legacy" }, mounted: false };
      }
      if (frozen) {
        opts.onFreezeFrame(frozen);
      }
    }

    // 2. Gracefully tear down active bridge (suspends WebAudio & clears stuck keys) and unload old iframe
    await this.bridge.teardown();
    if (seq !== this.mountSeq) {
      return { preview: opts.preview, bridge: { mode: "legacy" }, mounted: false };
    }
    if (iframe.src && iframe.src !== "about:blank") {
      await new Promise<void>((resolve) => {
        let settled = false;
        const finishUnload = () => {
          if (settled) return;
          settled = true;
          iframe.removeEventListener("load", finishUnload);
          clearTimeout(unloadTimer);
          resolve();
        };
        const unloadTimer = setTimeout(finishUnload, 400);
        iframe.addEventListener("load", finishUnload, { once: true });
        iframe.src = "about:blank";
      });
      if (seq !== this.mountSeq) {
        return { preview: opts.preview, bridge: { mode: "legacy" }, mounted: false };
      }
    }

    const enableBridge = opts.enableBridge !== false;
    const targetUrl = this.buildPreviewUrl(opts.preview, enableBridge);

    // 3. Load into our single iframe and wait for onload
    await new Promise<void>((resolve, reject) => {
      let done = false;
      const cleanup = () => {
        iframe.removeEventListener("load", onLoad);
        iframe.removeEventListener("error", onError);
        clearTimeout(timer);
      };
      const onLoad = () => {
        if (done) return;
        done = true;
        cleanup();
        resolve();
      };
      const onError = () => {
        if (done) return;
        done = true;
        cleanup();
        reject(new Error("Preview iframe failed to load"));
      };
      const timer = setTimeout(() => {
        if (done) return;
        done = true;
        cleanup();
        resolve();
      }, 15_000);

      iframe.addEventListener("load", onLoad);
      iframe.addEventListener("error", onError);
      iframe.src = targetUrl;
    });

    if (seq !== this.mountSeq) {
      return { preview: opts.preview, bridge: { mode: "legacy" }, mounted: false };
    }

    this.currentPreview = opts.preview;

    // 4. Establish MessageChannel + Nonce bridge (falls back gracefully for legacy Stage 1 artifacts)
    let bridgeResult: BridgeConnectResult = { mode: "legacy" };
    if (enableBridge && iframe.contentWindow && opts.preview.bridgeNonce) {
      bridgeResult = await this.bridge.connect({
        targetWindow: iframe.contentWindow,
        targetOrigin: opts.preview.origin,
        nonce: opts.preview.bridgeNonce,
      });
    }

    if (seq !== this.mountSeq) {
      return { preview: opts.preview, bridge: bridgeResult, mounted: false };
    }

    // 5. Clear freeze-frame overlay smoothly
    if (opts.onFreezeFrame) {
      opts.onFreezeFrame(null);
    }

    return { preview: opts.preview, bridge: bridgeResult, mounted: true };
  }

  async unmount(iframe: HTMLIFrameElement): Promise<void> {
    this.mountSeq++;
    await this.bridge.teardown();
    this.currentPreview = null;
    this.abState = null;
    iframe.src = "about:blank";
  }
}
