export interface AlpineBootGuard {
  readonly token: number;
  readonly signal: AbortSignal;
  readonly aborted: boolean;
  abort(reason?: string): void;
  registerCleanup(cleanup: () => void): void;
}

export interface AlpineBootFbLike {
  ready?: boolean;
  error?: string | null;
  aborted?: boolean;
}

export interface AlpineBootHost {
  __PM_ALPINE_BOOT__?: AlpineBootGuard;
  __PM_ALPINE_BOOT_ABORT__?: boolean;
  __fb?: AlpineBootFbLike;
}

let nextBootToken = 0;

export function createAlpineBootGuard(host: AlpineBootHost): AlpineBootGuard {
  const previous = host.__PM_ALPINE_BOOT__;
  if (previous && !previous.aborted) {
    previous.abort("superseded-by-new-boot");
  }

  const token = ++nextBootToken;
  const controller = new AbortController();
  const cleanups = new Set<() => void>();

  const runCleanups = (): void => {
    for (const cleanup of [...cleanups]) {
      cleanups.delete(cleanup);
      try {
        cleanup();
      } catch {
        // Ignore individual teardown errors so all remaining resources still release.
      }
    }
  };

  const guard: AlpineBootGuard = {
    token,
    signal: controller.signal,
    get aborted() {
      return controller.signal.aborted;
    },
    registerCleanup(cleanup: () => void): void {
      if (controller.signal.aborted) {
        try {
          cleanup();
        } catch {
          // Ignore teardown error.
        }
        return;
      }
      cleanups.add(cleanup);
    },
    abort(reason = "alpine-webgpu-boot-aborted"): void {
      host.__PM_ALPINE_BOOT_ABORT__ = true;
      if (controller.signal.aborted) {
        runCleanups();
        return;
      }
      controller.abort(reason);
      runCleanups();
      if (host.__fb && !host.__fb.ready) {
        host.__fb.aborted = true;
      }
    },
  };

  host.__PM_ALPINE_BOOT__ = guard;
  host.__PM_ALPINE_BOOT_ABORT__ = false;
  return guard;
}

export function isAlpineBootCancelled(host: AlpineBootHost, expectedToken?: number): boolean {
  if (host.__PM_ALPINE_BOOT_ABORT__ === true) return true;
  const active = host.__PM_ALPINE_BOOT__;
  if (!active) return false;
  if (active.aborted || active.signal.aborted) return true;
  if (expectedToken !== undefined && active.token !== expectedToken) return true;
  return false;
}

export interface WebGpuBootFlowOptions<TFb extends AlpineBootFbLike> {
  readonly host: AlpineBootHost & { __fb?: TFb };
  readonly requestAdapter: () => Promise<unknown>;
  readonly loadScript: (signal: AbortSignal) => Promise<{ remove(): void } | void>;
  readonly onReady: (fb: TFb) => void;
  readonly onFallback: (reason: string, error?: unknown) => void;
  readonly adapterTimeoutMs?: number;
  readonly bootTimeoutMs?: number;
  readonly pollIntervalMs?: number;
  readonly now?: () => number;
  readonly scheduleTimeout?: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>;
  readonly cancelTimeout?: (id: ReturnType<typeof setTimeout>) => void;
}

export async function runWebGpuBootFlow<TFb extends AlpineBootFbLike>(
  options: WebGpuBootFlowOptions<TFb>,
): Promise<{ readonly guard: AlpineBootGuard; readonly outcome: "gpu" | "fallback" | "aborted" }> {
  const {
    host,
    requestAdapter,
    loadScript,
    onReady,
    onFallback,
    adapterTimeoutMs = 2500,
    bootTimeoutMs = 12_000,
    pollIntervalMs = 100,
    now = () => performance.now(),
    scheduleTimeout = (fn, ms) => setTimeout(fn, ms),
    cancelTimeout = (id) => clearTimeout(id),
  } = options;

  const guard = createAlpineBootGuard(host);
  let loadedScript: { remove(): void } | null = null;
  let settled = false;

  const abortAndCleanup = (reason: string): void => {
    if (settled) return;
    settled = true;
    guard.abort(reason);
    try {
      loadedScript?.remove();
    } catch {
      // Ignore DOM cleanup failure.
    }
    loadedScript = null;
    if (host.__fb && !host.__fb.ready) {
      delete host.__fb;
    }
  };

  try {
    let adapterTimer: ReturnType<typeof setTimeout> | undefined;
    const adapter = await Promise.race([
      Promise.resolve().then(() => requestAdapter()),
      new Promise<null>((resolve) => {
        adapterTimer = scheduleTimeout(() => resolve(null), adapterTimeoutMs);
      }),
    ]).finally(() => {
      if (adapterTimer !== undefined) cancelTimeout(adapterTimer);
    });

    if (guard.aborted) {
      abortAndCleanup("aborted-during-adapter");
      return { guard, outcome: "aborted" };
    }
    if (!adapter) {
      abortAndCleanup("webgpu-adapter-unavailable");
      onFallback("webgpu-adapter-unavailable");
      return { guard, outcome: "fallback" };
    }

    const deadline = now() + bootTimeoutMs;
    const scriptTimer = scheduleTimeout(() => guard.abort("webgpu-script-timeout"), bootTimeoutMs);
    try {
      const scriptHandle = await loadScript(guard.signal);
      if (scriptHandle && typeof scriptHandle.remove === "function") {
        loadedScript = scriptHandle;
      }
    } finally {
      cancelTimeout(scriptTimer);
    }

    while (!guard.aborted && !host.__fb?.ready && !host.__fb?.error && now() < deadline) {
      const remaining = Math.max(0, deadline - now());
      if (remaining === 0) break;
      await new Promise<void>((resolve) => {
        const waitMs = Math.min(pollIntervalMs, remaining);
        let timerId: ReturnType<typeof setTimeout> | undefined;
        const done = () => {
          guard.signal.removeEventListener("abort", done);
          if (timerId !== undefined) cancelTimeout(timerId);
          resolve();
        };
        guard.signal.addEventListener("abort", done, { once: true });
        timerId = scheduleTimeout(done, waitMs);
      });
    }

    if (guard.aborted) {
      const isTimeout = guard.signal.reason === "webgpu-script-timeout";
      abortAndCleanup(isTimeout ? "webgpu-boot-timeout" : "webgpu-boot-aborted");
      if (isTimeout) {
        onFallback("webgpu-boot-timeout", new Error("WebGPU script load timed out"));
        return { guard, outcome: "fallback" };
      }
      return { guard, outcome: "aborted" };
    }

    if (!host.__fb?.ready) {
      const reason = host.__fb?.error ? "webgpu-boot-error" : "webgpu-boot-timeout";
      const err = new Error(host.__fb?.error ?? "WebGPU renderer did not become ready");
      abortAndCleanup(reason);
      onFallback(reason, err);
      return { guard, outcome: "fallback" };
    }

    settled = true;
    onReady(host.__fb);
    return { guard, outcome: "gpu" };
  } catch (err) {
    if (guard.aborted && guard.signal.reason !== "webgpu-script-timeout") {
      abortAndCleanup("webgpu-boot-aborted");
      return { guard, outcome: "aborted" };
    }
    const reason = guard.signal.reason === "webgpu-script-timeout" ? "webgpu-boot-timeout" : "webgpu-boot-failed";
    abortAndCleanup(reason);
    onFallback(reason, err);
    return { guard, outcome: "fallback" };
  }
}
