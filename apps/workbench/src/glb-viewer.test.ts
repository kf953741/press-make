import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import vm from "node:vm";
import * as THREE from "three";
import { MAX_AUTOMATIC_MODEL3D_PREVIEW_BYTES } from "@pressmake/protocol";
import { GLTFLoader, type GLTF } from "three/examples/jsm/loaders/GLTFLoader.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  AdaptiveGlbViewer,
  GLB_WEBGL_BUNDLE_FILENAME,
  GLB_WEBGL_GLOBAL_KEY,
  GlbViewerBudgetError,
  MAX_GLB_VIEWER_BYTES,
  preflightGlbForViewer,
  decodeBase64ToBytes,
  decodeGlbDataUrl,
  inspectGlbViewerMetadata,
  loadGlbWebGlBundle,
  parseGlbForViewer,
  type GlbLightingPreset,
  type GlbViewerSceneInfo,
  type GlbWebGlBundleApi,
  type GlbWebGlViewer,
  type GlbWebGlViewerCallbacks,
} from "./glb-viewer.js";
import {
  MAX_WEBGL_PREVIEW_PIXEL_RATIO,
  decodeGlbImageBufferViaImageElement,
  disposeObject3DResources,
  installOfflineCspTexturePlugin,
  parseGlbWithOfflineLoader,
} from "./glb-webgl.js";

// Valid 1x1 red RGBA PNG (70 bytes).
const TINY_PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
const TINY_PNG_BYTES = Buffer.from(TINY_PNG_BASE64, "base64");

function pad4(buf: Buffer, fillByte: number): Buffer {
  const rem = buf.length % 4;
  if (rem === 0) return buf;
  return Buffer.concat([buf, Buffer.alloc(4 - rem, fillByte)]);
}

/**
 * Builds a minimal spec-valid textured, animated glTF 2.0 binary (.glb) fixture:
 * - 1 triangle with POSITION, NORMAL, TEXCOORD_0 and uint16 indices
 * - 1 PBR material referencing texture 0 (embedded PNG bufferView or custom URI)
 * - 1 animation clip ("IdleSpin", 1.5s Y-axis rotation on node 0)
 */
function buildTexturedAnimatedGlb(options: {
  mutate?: (json: { accessors: Array<{ count: number }>; textures: Array<{ sampler: number; source: number; name: string }> }) => void;
  imageUri?: string;
  externalBufferUri?: string;
  alphaMode?: "OPAQUE" | "BLEND";
  translationY?: number;
} = {}): Uint8Array {
  const parts: Buffer[] = [];
  const bufferViews: Array<{ buffer: number; byteOffset: number; byteLength: number }> = [];

  const pushView = (data: Buffer): number => {
    const offset = parts.reduce((acc, p) => acc + p.length, 0);
    const padded = pad4(data, 0);
    parts.push(padded);
    bufferViews.push({ buffer: 0, byteOffset: offset, byteLength: data.length });
    return bufferViews.length - 1;
  };

  // 0: POSITION (3 x VEC3 float32)
  const posBuf = Buffer.alloc(36);
  const verts = [
    [0, 0, 0],
    [1, 0, 0],
    [0, 1, 0],
  ];
  verts.forEach(([x, y, z], i) => {
    posBuf.writeFloatLE(x!, i * 12);
    posBuf.writeFloatLE(y!, i * 12 + 4);
    posBuf.writeFloatLE(z!, i * 12 + 8);
  });
  const posBv = pushView(posBuf);

  // 1: NORMAL (3 x VEC3 float32)
  const normBuf = Buffer.alloc(36);
  for (let i = 0; i < 3; i++) {
    normBuf.writeFloatLE(0, i * 12);
    normBuf.writeFloatLE(0, i * 12 + 4);
    normBuf.writeFloatLE(1, i * 12 + 8);
  }
  const normBv = pushView(normBuf);

  // 2: TEXCOORD_0 (3 x VEC2 float32)
  const uvBuf = Buffer.alloc(24);
  const uvs = [
    [0, 0],
    [1, 0],
    [0, 1],
  ];
  uvs.forEach(([u, v], i) => {
    uvBuf.writeFloatLE(u!, i * 8);
    uvBuf.writeFloatLE(v!, i * 8 + 4);
  });
  const uvBv = pushView(uvBuf);

  // 3: INDICES (3 x uint16)
  const idxBuf = Buffer.alloc(6);
  idxBuf.writeUInt16LE(0, 0);
  idxBuf.writeUInt16LE(1, 2);
  idxBuf.writeUInt16LE(2, 4);
  const idxBv = pushView(idxBuf);

  // 4: ANIMATION INPUT times [0.0, 1.5]
  const timeBuf = Buffer.alloc(8);
  timeBuf.writeFloatLE(0.0, 0);
  timeBuf.writeFloatLE(1.5, 4);
  const timeBv = pushView(timeBuf);

  // 5: ANIMATION OUTPUT rotation quaternions
  const rotBuf = Buffer.alloc(32);
  // t=0: [0, 0, 0, 1]
  rotBuf.writeFloatLE(0, 0);
  rotBuf.writeFloatLE(0, 4);
  rotBuf.writeFloatLE(0, 8);
  rotBuf.writeFloatLE(1, 12);
  // t=1.5: [0, 1, 0, 0]
  rotBuf.writeFloatLE(0, 16);
  rotBuf.writeFloatLE(1, 20);
  rotBuf.writeFloatLE(0, 24);
  rotBuf.writeFloatLE(0, 28);
  const rotBv = pushView(rotBuf);

  // 6: Optional embedded PNG image bufferView
  let imgDef: Record<string, unknown>;
  if (options.imageUri !== undefined) {
    imgDef = { uri: options.imageUri };
  } else {
    const imgBv = pushView(TINY_PNG_BYTES);
    imgDef = { bufferView: imgBv, mimeType: "image/png" };
  }

  const binChunk = pad4(Buffer.concat(parts), 0);
  const buffers: Array<Record<string, unknown>> = [{ byteLength: binChunk.length }];
  if (options.externalBufferUri) {
    buffers.push({ byteLength: 16, uri: options.externalBufferUri });
  }

  const gltf = {
    asset: { version: "2.0", generator: "pressmake-test" },
    scene: 0,
    scenes: [{ nodes: [0] }],
    nodes: [{ name: "HeroMesh", mesh: 0, translation: [0, options.translationY ?? 0, 0] }],
    meshes: [
      {
        name: "TriMesh",
        primitives: [
          {
            attributes: { POSITION: 0, NORMAL: 1, TEXCOORD_0: 2 },
            indices: 3,
            material: 0,
            mode: 4,
          },
        ],
      },
    ],
    materials: [
      {
        name: "PaintedMat",
        alphaMode: options.alphaMode ?? "OPAQUE",
        pbrMetallicRoughness: {
          baseColorFactor: [1, 0.5, 0.25, 1],
          baseColorTexture: { index: 0 },
          metallicFactor: 0.2,
          roughnessFactor: 0.6,
        },
      },
    ],
    samplers: [{ magFilter: 9729, minFilter: 9987, wrapS: 10497, wrapT: 10497 }],
    textures: [{ sampler: 0, source: 0, name: "AlbedoTex" }],
    images: [imgDef],
    animations: [
      {
        name: "IdleSpin",
        channels: [{ sampler: 0, target: { node: 0, path: "rotation" } }],
        samplers: [{ input: 4, interpolation: "LINEAR", output: 5 }],
      },
    ],
    buffers,
    bufferViews,
    accessors: [
      { bufferView: posBv, componentType: 5126, count: 3, type: "VEC3", min: [0, 0, 0], max: [1, 1, 0] },
      { bufferView: normBv, componentType: 5126, count: 3, type: "VEC3" },
      { bufferView: uvBv, componentType: 5126, count: 3, type: "VEC2" },
      { bufferView: idxBv, componentType: 5123, count: 3, type: "SCALAR" },
      { bufferView: timeBv, componentType: 5126, count: 2, type: "SCALAR", min: [0], max: [1.5] },
      { bufferView: rotBv, componentType: 5126, count: 2, type: "VEC4" },
    ],
  };

  options.mutate?.(gltf);
  const jsonChunk = pad4(Buffer.from(JSON.stringify(gltf), "utf8"), 0x20);
  const totalLength = 12 + 8 + jsonChunk.length + 8 + binChunk.length;
  const glb = Buffer.alloc(totalLength);

  glb.writeUInt32LE(0x46546c67, 0); // "glTF"
  glb.writeUInt32LE(2, 4);
  glb.writeUInt32LE(totalLength, 8);

  glb.writeUInt32LE(jsonChunk.length, 12);
  glb.writeUInt32LE(0x4e4f534a, 16); // "JSON"
  jsonChunk.copy(glb, 20);

  const binHeaderOffset = 20 + jsonChunk.length;
  glb.writeUInt32LE(binChunk.length, binHeaderOffset);
  glb.writeUInt32LE(0x004e4942, binHeaderOffset + 4); // "BIN\0"
  binChunk.copy(glb, binHeaderOffset + 8);

  return new Uint8Array(glb.buffer, glb.byteOffset, glb.byteLength);
}

function parseGlbAsync(loader: GLTFLoader, bytes: Uint8Array): Promise<GLTF> {
  const exact = new ArrayBuffer(bytes.byteLength);
  new Uint8Array(exact).set(bytes);
  return new Promise((resolve, reject) => {
    loader.parse(exact, "", resolve, reject);
  });
}

function createFakeClassList(initial: string[] = []) {
  const set = new Set(initial);
  return {
    add: (...names: string[]) => names.forEach((n) => set.add(n)),
    remove: (...names: string[]) => names.forEach((n) => set.delete(n)),
    contains: (name: string) => set.has(name),
    toggle: (name: string, force?: boolean) => {
      const next = force ?? !set.has(name);
      if (next) set.add(name);
      else set.delete(name);
      return next;
    },
    toArray: () => [...set],
  };
}

function createFakeCanvas(initialClasses: string[] = []) {
  const requestedContexts: string[] = [];
  const classList = createFakeClassList(initialClasses);
  const ctx2d = {
    save: vi.fn(),
    restore: vi.fn(),
    scale: vi.fn(),
    clearRect: vi.fn(),
    fillRect: vi.fn(),
    beginPath: vi.fn(),
    moveTo: vi.fn(),
    lineTo: vi.fn(),
    closePath: vi.fn(),
    fill: vi.fn(),
    stroke: vi.fn(),
    createRadialGradient: vi.fn(() => ({ addColorStop: vi.fn() })),
    fillStyle: "",
    strokeStyle: "",
    lineWidth: 1,
    lineJoin: "round",
  };
  let classNameValue = initialClasses.join(" ");

  const canvas = {
    width: 520,
    height: 360,
    clientWidth: 520,
    clientHeight: 360,
    classList,
    parentElement: null as FakeParent | null,
    nextSibling: null as unknown,
    ownerDocument: null as unknown,
    get className() {
      return classNameValue;
    },
    set className(val: string) {
      classNameValue = val;
      for (const existing of classList.toArray()) classList.remove(existing);
      for (const part of val.split(/\s+/).filter(Boolean)) classList.add(part);
    },
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    setPointerCapture: vi.fn(),
    hasPointerCapture: vi.fn(() => false),
    releasePointerCapture: vi.fn(),
    remove: vi.fn(function (this: unknown) {
      if (canvas.parentElement) {
        const idx = canvas.parentElement.children.indexOf(canvas);
        if (idx >= 0) canvas.parentElement.children.splice(idx, 1);
        canvas.parentElement = null;
      }
    }),
    getContext: vi.fn((type: string) => {
      requestedContexts.push(type);
      if (type === "2d") return ctx2d;
      return null;
    }),
  };

  return { canvas, requestedContexts, ctx2d };
}

interface FakeParent {
  children: unknown[];
  insertBefore: (node: unknown, ref: unknown) => unknown;
}

function createFakeDomHarness() {
  const createdCanvases: ReturnType<typeof createFakeCanvas>[] = [];
  const fakeDoc = {
    createElement: vi.fn((tag: string) => {
      if (tag !== "canvas") throw new Error(`Unexpected tag: ${tag}`);
      const created = createFakeCanvas();
      created.canvas.ownerDocument = fakeDoc;
      createdCanvases.push(created);
      return created.canvas;
    }),
  };

  const parent: FakeParent = {
    children: [],
    insertBefore(node: unknown, ref: unknown) {
      const idx = ref === null ? -1 : parent.children.indexOf(ref);
      if (idx === -1) parent.children.push(node);
      else parent.children.splice(idx, 0, node);
      (node as { parentElement: FakeParent | null }).parentElement = parent;
      return node;
    },
  };

  const primary = createFakeCanvas(["lightbox-glb-canvas"]);
  primary.canvas.ownerDocument = fakeDoc;
  parent.children.push(primary.canvas);
  primary.canvas.parentElement = parent;

  return { primary, parent, fakeDoc, createdCanvases };
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("GLB Viewer — textured animated fixture, offline CSP plugin & AdaptiveGlbViewer fallback", () => {
  it("parses the textured, animated GLB fixture via parseGlbForViewer & inspectGlbViewerMetadata", () => {
    const glb = buildTexturedAnimatedGlb({ alphaMode: "BLEND" });
    const dataUrl = `data:model/gltf-binary;base64,${Buffer.from(glb).toString("base64")}`;
    const decoded = decodeGlbDataUrl(dataUrl);

    expect(decoded.byteLength).toBe(glb.byteLength);
    expect(decodeBase64ToBytes(TINY_PNG_BASE64).byteLength).toBe(TINY_PNG_BYTES.byteLength);

    const parsed = parseGlbForViewer(decoded);
    expect(parsed.totalTriangles).toBe(1);
    expect(parsed.triangles).toHaveLength(1);
    expect(parsed.meshCount).toBe(1);
    expect(parsed.materialCount).toBe(1);
    expect(parsed.bounds.min).toEqual([0, 0, 0]);
    expect(parsed.bounds.max).toEqual([1, 1, 0]);

    const meta = inspectGlbViewerMetadata(decoded);
    expect(meta.textureCount).toBe(1);
    expect(meta.hasDraco).toBe(false);
    expect(meta.hasBlendAlpha).toBe(true);
    expect(meta.animations).toEqual([{ index: 0, name: "IdleSpin", durationSec: 1.5 }]);
  });

  it("installOfflineCspTexturePlugin decodes embedded bufferView textures via HTMLImageElement with ZERO fetch() calls", async () => {
    const fetchSpy = vi.fn(() => {
      throw new Error("fetch() MUST NOT be called under connect-src 'none'");
    });
    vi.stubGlobal("fetch", fetchSpy);

    const createdBlobs: Blob[] = [];
    const createdUrls: string[] = [];
    const revokedUrls: string[] = [];
    const loadedSrcs: string[] = [];

    const createObjectURLSpy = vi.spyOn(URL, "createObjectURL").mockImplementation((blob) => {
      createdBlobs.push(blob as Blob);
      const url = `blob:pressmake-test-${createdUrls.length + 1}`;
      createdUrls.push(url);
      return url;
    });
    const revokeObjectURLSpy = vi.spyOn(URL, "revokeObjectURL").mockImplementation((url) => {
      revokedUrls.push(url);
    });

    class FakeImage {
      decoding = "auto";
      width = 1;
      height = 1;
      naturalWidth = 1;
      naturalHeight = 1;
      onload: (() => void) | null = null;
      onerror: (() => void) | null = null;
      private _src = "";

      get src() {
        return this._src;
      }
      set src(value: string) {
        this._src = value;
        loadedSrcs.push(value);
        queueMicrotask(() => {
          this.onload?.();
        });
      }
    }
    vi.stubGlobal("Image", FakeImage);

    const glb = buildTexturedAnimatedGlb();
    const loader = installOfflineCspTexturePlugin(new GLTFLoader());
    const gltf = await parseGlbAsync(loader, glb);

    expect(fetchSpy).not.toHaveBeenCalled();
    expect(createObjectURLSpy).toHaveBeenCalledTimes(1);
    expect(createdBlobs[0]?.type).toBe("image/png");
    expect(createdBlobs[0]?.size).toBe(TINY_PNG_BYTES.byteLength);
    expect(loadedSrcs).toEqual(["blob:pressmake-test-1"]);
    expect(revokeObjectURLSpy).toHaveBeenCalledWith("blob:pressmake-test-1");
    expect(revokedUrls).toEqual(["blob:pressmake-test-1"]);

    let meshFound = false;
    gltf.scene.traverse((obj) => {
      const mesh = obj as THREE.Mesh;
      if (!mesh.isMesh) return;
      meshFound = true;
      const mat = mesh.material as THREE.MeshStandardMaterial;
      expect(mat.map).toBeInstanceOf(THREE.Texture);
      expect(mat.map?.flipY).toBe(false);
      expect(mat.map?.colorSpace).toBe(THREE.SRGBColorSpace);
      expect(mat.map?.image).toBeInstanceOf(FakeImage);
    });
    expect(meshFound).toBe(true);
    expect(gltf.animations).toHaveLength(1);
    expect(gltf.animations[0]?.name).toBe("IdleSpin");
    expect(gltf.animations[0]?.duration).toBeCloseTo(1.5, 4);
  });

  it("installOfflineCspTexturePlugin decodes inline data:image/png URIs offline and rejects external http:// & relative URIs with ZERO fetch() calls", async () => {
    const fetchSpy = vi.fn(() => {
      throw new Error("fetch() MUST NOT be called under connect-src 'none'");
    });
    vi.stubGlobal("fetch", fetchSpy);

    const revoked: string[] = [];
    vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:inline-data-uri");
    vi.spyOn(URL, "revokeObjectURL").mockImplementation((url) => {
      revoked.push(url);
    });

    class FakeImage {
      decoding = "auto";
      onload: (() => void) | null = null;
      onerror: (() => void) | null = null;
      set src(_value: string) {
        queueMicrotask(() => this.onload?.());
      }
    }
    vi.stubGlobal("Image", FakeImage);

    // Inline data: URI succeeds offline
    const inlineGlb = buildTexturedAnimatedGlb({
      imageUri: `data:image/png;base64,${TINY_PNG_BASE64}`,
    });
    const okLoader = installOfflineCspTexturePlugin(new GLTFLoader());
    const okGltf = await parseGlbAsync(okLoader, inlineGlb);
    expect(okGltf.scene.children.length).toBeGreaterThan(0);
    expect(revoked).toEqual(["blob:inline-data-uri"]);
    expect(fetchSpy).not.toHaveBeenCalled();

    // External http:// image URI is rejected
    const httpGlb = buildTexturedAnimatedGlb({
      imageUri: "http://evil.example/albedo.png",
    });
    await expect(
      parseGlbAsync(installOfflineCspTexturePlugin(new GLTFLoader()), httpGlb),
    ).rejects.toThrow(/External GLB image URI is blocked/i);
    expect(fetchSpy).not.toHaveBeenCalled();

    // Relative image URI is rejected
    const relativeGlb = buildTexturedAnimatedGlb({
      imageUri: "textures/albedo.png",
    });
    await expect(
      parseGlbAsync(installOfflineCspTexturePlugin(new GLTFLoader()), relativeGlb),
    ).rejects.toThrow(/External GLB image URI is blocked/i);
    expect(fetchSpy).not.toHaveBeenCalled();

    // External https:// buffer URI is rejected
    const extBufferGlb = buildTexturedAnimatedGlb({
      externalBufferUri: "https://evil.example/mesh.bin",
    });
    await expect(
      parseGlbAsync(installOfflineCspTexturePlugin(new GLTFLoader()), extBufferGlb),
    ).rejects.toThrow(/External GLB buffer URI is blocked/i);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("decodeGlbImageBufferViaImageElement revokes the blob URL even when decoding errors", async () => {
    const revoked: string[] = [];
    vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:failing-image");
    vi.spyOn(URL, "revokeObjectURL").mockImplementation((url) => {
      revoked.push(url);
    });

    class FailingImage {
      decoding = "auto";
      onload: (() => void) | null = null;
      onerror: (() => void) | null = null;
      set src(_value: string) {
        queueMicrotask(() => this.onerror?.());
      }
    }
    vi.stubGlobal("Image", FailingImage);

    await expect(
      decodeGlbImageBufferViaImageElement(TINY_PNG_BYTES, "image/png"),
    ).rejects.toThrow(/Failed to decode embedded GLB texture/i);
    expect(revoked).toEqual(["blob:failing-image"]);
  });

  it("AdaptiveGlbViewer falls back cleanly to Canvas2D when WebGL is unavailable and NEVER calls getContext('webgl2') on the 2D canvas", async () => {
    vi.stubGlobal("requestAnimationFrame", vi.fn(() => 1));
    vi.stubGlobal("cancelAnimationFrame", vi.fn());

    const { primary, parent, createdCanvases } = createFakeDomHarness();
    const onSceneLoaded = vi.fn();
    const onRendererChange = vi.fn();
    const onError = vi.fn();

    const viewer = new AdaptiveGlbViewer(
      primary.canvas as unknown as HTMLCanvasElement,
      { onSceneLoaded, onRendererChange, onError },
      { loadBundle: async () => null },
    );

    const glb = buildTexturedAnimatedGlb();
    const info = await viewer.loadGlbBytes(glb);

    expect(onError).not.toHaveBeenCalled();
    expect(info).not.toBeNull();
    expect(info?.renderer).toBe("canvas2d");
    expect(info?.totalTriangles).toBe(1);
    expect(info?.textureCount).toBe(1);
    expect(info?.animations).toEqual([{ index: 0, name: "IdleSpin", durationSec: 1.5 }]);
    expect(info?.diagnostics.grounded).toBe(true);
    expect(viewer.getActiveRenderer()).toBe("canvas2d");
    expect(onRendererChange).toHaveBeenCalledWith("canvas2d", "webgl-bundle-unavailable");
    expect(onSceneLoaded).toHaveBeenCalledTimes(1);

    // CRITICAL invariant: never request webgl/webgl2 on the 2D canvas, and never create a sibling WebGL canvas
    expect(primary.requestedContexts.length).toBeGreaterThan(0);
    expect(primary.requestedContexts.every((ctx) => ctx === "2d")).toBe(true);
    expect(primary.requestedContexts).not.toContain("webgl2");
    expect(primary.requestedContexts).not.toContain("webgl");
    expect(createdCanvases).toHaveLength(0);
    expect(parent.children).toHaveLength(1);
    expect(primary.canvas.classList.contains("hidden")).toBe(false);

    viewer.dispose();
  });

  it("AdaptiveGlbViewer activates WebGL on a dedicated sibling canvas and falls back automatically on webglcontextlost", async () => {
    vi.stubGlobal("requestAnimationFrame", vi.fn(() => 1));
    vi.stubGlobal("cancelAnimationFrame", vi.fn());

    const { primary, parent, createdCanvases } = createFakeDomHarness();
    const glb = buildTexturedAnimatedGlb();

    let capturedWebGlCallbacks: GlbWebGlViewerCallbacks | undefined;
    let passedWebGlCanvas: HTMLCanvasElement | undefined;
    const mockWebGlViewer: GlbWebGlViewer = {
      loadGlbBytes: vi.fn(async (): Promise<GlbViewerSceneInfo> => ({
        renderer: "webgl",
        meshCount: 1,
        materialCount: 1,
        totalTriangles: 1,
        truncated: false,
        textureCount: 1,
        animations: [{ index: 0, name: "IdleSpin", durationSec: 1.5 }],
        bounds: {
          min: [0, 0, 0],
          max: [1, 1, 0],
          size: [1, 1, 0],
          center: [0.5, 0.5, 0],
          radius: 0.71,
        },
        diagnostics: { minY: 0, grounded: true, hasDraco: false, hasBlendAlpha: false },
      })),
      loadGlbDataUrl: vi.fn(),
      setAutoSpin: vi.fn(),
      getAutoSpin: vi.fn(() => true),
      setWireframe: vi.fn(),
      getWireframe: vi.fn(() => false),
      setLightingPreset: vi.fn(),
      getLightingPreset: vi.fn((): GlbLightingPreset => "studio"),
      setAnimationClip: vi.fn(),
      getAnimationClip: vi.fn(() => 0),
      setAnimationPlaying: vi.fn(),
      isAnimationPlaying: vi.fn(() => true),
      seekAnimation: vi.fn(),
      resetView: vi.fn(),
      resize: vi.fn(),
      clear: vi.fn(),
      dispose: vi.fn(),
    };

    const fakeBundle: GlbWebGlBundleApi = {
      version: 1,
      isWebGlAvailable: () => true,
      createWebGlGlbViewer: vi.fn((canvas, callbacks) => {
        passedWebGlCanvas = canvas;
        capturedWebGlCallbacks = callbacks;
        return mockWebGlViewer;
      }),
    };

    const onRendererChange = vi.fn();
    const onSceneLoaded = vi.fn();

    const viewer = new AdaptiveGlbViewer(
      primary.canvas as unknown as HTMLCanvasElement,
      { onRendererChange, onSceneLoaded },
      { loadBundle: async () => fakeBundle },
    );

    const info = await viewer.loadGlbBytes(glb);
    expect(info?.renderer).toBe("webgl");
    expect(viewer.getActiveRenderer()).toBe("webgl");
    expect(createdCanvases).toHaveLength(1);
    expect(parent.children).toHaveLength(2);
    expect(passedWebGlCanvas).toBe(createdCanvases[0]!.canvas);
    expect(passedWebGlCanvas).not.toBe(primary.canvas);
    expect(createdCanvases[0]!.canvas.classList.contains("lightbox-glb-webgl-canvas")).toBe(true);
    expect(createdCanvases[0]!.canvas.classList.contains("hidden")).toBe(false);
    expect(primary.canvas.classList.contains("hidden")).toBe(true);
    expect(primary.requestedContexts).toEqual([]);

    // Forwarded superset controls reach WebGL viewer
    viewer.setLightingPreset("warm");
    viewer.setAnimationClip(0);
    viewer.setAnimationPlaying(false);
    viewer.seekAnimation(0.75);
    expect(mockWebGlViewer.setLightingPreset).toHaveBeenCalledWith("warm");
    expect(mockWebGlViewer.setAnimationClip).toHaveBeenCalledWith(0);
    expect(mockWebGlViewer.setAnimationPlaying).toHaveBeenCalledWith(false);
    expect(mockWebGlViewer.seekAnimation).toHaveBeenCalledWith(0.75);

    // Simulate WebGL context lost -> automatic fallback to Canvas2D
    capturedWebGlCallbacks?.onContextLost?.();
    expect(mockWebGlViewer.dispose).toHaveBeenCalledTimes(1);
    expect(viewer.getActiveRenderer()).toBe("canvas2d");
    expect(parent.children).toHaveLength(1);
    expect(primary.canvas.classList.contains("hidden")).toBe(false);
    expect(onRendererChange).toHaveBeenLastCalledWith("canvas2d", "webglcontextlost");
    expect(primary.requestedContexts.every((ctx) => ctx === "2d")).toBe(true);

    viewer.dispose();
  });

  it("AdaptiveGlbViewer falls back to Canvas2D when bundle reports isWebGlAvailable() === false", async () => {
    vi.stubGlobal("requestAnimationFrame", vi.fn(() => 1));
    vi.stubGlobal("cancelAnimationFrame", vi.fn());

    const { primary, parent, createdCanvases } = createFakeDomHarness();
    const createViewerSpy = vi.fn();
    const unavailableBundle: GlbWebGlBundleApi = {
      version: 1,
      isWebGlAvailable: () => false,
      createWebGlGlbViewer: createViewerSpy,
    };

    const onRendererChange = vi.fn();
    const viewer = new AdaptiveGlbViewer(
      primary.canvas as unknown as HTMLCanvasElement,
      { onRendererChange },
      { loadBundle: async () => unavailableBundle },
    );

    const info = await viewer.loadGlbBytes(buildTexturedAnimatedGlb());
    expect(info?.renderer).toBe("canvas2d");
    expect(createViewerSpy).not.toHaveBeenCalled();
    expect(createdCanvases).toHaveLength(0);
    expect(parent.children).toHaveLength(1);
    expect(primary.requestedContexts.every((ctx) => ctx === "2d")).toBe(true);
    expect(onRendererChange).toHaveBeenCalledWith("canvas2d", "webgl-unavailable");

    viewer.dispose();
  });

  it("loadGlbWebGlBundle injects ./glb-webgl.js lazily as a cached singleton and resolves null on script error", async () => {
    type Listener = () => void;
    const appendedScripts: Array<{
      src: string;
      async: boolean;
      dataset: Record<string, string>;
      listeners: Record<string, Listener[]>;
      removed: boolean;
      addEventListener: (ev: string, fn: Listener) => void;
      removeEventListener: (ev: string, fn: Listener) => void;
      remove: () => void;
    }> = [];

    const fakeWindow: Record<string, unknown> = {};
    const fakeDocument = {
      head: {
        appendChild: vi.fn((node: (typeof appendedScripts)[number]) => {
          appendedScripts.push(node);
          return node;
        }),
      },
      createElement: vi.fn((tag: string) => {
        if (tag !== "script") throw new Error(`Unexpected tag: ${tag}`);
        const script = {
          src: "",
          async: false,
          dataset: {} as Record<string, string>,
          listeners: {} as Record<string, Listener[]>,
          removed: false,
          addEventListener(ev: string, fn: Listener) {
            (this.listeners[ev] ??= []).push(fn);
          },
          removeEventListener(ev: string, fn: Listener) {
            this.listeners[ev] = (this.listeners[ev] ?? []).filter((f) => f !== fn);
          },
          remove() {
            this.removed = true;
          },
        };
        return script;
      }),
    };

    vi.stubGlobal("window", fakeWindow);
    vi.stubGlobal("document", fakeDocument);

    // First attempt errors -> cleans up script tag & returns null
    const errPromise = loadGlbWebGlBundle({ scriptUrl: "./missing-webgl.js", timeoutMs: 500 });
    expect(appendedScripts).toHaveLength(1);
    expect(appendedScripts[0]!.src).toBe("./missing-webgl.js");
    appendedScripts[0]!.listeners.error?.forEach((fn) => fn());
    expect(await errPromise).toBeNull();
    expect(appendedScripts[0]!.removed).toBe(true);

    // Concurrent calls for default bundle share a single <script src="./glb-webgl.js"> injection
    const p1 = loadGlbWebGlBundle();
    const p2 = loadGlbWebGlBundle();
    expect(appendedScripts).toHaveLength(2);
    expect(appendedScripts[1]!.src).toBe(`./${GLB_WEBGL_BUNDLE_FILENAME}`);

    const fakeApi: GlbWebGlBundleApi = {
      version: 1,
      isWebGlAvailable: () => true,
      createWebGlGlbViewer: vi.fn(),
    };
    fakeWindow[GLB_WEBGL_GLOBAL_KEY] = fakeApi;
    appendedScripts[1]!.listeners.load?.forEach((fn) => fn());

    expect(await p1).toBe(fakeApi);
    expect(await p2).toBe(fakeApi);
  });
});

it("preflights node/accessor geometry and decoded texture budgets before allocating either renderer", async () => {
  const width4096 = Buffer.from(TINY_PNG_BYTES);
  width4096.writeUInt32BE(4096, 16);
  width4096.writeUInt32BE(4096, 20);
  const oversized = Buffer.from(width4096);
  oversized.writeUInt32BE(4097, 16);
  const perTexture = buildTexturedAnimatedGlb({ imageUri: `data:image/png;base64,${oversized.toString("base64")}` });
  const aggregate = buildTexturedAnimatedGlb({
    imageUri: `data:image/png;base64,${width4096.toString("base64")}`,
    mutate: ({ textures }) => textures.push({ ...textures[0]! }, { ...textures[0]! }),
  });
  const tooManyElements = buildTexturedAnimatedGlb({ mutate: ({ accessors }) => { accessors[0]!.count = 9_000_000; } });
  const img16Bit = Buffer.from(width4096);
  img16Bit[24] = 16;
  const decodedBytes = buildTexturedAnimatedGlb({
    imageUri: `data:image/png;base64,${img16Bit.toString("base64")}`,
    mutate: ({ textures }) => textures.push({ ...textures[0]! }),
  });
  const fixtures = [
    [perTexture, "texture dimension"],
    [aggregate, "decoded texture pixels"],
    [tooManyElements, "accessor elements"],
    [decodedBytes, "decoded texture bytes"],
  ] as const;
  const { primary } = createFakeDomHarness();
  const onError = vi.fn();
  const loadBundle = vi.fn(async () => null);
  const viewer = new AdaptiveGlbViewer(primary.canvas as unknown as HTMLCanvasElement, { onError }, { loadBundle });
  for (const [glb, resource] of fixtures) {
    expect(() => preflightGlbForViewer(glb)).toThrow(expect.objectContaining({ resource }));
    expect(() => parseGlbForViewer(glb)).toThrow(expect.objectContaining({ resource }));
    expect(await viewer.loadGlbBytes(glb)).toBeNull();
    expect(onError).toHaveBeenLastCalledWith(expect.objectContaining({ resource }));
  }
  expect(loadBundle).not.toHaveBeenCalled();
  expect(primary.requestedContexts).toHaveLength(0);
  viewer.dispose();
});

it("accepts GLBs in the common 16 MiB file budget while keeping decoded budgets independent", () => {
  const glb = buildTexturedAnimatedGlb();
  const ignoredChunk = Buffer.alloc(9 * 1024 * 1024);
  ignoredChunk.writeUInt32LE(ignoredChunk.length - 8, 0);
  ignoredChunk.writeUInt32LE(0x4e4b4e55, 4);
  const large = Buffer.concat([glb, ignoredChunk]);
  large.writeUInt32LE(large.length, 8);
  expect(large.length).toBeLessThan(MAX_GLB_VIEWER_BYTES);
  expect(decodeGlbDataUrl(`data:model/gltf-binary;base64,${large.toString("base64")}`)).toHaveLength(large.length);
  expect(parseGlbForViewer(large).totalTriangles).toBe(1);
  expect(() => preflightGlbForViewer(new Uint8Array(MAX_GLB_VIEWER_BYTES + 1))).toThrow(GlbViewerBudgetError);
});

it("disposes shared skinned mesh skeletons and their bone textures exactly once", () => {
  const bone = new THREE.Bone();
  const skeleton = new THREE.Skeleton([bone]);
  skeleton.computeBoneTexture();
  const boneTexture = skeleton.boneTexture!;
  const textureDispose = vi.spyOn(boneTexture, "dispose");
  const skeletonDispose = vi.spyOn(skeleton, "dispose");
  const geometry = new THREE.BufferGeometry();
  const material = new THREE.MeshStandardMaterial();
  const geometryDispose = vi.spyOn(geometry, "dispose");
  const materialDispose = vi.spyOn(material, "dispose");
  const root = new THREE.Group();
  for (let i = 0; i < 2; i++) {
    const mesh = new THREE.SkinnedMesh(geometry, material);
    mesh.bind(skeleton);
    root.add(mesh);
  }
  disposeObject3DResources(root);
  expect(skeletonDispose).toHaveBeenCalledOnce();
  expect(textureDispose).toHaveBeenCalledOnce();
  expect(geometryDispose).toHaveBeenCalledOnce();
  expect(materialDispose).toHaveBeenCalledOnce();
  expect(skeleton.boneTexture).toBeNull();
});

describe("3D Previewer on-demand rendering, DPR cap, renderer reuse & pause lifecycle", () => {
  it("decodes and preflights a valid GLB beyond the automatic preview limit", () => {
    const small = buildTexturedAnimatedGlb();
    const large = Buffer.alloc(MAX_AUTOMATIC_MODEL3D_PREVIEW_BYTES + 4);
    large.set(small);
    large.writeUInt32LE(large.length, 8);
    large.writeUInt32LE(large.length - small.length - 8, small.length);
    large.write("TEST", small.length + 4, "ascii");
    const bytes = decodeGlbDataUrl(`data:model/gltf-binary;base64,${large.toString("base64")}`);
    expect(bytes.byteLength).toBe(large.length);
    expect(preflightGlbForViewer(bytes).root.meshes).toHaveLength(1);
  });

  it("caps WebGL preview DPR at 1.5 and stops idle rAF loops on static Canvas2D / WebGL models", async () => {
    expect(MAX_WEBGL_PREVIEW_PIXEL_RATIO).toBe(1.5);

    const rafSpy = vi.fn(() => 77);
    const cafSpy = vi.fn();
    vi.stubGlobal("requestAnimationFrame", rafSpy);
    vi.stubGlobal("cancelAnimationFrame", cafSpy);

    const { primary } = createFakeDomHarness();
    const viewer = new AdaptiveGlbViewer(
      primary.canvas as unknown as HTMLCanvasElement,
      {},
      { loadBundle: async () => null },
    );

    // Default autoSpin must be false -> zero idle rAF scheduled after initial static render!
    expect(viewer.getAutoSpin()).toBe(false);
    await viewer.loadGlbBytes(buildTexturedAnimatedGlb());
    expect(rafSpy).not.toHaveBeenCalled();
    expect(viewer.isLoopRunning()).toBe(false);

    // Enabling autoSpin starts the loop; pausing or disabling stops it cleanly
    viewer.setAutoSpin(true);
    expect(rafSpy).toHaveBeenCalledTimes(1);
    expect(viewer.isLoopRunning()).toBe(true);

    viewer.setPaused(true);
    expect(cafSpy).toHaveBeenCalledWith(77);
    expect(viewer.isLoopRunning()).toBe(false);

    viewer.setPaused(false);
    expect(rafSpy).toHaveBeenCalledTimes(2);
    expect(viewer.isLoopRunning()).toBe(true);

    viewer.setAutoSpin(false);
    expect(cafSpy).toHaveBeenCalledTimes(2);
    expect(viewer.isLoopRunning()).toBe(false);

    viewer.dispose();
  });

  it("reuses a single WebGL viewer instance across model switches and forwards pause state", async () => {
    const { primary, createdCanvases } = createFakeDomHarness();
    const glb = buildTexturedAnimatedGlb();
    let loopRunning = false;
    let pausedState = false;
    const mockWebGlViewer: GlbWebGlViewer = {
      loadGlbBytes: vi.fn(async (): Promise<GlbViewerSceneInfo> => ({
        renderer: "webgl",
        meshCount: 1,
        materialCount: 1,
        totalTriangles: 1,
        truncated: false,
        textureCount: 1,
        animations: [],
        bounds: { min: [0, 0, 0], max: [1, 1, 0], size: [1, 1, 0], center: [0.5, 0.5, 0], radius: 0.7 },
        diagnostics: { minY: 0, grounded: true, hasDraco: false, hasBlendAlpha: false },
      })),
      loadGlbDataUrl: vi.fn(),
      setAutoSpin: vi.fn((enabled: boolean) => {
        loopRunning = enabled && !pausedState;
      }),
      getAutoSpin: vi.fn(() => false),
      setWireframe: vi.fn(),
      getWireframe: vi.fn(() => false),
      setLightingPreset: vi.fn(),
      getLightingPreset: vi.fn((): GlbLightingPreset => "studio"),
      setAnimationClip: vi.fn(),
      getAnimationClip: vi.fn(() => null),
      setAnimationPlaying: vi.fn(),
      isAnimationPlaying: vi.fn(() => false),
      seekAnimation: vi.fn(),
      resetView: vi.fn(),
      resize: vi.fn(),
      setPaused: vi.fn((p: boolean) => {
        pausedState = p;
        if (p) loopRunning = false;
      }),
      isLoopRunning: vi.fn(() => loopRunning),
      clear: vi.fn(() => {
        loopRunning = false;
      }),
      dispose: vi.fn(() => {
        loopRunning = false;
      }),
    };
    const createViewerSpy = vi.fn(() => mockWebGlViewer);
    const fakeBundle: GlbWebGlBundleApi = {
      version: 1,
      isWebGlAvailable: vi.fn(() => true),
      createWebGlGlbViewer: createViewerSpy,
    };

    const viewer = new AdaptiveGlbViewer(
      primary.canvas as unknown as HTMLCanvasElement,
      {},
      { loadBundle: async () => fakeBundle },
    );

    // Load 3 different models sequentially -> MUST reuse the single WebGL viewer & canvas!
    await viewer.loadGlbBytes(glb);
    await viewer.loadGlbBytes(glb);
    await viewer.loadGlbBytes(glb);

    expect(createViewerSpy).toHaveBeenCalledTimes(1);
    expect(fakeBundle.isWebGlAvailable).toHaveBeenCalledOnce();
    expect(createdCanvases).toHaveLength(1);
    expect(mockWebGlViewer.loadGlbBytes).toHaveBeenCalledTimes(3);
    expect(mockWebGlViewer.setAutoSpin).toHaveBeenCalledWith(false);
    expect(viewer.isLoopRunning()).toBe(false);

    // Pause stops active loop when tab switches away
    viewer.setAutoSpin(true);
    expect(viewer.isLoopRunning()).toBe(true);
    viewer.setPaused(true);
    expect(mockWebGlViewer.setPaused).toHaveBeenCalledWith(true);
    expect(viewer.isLoopRunning()).toBe(false);

    viewer.dispose();
    expect(mockWebGlViewer.dispose).toHaveBeenCalledTimes(1);
  });

  it("decodes a real Draco + EXT_texture_webp GLB offline with ZERO fetch() and ZERO Workers, and shows a clear Canvas2D fallback message", async () => {
    // 1x1 static VP8 WebP image
    const TINY_WEBP_BYTES = Buffer.from(
      "UklGRiIAAABXRUJQVlA4IBYAAAAwAQCdASoBAAEADsD+JaQAA3AAAAAA",
      "base64",
    );

    const req = createRequire(import.meta.url);
    const encPath = req.resolve("three/examples/jsm/libs/draco/gltf/draco_encoder.js");
    const encSrc = readFileSync(encPath, "utf8");
    const modBox = { exports: {} as unknown };
    const DracoEncoderModule = vm.runInThisContext(
      `(function(module, exports) {\n${encSrc}\nreturn module.exports;\n})`,
      { filename: encPath },
    )(modBox, modBox.exports) as (opts: { onModuleLoaded: (m: Record<string, unknown>) => void }) => void;

    const enc = await new Promise<Record<string, unknown>>((resolve) => {
      DracoEncoderModule({
        onModuleLoaded: (m) => {
          delete m.then;
          resolve(m);
        },
      });
    });

    type EncCtor = new () => Record<string, (...args: unknown[]) => unknown>;
    const builder = new (enc.MeshBuilder as EncCtor)();
    const mesh = new (enc.Mesh as EncCtor)();
    const encoder = new (enc.Encoder as EncCtor)();
    const outBuf = new (enc.DracoInt8Array as EncCtor)();
    let dracoBytes: Buffer;
    let posId: number;
    let normId: number;
    let uvId: number;
    try {
      const positions = new Float32Array([0, 0, 0, 2, 0, 0, 0, 3, 0]);
      const normals = new Float32Array([0, 0, 1, 0, 0, 1, 0, 0, 1]);
      const uvs = new Float32Array([0, 0, 1, 0, 0, 1]);
      const indices = new Uint32Array([0, 1, 2]);
      builder.AddFacesToMesh!(mesh, 1, indices);
      posId = builder.AddFloatAttribute!(mesh, enc.POSITION, 3, 3, positions) as number;
      normId = builder.AddFloatAttribute!(mesh, enc.NORMAL, 3, 3, normals) as number;
      uvId = builder.AddFloatAttribute!(mesh, enc.TEX_COORD, 3, 2, uvs) as number;
      encoder.SetAttributeQuantization!(enc.POSITION, 14);
      const len = encoder.EncodeMeshToDracoBuffer!(mesh, outBuf) as number;
      dracoBytes = Buffer.alloc(len);
      for (let i = 0; i < len; i++) {
        dracoBytes[i] = (outBuf.GetValue!(i) as number) & 0xff;
      }
    } finally {
      (enc.destroy as (o: unknown) => void)(outBuf);
      (enc.destroy as (o: unknown) => void)(encoder);
      (enc.destroy as (o: unknown) => void)(mesh);
      (enc.destroy as (o: unknown) => void)(builder);
    }

    const paddedDraco = pad4(dracoBytes, 0);
    const paddedWebp = pad4(TINY_WEBP_BYTES, 0);
    const binChunk = Buffer.concat([paddedDraco, paddedWebp]);
    const gltf = {
      asset: { version: "2.0", generator: "pressmake-draco-webp-test" },
      extensionsUsed: ["KHR_draco_mesh_compression", "EXT_texture_webp"],
      extensionsRequired: ["KHR_draco_mesh_compression", "EXT_texture_webp"],
      scene: 0,
      scenes: [{ nodes: [0] }],
      nodes: [{ name: "DracoWebpHero", mesh: 0 }],
      meshes: [
        {
          name: "DracoTri",
          primitives: [
            {
              attributes: { POSITION: 0, NORMAL: 1, TEXCOORD_0: 2 },
              indices: 3,
              material: 0,
              mode: 4,
              extensions: {
                KHR_draco_mesh_compression: {
                  bufferView: 0,
                  attributes: { POSITION: posId, NORMAL: normId, TEXCOORD_0: uvId },
                },
              },
            },
          ],
        },
      ],
      materials: [
        {
          name: "WebpMat",
          pbrMetallicRoughness: {
            baseColorTexture: { index: 0 },
          },
        },
      ],
      textures: [{ extensions: { EXT_texture_webp: { source: 0 } } }],
      images: [{ bufferView: 1, mimeType: "image/webp" }],
      buffers: [{ byteLength: binChunk.length }],
      bufferViews: [
        { buffer: 0, byteOffset: 0, byteLength: dracoBytes.length },
        { buffer: 0, byteOffset: paddedDraco.length, byteLength: TINY_WEBP_BYTES.length },
      ],
      accessors: [
        { componentType: 5126, count: 3, type: "VEC3", min: [0, 0, 0], max: [2, 3, 0] },
        { componentType: 5126, count: 3, type: "VEC3" },
        { componentType: 5126, count: 3, type: "VEC2" },
        { componentType: 5123, count: 3, type: "SCALAR" },
      ],
    };
    const jsonChunk = pad4(Buffer.from(JSON.stringify(gltf), "utf8"), 0x20);
    const totalLen = 12 + 8 + jsonChunk.length + 8 + binChunk.length;
    const glb = Buffer.alloc(totalLen);
    glb.writeUInt32LE(0x46546c67, 0);
    glb.writeUInt32LE(2, 4);
    glb.writeUInt32LE(totalLen, 8);
    glb.writeUInt32LE(jsonChunk.length, 12);
    glb.writeUInt32LE(0x4e4f534a, 16);
    jsonChunk.copy(glb, 20);
    const binStart = 20 + jsonChunk.length;
    glb.writeUInt32LE(binChunk.length, binStart);
    glb.writeUInt32LE(0x004e4942, binStart + 4);
    binChunk.copy(glb, binStart + 8);
    const dracoWebpBytes = new Uint8Array(glb.buffer, glb.byteOffset, glb.byteLength);

    // 1. Preflight passes for Draco + WebP GLB and detects hasDraco === true
    expect(preflightGlbForViewer(dracoWebpBytes).root.meshes).toHaveLength(1);
    expect(inspectGlbViewerMetadata(dracoWebpBytes).hasDraco).toBe(true);

    // 2. Offline WebGL parser decodes BOTH Draco geometry AND WebP texture with ZERO fetch() and ZERO Worker
    const fetchSpy = vi.fn(() => {
      throw new Error("fetch() MUST NOT be called under connect-src 'none'");
    });
    const workerSpy = vi.fn(() => {
      throw new Error("Worker MUST NOT be constructed");
    });
    vi.stubGlobal("fetch", fetchSpy);
    vi.stubGlobal("Worker", workerSpy);

    const revoked: string[] = [];
    vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:draco-webp-tex");
    vi.spyOn(URL, "revokeObjectURL").mockImplementation((u) => {
      revoked.push(u);
    });
    class FakeImage {
      decoding = "auto";
      width = 1;
      height = 1;
      onload: (() => void) | null = null;
      onerror: (() => void) | null = null;
      set src(_value: string) {
        queueMicrotask(() => this.onload?.());
      }
    }
    vi.stubGlobal("Image", FakeImage);

    const decoded = await parseGlbWithOfflineLoader(dracoWebpBytes);
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(workerSpy).not.toHaveBeenCalled();
    expect(revoked).toEqual(["blob:draco-webp-tex"]);

    const box = new THREE.Box3().setFromObject(decoded.scene);
    expect(box.max.x).toBeCloseTo(2, 2);
    expect(box.max.y).toBeCloseTo(3, 2);
    let foundWebpTex = false;
    decoded.scene.traverse((obj) => {
      const m = obj as THREE.Mesh;
      if (!m.isMesh) return;
      const mat = m.material as THREE.MeshStandardMaterial;
      if (mat.map?.userData.mimeType === "image/webp") foundWebpTex = true;
    });
    expect(foundWebpTex).toBe(true);

    // 3. When WebGL is unavailable, Canvas2D fallback reports a clear Draco hint instead of a generic crash
    const { primary } = createFakeDomHarness();
    const onError = vi.fn();
    const viewer = new AdaptiveGlbViewer(
      primary.canvas as unknown as HTMLCanvasElement,
      { onError },
      { loadBundle: async () => null },
    );
    expect(await viewer.loadGlbBytes(dracoWebpBytes)).toBeNull();
    expect(onError).toHaveBeenCalledOnce();
    const reportedErr = onError.mock.calls[0]?.[0] as Error;
    expect(reportedErr.message).toContain("启用 3D 加速");
    expect(reportedErr.message).toContain("压缩模型");
    viewer.dispose();
  });
});
