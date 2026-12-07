import type { TuningParamSpec } from "@pressmake/protocol";
import { PreviewBridgeClient, type BridgeConnectResult, type BridgeMode } from "./bridge-client.js";
import { isSafeImageDataUrl } from "./live-growth/types.js";
import type { PreviewSessionInfo, StageConsoleEntry, StageProjectionSnapshot } from "./types.js";

const MAX_STAGE_CONSOLE_ENTRIES = 200;
const VALID_CONSOLE_LEVELS = new Set<StageConsoleEntry["level"]>(["log", "info", "warn", "error"]);
const VALID_CONSOLE_SOURCES = new Set<StageConsoleEntry["source"]>([
  "console",
  "window_error",
  "unhandled_rejection",
]);

function normalizeConsoleMessagePayload(
  data: unknown,
  seq: number,
): StageConsoleEntry | null {
  if (!data || typeof data !== "object" || Array.isArray(data)) return null;
  const msg = data as Record<string, unknown>;
  if (msg.type !== "pm:preview:console") return null;

  const rawLevel = typeof msg.level === "string" ? msg.level.toLowerCase() : "log";
  const level: StageConsoleEntry["level"] = VALID_CONSOLE_LEVELS.has(
    rawLevel as StageConsoleEntry["level"],
  )
    ? (rawLevel as StageConsoleEntry["level"])
    : "log";

  const rawSource = typeof msg.source === "string" ? msg.source : "console";
  const source: StageConsoleEntry["source"] = VALID_CONSOLE_SOURCES.has(
    rawSource as StageConsoleEntry["source"],
  )
    ? (rawSource as StageConsoleEntry["source"])
    : "console";

  const rawText = typeof msg.message === "string" ? msg.message : "";
  const message = rawText.slice(0, 2000);
  if (!message && typeof msg.stack !== "string") return null;

  const entry: StageConsoleEntry = {
    id: `console-${seq}`,
    level,
    source,
    message: message || "(empty message)",
    timestamp:
      typeof msg.timestamp === "string" && msg.timestamp.trim()
        ? msg.timestamp
        : new Date().toISOString(),
  };
  if (typeof msg.stack === "string" && msg.stack.trim()) {
    entry.stack = msg.stack.slice(0, 4000);
  }
  if (typeof msg.filename === "string" && msg.filename.trim()) {
    entry.filename = msg.filename.slice(0, 300);
  }
  if (typeof msg.lineno === "number" && Number.isFinite(msg.lineno) && msg.lineno >= 0) {
    entry.lineno = Math.trunc(msg.lineno);
  }
  if (typeof msg.colno === "number" && Number.isFinite(msg.colno) && msg.colno >= 0) {
    entry.colno = Math.trunc(msg.colno);
  }
  return entry;
}

export interface PreviewMuteAck {
  muted: boolean;
  awaitingGesture: boolean;
}

export interface StageMountOptions {
  preview: PreviewSessionInfo;
  enableBridge?: boolean;
  muted?: boolean;
  captureFreezeFrame?: boolean;
  onFreezeFrame?: (dataUrl: string | null) => void;
  captureRect?: () => Promise<string | null>;
  tuningSpecs?: readonly TuningParamSpec[];
  canMount?: () => boolean;
  candidateSwap?: {
    canLeaveCurrentFrame(): boolean;
    canRestore(): boolean;
    settle(accept: boolean): Promise<boolean>;
  };
  signal?: AbortSignal;
  abState?: AbCompareState;
}

export interface AbCompareState {
  active: boolean;
  revA: number;
  revB: number;
  showing: "A" | "B";
  seed: number;
  sceneId: string;
  displayedConfigValues: Record<string, number | boolean> | null;
}

/**
 * Single-stage, single-active-iframe controller for Press Make Workbench.
 * Enforces strictly ONE active game iframe at all times — including during A/B comparisons —
 * with strict generation fencing across freeze-frame, teardown, `about:blank` unload, and handshake.
 */
export class SingleStageController {
  readonly bridge = new PreviewBridgeClient();
  private currentPreview: PreviewSessionInfo | null = null;
  private loadingPreview: PreviewSessionInfo | null = null;
  private activeIframe: HTMLIFrameElement | null = null;
  private currentBridgeEnabled = true;
  private currentTuningSpecs: readonly TuningParamSpec[] | undefined;
  private currentMuted = false;
  private muteAwaitingGesture = false;
  private muteRequestSeq = 0;
  private mountSeq = 0;
  private abState: AbCompareState | null = null;
  private pendingUnload: Promise<boolean> | null = null;
  private consoleEntries: StageConsoleEntry[] = [];
  private consoleSeq = 0;
  private readonly consoleListeners = new Set<(entry: StageConsoleEntry) => void>();
  private readonly consoleResetListeners = new Set<() => void>();
  private readonly muteAckListeners = new Set<(ack: PreviewMuteAck) => void>();
  private readonly previewTransitionListeners = new Set<(changing: boolean) => void>();
  private messageListenerAttached = false;
  private readonly handleWindowMessage = (ev: MessageEvent): void => {
    this.handleMuteAckMessageEvent(ev);
    this.handleConsoleMessageEvent(ev);
  };

  private ensureConsoleMessageListener(): void {
    if (this.messageListenerAttached || typeof window === "undefined") return;
    window.addEventListener("message", this.handleWindowMessage);
    this.messageListenerAttached = true;
  }

  private resetConsoleBuffer(): void {
    if (this.consoleEntries.length === 0) {
      for (const cb of this.consoleResetListeners) cb();
      return;
    }
    this.consoleEntries = [];
    for (const cb of this.consoleResetListeners) cb();
  }

  getConsoleEntries(): readonly StageConsoleEntry[] {
    return this.consoleEntries;
  }

  clearConsoleEntries(): void {
    this.resetConsoleBuffer();
  }

  onConsoleEntry(cb: (entry: StageConsoleEntry) => void): () => void {
    this.ensureConsoleMessageListener();
    this.consoleListeners.add(cb);
    return () => {
      this.consoleListeners.delete(cb);
    };
  }

  onConsoleReset(cb: () => void): () => void {
    this.consoleResetListeners.add(cb);
    return () => {
      this.consoleResetListeners.delete(cb);
    };
  }

  onPreviewTransition(cb: (changing: boolean) => void): void {
    this.previewTransitionListeners.add(cb);
  }

  onMuteAck(cb: (ack: PreviewMuteAck) => void): () => void {
    this.ensureConsoleMessageListener();
    this.muteAckListeners.add(cb);
    return () => {
      this.muteAckListeners.delete(cb);
    };
  }

  isMuteAwaitingGesture(): boolean {
    return this.muteAwaitingGesture;
  }

  /**
   * Verifies strict origin, iframe `contentWindow` identity, and `pm:preview:muteAck`
   * payload before syncing audio mute state & awaiting-gesture status.
   */
  handleMuteAckMessageEvent(ev: {
    origin: string;
    source: unknown;
    data: unknown;
  }): PreviewMuteAck | null {
    const activePreview = this.currentPreview;
    if (!activePreview || !this.activeIframe) return null;
    const iframeWindow = this.activeIframe.contentWindow;
    if (!iframeWindow || ev.source !== iframeWindow) return null;
    if (ev.origin !== activePreview.origin) return null;

    const data = ev.data;
    if (!data || typeof data !== "object" || Array.isArray(data)) return null;
    const msg = data as Record<string, unknown>;
    if (
      msg.type !== "pm:preview:muteAck" ||
      msg.protocolVersion !== 1 ||
      !activePreview.bridgeNonce || msg.nonce !== activePreview.bridgeNonce ||
      this.muteRequestSeq === 0 || msg.requestSeq !== this.muteRequestSeq ||
      typeof msg.muted !== "boolean" ||
      msg.muted !== this.currentMuted ||
      typeof msg.awaitingGesture !== "boolean"
    ) {
      return null;
    }

    const ack: PreviewMuteAck = {
      muted: msg.muted,
      awaitingGesture: !msg.muted && msg.awaitingGesture,
    };
    this.muteAwaitingGesture = ack.awaitingGesture;
    for (const cb of this.muteAckListeners) {
      cb(ack);
    }
    return ack;
  }

  /**
   * Verifies strict origin, iframe `contentWindow` identity, and `pm:preview:console`
   * message envelope before appending to the bounded runtime console buffer.
   */
  handleConsoleMessageEvent(ev: {
    origin: string;
    source: unknown;
    data: unknown;
  }): StageConsoleEntry | null {
    const activePreview = this.currentPreview ?? this.loadingPreview;
    if (!activePreview || !this.activeIframe) return null;
    const iframeWindow = this.activeIframe.contentWindow;
    if (!iframeWindow || ev.source !== iframeWindow) return null;
    if (ev.origin !== activePreview.origin) return null;

    const entry = normalizeConsoleMessagePayload(ev.data, ++this.consoleSeq);
    if (!entry) return null;

    this.consoleEntries.push(entry);
    if (this.consoleEntries.length > MAX_STAGE_CONSOLE_ENTRIES) {
      this.consoleEntries.splice(0, this.consoleEntries.length - MAX_STAGE_CONSOLE_ENTRIES);
    }
    for (const cb of this.consoleListeners) {
      cb(entry);
    }
    return entry;
  }

  dispose(): void {
    if (this.messageListenerAttached && typeof window !== "undefined") {
      window.removeEventListener("message", this.handleWindowMessage);
      this.messageListenerAttached = false;
    }
    this.consoleListeners.clear();
    this.consoleResetListeners.clear();
    this.muteAckListeners.clear();
    this.previewTransitionListeners.clear();
  }

  getCurrentPreview(): PreviewSessionInfo | null {
    return this.currentPreview;
  }

  getMountGeneration(): number {
    return this.mountSeq;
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

  isPreviewMuted(): boolean {
    return this.currentMuted;
  }

  isCandidatePreview(): boolean {
    return Boolean((this.loadingPreview ?? this.currentPreview)?.candidateId);
  }

  setPreviewMuted(muted: boolean): boolean {
    this.currentMuted = Boolean(muted);
    if (this.currentMuted) {
      this.muteAwaitingGesture = false;
    }
    const activePreview = this.currentPreview;
    const targetWindow = this.activeIframe?.contentWindow;
    if (!activePreview?.bridgeNonce || !activePreview.origin || !targetWindow) {
      return false;
    }
    try {
      targetWindow.postMessage(
        {
          type: "pm:preview:setMuted",
          protocolVersion: 1,
          nonce: activePreview.bridgeNonce,
          requestSeq: ++this.muteRequestSeq,
          muted: this.currentMuted,
        },
        activePreview.origin,
      );
      return true;
    } catch {
      return false;
    }
  }

  buildPreviewUrl(preview: PreviewSessionInfo, enableBridge = true, muted = false): string {
    try {
      const url = new URL(preview.baseUrl);
      if (!url.pathname.endsWith("/") && !/\.html?$/i.test(url.pathname)) {
        url.pathname = `${url.pathname}/`;
      }
      url.searchParams.set("seed", String(preview.seed));
      url.searchParams.set("scene", preview.sceneId);
      if (typeof preview.revision === "number") {
        url.searchParams.set("pm_rev", String(preview.revision));
      } else if (preview.artifactDigestLabel) {
        url.searchParams.set("pm_art", preview.artifactDigestLabel.slice(0, 12));
      }
      if (enableBridge) {
        url.searchParams.set("pm_bridge", "1");
      }
      if (muted) {
        url.searchParams.set("pm_muted", "1");
      } else {
        url.searchParams.delete("pm_muted");
      }
      return url.toString();
    } catch {
      const [baseOnly = preview.baseUrl, rawSearch = ""] = preview.baseUrl.split("?");
      const normalizedBase = baseOnly.replace(/\/+$/, "");
      const query = new URLSearchParams(rawSearch);
      query.set("seed", String(preview.seed));
      query.set("scene", preview.sceneId);
      if (typeof preview.revision === "number") {
        query.set("pm_rev", String(preview.revision));
      } else if (preview.artifactDigestLabel) {
        query.set("pm_art", preview.artifactDigestLabel.slice(0, 12));
      }
      if (enableBridge) {
        query.set("pm_bridge", "1");
      }
      if (muted) {
        query.set("pm_muted", "1");
      } else {
        query.delete("pm_muted");
      }
      return `${normalizedBase}/?${query.toString()}`;
    }
  }

  private unloadIframeToBlank(iframe: HTMLIFrameElement): Promise<boolean> {
    if (this.pendingUnload) {
      return this.pendingUnload;
    }
    if (!iframe.src || iframe.src === "about:blank") {
      return Promise.resolve(true);
    }
    const p = new Promise<boolean>((resolve) => {
      let settled = false;
      const finish = (ok: boolean) => {
        if (settled) return;
        settled = true;
        iframe.removeEventListener("load", onLoad);
        clearTimeout(unloadTimer);
        if (this.pendingUnload === p) {
          this.pendingUnload = null;
        }
        resolve(ok);
      };
      const onLoad = () => finish(true);
      const unloadTimer = setTimeout(() => finish(false), 1500);
      iframe.addEventListener("load", onLoad, { once: true });
      iframe.src = "about:blank";
    });
    this.pendingUnload = p;
    return p;
  }

  private waitForCandidateFrame(iframe: HTMLIFrameElement, preview: PreviewSessionInfo, signal?: AbortSignal): Promise<void> {
    const target = iframe.contentWindow;
    return new Promise((resolve, reject) => {
      const finish = (error?: Error) => {
        clearTimeout(timer);
        window.removeEventListener("message", onMessage);
        signal?.removeEventListener("abort", onAbort);
        if (error) reject(error);
        else resolve();
      };
      const onAbort = () => finish(new Error("Candidate frame was superseded"));
      const onMessage = (event: MessageEvent) => {
        if (event.source !== target || event.origin !== preview.origin) return;
        const data = event.data;
        if (data?.type === "pm:preview:frameReady" && data.protocolVersion === 1 &&
            data.nonce === preview.bridgeNonce && data.artifactDigestHex === preview.artifactDigestHex) finish();
      };
      const timer = setTimeout(() => finish(new Error("Candidate did not draw a ready frame")), 9_000);
      if (!target || !preview.bridgeNonce || signal?.aborted) {
        onAbort();
        return;
      }
      window.addEventListener("message", onMessage);
      signal?.addEventListener("abort", onAbort, { once: true });
      try {
        target.postMessage({ type: "pm:preview:checkFrame", protocolVersion: 1, nonce: preview.bridgeNonce }, preview.origin);
      } catch {
        finish(new Error("Candidate frame negotiation failed"));
      }
    });
  }

  async mount(
    iframe: HTMLIFrameElement,
    opts: StageMountOptions,
  ): Promise<{ preview: PreviewSessionInfo; bridge: BridgeConnectResult; mounted: boolean }> {
    const seq = ++this.mountSeq;
    const canContinue = () =>
      seq === this.mountSeq && !opts.signal?.aborted && (opts.canMount?.() ?? true);
    const superseded = { preview: opts.preview, bridge: { mode: "superseded" as const }, mounted: false };
    if (!canContinue()) return superseded;
    const swap = opts.candidateSwap;
    const previous = this.currentPreview;
    const previousMuted = this.currentMuted;
    const previousBridgeEnabled = this.currentBridgeEnabled;
    const previousTuningSpecs = this.currentTuningSpecs;
    let leftPreviousFrame = false;
    let accepted = false;
    let transitioning = false;

    let cancelLoad: (() => void) | undefined;
    const cancelNavigation = () => {
      if (seq !== this.mountSeq) return;
      cancelLoad?.();
      if (swap) return;
      this.bridge.disconnectImmediate();
      this.currentPreview = null;
      this.loadingPreview = null;
      this.activeIframe = null;
      void this.unloadIframeToBlank(iframe);
    };

    try {
      // Capture the outgoing revision before tearing it down.
      let frozen: string | null = null;
      if (opts.captureFreezeFrame && opts.captureRect && opts.onFreezeFrame) {
        frozen = await opts.captureRect().catch(() => null);
        if (!canContinue()) return superseded;
      }
      if (swap && (!swap.canLeaveCurrentFrame() || (previous && !isSafeImageDataUrl(frozen, 16_000_000)))) return superseded;
      if (frozen) opts.onFreezeFrame?.(frozen);
      transitioning = true;
      for (const cb of this.previewTransitionListeners) cb(true);

      this.currentPreview = null;
      this.loadingPreview = null;
      this.activeIframe = null;
      leftPreviousFrame = true;
      if (swap) this.bridge.disconnectImmediate();
      else await this.bridge.teardown();
      if (!canContinue()) return superseded;
      const unloaded = await this.unloadIframeToBlank(iframe);
      if (!canContinue()) return superseded;
      if (!unloaded) {
        throw new Error("Previous preview iframe did not finish unloading cleanly");
      }

      // Reset runtime console buffer for the incoming preview and arm strict origin/source listener
      this.ensureConsoleMessageListener();
      this.resetConsoleBuffer();
      this.activeIframe = iframe;
      this.loadingPreview = opts.preview;

      // Leaving Game during load cancels the navigation before the stage is hidden.
      opts.signal?.addEventListener("abort", cancelNavigation, { once: true });
      const enableBridge = opts.enableBridge !== false;
      await new Promise<void>((resolve, reject) => {
        const cleanup = () => {
          iframe.removeEventListener("load", onLoad);
          iframe.removeEventListener("error", onError);
          clearTimeout(timer);
          cancelLoad = undefined;
        };
        const onLoad = () => {
          cleanup();
          resolve();
        };
        const onError = () => {
          cleanup();
          reject(new Error("Preview iframe failed to load"));
        };
        const timer = setTimeout(() => {
          cleanup();
          reject(new Error("Preview iframe load timed out"));
        }, 15_000);

        cancelLoad = onLoad;
        iframe.addEventListener("load", onLoad);
        iframe.addEventListener("error", onError);
        iframe.src = this.buildPreviewUrl(opts.preview, enableBridge, Boolean(opts.muted));
      });

      if (!canContinue()) {
        cancelNavigation();
        return superseded;
      }

      let bridgeResult: BridgeConnectResult = { mode: "legacy" };
      if (swap) await this.waitForCandidateFrame(iframe, opts.preview, opts.signal);
      if (enableBridge && iframe.contentWindow && opts.preview.bridgeNonce) {
        bridgeResult = await this.bridge.connect({
          targetWindow: iframe.contentWindow,
          targetOrigin: opts.preview.origin,
          nonce: opts.preview.bridgeNonce,
          ...(opts.tuningSpecs ? { tuningSpecs: opts.tuningSpecs } : {}),
        });
      }

      if (!canContinue() || bridgeResult.mode === "superseded") {
        cancelNavigation();
        return superseded;
      }
      if (swap) {
        if (this.consoleEntries.some((entry) => entry.source !== "console")) throw new Error("Candidate encountered a runtime error");
        accepted = await swap.settle(true);
        if (!accepted || seq !== this.mountSeq) return superseded;
      }

      this.currentPreview = opts.preview;
      this.loadingPreview = null;
      this.activeIframe = iframe;
      this.currentMuted = Boolean(opts.muted);
      this.currentBridgeEnabled = enableBridge;
      this.currentTuningSpecs = opts.tuningSpecs;
      this.muteAwaitingGesture = false;
      if (opts.muted || swap) this.setPreviewMuted(this.currentMuted);
      if (opts.abState) this.setAbState(opts.abState);
      return { preview: opts.preview, bridge: bridgeResult, mounted: true };
    } catch (err) {
      if (seq === this.mountSeq && (!swap || leftPreviousFrame)) {
        this.loadingPreview = null;
        this.activeIframe = null;
      }
      throw err;
    } finally {
      opts.signal?.removeEventListener("abort", cancelNavigation);
      if (swap && !accepted) {
        await swap.settle(false).catch(() => false);
        if (leftPreviousFrame && seq === this.mountSeq) {
          this.bridge.disconnectImmediate();
          if (previous && swap.canRestore()) {
            await this.mount(iframe, {
              preview: previous,
              muted: previousMuted,
              enableBridge: previousBridgeEnabled,
              ...(previousTuningSpecs ? { tuningSpecs: previousTuningSpecs } : {}),
              ...(opts.onFreezeFrame ? { onFreezeFrame: opts.onFreezeFrame } : {}),
            }).catch(() => undefined);
          } else {
            this.currentPreview = null;
            this.loadingPreview = null;
            this.activeIframe = null;
            await this.unloadIframeToBlank(iframe);
          }
        }
      }
      if (seq === this.mountSeq) {
        opts.onFreezeFrame?.(null);
        if (transitioning) for (const cb of this.previewTransitionListeners) cb(false);
      }
    }
  }

  async unmount(iframe: HTMLIFrameElement): Promise<void> {
    const seq = ++this.mountSeq;
    this.currentPreview = null;
    this.loadingPreview = null;
    this.activeIframe = null;
    this.currentMuted = false;
    this.currentBridgeEnabled = true;
    this.currentTuningSpecs = undefined;
    this.muteAwaitingGesture = false;
    this.abState = null;
    try {
      for (const cb of this.previewTransitionListeners) cb(true);
      this.resetConsoleBuffer();
      await this.bridge.teardown();
      await this.unloadIframeToBlank(iframe);
    } finally {
      if (seq === this.mountSeq) {
        for (const cb of this.previewTransitionListeners) cb(false);
      }
    }
  }
}
