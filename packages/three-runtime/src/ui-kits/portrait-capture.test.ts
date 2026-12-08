import * as THREE from "three";
import { describe, expect, it, vi } from "vitest";
import { createRuntimeSession } from "../runtime-session.js";
import { createRuntimeShellInput } from "../runtime-shell-input.js";
import {
  captureActorPortrait,
  createPortraitCaptureCache,
  validatePortraitOverrideUrl,
} from "./portrait-capture.js";
import * as threeRuntimeRoot from "../index.js";

function makeMockRenderer(opts: { throwOnRender?: boolean; contextLost?: boolean } = {}) {
  let target: THREE.WebGLRenderTarget | null = new THREE.WebGLRenderTarget(16, 16);
  const viewport = new THREE.Vector4(0, 0, 1280, 720);
  const scissor = new THREE.Vector4(0, 0, 1280, 720);
  let scissorTest = true;
  const clearColor = new THREE.Color(0x112233);
  let clearAlpha = 0.85;
  let autoClear = false;

  const renderer = {
    xr: { enabled: true },
    toneMapping: THREE.ACESFilmicToneMapping,
    toneMappingExposure: 1.25,
    outputColorSpace: THREE.SRGBColorSpace,
    get autoClear() {
      return autoClear;
    },
    set autoClear(v: boolean) {
      autoClear = v;
    },
    getContext: () => ({ isContextLost: () => Boolean(opts.contextLost) }),
    getRenderTarget: () => target,
    setRenderTarget: vi.fn((next: THREE.WebGLRenderTarget | null) => {
      target = next;
    }),
    getViewport: (out: THREE.Vector4) => out.copy(viewport),
    setViewport: vi.fn((x: number | THREE.Vector4, y?: number, w?: number, h?: number) => {
      if (x instanceof THREE.Vector4) viewport.copy(x);
      else viewport.set(x, y ?? 0, w ?? 0, h ?? 0);
    }),
    getScissor: (out: THREE.Vector4) => out.copy(scissor),
    setScissor: vi.fn((x: number | THREE.Vector4, y?: number, w?: number, h?: number) => {
      if (x instanceof THREE.Vector4) scissor.copy(x);
      else scissor.set(x, y ?? 0, w ?? 0, h ?? 0);
    }),
    getScissorTest: () => scissorTest,
    setScissorTest: vi.fn((v: boolean) => {
      scissorTest = v;
    }),
    getClearColor: (out: THREE.Color) => out.copy(clearColor),
    getClearAlpha: () => clearAlpha,
    setClearColor: vi.fn((c: THREE.ColorRepresentation, a?: number) => {
      clearColor.set(c);
      if (a !== undefined) clearAlpha = a;
    }),
    clear: vi.fn(),
    render: vi.fn(() => {
      if (opts.throwOnRender) throw new Error("Simulated GPU render error");
    }),
    readRenderTargetPixels: vi.fn((_rt: unknown, _x: number, _y: number, w: number, h: number, buf: Uint8Array) => {
      // Paint top-row marker in WebGL bottom-up coordinates (row h-1) so vertical flip puts it at row 0!
      for (let x = 0; x < w; x++) {
        const idx = ((h - 1) * w + x) * 4;
        buf[idx] = 220;
        buf[idx + 1] = 140;
        buf[idx + 2] = 60;
        buf[idx + 3] = 255;
      }
    }),
  };

  return {
    renderer: renderer as unknown as THREE.WebGLRenderer,
    initialTarget: target,
    inspectState: () => ({
      target,
      viewport: viewport.clone(),
      scissor: scissor.clone(),
      scissorTest,
      clearHex: clearColor.getHex(),
      clearAlpha,
      autoClear,
      xrEnabled: renderer.xr.enabled,
      toneMapping: renderer.toneMapping,
      toneMappingExposure: renderer.toneMappingExposure,
      outputColorSpace: renderer.outputColorSpace,
    }),
  };
}

function makeFighterActor(withHeadSocket: boolean, withMissingTexture = false) {
  const root = new THREE.Group();
  root.name = "fighter-root";
  const sharedGeo = new THREE.BoxGeometry(0.6, 1.8, 0.4);
  const sharedTex = new THREE.Texture();
  if (!withMissingTexture) {
    (sharedTex as unknown as { image: unknown }).image = { width: 8, height: 8 };
  }
  const sharedMat = new THREE.MeshStandardMaterial({ color: 0xcc8844, map: sharedTex });
  const geoDisposeSpy = vi.spyOn(sharedGeo, "dispose");
  const matDisposeSpy = vi.spyOn(sharedMat, "dispose");
  const texDisposeSpy = vi.spyOn(sharedTex, "dispose");

  const body = new THREE.Mesh(sharedGeo, sharedMat);
  body.position.set(0, 0.9, 0);
  root.add(body);

  if (withHeadSocket) {
    const chest = new THREE.Object3D();
    chest.name = "mixamorigSpine2";
    chest.position.set(0, 1.25, 0);
    const head = new THREE.Object3D();
    head.name = "mixamorigHead";
    head.position.set(0, 1.62, 0);
    root.add(chest, head);
  }
  return { root, geoDisposeSpy, matDisposeSpy, texDisposeSpy };
}

describe("three-runtime — Portrait Auto-Capture & Shell Gesture Input Adversarial Tests", () => {
  it("captures from head socket at 128x128 / 256x256, flips rows vertically, and NEVER disposes shared fighter textures", () => {
    const mock = makeMockRenderer();
    const actor = makeFighterActor(true);

    const res128 = captureActorPortrait({
      renderer: mock.renderer,
      actor: actor.root,
      size: 128,
      assetHash: "fighter-a",
      poseKey: "guard",
    });
    expect(res128.ok).toBe(true);
    expect(res128.source).toBe("head-socket");
    expect(res128.width).toBe(128);
    expect(res128.height).toBe(128);
    expect(res128.rgba.length).toBe(128 * 128 * 4);
    // Top row after vertical flip carries the painted marker from WebGL bottom-up row 127
    expect([res128.rgba[0], res128.rgba[1], res128.rgba[2], res128.rgba[3]]).toEqual([239, 196, 133, 255]);

    const res256 = captureActorPortrait({
      renderer: mock.renderer,
      actor: actor.root,
      size: 256,
      assetHash: "fighter-a",
    });
    expect(res256.ok).toBe(true);
    expect(res256.width).toBe(256);
    expect(res256.rgba.length).toBe(256 * 256 * 4);

    // Shared fighter resources MUST NEVER be disposed by temporary portrait capture!
    expect(actor.geoDisposeSpy).not.toHaveBeenCalled();
    expect(actor.matDisposeSpy).not.toHaveBeenCalled();
    expect(actor.texDisposeSpy).not.toHaveBeenCalled();
  });

  it("falls back cleanly to AABB upper-body, warns on missing texture, and emits silhouette on lost context or ambiguous facing", () => {
    const mock = makeMockRenderer();
    const noSocket = makeFighterActor(false, true);
    const aabbRes = captureActorPortrait({ renderer: mock.renderer, actor: noSocket.root, size: 128 });
    expect(aabbRes.ok).toBe(true);
    expect(aabbRes.source).toBe("aabb-upper-body");
    expect(aabbRes.fallbackReason).toBe("MISSING_SOURCE_TEXTURE_WARNING");

    const lostMock = makeMockRenderer({ contextLost: true });
    const lostRes = captureActorPortrait({ renderer: lostMock.renderer, actor: noSocket.root, size: 128 });
    expect(lostRes.ok).toBe(true);
    expect(lostRes.source).toBe("silhouette-fallback");
    expect(lostRes.fallbackReason).toBe("WEBGL_CONTEXT_LOST");
    expect(lostRes.rgba.some((v, idx) => idx % 4 === 3 && v === 255)).toBe(true);

    const ambigRes = captureActorPortrait({
      renderer: mock.renderer,
      actor: noSocket.root,
      ambiguousFacing: true,
    });
    expect(ambigRes.source).toBe("silhouette-fallback");
    expect(ambigRes.fallbackReason).toBe("AMBIGUOUS_FACING");
  });

  it("strictly restores ALL WebGLRenderer state inside finally even when render() throws", () => {
    const mock = makeMockRenderer({ throwOnRender: true });
    const before = mock.inspectState();
    const actor = makeFighterActor(true);

    const res = captureActorPortrait({ renderer: mock.renderer, actor: actor.root, size: 128 });
    expect(res.source).toBe("silhouette-fallback");
    expect(res.fallbackReason).toContain("Simulated GPU render error");

    const after = mock.inspectState();
    expect(after.target).toBe(before.target);
    expect(after.viewport.equals(before.viewport)).toBe(true);
    expect(after.scissor.equals(before.scissor)).toBe(true);
    expect(after.scissorTest).toBe(before.scissorTest);
    expect(after.clearHex).toBe(before.clearHex);
    expect(after.clearAlpha).toBe(before.clearAlpha);
    expect(after.autoClear).toBe(before.autoClear);
    expect(after.xrEnabled).toBe(before.xrEnabled);
    expect(after.toneMapping).toBe(before.toneMapping);
    expect(after.toneMappingExposure).toBe(before.toneMappingExposure);
    expect(after.outputColorSpace).toBe(before.outputColorSpace);
  });

  it("rejects cross-origin override URLs, handles AbortSignal, and enforces bounded LRU cache eviction", () => {
    expect(validatePortraitOverrideUrl("https://evil.example/avatar.png", "http://127.0.0.1:4173").valid).toBe(false);
    expect(validatePortraitOverrideUrl("javascript:alert(1)").valid).toBe(false);
    expect(validatePortraitOverrideUrl("./assets/portraits/hero.png").valid).toBe(true);
    expect(validatePortraitOverrideUrl("data:image/png;base64,AAAA").valid).toBe(true);

    const mock = makeMockRenderer();
    const actor = makeFighterActor(true);
    const cache = createPortraitCaptureCache({ maxEntries: 2 });

    const ac = new AbortController();
    ac.abort();
    const aborted = cache.capture({ renderer: mock.renderer, actor: actor.root, assetHash: "aborted", signal: ac.signal });
    expect(aborted.ok).toBe(false);
    expect(cache.size).toBe(0); // Aborted capture never poisons cache

    const a = cache.capture({ renderer: mock.renderer, actor: actor.root, assetHash: "a" });
    const b = cache.capture({ renderer: mock.renderer, actor: actor.root, assetHash: "b" });
    // Touch 'a' so 'b' becomes LRU
    expect(cache.get(a.cacheKey)).toBe(a);
    const c = cache.capture({ renderer: mock.renderer, actor: actor.root, assetHash: "c" });
    expect(cache.size).toBe(2);
    expect(cache.get(b.cacheKey)).toBeUndefined(); // Evicted!
    expect(cache.get(a.cacheKey)).toBe(a);
    expect(cache.get(c.cacheKey)).toBe(c);
    cache.dispose();
    expect(cache.size).toBe(0);
  });

  it("feeds analog/gesture action frames through createRuntimeShellInput without breaking binary touch consumers", () => {
    const session = createRuntimeSession({
      sceneId: "arena",
      seed: 1,
      inputMap: {
        actions: [
          { id: "dash-heavy", kind: "trigger", bindings: [{ device: "touch", code: "dash-heavy" }] },
          { id: "guard", kind: "hold", bindings: [{ device: "touch", code: "guard" }] },
        ],
      },
    });
    const shellInput = createRuntimeShellInput(session);
    const sampled = shellInput.sample(new Set(["guard"]), [
      { tick: 1, actionId: "dash-heavy", value: 1, pressed: true, x: 0.96, y: -0.05, sourceDevice: "touch" },
    ]);
    expect(sampled.some((f) => f.actionId === "dash-heavy" && f.x === 0.96 && f.pressed)).toBe(true);
    expect(sampled.some((f) => f.actionId === "guard" && f.value === 1)).toBe(true);
    shellInput.dispose();
  });

  it("re-exports portrait capture utilities from @pressmake/three-runtime root barrel", () => {
    expect(threeRuntimeRoot.captureActorPortrait).toBe(captureActorPortrait);
    expect(threeRuntimeRoot.createPortraitCaptureCache).toBe(createPortraitCaptureCache);
    expect(threeRuntimeRoot.validatePortraitOverrideUrl).toBe(validatePortraitOverrideUrl);
  });
});
