import * as THREE from "three";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createThreeGameShell,
  getActiveSceneProbe,
  markStageSelectable,
  resolveStageSelectable,
  unregisterSceneProbe,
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

afterEach(() => {
  while (getActiveSceneProbe()) {
    unregisterSceneProbe();
  }
});

describe("createThreeGameShell", () => {
  it("assembles WorldPresentation, SceneProbe, hero tracking, resize, render, and idempotent dispose in one call", async () => {
    const { renderer, renderCalls, disposeSpy } = createMockWebGL2Renderer({ width: 800, height: 600, dpr: 1 });
    const hero = new THREE.Mesh(new THREE.BoxGeometry(1, 2, 1), new THREE.MeshStandardMaterial());
    hero.position.set(4, 0, -3);

    const shell = createThreeGameShell({
      renderer,
      look: "stylized-cel",
      preset: "golden-hour",
      tier: "high-desktop",
      width: 800,
      height: 600,
      dpr: 1,
      heroObject: hero,
      autoResize: false,
    });
    await shell.world.ready;

    expect(shell.scene).toBeInstanceOf(THREE.Scene);
    expect(shell.camera).toBeInstanceOf(THREE.PerspectiveCamera);
    expect(shell.camera.aspect).toBeCloseTo(800 / 600, 5);
    expect(shell.probe).not.toBeNull();
    expect(getActiveSceneProbe()).toBe(shell.probe);
    expect(shell.probe!.getHeroObject?.()).toBe(hero);
    expect(shell.getTelemetry()).toMatchObject({
      lookPreset: "stylized-cel",
      iblLoaded: true,
      skyActive: true,
      probeRegistered: true,
    });

    shell.resize(390, 844, 3);
    expect(shell.camera.aspect).toBeCloseTo(390 / 844, 5);
    expect(renderer.setDrawingBufferSize).toHaveBeenLastCalledWith(390, 844, 2); // clamped by shell maxDpr=2

    shell.render(1 / 60, { actionIntensity: 0.4 });
    expect(renderCalls).toHaveBeenCalled();

    // External renderer is preserved by default unless disposeRenderer: true
    shell.dispose();
    shell.dispose();
    expect(disposeSpy).not.toHaveBeenCalled();
    expect(getActiveSceneProbe()).toBeNull();
  });

  it("supports registerProbe: false and clean WebGL2-only canvas error when no renderer is provided in Node", () => {
    const { renderer } = createMockWebGL2Renderer();
    const shell = createThreeGameShell({
      renderer,
      registerProbe: false,
      autoResize: false,
    });
    expect(shell.probe).toBeNull();
    expect(getActiveSceneProbe()).toBeNull();
    shell.dispose();

    expect(() => createThreeGameShell({ container: null })).toThrow(/options\.renderer|DOM/);
  });

  it("requests only WebGL2 (never WebGL1) when auto-creating a canvas in a DOM-like container", () => {
    const getContextCalls: string[] = [];
    const removedChildren: unknown[] = [];
    const appendedChildren: unknown[] = [];
    const fakeCanvas = {
      style: {} as Record<string, string>,
      parentElement: null as unknown,
      setAttribute: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      getBoundingClientRect: () => ({ left: 0, top: 0, width: 640, height: 360, right: 640, bottom: 360 }),
      getContext: vi.fn((type: string) => {
        getContextCalls.push(type);
        return null;
      }),
    };
    const fakeContainer = {
      clientWidth: 640,
      clientHeight: 360,
      appendChild: vi.fn((node: typeof fakeCanvas) => {
        node.parentElement = fakeContainer;
        appendedChildren.push(node);
      }),
      removeChild: vi.fn((node: typeof fakeCanvas) => {
        node.parentElement = null;
        removedChildren.push(node);
      }),
    };

    const origDoc = globalThis.document;
    vi.stubGlobal("document", {
      createElement: vi.fn(() => fakeCanvas),
    });
    try {
      expect(() =>
        createThreeGameShell({ container: fakeContainer as unknown as HTMLElement }),
      ).toThrow(/WebGL2 context unavailable/);
      expect(getContextCalls).toEqual(["webgl2"]);
    } finally {
      if (origDoc === undefined) vi.unstubAllGlobals();
      else vi.stubGlobal("document", origDoc);
    }
    expect(appendedChildren).toHaveLength(0);
    expect(removedChildren).toHaveLength(0);
  });
});

describe("Raycaster depth-sorted stage picking (userData.pressmakeSelectable / userData.pm)", () => {
  it("resolves metadata from userData.pressmakeSelectable and userData.pm, honoring opt-out flags", () => {
    const group = new THREE.Group();
    group.name = "HeroGroup";
    markStageSelectable(group, { objectId: "hero-1", label: "Pilot", kind: "player" });
    const limb = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), new THREE.MeshStandardMaterial());
    group.add(limb);
    expect(resolveStageSelectable(limb)).toMatchObject({
      object: group,
      objectId: "hero-1",
      label: "Pilot",
      kind: "player",
    });

    const optOut = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), new THREE.MeshStandardMaterial());
    optOut.userData.pressmakeSelectable = false;
    group.add(optOut);
    expect(resolveStageSelectable(optOut)).toBeNull();

    const pmTagged = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), new THREE.MeshStandardMaterial());
    pmTagged.userData.pm = { id: "crate-42", label: "Supply Crate", kind: "collectible" };
    expect(resolveStageSelectable(pmTagged)).toMatchObject({
      object: pmTagged,
      objectId: "crate-42",
      label: "Supply Crate",
      kind: "collectible",
    });

    const pmHidden = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), new THREE.MeshStandardMaterial());
    pmHidden.userData.pm = { id: "bg-mesh", selectable: false };
    expect(resolveStageSelectable(pmHidden)).toBeNull();
  });

  it("picks nearest overlapping selectable object, deduplicates compound sub-meshes, and respects occluders/sky/helpers", () => {
    const domElement = new EventTarget() as EventTarget & { getBoundingClientRect?: () => DOMRect };
    domElement.getBoundingClientRect = () => ({
      left: 100,
      top: 50,
      width: 400,
      height: 300,
      right: 500,
      bottom: 350,
      x: 100,
      y: 50,
      toJSON: () => ({}),
    });
    const { renderer } = createMockWebGL2Renderer({ width: 400, height: 300, domElement });
    const shell = createThreeGameShell({
      renderer,
      look: "stylized-cel",
      width: 400,
      height: 300,
      cameraPosition: [0, 0, 10],
      cameraLookAt: [0, 0, 0],
      autoResize: false,
    });

    // Near compound group tagged with userData.pressmakeSelectable
    const nearGroup = markStageSelectable(new THREE.Group(), {
      objectId: "near-crate",
      label: "Near Crate",
      kind: "prop",
    });
    nearGroup.position.set(0, 0, 5);
    const frontPart = new THREE.Mesh(new THREE.BoxGeometry(2, 2, 0.5), new THREE.MeshStandardMaterial());
    frontPart.position.z = 0.4;
    const backPart = new THREE.Mesh(new THREE.BoxGeometry(2, 2, 0.5), new THREE.MeshStandardMaterial());
    backPart.position.z = -0.4;
    // Outline / VFX child inside group must be skipped by raycaster
    const vfxChild = new THREE.Mesh(new THREE.BoxGeometry(4, 4, 4), new THREE.MeshStandardMaterial());
    vfxChild.userData.pressmakeRole = "vfx";
    nearGroup.add(frontPart, backPart, vfxChild);
    shell.scene.add(nearGroup);

    // Far box tagged with userData.pm directly along the same center ray
    const farBox = new THREE.Mesh(new THREE.BoxGeometry(3, 3, 1), new THREE.MeshStandardMaterial());
    farBox.position.set(0, 0, 0);
    farBox.userData.pm = { objectId: "far-monolith", label: "Far Monolith", kind: "goal" };
    shell.scene.add(farBox);

    // Non-selectable wall sitting closer than both at z = 7
    const blockerWall = new THREE.Mesh(new THREE.BoxGeometry(6, 6, 0.2), new THREE.MeshStandardMaterial());
    blockerWall.position.set(0, 0, 7);
    shell.scene.add(blockerWall);

    // Center ray through client center (100 + 200, 50 + 150) => norm (0.5, 0.5) => ndc (0, 0)
    const allHits = shell.pickAllAtClient(300, 200);
    expect(allHits).toHaveLength(2); // nearGroup deduplicated across frontPart & backPart!
    expect(allHits[0]!.objectId).toBe("near-crate");
    expect(allHits[0]!.hitObject).toBe(frontPart);
    expect(allHits[1]!.objectId).toBe("far-monolith");
    expect(allHits[0]!.distance).toBeLessThan(allHits[1]!.distance);

    expect(shell.pickAtNormalized(0.5, 0.5)?.objectId).toBe("near-crate");
    expect(shell.pick({ ndcX: 0, ndcY: 0 })?.objectId).toBe("near-crate");

    // When respectOccluders is enabled, the non-selectable wall at z=7 blocks both targets behind it
    expect(shell.pickAtNormalized(0.5, 0.5, { respectOccluders: true })).toBeNull();

    // Hiding the front group exposes the far monolith even with respectOccluders when wall is hidden
    blockerWall.visible = false;
    nearGroup.visible = false;
    expect(shell.pickAtNormalized(0.5, 0.5, { respectOccluders: true })?.objectId).toBe("far-monolith");

    shell.dispose();
  });
});
