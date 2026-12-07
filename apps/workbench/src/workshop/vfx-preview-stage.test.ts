import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  VFX_RECIPE_LIMITS,
  type VfxRecipeDocument,
} from "@pressmake/protocol";
import {
  WORKSHOP_AUDIO_PAUSE_EVENT,
  buildVfxComposerDraftPrompt,
  createVfxPreviewStageController,
  isSafeVfxRecipePath,
  parseAndValidateVfxRecipeFile,
  parseDeclaredVfxCueManifest,
  type VfxWebGlBundleApi,
} from "./vfx-preview-stage.js";
import { createAudioWaveformStageController } from "./audio-waveform-stage.js";
import {
  allocateFreshAudioOperationId,
  createMediaTasksAndAiGenController,
  rememberAudioRegenMeta,
} from "./media-tasks-and-ai-gen.js";
import type { AssetsWorkshopContext, AssetsWorkshopLocalState, AudioStageItem } from "./types.js";
import type { StudioProjectSnapshot } from "../types.js";

// ---------------------------------------------------------------------------
// Minimal Fake DOM for deterministic Node/Vitest execution
// ---------------------------------------------------------------------------

class FakeClassList {
  private readonly set = new Set<string>();
  add(...names: string[]): void {
    for (const n of names) if (n) this.set.add(n);
  }
  remove(...names: string[]): void {
    for (const n of names) this.set.delete(n);
  }
  contains(name: string): boolean {
    return this.set.has(name);
  }
  toggle(name: string, force?: boolean): boolean {
    if (force === undefined) {
      if (this.set.has(name)) {
        this.set.delete(name);
        return false;
      }
      this.set.add(name);
      return true;
    }
    if (force) this.set.add(name);
    else this.set.delete(name);
    return force;
  }
}

class FakeElement {
  tagName: string;
  id = "";
  className = "";
  classList = new FakeClassList();
  dataset: Record<string, string> = {};
  style: Record<string, string> = {};
  textContent = "";
  title = "";
  value = "";
  type = "";
  disabled = false;
  checked = false;
  min = "0.5";
  max = "30";
  width = 640;
  height = 360;
  src = "";
  paused = true;
  currentTime = 0;
  children: FakeElement[] = [];
  attrs = new Map<string, string>();
  listeners = new Map<string, Set<(ev: unknown) => void>>();
  innerHTMLCalls = 0;
  private _innerHTML = "";

  constructor(tag: string) {
    this.tagName = tag.toUpperCase();
  }

  get innerHTML(): string {
    return this._innerHTML;
  }

  set innerHTML(v: string) {
    this.innerHTMLCalls++;
    this._innerHTML = v;
    if (v === "") this.children = [];
  }

  setAttribute(name: string, val: string): void {
    this.attrs.set(name, String(val));
  }

  getAttribute(name: string): string | null {
    return this.attrs.get(name) ?? null;
  }

  removeAttribute(name: string): void {
    this.attrs.delete(name);
  }

  appendChild(child: FakeElement): FakeElement {
    this.children.push(child);
    return child;
  }

  append(...nodes: FakeElement[]): void {
    this.children.push(...nodes);
  }

  replaceChildren(...nodes: FakeElement[]): void {
    this.children = [...nodes];
  }

  addEventListener(type: string, fn: (ev: unknown) => void): void {
    let bucket = this.listeners.get(type);
    if (!bucket) {
      bucket = new Set();
      this.listeners.set(type, bucket);
    }
    bucket.add(fn);
  }

  removeEventListener(type: string, fn: (ev: unknown) => void): void {
    this.listeners.get(type)?.delete(fn);
  }

  dispatchEvent(ev: { type: string; preventDefault?: () => void }): boolean {
    const bucket = this.listeners.get(ev.type);
    if (bucket) {
      for (const fn of [...bucket]) fn(ev);
    }
    return true;
  }

  click(): void {
    if (this.disabled) return;
    this.dispatchEvent({ type: "click" });
  }

  focus(): void {}
  pause(): void {
    this.paused = true;
  }
  load(): void {}
  getBoundingClientRect() {
    return { left: 0, top: 0, width: this.width, height: this.height, right: this.width, bottom: this.height };
  }

  getContext(): Record<string, unknown> {
    return {
      fillStyle: "",
      strokeStyle: "",
      lineWidth: 1,
      save() {},
      restore() {},
      scale() {},
      clearRect() {},
      fillRect() {},
      strokeRect() {},
      beginPath() {},
      rect() {},
      fill() {},
    };
  }

  querySelectorAll(selector: string): FakeElement[] {
    const results: FakeElement[] = [];
    const visit = (node: FakeElement) => {
      for (const child of node.children) {
        if (selector === "[data-assets-cat]" && "assetsCat" in child.dataset) {
          results.push(child);
        } else if (selector === "[data-audio-mode]" && "audioMode" in child.dataset) {
          results.push(child);
        } else if (selector === ".icon-play" && child.classList.contains("icon-play")) {
          results.push(child);
        } else if (selector === ".icon-pause" && child.classList.contains("icon-pause")) {
          results.push(child);
        }
        visit(child);
      }
    };
    visit(this);
    return results;
  }

  querySelector(selector: string): FakeElement | null {
    return this.querySelectorAll(selector)[0] ?? null;
  }

  get valueAsNumber(): number {
    return Number(this.value);
  }
}

function makeValidVfxRecipe(overrides: Partial<Record<string, unknown>> = {}): Record<string, unknown> {
  return {
    schemaVersion: 1,
    id: "azure-dragon-slash",
    name: "青龙水墨斩",
    surfaceMode: "daylight",
    durationSec: 1.2,
    palette: ["#081c4f", "#0369a1", "#06b6d4"],
    layers: [
      {
        type: "mesh",
        name: "Shock ring",
        prim: "ring",
        inner: 0.68,
        start: 0.04,
        dur: 1.1,
        size: [3.2, 1, 3.2],
        grad: ["#071840", "#0e7490", "#22d3ee"],
        intensity: 1.6,
      },
    ],
    ...overrides,
  };
}

function makeSnapshot(overrides: Partial<StudioProjectSnapshot> = {}): StudioProjectSnapshot {
  return {
    project: {
      projectId: "proj-vfx-1",
      name: "Test Arena",
      engineId: "three-3d",
      skeletonId: "voxel-arena",
      createdAt: "2026-12-08T00:00:00.000Z",
      updatedAt: "2026-12-08T00:00:00.000Z",
    },
    projectSessionId: "sess-vfx-1",
    workspaceDir: "/tmp/proj-vfx-1",
    pointers: {
      previewRev: 3,
      publishedRev: null,
      casVersion: 7,
    },
    revisions: [
      {
        revision: 3,
        parentRevision: 2,
        createdAt: "2026-12-08T00:00:00.000Z",
        summary: "v3",
        artifactDigestHex: "a".repeat(64),
        artifactDigestLabel: "aaaa1111",
        sourceRev: "src-3",
      },
    ],
    config: null,
    assetsManifest: { schemaVersion: 1, slots: [] },
    constraints: null,
    artDirection: null,
    activeTurn: null,
    busyByOtherProcess: false,
    needsRepair: false,
    syncState: {
      syncedCasVersion: 7,
      pendingSyncSourceRev: null,
    },
    ...overrides,
  } as unknown as StudioProjectSnapshot;
}

function createFakeThreeBundle() {
  const counts = {
    rendererDisposes: 0,
    renderListDisposes: 0,
    managerDisposes: 0,
    textureDisposes: 0,
    geometryDisposes: 0,
    materialDisposes: 0,
    renders: 0,
    spawns: 0,
    updates: [] as number[],
    createdRenderers: 0,
    lastSurfaceMode: "" as string,
  };

  const makeDisposable = (kind: "tex" | "geo" | "mat") => ({
    dispose: vi.fn(() => {
      if (kind === "tex") counts.textureDisposes++;
      if (kind === "geo") counts.geometryDisposes++;
      if (kind === "mat") counts.materialDisposes++;
    }),
  });

  const bundle: VfxWebGlBundleApi = {
    THREE: {
      SRGBColorSpace: "srgb",
      RepeatWrapping: 1000,
      DoubleSide: 2,
      Color: class {
        value: string;
        constructor(v: string) {
          this.value = v;
        }
        set(v: string) {
          this.value = v;
        }
      },
      Scene: class {
        background: unknown = null;
        children: unknown[] = [];
        add(obj: unknown) {
          this.children.push(obj);
        }
      },
      PerspectiveCamera: class {
        aspect: number;
        position = { set: vi.fn() };
        constructor(_fov: number, aspect: number) {
          this.aspect = aspect;
        }
        lookAt = vi.fn();
        updateProjectionMatrix = vi.fn();
      },
      CanvasTexture: class {
        colorSpace = "";
        wrapS = 0;
        wrapT = 0;
        needsUpdate = false;
        repeat = { set: vi.fn() };
        dispose = makeDisposable("tex").dispose;
      },
      PlaneGeometry: class {
        dispose = makeDisposable("geo").dispose;
      },
      RingGeometry: class {
        dispose = makeDisposable("geo").dispose;
      },
      MeshBasicMaterial: class {
        map: unknown = null;
        opacity = 1;
        needsUpdate = false;
        color = { set: vi.fn() };
        dispose = makeDisposable("mat").dispose;
        constructor(opts?: { map?: unknown; opacity?: number }) {
          if (opts?.map) this.map = opts.map;
          if (opts?.opacity !== undefined) this.opacity = opts.opacity;
        }
      },
      Mesh: class {
        rotation = { x: 0, y: 0, z: 0 };
        position = { x: 0, y: 0, z: 0 };
      },
      WebGLRenderer: class {
        outputColorSpace = "";
        renderLists = {
          dispose: vi.fn(() => {
            counts.renderListDisposes++;
          }),
        };
        constructor() {
          counts.createdRenderers++;
        }
        setPixelRatio = vi.fn();
        setSize = vi.fn();
        render = vi.fn(() => {
          counts.renders++;
        });
        dispose = vi.fn(() => {
          counts.rendererDisposes++;
        });
      },
    } as unknown as VfxWebGlBundleApi["THREE"],
    createVfxLabManager: vi.fn((_scene, opts) => {
      counts.lastSurfaceMode = opts?.surfaceMode ?? "daylight";
      let active = false;
      let dur = 1.0;
      return {
        root: {} as never,
        registerRecipe: vi.fn((doc: VfxRecipeDocument) => {
          dur = doc.durationSec ?? 1.0;
          return { id: doc.id } as never;
        }),
        registerRecipes: vi.fn(() => []),
        hasRecipe: vi.fn(() => true),
        listRecipes: vi.fn(() => []),
        unregisterRecipe: vi.fn(() => true),
        spawn: vi.fn(() => {
          counts.spawns++;
          active = true;
          return {
            id: counts.spawns,
            presetId: "azure-dragon-slash",
            root: {} as never,
            duration: dur,
            loop: false,
            isActive: () => active,
            setPosition: vi.fn(),
            setRotationY: vi.fn(),
            setScale: vi.fn(),
            stop: vi.fn(() => {
              active = false;
            }),
          };
        }),
        spawnCustom: vi.fn(),
        update: vi.fn((t: number) => {
          counts.updates.push(t);
          if (t >= dur) active = false;
        }),
        warmup: vi.fn(),
        reset: vi.fn(() => {
          active = false;
        }),
        getActiveCount: vi.fn(() => (active ? 1 : 0)),
        getStats: vi.fn(),
        dispose: vi.fn(() => {
          active = false;
          counts.managerDisposes++;
        }),
      } as never;
    }),
  };

  return { bundle, counts };
}

function setupVfxDom() {
  const nodes = new Map<string, FakeElement>();
  const reg = (tag: string, id: string) => {
    const el = new FakeElement(tag);
    el.id = id;
    nodes.set(id, el);
    return el;
  };

  const viewAssets = reg("div", "view-assets");
  const catPills = reg("div", "assets-cat-pills");
  const visualPill = new FakeElement("button");
  visualPill.dataset.assetsCat = "visual";
  visualPill.classList.add("active");
  const audioPill = new FakeElement("button");
  audioPill.dataset.assetsCat = "audio";
  const vfxPill = reg("button", "btn-assets-cat-vfx");
  vfxPill.dataset.assetsBrotherCat = "vfx";
  catPills.append(visualPill, audioPill, vfxPill);

  const shell = reg("div", "vfx-workshop-shell");
  shell.classList.add("hidden");
  reg("button", "btn-vfx-refresh");
  reg("div", "vfx-shelf-list");
  reg("span", "vfx-shelf-count");
  reg("strong", "vfx-stage-title");
  reg("span", "vfx-stage-meta");
  const cueSelect = reg("select", "vfx-cue-select");
  cueSelect.classList.add("hidden");
  reg("button", "btn-vfx-bg-toggle");
  reg("button", "btn-vfx-play");
  reg("button", "btn-vfx-adopt");
  reg("div", "vfx-viewport-wrap");
  const canvas = reg("canvas", "vfx-preview-canvas");
  canvas.classList.add("hidden");
  reg("div", "vfx-viewport-empty");
  reg("strong", "vfx-empty-title");
  reg("span", "vfx-empty-sub");
  const statusPill = reg("div", "vfx-stage-status");
  statusPill.classList.add("hidden");

  // Audio waveform DOM nodes
  const appWindow = reg("div", "appWindow");
  appWindow.dataset.theme = "dark";
  reg("div", "audio-waveform-canvas-wrap");
  const waveCanvas = reg("canvas", "audio-waveform-canvas");
  waveCanvas.classList.add("hidden");
  const playBtn = reg("button", "btn-audio-wave-play");
  const iconPlay = new FakeElement("svg");
  iconPlay.classList.add("icon-play");
  const iconPause = new FakeElement("svg");
  iconPause.classList.add("icon-pause");
  iconPause.classList.add("hidden");
  playBtn.append(iconPlay, iconPause);
  reg("button", "btn-audio-wave-loop");
  reg("button", "btn-audio-wave-regen");
  reg("span", "audio-wave-time");
  reg("button", "btn-audio-stage-to-chat");
  reg("strong", "audio-stage-title");
  reg("div", "audio-stage-meta");
  reg("div", "audio-waveform-empty");
  reg("strong", "audio-waveform-empty-title");
  reg("span", "audio-waveform-empty-sub");
  const fallbackWrap = reg("div", "audio-waveform-fallback");
  fallbackWrap.classList.add("hidden");
  reg("audio", "audio-stage-fallback-audio");
  const regenBar = reg("div", "audio-regen-candidate-bar");
  regenBar.classList.add("hidden");
  reg("span", "audio-regen-candidate-title");
  reg("span", "audio-regen-candidate-meta");
  reg("button", "btn-audio-regen-audition");
  reg("button", "btn-audio-regen-adopt");
  reg("button", "btn-audio-regen-dismiss");
  reg("div", "audio-studio-shelf-list");
  reg("span", "audio-studio-shelf-count");
  reg("button", "btn-audio-studio-new");
  reg("div", "ai-audio-task-strip");
  reg("div", "studio3d-task-strip");

  const windowListeners = new Map<string, Set<(ev: unknown) => void>>();
  const fakeDoc = {
    getElementById: (id: string) => nodes.get(id) ?? null,
    createElement: (tag: string) => new FakeElement(tag),
    createElementNS: (_ns: string, tag: string) => new FakeElement(tag),
    head: new FakeElement("head"),
  };
  const fakeWindow = {
    devicePixelRatio: 1,
    localStorage: {
      map: new Map<string, string>(),
      getItem(k: string) { return this.map.get(k) ?? null; },
      setItem(k: string, v: string) { this.map.set(k, v); },
      removeItem(k: string) { this.map.delete(k); },
    },
    addEventListener(type: string, fn: (ev: unknown) => void) {
      let bucket = windowListeners.get(type);
      if (!bucket) {
        bucket = new Set();
        windowListeners.set(type, bucket);
      }
      bucket.add(fn);
    },
    removeEventListener(type: string, fn: (ev: unknown) => void) {
      windowListeners.get(type)?.delete(fn);
    },
    dispatchEvent(ev: { type: string }) {
      const bucket = windowListeners.get(ev.type);
      if (bucket) {
        for (const fn of [...bucket]) fn(ev);
      }
      return true;
    },
  };

  vi.stubGlobal("document", fakeDoc);
  vi.stubGlobal("window", fakeWindow);

  let resizeObserverDisconnects = 0;
  let activeResizeObservers = 0;
  class FakeResizeObserver {
    observe = vi.fn(() => {
      activeResizeObservers++;
    });
    disconnect = vi.fn(() => {
      if (activeResizeObservers > 0) activeResizeObservers--;
      resizeObserverDisconnects++;
    });
  }
  vi.stubGlobal("ResizeObserver", FakeResizeObserver);

  return {
    nodes,
    viewAssets,
    catPills,
    visualPill,
    vfxPill,
    shell,
    canvas,
    windowListeners,
    getResizeStats: () => ({ activeResizeObservers, resizeObserverDisconnects }),
  };
}

describe("Batch 1A VFX Live Preview & Audio Regenerate", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  // =========================================================================
  // RED-TEAM #3: Malformed / hostile .vfx.json preview
  // =========================================================================
  describe("Red-Team #3: malformed / hostile .vfx.json recipes", () => {
    it("rejects traversal paths, oversized payloads, invalid schema, prototype pollution, and huge layer counts safely", () => {
      expect(isSafeVfxRecipePath("../escape.vfx.json")).toBe(false);
      expect(isSafeVfxRecipePath("src/vfx/../../evil.vfx.json")).toBe(false);
      expect(isSafeVfxRecipePath("src/vfx/.hidden.vfx.json")).toBe(false);
      expect(isSafeVfxRecipePath("src/vfx/script.js")).toBe(false);
      expect(isSafeVfxRecipePath("src/vfx/valid-slash.vfx.json")).toBe(true);

      // Malformed JSON syntax
      const badJson = parseAndValidateVfxRecipeFile({
        relPath: "src/vfx/broken.vfx.json",
        content: "{ not valid json",
        bytes: 16,
        sha256Hex: "1".repeat(64),
      });
      expect(badJson.valid).toBe(false);

      // Oversized payload > maxJsonBytes
      const huge = parseAndValidateVfxRecipeFile({
        relPath: "src/vfx/huge.vfx.json",
        content: JSON.stringify(makeValidVfxRecipe({ name: "x".repeat(VFX_RECIPE_LIMITS.maxJsonBytes + 100) })),
        bytes: VFX_RECIPE_LIMITS.maxJsonBytes + 500,
        sha256Hex: "2".repeat(64),
      });
      expect(huge.valid).toBe(false);

      // Prototype pollution key
      const proto = parseAndValidateVfxRecipeFile({
        relPath: "src/vfx/proto.vfx.json",
        content: '{"schemaVersion":1,"id":"proto","name":"Proto","__proto__":{"polluted":true},"layers":[{"type":"mesh"}]}',
        bytes: 110,
        sha256Hex: "3".repeat(64),
      });
      expect(proto.valid).toBe(false);

      // Huge layer count > maxLayers (12)
      const tooManyLayers = parseAndValidateVfxRecipeFile({
        relPath: "src/vfx/bomb.vfx.json",
        content: JSON.stringify(
          makeValidVfxRecipe({
            id: "layer-bomb",
            layers: Array.from({ length: VFX_RECIPE_LIMITS.maxLayers + 10 }, (_, i) => ({
              type: "mesh",
              name: `L${i}`,
              prim: "ring",
            })),
          }),
        ),
        bytes: 2048,
        sha256Hex: "4".repeat(64),
      });
      expect(tooManyLayers.valid).toBe(false);
    });

    it("renders XSS-injected recipe title strictly via textContent and never allocates WebGL for invalid recipes", async () => {
      const env = setupVfxDom();
      const { bundle, counts } = createFakeThreeBundle();
      const xssName = `<img src=x onerror="alert(1)"> & <script>evil()</script>`;

      const snap = makeSnapshot();
      const ctrl = createVfxPreviewStageController({
        desktop: {
          listWorkspaceFiles: vi.fn(async () => [
            { path: "src/vfx/bad-bomb.vfx.json", bytes: 512, kind: "json" as const, editable: true },
            { path: "src/vfx/xss-title.vfx.json", bytes: 512, kind: "json" as const, editable: true },
          ]),
          readWorkspaceFile: vi.fn(async ({ relPath }) => {
            if (relPath === "src/vfx/bad-bomb.vfx.json") {
              return {
                path: relPath,
                content: JSON.stringify({ schemaVersion: 2, id: "bad", name: "<script>boom()</script>", layers: [] }),
                bytes: 100,
                sha256Hex: "a".repeat(64),
              };
            }
            return {
              path: relPath,
              content: JSON.stringify(makeValidVfxRecipe({ id: "xss-title", name: xssName })),
              bytes: 320,
              sha256Hex: "b".repeat(64),
            };
          }),
          submitManualFileEdit: vi.fn(),
        },
        getSnapshot: () => snap,
        isProjectSwitching: () => false,
        isAnyWriteRunning: () => false,
        isSyncPendingSnapshot: () => false,
        isInAbCompare: () => false,
        isCurrentWorkspaceRevision: () => true,
        onPauseSiblingStudios: vi.fn(),
        onResumeSiblingStudios: vi.fn(),
        onInsertComposerDraft: vi.fn(),
        showToast: vi.fn(),
        loadBundle: async () => bundle,
      });

      ctrl.setWorkshopTabActive(true);
      ctrl.openPanel();
      await ctrl.refreshRecipes();

      // Selecting the invalid recipe must tear down / never leak a WebGL renderer and never throw.
      await ctrl.selectRecipe("src/vfx/bad-bomb.vfx.json");
      expect(ctrl.getDebugState().hasRenderer).toBe(false);
      expect(await ctrl.playSelectedOnce()).toBe(false);
      expect(env.nodes.get("vfx-empty-title")?.textContent).toContain("未就绪");

      // Selecting the valid recipe with XSS payload in `name` uses textContent only (0 innerHTML writes).
      await ctrl.selectRecipe("src/vfx/xss-title.vfx.json");
      const titleNode = env.nodes.get("vfx-stage-title")!;
      expect(titleNode.innerHTMLCalls).toBe(0);
      expect(titleNode.textContent).toContain("<img");
      expect(env.nodes.get("vfx-shelf-list")?.innerHTMLCalls).toBe(0);
      expect(counts.createdRenderers).toBeGreaterThanOrEqual(1);

      ctrl.dispose();
    });
  });

  // =========================================================================
  // RED-TEAM #4: GPU & Audio lifecycle cleanup (0 dangling RAFs / listeners)
  // =========================================================================
  describe("Red-Team #4: GPU & Audio lifecycle cleanup", () => {
    it("disposes renderer, VFX manager, textures, geometries, materials, RAF, and listeners on panel close, tab leave, project switch, and webglcontextlost", async () => {
      const env = setupVfxDom();
      const { bundle, counts } = createFakeThreeBundle();
      const rafCallbacks = new Map<number, FrameRequestCallback>();
      let nextRafId = 1;
      let simClockMs = 1000;

      const requestAnimationFrameFn = vi.fn((cb: FrameRequestCallback) => {
        const id = nextRafId++;
        rafCallbacks.set(id, cb);
        return id;
      });
      const cancelAnimationFrameFn = vi.fn((id: number) => {
        rafCallbacks.delete(id);
      });

      const snap = makeSnapshot();
      const ctrl = createVfxPreviewStageController({
        desktop: {
          listWorkspaceFiles: vi.fn(async () => [
            { path: "src/vfx/azure-dragon-slash.vfx.json", bytes: 400, kind: "json" as const, editable: true },
          ]),
          readWorkspaceFile: vi.fn(async ({ relPath }) => ({
            path: relPath,
            content: JSON.stringify(makeValidVfxRecipe()),
            bytes: 400,
            sha256Hex: "c".repeat(64),
          })),
          submitManualFileEdit: vi.fn(),
        },
        getSnapshot: () => snap,
        isProjectSwitching: () => false,
        isAnyWriteRunning: () => false,
        isSyncPendingSnapshot: () => false,
        isInAbCompare: () => false,
        isCurrentWorkspaceRevision: () => true,
        onPauseSiblingStudios: vi.fn(),
        onResumeSiblingStudios: vi.fn(),
        onInsertComposerDraft: vi.fn(),
        showToast: vi.fn(),
        loadBundle: async () => bundle,
        requestAnimationFrameFn,
        cancelAnimationFrameFn,
        nowFn: () => simClockMs,
      });

      ctrl.bindEvents();
      ctrl.setWorkshopTabActive(true);
      ctrl.openPanel();
      await ctrl.refreshRecipes();

      // Default is click-to-play-once: NO continuous RAF loop on initial select
      expect(ctrl.getDebugState().hasRenderer).toBe(true);
      expect(ctrl.getDebugState().hasActiveRaf).toBe(false);
      expect(rafCallbacks.size).toBe(0);

      // Play once starts RAF; toggle daylight/night disposes old texture & manager
      expect(await ctrl.playSelectedOnce()).toBe(true);
      expect(ctrl.getDebugState().hasActiveRaf).toBe(true);
      expect(rafCallbacks.size).toBe(1);

      await ctrl.toggleSurfaceMode();
      expect(ctrl.getDebugState().surfaceMode).toBe("dark");
      expect(counts.managerDisposes).toBeGreaterThanOrEqual(1);
      expect(counts.textureDisposes).toBeGreaterThanOrEqual(1);
      expect(rafCallbacks.size).toBe(0);

      // 1) Panel close -> full GPU teardown & 0 dangling RAFs / listeners
      expect(await ctrl.playSelectedOnce()).toBe(true);
      expect(rafCallbacks.size).toBe(1);
      ctrl.closePanel();
      expect(ctrl.getDebugState().hasRenderer).toBe(false);
      expect(ctrl.getDebugState().hasActiveRaf).toBe(false);
      expect(rafCallbacks.size).toBe(0);
      expect(env.canvas.listeners.get("webglcontextlost")?.size ?? 0).toBe(0);
      expect(env.getResizeStats().activeResizeObservers).toBe(0);
      expect(counts.rendererDisposes).toBe(1);

      // 2) Tab leave -> full GPU teardown & dispatches audio pause event
      const audioPauseSpy = vi.fn();
      window.addEventListener(WORKSHOP_AUDIO_PAUSE_EVENT, audioPauseSpy);
      ctrl.openPanel();
      await ctrl.refreshRecipes();
      expect(await ctrl.playSelectedOnce()).toBe(true);
      ctrl.setWorkshopTabActive(false);
      expect(ctrl.getDebugState().hasRenderer).toBe(false);
      expect(rafCallbacks.size).toBe(0);
      expect(counts.rendererDisposes).toBe(2);
      expect(audioPauseSpy).toHaveBeenCalled();

      // 3) webglcontextlost -> preventDefault + immediate teardown + 0 dangling RAFs
      ctrl.setWorkshopTabActive(true);
      await ctrl.refreshRecipes();
      expect(await ctrl.playSelectedOnce()).toBe(true);
      const preventDefault = vi.fn();
      env.canvas.dispatchEvent({ type: "webglcontextlost", preventDefault });
      expect(preventDefault).toHaveBeenCalledTimes(1);
      expect(ctrl.getDebugState().hasRenderer).toBe(false);
      expect(rafCallbacks.size).toBe(0);
      expect(counts.rendererDisposes).toBe(3);

      // 4) Project switch -> full reset & teardown
      expect(await ctrl.playSelectedOnce()).toBe(true);
      ctrl.handleProjectReset();
      expect(ctrl.getDebugState().isOpen).toBe(false);
      expect(ctrl.getDebugState().hasRenderer).toBe(false);
      expect(ctrl.getDebugState().recipeCount).toBe(0);
      expect(rafCallbacks.size).toBe(0);
      expect(counts.rendererDisposes).toBe(4);
      expect(counts.geometryDisposes).toBeGreaterThanOrEqual(8);
      expect(counts.materialDisposes).toBeGreaterThanOrEqual(8);

      // 5) Play-once auto-stops RAF when duration completes
      ctrl.openPanel();
      await ctrl.refreshRecipes();
      expect(await ctrl.playSelectedOnce()).toBe(true);
      for (let step = 0; step < 30 && rafCallbacks.size > 0; step++) {
        simClockMs += 50;
        const [id, cb] = [...rafCallbacks.entries()][0]!;
        rafCallbacks.delete(id);
        cb(simClockMs);
      }
      expect(ctrl.getDebugState().playing).toBe(false);
      expect(rafCallbacks.size).toBe(0);

      ctrl.dispose();
    });

    it("supports honest VFX adoption: composer draft when no cues declared, atomic replace when declared cues exist", async () => {
      setupVfxDom();
      const { bundle } = createFakeThreeBundle();
      const insertDraft = vi.fn();
      const submitEdit = vi.fn(async () => ({ committed: true }));
      const snap = makeSnapshot();

      // Case A: no src/vfx/cues.json -> "用于当前游戏" composer draft
      const ctrlDraft = createVfxPreviewStageController({
        desktop: {
          listWorkspaceFiles: vi.fn(async () => [
            { path: "src/vfx/azure-dragon-slash.vfx.json", bytes: 320, kind: "json" as const, editable: true },
          ]),
          readWorkspaceFile: vi.fn(async ({ relPath }) => ({
            path: relPath,
            content: JSON.stringify(makeValidVfxRecipe()),
            bytes: 320,
            sha256Hex: "d".repeat(64),
          })),
          submitManualFileEdit: submitEdit as never,
        },
        getSnapshot: () => snap,
        isProjectSwitching: () => false,
        isAnyWriteRunning: () => false,
        isSyncPendingSnapshot: () => false,
        isInAbCompare: () => false,
        isCurrentWorkspaceRevision: () => true,
        onPauseSiblingStudios: vi.fn(),
        onResumeSiblingStudios: vi.fn(),
        onInsertComposerDraft: insertDraft,
        showToast: vi.fn(),
        loadBundle: async () => bundle,
      });

      ctrlDraft.setWorkshopTabActive(true);
      ctrlDraft.openPanel();
      await ctrlDraft.refreshRecipes();
      expect(await ctrlDraft.adoptOrDraftSelected()).toBe(true);
      expect(insertDraft).toHaveBeenCalledTimes(1);
      expect(insertDraft.mock.calls[0]![0]).toContain("src/vfx/azure-dragon-slash.vfx.json");
      expect(submitEdit).not.toHaveBeenCalled();
      ctrlDraft.dispose();

      // Case B: valid src/vfx/cues.json + existing consumer -> atomic cue replacement
      const cueManifest = {
        schemaVersion: 1,
        cues: [
          {
            cueId: "hero_slash",
            label: "主角斩击",
            recipePath: "src/vfx/old-slash.vfx.json",
            consumedBy: "src/game.ts",
          },
        ],
      };
      const parsedManifest = parseDeclaredVfxCueManifest({
        manifestPath: "src/vfx/cues.json",
        content: JSON.stringify(cueManifest),
        sha256Hex: "e".repeat(64),
        workspacePaths: new Set(["src/game.ts", "src/vfx/cues.json", "src/vfx/azure-dragon-slash.vfx.json"]),
      });
      expect(parsedManifest?.cues).toHaveLength(1);

      const ctrlAtomic = createVfxPreviewStageController({
        desktop: {
          listWorkspaceFiles: vi.fn(async () => [
            { path: "src/game.ts", bytes: 1000, kind: "code" as const, editable: true },
            { path: "src/vfx/cues.json", bytes: 200, kind: "json" as const, editable: true },
            { path: "src/vfx/azure-dragon-slash.vfx.json", bytes: 320, kind: "json" as const, editable: true },
          ]),
          readWorkspaceFile: vi.fn(async ({ relPath }) => {
            if (relPath === "src/vfx/cues.json") {
              return { path: relPath, content: JSON.stringify(cueManifest), bytes: 200, sha256Hex: "e".repeat(64) };
            }
            return { path: relPath, content: JSON.stringify(makeValidVfxRecipe()), bytes: 320, sha256Hex: "d".repeat(64) };
          }),
          submitManualFileEdit: submitEdit as never,
        },
        getSnapshot: () => snap,
        isProjectSwitching: () => false,
        isAnyWriteRunning: () => false,
        isSyncPendingSnapshot: () => false,
        isInAbCompare: () => false,
        isCurrentWorkspaceRevision: () => true,
        onPauseSiblingStudios: vi.fn(),
        onResumeSiblingStudios: vi.fn(),
        onInsertComposerDraft: insertDraft,
        showToast: vi.fn(),
        loadBundle: async () => bundle,
      });
      ctrlAtomic.setWorkshopTabActive(true);
      ctrlAtomic.openPanel();
      await ctrlAtomic.refreshRecipes();
      expect(ctrlAtomic.getDebugState().declaredCueCount).toBe(1);
      expect(await ctrlAtomic.adoptOrDraftSelected()).toBe(true);
      expect(submitEdit).toHaveBeenCalledTimes(1);
      expect((submitEdit.mock.calls[0] as unknown[])[0]).toMatchObject({
        expectedRevision: 3,
        expectedCasVersion: 7,
        edits: [
          expect.objectContaining({
            path: "src/vfx/cues.json",
            expectedSha256Hex: "e".repeat(64),
          }),
        ],
      });
      ctrlAtomic.dispose();

      // Verify helper format
      const validated = parseAndValidateVfxRecipeFile({
        relPath: "src/vfx/azure-dragon-slash.vfx.json",
        content: JSON.stringify(makeValidVfxRecipe()),
        bytes: 320,
        sha256Hex: "d".repeat(64),
      });
      expect(validated.valid).toBe(true);
      if (validated.valid) {
        expect(buildVfxComposerDraftPrompt(validated)).toContain("azure-dragon-slash");
      }
    });
  });

  // =========================================================================
  // RED-TEAM #5: Audio regenerate idempotency & non-destructive preserve
  // =========================================================================
  describe("Red-Team #5: audio regenerate idempotency & non-destructive preserve", () => {
    it("allocateFreshAudioOperationId guarantees a brand-new ID distinct from previousOperationId even under UUID collision", () => {
      let calls = 0;
      const collidingGenerator = () => {
        calls++;
        return calls <= 2 ? "op-prior-123" : "op-fresh-456";
      };
      const fresh = allocateFreshAudioOperationId("op-prior-123", collidingGenerator);
      expect(fresh).toBe("op-fresh-456");
      expect(fresh).not.toBe("op-prior-123");
    });

    it("regenerating audio allocates a brand-new operationId, preserves currently playing buffer intact, and cleans up RAF/listeners on pause/dispose", async () => {
      const env = setupVfxDom();
      const activeRafs = new Set<number>();
      let nextRaf = 1;
      vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => {
        const id = nextRaf++;
        activeRafs.add(id);
        void cb;
        return id;
      });
      vi.stubGlobal("cancelAnimationFrame", (id: number) => {
        activeRafs.delete(id);
      });

      const stopSpy = vi.fn();
      const closeCtxSpy = vi.fn(async () => {});
      const fakeDecodedBuffer = {
        duration: 2.0,
        sampleRate: 44100,
        numberOfChannels: 1,
        getChannelData: () => new Float32Array(2048).fill(0.5),
      };
      class FakeAudioContext {
        state = "running";
        currentTime = 0;
        destination = {};
        resume = vi.fn(async () => {});
        close = closeCtxSpy;
        decodeAudioData = vi.fn(async () => fakeDecodedBuffer);
        createBufferSource = vi.fn(() => ({
          buffer: null as unknown,
          loop: false,
          onended: null as (() => void) | null,
          connect: vi.fn(),
          start: vi.fn(),
          stop: stopSpy,
          disconnect: vi.fn(),
        }));
      }
      (window as unknown as { AudioContext: unknown }).AudioContext = FakeAudioContext;

      const snap = makeSnapshot({
        assetsManifest: {
          schemaVersion: 1,
          slots: [
            {
              slotId: "sfx_coin",
              kind: "audio",
              label: "金币音效",
              adoptedHash: "f".repeat(64),
              adoptedPath: "assets/audio/coin.wav",
              maxAspectDelta: 0.15,
              provenance: {
                source: "generated",
                license: "generated",
                provider: "elevenlabs",
                model: "sound-effects-v2",
                prompt: "清脆金属金币声",
              },
            },
          ],
        },
      });

      const generateSfxAsset = vi.fn(async () => ({
        outcome: "completed" as const,
        mediaType: "audio/wav" as const,
        bytesBase64: Buffer.from("RIFFnewaudio").toString("base64"),
        durationSec: 1.8,
        provider: "elevenlabs",
        model: "sound-effects-v2",
      }));
      const adoptVerifiedAsset = vi.fn(async () => ({
        ok: true,
        adoptedPath: "assets/audio/coin.wav",
        contentHash: "a".repeat(64),
      }));

      const localState = {
        assetsCategory: "audio",
        audioStudioMode: "ai-audio",
        workspaceAudioFiles: [],
        audioStageSelectedKey: null,
        audioStageItem: null,
        audioStageLoadSeq: 0,
        sfxLastPreview: null,
        aiAudioLastPreview: null,
        ttsLastPreview: null,
        aiAudioBusy: false,
        ttsBusy: false,
        sfxPreset: "jump",
        sfxRequest: null,
        sfxRequestSeq: 0,
        sfxPathManuallyEdited: false,
        ttsPathManuallyEdited: false,
        mediaPreviewCache: new Map(),
        mediaNotices: new Map(),
        collectedMediaOperations: new Set(),
        requestSeq: { audio: 0, model3d: 0, blender: 0, librarySearch: 0, libraryUse: 0, libraryImport: 0 },
      } as unknown as AssetsWorkshopLocalState;

      const aiAudioPromptInput = new FakeElement("input");
      aiAudioPromptInput.value = "清脆金属金币声";
      const aiAudioKindSelect = new FakeElement("select");
      aiAudioKindSelect.value = "sfx";
      const aiAudioDurationInput = new FakeElement("input");
      aiAudioDurationInput.value = "2.5";
      const aiAudioLoopCheck = new FakeElement("input");
      const aiAudioOperationId = new FakeElement("input");
      aiAudioOperationId.value = "op-old-audio-001";
      const aiAudioStatusHint = new FakeElement("span");
      const aiAudioPreviewBox = new FakeElement("div");
      const aiAudioPreviewAudio = new FakeElement("audio");
      const aiAudioPreviewMeta = new FakeElement("div");

      const context = {
        dom: {
          appWindow: env.nodes.get("appWindow"),
          assetsSfxSection: new FakeElement("div"),
          assetsAiAudioSection: new FakeElement("div"),
          assetsTtsSection: new FakeElement("div"),
          aiAudioPromptInput,
          aiAudioKindSelect,
          aiAudioDurationInput,
          aiAudioLoopCheck,
          aiAudioOperationId,
          aiAudioStatusHint,
          aiAudioPreviewBox,
          aiAudioPreviewAudio,
          aiAudioPreviewMeta,
          btnAiAudioGenerate: new FakeElement("button"),
          btnAiAudioResume: new FakeElement("button"),
          ai3dPromptInput: new FakeElement("textarea"),
          ai3dPolySelect: Object.assign(new FakeElement("select"), { value: "50000" }),
          ai3dProfileSelect: Object.assign(new FakeElement("select"), { value: "static" }),
          ai3dModelSelect: new FakeElement("select"),
          ai3dPbrCheck: new FakeElement("input"),
          ai3dPromptLimit: new FakeElement("span"),
          ai3dOperationId: new FakeElement("input"),
          ai3dStatusHint: new FakeElement("span"),
          btnAi3dGenerate: new FakeElement("button"),
          btnAi3dResume: new FakeElement("button"),
          sfxFreqInput: new FakeElement("input"),
          sfxDurationInput: new FakeElement("input"),
          sfxVolumeInput: new FakeElement("input"),
          sfxSeedInput: new FakeElement("input"),
          ttsScriptInput: new FakeElement("textarea"),
        },
        desktop: {
          generateSfxAsset,
          resumeMediaOperation: vi.fn(async () => ({
            kind: "sfx" as const,
            operationId: "op-old-audio-001",
            result: {
              outcome: "pending" as const,
              provider: "elevenlabs",
              model: "sound-effects-v2",
            },
          })),
        },
        stage: { getAbState: () => null },
        shell: {
          showToast: vi.fn(),
          isAnyWriteRunning: () => false,
          isSyncPendingSnapshot: () => false,
          isCurrentWorkspaceRevision: () => true,
          updateStatusChrome: vi.fn(),
        },
        state: {
          project: { snapshot: snap, projectSwitching: false },
          settings: { aiSettings: {} },
          turn: {},
        },
        creatorSession: {
          adoptVerifiedAsset,
        },
      } as unknown as AssetsWorkshopContext;

      const audioStage = createAudioWaveformStageController(context, localState, {
        isDeveloperMode: () => false,
        collectExistingWorkspacePaths: () => new Set(["assets/audio/coin.wav"]),
        insertInstructionIntoComposer: vi.fn(),
        readProjectMediaTasks: () => [],
        handleAiAudio: vi.fn(async () => {}),
        renderMediaCapabilitiesUi: vi.fn(),
        resetWorkspaceMedia: vi.fn(),
        renderAssetsPanel: vi.fn(),
        refreshWorkspaceMediaSection: vi.fn(async () => {}),
      });

      audioStage.bindWaveformCanvasEvents();

      // Load original audio item and start playing it
      const oldItem: AudioStageItem = {
        key: "file:assets/audio/coin.wav",
        title: "金币音效",
        relPath: "assets/audio/coin.wav",
        operationId: "op-old-audio-001",
        dataUrl: `data:audio/wav;base64,${Buffer.from("RIFFoldaudio").toString("base64")}`,
        meta: "old meta",
        durationSec: 2.0,
        sourceKind: "workspace",
      };
      rememberAudioRegenMeta(localState, oldItem.key, {
        sourceKind: "ai-audio",
        kind: "sfx",
        prompt: "清脆金属金币声",
        durationSec: 2.0,
        loop: false,
        providerId: "elevenlabs",
        model: "sound-effects-v2",
        outputPath: "assets/audio/coin.wav",
        slotId: "sfx_coin",
        operationId: "op-old-audio-001",
      });

      await audioStage.loadAudioIntoWaveformStage(oldItem, { autoPlay: true });
      expect(audioStage.getAudioStageDebugState().playing).toBe(true);
      expect(audioStage.getAudioStageDebugState().hasBuffer).toBe(true);
      expect(activeRafs.size).toBe(1);

      // Click "重新生成": must allocate brand-new operationId and preserve currently playing audio!
      const regenResult = await audioStage.handleRegenerateCurrentAudio();
      expect(regenResult.ok).toBe(true);
      expect(regenResult.operationId).toBeTruthy();
      expect(regenResult.operationId).not.toBe("op-old-audio-001");

      // Carried forward original prompt/provider/model/duration
      expect(generateSfxAsset).toHaveBeenCalledWith(
        expect.objectContaining({
          idempotencyKey: regenResult.operationId,
          prompt: "清脆金属金币声",
          providerId: "elevenlabs",
          model: "sound-effects-v2",
          durationSec: 2.0,
        }),
      );

      // Currently playing old audio buffer MUST remain playing and untouched!
      const stateAfterRegen = audioStage.getAudioStageDebugState();
      expect(stateAfterRegen.playing).toBe(true);
      expect(stateAfterRegen.hasBuffer).toBe(true);
      expect(stateAfterRegen.currentItemKey).toBe("file:assets/audio/coin.wav");
      expect(stateAfterRegen.hasPendingCandidate).toBe(true);
      expect(stateAfterRegen.pendingCandidateOperationId).toBe(regenResult.operationId);
      expect(env.nodes.get("audio-regen-candidate-bar")?.classList.contains("hidden")).toBe(false);

      // Explicit adopt calls verified adoption on the declared audio slot
      expect(await audioStage.adoptRegenCandidate()).toBe(true);
      expect(adoptVerifiedAsset).toHaveBeenCalledWith(
        expect.objectContaining({
          slotId: "sfx_coin",
          mediaJobId: regenResult.operationId,
          adoptedPath: "assets/audio/coin.wav",
        }),
      );

      // Verify explicit resume (handleAiAudio(true)) still reuses timed-out job's old operationId!
      const mediaTasks = createMediaTasksAndAiGenController(context, localState, {
        loadModelIntoInlineViewport: vi.fn(),
        loadAudioIntoWaveformStage: vi.fn(async () => {}),
        renderStudio3dShelf: vi.fn(),
        renderAudioStudioShelf: vi.fn(),
        resetWorkspaceMedia: vi.fn(),
        renderAssetsPanel: vi.fn(),
        refreshWorkspaceMediaSection: vi.fn(async () => {}),
      });
      aiAudioOperationId.value = "op-old-audio-001";
      await mediaTasks.handleAiAudio(true);
      expect(context.desktop.resumeMediaOperation).toHaveBeenCalledWith(
        expect.objectContaining({
          operationId: "op-old-audio-001",
          kind: "sfx",
        }),
      );

      // Audio lifecycle cleanup: WORKSHOP_AUDIO_PAUSE_EVENT stops playback & RAF; dispose removes listeners & closes AudioContext
      await audioStage.loadAudioIntoWaveformStage(oldItem, { autoPlay: true });
      expect(audioStage.getAudioStageDebugState().playing).toBe(true);
      window.dispatchEvent({ type: WORKSHOP_AUDIO_PAUSE_EVENT } as Event);
      expect(audioStage.getAudioStageDebugState().playing).toBe(false);
      expect(audioStage.getAudioStageDebugState().hasActiveRaf).toBe(false);
      expect(activeRafs.size).toBe(0);

      audioStage.disposeAudioWaveformStage();
      expect(audioStage.getAudioStageDebugState().hasPauseListener).toBe(false);
      expect(closeCtxSpy).toHaveBeenCalledTimes(1);
    });
  });
});
