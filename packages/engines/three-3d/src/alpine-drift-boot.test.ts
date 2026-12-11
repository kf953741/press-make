import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Three3DEngineAdapter } from "./adapter.js";
import {
  createAlpineBootGuard,
  isAlpineBootCancelled,
  runWebGpuBootFlow,
  type AlpineBootHost,
} from "../templates/alpine-drift/src/game/webgpuBootGuard.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const playJsPath = path.resolve(__dirname, "../templates/alpine-drift/assets/fb/play.js");

function createDeferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function extractRunAlpinePlayBootSource(playJsSource: string): string {
  const start = playJsSource.indexOf("async function runAlpinePlayBoot()");
  const end = playJsSource.indexOf("await runAlpinePlayBoot();", start);
  if (start < 0 || end < 0) {
    throw new Error("Could not locate runAlpinePlayBoot() in alpine-drift/assets/fb/play.js");
  }
  return playJsSource.slice(start, end);
}

interface ListenerRecord {
  target: "window" | "document";
  type: string;
  fn: unknown;
  opts: unknown;
}

function makeTrackedTarget(
  name: "window" | "document",
  activeListeners: ListenerRecord[],
) {
  return {
    addEventListener(type: string, fn: unknown, opts?: unknown) {
      activeListeners.push({ target: name, type, fn, opts });
    },
    removeEventListener(type: string, fn: unknown, opts?: unknown) {
      const idx = activeListeners.findIndex(
        (entry) => entry.target === name && entry.type === type && entry.fn === fn && entry.opts === opts,
      );
      if (idx >= 0) activeListeners.splice(idx, 1);
    },
    dispatchEvent: vi.fn(),
  };
}

function runExtractedPlayBoot(
  fnSource: string,
  env: Record<string, unknown>,
): Promise<void> {
  const keys = Object.keys(env);
  const values = Object.values(env);
  const factory = new Function(...keys, `${fnSource}\nreturn runAlpinePlayBoot();`) as (
    ...args: unknown[]
  ) => Promise<void>;
  return factory(...values);
}

const tempDirs: string[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true });
  }
});

describe("Alpine Drift WebGPU boot cancellation guard", () => {
  it("aborts the boot token on 12s timeout, runs registered cleanups, and falls back to Canvas2D once", async () => {
    vi.useFakeTimers();
    try {
      const host: AlpineBootHost = {};
      const cleanupSpy = vi.fn();
      const removeScriptSpy = vi.fn();
      const onReady = vi.fn();
      const onFallback = vi.fn();

      const bootPromise = runWebGpuBootFlow({
        host,
        requestAdapter: async () => ({ name: "fake-adapter" }),
        loadScript: async (signal) => {
          expect(signal.aborted).toBe(false);
          host.__PM_ALPINE_BOOT__!.registerCleanup(cleanupSpy);
          host.__fb = { ready: false, error: null };
          return { remove: removeScriptSpy };
        },
        onReady,
        onFallback,
        bootTimeoutMs: 12_000,
        pollIntervalMs: 100,
        now: () => Date.now(),
      });

      await vi.advanceTimersByTimeAsync(12_100);
      const result = await bootPromise;

      expect(result.outcome).toBe("fallback");
      expect(result.guard.aborted).toBe(true);
      expect(result.guard.signal.aborted).toBe(true);
      expect(host.__PM_ALPINE_BOOT_ABORT__).toBe(true);
      expect(isAlpineBootCancelled(host, result.guard.token)).toBe(true);
      expect(cleanupSpy).toHaveBeenCalledTimes(1);
      expect(removeScriptSpy).toHaveBeenCalledTimes(1);
      expect(host.__fb).toBeUndefined();
      expect(onReady).not.toHaveBeenCalled();
      expect(onFallback).toHaveBeenCalledTimes(1);
      expect(onFallback.mock.calls[0]?.[0]).toBe("webgpu-boot-timeout");
    } finally {
      vi.useRealTimers();
    }
  });

  it("blocks late-resolving play.js init after 12s timeout during createStage without starting listeners, audio, or RAF", async () => {
    const playJsSource = await readFile(playJsPath, "utf8");
    const runBootSource = extractRunAlpinePlayBootSource(playJsSource);

    const activeListeners: ListenerRecord[] = [];
    const mockWindow = Object.assign(makeTrackedTarget("window", activeListeners), {} as AlpineBootHost);
    const mockDocument = Object.assign(makeTrackedTarget("document", activeListeners), {
      hidden: false,
      pointerLockElement: null,
      documentElement: {},
      createElement: () => ({}),
      exitPointerLock: vi.fn(),
    });

    const guard = createAlpineBootGuard(mockWindow);

    const terrainDeferred = createDeferred<object>();
    const stageDeferred = createDeferred<{
      lost: boolean;
      renderer: { backend: { isWebGPUBackend: boolean } };
      dispose: ReturnType<typeof vi.fn>;
      render: ReturnType<typeof vi.fn>;
      onGraphicsLost: ReturnType<typeof vi.fn>;
    }>();
    const createSimSpy = vi.fn();
    const createPictureSpy = vi.fn();
    const createAudioSpy = vi.fn();
    const initUiSpy = vi.fn();
    const installEscSpy = vi.fn();
    const rafSpy = vi.fn();

    const bootPromise = runExtractedPlayBoot(runBootSource, {
      window: mockWindow,
      document: mockDocument,
      addEventListener: mockWindow.addEventListener.bind(mockWindow),
      removeEventListener: mockWindow.removeEventListener.bind(mockWindow),
      requestAnimationFrame: rafSpy,
      performance: { mark: vi.fn(), now: () => 0 },
      query: new URLSearchParams(),
      host: { muted: false, paused: false, onMute: vi.fn(), onPause: vi.fn(), ready: vi.fn() },
      canvas: {},
      uiRoot: { style: {}, appendChild: vi.fn() },
      graphicsStatus: "ready",
      snowName: (s: string) => s,
      HALF_L: 100,
      R: 200,
      Matrix4: class {},
      Vector3: class {},
      Quaternion: class {},
      three_webgpu_exports: {},
      wrapX: (x: number) => x,
      rollRig: vi.fn(),
      loadAlpineScans: () => Promise.resolve(),
      loadTerrainData: () => terrainDeferred.promise,
      createStage: () => stageDeferred.promise,
      createWorld: vi.fn(),
      createPrefs: vi.fn(),
      createSim: createSimSpy,
      createPicture: createPictureSpy,
      createAudio: createAudioSpy,
      createGame: vi.fn(),
      initUI: initUiSpy,
      installEscapeGuard: installEscSpy,
      createAutoRes: vi.fn(),
    });

    // Timeout triggers Canvas2D fallback while play.js is still awaiting createStage().
    guard.abort("webgpu-boot-timeout");

    // Late resolution arrives after timeout!
    const lateStage = {
      lost: false,
      renderer: { backend: { isWebGPUBackend: true } },
      dispose: vi.fn(),
      render: vi.fn(),
      onGraphicsLost: vi.fn(),
    };
    terrainDeferred.resolve({});
    stageDeferred.resolve(lateStage);
    await bootPromise;

    expect(lateStage.dispose).toHaveBeenCalledTimes(1);
    expect(createSimSpy).not.toHaveBeenCalled();
    expect(createPictureSpy).not.toHaveBeenCalled();
    expect(createAudioSpy).not.toHaveBeenCalled();
    expect(initUiSpy).not.toHaveBeenCalled();
    expect(installEscSpy).not.toHaveBeenCalled();
    expect(rafSpy).not.toHaveBeenCalled();
    expect(activeListeners).toEqual([]);
    expect(mockWindow.__fb?.ready).not.toBe(true);
  });

  it("blocks late-resolving play.js pipeline warm-up after 12s timeout and disposes stage, sim, and picture cleanly", async () => {
    const playJsSource = await readFile(playJsPath, "utf8");
    const runBootSource = extractRunAlpinePlayBootSource(playJsSource);

    const activeListeners: ListenerRecord[] = [];
    const mockWindow = Object.assign(makeTrackedTarget("window", activeListeners), {} as AlpineBootHost);
    const mockDocument = Object.assign(makeTrackedTarget("document", activeListeners), {
      hidden: false,
      pointerLockElement: null,
      documentElement: {},
      createElement: () => ({}),
      exitPointerLock: vi.fn(),
    });

    const guard = createAlpineBootGuard(mockWindow);

    const stage = {
      lost: false,
      renderer: { backend: { isWebGPUBackend: true } },
      dispose: vi.fn(),
      render: vi.fn(),
      onGraphicsLost: vi.fn(),
    };
    const simDispose = vi.fn();
    const simLoop = vi.fn();
    const sim = {
      frame: { time: 0, events: [], rider: { present: false, position: [0, 0, 0], velocity: [0, 0, 0], speed: 0 }, jet: { fuel: 1, thrust: 0, on: false } },
      stats: { respawns: 0, rescues: 0, simMs: 0, ourMs: 0 },
      tuning: {},
      setControl: vi.fn(),
      setJetHold: vi.fn(),
      setFuel: vi.fn(),
      setAim: vi.fn(),
      setSolids: vi.fn(),
      update: vi.fn(),
      loop: simLoop,
      dispose: simDispose,
    };
    const pipelinesDeferred = createDeferred<void>();
    const pictureDispose = vi.fn();
    const picture = {
      preparePipelines: () => pipelinesDeferred.promise,
      warm: vi.fn(),
      update: vi.fn(),
      dispose: pictureDispose,
      props: { colliders: [], beacons: { setLit: vi.fn() }, rings: { reset: vi.fn() } },
      sky: {},
      deform: {},
    };
    const audioPrepare = vi.fn();
    const createAudioSpy = vi.fn(() => ({
      prepare: audioPrepare,
      dispose: vi.fn(),
      setMuted: vi.fn(),
      setPaused: vi.fn(),
    }));
    const initUiSpy = vi.fn();
    const installEscSpy = vi.fn();
    const rafSpy = vi.fn();

    const bootPromise = runExtractedPlayBoot(runBootSource, {
      window: mockWindow,
      document: mockDocument,
      addEventListener: mockWindow.addEventListener.bind(mockWindow),
      removeEventListener: mockWindow.removeEventListener.bind(mockWindow),
      requestAnimationFrame: rafSpy,
      performance: { mark: vi.fn(), now: () => 0 },
      query: new URLSearchParams(),
      host: { muted: false, paused: false, onMute: vi.fn(), onPause: vi.fn(), ready: vi.fn() },
      canvas: {},
      uiRoot: { style: {}, appendChild: vi.fn() },
      graphicsStatus: "ready",
      snowName: (s: string) => s,
      HALF_L: 100,
      R: 200,
      Matrix4: class {},
      Vector3: class {},
      Quaternion: class {},
      three_webgpu_exports: {},
      wrapX: (x: number) => x,
      rollRig: vi.fn(),
      loadAlpineScans: () => Promise.resolve(),
      loadTerrainData: () => Promise.resolve({}),
      createStage: () => Promise.resolve(stage),
      createWorld: () => ({ features: { spawn: { x: 0, y: 0, z: 0, heading: 0 }, rings: [], beacons: [] } }),
      createPrefs: () => ({ data: { quality: 2, muted: false } }),
      createSim: () => Promise.resolve(sim),
      createPicture: () => Promise.resolve(picture),
      createAudio: createAudioSpy,
      createGame: vi.fn(),
      initUI: initUiSpy,
      installEscapeGuard: installEscSpy,
      createAutoRes: vi.fn(),
    });

    // Let Promise.all reach preparePipelines().
    await new Promise((resolve) => setTimeout(resolve, 10));

    // Timeout fires while WebGPU pipeline compilation is still pending!
    guard.abort("webgpu-boot-timeout");

    // Stage and sim already created must be torn down immediately on abort!
    expect(stage.dispose).toHaveBeenCalledTimes(1);
    expect(simDispose).toHaveBeenCalledTimes(1);

    // Now the slow pipeline compilation finally resolves late.
    pipelinesDeferred.resolve();
    await bootPromise;

    // Late picture must be disposed, and ZERO audio/UI/listeners/RAF loops may start!
    expect(pictureDispose).toHaveBeenCalledTimes(1);
    expect(createAudioSpy).not.toHaveBeenCalled();
    expect(audioPrepare).not.toHaveBeenCalled();
    expect(initUiSpy).not.toHaveBeenCalled();
    expect(installEscSpy).not.toHaveBeenCalled();
    expect(simLoop).not.toHaveBeenCalled();
    expect(rafSpy).not.toHaveBeenCalled();
    expect(activeListeners).toEqual([]);
    expect(mockWindow.__fb?.ready).not.toBe(true);
  });

  it("scaffolds, validates with 0 diagnostics, and builds alpine-drift cleanly", async () => {
    const workDir = await mkdtemp(path.join(os.tmpdir(), "pm-alpine-boot-"));
    const outDir = await mkdtemp(path.join(os.tmpdir(), "pm-alpine-boot-out-"));
    tempDirs.push(workDir, outDir);

    const engine = new Three3DEngineAdapter();
    await engine.scaffold(workDir, "alpine-drift", "Alpine Drift Boot Guard Check");
    const result = await engine.validateAndBuild(workDir, outDir, { timeoutMs: 30_000 });
    expect(result.validation.issues).toEqual([]);
    expect(result.validation.ok).toBe(true);
    expect(result.artifact).toBeDefined();
  });
});
