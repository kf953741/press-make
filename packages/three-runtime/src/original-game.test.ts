import * as THREE from "three";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  CLEAN_COVER_CAPTURE_EVENTS,
  RUNTIME_ART_RECIPE_BINDINGS,
  coerceBoundThreeLookSpec,
  computeScreenBounds,
  computeVisibleObjectBounds,
  computeWcagContrastRatio,
  createOriginalThreeGame,
  createRuntimeSession,
  createTactileMaterialCraftCapability,
  createThreeGameShell,
  getActiveSceneProbe,
  loadActorWithContract,
  markStageSelectable,
  resolveShellOptionsFromLookSpec,
  resolveWebGlLookPreset,
  unregisterSceneProbe,
  type BoundThreeLookSpec,
  type PressMakeOriginalGameHook,
} from "./index.js";

function createMockWebGL2Renderer(opts?: { width?: number; height?: number; dpr?: number; domElement?: EventTarget }) {
  let width = opts?.width ?? 1280;
  let height = opts?.height ?? 720;
  let pixelRatio = opts?.dpr ?? 1;
  let currentRt: THREE.WebGLRenderTarget | null = null;
  const renderCalls = vi.fn();
  const disposeSpy = vi.fn();
  const gl = {
    RGBA16F: 0x881a,
    RGBA: 0x1908,
    HALF_FLOAT: 0x140b,
    SAMPLES: 0x80a9,
    MAX_SAMPLES: 0x8d57,
    FRAMEBUFFER: 0x8d40,
    READ_FRAMEBUFFER: 0x8ca8,
    DRAW_FRAMEBUFFER: 0x8ca9,
    DRAW_FRAMEBUFFER_BINDING: 0x8ca6,
    READ_FRAMEBUFFER_BINDING: 0x8caa,
    FRAMEBUFFER_COMPLETE: 0x8cd5,
    RENDERBUFFER: 0x8d41,
    RENDERBUFFER_BINDING: 0x8ca7,
    TEXTURE_2D: 0x0de1,
    TEXTURE_BINDING_2D: 0x8069,
    COLOR_ATTACHMENT0: 0x8ce0,
    DEPTH_ATTACHMENT: 0x8d00,
    DEPTH_COMPONENT24: 0x81a6,
    getExtension: (name: string) => (name === "EXT_color_buffer_float" ? {} : null),
    getParameter: vi.fn((key: number) => (key === 0x8d57 ? 4 : null)),
    getInternalformatParameter: vi.fn(() => Int32Array.from([4, 2])),
    createFramebuffer: () => ({}),
    createRenderbuffer: () => ({}),
    createTexture: () => ({}),
    bindFramebuffer: vi.fn(),
    bindRenderbuffer: vi.fn(),
    bindTexture: vi.fn(),
    texImage2D: vi.fn(),
    framebufferRenderbuffer: vi.fn(),
    framebufferTexture2D: vi.fn(),
    renderbufferStorage: vi.fn(),
    renderbufferStorageMultisample: vi.fn(),
    checkFramebufferStatus: vi.fn(() => 0x8cd5),
    deleteFramebuffer: vi.fn(),
    deleteRenderbuffer: vi.fn(),
    deleteTexture: vi.fn(),
  };

  const mock = {
    toneMapping: THREE.NoToneMapping,
    toneMappingExposure: 1,
    outputColorSpace: THREE.SRGBColorSpace,
    autoClear: true,
    shadowMap: { enabled: false, type: THREE.PCFShadowMap },
    capabilities: { isWebGL2: true, maxSamples: 4, getMaxAnisotropy: () => 8 },
    getContext: () => gl,
    getPixelRatio: () => pixelRatio,
    setPixelRatio: (v: number) => {
      pixelRatio = v;
    },
    setDrawingBufferSize: vi.fn((w: number, h: number, dpr: number) => {
      width = w;
      height = h;
      pixelRatio = dpr;
    }),
    getSize: (target: THREE.Vector2) => target.set(width, height),
    getDrawingBufferSize: (target: THREE.Vector2) =>
      target.set(Math.floor(width * pixelRatio), Math.floor(height * pixelRatio)),
    getRenderTarget: () => currentRt,
    setRenderTarget: vi.fn((rt: THREE.WebGLRenderTarget | null) => {
      currentRt = rt;
    }),
    getClearColor: (target: THREE.Color) => target.set(0x000000),
    getClearAlpha: () => 1,
    setClearColor: vi.fn(),
    clear: vi.fn(),
    render: renderCalls,
    dispose: disposeSpy,
    domElement: opts?.domElement ?? new EventTarget(),
  };

  return { renderer: mock as unknown as THREE.WebGLRenderer, renderCalls, disposeSpy };
}

class MiniElement extends EventTarget {
  readonly tagName: string;
  readonly ownerDocument: MiniDocument;
  id = "";
  type = "";
  className = "";
  hidden = false;
  textContent = "";
  clientWidth = 0;
  clientHeight = 0;
  style: Record<string, string> = {};
  parentNode: MiniElement | null = null;
  parentElement: MiniElement | null = null;
  readonly children: MiniElement[] = [];
  readonly attributes = new Map<string, string>();
  readonly blur = vi.fn();
  readonly focus = vi.fn();

  constructor(tagName: string, ownerDocument: MiniDocument) {
    super();
    this.tagName = tagName.toUpperCase();
    this.ownerDocument = ownerDocument;
  }

  setAttribute(name: string, value: string): void {
    this.attributes.set(name, value);
    if (name === "id") this.id = value;
  }

  getAttribute(name: string): string | null {
    if (name === "id") return this.id || null;
    return this.attributes.get(name) ?? null;
  }

  removeAttribute(name: string): void {
    this.attributes.delete(name);
    if (name === "id") this.id = "";
  }

  appendChild<T extends MiniElement>(child: T): T {
    if (child.parentNode) child.parentNode.removeChild(child);
    child.parentNode = this;
    child.parentElement = this;
    this.children.push(child);
    return child;
  }

  removeChild<T extends MiniElement>(child: T): T {
    const idx = this.children.indexOf(child);
    if (idx >= 0) this.children.splice(idx, 1);
    child.parentNode = null;
    child.parentElement = null;
    return child;
  }

  click(): void {
    this.dispatchEvent(Object.assign(new Event("click", { bubbles: true, cancelable: true }), { detail: 0 }));
  }

  findAll(predicate: (el: MiniElement) => boolean, acc: MiniElement[] = []): MiniElement[] {
    if (predicate(this)) acc.push(this);
    for (const child of this.children) child.findAll(predicate, acc);
    return acc;
  }

  findById(id: string): MiniElement | null {
    return this.findAll((el) => el.id === id)[0] ?? null;
  }

  findByAttr(name: string, value?: string): MiniElement[] {
    return this.findAll((el) => {
      const actual = el.getAttribute(name);
      return value === undefined ? actual !== null : actual === value;
    });
  }
}

class MiniDocument {
  readonly head: MiniElement;
  readonly body: MiniElement;

  constructor() {
    this.head = new MiniElement("head", this);
    this.body = new MiniElement("body", this);
  }

  createElement(tag: string): MiniElement {
    return new MiniElement(tag, this);
  }

  getElementById(id: string): MiniElement | null {
    return this.head.findById(id) ?? this.body.findById(id);
  }
}

function createMockBrowserEnv(opts?: {
  search?: string;
  width?: number;
  height?: number;
  hasTouch?: boolean;
  coarsePointer?: boolean;
}) {
  const doc = new MiniDocument();
  const container = doc.createElement("div");
  container.clientWidth = opts?.width ?? 1280;
  container.clientHeight = opts?.height ?? 720;
  doc.body.appendChild(container);

  let touchPoints = opts?.hasTouch ? 5 : 0;
  let coarsePointer = opts?.coarsePointer ?? Boolean(opts?.hasTouch);
  const mediaListeners = new Map<string, Set<() => void>>();

  const winTarget = new EventTarget();
  const win = Object.assign(winTarget, {
    location: { search: opts?.search ?? "" },
    innerWidth: opts?.width ?? 1280,
    innerHeight: opts?.height ?? 720,
    devicePixelRatio: 1,
    __PRESSMAKE__: undefined as unknown,
    matchMedia: (query: string) => {
      const matches = query.includes("coarse") ? coarsePointer : false;
      return {
        media: query,
        get matches() {
          return query.includes("coarse") ? coarsePointer : matches;
        },
        addEventListener: (_ev: string, fn: () => void) => {
          let set = mediaListeners.get(query);
          if (!set) {
            set = new Set();
            mediaListeners.set(query, set);
          }
          set.add(fn);
        },
        removeEventListener: (_ev: string, fn: () => void) => {
          mediaListeners.get(query)?.delete(fn);
        },
      };
    },
  });

  const nav = {
    get maxTouchPoints() {
      return touchPoints;
    },
  };

  const setTouchCapability = (next: { hasTouch?: boolean; coarsePointer?: boolean }) => {
    if (next.hasTouch !== undefined) touchPoints = next.hasTouch ? 5 : 0;
    if (next.coarsePointer !== undefined) coarsePointer = next.coarsePointer;
    for (const [query, listeners] of mediaListeners) {
      if (query.includes("coarse")) {
        for (const fn of listeners) fn();
      }
    }
  };

  const rafQueue = new Map<number, (ts: number) => void>();
  let nextRafId = 1;
  let clockMs = Math.max(1000, Math.ceil(performance.now()) + 100);
  const requestAnimationFrameMock = vi.fn((cb: (ts: number) => void) => {
    const id = nextRafId++;
    rafQueue.set(id, cb);
    return id;
  });
  const cancelAnimationFrameMock = vi.fn((id: number) => {
    rafQueue.delete(id);
  });

  const advanceRaf = (deltaMs: number) => {
    clockMs += deltaMs;
    const batch = [...rafQueue.entries()];
    rafQueue.clear();
    for (const [, cb] of batch) {
      cb(clockMs);
    }
  };

  vi.stubGlobal("document", doc);
  vi.stubGlobal("window", win);
  vi.stubGlobal("navigator", nav);
  vi.stubGlobal("requestAnimationFrame", requestAnimationFrameMock);
  vi.stubGlobal("cancelAnimationFrame", cancelAnimationFrameMock);

  return {
    doc,
    container: container as unknown as HTMLElement,
    containerEl: container,
    win,
    rafQueue,
    advanceRaf,
    setTouchCapability,
    requestAnimationFrameMock,
    cancelAnimationFrameMock,
  };
}

afterEach(() => {
  vi.unstubAllGlobals();
  delete (globalThis as Record<string, unknown>).__PRESSMAKE__;
  delete (globalThis as Record<string, unknown>).__pmSampleNow;
  while (getActiveSceneProbe()) {
    unregisterSceneProbe();
  }
});

describe("resolveShellOptionsFromLookSpec & look-spec-adapter", () => {
  it("maps every LookSpec presetId cleanly, falling back godot-forward-plus to standard-pbr on WebGL2", () => {
    expect(resolveWebGlLookPreset({ presetId: "stylized-cel" })).toBe("stylized-cel");
    expect(resolveWebGlLookPreset({ presetId: "pixel-diorama-3d" })).toBe("pixel-diorama-3d");
    expect(resolveWebGlLookPreset({ presetId: "unbound-neon" })).toBe("unbound-neon");
    expect(resolveWebGlLookPreset({ presetId: "standard-pbr" })).toBe("standard-pbr");
    expect(resolveWebGlLookPreset({ presetId: "godot-forward-plus" })).toBe("standard-pbr");

    const godotResolved = resolveShellOptionsFromLookSpec({
      schemaVersion: 1,
      presetId: "godot-forward-plus",
      iblPreset: "alpine-day",
      lighting: "daylight",
    });
    expect(godotResolved.look).toBe("standard-pbr");
    expect(godotResolved.preset).toBe("alpine-day");
    expect(godotResolved.enableShadows).toBe(true);
  });

  it("produces deep nocturnal sky/fog (#0b1222) and cool moonlight + warm fill contrast for nocturnal briefs", () => {
    const rooftop = resolveShellOptionsFromLookSpec({
      schemaVersion: 1,
      presetId: "standard-pbr",
      iblPreset: "night-city",
      worldTheme: "urban-neon",
      lighting: "nocturnal",
      setting: "land",
      postProcess: { bloom: true, grade: "aces-clean" },
      outlines: "none",
      wetReflections: "planar-coplanar",
    });

    expect(rooftop.look).toBe("standard-pbr");
    expect(rooftop.preset).toBe("night-city");
    expect(rooftop.enableShadows).toBe(true);
    expect(rooftop.fogColor).toBe("#0b1222");
    expect(rooftop.fogDensity).toBeGreaterThan(0.001);
    expect(rooftop.sky).toMatchObject({ preset: "night-city" });
    expect(rooftop.sunIntensity).toBeGreaterThan(1.0);
    // Cool moonlight key + warm ground bounce fill contrast
    expect(rooftop.sunColor).toBe("#b8d4ff");
    expect(rooftop.hemiGroundColor).toBe("#4a3328");
  });

  it("produces warm tactile studio daylight for clay/paper/painterly and clean sky:false tabletop stage for diorama", () => {
    const clay = resolveShellOptionsFromLookSpec({
      presetId: "standard-pbr",
      artMedium: "clay",
      lighting: "daylight",
    });
    expect(clay.look).toBe("standard-pbr");
    expect(clay.preset).toBe("golden-coast");
    expect(clay.enableShadows).toBe(true);
    expect(clay.shadowExtent).toBeLessThanOrEqual(20);
    expect(clay.sky).toMatchObject({ preset: "golden-hour", cloudQuality: "off" });

    const paper = resolveShellOptionsFromLookSpec({
      presetId: "standard-pbr",
      artMedium: "paper",
      lighting: "daylight",
    });
    expect(paper.enableShadows).toBe(true);
    expect(paper.sky).toMatchObject({ preset: "golden-hour", cloudQuality: "off" });

    const diorama = resolveShellOptionsFromLookSpec({
      presetId: "standard-pbr",
      artMedium: "diorama",
      lighting: "daylight",
    });
    expect(diorama.sky).toBe(false);
    expect(diorama.enableShadows).toBe(true);

    const pixelDiorama = resolveShellOptionsFromLookSpec({
      presetId: "pixel-diorama-3d",
      outlines: "depth-pixel",
      lighting: "daylight",
    });
    expect(pixelDiorama.look).toBe("pixel-diorama-3d");
    expect(pixelDiorama.sky).toBe(false);
    expect(pixelDiorama.pixelDiorama).toMatchObject({ outline: true, dither: true });

    const painterly = resolveShellOptionsFromLookSpec({
      presetId: "stylized-cel",
      artMedium: "painterly",
      lighting: "daylight",
    });
    expect(painterly.preset).toBe("golden-coast");
    expect(painterly.sky).toMatchObject({ preset: "golden-hour" });
  });

  it("safely coerces untyped JSON LookSpec objects and handles null/undefined", () => {
    const coerced = coerceBoundThreeLookSpec({
      schemaVersion: 1,
      presetId: "stylized-cel",
      lighting: "nocturnal",
      artMedium: "unknown-medium",
      postProcess: { bloom: false, grade: "warm-anime" },
    });
    expect(coerced).toEqual({
      schemaVersion: 1,
      presetId: "stylized-cel",
      lighting: "nocturnal",
      postProcess: { bloom: false, grade: "warm-anime" },
    });

    const fallback = resolveShellOptionsFromLookSpec(null);
    expect(fallback.look).toBe("stylized-cel");
    expect(fallback.enableShadows).toBe(true);
  });
});

describe("createThreeGameShell LookSpec binding & focal/occluder tracking", () => {
  it("merges LookSpec defaults underneath explicit world and top-level overrides, and tracks focal object + occluders", async () => {
    const { renderer } = createMockWebGL2Renderer({ width: 800, height: 600, dpr: 1 });
    const lookSpec: BoundThreeLookSpec = {
      schemaVersion: 1,
      presetId: "standard-pbr",
      iblPreset: "night-city",
      lighting: "nocturnal",
      postProcess: { bloom: false, grade: "aces-clean" },
    };

    const shell = createThreeGameShell({
      renderer,
      lookSpec,
      world: { fogDensity: 0.007 },
      fogColor: "#112233",
      autoResize: false,
    });
    await shell.world.ready;

    expect(shell.world.look).toBe("standard-pbr");
    expect(shell.world.ibl.preset).toBe("night-city");
    expect(shell.getTelemetry().shadowsEnabled).toBe(true);
    expect((shell.scene.fog as THREE.FogExp2).color.getHexString()).toBe("112233");
    expect((shell.scene.fog as THREE.FogExp2).density).toBeCloseTo(0.007, 6);
    shell.update({ actionIntensity: 1, boost: 1 });
    shell.resize(720, 820);
    expect(shell.world.post.bloomPass).toBeNull();
    expect(shell.getTelemetry().bloomStrength).toBe(0);

    const hero = new THREE.Mesh(new THREE.BoxGeometry(1, 2, 1), new THREE.MeshStandardMaterial());
    const wallA = new THREE.Mesh(new THREE.BoxGeometry(4, 3, 0.5), new THREE.MeshStandardMaterial());
    const wallB = new THREE.Mesh(new THREE.BoxGeometry(4, 3, 0.5), new THREE.MeshStandardMaterial());
    shell.setFocalObject(hero, { occluders: [wallA, wallB] });

    expect(shell.probe?.getHeroObject?.()).toBe(hero);
    expect(shell.getOccluders()).toEqual([wallA, wallB]);

    // Clearing hero without explicit occluders resets occluders cleanly
    shell.setFocalObject(null);
    expect(shell.probe?.getHeroObject?.()).toBeNull();
    expect(shell.getOccluders()).toEqual([]);

    shell.dispose();
  });
});

describe("createOriginalThreeGame", () => {
  it("parses ?seed=0 and ?scene= deterministically, re-seeds RNG identically on start and restart, and steps at 60 Hz only while playing", () => {
    const env = createMockBrowserEnv({ search: "?seed=0&scene=rooftop-night" });
    const { renderer } = createMockWebGL2Renderer({ width: 1280, height: 720, dpr: 1 });
    const sampledTicks: number[] = [];
    (globalThis as Record<string, unknown>).__pmSampleNow = () => {
      sampledTicks.push(game.tick);
    };

    const initSpy = vi.fn();
    const startSpy = vi.fn();
    let frameCount = 0;
    let fixedCount = 0;
    let rngRolls: number[] = [];
    let playerX = 0;

    const game = createOriginalThreeGame({
      container: env.container,
      title: "Rainy Rooftop Post",
      subtitle: "Leap across wet roofs to the glowing window.",
      defaultSeed: 42,
      defaultSceneId: "main",
      lookSpec: {
        schemaVersion: 1,
        presetId: "standard-pbr",
        iblPreset: "night-city",
        lighting: "nocturnal",
      },
      shellOptions: { renderer, width: 1280, height: 720, autoResize: false },
      onInit: () => {
        initSpy();
      },
      onReset: (ctx, activeSeed) => {
        expect(activeSeed).toBe(ctx.seed);
        playerX = 0;
        rngRolls = [ctx.rng(), ctx.rng(), ctx.rng()];
      },
      onStart: () => {
        startSpy();
      },
      onFixedStep: (ctx, dt) => {
        fixedCount += 1;
        playerX += dt * (10 + ctx.rng());
      },
      onFrame: () => {
        frameCount += 1;
      },
      getState: () => ({
        metrics: { playerX: Number(playerX.toFixed(4)) },
      }),
    });

    expect(initSpy).toHaveBeenCalledTimes(1);
    expect(game.seed).toBe(0); // Must preserve seed=0 (never coerce 0 -> 42!)
    expect(game.sceneId).toBe("rooftop-night");
    expect(game.phase).toBe("menu");
    expect(game.tick).toBe(0);

    // Live attract-mode menu: onFrame runs, onFixedStep does NOT run
    const framesAfterBoot = frameCount;
    env.advanceRaf(34);
    expect(frameCount).toBe(framesAfterBoot + 1);
    expect(fixedCount).toBe(0);
    expect(game.tick).toBe(0);

    // Click #btn-start -> enters playing
    const startBtn = env.doc.getElementById("btn-start");
    expect(startBtn).not.toBeNull();
    expect(startBtn!.getAttribute("data-pressmake-start")).toBe("true");
    expect(Number.parseInt(startBtn!.style.minHeight ?? "0", 10)).toBeGreaterThanOrEqual(44);
    startBtn!.click();

    expect(game.phase).toBe("playing");
    expect(startSpy).toHaveBeenCalledTimes(1);
    const coldRolls = [...rngRolls];

    // Step 3 fixed ticks (~51ms -> 3 x 16.666ms)
    env.advanceRaf(51);
    expect(game.tick).toBe(3);
    expect(fixedCount).toBe(3);
    const coldPosAtTick3 = game.getSnapshot().metrics.playerX;
    expect(sampledTicks).toContain(3);

    // Advance further, then click #btn-hud-restart -> exact bit-identical replay!
    env.advanceRaf(51);
    expect(game.tick).toBe(6);

    const hudRestartBtn = env.doc.getElementById("btn-hud-restart");
    expect(hudRestartBtn).not.toBeNull();
    expect(Number.parseInt(hudRestartBtn!.style.minHeight ?? "0", 10)).toBeGreaterThanOrEqual(44);
    hudRestartBtn!.click();

    expect(game.phase).toBe("playing");
    expect(game.tick).toBe(0);
    expect(game.seed).toBe(0);
    expect(rngRolls).toEqual(coldRolls);

    env.advanceRaf(51);
    expect(game.tick).toBe(3);
    expect(game.getSnapshot().metrics.playerX).toBe(coldPosAtTick3);

    // Changing seed via restart(99) updates seed and changes RNG sequence
    game.restart(99, true);
    expect(game.seed).toBe(99);
    expect(rngRolls).not.toEqual(coldRolls);

    game.dispose();
  });

  it("mounts floating HUD lifecycle states, status pill, outcome #btn-restart, and de-duplicated touchActions", () => {
    const env = createMockBrowserEnv({ width: 390, height: 844, hasTouch: true });
    const { renderer } = createMockWebGL2Renderer({ width: 390, height: 844, dpr: 1 });
    const touchLog: Array<[string, boolean]> = [];

    const game = createOriginalThreeGame({
      container: env.container,
      title: "Clay Pottery Wheel",
      subtitle: "Shape the clay and fire your glaze.",
      controlsHintDesktop: "Drag clay · Press G to glaze",
      controlsHintMobile: "拖动坯体塑形 · 点击上釉",
      touchActions: [
        { id: "sculpt-in", label: "收口", kind: "hold", side: "left" },
        { id: "glaze", label: "上釉", kind: "button", side: "right", accent: true },
      ],
      shellOptions: { renderer, width: 390, height: 844, autoResize: false },
      onTouchAction: (id, active) => {
        touchLog.push([id, active]);
      },
    });

    const menu = env.containerEl.findByAttr("data-pm-menu", "true")[0]!;
    const topBar = env.doc.getElementById("btn-hud-restart")!.parentElement!;
    const statusEl = env.containerEl.findByAttr("data-pm-status", "true")[0]!;
    const outcomeEl = env.containerEl.findByAttr("data-pm-outcome", "true")[0]!;
    const touchBar = env.containerEl.findByAttr("data-pm-touchbar", "true")[0]!;

    // Menu phase visibility
    expect(menu.hidden).toBe(false);
    expect(topBar.hidden).toBe(true);
    expect(outcomeEl.hidden).toBe(true);
    expect(touchBar.hidden).toBe(true);

    // Start playing
    env.doc.getElementById("btn-start")!.click();
    expect(menu.hidden).toBe(true);
    expect(topBar.hidden).toBe(false);
    expect(touchBar.hidden).toBe(false);

    // Status pill updates and hides when empty
    expect(statusEl.hidden).toBe(true);
    game.setStatusText("已塑形 65%");
    expect(statusEl.hidden).toBe(false);
    expect(statusEl.textContent).toBe("已塑形 65%");

    // Touch action buttons exist with >=44px dimensions
    const sculptBtn = env.containerEl.findByAttr("data-pm-action", "sculpt-in")[0]!;
    const glazeBtn = env.containerEl.findByAttr("data-pm-action", "glaze")[0]!;
    expect(Number.parseInt(sculptBtn.style.minWidth ?? "0", 10)).toBeGreaterThanOrEqual(44);
    expect(Number.parseInt(sculptBtn.style.minHeight ?? "0", 10)).toBeGreaterThanOrEqual(44);

    const pointer = (type: string) => Object.assign(new Event(type), { pointerId: 4, button: 0 });
    sculptBtn.dispatchEvent(pointer("pointerdown"));
    expect(game.isTouchActionActive("sculpt-in")).toBe(true);
    env.win.dispatchEvent(pointer("pointerup"));
    sculptBtn.dispatchEvent(Object.assign(new Event("click"), { detail: 1 }));
    expect(game.isTouchActionActive("sculpt-in")).toBe(false);
    expect(touchLog).toEqual([
      ["sculpt-in", true],
      ["sculpt-in", false],
    ]);

    // Native touch pointer is released on a phase transition.
    touchLog.length = 0;
    sculptBtn.dispatchEvent(pointer("pointerdown"));
    expect(game.isTouchActionActive("sculpt-in")).toBe(true);
    game.setPhase("cleared", { title: "陶器出窑", summary: "青瓷釉色完成" });
    expect(game.isTouchActionActive("sculpt-in")).toBe(false);
    expect(touchLog).toEqual([
      ["sculpt-in", true],
      ["sculpt-in", false],
    ]);

    // Outcome card visible, touchbar hidden, #btn-restart restarts cleanly
    expect(outcomeEl.hidden).toBe(false);
    expect(touchBar.hidden).toBe(true);
    expect(topBar.hidden).toBe(false);

    env.doc.getElementById("btn-restart")!.click();
    expect(game.phase).toBe("playing");
    expect(outcomeEl.hidden).toBe(true);
    expect(statusEl.hidden).toBe(true);

    // Standalone synthetic click on button action triggers press + release cleanly
    touchLog.length = 0;
    glazeBtn.click();
    expect(touchLog).toEqual([
      ["glaze", true],
      ["glaze", false],
    ]);

    sculptBtn.dispatchEvent(pointer("pointerdown"));
    game.dispose();
    expect(game.isTouchActionActive("sculpt-in")).toBe(false);
    expect(touchLog.slice(-2)).toEqual([["sculpt-in", true], ["sculpt-in", false]]);
  });

  it("unlocks Web Audio once on first user gesture and invokes onAudioUnlock", () => {
    const env = createMockBrowserEnv();
    const { renderer } = createMockWebGL2Renderer({ width: 800, height: 600, dpr: 1 });
    const resumeSpy = vi.fn(() => Promise.resolve());
    const closeSpy = vi.fn(() => Promise.resolve());
    class MockAudioContext {
      state = "suspended";
      resume = resumeSpy;
      close = closeSpy;
    }
    vi.stubGlobal("AudioContext", MockAudioContext);

    const onAudioUnlock = vi.fn();
    const game = createOriginalThreeGame({
      container: env.container,
      title: "Audio Unlock Test",
      shellOptions: { renderer, width: 800, height: 600, autoResize: false },
      onAudioUnlock,
    });

    expect(onAudioUnlock).not.toHaveBeenCalled();
    env.win.dispatchEvent(new Event("keydown"));
    expect(onAudioUnlock).toHaveBeenCalledTimes(1);
    expect(onAudioUnlock.mock.calls[0]?.[0]).toBeInstanceOf(MockAudioContext);
    expect(resumeSpy).toHaveBeenCalledTimes(1);

    // Subsequent gestures do not fire onAudioUnlock again
    env.win.dispatchEvent(new Event("pointerdown"));
    env.win.dispatchEvent(new Event("touchstart"));
    expect(onAudioUnlock).toHaveBeenCalledTimes(1);

    game.dispose();
    expect(closeSpy).toHaveBeenCalledTimes(1);
  });

  it("installs window.__PRESSMAKE__, projects 3D bounds strictly into [0,1], preserves assetSlotId for projection & picking, validates tuning, runs self-tests, and cleans up on dispose", async () => {
    const env = createMockBrowserEnv({ search: "?seed=7&scene=clock-bench" });
    const { renderer } = createMockWebGL2Renderer({ width: 800, height: 600, dpr: 1 });
    const previousHook = { legacy: true };
    env.win.__PRESSMAKE__ = previousHook;

    const tuningChanges: Array<{ values: Record<string, number | boolean>; keys: string[] }> = [];
    let heroMesh!: THREE.Mesh;
    let windowMesh!: THREE.Mesh;
    let behindMesh!: THREE.Mesh;
    let courierPickable = true;

    const game = createOriginalThreeGame<{ speed: number; assist: boolean }>({
      container: env.container,
      title: "Brass Clock Bench",
      lookSpec: {
        schemaVersion: 1,
        presetId: "stylized-cel",
        iblPreset: "golden-coast",
        lighting: "daylight",
      },
      config: {
        specs: [
          { key: "speed", type: "number", min: 0.5, max: 3, step: 0.5 },
          { key: "assist", type: "boolean" },
        ],
        values: { speed: 1, assist: false },
      },
      shellOptions: {
        renderer,
        width: 800,
        height: 600,
        cameraPosition: [0, 0, 10],
        cameraLookAt: [0, 0, 0],
        autoResize: false,
      },
      onInit: (ctx) => {
        heroMesh = new THREE.Mesh(new THREE.BoxGeometry(2, 2, 2), new THREE.MeshStandardMaterial());
        heroMesh.position.set(0, 0, 0);
        heroMesh.userData.assetSlotId = "hero-courier";
        markStageSelectable(heroMesh, { objectId: "courier", label: "Courier", kind: "player" });
        ctx.scene.add(heroMesh);
        ctx.setFocalObject(heroMesh);

        windowMesh = new THREE.Mesh(new THREE.BoxGeometry(1.5, 1.5, 1.5), new THREE.MeshStandardMaterial());
        windowMesh.position.set(3, 0, -2);
        ctx.scene.add(windowMesh);

        behindMesh = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), new THREE.MeshStandardMaterial());
        behindMesh.position.set(0, 0, 20); // Behind camera at z=10 looking toward -Z
        ctx.scene.add(behindMesh);
      },
      onTuningChange: (values, changedKeys) => {
        tuningChanges.push({ values, keys: changedKeys });
      },
      getState: () => ({
        metrics: {
          deliveries: 2,
          badNaN: Number.NaN,
          badInf: Number.POSITIVE_INFINITY,
          rendererBackend: "canvas2d",
          renderer: "webgpu",
          lookPreset: "unbound-neon",
          postProcessActive: false,
          heroAssetKind: "glb",
          foregroundBoxCityRatio: 0,
        },
        recentEvents: ["delivered_letter"],
        objects: [
          {
            objectId: "courier",
            kind: "player",
            label: "Courier",
            object3d: heroMesh,
            tuningKeys: ["speed"],
            pickable: courierPickable,
          },
          {
            objectId: "goal-window",
            kind: "goal",
            label: "Lit Window",
            object3d: windowMesh,
            assetSlotId: "lit-window-slot",
          },
          {
            objectId: "behind-prop",
            kind: "prop",
            label: "Behind Camera",
            object3d: behindMesh,
          },
        ],
      }),
      runSelfTests: async () => ({
        ok: true,
        results: [{ name: "clock_gears_mesh", passed: true }],
      }),
    });

    const hook = env.win.__PRESSMAKE__ as PressMakeOriginalGameHook<{ speed: number; assist: boolean }>;
    expect(hook).toBeDefined();
    expect(hook.schemaVersion).toBe(1);
    expect(hook.isReady()).toBe(true);

    // Snapshot contract matches strict GameSnapshotSchema
    const snap = hook.getSnapshot();
    expect(snap.schemaVersion).toBe(1);
    expect(snap.sceneId).toBe("clock-bench");
    expect(snap.seed).toBe(7);
    expect(snap.phase).toBe("menu");
    expect(snap.tick).toBe(0);
    expect(snap.recentEvents).toEqual(["delivered_letter"]);
    expect(snap.metrics.deliveries).toBe(2);
    expect(snap.metrics.lookPreset).toBe("stylized-cel");
    expect(snap.metrics.iblLoaded).toBe(true);
    expect(snap.metrics.rendererBackend).toBe("webgl2");
    expect(snap.metrics.renderer).toBeUndefined();
    expect(snap.metrics.heroAssetKind).toBeUndefined();
    expect(snap.metrics.foregroundBoxCityRatio).toBeUndefined();
    expect("badNaN" in snap.metrics).toBe(false);
    expect("badInf" in snap.metrics).toBe(false);

    // Every snapshot object strictly conforms to StableObjectRefSchema (no extra keys, clamped [0,1] bounds)
    const snapCourier = snap.objects.find((o) => o.objectId === "courier")!;
    expect(Object.keys(snapCourier).sort()).toEqual(["kind", "label", "objectId", "sceneId", "screenBounds"]);
    expect(snapCourier.screenBounds).toBeDefined();
    expect(snapCourier.screenBounds!.x).toBeGreaterThanOrEqual(0);
    expect(snapCourier.screenBounds!.y).toBeGreaterThanOrEqual(0);
    expect(snapCourier.screenBounds!.w).toBeGreaterThan(0);
    expect(snapCourier.screenBounds!.h).toBeGreaterThan(0);
    expect(snapCourier.screenBounds!.x + snapCourier.screenBounds!.w).toBeLessThanOrEqual(1.0001);
    expect(snapCourier.screenBounds!.y + snapCourier.screenBounds!.h).toBeLessThanOrEqual(1.0001);

    const snapBehind = snap.objects.find((o) => o.objectId === "behind-prop")!;
    expect(snapBehind.screenBounds).toBeUndefined();

    // getProjectionObjects preserves explicit assetSlotId from both userData.assetSlotId and descriptor.assetSlotId
    const projected = hook.getProjectionObjects();
    expect(projected.find((p) => p.objectId === "courier")?.assetSlotId).toBe("hero-courier");
    expect(projected.find((p) => p.objectId === "courier")?.tuningKeys).toEqual(["speed"]);
    expect(projected.find((p) => p.objectId === "goal-window")?.assetSlotId).toBe("lit-window-slot");

    // 3D raycast picking at screen center hits courier with assetSlotId preserved
    const centerHit = hook.pickAtNormalized(0.5, 0.5);
    expect(centerHit?.objectId).toBe("courier");
    expect(centerHit?.assetSlotId).toBe("hero-courier");
    courierPickable = false;
    expect(hook.pickAtNormalized(0.5, 0.5)).toBeNull();
    courierPickable = true;
    heroMesh.visible = false;
    expect(hook.pickAtNormalized(0.5, 0.5)).toBeNull();
    heroMesh.visible = true;

    // Tuning validation clamps to spec grid and invokes onTuningChange
    const updated = hook.setTuning({ speed: 2.3, assist: true, unknownKey: 99, __proto__: { polluted: true } });
    expect(updated).toEqual({ speed: 2.5, assist: true });
    expect(tuningChanges).toEqual([{ values: { speed: 2.5, assist: true }, keys: ["speed", "assist"] }]);

    // Self-tests
    await expect(hook.runSelfTests()).resolves.toEqual({
      ok: true,
      results: [{ name: "clock_gears_mesh", passed: true }],
    });

    // Hook start / reset
    hook.start();
    expect(game.phase).toBe("playing");
    game.step(5);
    expect(game.tick).toBe(5);
    hook.reset();
    expect(game.phase).toBe("menu");
    expect(game.tick).toBe(0);

    // Clean idempotent dispose restores prior hook, removes DOM overlay & styles, clears scene probe
    game.dispose();
    game.dispose();
    expect(env.win.__PRESSMAKE__).toBe(previousHook);
    expect(env.containerEl.findByAttr("data-pm-original-hud")).toHaveLength(0);
    expect(env.doc.getElementById("pm-original-game-styles")).toBeNull();
    expect(getActiveSceneProbe()).toBeNull();
  });

  it("cleans up a failed initializer and never restores a disposed game hook", () => {
    const env = createMockBrowserEnv();
    const previous = { legacy: true };
    env.win.__PRESSMAKE__ = previous;
    const firstRenderer = createMockWebGL2Renderer();
    const first = createOriginalThreeGame({ title: "First", shellOptions: { renderer: firstRenderer.renderer } });
    const firstHook = env.win.__PRESSMAKE__;
    const failed = createMockWebGL2Renderer();
    const onAudioUnlock = vi.fn();
    expect(() => createOriginalThreeGame({
      title: "Broken",
      onAudioUnlock,
      onInit() { throw new Error("broken initialization"); },
      shellOptions: { container: env.container, renderer: failed.renderer, disposeRenderer: true },
    })).toThrow("broken initialization");
    expect(env.win.__PRESSMAKE__).toBe(firstHook);
    expect(failed.disposeSpy).toHaveBeenCalledTimes(1);
    expect(env.containerEl.findByAttr("data-pm-original-hud")).toHaveLength(0);
    env.win.dispatchEvent(new Event("pointerdown"));
    expect(onAudioUnlock).not.toHaveBeenCalled();

    const second = createOriginalThreeGame({
      title: "Second", shellOptions: { renderer: createMockWebGL2Renderer().renderer },
    });
    const secondHook = env.win.__PRESSMAKE__;
    first.dispose();
    expect(env.win.__PRESSMAKE__).toBe(secondHook);
    second.dispose();
    expect(env.win.__PRESSMAKE__).toBe(previous);
    expect(env.rafQueue.size).toBe(0);
  });

  it("exposes default editableProps for 3D objects and camera, hot-applies patches with Stage ACK without restarting mid-run", () => {
    const env = createMockBrowserEnv();
    const { renderer } = createMockWebGL2Renderer({ width: 960, height: 540, dpr: 1 });
    let vaseMesh!: THREE.Mesh;
    let resetCount = 0;

    const game = createOriginalThreeGame<{ spinSpeed: number; chaseDistance: number }>({
      container: env.container,
      title: "Ceramic Live Edit",
      config: {
        specs: [
          { key: "spinSpeed", type: "number", min: 0.2, max: 4, step: 0.2 },
          { key: "chaseDistance", type: "number", min: 3, max: 12, step: 0.2 },
        ],
        values: { spinSpeed: 1, chaseDistance: 6 },
      },
      cameraEditableProps: [
        { key: "chaseDistance", label: "镜头距离", group: "camera", type: "number", min: 3, max: 12, step: 0.2 },
      ],
      shellOptions: { renderer, width: 960, height: 540, cameraPosition: [0, 2.5, 6], cameraLookAt: [0, 0.5, 0], autoResize: false },
      onInit(ctx) {
        vaseMesh = new THREE.Mesh(
          new THREE.CylinderGeometry(0.6, 0.8, 1.4, 16),
          new THREE.MeshStandardMaterial({ color: "#c26d48", roughness: 0.7, metalness: 0.05 }),
        );
        vaseMesh.position.set(0, 0.7, 0);
        ctx.scene.add(vaseMesh);
        ctx.setFocalObject(vaseMesh);
      },
      onReset() {
        resetCount += 1;
      },
      getState() {
        return {
          objects: [
            {
              objectId: "ceramic-vase",
              kind: "prop",
              label: "陶艺花瓶",
              object3d: vaseMesh,
              tuningKeys: ["spinSpeed"],
              assetSlotId: "clay-vase-mesh",
            },
          ],
        };
      },
    });

    // Start playing and advance 10 ticks
    game.start();
    game.step(10);
    const resetsBeforeEdit = resetCount;
    expect(game.phase).toBe("playing");
    expect(game.tick).toBe(10);

    const projected = game.getProjectionObjects();
    const vaseObj = projected.find((o) => o.objectId === "ceramic-vase");
    const cameraObj = projected.find((o) => o.objectId === "main-camera");
    expect(vaseObj?.editableProps?.map((p) => p.key)).toEqual(
      expect.arrayContaining(["posX", "posY", "posZ", "scale", "color", "roughness", "metalness"]),
    );
    expect(vaseObj?.assetSlotId).toBe("clay-vase-mesh");
    expect(vaseObj?.tuningKeys).toEqual(["spinSpeed"]);
    expect(cameraObj?.editableProps?.map((p) => p.key)).toEqual(
      expect.arrayContaining(["fov", "posY", "posZ", "chaseDistance"]),
    );

    // Hot-apply material + transform patch mid-run
    const matAck = game.applyObjectPatch(
      "ceramic-vase",
      { color: "#3b82f6", roughness: 0.25, scale: 1.4, posX: 1.2 },
      { documentRevision: 3, operationId: "op-vase-1" },
    );
    expect(matAck).toMatchObject({
      ok: true,
      operationId: "op-vase-1",
      appliedRevision: 3,
      entityId: "ceramic-vase",
      applyPolicy: "live",
      appliedProps: { color: "#3b82f6", roughness: 0.25, scale: 1.4, posX: 1.2 },
    });
    const mat = vaseMesh.material as THREE.MeshStandardMaterial;
    expect(`#${mat.color.getHexString()}`).toBe("#3b82f6");
    expect(mat.roughness).toBeCloseTo(0.25);
    expect(vaseMesh.scale.x).toBeCloseTo(1.4);
    expect(vaseMesh.position.x).toBeCloseTo(1.2);

    // Hot-apply camera patch (also mirrors chaseDistance tuning key!)
    const camAck = game.applyObjectPatch(
      "main-camera",
      { fov: 54, chaseDistance: 5.2 },
      { documentRevision: 4, operationId: "op-cam-1" },
    );
    expect(camAck).toMatchObject({
      ok: true,
      appliedRevision: 4,
      entityId: "main-camera",
      appliedProps: { fov: 54, chaseDistance: 5.2 },
    });
    expect(game.camera.fov).toBe(54);
    expect(game.getTuning().chaseDistance).toBe(5.2);
    expect(game.getAppliedRevision()).toBe(4);

    // Crucial invariant: mid-run edits did NOT restart or reset tick/phase!
    expect(game.phase).toBe("playing");
    expect(game.tick).toBe(10);
    expect(resetCount).toBe(resetsBeforeEdit);

    // Reject undeclared prop cleanly
    const badAck = game.applyObjectPatch("ceramic-vase", { nonexistentProp: 42 }, { documentRevision: 5 });
    expect(badAck.ok).toBe(false);
    expect(badAck.appliedRevision).toBe(4);

    const staleAck = game.applyObjectPatch("ceramic-vase", { scale: 0.5 }, { documentRevision: 2 });
    expect(staleAck.ok).toBe(false);
    expect(vaseMesh.scale.x).toBeCloseTo(1.4);
    const queued = game.applyObjectPatch("ceramic-vase", { scale: 2 }, { documentRevision: 5, applyPolicy: "next_restart" });
    expect(queued).toMatchObject({ ok: true, applyPolicy: "next_restart" });
    expect(vaseMesh.scale.x).toBeCloseTo(1.4);
    expect(game.tick).toBe(10);
    game.restart();
    expect(vaseMesh.scale.x).toBeCloseTo(2);

    game.dispose();
  });

  it("applies each live visual family to scene lighting and fog and restores the authored look", () => {
    const { renderer } = createMockWebGL2Renderer({ width: 960, height: 540, dpr: 1 });
    const game = createOriginalThreeGame({
      lookSpec: { presetId: "standard-pbr" },
      shellOptions: { renderer, width: 960, height: 540, autoResize: false },
    });
    try {
      game.restart(42, true);
      const original = game.scene.fog?.color.getHexString();
      const art = "world-art-recipe";
      expect(game.getProjectionObjects().find((item) => item.objectId === art)?.props?.artRecipeId).toBe("original");
      const families = [
        "sunlit-craft-ceramic", "kinetic-arcade-coastal", "tactile-clockwork-diorama", "atmospheric-twilight-noir",
      ];
      const colors = families.map((artRecipeId, index) => {
        const ack = game.applyObjectPatch(art, { artRecipeId }, { documentRevision: index + 1 });
        expect(ack).toMatchObject({ ok: true, appliedProps: { artRecipeId } });
        expect(game.getSnapshot().phase).toBe("playing");
        return game.scene.fog?.color.getHexString();
      });
      expect(new Set(colors).size).toBe(4);
      expect(game.applyObjectPatch(art, { artRecipeId: "original" }, { documentRevision: 5 }).ok).toBe(true);
      expect(game.scene.fog?.color.getHexString()).toBe(original);
    } finally {
      game.dispose();
    }
  });

  it("cold-boots Three.js scene objects and camera from persisted editableDocument before first frame", () => {
    const env = createMockBrowserEnv();
    const { renderer } = createMockWebGL2Renderer({ width: 960, height: 540, dpr: 1 });
    let vaseMesh!: THREE.Mesh;
    const game = createOriginalThreeGame({
      container: env.container,
      title: "Cold Boot Ceramic Studio",
      shellOptions: { renderer, width: 960, height: 540, autoResize: false },
      config: {
        schemaVersion: 1,
        specs: [{ key: "chaseDistance", type: "number", min: 3, max: 12, step: 0.2 }],
        values: { chaseDistance: 6.4 },
      },
      cameraTuningKeys: ["chaseDistance"],
      cameraEditableProps: [{ key: "chaseDistance", group: "camera", type: "number", min: 3, max: 12, step: 0.2 }],
      editableDocument: {
        schemaVersion: 1,
        cameraEntityId: "main-camera",
        entities: [
          { entityId: "ceramic-vase", props: { color: "#10b981", roughness: 0.2, scale: 1.6, posX: 0.8, undeclared: "ignored" } },
          { entityId: "main-camera", props: { fov: 52, chaseDistance: 4.8 } },
        ],
      },
      onInit(ctx) {
        vaseMesh = new THREE.Mesh(
          new THREE.CylinderGeometry(0.5, 0.4, 1.2, 16),
          new THREE.MeshStandardMaterial({ color: "#c26d48", roughness: 0.7, metalness: 0.05 }),
        );
        ctx.scene.add(vaseMesh);
        ctx.setFocalObject(vaseMesh);
      },
      getState() {
        return {
          objects: [{ objectId: "ceramic-vase", kind: "prop", label: "陶艺花瓶", object3d: vaseMesh }],
        };
      },
    });

    const mat = vaseMesh.material as THREE.MeshStandardMaterial;
    expect(`#${mat.color.getHexString()}`).toBe("#10b981");
    expect(mat.roughness).toBeCloseTo(0.2);
    expect(vaseMesh.scale.x).toBeCloseTo(1.6);
    expect(vaseMesh.position.x).toBeCloseTo(0.8);
    expect(game.camera.fov).toBe(52);
    expect(game.getTuning().chaseDistance).toBe(4.8);
    expect(game.getProjectionObjects().find(object => object.objectId === "ceramic-vase")?.props).not.toHaveProperty("undeclared");
    // Cold boot leaves appliedRevision at 0 so future live EditCommands start cleanly
    expect(game.getAppliedRevision()).toBe(0);

    // Persists across restart cleanly
    game.restart();
    expect(`#${mat.color.getHexString()}`).toBe("#10b981");
    expect(vaseMesh.scale.x).toBeCloseTo(1.6);
    expect(game.camera.fov).toBe(52);

    game.dispose();
  });

  it("bridges optional Phase 2 RuntimeSession cleanly for step, tuning, object patch, restart, and diagnostics", () => {
    const env = createMockBrowserEnv();
    const { renderer } = createMockWebGL2Renderer({ width: 960, height: 540, dpr: 1 });
    let mesh!: THREE.Mesh;

    const session = createRuntimeSession({ projectSessionEpoch: 7 });
    session.load(
      {
        schemaVersion: 1,
        projectId: "pm-orig-bridge",
        seed: 77,
        artRecipeId: "sunlit-craft-ceramic",
        assetSlots: [{ slotId: "studio-prop", kind: "model3d", label: "Prop", adoptedPath: "assets/first.glb", adoptedHash: "a".repeat(64) }],
        parameters: [{ key: "profileRingCount", label: "Rings", ownerComponent: "fixture", type: "number", min: 6, max: 24, step: 2, defaultValue: 12, applyPolicy: "next_restart", dependencyDomains: ["scene"] }],
        entities: [
          {
            entityId: "studio-prop",
            label: "手作摆件",
            kind: "prop",
            editableProps: [
              { key: "color", label: "主色", group: "material", type: "color", defaultValue: "#d97a54", applyPolicy: "live" },
              { key: "scale", label: "缩放", group: "transform", type: "number", min: 0.2, max: 5, step: 0.1, defaultValue: 1, applyPolicy: "live" },
            ],
            props: { color: "#d97a54", scale: 1 },
          },
        ],
      },
      [createTactileMaterialCraftCapability()],
    );

    const game = createOriginalThreeGame({
      title: "RuntimeSession Bridge Test",
      container: env.container,
      runtimeSession: session,
      editableDocument: {
        artRecipeId: "atmospheric-twilight-noir",
        assetSlots: [{ slotId: "studio-prop", adoptedPath: "assets/checkpoint.glb", adoptedHash: "B".repeat(64) }],
      },
      shellOptions: { renderer, width: 960, height: 540, autoResize: false },
      config: {
        specs: [{ key: "surfaceRoughness", type: "number", min: 0.08, max: 0.96, step: 0.02 }, { key: "profileRingCount", type: "number", min: 6, max: 24, step: 2 }],
        values: { surfaceRoughness: 0.56, profileRingCount: 12 },
      },
      onInit(ctx) {
        mesh = new THREE.Mesh(
          new THREE.BoxGeometry(1, 1, 1),
          new THREE.MeshStandardMaterial({ color: "#d97a54", roughness: 0.56 }),
        );
        ctx.scene.add(mesh);
      },
      getState() {
        return {
          objects: [{ objectId: "studio-prop", kind: "prop", label: "手作摆件", object3d: mesh }],
        };
      },
    });

    expect(session.getArtRecipe()?.id).toBe("atmospheric-twilight-noir");
    expect(session.getAssetSlot("studio-prop")).toMatchObject({ adoptedPath: "assets/checkpoint.glb", adoptedHash: "b".repeat(64) });
    expect(session.getDocumentRevision()).toBe(0);
    expect(session.canUndo()).toBe(false);
    game.start();
    game.step(5);
    expect(session.getTick()).toBe(5);
    expect(() => session.hydratePersistedPresentation({ artRecipeId: "sunlit-craft-ceramic" })).toThrow(/only be hydrated at boot/);

    game.setTuning({ surfaceRoughness: 0.24 });
    expect(session.getParam("surfaceRoughness")).toBe(0.24);

    const ack = game.applyObjectPatch("studio-prop", { color: "#2288aa", scale: 1.5 }, { documentRevision: 2 });
    expect(ack.ok).toBe(true);
    expect(session.getEntityProps("studio-prop")).toMatchObject({ color: "#2288aa", scale: 1.5 });
    const revision = session.getDocumentRevision();
    const rejected = game.applyObjectPatch("studio-prop", { posX: 4 });
    expect(rejected.ok).toBe(false);
    expect(mesh.position.x).toBe(0);
    expect(session.getDocumentRevision()).toBe(revision);
    game.setTuning({ profileRingCount: 18 });
    expect(game.getTuning().profileRingCount).toBe(12);
    expect(session.getPendingRestartParams().profileRingCount).toBe(18);

    const snap = game.getSnapshot();
    expect(snap.metrics.runtimeCapabilityMode).toBe("controlled");
    expect(snap.metrics.runtimeVerificationCoverage).toBe("controlled_deterministic");
    expect(snap.paramValues?.surfaceRoughness).toBe(0.24);
    expect(snap.entityProps?.["studio-prop"]?.scale).toBe(1.5);

    // Controlled hook exposes deterministic step(ticks, actions?) and restoreBookmark(bookmark)
    const hook = env.win.__PRESSMAKE__ as PressMakeOriginalGameHook;
    const bmAt5 = session.createBookmark("core_action", "At tick 5");
    expect(hook.step).toBeUndefined();
    hook.beginDeterministicVerification();
    hook.step!(4, [{ tick: 7, actionId: "sculpt_pull", value: 1, sourceDevice: "replay" }]);
    expect(hook.getSnapshot().tick).toBe(9);
    expect(session.getTick()).toBe(9);
    expect(hook.restoreBookmark({ ...bmAt5, tick: 8 })).toBe(false);
    expect(session.getTick()).toBe(9);
    expect(hook.restoreBookmark({ ...bmAt5, bookmarkId: "unregistered" })).toBe(false);
    expect(session.getTick()).toBe(9);

    expect(hook.restoreBookmark(bmAt5)).toBe(true);
    expect(hook.getSnapshot().tick).toBe(5);
    expect(session.getTick()).toBe(5);
    expect(hook.restoreBookmark({ tick: -1 })).toBe(false);

    game.restart(99, true);
    expect(session.getTick()).toBe(0);
    expect(game.getTuning().profileRingCount).toBe(18);

    game.dispose();
  });

  it("delivers fast native pulses to the opt-in fixed step and clears the previous run on restart", () => {
    const env = createMockBrowserEnv();
    const { renderer } = createMockWebGL2Renderer();
    const pending: Array<{ actionId: string; value: number; pressed?: boolean; released?: boolean; pointerId: number }> = [];
    const activeOnTick: boolean[] = [];
    const handleTouch = vi.fn();
    const zone = { id: "fighter-hand", kind: "gesture-zone" };
    const reset = vi.fn(() => { pending.length = 0; });
    const game = createOriginalThreeGame({
      title: "Mobile duel", container: env.containerEl as unknown as HTMLElement, shellOptions: { renderer },
      mobileControls: { drainTickActions: () => pending.splice(0), dispose() {}, reset, getUiLayoutEntries: () => [zone] },
      onTouchAction: handleTouch,
      onFixedStep: ctx => activeOnTick.push(ctx.isTouchActionActive("strike")),
    });
    try {
      const hook = env.win.__PRESSMAKE__ as PressMakeOriginalGameHook;
      expect(hook.getUiLayout?.()).toEqual([zone]);
      expect(hook.step).toBeUndefined();
      hook.setAutomaticStep?.(false);
      hook.start();
      pending.push({ actionId: "strike", value: 1, pressed: true, pointerId: 1 }, { actionId: "strike", value: 0, released: true, pointerId: 1 });
      hook.step!(1);
      expect(activeOnTick).toEqual([true]);
      expect(handleTouch.mock.calls).toEqual([["strike", true], ["strike", false]]);
      pending.push({ actionId: "strike", value: 1, pressed: true, pointerId: 2 });
      hook.restart(2, true);
      hook.step!(1);
      expect(activeOnTick).toEqual([true, false]);
      expect(reset).toHaveBeenCalledTimes(2);
      hook.setAutomaticStep?.(true);
      expect(hook.step).toBeUndefined();
    } finally { game.dispose(); }
  });

  it("explicitly reports unsupported step() and restoreBookmark() on undeclared legacy games without faking tick advance", () => {
    const env = createMockBrowserEnv();
    const { renderer } = createMockWebGL2Renderer();
    const legacy = createOriginalThreeGame({
      title: "Legacy Static Scene",
      container: env.containerEl as unknown as HTMLElement,
      shellOptions: { renderer },
      onFixedStep() {},
    });

    try {
      const hook = env.win.__PRESSMAKE__ as PressMakeOriginalGameHook;
      hook.start();
      expect(hook.getSnapshot().tick).toBe(0);
      expect(hook.step).toBeUndefined();
      expect(() => hook.beginDeterministicVerification()).toThrow(/unsupported for legacy games/i);
      expect(hook.getSnapshot().tick).toBe(0);
      expect(hook.restoreBookmark({ bookmarkId: "fake", tick: 12 })).toBe(false);
      expect(hook.getSnapshot().tick).toBe(0);
    } finally {
      legacy.dispose();
    }
  });

  it("skips visible=false child meshes and hidden child groups when picking/patching primary object materials", async () => {
    const { collectObjectMaterials, extractObject3dEditableState, applyObject3dEditablePatch } = await import(
      "./editable-props.js"
    );

    const heroRoot = new THREE.Group();
    heroRoot.name = "fighter-hero";

    // Hidden victory crown group inserted BEFORE body mesh
    const crownGroup = new THREE.Group();
    crownGroup.name = "victory-crown-group";
    crownGroup.visible = false;
    const crownMat = new THREE.MeshStandardMaterial({ color: "#ffd700", roughness: 0.2, metalness: 0.9 });
    const crownMesh = new THREE.Mesh(new THREE.BoxGeometry(0.3, 0.2, 0.3), crownMat);
    crownGroup.add(crownMesh);
    heroRoot.add(crownGroup);

    // Direct hidden VFX mesh inserted BEFORE body mesh
    const vfxMat = new THREE.MeshStandardMaterial({ color: "#ff00ff" });
    const hiddenVfx = new THREE.Mesh(new THREE.BoxGeometry(0.2, 0.2, 0.2), vfxMat);
    hiddenVfx.visible = false;
    heroRoot.add(hiddenVfx);

    // Visible character body mesh
    const bodyMat = new THREE.MeshStandardMaterial({ color: "#3b82f6", roughness: 0.65, metalness: 0.1 });
    const bodyMesh = new THREE.Mesh(new THREE.BoxGeometry(0.6, 1.2, 0.6), bodyMat);
    heroRoot.add(bodyMesh);

    const collected = collectObjectMaterials(heroRoot);
    expect(collected).toEqual([bodyMat]);

    const extracted = extractObject3dEditableState(heroRoot);
    expect(extracted.props.color).toBe("#3b82f6");
    expect(extracted.props.roughness).toBe(0.65);

    const applied = applyObject3dEditablePatch(heroRoot, { color: "#ef4444" });
    expect(applied).toContain("color");
    expect(`#${bodyMat.color.getHexString()}`).toBe("#ef4444");
    // Hidden crown & VFX materials remain completely untouched!
    expect(`#${crownMat.color.getHexString()}`).toBe("#ffd700");
    expect(`#${vfxMat.color.getHexString()}`).toBe("#ff00ff");

    expect(collectObjectMaterials(crownMesh)).toEqual([]);
    expect(applyObject3dEditablePatch(crownMesh, { color: "#ffffff" })).toEqual([]);
    heroRoot.visible = false;
    expect(collectObjectMaterials(heroRoot)).toEqual([]);
    expect(collectObjectMaterials(bodyMesh)).toEqual([]);
    expect(extractObject3dEditableState(heroRoot).props).not.toHaveProperty("color");
    expect(applyObject3dEditablePatch(heroRoot, { visible: true, color: "#336699" })).toEqual(["visible", "color"]);
    expect(bodyMat.color.getHexString()).toBe("336699");

    bodyMesh.visible = false;
    expect(collectObjectMaterials(bodyMesh)).toEqual([]);
    expect(collectObjectMaterials(heroRoot)).toEqual([]);
  });

  it("authenticates clean-cover requests and matching restores, and keeps a fixed watchdog under duplicate requests", () => {
    vi.useFakeTimers();
    const env = createMockBrowserEnv();
    const parent = { postMessage: vi.fn() };
    const top = { postMessage: vi.fn() };
    const opener = { postMessage: vi.fn() };
    const devOrigin = "http://localhost:5173";
    Object.assign(env.win, { parent, top, opener, location: { search: "", origin: devOrigin } });
    const removeListener = vi.spyOn(env.win, "removeEventListener");
    const origin = "pressmake://workbench";
    const send = (type: string, requestId: unknown, source: unknown = parent, sender = origin) => {
      env.win.dispatchEvent(Object.assign(new Event("message"), {
        origin: sender, source, data: { type, requestId },
      }));
    };
    const { requestHideHud, ackHudHidden, restoreHud } = CLEAN_COVER_CAPTURE_EVENTS;
    const customHud = env.doc.createElement("div");
    customHud.style.visibility = "visible";
    customHud.style.display = "flex";
    env.containerEl.appendChild(customHud);
    const onToggle = vi.fn();
    const { renderer } = createMockWebGL2Renderer();
    const game = createOriginalThreeGame({
      container: env.container,
      title: "Clean Cover",
      shellOptions: { renderer, registerProbe: false },
      cleanCoverHudElements: () => [customHud as unknown as HTMLElement],
      onCleanCoverToggle: onToggle,
    });

    try {
      const builtInHud = env.containerEl.findByAttr("data-pm-original-hud", "true")[0]!;
      for (const source of [top, opener, env.win, null]) send(requestHideHud, "req-1", source);
      for (const sender of ["null", "", "https://example.com", "pressmake://untrusted", "http://localhost:5174"]) {
        send(requestHideHud, "req-1", parent, sender);
      }
      for (const invalidId of [undefined, null, 42, "", "req-1\n", "x".repeat(129)]) send(requestHideHud, invalidId);
      expect(onToggle).not.toHaveBeenCalled();
      expect(customHud.style.display).toBe("flex");

      send(requestHideHud, "req-1");
      expect(onToggle.mock.calls).toEqual([[true]]);
      expect(builtInHud.style.visibility).toBe("hidden");
      expect(builtInHud.style.display).toBe("none");
      expect(customHud.style.visibility).toBe("hidden");
      expect(customHud.style.display).toBe("none");

      send(requestHideHud, "req-2");
      send(restoreHud, "req-2");
      send(restoreHud, "req-1", null);
      send(restoreHud, "req-1", top);
      send(restoreHud, "req-1", parent, "http://localhost:5173");
      expect(customHud.style.display).toBe("none");
      env.advanceRaf(16);
      expect(parent.postMessage).not.toHaveBeenCalled();
      env.advanceRaf(16);
      expect(parent.postMessage.mock.calls).toEqual([[
        { type: ackHudHidden, requestId: "req-1", hudHidden: true }, origin,
      ]]);

      send(restoreHud, "req-1");
      expect(onToggle.mock.calls).toEqual([[true], [false]]);
      expect(builtInHud.style.visibility).toBe("");
      expect(builtInHud.style.display).toBe("");
      expect(customHud.style.visibility).toBe("visible");
      expect(customHud.style.display).toBe("flex");

      send(requestHideHud, "req-watchdog", parent, devOrigin);
      vi.advanceTimersByTime(2499);
      send(requestHideHud, "req-watchdog", parent, devOrigin);
      expect(customHud.style.display).toBe("none");
      vi.advanceTimersByTime(1);
      expect(onToggle.mock.calls).toEqual([[true], [false], [true], [false]]);
      expect(customHud.style.visibility).toBe("visible");

      send(requestHideHud, "req-dispose");
      expect(customHud.style.display).toBe("none");
      game.dispose();
      expect(removeListener).toHaveBeenCalledWith("message", expect.any(Function));
      expect(customHud.style.display).toBe("flex");
      expect(env.rafQueue.size).toBe(0);
      expect(vi.getTimerCount()).toBe(0);
      send(requestHideHud, "req-late");
      expect(onToggle.mock.calls).toEqual([[true], [false], [true], [false], [true], [false]]);
      expect(parent.postMessage).toHaveBeenCalledOnce();
    } finally {
      game.dispose();
      vi.useRealTimers();
    }
  });

  it("restores a partially hidden HUD immediately when callbacks or the acknowledgement fail", () => {
    vi.useFakeTimers();
    const env = createMockBrowserEnv();
    const parent = { postMessage: vi.fn(() => { throw new Error("parent closed"); }) };
    Object.assign(env.win, { parent });
    const send = (requestId: string) => env.win.dispatchEvent(Object.assign(new Event("message"), {
      source: parent, origin: "pressmake://workbench",
      data: { type: CLEAN_COVER_CAPTURE_EVENTS.requestHideHud, requestId },
    }));
    const onToggle = vi.fn().mockImplementationOnce(() => { throw new Error("custom HUD failed"); });
    const { renderer } = createMockWebGL2Renderer();
    const game = createOriginalThreeGame({
      container: env.container, title: "Clean cover errors", shellOptions: { renderer, registerProbe: false },
      onCleanCoverToggle: onToggle,
    });
    try {
      const hud = env.containerEl.findByAttr("data-pm-original-hud", "true")[0]!;
      send("callback-error");
      expect(hud.style.display).toBe("");
      expect(onToggle.mock.calls).toEqual([[true], [false]]);
      expect(vi.getTimerCount()).toBe(0);
      send("reply-error");
      expect(hud.style.display).toBe("none");
      env.advanceRaf(16);
      env.advanceRaf(16);
      expect(hud.style.display).toBe("");
      expect(onToggle.mock.calls).toEqual([[true], [false], [true], [false]]);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      game.dispose();
      vi.useRealTimers();
    }
  });

  it("publishes all six audio quality metrics from the registered provider", () => {
    const { renderer } = createMockWebGL2Renderer();
    const audioTelemetry = {
      audioMuted: false,
      audioUnlocked: true,
      audioContextState: "running" as const,
      audioCueCount: 7,
      audioPeakDelta: 0.3125,
      audioOutputPeak: 0.425,
    };
    const game = createOriginalThreeGame({
      title: "Audio telemetry",
      shellOptions: { renderer, registerProbe: false },
      audioTelemetry: () => audioTelemetry,
      getState: () => ({ metrics: { audioMuted: true, audioOutputPeak: 0, score: 5 } }),
    });
    try {
      expect(game.getSnapshot().metrics).toMatchObject({ ...audioTelemetry, score: 5 });
    } finally {
      game.dispose();
    }
  });

  it("blocks isReady() until awaitAssetsReady settles and safely unblocks on timeout without hanging (P0-1)", async () => {
    const env = createMockBrowserEnv();
    const { renderer, renderCalls } = createMockWebGL2Renderer();
    let resolveDeferred!: () => void;
    const deferred = new Promise<void>((resolve) => {
      resolveDeferred = resolve;
    });

    const game = createOriginalThreeGame({
      container: env.container,
      title: "Async GLB Boot",
      shellOptions: { renderer, registerProbe: false },
      awaitAssetsReady: () => deferred,
      assetsReadyTimeoutMs: 5_000,
    });
    try {
      const hook = env.win.__PRESSMAKE__ as PressMakeOriginalGameHook;
      expect(game.isReady()).toBe(false);
      expect(hook.isReady()).toBe(false);
      const rendersBeforeSettle = renderCalls.mock.calls.length;

      resolveDeferred();
      await game.assetsReady;

      expect(game.isReady()).toBe(true);
      expect(hook.isReady()).toBe(true);
      expect(renderCalls.mock.calls.length).toBeGreaterThan(rendersBeforeSettle);
    } finally {
      game.dispose();
    }

    // Timeout safety guard: a never-resolving asset fetch must unblock after assetsReadyTimeoutMs.
    vi.useFakeTimers();
    const { renderer: r2 } = createMockWebGL2Renderer();
    const stalled = createOriginalThreeGame({
      container: env.container,
      title: "Stalled GLB Boot",
      shellOptions: { renderer: r2, registerProbe: false },
      awaitAssetsReady: () => new Promise<void>(() => {}),
      assetsReadyTimeoutMs: 120,
    });
    try {
      const hook = env.win.__PRESSMAKE__ as PressMakeOriginalGameHook;
      expect(stalled.isReady()).toBe(false);
      expect(hook.isReady()).toBe(false);

      vi.advanceTimersByTime(119);
      expect(stalled.isReady()).toBe(false);

      vi.advanceTimersByTime(2);
      await stalled.assetsReady;
      expect(stalled.isReady()).toBe(true);
      expect(hook.isReady()).toBe(true);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      stalled.dispose();
      vi.useRealTimers();
    }
  });

  it("settles readiness after a throwing thenable and aborts outstanding assets on dispose", async () => {
    const env = createMockBrowserEnv();
    const { renderer } = createMockWebGL2Renderer();
    const options = { container: env.container, title: "Asset readiness", shellOptions: { renderer, registerProbe: false } };
    const rejecting = createOriginalThreeGame({
      ...options,
      awaitAssetsReady: () => Object.defineProperty({}, "then", {
        get() { throw new Error("Broken asset thenable"); },
      }) as Promise<void>,
    });
    try {
      await rejecting.assetsReady;
      expect(rejecting.isReady()).toBe(true);
    } finally {
      rejecting.dispose();
    }
    let signal: AbortSignal | undefined;
    const pending = createOriginalThreeGame({
      ...options,
      awaitAssetsReady: (_ctx, assetSignal) => {
        signal = assetSignal;
        return new Promise<void>(() => {});
      },
    });
    pending.dispose();
    await pending.assetsReady;
    expect(signal?.aborted).toBe(true);
    expect(pending.isReady()).toBe(false);
  });

  it("resolves a disposed actor load while its fetch is still pending", async () => {
    createMockBrowserEnv();
    const fetchModel = vi.fn< typeof fetch >(() => new Promise(() => {}));
    vi.stubGlobal("fetch", fetchModel);
    const onReady = vi.fn();
    const actor = loadActorWithContract({ glbUrl: "./assets/hero.glb", onReady });
    actor.dispose();
    expect(await actor.ready).toMatchObject({ status: "fallback" });
    expect(fetchModel.mock.calls[0]?.[1]?.signal?.aborted).toBe(true);
    expect(onReady).not.toHaveBeenCalled();
  });

  it("excludes visible=false subtrees (including invisible ancestors) and userData.ignoreBounds=true VFX from Box3 and screenBounds (P0-1)", () => {
    const env = createMockBrowserEnv();
    const { renderer } = createMockWebGL2Renderer();
    const heroGroup = new THREE.Group();
    const heroBody = new THREE.Mesh(
      new THREE.BoxGeometry(1, 2, 1),
      new THREE.MeshStandardMaterial({ color: 0x3366ff }),
    );
    heroBody.position.set(0, 1, 0);
    heroGroup.add(heroBody);

    const game = createOriginalThreeGame({
      container: env.container,
      title: "Bounds VFX Isolation",
      shellOptions: {
        renderer,
        registerProbe: false,
        cameraPosition: [0, 2, 10],
        cameraLookAt: [0, 1, 0],
      },
      onInit: (ctx) => {
        ctx.scene.add(heroGroup);
      },
      getState: () => ({
        objects: [{ objectId: "hero", kind: "player", label: "Hero", object3d: heroGroup }],
      }),
    });

    try {
      const baseBox = computeVisibleObjectBounds(heroGroup);
      const baseScreen = computeScreenBounds(heroGroup, game.camera, game.scene);
      const baseSnapBounds = game.getSnapshot().objects.find((o) => o.objectId === "hero")?.screenBounds;
      expect(baseBox.min.y).toBeCloseTo(0, 5);
      expect(baseBox.max.y).toBeCloseTo(2, 5);
      expect(baseScreen).toBeDefined();
      expect(baseSnapBounds).toEqual(baseScreen);

      // 1. Direct invisible giant slash mesh (visible === false)
      const hiddenSlash = new THREE.Mesh(
        new THREE.BoxGeometry(40, 40, 40),
        new THREE.MeshBasicMaterial({ color: 0xffffff }),
      );
      hiddenSlash.visible = false;
      heroGroup.add(hiddenSlash);

      // 2. Visible mesh nested under an invisible ancestor group (vfxGroup.visible === false)
      const hiddenVfxGroup = new THREE.Group();
      hiddenVfxGroup.visible = false;
      const nestedVfxMesh = new THREE.Mesh(
        new THREE.BoxGeometry(60, 60, 60),
        new THREE.MeshBasicMaterial({ color: 0x00ffff }),
      );
      nestedVfxMesh.visible = true;
      hiddenVfxGroup.add(nestedVfxMesh);
      heroGroup.add(hiddenVfxGroup);

      // 3. Visible giant aura mesh & group marked userData.ignoreBounds = true
      const ignoredAura = new THREE.Mesh(
        new THREE.BoxGeometry(50, 50, 50),
        new THREE.MeshBasicMaterial({ color: 0xffdd33 }),
      );
      ignoredAura.visible = true;
      ignoredAura.userData.ignoreBounds = true;
      heroGroup.add(ignoredAura);

      const ignoredGroup = new THREE.Group();
      ignoredGroup.userData.ignoreBounds = true;
      const ignoredChild = new THREE.Mesh(
        new THREE.BoxGeometry(80, 80, 80),
        new THREE.MeshBasicMaterial({ color: 0xff00ff }),
      );
      ignoredGroup.add(ignoredChild);
      heroGroup.add(ignoredGroup);

      const afterBox = computeVisibleObjectBounds(heroGroup);
      const afterScreen = computeScreenBounds(heroGroup, game.camera, game.scene);
      const afterSnapBounds = game.getSnapshot().objects.find((o) => o.objectId === "hero")?.screenBounds;

      expect(afterBox.min.toArray()).toEqual(baseBox.min.toArray());
      expect(afterBox.max.toArray()).toEqual(baseBox.max.toArray());
      expect(afterScreen).toEqual(baseScreen);
      expect(afterSnapBounds).toEqual(baseSnapBounds);

      // Sanity check: removing ignoreBounds from the visible aura DOES expand bounds
      ignoredAura.userData.ignoreBounds = false;
      const expandedBox = computeVisibleObjectBounds(heroGroup);
      expect(expandedBox.max.y).toBeGreaterThan(20);
    } finally {
      game.dispose();
    }
  });

  it("emits Batch 2B data-pm-control/data-pm-hud markers and emulated safe-area CSS custom properties out of the box", () => {
    const env = createMockBrowserEnv({ width: 390, height: 844, hasTouch: true });
    const mock = createMockWebGL2Renderer({ width: 390, height: 844 });
    const game = createOriginalThreeGame({
      container: env.container,
      title: "Arena Test",
      shellOptions: {
        renderer: mock.renderer,
        registerProbe: false,
      },
      touchActions: [
        { id: "move-left", label: "左", side: "left", kind: "hold" },
        { id: "light-atk", label: "轻击", side: "right", kind: "button", accent: true },
      ],
      getState: () => ({ statusText: "HP 100 | SCORE 0" }),
    });
    try {
      const startBtn = env.containerEl.findById("btn-start");
      const hudRestartBtn = env.containerEl.findById("btn-hud-restart");
      const replayBtn = env.containerEl.findById("btn-restart");
      const statusEl = env.containerEl.findByAttr("data-pm-status", "true")[0];
      const leftBtn = env.containerEl.findByAttr("data-pm-action", "move-left")[0];
      const atkBtn = env.containerEl.findByAttr("data-pm-action", "light-atk")[0];

      expect(startBtn?.getAttribute("data-pm-control")).toBe("start");
      expect(hudRestartBtn?.getAttribute("data-pm-control")).toBe("hud-restart");
      expect(replayBtn?.getAttribute("data-pm-control")).toBe("restart");
      expect(statusEl?.getAttribute("data-pm-hud")).toBe("status");
      expect(leftBtn?.getAttribute("data-pm-control")).toBe("move-left");
      expect(atkBtn?.getAttribute("data-pm-control")).toBe("light-atk");

      const styleEl = env.doc.head.findById("pm-original-game-styles");
      expect(styleEl?.textContent).toContain("max(12px, env(safe-area-inset-top), var(--pm-safe-area-inset-top, 0px))");
      expect(styleEl?.textContent).toContain("max(16px, env(safe-area-inset-bottom), var(--pm-safe-area-inset-bottom, 0px))");
      expect(styleEl?.textContent).toContain("var(--pm-safe-area-inset-left, 0px)");
      expect(styleEl?.textContent).toContain("var(--pm-safe-area-inset-right, 0px)");
    } finally {
      game.dispose();
    }
  });

  it("binds ArtRecipe to WCAG HUD theme, >=44px mute control, safe-frame camera, and focus finish while honoring explicit overrides and saved live recipes", () => {
    const env = createMockBrowserEnv({ width: 1280, height: 720 });
    const mock = createMockWebGL2Renderer({ width: 1280, height: 720, dpr: 1 });
    let heroMesh!: THREE.Mesh;
    let origMaterial!: THREE.MeshStandardMaterial;

    const game = createOriginalThreeGame({
      container: env.container,
      title: "Ceramic Courtyard",
      subtitle: "Shape the focal piece",
      artRecipe: RUNTIME_ART_RECIPE_BINDINGS["sunlit-craft-ceramic"],
      shellOptions: { renderer: mock.renderer, width: 1280, height: 720, autoResize: false, registerProbe: false },
      onInit: (ctx) => {
        origMaterial = new THREE.MeshStandardMaterial({ color: 0xdddddd });
        heroMesh = new THREE.Mesh(new THREE.SphereGeometry(0.65, 16, 16), origMaterial);
        heroMesh.position.set(0, 1.1, 0);
        markStageSelectable(heroMesh, { objectId: "hero-focus", label: "Hero Focus", kind: "player" });
        ctx.scene.add(heroMesh);
        ctx.setFocalObject(heroMesh);
      },
      getState: () => ({
        objects: [{ objectId: "hero-focus", kind: "player", label: "Hero Focus", object3d: heroMesh }],
      }),
    });

    try {
      expect(game.artRecipe?.family).toBe("sunlit-craft-ceramic");
      const hudRoot = env.containerEl.findByAttr("data-pm-original-hud", "true")[0]!;
      expect(hudRoot.getAttribute("data-pm-art-recipe")).toBe("sunlit-craft-ceramic");
      expect(hudRoot.getAttribute("data-pm-hud-tone")).toBe("light");
      expect(hudRoot.style["--pm-hud-min-touch"]).toBe("44px");
      expect(
        computeWcagContrastRatio(
          hudRoot.style["--pm-hud-cta-ink"] ?? "#000000",
          hudRoot.style["--pm-hud-cta-bg"] ?? "#ffffff",
        ),
      ).toBeGreaterThanOrEqual(4.5);

      // Mute button sits cleanly alongside #btn-hud-restart inside topBar with >=44px tap target
      const muteBtn = env.doc.getElementById("btn-mute");
      const hudRestartBtn = env.doc.getElementById("btn-hud-restart");
      expect(muteBtn).not.toBeNull();
      expect(muteBtn!.parentElement).toBe(hudRestartBtn!.parentElement);
      expect(Number.parseInt(muteBtn!.style.minWidth ?? "0", 10)).toBeGreaterThanOrEqual(44);
      expect(Number.parseInt(muteBtn!.style.minHeight ?? "0", 10)).toBeGreaterThanOrEqual(44);

      // Focal untextured mesh received recipe craft finish and is framed cleanly at viewport center
      expect((heroMesh.material as THREE.Material).userData.pressmakeCraftFamily).toBe("sunlit-craft-ceramic");
      const hook = env.win.__PRESSMAKE__ as PressMakeOriginalGameHook;
      expect(hook.pickAtNormalized(0.5, 0.5)).toMatchObject({ objectId: "hero-focus", sceneId: "main" });

      // Live world-art-recipe patch updates HUD theme & focal finish cohesively
      expect(game.applyObjectPatch("hero-focus", { color: "#2288aa" }).ok).toBe(true);
      expect(game.applyObjectPatch("hero-focus", { scale: 1.5 }, { applyPolicy: "next_restart" }).ok).toBe(true);
      expect(game.applyObjectPatch("world-art-recipe", { artRecipeId: "atmospheric-twilight-noir" }, { revision: 2 }).ok).toBe(true);
      expect(game.artRecipe?.family).toBe("atmospheric-twilight-noir");
      expect(hudRoot.getAttribute("data-pm-art-recipe")).toBe("atmospheric-twilight-noir");
      expect(hudRoot.getAttribute("data-pm-hud-tone")).toBe("dark");
      expect((heroMesh.material as THREE.Material).userData.pressmakeCraftFamily).toBe("atmospheric-twilight-noir");
      expect((heroMesh.material as THREE.MeshStandardMaterial).color.getHexString()).toBe("2288aa");
      expect(heroMesh.scale.x).toBe(1);
      const liveMaterial = heroMesh.material;
      game.restart(42);
      expect(heroMesh.material).toBe(liveMaterial);
      expect(heroMesh.scale.x).toBe(1.5);

      // Explicit main-camera patch takes ownership so starter stager never overwrites user camera edits
      expect(game.applyObjectPatch("main-camera", { posX: 0, posY: 3, posZ: 14 }, { revision: 3 }).ok).toBe(true);
      env.advanceRaf(34);
      expect(game.camera.position.z).toBeCloseTo(14, 3);
    } finally {
      game.dispose();
    }
    expect(heroMesh.material).toBe(origMaterial);

    // Priority: persisted editableDocument.artRecipeId overrides scaffold artRecipe, and explicit cameraPosition overrides starter camera
    const env2 = createMockBrowserEnv({ width: 1280, height: 720 });
    const mock2 = createMockWebGL2Renderer({ width: 1280, height: 720, dpr: 1 });
    const overridden = createOriginalThreeGame({
      container: env2.container,
      title: "Override Priority",
      artRecipe: RUNTIME_ART_RECIPE_BINDINGS["sunlit-craft-ceramic"],
      lookSpec: { presetId: "unbound-neon", lighting: "nocturnal" },
      editableDocument: {
        schemaVersion: 1,
        projectId: "override-proj",
        artRecipeId: "atmospheric-twilight-noir",
        entityPatchOverlay: { "world-art-recipe": { artRecipeId: "sunlit-craft-ceramic" } },
      },
      shellOptions: {
        renderer: mock2.renderer,
        width: 1280,
        height: 720,
        cameraPosition: [0, 2, 12],
        cameraLookAt: [0, 0, 0],
        fov: 54,
        world: { sunColor: "#f9aa67" },
        autoResize: false,
        registerProbe: false,
      },
    });
    try {
      expect(overridden.artRecipe?.family).toBe("atmospheric-twilight-noir");
      expect(overridden.camera.position.z).toBeCloseTo(12, 3);
      expect(overridden.camera.fov).toBe(54);
      expect(overridden.shell.world.sunLight.color.getHexString()).toBe(
        RUNTIME_ART_RECIPE_BINDINGS["atmospheric-twilight-noir"].lightingRig.sunColor.slice(1),
      );
      expect(overridden.applyObjectPatch("world-art-recipe", { artRecipeId: "original" }).ok).toBe(true);
      expect(overridden.artRecipe?.family).toBe("sunlit-craft-ceramic");
      expect(overridden.shell.world.sunLight.color.getHexString()).toBe("f9aa67");
    } finally {
      overridden.dispose();
    }
  });

  it("leaves legacy HUD, camera and authored materials alone when no scaffold ArtRecipe is supplied", () => {
    const env = createMockBrowserEnv({ width: 800, height: 600 });
    const { renderer } = createMockWebGL2Renderer({ width: 800, height: 600 });
    const material = new THREE.MeshStandardMaterial({ color: "#336699" });
    const mesh = new THREE.Mesh(new THREE.BoxGeometry(), material);
    const game = createOriginalThreeGame({
      container: env.container,
      title: "Legacy LookSpec",
      lookSpec: { presetId: "standard-pbr" },
      editableDocument: { schemaVersion: 1, projectId: "legacy", artRecipeId: "atmospheric-twilight-noir" },
      shellOptions: { renderer, fov: 53, autoResize: false, registerProbe: false },
      onInit(ctx) {
        ctx.scene.add(mesh);
        ctx.setFocalObject(mesh);
      },
    });
    try {
      const hud = env.containerEl.findByAttr("data-pm-original-hud", "true")[0]!;
      for (const artRecipeId of ["sunlit-craft-ceramic", "original"]) {
        expect(game.applyObjectPatch("world-art-recipe", { artRecipeId }).ok).toBe(true);
        expect(hud.getAttribute("data-pm-art-recipe")).toBeNull();
        expect(env.doc.getElementById("btn-mute")).toBeNull();
        expect(game.camera.fov).toBe(53);
        expect(mesh.material).toBe(material);
      }
    } finally {
      game.dispose();
      mesh.geometry.dispose();
      material.dispose();
    }
  });

  it("wires event-driven starter audio through one-shot gesture unlock, honors mute/restart/configuredAudioTracks, and defers to explicit audioTelemetry", () => {
    const env = createMockBrowserEnv({ width: 390, height: 844, hasTouch: true });
    const mock = createMockWebGL2Renderer({ width: 390, height: 844, dpr: 1 });

    let ctxState: AudioContextState = "suspended";
    let audioNow = 1.0;
    let activeOscillators = 0;
    const resumeSpy = vi.fn(async () => {
      ctxState = "running";
    });
    const closeSpy = vi.fn(async () => {
      ctxState = "closed";
    });
    const makeParam = (initial = 0) => ({
      value: initial,
      cancelScheduledValues: vi.fn(),
      setValueAtTime: vi.fn(),
      linearRampToValueAtTime: vi.fn(),
      exponentialRampToValueAtTime: vi.fn(),
    });
    const makeNode = () => ({ connect: vi.fn(), disconnect: vi.fn() });
    class FullMockAudioContext {
      sampleRate = 44100;
      get currentTime() { return audioNow; }
      get state() { return ctxState; }
      destination = makeNode();
      resume = resumeSpy;
      close = closeSpy;
      createGain() { return { ...makeNode(), gain: makeParam(1) }; }
      createOscillator() {
        let running = false;
        return {
          ...makeNode(),
          type: "sine" as OscillatorType,
          frequency: makeParam(440),
          onended: null,
          start: vi.fn(() => {
            if (!running) {
              running = true;
              activeOscillators += 1;
            }
          }),
          stop: vi.fn((when?: number) => {
            if (running && when === undefined) {
              running = false;
              activeOscillators = Math.max(0, activeOscillators - 1);
            }
          }),
        };
      }
      createBiquadFilter() {
        return { ...makeNode(), type: "lowpass" as BiquadFilterType, frequency: makeParam(1000), Q: makeParam(1) };
      }
      createBuffer(_ch: number, len: number) {
        const data = new Float32Array(len);
        return { length: len, getChannelData: () => data };
      }
      createBufferSource() {
        return { ...makeNode(), buffer: null, onended: null, start: vi.fn(), stop: vi.fn() };
      }
      createDynamicsCompressor() { return makeNode(); }
      createAnalyser() {
        return {
          fftSize: 0,
          getFloatTimeDomainData(buf: Float32Array) {
            buf.fill(0);
            if (activeOscillators > 0) buf[0] = 0.39;
          },
          disconnect: vi.fn(),
        };
      }
    }
    vi.stubGlobal("AudioContext", FullMockAudioContext);

    const game = createOriginalThreeGame({
      container: env.container,
      title: "Event Audio Test",
      artRecipe: RUNTIME_ART_RECIPE_BINDINGS["kinetic-arcade-coastal"],
      configuredAudioTracks: { failure: "./sfx/custom-fail.ogg", launch: "./sfx/custom-launch.ogg" },
      touchActions: [
        { id: "launch", label: "发射", kind: "button", side: "left" },
        { id: "action", label: "脉冲", kind: "button", side: "right", accent: true },
      ],
      shellOptions: { renderer: mock.renderer, width: 390, height: 844, autoResize: false, registerProbe: false },
    });

    try {
      // Starting via #btn-start unlocks Web Audio exactly once
      env.doc.getElementById("btn-start")!.click();
      expect(resumeSpy).toHaveBeenCalledTimes(1);

      // Action touch trigger fires synthesized cue and exposes live telemetry
      env.containerEl.findByAttr("data-pm-action", "launch")[0]!.click();
      expect(game.getSnapshot().metrics.audioCueCount).toBe(0);
      const actionBtn = env.containerEl.findByAttr("data-pm-action", "action")[0]!;
      actionBtn.click();
      const snapAfterAction = game.getSnapshot();
      expect(snapAfterAction.metrics.audioUnlocked).toBe(true);
      expect(snapAfterAction.metrics.audioMuted).toBe(false);
      expect(snapAfterAction.metrics.audioCueCount).toBe(1);
      expect(snapAfterAction.metrics.audioOutputPeak).toBeCloseTo(0.39, 3);
      expect(snapAfterAction.metrics.audioPeakDelta).toBeCloseTo(0.39, 3);

      // Configured external track suppresses synthesized failure cue
      audioNow += 0.1;
      game.setPhase("failed", { title: "失败" });
      expect(game.getSnapshot().metrics.audioCueCount).toBe(1);

      // Restart clears audioCueCount & peak delta cleanly with zero duplicate cues
      game.restart(42, true);
      expect(game.getSnapshot().metrics.audioCueCount).toBe(0);
      expect(game.getSnapshot().metrics.audioPeakDelta).toBe(0);

      audioNow += 0.1;
      actionBtn.click();
      expect(game.getSnapshot().metrics.audioCueCount).toBe(1);

      // Success cue fires once on cleared transition (no duplicate on repeat setPhase)
      audioNow += 0.1;
      game.setPhase("cleared", { title: "过关" });
      expect(game.getSnapshot().metrics.audioCueCount).toBe(2);
      audioNow += 0.1;
      game.setPhase("cleared", { title: "过关" });
      expect(game.getSnapshot().metrics.audioCueCount).toBe(2);

      // Mute button enforces strict silence (0 peak, 0 delta, no new cues)
      const muteBtn = env.doc.getElementById("btn-mute")!;
      muteBtn.click();
      expect(game.isMuted()).toBe(true);
      expect(muteBtn.getAttribute("aria-pressed")).toBe("true");
      audioNow += 0.1;
      expect(game.triggerAudioEvent("action")).toBe(false);
      const mutedMetrics = game.getSnapshot().metrics;
      expect(mutedMetrics.audioMuted).toBe(true);
      expect(mutedMetrics.audioOutputPeak).toBe(0);
      expect(mutedMetrics.audioPeakDelta).toBe(0);
      expect(mutedMetrics.audioCueCount).toBe(2);
    } finally {
      game.dispose();
    }
    expect(closeSpy).toHaveBeenCalledTimes(1);

    // Explicit audioTelemetry suppresses starter audio automatically
    const envCustom = createMockBrowserEnv({ width: 800, height: 600 });
    const mockCustom = createMockWebGL2Renderer({ width: 800, height: 600, dpr: 1 });
    const customAudioGame = createOriginalThreeGame({
      container: envCustom.container,
      title: "Custom Audio Owner",
      artRecipe: RUNTIME_ART_RECIPE_BINDINGS["kinetic-arcade-coastal"],
      shellOptions: { renderer: mockCustom.renderer, width: 800, height: 600, autoResize: false, registerProbe: false },
      audioTelemetry: () => ({
        audioMuted: false,
        audioUnlocked: true,
        audioContextState: "running",
        audioCueCount: 9,
        audioPeakDelta: 0.5,
        audioOutputPeak: 0.4,
      }),
    });
    try {
      expect(envCustom.doc.getElementById("btn-mute")).toBeNull();
      expect(customAudioGame.getSnapshot().metrics.audioCueCount).toBe(9);
    } finally {
      customAudioGame.dispose();
    }

    // Legacy games without artRecipe keep zero starter mute/audio overhead
    const envLegacy = createMockBrowserEnv({ width: 800, height: 600 });
    const mockLegacy = createMockWebGL2Renderer({ width: 800, height: 600, dpr: 1 });
    const legacy = createOriginalThreeGame({
      container: envLegacy.container,
      title: "Legacy Original",
      shellOptions: { renderer: mockLegacy.renderer, width: 800, height: 600, autoResize: false, registerProbe: false },
    });
    try {
      expect(legacy.artRecipe).toBeNull();
      expect(envLegacy.doc.getElementById("btn-mute")).toBeNull();
      expect(legacy.getSnapshot().metrics.audioCueCount).toBeUndefined();
    } finally {
      legacy.dispose();
    }
  });

  it("hides virtual touchActions by default on desktop and narrow mouse viewports, shows on real touch/hybrid devices, and releases actions on capability drop", () => {
    // 1. Desktop 1280x720 non-touch -> hidden by default
    const desktopEnv = createMockBrowserEnv({ width: 1280, height: 720, hasTouch: false });
    const desktopMock = createMockWebGL2Renderer({ width: 1280, height: 720 });
    const desktopGame = createOriginalThreeGame({
      container: desktopEnv.container,
      title: "Desktop Racing",
      touchActions: [{ id: "boost", label: "氮气", kind: "hold", side: "right" }],
      shellOptions: { renderer: desktopMock.renderer, width: 1280, height: 720, autoResize: false, registerProbe: false },
    });
    try {
      desktopGame.start();
      const touchBar = desktopEnv.containerEl.findByAttr("data-pm-touchbar", "true")[0]!;
      expect(touchBar.hidden).toBe(true);
    } finally {
      desktopGame.dispose();
    }

    // 2. Narrow 640x480 mouse window (<=768px but hasTouch: false) -> STILL hidden!
    const narrowEnv = createMockBrowserEnv({ width: 640, height: 480, hasTouch: false, coarsePointer: false });
    const narrowMock = createMockWebGL2Renderer({ width: 640, height: 480 });
    const narrowGame = createOriginalThreeGame({
      container: narrowEnv.container,
      title: "Narrow Mouse Window",
      touchActions: [{ id: "boost", label: "氮气", kind: "hold", side: "right" }],
      shellOptions: { renderer: narrowMock.renderer, width: 640, height: 480, autoResize: false, registerProbe: false },
    });
    try {
      narrowGame.start();
      const touchBar = narrowEnv.containerEl.findByAttr("data-pm-touchbar", "true")[0]!;
      expect(touchBar.hidden).toBe(true);
    } finally {
      narrowGame.dispose();
    }

    // 3. Hybrid touchscreen desktop (1280x720, coarsePointer: true) -> shown, and capability drop releases held touch action!
    const hybridEnv = createMockBrowserEnv({ width: 1280, height: 720, hasTouch: false, coarsePointer: true });
    const hybridMock = createMockWebGL2Renderer({ width: 1280, height: 720 });
    const touchEvents: Array<[string, boolean]> = [];
    const hybridGame = createOriginalThreeGame({
      container: hybridEnv.container,
      title: "Hybrid Touch Desktop",
      touchActions: [{ id: "drift", label: "漂移", kind: "hold", side: "left" }],
      shellOptions: { renderer: hybridMock.renderer, width: 1280, height: 720, autoResize: false, registerProbe: false },
      onTouchAction: (id, active) => touchEvents.push([id, active]),
    });
    try {
      hybridGame.start();
      const touchBar = hybridEnv.containerEl.findByAttr("data-pm-touchbar", "true")[0]!;
      expect(touchBar.hidden).toBe(false);
      const driftBtn = hybridEnv.containerEl.findByAttr("data-pm-action", "drift")[0]!;
      driftBtn.dispatchEvent(Object.assign(new Event("pointerdown"), { pointerId: 9, button: 0 }));
      expect(hybridGame.isTouchActionActive("drift")).toBe(true);

      // Capability drops to fine-pointer-only -> hides touchbar and releases held action cleanly
      hybridEnv.setTouchCapability({ hasTouch: false, coarsePointer: false });
      expect(touchBar.hidden).toBe(true);
      expect(hybridGame.isTouchActionActive("drift")).toBe(false);
      expect(touchEvents).toEqual([["drift", true], ["drift", false]]);
    } finally {
      hybridGame.dispose();
    }

    // 4. Explicit touchActionsMobileOnly: false escape hatch shows touch bar on desktop
    const optOutEnv = createMockBrowserEnv({ width: 1280, height: 720, hasTouch: false });
    const optOutMock = createMockWebGL2Renderer({ width: 1280, height: 720 });
    const optOutGame = createOriginalThreeGame({
      container: optOutEnv.container,
      title: "Explicit Touch Opt-Out",
      touchActions: [{ id: "boost", label: "氮气", kind: "hold", side: "right" }],
      touchActionsMobileOnly: false,
      shellOptions: { renderer: optOutMock.renderer, width: 1280, height: 720, autoResize: false, registerProbe: false },
    });
    try {
      optOutGame.start();
      const touchBar = optOutEnv.containerEl.findByAttr("data-pm-touchbar", "true")[0]!;
      expect(touchBar.hidden).toBe(false);
    } finally {
      optOutGame.dispose();
    }
  });

  it("shows accessible error overlay on frame error, preserves error state when restart throws, and cleanly recovers on valid restart", () => {
    const env = createMockBrowserEnv({ width: 1280, height: 720, hasTouch: false });
    const { renderer } = createMockWebGL2Renderer({ width: 1280, height: 720 });
    const consoleErrorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    let shouldFailStep = true;
    let shouldFailReset = false;
    let steppedTicks = 0;

    const game = createOriginalThreeGame({
      container: env.container,
      title: "Error Recovery Race",
      shellOptions: { renderer, width: 1280, height: 720, autoResize: false, registerProbe: false },
      onReset: () => {
        if (shouldFailReset) throw new Error("reset failed");
        steppedTicks = 0;
      },
      onFixedStep: () => {
        steppedTicks += 1;
        if (shouldFailStep) throw new Error("finish line crash");
      },
    });
    try {
      game.start();
      env.advanceRaf(20); // triggers onFixedStep -> throws
      const errorOverlay = env.containerEl.findByAttr("data-pm-error", "true")[0]!;
      const errorRestartBtn = env.doc.getElementById("btn-error-restart")!;
      expect(errorOverlay.hidden).toBe(false);
      expect(errorOverlay.getAttribute("role")).toBe("alert");
      expect(errorOverlay.getAttribute("data-pm-error-code")).toBe("PM_SHELL_FRAME_ERROR");
      expect(game.getFrameError()?.code).toBe("PM_SHELL_FRAME_ERROR");
      expect(consoleErrorSpy).toHaveBeenCalledTimes(1);

      // Next frame does not keep crashing
      env.advanceRaf(20);
      expect(steppedTicks).toBe(1);
      expect(consoleErrorSpy).toHaveBeenCalledTimes(1);

      // Restart while reset still fails -> error overlay stays visible and simulation stays locked
      shouldFailReset = true;
      errorRestartBtn.click();
      expect(errorOverlay.hidden).toBe(false);
      expect(game.getFrameError()?.message).toContain("reset failed");

      // Clean restart clears error state, resets tick/seed/clock, and advances cleanly
      shouldFailReset = false;
      shouldFailStep = false;
      errorRestartBtn.click();
      expect(errorOverlay.hidden).toBe(true);
      expect(game.getFrameError()).toBeNull();
      expect(game.phase).toBe("playing");
      expect(game.tick).toBe(0);
      env.advanceRaf(35);
      expect(game.tick).toBeGreaterThanOrEqual(2);
    } finally {
      game.dispose();
      consoleErrorSpy.mockRestore();
    }
  });

  it("enforces single outcome owner between shell and outcomePresentation: 'custom' while sharing phase, focus, and reset", () => {
    const env = createMockBrowserEnv({ width: 1280, height: 720, hasTouch: false });
    const { renderer } = createMockWebGL2Renderer({ width: 1280, height: 720 });
    const customRoot = env.doc.createElement("div");
    customRoot.hidden = true;
    const customRestartBtn = env.doc.createElement("button");
    customRestartBtn.id = "custom-race-restart";
    customRoot.appendChild(customRestartBtn);
    env.containerEl.appendChild(customRoot);

    const syncCalls: string[] = [];
    const game = createOriginalThreeGame({
      container: env.container,
      title: "Custom Outcome Owner Race",
      outcomePresentation: "custom",
      customOutcome: {
        getRootElement: () => customRoot as unknown as HTMLElement,
        getRestartButton: () => customRestartBtn as unknown as HTMLElement,
        sync: ({ phase }) => {
          syncCalls.push(phase);
          customRoot.hidden = phase !== "cleared" && phase !== "failed";
        },
      },
      shellOptions: { renderer, width: 1280, height: 720, autoResize: false, registerProbe: false },
      onFixedStep: (ctx) => {
        if (ctx.tick === 2) {
          ctx.setPhase("cleared", { title: "P1 Finish", summary: "Lap 3 complete" });
        }
      },
    });
    customRestartBtn.addEventListener("click", () => {
      game.restart(undefined, true);
    });
    try {
      const shellOutcome = env.containerEl.findByAttr("data-pm-outcome-owner", "shell")[0]!;
      game.start();
      env.advanceRaf(40); // hits tick 2 -> setPhase("cleared") immediately inside fixed step!
      expect(game.phase).toBe("cleared");
      expect(shellOutcome.hidden).toBe(true); // shell outcome NEVER overlaps custom outcome
      expect(customRoot.hidden).toBe(false);
      expect(customRoot.getAttribute("data-pm-outcome-owner")).toBe("custom");
      expect(customRestartBtn.focus).toHaveBeenCalledTimes(1);
      expect(game.getOutcomeOwner().presentation).toBe("custom");

      customRestartBtn.click();
      expect(game.phase).toBe("playing");
      expect(game.tick).toBe(0);
      expect(customRoot.hidden).toBe(true);
      expect(shellOutcome.hidden).toBe(true);
      expect(syncCalls).toContain("cleared");
    } finally {
      game.dispose();
    }
  });
});
