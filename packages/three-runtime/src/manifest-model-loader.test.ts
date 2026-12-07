import * as THREE from "three";
import { describe, expect, it, vi } from "vitest";
import {
  computeVisibleObjectBounds,
  fitGlbToSlot,
  preloadManifestModels,
  type AssetsManifestLike,
  type ManifestGltfLoaderLike,
} from "./index.js";

function makeRawVoxaModel(): THREE.Group {
  const group = new THREE.Group();
  const mat = new THREE.MeshStandardMaterial({
    color: 0x336699,
    metalness: 1.0,
    roughness: 0.05,
    envMapIntensity: 0,
  });
  // Exact Voxa 3D raw dimensions: width 0.105, height 0.15 (min.y = -0.075, max.y = 0.075), depth 0.078
  const geom = new THREE.BoxGeometry(0.105, 0.15, 0.078);
  const mesh = new THREE.Mesh(geom, mat);
  mesh.position.set(0.02, 0, -0.01); // slightly off-center in X/Z, Y spans [-0.075, 0.075]
  group.add(mesh);
  return group;
}

describe("fitGlbToSlot (P2-8)", () => {
  it("normalizes a raw min.y=-0.075, size.y=0.15 model to min.y≈0, size.y≈2.35 with facingYawOffset, shadows, and PBR calibration", () => {
    const raw = makeRawVoxaModel();
    const clip = new THREE.AnimationClip("idle", 1.0, []);
    const result = fitGlbToSlot(raw, {
      targetHeight: 2.35,
      groundMinY: 0,
      centerXZ: true,
      facingYawOffset: Math.PI / 2,
      castShadow: true,
      receiveShadow: true,
      calibratePbr: true,
      animations: [clip],
    });

    expect(result.originalBounds.min[1]).toBeCloseTo(-0.075, 4);
    expect(result.originalBounds.size[1]).toBeCloseTo(0.15, 4);
    expect(result.scaleFactor).toBeCloseTo(2.35 / 0.15, 3);
    expect(result.facingYawOffset).toBeCloseTo(Math.PI / 2, 6);
    expect(result.content.rotation.y).toBeCloseTo(Math.PI / 2, 6);
    expect(result.root.position.toArray()).toEqual([0, 0, 0]);
    expect(result.root.rotation.toArray().slice(0, 3)).toEqual([0, 0, 0]);

    const box = new THREE.Box3().setFromObject(result.root);
    const size = box.getSize(new THREE.Vector3());
    const center = box.getCenter(new THREE.Vector3());
    expect(box.min.y).toBeCloseTo(0, 4);
    expect(size.y).toBeCloseTo(2.35, 4);
    expect(center.x).toBeCloseTo(0, 4);
    expect(center.z).toBeCloseTo(0, 4);
    // Rotating by 90 deg swaps X (0.105) and Z (0.078) extents cleanly:
    const expectedScaledX = 0.078 * (2.35 / 0.15);
    const expectedScaledZ = 0.105 * (2.35 / 0.15);
    expect(size.x).toBeCloseTo(expectedScaledX, 3);
    expect(size.z).toBeCloseTo(expectedScaledZ, 3);

    expect(result.fittedBounds.min[1]).toBeCloseTo(0, 4);
    expect(result.fittedBounds.size[1]).toBeCloseTo(2.35, 4);
    expect(result.meshCount).toBe(1);
    expect(result.hasAnimations).toBe(true);
    expect(result.animations).toEqual([clip]);

    const mesh = raw.children[0] as THREE.Mesh;
    const mat = mesh.material as THREE.MeshStandardMaterial;
    expect(mesh.castShadow).toBe(true);
    expect(mesh.receiveShadow).toBe(true);
    expect(mat.metalness).toBeLessThanOrEqual(0.7);
    expect(mat.roughness).toBeGreaterThanOrEqual(0.25);
    expect(mat.envMapIntensity).toBeGreaterThanOrEqual(1.05);
  });

  it("ignores invisible or userData.ignoreBounds=true VFX children when fitting", () => {
    const raw = makeRawVoxaModel();
    const hiddenVfx = new THREE.Mesh(new THREE.BoxGeometry(10, 10, 10), new THREE.MeshBasicMaterial());
    hiddenVfx.visible = false;
    raw.add(hiddenVfx);

    const ignoredVfx = new THREE.Mesh(new THREE.BoxGeometry(10, 10, 10), new THREE.MeshBasicMaterial());
    ignoredVfx.userData.ignoreBounds = true;
    raw.add(ignoredVfx);

    const result = fitGlbToSlot(raw, { targetHeight: 2.35, groundMinY: 0 });
    const visibleBox = computeVisibleObjectBounds(result.root);
    expect(visibleBox.min.y).toBeCloseTo(0, 4);
    expect(visibleBox.getSize(new THREE.Vector3()).y).toBeCloseTo(2.35, 4);
  });

  it("fits a bound skin once, preserves finite transforms on zero height and rolls back invalid bounds", () => {
    const geometry = new THREE.BoxGeometry(1, 1, 1);
    const count = geometry.getAttribute("position").count;
    const weights = new Float32Array(count * 4);
    for (let i = 0; i < weights.length; i += 4) weights[i] = 1;
    geometry.setAttribute("skinWeight", new THREE.BufferAttribute(weights, 4));
    geometry.setAttribute("skinIndex", new THREE.Uint16BufferAttribute(new Uint16Array(count * 4), 4));
    const skinned = new THREE.SkinnedMesh(geometry, new THREE.MeshStandardMaterial());
    const joint = new THREE.Bone();
    skinned.add(joint);
    skinned.bind(new THREE.Skeleton([joint]));
    const fitted = fitGlbToSlot(skinned, { targetHeight: 2.5, groundMinY: 1 });
    expect(fitted.fittedBounds.min[1]).toBeCloseTo(1);
    expect(fitted.fittedBounds.size[1]).toBeCloseTo(2.5);

    const flat = new THREE.Mesh(new THREE.BoxGeometry(1, 0, 1));
    expect(fitGlbToSlot(flat, { targetHeight: 2 }).scaleFactor).toBe(1);
    expect(flat.position.toArray().every(Number.isFinite)).toBe(true);

    const invalid = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1));
    invalid.geometry.boundingBox = new THREE.Box3(new THREE.Vector3(NaN, 0, 0), new THREE.Vector3(1, 1, 1));
    const sibling = new THREE.Object3D();
    const parent = new THREE.Group().add(invalid, sibling);
    expect(() => fitGlbToSlot(invalid, { targetHeight: 2 })).toThrow(/finite/i);
    expect(parent.children).toEqual([invalid, sibling]);
    expect(invalid.scale.toArray()).toEqual([1, 1, 1]);
  });
});

describe("preloadManifestModels (P2-8)", () => {
  const manifest: AssetsManifestLike = {
    schemaVersion: 1,
    slots: [
      { slotId: "hero-blue", kind: "model3d", adoptedPath: "assets/models/hero-blue.glb" },
      { slotId: "enemy-red", kind: "model3d", adoptedPath: "assets/models/enemy-red.glb" },
      { slotId: "boss-guardian", kind: "model3d", adoptedPath: "assets/models/boss.glb" },
      { slotId: "ui-icon", kind: "sprite", adoptedPath: "assets/ui-icon.png" },
    ],
  };

  it("concurrently preloads model3d slots, ignores non-model3d slots, and applies optional fitGlbToSlot", async () => {
    const requestedUrls: string[] = [];
    const loader: ManifestGltfLoaderLike = {
      loadAsync: vi.fn(async (url: string) => {
        requestedUrls.push(url);
        return {
          scene: makeRawVoxaModel(),
          animations: [new THREE.AnimationClip(`clip:${url}`, 0.5, [])],
        };
      }),
    };

    const preloaded = await preloadManifestModels(manifest, loader, {
      baseUrl: "/game/",
      fitOptionsBySlot: {
        "hero-blue": { targetHeight: 2.35 },
        "boss-guardian": { targetHeight: 3.15 },
      },
    });

    expect(preloaded.allLoaded).toBe(true);
    expect(preloaded.loadedSlotIds).toEqual(["hero-blue", "enemy-red", "boss-guardian"]);
    expect(preloaded.failedSlotIds).toEqual([]);
    expect(preloaded.timedOutSlotIds).toEqual([]);
    expect(requestedUrls).toEqual([
      "/game/assets/models/hero-blue.glb",
      "/game/assets/models/enemy-red.glb",
      "/game/assets/models/boss.glb",
    ]);

    const hero = preloaded.get("hero-blue")!;
    expect(hero.status).toBe("loaded");
    expect(hero.fitted?.fittedBounds.size[1]).toBeCloseTo(2.35, 3);
    expect(hero.scene?.userData.assetSlotId).toBe("hero-blue");
    expect(hero.animations).toHaveLength(1);

    const boss = preloaded.get("boss-guardian")!;
    expect(boss.fitted?.fittedBounds.size[1]).toBeCloseTo(3.15, 3);

    expect(preloaded.get("ui-icon")).toBeUndefined();
    preloaded.dispose();
  });

  it("gracefully degrades per-slot errors and timeouts without hanging or failing healthy slots", async () => {
    vi.useFakeTimers();
    try {
      const loader: ManifestGltfLoaderLike = {
        loadAsync: vi.fn((url: string) => {
          if (url.includes("hero-blue")) {
            return Promise.resolve({ scene: makeRawVoxaModel(), animations: [] });
          }
          if (url.includes("enemy-red")) {
            return Promise.reject(new Error("404 Not Found"));
          }
          // boss-guardian stalls indefinitely
          return new Promise(() => {});
        }),
      };

      const pending = preloadManifestModels(manifest, loader, {
        slotTimeoutMs: 100,
        timeoutMs: 500,
      });

      await vi.advanceTimersByTimeAsync(110);
      const res = await pending;

      expect(res.allLoaded).toBe(false);
      expect(res.loadedSlotIds).toEqual(["hero-blue"]);
      expect(res.failedSlotIds).toEqual(["enemy-red"]);
      expect(res.timedOutSlotIds).toEqual(["boss-guardian"]);

      expect(res.get("hero-blue")?.status).toBe("loaded");
      expect(res.getScene("hero-blue")).not.toBeNull();

      expect(res.get("enemy-red")?.status).toBe("error");
      expect(res.get("enemy-red")?.error).toContain("404 Not Found");
      expect(res.getScene("enemy-red")).toBeNull();

      expect(res.get("boss-guardian")?.status).toBe("timeout");
      expect(res.get("boss-guardian")?.error).toMatch(/Timed out/i);
      expect(res.getScene("boss-guardian")).toBeNull();
      expect(vi.getTimerCount()).toBe(0);
      res.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it("isolates callback failures and disposes scenes that arrive after cancellation", async () => {
    const controller = new AbortController();
    const scene = makeRawVoxaModel();
    const disposed = vi.spyOn((scene.children[0] as THREE.Mesh).geometry, "dispose");
    let finish!: (result: { scene: THREE.Object3D }) => void;
    let loadSignal: AbortSignal | undefined;
    const pending = preloadManifestModels(manifest, {
      loadAsync: () => Promise.reject(new Error("Expected the cancellable path")),
      loadWithSignal: (_url, signal) => {
        loadSignal = signal;
        return new Promise((resolve) => { finish = resolve; });
      },
    }, {
      slotIds: ["hero-blue", "enemy-red"],
      signal: controller.signal,
      resolveUrl: (slot) => {
        if (slot.slotId === "enemy-red") throw new Error("Failed to resolve path");
        return slot.adoptedPath;
      },
      onSlotSettled: () => { throw new Error("Broken notification"); },
    });
    await Promise.resolve();
    controller.abort();
    const result = await pending;
    expect(result.failedSlotIds).toEqual(["hero-blue", "enemy-red"]);
    expect(loadSignal?.aborted).toBe(true);
    finish({ scene });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(disposed).toHaveBeenCalledTimes(1);
  });
});
