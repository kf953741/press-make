import * as THREE from "three";
import { afterEach, describe, expect, it, vi } from "vitest";
import { GameSnapshotSchema, StableObjectRefSchema } from "@pressmake/protocol";

const runtimeCapture = vi.hoisted(() => ({
  createdGames: [] as Array<{ dispose(): void }>,
}));

function createMockWebGL2Renderer() {
  let width = 1280;
  let height = 720;
  let pixelRatio = 1;
  let currentRt: THREE.WebGLRenderTarget | null = null;
  const domElement = Object.assign(new EventTarget(), {
    clientWidth: 1280,
    clientHeight: 720,
    width: 1280,
    height: 720,
    style: {} as Record<string, string>,
    getBoundingClientRect: () => ({ left: 0, top: 0, width: 1280, height: 720, right: 1280, bottom: 720 }),
    setAttribute: vi.fn(),
    getAttribute: vi.fn(() => null),
    removeAttribute: vi.fn(),
    focus: vi.fn(),
    blur: vi.fn(),
  });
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
    isContextLost: () => false,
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
    setSize: vi.fn((w: number, h: number) => {
      width = w;
      height = h;
    }),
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
    domElement,
  } as unknown as THREE.WebGLRenderer;
}

class MiniElement extends EventTarget {
  readonly tagName: string;
  readonly ownerDocument: MiniDocument;
  id = "";
  type = "";
  className = "";
  hidden = false;
  textContent = "";
  clientWidth = 1280;
  clientHeight = 720;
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

  getBoundingClientRect() {
    return { left: 0, top: 0, width: this.clientWidth, height: this.clientHeight, right: this.clientWidth, bottom: this.clientHeight };
  }

  closest() {
    return null;
  }

  querySelector() {
    return null;
  }

  querySelectorAll() {
    return [];
  }
}

class MiniDocument extends EventTarget {
  title = "Blank 3D Snapshot Test";
  head: MiniElement;
  body: MiniElement;
  root: MiniElement;
  visibilityState = "visible";

  constructor() {
    super();
    this.head = new MiniElement("head", this);
    this.body = new MiniElement("body", this);
    this.root = new MiniElement("div", this);
    this.root.id = "three-root";
    this.body.appendChild(this.root);
  }

  createElement(tag: string): MiniElement {
    return new MiniElement(tag, this);
  }

  getElementById(id: string): MiniElement | null {
    return id === "three-root" ? this.root : null;
  }
}

vi.mock("@pressmake/three-runtime", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@pressmake/three-runtime")>();
  return {
    ...actual,
    createOriginalThreeGame: (opts: Parameters<typeof actual.createOriginalThreeGame>[0]) => {
      const game = actual.createOriginalThreeGame({
        ...opts,
        shellOptions: {
          ...opts.shellOptions,
          renderer: createMockWebGL2Renderer(),
        },
      });
      runtimeCapture.createdGames.push(game);
      return game;
    },
  };
});

afterEach(() => {
  while (runtimeCapture.createdGames.length > 0) {
    runtimeCapture.createdGames.pop()!.dispose();
  }
  vi.unstubAllGlobals();
  vi.resetModules();
});

describe("Three.js 3D blank template __PRESSMAKE__ snapshot compliance", () => {
  it("emits strictly valid GameSnapshotSchema & StableObjectRefSchema snapshots with no illegal object keys", async () => {
    const doc = new MiniDocument();
    const fakeWindow = Object.assign(new EventTarget(), {
      parent: null as unknown,
      document: doc,
      location: new URL("http://127.0.0.1:4173/?seed=42"),
      innerWidth: 1280,
      innerHeight: 720,
      devicePixelRatio: 1,
      matchMedia: () => ({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() }),
      requestAnimationFrame: vi.fn(() => 1),
      cancelAnimationFrame: vi.fn(),
      setTimeout,
      clearTimeout,
      setInterval,
      clearInterval,
    }) as unknown as Window & {
      __PRESSMAKE__?: {
        getSnapshot(): Record<string, unknown>;
        reset(seed?: number): void;
      };
    };
    fakeWindow.parent = fakeWindow;
    vi.stubGlobal("window", fakeWindow);
    vi.stubGlobal("document", doc);
    vi.stubGlobal("Element", MiniElement);
    vi.stubGlobal("requestAnimationFrame", fakeWindow.requestAnimationFrame);
    vi.stubGlobal("cancelAnimationFrame", fakeWindow.cancelAnimationFrame);

    await import("../templates/blank/src/main.js");

    expect(fakeWindow.__PRESSMAKE__).toBeDefined();
    const snap = fakeWindow.__PRESSMAKE__!.getSnapshot();
    const parsed = GameSnapshotSchema.safeParse(snap);
    expect(parsed.success, JSON.stringify(parsed)).toBe(true);

    const objects = snap.objects as Array<Record<string, unknown>>;
    expect(objects.length).toBeGreaterThan(0);
    for (const obj of objects) {
      const objParsed = StableObjectRefSchema.safeParse(obj);
      expect(objParsed.success, JSON.stringify({ obj, objParsed })).toBe(true);
      expect("worldPos" in obj).toBe(false);
      expect("props" in obj).toBe(false);
    }

    fakeWindow.__PRESSMAKE__!.reset(42);
    const resetSnap = fakeWindow.__PRESSMAKE__!.getSnapshot();
    expect(GameSnapshotSchema.safeParse(resetSnap).success).toBe(true);
  });
});
