import * as THREE from "three";
import { GLTFLoader } from "three/addons/loaders/GLTFLoader.js";
import { createInlineDracoLoader } from "./draco-decoder.js";
import {
  createHumanoidPoseController,
  type ActorContract,
  type HumanoidPoseController,
} from "./rig-ik.js";
import {
  findWheelHubs,
  type VehicleWheelFitContract,
} from "./capabilities/action-driving/vehicle-materials.js";
import { collectHeroLocalBounds } from "./hero-presentation-utils.js";

export interface RuntimeActorContract extends ActorContract {
  readonly wheelNodes?: readonly string[];
  readonly wheelNodeIndices?: readonly number[];
  readonly wheelFit?: VehicleWheelFitContract;
  readonly meshCount?: number;
  readonly materialCount?: number;
  readonly rigStatus?: "articulated-wheels" | "skinned-rig" | "fused-single-mesh" | "static-prop";
  readonly readyForAnimation?: boolean;
}

export {
  cloneCharacterVisual,
  createCharacterAnimationController,
  type CharacterAnimationController,
  type CharacterAnimationControllerOptions,
} from "./character-controller.js";
export { attachToSocket, getSocket, resolveActorSockets, type ActorSocketResolver } from "./socket-resolver.js";

export type ActorLoadStatus = "loading" | "loaded" | "fallback";

export interface LoadedGlbAsset {
  readonly root: THREE.Group;
  readonly status: ActorLoadStatus;
  readonly sockets: Readonly<Record<string, THREE.Object3D>>;
  readonly boneCount: number;
  readonly poseController: HumanoidPoseController | null;
  readonly contract: ActorContract | null;
  /**
   * Skeletal/node animation clips authored in the GLB (`gltf.animations`). Empty for fallback roots
   * unless the fallback builder supplies its own clips. Feed into `createActorAnimationGraph(root, animations)`.
   */
  readonly animations: readonly THREE.AnimationClip[];
  dispose(): void;
}

export interface ConfiguredGltfLoaderOptions {
  /** Attach three's bundled `MeshoptDecoder` for `EXT_meshopt_compression` GLBs (default true). */
  readonly meshopt?: boolean;
  /** Attach PressMake's zero-Worker main-thread `InlineDracoLoader` for `KHR_draco_mesh_compression` GLBs (default true). */
  readonly draco?: boolean;
  readonly manager?: THREE.LoadingManager;
}

interface MeshoptDecoderLike {
  readonly supported?: boolean;
  readonly ready?: Promise<void>;
  decodeGltfBufferAsync?: (
    count: number,
    size: number,
    source: Uint8Array,
    mode: string,
    filter?: string,
  ) => Promise<Uint8Array>;
  decodeGltfBuffer?: (
    target: Uint8Array,
    count: number,
    size: number,
    source: Uint8Array,
    mode: string,
    filter?: string,
  ) => void;
}

let meshoptDecoderPromise: Promise<MeshoptDecoderLike | null> | null = null;
let cachedMeshoptDecoder: MeshoptDecoderLike | null = null;

/** Lazily resolve three's bundled meshopt WASM decoder. Resolves null when WebAssembly is unavailable. */
export function loadMeshoptDecoder(): Promise<MeshoptDecoderLike | null> {
  if (!meshoptDecoderPromise) {
    meshoptDecoderPromise = (async () => {
      try {
        const mod = (await import("three/addons/libs/meshopt_decoder.module.js")) as unknown as {
          readonly MeshoptDecoder?: MeshoptDecoderLike;
        };
        const decoder = mod.MeshoptDecoder;
        if (!decoder || decoder.supported === false) return null;
        if (decoder.ready) await decoder.ready;
        cachedMeshoptDecoder = decoder;
        return decoder;
      } catch {
        return null;
      }
    })();
  }
  return meshoptDecoderPromise;
}

function createLazyMeshoptAdapter(): MeshoptDecoderLike {
  void loadMeshoptDecoder();
  return {
    supported: true,
    get ready() {
      return loadMeshoptDecoder().then((decoder) => decoder?.ready);
    },
    async decodeGltfBufferAsync(count, size, source, mode, filter) {
      const decoder = await loadMeshoptDecoder();
      if (!decoder || decoder.supported === false) {
        throw new Error("MeshoptDecoder unavailable in this runtime");
      }
      if (decoder.decodeGltfBufferAsync) {
        return decoder.decodeGltfBufferAsync(count, size, source, mode, filter);
      }
      if (decoder.decodeGltfBuffer) {
        if (decoder.ready) await decoder.ready;
        const out = new Uint8Array(count * size);
        decoder.decodeGltfBuffer(out, count, size, source, mode, filter);
        return out;
      }
      throw new Error("MeshoptDecoder missing decode implementation");
    },
  };
}

/**
 * Synchronously create a `GLTFLoader` with PressMake's standard decoders attached. Meshopt- and
 * Draco-compressed assets decode lazily on the main thread through three's bundled WASM decoders
 * without Web Workers or delaying `loadAsync()`; when WebAssembly is unavailable, plain GLBs still
 * load cleanly.
 */
export function createConfiguredGltfLoader(options: ConfiguredGltfLoaderOptions = {}): GLTFLoader {
  const loader = new GLTFLoader(options.manager);
  if (options.meshopt !== false) {
    if (cachedMeshoptDecoder) {
      loader.setMeshoptDecoder(cachedMeshoptDecoder as Parameters<GLTFLoader["setMeshoptDecoder"]>[0]);
    } else if (typeof WebAssembly === "object") {
      loader.setMeshoptDecoder(createLazyMeshoptAdapter() as Parameters<GLTFLoader["setMeshoptDecoder"]>[0]);
    }
  }
  if (options.draco !== false && typeof WebAssembly === "object") {
    loader.setDRACOLoader(
      createInlineDracoLoader(options.manager) as unknown as Parameters<GLTFLoader["setDRACOLoader"]>[0],
    );
  }
  return loader;
}

const defaultGltfLoadAsync = GLTFLoader.prototype.loadAsync;
const defaultGltfLoad = GLTFLoader.prototype.load;

export function loadConfiguredGlb(
  loader: GLTFLoader, url: string, signal: AbortSignal,
): ReturnType<GLTFLoader["loadAsync"]> {
  if (signal.aborted) {
    try { signal.throwIfAborted(); }
    catch (err) { return Promise.reject(err); }
  }
  if (loader.loadAsync !== defaultGltfLoadAsync || loader.load !== defaultGltfLoad) {
    try { return loader.loadAsync(url); }
    catch (err) { return Promise.reject(err); }
  }
  return (async () => {
    const response = await fetch(url, { signal });
    if (!response.ok) throw new Error(`Model request failed (${response.status})`);
    const bytes = await response.arrayBuffer();
    signal.throwIfAborted();
    return loader.parseAsync(bytes, THREE.LoaderUtils.extractUrlBase(url));
  })();
}

export interface LoadActorWithContractOptions {
  readonly glbUrl: string;
  readonly contractUrl?: string;
  readonly contract?: ActorContract;
  readonly fallbackBuilder?: () => {
    root: THREE.Group;
    sockets?: Record<string, THREE.Object3D>;
    poseController?: HumanoidPoseController | null;
    boneCount?: number;
    animations?: readonly THREE.AnimationClip[];
  };
  readonly castShadow?: boolean;
  /** Attach the meshopt decoder to the GLTFLoader (default true). */
  readonly meshopt?: boolean;
  /** Attach the zero-Worker inline Draco decoder to the GLTFLoader (default true). */
  readonly draco?: boolean;
  readonly receiveShadow?: boolean;
  readonly bindHumanoidPose?: boolean;
  readonly onReady?: (asset: LoadedGlbAsset) => void;
  readonly signal?: AbortSignal;
  readonly loadTimeoutMs?: number;
}

function collectNamedSockets(root: THREE.Object3D): Record<string, THREE.Object3D> {
  const sockets: Record<string, THREE.Object3D> = {};
  root.traverse((obj) => {
    if (obj.name && /^(?:Socket_|Mount_|Anchor_)/i.test(obj.name)) {
      sockets[obj.name] = obj;
    }
  });
  return sockets;
}

function countSceneBones(root: THREE.Object3D): number {
  let count = 0;
  root.traverse((obj) => {
    if ((obj as THREE.Bone).isBone) count += 1;
  });
  return count;
}

function disposeObjectTrees(roots: readonly THREE.Object3D[]): void {
  const geometries = new Set<THREE.BufferGeometry>();
  const materials = new Set<THREE.Material>();
  const textures = new Set<THREE.Texture>();
  const skeletons = new Set<THREE.Skeleton>();
  const instances = new Set<THREE.InstancedMesh>();
  for (const root of roots) {
    root.traverse((obj) => {
      const mesh = obj as THREE.Mesh;
      if (mesh.geometry) geometries.add(mesh.geometry);
      if (mesh.material) {
        for (const material of Array.isArray(mesh.material) ? mesh.material : [mesh.material]) materials.add(material);
      }
      if ((obj as THREE.SkinnedMesh).isSkinnedMesh) {
        const skeleton = (obj as THREE.SkinnedMesh).skeleton;
        if (skeleton) skeletons.add(skeleton);
      }
      if ((obj as THREE.InstancedMesh).isInstancedMesh) instances.add(obj as THREE.InstancedMesh);
    });
  }
  const collectTexture = (value: unknown): void => {
    if (value instanceof THREE.Texture) textures.add(value);
    if (Array.isArray(value)) for (const item of value) if (item instanceof THREE.Texture) textures.add(item);
  };
  for (const material of materials) {
    for (const property of Object.values(material)) collectTexture(property);
    if (material instanceof THREE.ShaderMaterial) {
      for (const uniform of Object.values(material.uniforms)) collectTexture(uniform.value);
    }
  }
  for (const instance of instances) instance.dispose();
  for (const skeleton of skeletons) skeleton.dispose();
  for (const g of geometries) g.dispose();
  for (const t of textures) t.dispose();
  for (const m of materials) m.dispose();
}

function disposeOnce(roots: readonly THREE.Object3D[]): () => void {
  let disposed = false;
  return () => {
    if (disposed) return;
    disposed = true;
    disposeObjectTrees(roots);
  };
}

function validateActorContract(value: unknown): ActorContract {
  const record = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === "object" && !Array.isArray(v);
  const finite = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
  if (!record(value) || value.schemaVersion !== 1 || typeof value.actorId !== "string" || !value.actorId.trim() ||
      (value.role !== "humanoid_actor" && value.role !== "creature_actor" && value.role !== "vehicle_prop" && value.role !== "environment_prop") ||
      !finite(value.heightMeters) || value.heightMeters <= 0 ||
      !finite(value.recommendedScale) || value.recommendedScale <= 0 || !finite(value.pivotOffsetY) ||
      typeof value.pivotGrounded !== "boolean" || !finite(value.jointCount) ||
      !Number.isSafeInteger(value.jointCount) || value.jointCount < 0 ||
      !record(value.boneMap) || !Object.values(value.boneMap).every(name => typeof name === "string" && name.trim()) ||
      !record(value.sockets)) {
    throw new Error("Invalid actor contract");
  }
  if (value.facingYawDeg !== undefined && !finite(value.facingYawDeg)) {
    throw new Error("Invalid actor contract facingYawDeg");
  }
  if (value.localLeftAxis !== undefined && (!Array.isArray(value.localLeftAxis) || value.localLeftAxis.length !== 3 ||
      !value.localLeftAxis.every(finite) || Math.hypot(...value.localLeftAxis) < 1e-4)) {
    throw new Error("Invalid actor contract localLeftAxis");
  }
  if (value.socketMap !== undefined && (!record(value.socketMap) ||
      !Object.entries(value.socketMap).every(([key, name]) => key.trim() && typeof name === "string" && name.trim()))) {
    throw new Error("Invalid actor contract socketMap");
  }
  if (value.wheelNodeIndices !== undefined && (!Array.isArray(value.wheelNodeIndices) ||
      !value.wheelNodeIndices.every(index => Number.isSafeInteger(index) && index >= 0) ||
      new Set(value.wheelNodeIndices).size !== value.wheelNodeIndices.length)) {
    throw new Error("Invalid actor contract wheel node identities");
  }
  if (value.wheelFit !== undefined) {
    const wf = value.wheelFit;
    const vec3 = (v: unknown): boolean => Array.isArray(v) && v.length === 3 && v.every(finite);
    const validSources = new Set([
      "separated-wheel-nodes",
      "glb-wheel-nodes",
      "connected-component-analysis",
      "lower-quadrant-estimate",
    ]);
    const validSlots = new Set(["FL", "FR", "RL", "RR", "F", "R", "ML", "MR", "M1L", "M1R", "M2L", "M2R"]);
    if (!record(wf) ||
        wf.coordinateSpace !== "actor-local" ||
        !validSources.has(String(wf.source)) ||
        typeof wf.articulated !== "boolean" ||
        typeof wf.glbSha256 !== "string" || !/^[a-f0-9]{64}$/i.test(wf.glbSha256) ||
        !finite(wf.confidence) || wf.confidence < 0 || wf.confidence > 1 ||
        !Array.isArray(wf.wheels)) {
      throw new Error("Invalid actor contract wheelFit");
    }
    for (const w of wf.wheels) {
      const aabb = record(w) ? w.aabb : undefined;
      if (!record(w) ||
          typeof w.slot !== "string" || !validSlots.has(w.slot) ||
          typeof w.front !== "boolean" ||
          (w.side !== "left" && w.side !== "right" && w.side !== "center") ||
          !vec3(w.center) || !finite(w.radius) || w.radius <= 0 ||
          !finite(w.width) || w.width <= 0 ||
          !vec3(w.axis) || Math.hypot(...(w.axis as [number, number, number])) < 1e-4 ||
          !record(aabb) || !vec3(aabb.min) || !vec3(aabb.max) ||
          !finite(w.confidence) || w.confidence < 0 || w.confidence > 1 ||
          !validSources.has(String(w.source))) {
        throw new Error("Invalid actor contract wheelFit entry");
      }
    }
  }
  for (const name of ["footLeft", "footRight", "backpack", "handRight", "head"]) {
    const socket = value.sockets[name];
    if (!Array.isArray(socket) || socket.length !== 3 || ![socket[0], socket[1], socket[2]].every(finite)) {
      throw new Error("Invalid actor contract socket: " + name);
    }
  }
  return value as unknown as RuntimeActorContract;
}

/**
 * Verifies loaded vehicle GLB geometry against its contract so legacy/buggy sidecars that marked
 * fused single-mesh or wheel-less vehicles as `readyForAnimation: true` are honestly downgraded
 * instead of driving dead wheels.
 */
function reconcileVehicleContractWithLoadedScene(
  contract: RuntimeActorContract | null,
  inner: THREE.Object3D,
): RuntimeActorContract | null {
  if (!contract || contract.role !== "vehicle_prop") return contract;
  let meshCount = 0;
  let hasSkinnedMesh = false;
  const wheelNodeIndices = new Set(Array.isArray(contract.wheelNodeIndices) ? contract.wheelNodeIndices : []);
  const local = collectHeroLocalBounds(inner);
  const declaredNodes: THREE.Object3D[] = [];
  inner.traverse((obj) => {
    const mesh = obj as THREE.Mesh;
    if (mesh.isMesh) meshCount += 1;
    if ((obj as THREE.SkinnedMesh).isSkinnedMesh) hasSkinnedMesh = true;
    if (obj === inner) return;
    const nodeIdx = obj.userData.pressmakeGlbNodeIndex;
    if (typeof nodeIdx === "number" && wheelNodeIndices.has(nodeIdx) && !local.bounds.get(obj)?.isEmpty()) {
      declaredNodes.push(obj);
    }
  });
  // Four-wheel cars use the same geometry/axle validation as the mount path. Other layouts need
  // the verified Core sidecar and distinct visible glTF nodes, including a separate chassis.
  const declaredCount = wheelNodeIndices.size;
  const hasOtherVerifiedLayout = contract.wheelFit?.articulated === true &&
    (declaredCount === 2 || declaredCount === 6 || declaredCount === 8) &&
    declaredNodes.length === declaredCount && meshCount > declaredCount;
  const hasRealArticulatedWheels = hasOtherVerifiedLayout || findWheelHubs(inner, local, contract, true).length === 4;
  if (hasRealArticulatedWheels || hasSkinnedMesh) {
    return contract;
  }
  const honestRigStatus = meshCount <= 1 ? "fused-single-mesh" : "static-prop";
  const needsDowngrade =
    contract.readyForAnimation === true ||
    contract.rigStatus === "articulated-wheels" ||
    contract.wheelFit?.articulated === true ||
    (contract.wheelNodes?.length ?? 0) > 0;
  if (!needsDowngrade) return contract;
  return {
    ...contract,
    readyForAnimation: false,
    rigStatus: honestRigStatus,
    wheelNodes: [],
    wheelNodeIndices: [],
    ...(contract.wheelFit ? { wheelFit: { ...contract.wheelFit, articulated: false } } : {}),
  };
}

/**
 * Browser-safe GLB + `.actor.json` sidecar loader.
 * Immediately mounts a synchronous placeholder/fallback root so first-frame rendering never stalls,
 * then asynchronously swaps in the verified normalized GLB with exact contract scale/pivot, named sockets,
 * and automatic HumanoidPoseController binding.
 */
export function loadActorWithContract(opts: LoadActorWithContractOptions): {
  readonly container: THREE.Group;
  getState(): LoadedGlbAsset;
  readonly ready: Promise<LoadedGlbAsset>;
  dispose(): void;
} {
  const container = new THREE.Group();
  let disposed = false;
  const controller = new AbortController();
  let suppliedContract: ActorContract | null = null;
  let invalidContract = false;
  if (opts.contract !== undefined) {
    try { suppliedContract = validateActorContract(opts.contract); }
    catch { invalidContract = true; }
  }

  const fallback = opts.fallbackBuilder?.();
  const fallbackRoot = fallback?.root ?? new THREE.Group();
  container.add(fallbackRoot);

  let activeState: LoadedGlbAsset = {
    root: fallbackRoot,
    status: "loading",
    sockets: fallback?.sockets ?? collectNamedSockets(fallbackRoot),
    boneCount: fallback?.boneCount ?? countSceneBones(fallbackRoot),
    poseController: fallback?.poseController ?? null,
    contract: suppliedContract,
    animations: fallback?.animations ? [...fallback.animations] : [],
    dispose: disposeOnce([fallbackRoot]),
  };

  let resolveReady!: (asset: LoadedGlbAsset) => void;
  const ready = new Promise<LoadedGlbAsset>((resolve) => { resolveReady = resolve; });
  let settled = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const settle = () => {
    if (settled) return;
    settled = true;
    clearTimeout(timer);
    opts.signal?.removeEventListener("abort", abortLoad);
    if (activeState.status === "loading") activeState = { ...activeState, status: "fallback" };
    resolveReady(activeState);
    if (!disposed) {
      try { void Promise.resolve(opts.onReady?.(activeState)).catch(() => {}); }
      catch { /* Notification code cannot change the load result. */ }
    }
  };
  const abortLoad = () => {
    controller.abort();
    settle();
  };
  void (async () => {
    if (invalidContract || typeof fetch !== "function" || typeof window === "undefined") {
      settle();
      return;
    }
    if (opts.signal?.aborted) {
      abortLoad();
      return;
    }
    opts.signal?.addEventListener("abort", abortLoad, { once: true });
    const timeout = opts.loadTimeoutMs;
    timer = setTimeout(abortLoad, timeout !== undefined && Number.isFinite(timeout) && timeout >= 0
      ? Math.min(timeout, 2_147_483_647)
      : 8_000);

    let preparedScenes: readonly THREE.Object3D[] = [];
    try {
      let contract = suppliedContract;
      if (!contract && opts.contractUrl) {
        const cRes = await fetch(opts.contractUrl, { credentials: "omit", signal: controller.signal });
        if (!cRes.ok) throw new Error(`Actor contract request failed (${cRes.status})`);
        contract = validateActorContract(await cRes.json());
      }

      if (controller.signal.aborted) return;
      const loader = createConfiguredGltfLoader({
        meshopt: opts.meshopt ?? true,
        draco: opts.draco ?? true,
      });
      const gltf = await loadConfiguredGlb(loader, opts.glbUrl, controller.signal);
      preparedScenes = [...new Set([gltf.scene, ...gltf.scenes])];
      if (controller.signal.aborted) return;

      const modelRoot = new THREE.Group();
      modelRoot.name = "pressmake_actor_root";
      modelRoot.rotation.y = THREE.MathUtils.degToRad((contract?.facingYawDeg ?? 0) % 360);
      const inner = gltf.scene;
      inner.traverse((obj) => {
        const nodeIndex = gltf.parser.associations?.get(obj)?.nodes;
        if (nodeIndex !== undefined) {
          obj.userData.pressmakeGlbNodeIndex = nodeIndex;
          const nodeName: unknown = gltf.parser.json?.nodes?.[nodeIndex]?.name;
          if (typeof nodeName === "string") obj.userData.pressmakeGlbNodeName = nodeName;
        }
        const mesh = obj as THREE.Mesh;
        if (mesh.isMesh) {
          mesh.castShadow = opts.castShadow ?? true;
          mesh.receiveShadow = opts.receiveShadow ?? true;
        }
      });

      modelRoot.add(inner);

      const reconciledContract = reconcileVehicleContractWithLoadedScene(contract as RuntimeActorContract | null, inner);
      const boneCount = countSceneBones(inner);
      const poseController = opts.bindHumanoidPose && boneCount >= 6
        ? createHumanoidPoseController(modelRoot, reconciledContract ?? undefined)
        : null;
      if (!poseController && reconciledContract) {
        modelRoot.scale.setScalar(reconciledContract.recommendedScale);
        modelRoot.position.y = reconciledContract.pivotOffsetY;
      }
      const root = poseController?.root ?? modelRoot;
      const nextState: LoadedGlbAsset = {
        root,
        status: "loaded",
        sockets: collectNamedSockets(root),
        boneCount: poseController ? Math.max(boneCount, poseController.bones.size) : boneCount,
        poseController,
        contract: reconciledContract,
        animations: Array.isArray(gltf.animations) ? [...gltf.animations] : [],
        dispose: disposeOnce([root, ...preparedScenes]),
      };
      const previous = activeState;
      container.remove(fallbackRoot);
      container.add(root);
      activeState = nextState;
      preparedScenes = [];
      previous.dispose();
    } catch {
      // Keep the fallback mounted when a remote asset or its contract cannot be loaded.
    } finally {
      try { disposeObjectTrees(preparedScenes); } finally { settle(); }
    }
  })().catch(settle);

  return {
    container,
    getState: () => activeState,
    ready,
    dispose() {
      if (disposed) return;
      disposed = true;
      abortLoad();
      activeState.dispose();
      container.clear();
    },
  };
}

export interface SeatedPilotTelemetry {
  readonly activeBoneCount: number;
  readonly animatedBoneDelta: number;
  /** True 3D Euclidean attachment error (meters) between pilot pelvis/hands and skiff seat/grip sockets. */
  readonly attachmentErrorMeters: number | null;
}

/**
 * Mounts an articulated pilot rig into a vehicle's authored sockets (`Socket_Seat`, `Socket_Grip_L`,
 * `Socket_Grip_R`) and drives expressive seated leaning, crest-trim crouching, and wave-shock compression
 * while measuring true 3D socket attachment residuals.
 */
export function updateSeatedPilotOnVehicle(params: {
  pilotContainer: THREE.Object3D;
  poseController: HumanoidPoseController | null;
  seatSocket: THREE.Object3D | null;
  gripLeftSocket: THREE.Object3D | null;
  gripRightSocket: THREE.Object3D | null;
  carveAngle: number;
  speed: number;
  trimming: boolean;
  boosting: boolean;
  onWater: boolean;
  landingCompression: number;
  time: number;
  dt: number;
}): SeatedPilotTelemetry {
  const {
    pilotContainer,
    poseController,
    seatSocket,
    gripLeftSocket,
    gripRightSocket,
    carveAngle,
    speed,
    trimming,
    boosting,
    onWater,
    landingCompression,
    time,
    dt,
  } = params;

  const seatPos = new THREE.Vector3();
  const parent = pilotContainer.parent;
  if (seatSocket) {
    seatSocket.updateWorldMatrix(true, false);
    seatSocket.getWorldPosition(seatPos);
    seatSocket.getWorldQuaternion(pilotContainer.quaternion);
    if (parent) {
      parent.updateWorldMatrix(true, false);
      pilotContainer.position.copy(parent.worldToLocal(seatPos.clone()));
      const parentRotation = parent.getWorldQuaternion(new THREE.Quaternion());
      pilotContainer.quaternion.premultiply(parentRotation.invert());
    } else {
      pilotContainer.position.copy(seatPos);
    }
  }

  let animatedBoneDelta = 0;
  let activeBoneCount = 0;
  let attachmentErrorMeters: number | null = null;

  if (poseController) {
    const pose = poseController.update(
      {
        speed,
        carveAngle,
        grounded: false,
        airTime: onWater ? 0 : 0.35,
        boosting: boosting || trimming,
        landingCompression: landingCompression + (trimming ? 0.35 : 0),
        time,
      },
      dt,
    );
    activeBoneCount = pose.activeBoneCount;
    animatedBoneDelta = pose.animatedBoneDelta;

    // Bend legs into athletic standing/crouched hydrofoil stance & reach hands cleanly toward handlebars
    const crouch = (trimming ? 0.42 : 0.16) + landingCompression * 0.25;
    const thighL = poseController.bones.get("thigh_l");
    const thighR = poseController.bones.get("thigh_r");
    const calfL = poseController.bones.get("calf_l");
    const calfR = poseController.bones.get("calf_r");
    if (thighL && thighR && calfL && calfR) {
      thighL.rotation.x = -0.35 - crouch * 0.55;
      thighR.rotation.x = -0.35 - crouch * 0.55;
      calfL.rotation.x = 0.48 + crouch * 0.72;
      calfR.rotation.x = 0.48 + crouch * 0.72;
    }

    const pelvis = poseController.bones.get("hips");
    if (seatSocket && pelvis) {
      const pelvisLocal = pelvis.getWorldPosition(new THREE.Vector3());
      if (parent) parent.worldToLocal(pelvisLocal);
      pilotContainer.position.add(pilotContainer.position.clone().sub(pelvisLocal));
    }

    // Solve true 2-bone analytic arm IK so left/right hands genuinely lock onto handlebar grip sockets
    const solveArmIk = (
      side: "l" | "r",
      gripSocket: THREE.Object3D | null,
    ): void => {
      if (!gripSocket) return;
      const upper = poseController.bones.get(`upperarm_${side}`);
      const lower = poseController.bones.get(`lowerarm_${side}`);
      const hand = poseController.bones.get(`hand_${side}`);
      if (!upper || !lower || !hand) return;

      const shoulder = new THREE.Vector3();
      const elbow = new THREE.Vector3();
      const wrist = new THREE.Vector3();
      const target = new THREE.Vector3();
      upper.getWorldPosition(shoulder);
      lower.getWorldPosition(elbow);
      hand.getWorldPosition(wrist);
      gripSocket.getWorldPosition(target);

      const len1 = shoulder.distanceTo(elbow);
      const len2 = elbow.distanceTo(wrist);
      const axis = target.clone().sub(shoulder);
      const rawDist = axis.length();
      if (rawDist < 1e-5 || len1 < 1e-4 || len2 < 1e-4) return;
      const clampedDist = Math.max(Math.abs(len1 - len2) + 1e-4, Math.min(len1 + len2 - 1e-4, rawDist));
      axis.divideScalar(rawDist);

      // Elbow bends slightly outward and downward in vehicle space
      const bendDir = new THREE.Vector3(side === "l" ? -0.65 : 0.65, -0.72, 0.22)
        .transformDirection(pilotContainer.matrixWorld)
        .normalize();
      bendDir.addScaledVector(axis, -bendDir.dot(axis));
      if (bendDir.lengthSq() < 1e-5) {
        bendDir.set(Math.abs(axis.x) < 0.9 ? 1 : 0, Math.abs(axis.x) < 0.9 ? 0 : 1, 0);
        bendDir.addScaledVector(axis, -bendDir.dot(axis));
      }
      bendDir.normalize();

      const along = (len1 * len1 - len2 * len2 + clampedDist * clampedDist) / (2 * clampedDist);
      const perp = Math.sqrt(Math.max(0, len1 * len1 - along * along));
      const elbowGoal = shoulder.clone().addScaledVector(axis, along).addScaledVector(bendDir, perp);

      const aimBone = (bone: THREE.Object3D, childPos: THREE.Vector3, bonePos: THREE.Vector3, aimPos: THREE.Vector3) => {
        const curDir = childPos.clone().sub(bonePos).normalize();
        const wantDir = aimPos.clone().sub(bonePos).normalize();
        if (curDir.lengthSq() < 1e-6 || wantDir.lengthSq() < 1e-6) return;
        const deltaWorld = new THREE.Quaternion().setFromUnitVectors(curDir, wantDir);
        const parentQuat = new THREE.Quaternion();
        bone.parent?.getWorldQuaternion(parentQuat);
        const curWorld = new THREE.Quaternion();
        bone.getWorldQuaternion(curWorld);
        const nextWorld = deltaWorld.multiply(curWorld);
        bone.quaternion.copy(parentQuat.invert().multiply(nextWorld));
        bone.updateWorldMatrix(true, true);
      };

      aimBone(upper, elbow, shoulder, elbowGoal);
      lower.getWorldPosition(elbow);
      hand.getWorldPosition(wrist);
      aimBone(lower, wrist, elbow, target);
    };

    solveArmIk("l", gripLeftSocket);
    solveArmIk("r", gripRightSocket);

    const errors: number[] = [];
    const targets = [
      [seatSocket, pelvis],
      [gripLeftSocket, poseController.bones.get("hand_l")],
      [gripRightSocket, poseController.bones.get("hand_r")],
    ] as const;
    for (const [socket, joint] of targets) {
      if (!socket) continue;
      if (!joint) {
        errors.length = 0;
        break;
      }
      const actual = joint.getWorldPosition(new THREE.Vector3());
      const intended = socket.getWorldPosition(new THREE.Vector3());
      errors.push(actual.distanceTo(intended));
    }
    if (errors.length) attachmentErrorMeters = Math.max(...errors);
  }

  return {
    activeBoneCount,
    animatedBoneDelta,
    attachmentErrorMeters,
  };
}
