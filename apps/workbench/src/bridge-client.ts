import type { ProjectedStageObject, StageProjectionSnapshot } from "./types.js";

export type BridgeMode = "disconnected" | "connecting" | "connected" | "legacy";

export interface NormalizedStagePoint {
  normX: number;
  normY: number;
  inside: boolean;
}

/**
 * Pure DPI-independent coordinate mapper from CSS pointer coordinates onto `[0..1]` stage space.
 * Because `getBoundingClientRect()` and `clientX`/`clientY` both use CSS pixels (independent of
 * Windows 100%/125%/150% DPI scaling / `devicePixelRatio`), dividing the offset by the rect
 * width/height maps accurately at every scale factor.
 */
export function clientPointToNormalizedStageCoords(
  rect: { left: number; top: number; width: number; height: number },
  clientX: number,
  clientY: number,
): NormalizedStagePoint {
  if (
    !Number.isFinite(rect.width) ||
    !Number.isFinite(rect.height) ||
    rect.width <= 0 ||
    rect.height <= 0 ||
    !Number.isFinite(clientX) ||
    !Number.isFinite(clientY)
  ) {
    return { normX: -1, normY: -1, inside: false };
  }
  const normX = (clientX - rect.left) / rect.width;
  const normY = (clientY - rect.top) / rect.height;
  const inside = normX >= 0 && normX <= 1 && normY >= 0 && normY <= 1;
  return {
    normX: Math.max(0, Math.min(1, normX)),
    normY: Math.max(0, Math.min(1, normY)),
    inside,
  };
}

/**
 * Guard helper for IME (Chinese / Japanese / Korean) Enter-key handling.
 * Prevents submitting a composer message while the user is confirming an IME candidate!
 */
export function shouldSubmitComposerKeydown(ev: {
  key: string;
  shiftKey: boolean;
  isComposing?: boolean;
  keyCode?: number;
  imeComposingState: boolean;
}): boolean {
  if (ev.key !== "Enter" || ev.shiftKey) return false;
  if (ev.imeComposingState || ev.isComposing || ev.keyCode === 229) return false;
  return true;
}

interface PendingRpc {
  resolve: (data: Record<string, unknown>) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

export interface BridgeConnectResult {
  mode: "connected" | "legacy";
  tuning?: Record<string, number | boolean>;
  sceneId?: string;
  seed?: number;
  phase?: string;
}

/**
 * Typed Workbench-side `MessageChannel` + Nonce client for Press Make's cross-origin game preview.
 * - Handshakes ONLY with the exact `targetOrigin` and per-mount `nonce` issued by StudioHost.
 * - Automatically falls back to `"legacy"` mode without throwing if framing an older Stage 1
 *   artifact that predates `previewBridge.ts`.
 */
export class PreviewBridgeClient {
  private port: MessagePort | null = null;
  private mode: BridgeMode = "disconnected";
  private lastProjection: StageProjectionSnapshot | null = null;
  private pending = new Map<string, PendingRpc>();
  private reqCounter = 0;
  private onProjectionListeners = new Set<(snap: StageProjectionSnapshot) => void>();
  private onModeListeners = new Set<(mode: BridgeMode) => void>();

  getMode(): BridgeMode {
    return this.mode;
  }

  getLastProjection(): StageProjectionSnapshot | null {
    return this.lastProjection;
  }

  onProjection(listener: (snap: StageProjectionSnapshot) => void): () => void {
    this.onProjectionListeners.add(listener);
    return () => this.onProjectionListeners.delete(listener);
  }

  onModeChange(listener: (mode: BridgeMode) => void): () => void {
    this.onModeListeners.add(listener);
    return () => this.onModeListeners.delete(listener);
  }

  private setMode(next: BridgeMode): void {
    if (this.mode === next) return;
    this.mode = next;
    for (const listener of this.onModeListeners) {
      listener(next);
    }
  }

  async connect(params: {
    targetWindow: Window;
    targetOrigin: string;
    nonce: string;
    timeoutMs?: number;
    maxAttempts?: number;
  }): Promise<BridgeConnectResult> {
    this.disconnectImmediate();
    this.setMode("connecting");

    const timeoutMs = params.timeoutMs ?? 3500;
    const maxAttempts = params.maxAttempts ?? 16;
    const attemptIntervalMs = Math.max(80, Math.floor(timeoutMs / maxAttempts));

    const startTime = Date.now();
    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      if (Date.now() - startTime >= timeoutMs) break;

      const result = await this.trySingleHandshake(
        params.targetWindow,
        params.targetOrigin,
        params.nonce,
        Math.min(attemptIntervalMs + 140, timeoutMs),
      );
      if (result) {
        this.setMode("connected");
        return result;
      }
      await new Promise((r) => setTimeout(r, attemptIntervalMs));
    }

    // Legacy Stage 1 artifact (no `previewBridge.ts`) or bridge disabled — degrade cleanly!
    this.disconnectImmediate();
    this.setMode("legacy");
    return { mode: "legacy" };
  }

  private trySingleHandshake(
    targetWindow: Window,
    targetOrigin: string,
    nonce: string,
    waitMs: number,
  ): Promise<BridgeConnectResult | null> {
    return new Promise((resolve) => {
      const channel = new MessageChannel();
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        try {
          channel.port1.onmessage = null;
          channel.port1.close();
        } catch {
          // ignore
        }
        resolve(null);
      }, waitMs);

      channel.port1.onmessage = (ev: MessageEvent) => {
        const msg = ev.data as Record<string, unknown> | null;
        if (!msg || typeof msg !== "object") return;
        if (!settled && msg.type === "pm:bridge:ready") {
          if (msg.protocolVersion !== 1 || msg.nonce !== nonce) {
            return;
          }
          settled = true;
          clearTimeout(timer);
          this.port = channel.port1;
          channel.port1.onmessage = (portEv: MessageEvent) => this.handlePortMessage(portEv);
          resolve({
            mode: "connected",
            ...(msg.tuning && typeof msg.tuning === "object"
              ? { tuning: msg.tuning as Record<string, number | boolean> }
              : {}),
            ...(typeof msg.sceneId === "string" ? { sceneId: msg.sceneId } : {}),
            ...(typeof msg.seed === "number" ? { seed: msg.seed } : {}),
            ...(typeof msg.phase === "string" ? { phase: msg.phase } : {}),
          });
          return;
        }
        if (settled) {
          this.handlePortMessage(ev);
        }
      };

      channel.port1.start();
      try {
        targetWindow.postMessage(
          {
            type: "pm:bridge:connect",
            protocolVersion: 1,
            nonce,
          },
          targetOrigin,
          [channel.port2],
        );
      } catch {
        settled = true;
        clearTimeout(timer);
        try {
          channel.port1.close();
        } catch {
          // ignore
        }
        resolve(null);
      }
    });
  }

  private handlePortMessage(ev: MessageEvent): void {
    const msg = ev.data as Record<string, unknown> | null;
    if (!msg || typeof msg !== "object") return;

    if (msg.type === "pm:bridge:projection") {
      const snap = msg as unknown as StageProjectionSnapshot;
      this.lastProjection = snap;
      for (const listener of this.onProjectionListeners) {
        listener(snap);
      }
      return;
    }

    const reqId = typeof msg.reqId === "string" ? msg.reqId : null;
    if (reqId) {
      const pending = this.pending.get(reqId);
      if (pending) {
        clearTimeout(pending.timer);
        this.pending.delete(reqId);
        pending.resolve(msg);
      }
    }
  }

  private callPort(
    payload: Record<string, unknown>,
    timeoutMs = 1500,
  ): Promise<Record<string, unknown> | null> {
    if (!this.port || this.mode !== "connected") return Promise.resolve(null);
    const reqId = `req-${++this.reqCounter}`;
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.pending.delete(reqId);
        resolve(null);
      }, timeoutMs);
      this.pending.set(reqId, {
        resolve: (data) => resolve(data),
        reject: () => resolve(null),
        timer,
      });
      try {
        this.port!.postMessage({ ...payload, reqId });
      } catch {
        clearTimeout(timer);
        this.pending.delete(reqId);
        resolve(null);
      }
    });
  }

  async tune(patch: Record<string, number | boolean>): Promise<{
    appliedKeys: string[];
    tuning?: Record<string, number | boolean>;
  } | null> {
    const res = await this.callPort({ type: "pm:bridge:tune", patch });
    if (!res || res.type !== "pm:bridge:tuned") return null;
    return {
      appliedKeys: Array.isArray(res.appliedKeys) ? (res.appliedKeys as string[]) : [],
      ...(res.tuning && typeof res.tuning === "object"
        ? { tuning: res.tuning as Record<string, number | boolean> }
        : {}),
    };
  }

  async pick(normX: number, normY: number): Promise<ProjectedStageObject | null> {
    const res = await this.callPort({ type: "pm:bridge:pick", normX, normY });
    if (!res || res.type !== "pm:bridge:picked") return null;
    return (res.object as ProjectedStageObject | null) ?? null;
  }

  async select(objectId: string | null): Promise<string | null> {
    const res = await this.callPort({ type: "pm:bridge:select", objectId });
    if (!res || res.type !== "pm:bridge:selected") return null;
    return typeof res.selectedObjectId === "string" ? res.selectedObjectId : null;
  }

  async restart(seed?: number, autoPlay = true): Promise<boolean> {
    const res = await this.callPort({
      type: "pm:bridge:restart",
      ...(typeof seed === "number" ? { seed } : {}),
      autoPlay,
    });
    return Boolean(res && res.type === "pm:bridge:restarted");
  }

  async requestProjection(): Promise<void> {
    if (!this.port || this.mode !== "connected") return;
    try {
      this.port.postMessage({ type: "pm:bridge:request_projection" });
    } catch {
      // ignore
    }
  }

  async teardown(): Promise<void> {
    if (this.port && this.mode === "connected") {
      await this.callPort({ type: "pm:bridge:teardown" }, 350);
    }
    this.disconnectImmediate();
  }

  disconnectImmediate(): void {
    for (const [, p] of this.pending) {
      clearTimeout(p.timer);
      p.reject(new Error("Bridge disconnected"));
    }
    this.pending.clear();
    if (this.port) {
      try {
        this.port.onmessage = null;
        this.port.close();
      } catch {
        // ignore
      }
      this.port = null;
    }
    this.lastProjection = null;
    this.setMode("disconnected");
  }
}
