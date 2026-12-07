import * as THREE from "three";
import { createConfiguredGltfLoader, loadConfiguredGlb } from "./actor-loader.js";

const boundsTempBox = new THREE.Box3();
const boundsTempMatrix = new THREE.Matrix4();
const boundsInstanceMatrix = new THREE.Matrix4();
const slotYawAxis = new THREE.Vector3(0, 1, 0);
const boundsSpriteLocal = new THREE.Box3(
  new THREE.Vector3(-0.5, -0.5, 0),
  new THREE.Vector3(0.5, 0.5, 0),
);

function isBoundsIgnored(node: THREE.Object3D): boolean {
  return !node.visible || node.userData?.ignoreBounds === true;
}

function hasVisibleBoundsAncestry(object3d: THREE.Object3D): boolean {
  for (let cur: THREE.Object3D | null = object3d; cur; cur = cur.parent) {
    if (isBoundsIgnored(cur)) return false;
  }
  return true;
}

/**
 * Computes a world-space `THREE.Box3` across renderable meshes/lines/points/sprites under
 * `object3d`, strictly skipping any node with `visible === false` (including descendants of an
 * invisible ancestor) or `userData.ignoreBounds === true`.
 */
export function computeVisibleObjectBounds(
  object3d: THREE.Object3D,
  target: THREE.Box3 = new THREE.Box3(),
): THREE.Box3 {
  target.makeEmpty();
  if (!hasVisibleBoundsAncestry(object3d)) return target;

  object3d.parent?.updateWorldMatrix(true, false);
  // Three updates a SkinnedMesh's bindMatrixInverse in updateMatrixWorld, not updateWorldMatrix.
  object3d.updateMatrixWorld(true);

  const visit = (node: THREE.Object3D): void => {
    if (isBoundsIgnored(node)) return;

    const instanced = node as THREE.InstancedMesh;
    const skinned = node as THREE.SkinnedMesh;
    const mesh = node as THREE.Mesh;
    const line = node as THREE.Line;
    const points = node as THREE.Points;
    const sprite = node as THREE.Sprite;
    const material = mesh.material;
    const drawsGeometry = Array.isArray(material)
      ? material.some((item) => item?.visible === true)
      : material?.visible !== false;

    if (drawsGeometry && instanced.isInstancedMesh) {
      const geom = instanced.geometry;
      const count = Math.min(instanced.instanceMatrix.count, Math.max(0, Math.floor(instanced.count)));
      if (geom && count > 0) {
        if (!geom.boundingBox) geom.computeBoundingBox();
        if (geom.boundingBox && !geom.boundingBox.isEmpty()) {
          for (let i = 0; i < count; i++) {
            instanced.getMatrixAt(i, boundsInstanceMatrix);
            boundsTempMatrix.multiplyMatrices(instanced.matrixWorld, boundsInstanceMatrix);
            boundsTempBox.copy(geom.boundingBox).applyMatrix4(boundsTempMatrix);
            target.union(boundsTempBox);
          }
        }
      }
    } else if (drawsGeometry && skinned.isSkinnedMesh) {
      const geom = skinned.geometry;
      if (skinned.skeleton && geom?.getAttribute("position")) {
        skinned.computeBoundingBox();
        if (skinned.boundingBox && !skinned.boundingBox.isEmpty()) {
          boundsTempBox.copy(skinned.boundingBox).applyMatrix4(skinned.matrixWorld);
          target.union(boundsTempBox);
        }
      } else if (geom) {
        if (!geom.boundingBox) geom.computeBoundingBox();
        if (geom.boundingBox && !geom.boundingBox.isEmpty()) {
          boundsTempBox.copy(geom.boundingBox).applyMatrix4(skinned.matrixWorld);
          target.union(boundsTempBox);
        }
      }
    } else if (drawsGeometry && (mesh.isMesh || line.isLine || points.isPoints)) {
      const geom = (mesh as { geometry?: THREE.BufferGeometry }).geometry;
      if (geom) {
        if (!geom.boundingBox) geom.computeBoundingBox();
        if (geom.boundingBox && !geom.boundingBox.isEmpty()) {
          boundsTempBox.copy(geom.boundingBox).applyMatrix4(node.matrixWorld);
          target.union(boundsTempBox);
        }
      }
    } else if (drawsGeometry && sprite.isSprite) {
      boundsTempBox.copy(boundsSpriteLocal).applyMatrix4(sprite.matrixWorld);
      target.union(boundsTempBox);
    }

    for (const child of node.children) {
      visit(child);
    }
  };

  visit(object3d);
  return target;
}

export interface FitGlbPbrCalibrationOptions {
  /** Maximum metalness allowed after calibration so dark/metallic AI exports stay readable (default 0.7). */
  readonly maxMetalness?: number;
  /** Minimum roughness clamp (default 0.25). */
  readonly minRoughness?: number;
  /** Maximum roughness clamp (default 0.92). */
  readonly maxRoughness?: number;
  /** Minimum `envMapIntensity` floor for standard/physical materials (default 1.05). */
  readonly minEnvMapIntensity?: number;
}

export interface FitGlbToSlotOptions {
  /** Desired height in world meters along Y. When omitted or <= 0, keeps original scale. */
  readonly targetHeight?: number;
  /** Ground contact height for `box.min.y` after normalization (default 0). */
  readonly groundMinY?: number;
  /** Center X and Z around local 0 (default true). */
  readonly centerXZ?: boolean;
  /** Yaw rotation offset in radians applied around +Y so the asset faces local +Z forward (default 0). */
  readonly facingYawOffset?: number;
  /** Optional yaw rotation offset in degrees (used when `facingYawOffset` is omitted). */
  readonly facingYawDeg?: number;
  /** Enable `castShadow` on all renderable meshes (default true). */
  readonly castShadow?: boolean;
  /** Enable `receiveShadow` on all renderable meshes (default true). */
  readonly receiveShadow?: boolean;
  /** Calibrate PBR materials against pitch-black/over-metallic AI exports (default true). */
  readonly calibratePbr?: boolean;
  /** Optional overrides for PBR calibration thresholds. */
  readonly pbrCalibration?: FitGlbPbrCalibrationOptions;
  /** Optional animation clips from the GLTF container to include in the returned metadata. */
  readonly animations?: readonly THREE.AnimationClip[];
}

export interface FitGlbToSlotBounds {
  readonly min: readonly [number, number, number];
  readonly max: readonly [number, number, number];
  readonly size: readonly [number, number, number];
}

export interface FitGlbToSlotResult {
  /** Identity wrapper group holding the normalized model; safe to move/rotate freely in gameplay. */
  readonly root: THREE.Group;
  /** The normalized input object mounted inside `root`. */
  readonly content: THREE.Object3D;
  /** Bounds measured before fitting (in the input object's local frame). */
  readonly originalBounds: FitGlbToSlotBounds;
  /** Resulting bounds measured on `root` after fitting. */
  readonly fittedBounds: FitGlbToSlotBounds;
  /** Uniform scale multiplier applied to reach `targetHeight`. */
  readonly scaleFactor: number;
  /** Applied yaw offset in radians. */
  readonly facingYawOffset: number;
  /** Number of mesh nodes configured. */
  readonly meshCount: number;
  /** Number of bones found under the object. */
  readonly boneCount: number;
  /** Whether the asset carries animation clips. */
  readonly hasAnimations: boolean;
  /** Animation clips attached to this asset. */
  readonly animations: readonly THREE.AnimationClip[];
}

function serializeBox3(box: THREE.Box3): FitGlbToSlotBounds {
  if (box.isEmpty()) {
    return {
      min: [0, 0, 0],
      max: [0, 0, 0],
      size: [0, 0, 0],
    };
  }
  const size = box.getSize(new THREE.Vector3());
  if (![...box.min, ...box.max, ...size].every(Number.isFinite)) throw new Error("Model bounds must be finite");
  const round = (v: number): number => Number(v.toFixed(6));
  return {
    min: [round(box.min.x), round(box.min.y), round(box.min.z)],
    max: [round(box.max.x), round(box.max.y), round(box.max.z)],
    size: [round(size.x), round(size.y), round(size.z)],
  };
}

function calibrateMeshMaterials(
  mesh: THREE.Mesh,
  pbr: FitGlbPbrCalibrationOptions | undefined,
): void {
  const maxMetalness = pbr?.maxMetalness ?? 0.7;
  const minRoughness = pbr?.minRoughness ?? 0.25;
  const maxRoughness = pbr?.maxRoughness ?? 0.92;
  const minEnvMapIntensity = pbr?.minEnvMapIntensity ?? 1.05;

  const mats = Array.isArray(mesh.material) ? mesh.material : mesh.material ? [mesh.material] : [];
  for (const mat of mats) {
    if (!mat) continue;
    const std = mat as THREE.MeshStandardMaterial;
    if (std.isMeshStandardMaterial || (std as THREE.MeshPhysicalMaterial).isMeshPhysicalMaterial) {
      if (typeof std.metalness === "number" && Number.isFinite(std.metalness)) {
        std.metalness = Math.min(std.metalness, maxMetalness);
      }
      if (typeof std.roughness === "number" && Number.isFinite(std.roughness)) {
        std.roughness = THREE.MathUtils.clamp(std.roughness, minRoughness, maxRoughness);
      }
      if (typeof std.envMapIntensity === "number" && Number.isFinite(std.envMapIntensity)) {
        std.envMapIntensity = Math.max(std.envMapIntensity, minEnvMapIntensity);
      } else {
        std.envMapIntensity = minEnvMapIntensity;
      }
      if (std.map && std.map.colorSpace === THREE.NoColorSpace) {
        std.map.colorSpace = THREE.SRGBColorSpace;
      }
      std.needsUpdate = true;
    }
  }
}

/**
 * Zero-sidecar runtime normalizer for raw or external GLB scenes:
 * grounds `min.y` to `groundMinY`, centers X/Z, scales uniformly to `targetHeight`,
 * applies `facingYawOffset`, configures shadows, and runs anti-dark PBR calibration.
 */
export function fitGlbToSlot(
  object: THREE.Object3D,
  options: FitGlbToSlotOptions = {},
): FitGlbToSlotResult {
  const groundMinY =
    typeof options.groundMinY === "number" && Number.isFinite(options.groundMinY) ? options.groundMinY : 0;
  const centerXZ = options.centerXZ !== false;
  const castShadow = options.castShadow !== false;
  const receiveShadow = options.receiveShadow !== false;
  const calibratePbr = options.calibratePbr !== false;
  const rawYaw =
    typeof options.facingYawOffset === "number" && Number.isFinite(options.facingYawOffset)
      ? options.facingYawOffset
      : typeof options.facingYawDeg === "number" && Number.isFinite(options.facingYawDeg)
        ? THREE.MathUtils.degToRad(options.facingYawDeg)
        : 0;

  const previousParent = object.parent;
  const root = new THREE.Group();
  root.name = "pressmake_fitted_slot_root";
  const previousPosition = object.position.clone();
  const previousScale = object.scale.clone();
  const previousRotation = object.quaternion.clone();
  const previousIndex = previousParent?.children.indexOf(object) ?? -1;
  // Detach into an isolated identity root so fitting math is invariant to any parent world transform.
  root.add(object);

  try {
    const originalBox = computeVisibleObjectBounds(object, new THREE.Box3());
    const originalBounds = serializeBox3(originalBox);
    const originalHeight = originalBox.isEmpty() ? 0 : originalBox.max.y - originalBox.min.y;

    const targetHeight =
      typeof options.targetHeight === "number" && Number.isFinite(options.targetHeight) && options.targetHeight > 0
        ? options.targetHeight
        : undefined;
    const scaleFactor =
      targetHeight !== undefined && originalHeight > 1e-6 ? targetHeight / originalHeight : 1;
    if (!Number.isFinite(scaleFactor)) throw new Error("Model scale must be finite");

    if (rawYaw !== 0) {
      object.rotateOnWorldAxis(slotYawAxis, rawYaw);
    }
    if (scaleFactor !== 1) {
      object.scale.multiplyScalar(scaleFactor);
    }

    const transformedBox = computeVisibleObjectBounds(object, new THREE.Box3());
    if (!transformedBox.isEmpty()) {
      const dx = centerXZ ? -transformedBox.min.x * 0.5 - transformedBox.max.x * 0.5 : 0;
      const dy = groundMinY - transformedBox.min.y;
      const dz = centerXZ ? -transformedBox.min.z * 0.5 - transformedBox.max.z * 0.5 : 0;
      object.position.x += dx;
      object.position.y += dy;
      object.position.z += dz;
    }

    const fittedBox = computeVisibleObjectBounds(root, new THREE.Box3());
    const fittedBounds = serializeBox3(fittedBox);

    let meshCount = 0;
    let boneCount = 0;
    object.traverse((node) => {
      if ((node as THREE.Bone).isBone) boneCount += 1;
      const mesh = node as THREE.Mesh;
      if (mesh.isMesh) {
        meshCount += 1;
        mesh.castShadow = castShadow;
        mesh.receiveShadow = receiveShadow;
        if (calibratePbr) calibrateMeshMaterials(mesh, options.pbrCalibration);
      }
    });

    if (previousParent) {
      previousParent.add(root);
      previousParent.children.splice(previousIndex, 0, previousParent.children.pop()!);
    }

    const embeddedAnimations = Array.isArray((object as { animations?: unknown }).animations)
      ? ((object as { animations: readonly THREE.AnimationClip[] }).animations)
      : [];
    const animations = options.animations ? [...options.animations] : [...embeddedAnimations];

    return {
      root,
      content: object,
      originalBounds,
      fittedBounds,
      scaleFactor: Number(scaleFactor.toFixed(6)),
      facingYawOffset: rawYaw,
      meshCount,
      boneCount,
      hasAnimations: animations.length > 0,
      animations,
    };
  } catch (error) {
    object.position.copy(previousPosition);
    object.quaternion.copy(previousRotation);
    object.scale.copy(previousScale);
    object.removeFromParent();
    if (previousParent) {
      previousParent.add(object);
      previousParent.children.splice(previousIndex, 0, previousParent.children.pop()!);
    }
    throw error;
  }
}

export interface ManifestModelSlotLike {
  readonly slotId: string;
  readonly kind: string;
  readonly adoptedPath: string;
  readonly label?: string;
  readonly adoptedHash?: string;
}

export interface AssetsManifestLike {
  readonly schemaVersion?: number;
  readonly slots: readonly ManifestModelSlotLike[];
}

export interface GltfLikeResult {
  readonly scene: THREE.Object3D;
  readonly scenes?: readonly THREE.Object3D[];
  readonly animations?: readonly THREE.AnimationClip[];
}

export interface ManifestGltfLoaderLike {
  loadAsync(url: string): Promise<GltfLikeResult>;
  loadWithSignal?(url: string, signal: AbortSignal): Promise<GltfLikeResult>;
}

export interface PreloadManifestModelsOptions {
  /** Base URL prepended to relative `adoptedPath` values (default `"./"`). */
  readonly baseUrl?: string;
  /** Optional custom URL resolver for each slot (overrides `baseUrl`). */
  readonly resolveUrl?: (slot: ManifestModelSlotLike) => string;
  /** Optional subset of `slotId`s to preload; defaults to all `kind === "model3d"` slots. */
  readonly slotIds?: readonly string[];
  /** Per-slot load timeout in milliseconds (default 6000). */
  readonly slotTimeoutMs?: number;
  /** Overall preload batch timeout in milliseconds (default 10000). */
  readonly timeoutMs?: number;
  /** Maximum concurrent loads (default 4). */
  readonly concurrency?: number;
  /** Cancel outstanding loads when a game times out or is disposed. */
  readonly signal?: AbortSignal;
  /** Optional per-slot `fitGlbToSlot` options applied automatically upon load. */
  readonly fitOptionsBySlot?: Readonly<Record<string, FitGlbToSlotOptions>>;
  /** Optional callback fired as each slot settles (`loaded`, `timeout`, or `error`). */
  readonly onSlotSettled?: (entry: PreloadedManifestModelEntry) => void;
}

export type PreloadedManifestModelStatus = "loaded" | "timeout" | "error";

export interface PreloadedManifestModelEntry {
  readonly slotId: string;
  readonly url: string;
  readonly status: PreloadedManifestModelStatus;
  readonly gltf: GltfLikeResult | null;
  readonly scene: THREE.Object3D | null;
  readonly animations: readonly THREE.AnimationClip[];
  readonly fitted: FitGlbToSlotResult | null;
  readonly error?: string;
  readonly durationMs: number;
}

export interface PreloadManifestModelsResult {
  readonly models: ReadonlyMap<string, PreloadedManifestModelEntry>;
  readonly loadedSlotIds: readonly string[];
  readonly failedSlotIds: readonly string[];
  readonly timedOutSlotIds: readonly string[];
  readonly allLoaded: boolean;
  get(slotId: string): PreloadedManifestModelEntry | undefined;
  getScene(slotId: string): THREE.Object3D | null;
  dispose(): void;
}

function resolveSlotUrl(slot: ManifestModelSlotLike, opts: PreloadManifestModelsOptions): string {
  if (opts.resolveUrl) return opts.resolveUrl(slot);
  const raw = slot.adoptedPath.trim();
  if (/^(?:https?:|data:|blob:|\/)/i.test(raw)) return raw;
  const cleaned = raw.replace(/^\.\//, "");
  const base = opts.baseUrl ?? "./";
  if (!base) return cleaned;
  return base.endsWith("/") ? `${base}${cleaned}` : `${base}/${cleaned}`;
}

function disposeLoadedObjects(roots: Iterable<THREE.Object3D>): void {
  const geometries = new Set<THREE.BufferGeometry>();
  const materials = new Set<THREE.Material>();
  const textures = new Set<THREE.Texture>();
  const skeletons = new Set<THREE.Skeleton>();
  for (const root of roots) {
    root.traverse((obj) => {
      const mesh = obj as THREE.SkinnedMesh;
      if (mesh.isSkinnedMesh && mesh.skeleton) skeletons.add(mesh.skeleton);
      if (mesh.geometry) geometries.add(mesh.geometry);
      if (mesh.material) {
        for (const m of Array.isArray(mesh.material) ? mesh.material : [mesh.material]) {
          if (m) materials.add(m);
        }
      }
    });
  }
  for (const mat of materials) {
    for (const val of Object.values(mat)) {
      if (val instanceof THREE.Texture) textures.add(val);
    }
  }
  for (const g of geometries) g.dispose();
  for (const t of textures) t.dispose();
  for (const m of materials) m.dispose();
  for (const skeleton of skeletons) skeleton.dispose();
}

function gltfScenes(gltf: GltfLikeResult): THREE.Object3D[] {
  return [gltf.scene, ...(gltf.scenes ?? [])].filter((scene) => scene?.isObject3D);
}

/**
 * Concurrently preloads `model3d` slots declared in `assets.manifest.json` with per-slot and batch
 * safety timeouts and graceful degradation. Designed to plug straight into `createOriginalThreeGame({
 * awaitAssetsReady: async () => { await preloadManifestModels(...); } })`.
 */
export async function preloadManifestModels(
  manifest: AssetsManifestLike | null | undefined,
  loader?: ManifestGltfLoaderLike | null,
  options: PreloadManifestModelsOptions = {},
): Promise<PreloadManifestModelsResult> {
  const models = new Map<string, PreloadedManifestModelEntry>();
  const allowSet = options.slotIds ? new Set(options.slotIds) : null;
  const seenSlots = new Set<string>();
  const targetSlots = (Array.isArray(manifest?.slots) ? manifest.slots : []).filter(
    (slot) =>
      slot &&
      slot.kind === "model3d" &&
      typeof slot.slotId === "string" &&
      slot.slotId.trim().length > 0 &&
      typeof slot.adoptedPath === "string" &&
      slot.adoptedPath.trim().length > 0 &&
      (!allowSet || allowSet.has(slot.slotId)) &&
      !seenSlots.has(slot.slotId) && Boolean(seenSlots.add(slot.slotId)),
  );

  if (targetSlots.length === 0) {
    return {
      models,
      loadedSlotIds: [],
      failedSlotIds: [],
      timedOutSlotIds: [],
      allLoaded: true,
      get: (slotId) => models.get(slotId),
      getScene: (slotId) => models.get(slotId)?.scene ?? null,
      dispose: () => {},
    };
  }

  const effectiveLoader = loader ?? createConfiguredGltfLoader();
  const load = (url: string, signal: AbortSignal) => loader
    ? loader.loadWithSignal?.(url, signal) ?? loader.loadAsync(url)
    : loadConfiguredGlb(effectiveLoader as ReturnType<typeof createConfiguredGltfLoader>, url, signal);
  const slotTimeoutMs =
    typeof options.slotTimeoutMs === "number" && Number.isFinite(options.slotTimeoutMs) && options.slotTimeoutMs > 0
      ? options.slotTimeoutMs
      : 6_000;
  const batchTimeoutMs =
    typeof options.timeoutMs === "number" && Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
      ? options.timeoutMs
      : 10_000;
  const concurrency = Math.max(
    1,
    Math.floor(typeof options.concurrency === "number" && Number.isFinite(options.concurrency) ? options.concurrency : 4),
  );
  const batchDeadline = Date.now() + batchTimeoutMs;

  let cursor = 0;

  const loadSlot = async (slot: ManifestModelSlotLike): Promise<void> => {
    const startMs = Date.now();
    let url = "";
    let gltf: GltfLikeResult | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let onAbort: (() => void) | undefined;
    let timedOut = false;
    let entry: PreloadedManifestModelEntry;

    try {
      options.signal?.throwIfAborted();
      url = resolveSlotUrl(slot, options);
      const remainingBatchMs = batchDeadline - Date.now();
      if (remainingBatchMs <= 0) {
        timedOut = true;
        throw new Error(`Preload batch timeout (${batchTimeoutMs}ms) reached before starting slot "${slot.slotId}"`);
      }
      const effectiveTimeoutMs = Math.min(slotTimeoutMs, remainingBatchMs, 2_147_483_647);
      const controller = new AbortController();
      gltf = await new Promise<GltfLikeResult>((resolve, reject) => {
        onAbort = () => {
          reject(options.signal?.reason ?? new Error("Model preload cancelled"));
          controller.abort();
        };
        options.signal?.addEventListener("abort", onAbort, { once: true });
        if (options.signal?.aborted) {
          onAbort();
          return;
        }
        timer = setTimeout(() => {
          timedOut = true;
          reject(new Error(`Timed out after ${effectiveTimeoutMs}ms loading model slot "${slot.slotId}"`));
          controller.abort();
        }, effectiveTimeoutMs);
        void Promise.resolve().then(() => {
          controller.signal.throwIfAborted();
          return load(url, controller.signal);
        }).then((result) => {
          if (controller.signal.aborted) disposeLoadedObjects(gltfScenes(result));
          else resolve(result);
        }).catch(reject);
      });

      options.signal?.throwIfAborted();
      if (!gltf.scene?.isObject3D) throw new Error("Model load did not return a scene");
      const animations = Array.isArray(gltf.animations) ? [...gltf.animations] : [];
      const fitOpts = options.fitOptionsBySlot?.[slot.slotId];
      const fitted = fitOpts
        ? fitGlbToSlot(gltf.scene, { ...fitOpts, animations })
        : null;
      const scene = fitted ? fitted.root : gltf.scene;
      if (scene && scene.userData && scene.userData.assetSlotId === undefined) {
        scene.userData.assetSlotId = slot.slotId;
      }

      entry = {
        slotId: slot.slotId,
        url,
        status: "loaded",
        gltf,
        scene,
        animations,
        fitted,
        durationMs: Math.max(0, Date.now() - startMs),
      };
    } catch (err) {
      if (gltf) disposeLoadedObjects(gltfScenes(gltf));
      const status: PreloadedManifestModelStatus = timedOut ? "timeout" : "error";
      const message = err instanceof Error ? err.message : String(err);
      entry = {
        slotId: slot.slotId,
        url,
        status,
        gltf: null,
        scene: null,
        animations: [],
        fitted: null,
        error: message,
        durationMs: Math.max(0, Date.now() - startMs),
      };
    } finally {
      clearTimeout(timer);
      if (onAbort) options.signal?.removeEventListener("abort", onAbort);
    }
    models.set(slot.slotId, entry);
    try {
      void Promise.resolve(options.onSlotSettled?.(entry)).catch(() => {});
    } catch {
      // A notification callback cannot change the result of a successful load or stop the batch.
    }
  };

  const workerCount = Math.min(concurrency, targetSlots.length);
  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (cursor < targetSlots.length) {
        const slot = targetSlots[cursor++]!;
        await loadSlot(slot);
      }
    }),
  );

  const orderedModels = new Map(targetSlots.map(({ slotId }) => [slotId, models.get(slotId)!]));
  const byStatus = (status: PreloadedManifestModelStatus) => [...orderedModels.values()]
    .filter((entry) => entry.status === status).map(({ slotId }) => slotId);
  const loadedSlotIds = byStatus("loaded");
  const failedSlotIds = byStatus("error");
  const timedOutSlotIds = byStatus("timeout");
  let disposed = false;
  return {
    models: orderedModels,
    loadedSlotIds,
    failedSlotIds,
    timedOutSlotIds,
    allLoaded: failedSlotIds.length === 0 && timedOutSlotIds.length === 0,
    get: (slotId) => models.get(slotId),
    getScene: (slotId) => models.get(slotId)?.scene ?? null,
    dispose: () => {
      if (disposed) return;
      disposed = true;
      disposeLoadedObjects([...orderedModels.values()].flatMap((entry) => entry.gltf ? gltfScenes(entry.gltf) : []));
    },
  };
}
