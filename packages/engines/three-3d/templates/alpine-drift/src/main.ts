import { createFixedStepPresentation, lerpPresentationAngle, lerpPresentationValue } from "@pressmake/game-sdk";
import { webGpuPhysicsTuning } from "./game/liveTuning.js";
import configFile from "./config.json" with { type: "json" };
import { createAlpineAudio } from "./game/audio.js";
import { initDormantPreviewBridge, type TuningSpecLike } from "./game/previewBridge.js";
import { bindTouchControls, createRaceUi } from "./game/raceUi.js";
import { createRosterUi, findUi, isRiderId, resolveInitialRider, saveRider } from "./game/rosterUi.js";
import { AlpineDriftSim, SCENE_ID, STEP } from "./game/sim.js";
import { surfaceAt, type AlpineSurface } from "./game/terrain.js";
import {
  DEFAULT_RIDERS,
  RIDER_IDS,
  type AlpineInput,
  type AlpineTuning,
  type ObjectRef,
  type PlayerPose,
  type RiderId,
  type SimEvent,
} from "./game/types.js";
import { createAlpineView } from "./game/view.js";
import { runWebGpuBootFlow, type AlpineBootGuard } from "./game/webgpuBootGuard.js";

interface FbLiveState {
  renderer?: string;
  sceneId?: string;
  seed?: number;
  t?: number;
  playTick?: number;
  started?: boolean;
  paused?: boolean;
  surface?: AlpineSurface;
  state?: string;
  grounded?: boolean;
  x?: number;
  y?: number;
  z?: number;
  agl?: number;
  speed?: number;
  fuel?: number;
  thrust?: number;
  jet?: boolean;
  score?: number;
  ringsPassed?: number;
  combo?: number;
  totalRings?: number;
  activeBoneCount?: number;
  surfaceTrailPoints?: number;
}

interface FbRuntime {
  ready?: boolean;
  error?: string | null;
  graphicsStatus?: "ready" | "recovering" | "unavailable";
  activeRider?: string;
  start?: () => void;
  setPaused?: (paused: boolean) => void;
  ui?: { startTitle(): void; act(action: string): void; muted: boolean; quality: number };
  resetRun?: (seed: number, autoPlay: boolean, sceneId: string) => void;
  setRider?: (id: string) => Promise<unknown>;
  down?: (code: string) => void;
  up?: (code: string) => void;
  state?: () => FbLiveState;
  sim?: {
    respawn?: () => void;
    setFuel?: (v: number) => void;
    setJetHold?: (on: boolean) => void;
    tuning?: Record<string, number | boolean>;
    input?: {
      press?: (code: string, ms?: number) => void;
      down?: (code: string) => void;
      up?: (code: string) => void;
    };
  };
  picture?: {
    setQuality?: (q: number) => void;
    fx?: {
      root?: { visible?: boolean };
      setStyle?: (id: string, opts?: { burst?: boolean }) => void;
      setRibbonEnabled?: (on: boolean) => void;
    };
  };
  audio?: {
    setMuted?: (m: boolean) => void;
    unlock?: () => void;
  };
}

declare global {
  interface Window {
    __fb?: FbRuntime;
    __PM_ALPINE_BOOT__?: AlpineBootGuard;
    __PM_ALPINE_BOOT_ABORT__?: boolean;
    __PRESSMAKE__?: Record<string, unknown>;
  }
}

const entryUrl = new URL(window.location.href);
const query = entryUrl.searchParams;
const rawSeed = query.get("seed");
const parsedSeed = rawSeed !== null && /^-?\d+$/.test(rawSeed.trim()) ? Number.parseInt(rawSeed.trim(), 10) : 42;
const initialSeed = Number.isSafeInteger(parsedSeed) ? parsedSeed : 42;
const initialSceneId = query.get("scene")?.trim() || SCENE_ID;

const initialTuning: AlpineTuning = {
  carveSpeed: configFile.values.carveSpeed,
  turnGrip: configFile.values.turnGrip,
  jetpackThrust: configFile.values.jetpackThrust,
  vfxIntensity: configFile.values.vfxIntensity,
  reducedMotion: configFile.values.reducedMotion,
};

const shellEl = findUi("game-shell");
const startBtn = findUi<HTMLButtonElement>("btn-start");
const launchStatus = findUi("launch-status");
let requestedRider = resolveInitialRider();
let selectLiveRider: ((id: RiderId) => void) | undefined;
let clearGameplayInput = () => {};
const rosterUi = createRosterUi((id) => {
  requestedRider = id;
  if (selectLiveRider) selectLiveRider(id);
  else rosterUi.setActive(id);
});
rosterUi.setActive(requestedRider);

const raceUi = createRaceUi((phase) => {
  clearGameplayInput();
  if (phase !== "playing") rosterUi.closeDrawer();
  if (phase !== "menu") shellEl.querySelector("details.controls")?.removeAttribute("open");
});

function setLaunchStatus(message = "", pending = false): void {
  startBtn.disabled = pending;
  launchStatus.textContent = message;
  launchStatus.hidden = !message;
}

window.addEventListener("keydown", (event) => {
  if (event.altKey || event.ctrlKey || event.metaKey || shellEl.hasAttribute("data-graphics-blocked")) return;
  const digit = /^Digit([1-6])$/.exec(event.code);
  if (digit) {
    event.preventDefault();
    event.stopImmediatePropagation();
    if (!event.repeat) {
      const id = RIDER_IDS[Number(digit[1]) - 1]!;
      requestedRider = id;
      if (selectLiveRider) selectLiveRider(id);
      else rosterUi.setActive(id);
    }
    return;
  }
  if (event.code === "Escape" && rosterUi.isDrawerOpen()) {
    event.preventDefault();
    event.stopImmediatePropagation();
    rosterUi.closeDrawer();
    return;
  }
  if (event.code === "Tab" && !event.shiftKey && shellEl.dataset.phase === "playing"
      && (event.target === document.body || event.target instanceof HTMLCanvasElement)) {
    event.preventDefault();
    event.stopImmediatePropagation();
    clearGameplayInput();
    rosterUi.toggleDrawer();
  }
}, true);

window.addEventListener("blur", () => clearGameplayInput());
document.addEventListener("visibilitychange", () => {
  if (document.hidden) clearGameplayInput();
});

function clamp(v: number, min: number, max: number): number {
  return v < min ? min : v > max ? max : v;
}

function hasSyncHardwareGpu(): boolean {
  if (query.has("fallback")) return false;
  if (typeof navigator === "undefined" || !("gpu" in navigator)) return false;
  try {
    const probe = document.createElement("canvas");
    return Boolean(probe.getContext("webgl2", { failIfMajorPerformanceCaveat: false }));
  } catch {
    return false;
  }
}

function loadModuleScript(src: string, signal?: AbortSignal): Promise<HTMLScriptElement> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new Error(`Aborted loading module script: ${src}`));
      return;
    }
    const script = document.createElement("script");
    script.type = "module";
    script.crossOrigin = "";
    script.src = src;
    const cleanup = () => {
      signal?.removeEventListener("abort", onAbort);
    };
    const onAbort = () => {
      cleanup();
      script.onload = null;
      script.onerror = null;
      script.remove();
      reject(new Error(`Aborted loading module script: ${src}`));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    script.onload = () => {
      cleanup();
      resolve(script);
    };
    script.onerror = () => {
      cleanup();
      script.remove();
      reject(new Error(`Failed to load module script: ${src}`));
    };
    document.body.appendChild(script);
  });
}

// ============================================================================
// PATH A: Full 10/10 WebGPU + TSL Engine (Real PressMake Desktop & Chrome GPU)
// ============================================================================
function bootWebGpuEdition(): void {
  shellEl.dataset.renderer = "gpu";
  const sim = new AlpineDriftSim(initialTuning, initialSeed, initialSceneId, requestedRider);
  const recentEvents: string[] = [];
  let prevJet = false;
  let prevGrounded = true;
  let prevFuel = 1;

  function recordEvent(ev: string): void {
    recentEvents.push(ev);
    if (recentEvents.length > 24) recentEvents.shift();
  }

  function applyTuningToWebGpu(tuning: AlpineTuning): void {
    document.documentElement.dataset.pmReducedMotion = tuning.reducedMotion ? "1" : "0";
    const fb = window.__fb;
    if (!fb) return;
    if (fb.sim?.tuning) {
      Object.assign(fb.sim.tuning, webGpuPhysicsTuning(tuning));
    }
    if (fb.picture?.fx?.root && typeof fb.picture.fx.root.visible === "boolean") {
      fb.picture.fx.root.visible = tuning.vfxIntensity > 0.01;
    }

  }

  function projectWebGpuObjects(): ObjectRef[] {
    const fb = window.__fb;
    const riderId = (fb?.activeRider as RiderId | undefined) ?? sim.state.riderId;
    const entry = DEFAULT_RIDERS.find((r) => r.id === riderId) ?? DEFAULT_RIDERS[0]!;
    return [
      {
        sceneId: sim.sceneId,
        objectId: "player-rider",
        kind: "player",
        label: `${entry.name} · ${entry.rideName}`,
        screenBounds: { x: 0.42, y: 0.42, w: 0.16, h: 0.24 },
      },
    ];
  }

  function syncWebGpuTelemetry(st: FbLiveState | undefined): void {
    if (!st?.started) return;
    const fuel = st.fuel ?? 1;
    const jetOn = Boolean(st.jet) || (st.thrust ?? 0) > 0.05 || fuel < prevFuel - 0.002;
    const grounded = Boolean(st.grounded);
    if (jetOn && !prevJet) recordEvent("boost");
    if (!grounded && prevGrounded) recordEvent("jump");
    prevJet = jetOn;
    prevGrounded = grounded;
    prevFuel = fuel;
  }

  function resetWebGpuRun(start?: number | { seed?: number; sceneId?: string; startSceneId?: string }, autoPlay = true) {
    if (shellEl.hasAttribute("data-graphics-blocked")) return webGpuSnapshot();
    const opts = typeof start === "number" ? { seed: start } : start;
    const seed = Number.isSafeInteger(opts?.seed) ? opts!.seed! : sim.state.seed;
    const sceneId = opts?.startSceneId?.trim() || opts?.sceneId?.trim() || sim.sceneId;
    sim.restart(seed, autoPlay, sceneId);
    recentEvents.length = 0;
    prevJet = false;
    prevGrounded = true;
    prevFuel = 1;
    if (window.__fb?.resetRun) {
      window.__fb.resetRun(seed, autoPlay, sceneId);
    } else {
      window.__fb?.sim?.respawn?.();
    }
    return webGpuSnapshot();
  }

  function webGpuSnapshot() {
    const fb = window.__fb;
    const st = fb?.state?.();
    syncWebGpuTelemetry(st);
    const started = Boolean(st?.started);
    const riderId = fb?.activeRider ?? sim.state.riderId;
    return {
      schemaVersion: 1 as const,
      phase: started ? (st?.paused ? "paused" as const : "playing" as const) : "menu" as const,
      sceneId: st?.sceneId ?? sim.sceneId,
      seed: st?.seed ?? sim.state.seed,
      tick: started ? (st?.playTick ?? 0) : 0,
      metrics: {
        playerX: Number(((st?.x ?? 0) * 32).toFixed(2)),
        playerY: Number(((st?.z ?? 0) * 32).toFixed(2)),
        altitude: st?.agl ?? 0,
        hull: 100,
        maxHull: 100,
        boostCharge: Number((st?.fuel ?? 1).toFixed(4)),
        upgradeCount: 0,
        score: st?.score ?? 0,
        combo: st?.combo ?? 1,
        ringsPassed: st?.ringsPassed ?? 0,
        totalRings: st?.totalRings ?? sim.rings.length,
        speed: st?.speed ?? 0,
        distance: Math.abs(st?.z ?? 0),
        topSpeed: st?.speed ?? 0,
        riderId,
        renderer: st?.renderer ?? "unknown",
        activeBoneCount: st?.activeBoneCount ?? 0,
        surfaceTrailPoints: st?.surfaceTrailPoints ?? 0,
        carveSpeedTuning: sim.getTuning().carveSpeed,
        turnGripTuning: sim.getTuning().turnGrip,
        jetpackThrustTuning: sim.getTuning().jetpackThrust,
      },
      recentEvents: [...recentEvents],
      objects: projectWebGpuObjects(),
    };
  }

  function mountGpuUi(fb: FbRuntime): void {
    const codes: Record<string, string> = { left: "KeyA", right: "KeyD", jump: "Space", boost: "ShiftLeft" };
    const clearTouch = bindTouchControls((move, held) => {
      const code = codes[move];
      if (!code) return;
      if (move === "boost") fb.sim?.setJetHold?.(held);
      if (held) fb.down?.(code);
      else fb.up?.(code);
    }, () => shellEl.dataset.phase === "playing" && !rosterUi.isDrawerOpen());
    clearGameplayInput = () => {
      clearTouch();
      for (const code of ["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown", "KeyA", "KeyD", "KeyW", "KeyS", "Space", "ShiftLeft", "ShiftRight"]) {
        fb.up?.(code);
      }
    };
    findUi("roster-drawer").addEventListener("focusin", clearGameplayInput);

    let swapRequest = 0;
    async function swapRider(id: RiderId): Promise<void> {
      const request = ++swapRequest;
      rosterUi.setActive(id, fb.activeRider !== id);
      if (fb.activeRider === id && request === 1) {
        setLaunchStatus();
        return;
      }
      setLaunchStatus("正在装载角色", true);
      try {
        await fb.setRider?.(id);
        if (request !== swapRequest || fb.activeRider !== id) return;
        requestedRider = id;
        saveRider(id);
        const rider = DEFAULT_RIDERS.find((entry) => entry.id === id)!;
        raceUi.showToast(`${rider.cnName} · ${rider.rideName}`);
        setLaunchStatus();
      } catch {
        if (request !== swapRequest) return;
        if (isRiderId(fb.activeRider)) requestedRider = fb.activeRider;
        const message = "角色加载失败，已保留当前滑手";
        setLaunchStatus(message);
        raceUi.showToast(message);
      } finally {
        if (request === swapRequest) rosterUi.setActive(requestedRider);
      }
    }

    selectLiveRider = (id) => {
      if (id !== fb.activeRider || startBtn.disabled) void swapRider(id);
      else rosterUi.setActive(id);
    };
    window.addEventListener("pm-rider-changed", (event) => {
      const id = (event as CustomEvent<{ id?: string }>).detail?.id;
      if (isRiderId(id)) rosterUi.setActive(id);
    });

    const updateSettings = () => {
      const quality = ["低", "中", "高", "极高"][fb.ui?.quality ?? 2];
      for (const button of shellEl.querySelectorAll<HTMLButtonElement>("[data-setting]")) {
        const setting = button.dataset.setting;
        if (setting === "mute") {
          button.textContent = fb.ui?.muted ? "声音关" : "声音开";
          button.setAttribute("aria-pressed", String(!fb.ui?.muted));
        } else if (setting === "quality") {
          button.textContent = `画质 ${quality}`;
        }
      }
    };
    for (const group of shellEl.querySelectorAll<HTMLElement>("[data-gpu-only]")) group.hidden = false;
    for (const button of shellEl.querySelectorAll<HTMLButtonElement>("[data-setting]")) {
      button.addEventListener("click", () => {
        fb.ui?.act(button.dataset.setting!);
        updateSettings();
      });
    }
    window.addEventListener("keyup", (event) => {
      if (event.code === "KeyM" || event.code === "KeyQ") updateSettings();
    });
    updateSettings();

    const graphicsPanel = findUi("graphics-panel");
    const graphicsMessage = findUi("graphics-message");
    const graphicsFallback = findUi<HTMLButtonElement>("btn-graphics-fallback");
    const gamePanels = ["welcome", "playing-ui", "end-panel"].map((id) => findUi(id));
    let graphicsWasInterrupted = false;
    function syncGraphicsStatus(): void {
      const status = fb.graphicsStatus ?? "ready";
      const blocked = status !== "ready";
      shellEl.toggleAttribute("data-graphics-blocked", blocked);
      graphicsPanel.hidden = !blocked;
      graphicsFallback.hidden = status !== "unavailable";
      for (const panel of gamePanels) panel.inert = blocked;
      if (blocked) {
        ++swapRequest;
        graphicsWasInterrupted = true;
        clearGameplayInput();
        rosterUi.closeDrawer();
        graphicsMessage.textContent = status === "recovering" ? "正在恢复画面…" : "图形设备暂时无法使用。";
        if (status === "unavailable") graphicsFallback.focus();
      } else if (graphicsWasInterrupted) {
        graphicsWasInterrupted = false;
        applyTuningToWebGpu(sim.getTuning());
        if (isRiderId(fb.activeRider)) {
          requestedRider = fb.activeRider;
          rosterUi.setActive(requestedRider);
        }
        setLaunchStatus();
        raceUi.showToast("画面已恢复");
      }
    }
    graphicsFallback.addEventListener("click", () => {
      const url = new URL(entryUrl);
      url.searchParams.set("fallback", "2d");
      window.location.replace(url.href);
    });
    window.addEventListener("fb:graphics-status", syncGraphicsStatus);
    syncGraphicsStatus();

    function syncGpuUi(): void {
      const state = fb.state?.();
      if (!state) return;
      raceUi.update(state.started ? (state.paused ? "paused" : "playing") : "menu", {
        speed: state.speed ?? 0,
        charge: state.fuel ?? 1,
        surface: state.surface ?? "snow",
        topSpeed: state.speed ?? 0,
        score: state.score ?? 0,
        seconds: (state.playTick ?? 0) * STEP,
      });
    }
    function setPaused(paused: boolean): void {
      fb.setPaused?.(paused);
      syncGpuUi();
    }
    function startGpuRun(): void {
      if (!fb.state?.()?.started) {
        fb.ui?.startTitle();
        fb.start?.();
      }
      syncGpuUi();
    }
    startBtn.addEventListener("click", startGpuRun);
    findUi("btn-pause").addEventListener("click", () => setPaused(true));
    findUi("btn-replay").addEventListener("click", () => setPaused(false));
    findUi("btn-hud-restart").addEventListener("click", () => {
      resetWebGpuRun();
      syncGpuUi();
    });
    findUi("btn-back-roster").addEventListener("click", () => {
      resetWebGpuRun(undefined, false);
      syncGpuUi();
      startBtn.focus();
    });
    window.addEventListener("fb:escape", (event) => {
      if (shellEl.hasAttribute("data-graphics-blocked")) return;
      const state = fb.state?.();
      if (!state?.started) return;
      event.preventDefault();
      setPaused(!state.paused);
    });
    window.addEventListener("keydown", (event) => {
      if (event.repeat || event.ctrlKey || event.metaKey || event.altKey || shellEl.hasAttribute("data-graphics-blocked")) return;
      const state = fb.state?.();
      if (event.code === "Enter" && !state?.started && event.target === document.body && !startBtn.disabled) {
        startGpuRun();
      } else if (event.code === "KeyR" && state?.started) {
        event.preventDefault();
        resetWebGpuRun();
        syncGpuUi();
      }
    }, true);
    window.setInterval(syncGpuUi, 100);
    syncGpuUi();
    if (!shellEl.hasAttribute("data-graphics-blocked")) void swapRider(requestedRider);
  }

  function applyConfigPatch(patch: Record<string, unknown>): AlpineTuning {
    const nextPatch: Partial<AlpineTuning> = {};
    for (const spec of configFile.specs) {
      const val = patch[spec.key];
      if (spec.type === "boolean") {
        if (typeof val === "boolean") nextPatch.reducedMotion = val;
      } else if (typeof val === "number" && Number.isFinite(val)
          && typeof spec.min === "number" && typeof spec.max === "number" && typeof spec.step === "number") {
        const clamped = clamp(val, spec.min, spec.max);
        const snapped = Number((spec.min + Math.round((clamped - spec.min) / spec.step) * spec.step).toFixed(4));
        (nextPatch as Record<string, number>)[spec.key] = clamp(snapped, spec.min, spec.max);
      }
    }
    const updated = sim.applyTuningPatch(nextPatch);
    applyTuningToWebGpu(updated);
    return updated;
  }

  // Initialize PressMake Preview Bridge
  const disposeBridge = initDormantPreviewBridge({
    sim,
    specs: configFile.specs as readonly TuningSpecLike[],
    isReady: () => Boolean(window.__fb?.ready),
    projectObjects: projectWebGpuObjects,
    pickAtNormalized: (nx, ny) => {
      const objs = projectWebGpuObjects();
      for (const o of objs) {
        const b = o.screenBounds;
        if (b && nx >= b.x && nx <= b.x + b.w && ny >= b.y && ny <= b.y + b.h) return o;
      }
      return null;
    },
    setSelectedObjectId: () => {},
    clearInputs: () => clearGameplayInput(),
    suspendAudio: () => {
      window.__fb?.audio?.setMuted?.(true);
    },
    applyTuningPatch: applyConfigPatch,
    readProjection: () => {
      const { metrics, phase, seed, tick, sceneId } = webGpuSnapshot();
      return { phase, seed, tick, sceneId, score: metrics.score, ringsPassed: metrics.ringsPassed,
        totalRings: metrics.totalRings, hull: metrics.hull, maxHull: metrics.maxHull, boostCharge: metrics.boostCharge };
    },
    restartRun: resetWebGpuRun,
  });

  const onGpuPageHide = () => {
    window.__PM_ALPINE_BOOT__?.abort("pagehide");
    disposeBridge();
  };
  window.addEventListener("pagehide", onGpuPageHide, { once: true });

  window.__PRESSMAKE__ = {
    schemaVersion: 1,
    isReady: () => Boolean(window.__fb?.ready),
    getSnapshot: webGpuSnapshot,
    getState: webGpuSnapshot,
    start: () => {
      window.__fb?.ui?.startTitle();
      window.__fb?.start?.();
      return webGpuSnapshot();
    },
    restart: resetWebGpuRun,
    reset: (opts?: Parameters<typeof resetWebGpuRun>[0]) => resetWebGpuRun(opts, false),
    setStartConfig: (opts?: Parameters<typeof resetWebGpuRun>[0]) => resetWebGpuRun(opts, false),
    setSeed: (seed: number) => resetWebGpuRun(seed, !!window.__fb?.state?.()?.started),
    setSceneId: (sceneId: string) => resetWebGpuRun({ sceneId }, !!window.__fb?.state?.()?.started),
    setAutomaticStep: () => {},
    applyConfigPatch,
    setConfig: (next: Record<string, unknown>) =>
      applyConfigPatch(next.values && typeof next.values === "object" ? (next.values as Record<string, unknown>) : next),
    step: () => webGpuSnapshot(),
    setInput: () => {},
    setRider: async (id: string) => {
      if (isRiderId(id)) await window.__fb?.setRider?.(id);
      return webGpuSnapshot();
    },
  };

  void runWebGpuBootFlow<FbRuntime>({
    host: window,
    requestAdapter: async () => {
      const gpu = (navigator as Navigator & { gpu?: { requestAdapter: () => Promise<unknown> } }).gpu;
      return gpu ? gpu.requestAdapter() : null;
    },
    loadScript: (signal) => loadModuleScript("/assets/fb/play.js", signal),
    onReady: (fb) => {
      applyTuningToWebGpu(sim.getTuning());
      mountGpuUi(fb);
    },
    onFallback: (reason, err) => {
      if (err) {
        console.error("[alpine-drift] WebGPU boot failed, falling back to Canvas2D:", err);
      } else if (reason !== "webgpu-adapter-unavailable") {
        console.warn(`[alpine-drift] WebGPU boot cancelled (${reason}), falling back to Canvas2D.`);
      }
      window.removeEventListener("pagehide", onGpuPageHide);
      disposeBridge();
      bootFallbackEdition();
    },
  });
}

// ============================================================================
// PATH B: Deterministic Headless / No-GPU Fallback (CI Playtest & Low-Spec)
// ============================================================================
function bootFallbackEdition(): void {
  window.__PM_ALPINE_BOOT__?.abort("fallback-edition-active");
  window.__PM_ALPINE_BOOT_ABORT__ = true;
  document.getElementById("fb")?.remove();
  document.getElementById("fb-ui")?.remove();
  document.getElementById("fb-ui-css")?.remove();
  shellEl.dataset.renderer = "fallback";
  shellEl.querySelector("[data-jump-key]")!.textContent = "Shift";
  shellEl.querySelector("[data-boost-key]")!.textContent = "空格";
  const stageEl = findUi("three-root");
  const audio = createAlpineAudio();
  const sim = new AlpineDriftSim(initialTuning, initialSeed, initialSceneId, requestedRider);
  const view = createAlpineView(stageEl, sim, query.get("fallback") === "2d");
  const posePresentation = createFixedStepPresentation<PlayerPose>(
    sim.state.player,
    (src) => ({ ...src }),
    (a, b, alpha) => ({
      x: lerpPresentationValue(a.x, b.x, alpha),
      y: lerpPresentationValue(a.y, b.y, alpha),
      z: lerpPresentationValue(a.z, b.z, alpha),
      vx: lerpPresentationValue(a.vx, b.vx, alpha),
      vy: lerpPresentationValue(a.vy, b.vy, alpha),
      vz: lerpPresentationValue(a.vz, b.vz, alpha),
      yaw: lerpPresentationAngle(a.yaw, b.yaw, alpha),
      carveAngle: lerpPresentationValue(a.carveAngle, b.carveAngle, alpha),
      pitch: lerpPresentationAngle(a.pitch, b.pitch, alpha),
      speed: lerpPresentationValue(a.speed, b.speed, alpha),
      grounded: alpha >= 0.5 ? b.grounded : a.grounded,
      boosting: alpha >= 0.5 ? b.boosting : a.boosting,
      airTime: lerpPresentationValue(a.airTime, b.airTime, alpha),
      spinAngle: lerpPresentationValue(a.spinAngle, b.spinAngle, alpha),
      landingImpact: lerpPresentationValue(a.landingImpact, b.landingImpact, alpha),
      slopeNormalX: lerpPresentationValue(a.slopeNormalX, b.slopeNormalX, alpha),
      slopeNormalY: lerpPresentationValue(a.slopeNormalY, b.slopeNormalY, alpha),
      slopeNormalZ: lerpPresentationValue(a.slopeNormalZ, b.slopeNormalZ, alpha),
    }),
  );
  rosterUi.setActive(requestedRider);
  const pressedCodes = new Set<string>();
  const heldMoves = new Set<string>();
  const neutralInput: AlpineInput = { left: false, right: false, boost: false, jump: false, brake: false };
  let scriptedInput: AlpineInput | null = null;
  let automaticStep = true;
  let accumulator = 0;

  const GAME_KEY_CODES = new Set([
    "ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown",
    "KeyA", "KeyD", "KeyW", "KeyS", "Space",
    "ShiftLeft", "ShiftRight", "KeyJ", "KeyR", "Escape",
  ]);

  const clearTouch = bindTouchControls((move, held) => {
    if (held) {
      audio.unlock();
      heldMoves.add(move);
    } else heldMoves.delete(move);
  }, () => sim.state.phase === "playing" && !rosterUi.isDrawerOpen());

  function clearControls(): void {
    pressedCodes.clear();
    clearTouch();
    heldMoves.clear();
    scriptedInput = null;
  }
  clearGameplayInput = clearControls;
  findUi("roster-drawer").addEventListener("focusin", clearControls);

  async function selectRider(id: RiderId, announce = true): Promise<void> {
    if (!isRiderId(id)) return;
    requestedRider = id;
    sim.setRider(id);
    saveRider(id);
    rosterUi.setActive(id);
    await view.setRider(id, announce && sim.state.phase === "playing");
    if (announce && sim.state.riderId === id) {
      audio.playSwap(RIDER_IDS.indexOf(id));
      const entry = DEFAULT_RIDERS.find((rider) => rider.id === id)!;
      raceUi.showToast(`${entry.cnName} · ${entry.rideName}`);
    }
  }
  selectLiveRider = (id) => { void selectRider(id); };

  function syncUi(): void {
    const state = sim.state;
    raceUi.update(state.phase, {
      speed: state.player.speed,
      charge: state.boostCharge,
      surface: surfaceAt(state.player.x, state.player.z),
      topSpeed: state.topSpeed,
      score: state.score,
      seconds: state.tick * STEP,
    });
  }

  function handleSimEvents(events: readonly SimEvent[]): void {
    for (const ev of events) {
      if (ev.event === "objective_hit") {
        audio.playRing(sim.state.combo);
        view.triggerRingBurst(ev.objectId);
        raceUi.showToast(`穿过光环 · ${sim.state.combo} 连击`);
      } else if (ev.event === "jump") {
        audio.playJump();
        view.triggerJumpBurst();
      } else if (ev.event === "landing") {
        const impact = ev.intensity ?? 0.5;
        audio.playLanding(impact);
        view.triggerLandingBurst(impact);
      } else if (ev.event === "run_clear") {
        audio.playClear();
        clearControls();
      }
    }
  }

  function readInput(): AlpineInput {
    if (scriptedInput) return scriptedInput;
    const hasKey = (...codes: string[]) => codes.some((c) => pressedCodes.has(c));
    return {
      left: heldMoves.has("left") || hasKey("ArrowLeft", "KeyA"),
      right: heldMoves.has("right") || hasKey("ArrowRight", "KeyD"),
      boost: heldMoves.has("boost") || hasKey("Space", "KeyW", "ArrowUp"),
      jump: heldMoves.has("jump") || hasKey("ShiftLeft", "ShiftRight", "KeyJ"),
      brake: heldMoves.has("brake") || hasKey("KeyS", "ArrowDown"),
    };
  }

  function stepOnce(input: AlpineInput): void {
    const events = sim.step(input);
    posePresentation.capture(sim.state.player);
    handleSimEvents(events);
  }

  function snapshot() {
    return sim.getSnapshot(view.objects(sim.state), view.renderer);
  }

  type StartOpt = { seed?: number; sceneId?: string; startSceneId?: string; riderId?: RiderId };
  function restart(start?: StartOpt | number, autoPlay = true) {
    const opts = typeof start === "number" ? { seed: start } : (start ?? {});
    const nextSeed = typeof opts.seed === "number" && Number.isSafeInteger(opts.seed) ? opts.seed : sim.state.seed;
    const nextScene = opts.startSceneId || opts.sceneId || sim.state.sceneId;
    sim.restart(nextSeed, autoPlay, nextScene);
    if (opts.riderId && RIDER_IDS.includes(opts.riderId)) {
      void selectRider(opts.riderId, false);
    }
    accumulator = 0;
    posePresentation.reset(sim.state.player);
    clearControls();
    view.reset(sim);
    syncUi();
    return snapshot();
  }

  function togglePause(): void {
    if (sim.state.phase !== "playing" && sim.state.phase !== "paused") return;
    sim.togglePause();
    accumulator = 0;
    posePresentation.reset(sim.state.player);
    clearControls();
    if (sim.state.phase === "paused") audio.suspend();
    syncUi();
  }

  function applyConfigPatch(patch: Record<string, unknown>): AlpineTuning {
    const nextPatch: Partial<AlpineTuning> = {};
    for (const spec of configFile.specs) {
      const val = patch[spec.key];
      if (spec.type === "boolean") {
        if (typeof val === "boolean") nextPatch.reducedMotion = val;
      } else if (typeof val === "number" && Number.isFinite(val)
          && typeof spec.min === "number" && typeof spec.max === "number" && typeof spec.step === "number") {
        const clamped = clamp(val, spec.min, spec.max);
        const snapped = Number((spec.min + Math.round((clamped - spec.min) / spec.step) * spec.step).toFixed(4));
        (nextPatch as Record<string, number>)[spec.key] = clamp(snapped, spec.min, spec.max);
      }
    }
    return sim.applyTuningPatch(nextPatch);
  }

  function startFallbackRun(): void {
    audio.unlock();
    sim.start();
    accumulator = 0;
    posePresentation.reset(sim.state.player);
    clearControls();
    syncUi();
  }
  setLaunchStatus();
  startBtn.addEventListener("click", startFallbackRun);
  findUi("btn-hud-restart").addEventListener("click", () => {
    audio.unlock();
    restart(undefined, true);
  });
  findUi("btn-back-roster").addEventListener("click", () => {
    restart(undefined, false);
    startBtn.focus();
  });
  findUi("btn-pause").addEventListener("click", togglePause);
  findUi("btn-replay").addEventListener("click", () => {
    audio.unlock();
    if (sim.state.phase === "paused") togglePause();
    else restart(undefined, true);
  });

  window.addEventListener("keydown", (event) => {
    if (event.altKey || event.ctrlKey || event.metaKey || rosterUi.isDrawerOpen()) return;
    if (event.code === "Enter" && sim.state.phase === "menu" && event.target === document.body) {
      startFallbackRun();
      return;
    }
    if (!GAME_KEY_CODES.has(event.code) || sim.state.phase === "menu") return;
    if (event.code === "KeyR" && !event.repeat) {
      event.preventDefault();
      restart(undefined, true);
      return;
    }
    if (event.code === "Escape" && !event.repeat) {
      togglePause();
      return;
    }
    if (sim.state.phase !== "playing" || (event.code === "Space" && event.target instanceof HTMLButtonElement)) return;
    event.preventDefault();
    pressedCodes.add(event.code);
  });

  window.addEventListener("keyup", (event) => pressedCodes.delete(event.code));

  window.__PRESSMAKE__ = {
    schemaVersion: 1,
    isReady: () => true,
    getSnapshot: snapshot,
    getState: snapshot,
    restart,
    start: (start?: StartOpt | number) => {
      if (start === undefined && sim.state.phase === "menu") {
        sim.start();
        syncUi();
        return snapshot();
      }
      return restart(start, true);
    },
    reset: (start?: StartOpt | number) => restart(start, false),
    setStartConfig: (start: StartOpt) => restart(start, false),
    setSeed: (seed: number) => restart(seed, sim.state.phase === "playing"),
    setSceneId: (sceneId: string) => restart({ sceneId }, sim.state.phase === "playing"),
    setAutomaticStep(enabled: boolean) {
      automaticStep = enabled;
      accumulator = 0;
      posePresentation.reset(sim.state.player);
    },
    applyConfigPatch,
    setConfig: (next: Record<string, unknown>) =>
      applyConfigPatch(next.values && typeof next.values === "object" ? (next.values as Record<string, unknown>) : next),
    step(ticks = 1, input: Partial<AlpineInput> = {}) {
      const count = Number.isFinite(ticks) ? clamp(Math.floor(ticks), 0, 3600) : 0;
      for (let i = 0; i < count; i++) {
        if (sim.state.phase === "playing") stepOnce({ ...neutralInput, ...input });
      }
      syncUi();
      return snapshot();
    },
    setInput(input?: Partial<AlpineInput>) {
      scriptedInput = input ? { ...neutralInput, ...input } : null;
    },
    setRider: async (id: RiderId) => {
      await selectRider(id, true);
      return snapshot();
    },
  };

  initDormantPreviewBridge({
    sim,
    specs: configFile.specs as readonly TuningSpecLike[],
    isReady: () => true,
    projectObjects: () => view.objects(sim.state),
    pickAtNormalized: (normX, normY) => view.pickAtNormalized(normX, normY, sim.state),
    setSelectedObjectId: (objectId) => view.setSelectedObjectId(objectId),
    clearInputs: clearControls,
    suspendAudio: () => audio.suspend(),
    restartRun: (seed, autoPlay) => {
      restart(seed, autoPlay ?? true);
    },
  });

  let lastNow = 0;
  function frame(now: number): void {
    const dt = lastNow ? clamp((now - lastNow) / 1000, 0, 0.09) : STEP;
    lastNow = now;
    if (automaticStep && sim.state.phase === "playing") {
      accumulator += dt;
      const input = readInput();
      while (accumulator >= STEP && sim.state.phase === "playing") {
        stepOnce(input);
        accumulator -= STEP;
      }
    }
    const p = sim.state.player;
    const renderPose = posePresentation.sample(automaticStep && sim.state.phase === "playing" ? accumulator : STEP, STEP);
    audio.updateContinuous(
      sim.state.phase === "playing" ? p.speed : 0,
      sim.state.phase === "playing" ? Math.abs(p.carveAngle) : 0,
      sim.state.phase === "playing" && p.grounded,
      sim.state.phase === "playing" && p.boosting,
    );
    view.render(sim, dt, sim.getTuning(), renderPose);
    syncUi();
    requestAnimationFrame(frame);
  }

  syncUi();
  requestAnimationFrame(frame);
}

if (hasSyncHardwareGpu()) {
  bootWebGpuEdition();
} else {
  bootFallbackEdition();
}
