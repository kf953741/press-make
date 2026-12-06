import { readFileSync } from "node:fs";
import * as THREE from "three";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  CLEAN_COVER_CAPTURE_EVENTS,
  createCombatJuicePack,
  createOriginalThreeGame,
  createWorldHudOverlay,
} from "./index.js";

class TestDomElement extends EventTarget {
  readonly tagName: string;
  readonly ownerDocument: TestDocument;
  id = "";
  className = "";
  hidden = false;
  textContent = "";
  clientWidth = 0;
  clientHeight = 0;
  style: Record<string, string> = {};
  parentNode: TestDomElement | null = null;
  parentElement: TestDomElement | null = null;
  readonly children: TestDomElement[] = [];
  readonly attributes = new Map<string, string>();

  constructor(tagName: string, ownerDocument: TestDocument) {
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

  appendChild<T extends TestDomElement>(child: T): T {
    if (child.parentNode) child.parentNode.removeChild(child);
    child.parentNode = this;
    child.parentElement = this;
    this.children.push(child);
    return child;
  }

  removeChild<T extends TestDomElement>(child: T): T {
    const idx = this.children.indexOf(child);
    if (idx >= 0) this.children.splice(idx, 1);
    child.parentNode = null;
    child.parentElement = null;
    return child;
  }

  findAll(predicate: (el: TestDomElement) => boolean, acc: TestDomElement[] = []): TestDomElement[] {
    if (predicate(this)) acc.push(this);
    for (const child of this.children) child.findAll(predicate, acc);
    return acc;
  }

  querySelectorAll(selector: string): TestDomElement[] {
    const m = selector.match(/^\[([^=\]]+)="([^"]*)"\]$/);
    if (!m) return [];
    const [, attr, val] = m;
    return this.findAll((el) => el.getAttribute(attr!) === val);
  }
}

class TestDocument {
  readonly head: TestDomElement;
  readonly body: TestDomElement;

  constructor() {
    this.head = new TestDomElement("head", this);
    this.body = new TestDomElement("body", this);
  }

  createElement(tag: string): TestDomElement {
    return new TestDomElement(tag, this);
  }
}

function createMockWebGL2Renderer() {
  let width = 1280;
  let height = 720;
  let pixelRatio = 1;
  let currentRt: THREE.WebGLRenderTarget | null = null;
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
  return {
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
    render: vi.fn(),
    dispose: vi.fn(),
    domElement: new EventTarget(),
  } as unknown as THREE.WebGLRenderer;
}

describe("world-hud-overlay — safe-DOM 3D healthbars, combatJuice floating text & clean-cover linkage", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("never uses innerHTML anywhere in world-hud-overlay.ts", () => {
    const src = readFileSync(new URL("./world-hud-overlay.ts", import.meta.url), "utf8");
    expect(src).not.toMatch(/\.\s*innerHTML\b/);
    expect(src).not.toMatch(/insertAdjacentHTML/);
  });

  it("releases stale tag nodes and renders delimiter and markup characters as literal text", () => {
    const doc = new TestDocument();
    const container = doc.createElement("div");
    const camera = new THREE.PerspectiveCamera(50, 16 / 9, 0.5, 200);
    camera.position.set(0, 0, 12);
    const overlay = createWorldHudOverlay(container as unknown as HTMLElement, camera);
    try {
      const root = overlay.root as unknown as TestDomElement;
      const bar = { position: [0, 0, 0] as const, hp: 10, maxHp: 10 };
      const tags = () => root.findAll((el) => el.className === "pm-whud-tag").map((el) => el.textContent);
      const markup = "<em>shield</em>";
      overlay.setHealthBar("hero", { ...bar, name: markup, level: markup, statusTags: ["a", markup] });
      overlay.update();
      expect(tags()).toEqual(["a", markup]);
      expect(root.findAll((el) => el.className === "pm-whud-name")[0]?.textContent).toBe(markup);
      expect(root.findAll((el) => el.className === "pm-whud-level")[0]?.textContent).toBe(markup);
      overlay.setHealthBar("hero", { ...bar, statusTags: [`a|warning:${markup}`] });
      overlay.update();
      expect(tags()).toEqual([`a|warning:${markup}`]);
      overlay.removeHealthBar("hero");
      expect(tags()).toEqual([]);
    } finally {
      overlay.dispose();
    }
    expect(container.children).toHaveLength(0);
    expect(doc.head.children).toHaveLength(0);
  });

  it("projects segmented healthbars with shields/tags, culls behind-camera targets, clamps edges, and consumes combatJuice floating feedback", () => {
    const doc = new TestDocument();
    const container = doc.createElement("div");
    container.clientWidth = 1280;
    container.clientHeight = 720;
    doc.body.appendChild(container);

    const camera = new THREE.PerspectiveCamera(50, 1280 / 720, 0.5, 200);
    camera.position.set(0, 10, 14);
    camera.lookAt(0, 0, 0);
    camera.updateMatrixWorld(true);

    const overlay = createWorldHudOverlay(container as unknown as HTMLElement, camera, {
      edgePaddingX: 48,
      edgePaddingY: 28,
    });

    expect(overlay.root).not.toBeNull();
    expect(overlay.root?.getAttribute("data-pm-clean-cover-hud")).toBe("true");

    // Front target, behind-camera target, and near-edge target
    overlay.syncHealthBars([
      {
        id: "hero",
        position: [0, 2.2, 0],
        hp: 800,
        maxHp: 1000,
        shield: 250,
        faction: "hero",
        level: 3,
        name: "星刃剑豪",
        statusTags: ["减速", { text: "护盾", tone: "buff" }],
        segmentStep: 250,
      },
      {
        id: "behind",
        position: [0, 1, 30], // behind camera at z=14 looking at z=0
        hp: 500,
        maxHp: 500,
        faction: "enemy",
      },
      {
        id: "edge-enemy",
        position: [13.5, 0.5, 0], // near right viewport border
        hp: 300,
        maxHp: 600,
        faction: "enemy",
      },
    ]);

    const juice = createCombatJuicePack({ seed: 7 });
    juice.triggerHit({ position: [0, 1.5, 0], damageText: "-410!", critical: true, tier: "heavy" });
    juice.triggerKill({ position: [1, 1.5, -1], label: "FIRST BLOOD" });
    juice.stepFixed(1 / 60);

    overlay.update({
      floatingFeedback: juice.getActiveFloatingFeedback(),
      dt: 1 / 60,
    });

    const stats = overlay.getStats();
    expect(stats.registeredHealthBars).toBe(3);
    expect(stats.visibleHealthBars).toBe(2); // "behind" is hidden behind camera
    expect(stats.visibleFloatingItems).toBe(2);

    const rootEl = overlay.root as unknown as TestDomElement;
    const heroBar = rootEl.findAll((el) => el.getAttribute("data-pm-bar-id") === "hero")[0]!;
    expect(heroBar.style.display).toBe("flex");
    const shieldEl = heroBar.findAll((el) => el.className === "pm-whud-shield")[0]!;
    expect(shieldEl.style.display).toBe("block");
    const ticksEl = heroBar.findAll((el) => el.className === "pm-whud-ticks")[0]!;
    expect(ticksEl.style.backgroundImage).toContain("repeating-linear-gradient");
    const tagTexts = heroBar.findAll((el) => el.className === "pm-whud-tag").map((el) => el.textContent);
    expect(tagTexts).toEqual(["减速", "护盾"]);
    const levelEl = heroBar.findAll((el) => el.className === "pm-whud-level")[0]!;
    expect(levelEl.textContent).toBe("3");

    const behindBar = rootEl.findAll((el) => el.getAttribute("data-pm-bar-id") === "behind")[0]!;
    expect(behindBar.style.display).toBe("none");

    const floatTexts = rootEl
      .findAll((el) => el.className === "pm-whud-float" && el.style.display === "block")
      .map((el) => el.textContent);
    expect(floatTexts).toEqual(["-410!", "FIRST BLOOD"]);

    // Manual clean-cover toggle hides and restores overlay cleanly
    overlay.setCleanCoverHidden(true);
    expect(overlay.isCleanCoverHidden()).toBe(true);
    expect(rootEl.style.visibility).toBe("hidden");
    expect(rootEl.style.display).toBe("none");
    overlay.setCleanCoverHidden(false);
    expect(overlay.isCleanCoverHidden()).toBe(false);
    expect(rootEl.style.visibility).toBe("");
    expect(rootEl.style.display).toBe("");

    juice.dispose();
    overlay.dispose();
    overlay.dispose();
    expect(container.children).toHaveLength(0);
    expect(doc.head.children).toHaveLength(0);
  });

  it("auto-hides and restores with createOriginalThreeGame pressmake:capture-clean-cover handshake", () => {
    const doc = new TestDocument();
    const container = doc.createElement("div");
    container.clientWidth = 1280;
    container.clientHeight = 720;
    doc.body.appendChild(container);

    const parentMessages: Array<{ data: unknown; origin: string }> = [];
    const parentWin = {
      postMessage: vi.fn((data: unknown, origin: string) => {
        parentMessages.push({ data, origin });
      }),
    };
    const winTarget = new EventTarget();
    const win = Object.assign(winTarget, {
      location: { search: "", origin: "http://127.0.0.1:4173" },
      innerWidth: 1280,
      innerHeight: 720,
      devicePixelRatio: 1,
      parent: parentWin,
      top: parentWin,
      __PRESSMAKE__: undefined as unknown,
    });

    const rafQueue: Array<() => void> = [];
    vi.stubGlobal("window", win);
    vi.stubGlobal("document", doc);
    vi.stubGlobal("requestAnimationFrame", vi.fn((cb: () => void) => {
      rafQueue.push(cb);
      return rafQueue.length;
    }));
    vi.stubGlobal("cancelAnimationFrame", vi.fn());

    let overlay: ReturnType<typeof createWorldHudOverlay> | null = null;
    let lateOverlay: ReturnType<typeof createWorldHudOverlay> | null = null;
    const game = createOriginalThreeGame({
      container: container as unknown as HTMLElement,
      title: "MOBA Clean Cover Link",
      shellOptions: { renderer: createMockWebGL2Renderer(), registerProbe: false },
      onInit(ctx) {
        overlay = createWorldHudOverlay(ctx.container, ctx.camera);
        overlay.setHealthBar("hero", { position: [0, 1, 0], hp: 100, maxHp: 100, faction: "hero" });
        overlay.update();
      },
    });

    try {
      expect(overlay).not.toBeNull();
      expect(overlay!.isCleanCoverHidden()).toBe(false);
      const root = overlay!.root as unknown as TestDomElement;
      const priorities = new Map([["visibility", "important"], ["display", ""]]);
      Object.assign(root.style, {
        visibility: "visible",
        display: "inline-flex",
        getPropertyPriority: (property: string) => priorities.get(property) ?? "",
        setProperty: (property: string, value: string, priority: string) => {
          root.style[property] = value;
          priorities.set(property, priority);
        },
      });

      // Dispatch clean-cover hide request from parent Workbench
      win.dispatchEvent(
        Object.assign(new Event("message"), {
          origin: "http://127.0.0.1:4173",
          source: parentWin,
          data: { type: CLEAN_COVER_CAPTURE_EVENTS.requestHideHud, requestId: "req-moba-1" },
        }),
      );

      expect(overlay!.isCleanCoverHidden()).toBe(true);
      expect((overlay!.root as unknown as TestDomElement).style.visibility).toBe("hidden");
      expect((overlay!.root as unknown as TestDomElement).style.display).toBe("none");
      overlay!.setCleanCoverHidden(true);
      lateOverlay = createWorldHudOverlay(container as unknown as HTMLElement, game.shell.camera);
      expect(lateOverlay.isCleanCoverHidden()).toBe(true);
      expect(lateOverlay.root?.style.display).toBe("none");

      // Flush 2 animation frames -> ready ack posted to parent
      for (let frame = 0; frame < 2; frame++) {
        const batch = rafQueue.splice(0);
        for (const cb of batch) cb();
      }
      expect(parentMessages).toEqual([
        {
          data: {
            type: CLEAN_COVER_CAPTURE_EVENTS.ackHudHidden,
            requestId: "req-moba-1",
            hudHidden: true,
          },
          origin: "http://127.0.0.1:4173",
        },
      ]);

      // Dispatch restore -> overlay automatically becomes visible again
      win.dispatchEvent(
        Object.assign(new Event("message"), {
          origin: "http://127.0.0.1:4173",
          source: parentWin,
          data: { type: CLEAN_COVER_CAPTURE_EVENTS.restoreHud, requestId: "req-moba-1" },
        }),
      );

      expect(overlay!.isCleanCoverHidden()).toBe(true);
      expect(root.style.display).toBe("none");
      expect(lateOverlay.isCleanCoverHidden()).toBe(false);
      expect(lateOverlay.root?.style.display).toBe("");
      overlay!.setCleanCoverHidden(false);
      expect(overlay!.isCleanCoverHidden()).toBe(false);
      expect(root.style.visibility).toBe("visible");
      expect(root.style.display).toBe("inline-flex");
      expect(priorities.get("visibility")).toBe("important");
      expect(priorities.get("display")).toBe("");
    } finally {
      lateOverlay?.dispose();
      overlay?.dispose();
      game.dispose();
    }
  });
});
