import * as THREE from "three";
import { loadActorWithContract, type ActorLoadStatus, type LoadedGlbAsset } from "./actor-loader.js";
import {
  attachSmoothOutline,
  getCelLightingController,
  type CelLightingController,
  type SmoothOutlineHandle,
} from "./cel-material.js";
import {
  alignVehicleLightBundles,
  buildFallbackVehicleModel,
  buildHeadlightHazeCones,
  buildTaillightGlowGroup,
  classifyVerifiedMaterialRole,
  createStylizedChibiDriver,
  createVerifiedRoleMaterial,
  mountSeatedDriver,
  mountVehicleWheelRig,
  refitSeatedDriverRoot,
  type SeatedDriverHandle,
  type SeatedDriverOptions,
  type VerifiedVehicleMaterialRole,
} from "./capabilities/action-driving/vehicle-presentation.js";
import {
  applyContrastPreservingStylizedRim,
  buildContactShadowMesh,
  clamp,
  collectHeroLocalBounds,
  collectMaterialPbrTextures,
  countMeshTriangles,
  isAuthoredOutline,
  readVec3,
  restoreLocalTransform,
  snapshotLocalTransform,
  upgradeTexturedMaterialForUnboundNeon,
  type HeroActorContract,
  type HeroAssetKind,
  type HeroLocalTransformSnapshot,
  type HeroLookMode,
  type HeroMotionState,
  type HeroPresentationInfo,
  type HeroRigStatus,
  type HeroWheelFallbackMode,
  type HeroWheelRigInfo,
} from "./hero-presentation-utils.js";
import { createStylizedArticulatedRig } from "./rig-ik.js";

export type {
  HeroActorContract,
  HeroAssetKind,
  HeroLookMode,
  HeroMotionState,
  HeroPresentationInfo,
  HeroRigStatus,
  HeroWheelFallbackMode,
  HeroWheelRigInfo,
} from "./hero-presentation-utils.js";

export {
  cloneHeroAssetForOpponent,
  createSignatureEffects,
  createStylizedChibiDriver,
  disposeClonedOpponent,
  mountSeatedDriver,
  type ChibiDriverOptions,
  type OpponentLiveryOptions,
  type SeatedDriverHandle,
  type SeatedDriverMountOptions,
  type SeatedDriverOptions,
  type SignatureEffectsHandle,
  type SignatureEffectsHeroState,
  type SignatureEffectsOptions,
  type SignatureEffectsStats,
} from "./capabilities/action-driving/vehicle-presentation.js";

export interface HeroPresentationOptions {
  readonly glbUrl?: string;
  /** Supply the processed .actor.json URL to apply normalization and stable rig metadata. */
  readonly contractUrl?: string;
  readonly contract?: HeroActorContract;
  /** Optional pre-built or already-loaded Object3D (adopted immediately without network fetch). */
  readonly model?: THREE.Object3D;
  readonly assetKind?: HeroAssetKind;
  readonly look?: HeroLookMode;
  /** Optional accent color applied to untextured hero material slots or fallback hero. */
  readonly accentColor?: THREE.ColorRepresentation;
  /** Keep the artist's material colors/roles rather than applying role material overrides. */
  readonly preserveAuthoredMaterials?: boolean;
  readonly targetHeight?: number;
  readonly castShadow?: boolean;
  readonly receiveShadow?: boolean;
  /** Enable selective distance-compensated ink outlines (defaults true for stylized-cel). */
  readonly outline?: boolean;
  readonly outlineColor?: THREE.ColorRepresentation;
  readonly outlineThickness?: number;
  /** Attach a radial alpha-feathered surface-conforming contact shadow quad (default true). */
  readonly contactShadow?: boolean;
  readonly contactShadowOpacity?: number;
  /** Attach vehicle headlight haze cones & emissive brake/taillight glow (delegated to action-driving; default true for vehicles). */
  readonly vehicleLights?: boolean;
  /** Behavior when a vehicle GLB is a fused single mesh with 0 separated wheel nodes. */
  readonly wheelFallback?: HeroWheelFallbackMode;
  /** Convenience flag: mount crisp rotating low-profile rim/tire accents on fused single-mesh vehicles. */
  readonly allowStaticBodyWithSpinningWheels?: boolean;
  readonly fallbackBuilder?: () => THREE.Group;
  readonly bindHumanoidPose?: boolean;
  /** Optional objectId tag applied to hero root/body so effects can auto-filter ContactBus events. */
  readonly objectId?: string;
  /** Optional vehicle seated driver mount (delegated to action-driving capability). */
  readonly driver?: boolean | SeatedDriverOptions;
  readonly lighting?: CelLightingController;
  readonly onReady?: (handle: HeroPresentationHandle) => void;
}

export interface HeroPresentationHandle {
  readonly root: THREE.Group;
  readonly body: THREE.Group;
  readonly wheelGroundGroup: THREE.Group;
  readonly contactShadow: THREE.Mesh | null;
  readonly headlightCones: THREE.Group | null;
  readonly taillightGlow: THREE.Group | null;
  readonly ready: Promise<HeroPresentationHandle>;
  readonly wheelRig: HeroWheelRigInfo;
  readonly driverHandle: SeatedDriverHandle | null;
  setMotion(motion: HeroMotionState): void;
  getHeroInfo(): HeroPresentationInfo;
  dispose(): void;
}

function disposeObjectTree(node: THREE.Object3D): void {
  const geos = new Set<THREE.BufferGeometry>();
  const mats = new Set<THREE.Material>();
  node.traverse((obj) => {
    const m = obj as THREE.Mesh;
    if (m.geometry) geos.add(m.geometry);
    if (m.material) {
      for (const mat of Array.isArray(m.material) ? m.material : [m.material]) mats.add(mat);
    }
  });
  for (const g of geos) g.dispose();
  for (const mat of mats) mat.dispose();
}

/**
 * Generic hero presentation kernel:
 * - Immediately mounts a fallback node and cleanly adopts pre-loaded or async GLB assets.
 * - Preserves baked PBR image textures, deep contrast, cast/receive shadows, and triangle-aware smooth outlines.
 * - Attaches surface-conforming feathered contact shadows.
 * - Delegates driving-specific rigs (wheels, lights, seated chibi driver, fallback vehicle) cleanly
 *   to `@pressmake/three-runtime/capabilities/action-driving`.
 */
export function createHeroPresentation(
  scene: THREE.Scene,
  opts: HeroPresentationOptions = {},
): HeroPresentationHandle {
  const look: HeroLookMode = opts.look ?? "stylized-cel";
  const assetKind: HeroAssetKind =
    opts.assetKind ??
    (opts.contract?.role === "humanoid_actor"
      ? "character"
      : opts.contract?.role === "environment_prop"
        ? "prop"
        : "vehicle");
  const lighting = opts.lighting ?? getCelLightingController(scene);
  const castShadow = opts.castShadow ?? true;
  const receiveShadow = opts.receiveShadow ?? true;
  const wantOutline = opts.outline ?? look === "stylized-cel";
  const wantContactShadow = opts.contactShadow ?? true;
  const wantVehicleLights = opts.vehicleLights ?? assetKind === "vehicle";
  const allowFallbackAccents =
    opts.allowStaticBodyWithSpinningWheels === true ||
    opts.wheelFallback === "accent-rims" ||
    opts.wheelFallback === "auto";

  const root = new THREE.Group();
  root.name = "PressMakeHeroRoot";
  root.userData.pressmakeHeroRoot = true;
  if (opts.objectId && opts.objectId.trim()) {
    root.userData.pressmakeObjectId = opts.objectId.trim();
  }
  const wheelGroundGroup = new THREE.Group();
  wheelGroundGroup.name = "PressMakeHeroWheels";
  wheelGroundGroup.userData.pressmakeWheelGroundGroup = true;
  const body = new THREE.Group();
  body.name = "PressMakeHeroBody";
  body.userData.pressmakeHeroBody = true;
  if (opts.objectId && opts.objectId.trim()) {
    body.userData.pressmakeObjectId = opts.objectId.trim();
  }
  root.add(wheelGroundGroup, body);
  scene.add(root);

  const contactShadowBundle = wantContactShadow
    ? buildContactShadowMesh(look, opts.contactShadowOpacity, assetKind === "vehicle")
    : null;
  if (contactShadowBundle) {
    contactShadowBundle.mesh.userData.pressmakeHeroExtra = "contact-shadow";
    contactShadowBundle.mesh.userData.pressmakeRole = "contact-shadow";
    root.add(contactShadowBundle.mesh);
  }

  const headlightBundle = wantVehicleLights ? buildHeadlightHazeCones(look) : null;
  if (headlightBundle) {
    headlightBundle.group.userData.pressmakeHeroExtra = "headlights";
    headlightBundle.group.userData.pressmakeRole = "vfx";
    body.add(headlightBundle.group);
  }

  const taillightBundle = wantVehicleLights ? buildTaillightGlowGroup(look) : null;
  if (taillightBundle) {
    taillightBundle.group.userData.pressmakeHeroExtra = "taillights";
    taillightBundle.group.userData.pressmakeRole = "vfx";
    body.add(taillightBundle.group);
  }

  let activeOutline: SmoothOutlineHandle | null = null;
  let appliedOutlineThickness = 0;
  let ownedMaterials: THREE.Material[] = [];
  let ownedGeometries: THREE.BufferGeometry[] = [];
  let extractedWheels: HeroLocalTransformSnapshot[] = [];
  let borrowedModelTransform: HeroLocalTransformSnapshot | null = null;
  const originalMeshes = new Map<THREE.Mesh, Pick<THREE.Mesh, "material" | "castShadow" | "receiveShadow">>();
  let brakeTargetMaterials: Array<{ mat: THREE.MeshStandardMaterial; baseEmissive: number }> = [];
  let currentLoadStatus: ActorLoadStatus = opts.model ? "loaded" : opts.glbUrl ? "loading" : "fallback";
  let activeModelNode: THREE.Object3D | null = null;
  let ownsActiveModel = false;
  let driverHandle: SeatedDriverHandle | null = null;
  let disposed = false;

  let wheelSpinRad = 0;
  let curPitch = 0;
  let curRoll = 0;

  let wheelRigState: HeroWheelRigInfo = {
    rigStatus: "static-prop",
    articulated: false,
    wheelCount: 0,
    frontWheelCount: 0,
    rearWheelCount: 0,
    wheelNodeNames: [],
    usingFallbackAccents: false,
    frontSteerPivots: [],
    wheelSpinPivots: [],
    wheelRadius: 0.34,
  };

  let heroInfoState: HeroPresentationInfo = {
    assetKind,
    rigStatus: "static-prop",
    triangleCount: 0,
    wheelCount: 0,
    texturesPreserved: 0,
    meshCount: 0,
    materialCount: 0,
    loadStatus: currentLoadStatus,
    articulatedWheels: false,
    usingFallbackAccents: false,
    outlineCount: 0,
    outlineThickness: 0,
    hasContactShadow: Boolean(contactShadowBundle),
    hasHeadlightHaze: Boolean(headlightBundle),
    hasTaillightGlow: Boolean(taillightBundle),
  };

  function cleanupPresentationExtras(): void {
    activeOutline?.dispose();
    activeOutline = null;
    appliedOutlineThickness = 0;
    extractedWheels.sort((a, b) => a.siblingIndex - b.siblingIndex).forEach(restoreLocalTransform);
    extractedWheels = [];
    for (const [mesh, original] of originalMeshes) Object.assign(mesh, original);
    originalMeshes.clear();
    wheelGroundGroup.clear();
    for (const m of ownedMaterials) m.dispose();
    ownedMaterials = [];
    for (const g of ownedGeometries) g.dispose();
    ownedGeometries = [];
    brakeTargetMaterials = [];
  }

  function adoptHeroModel(
    modelRoot: THREE.Object3D,
    loadStatus: ActorLoadStatus,
    contract: HeroActorContract | null,
    owned: boolean,
  ): void {
    if (disposed) return;
    cleanupPresentationExtras();
    if (activeModelNode && activeModelNode !== modelRoot) {
      activeModelNode.removeFromParent();
      if (ownsActiveModel) disposeObjectTree(activeModelNode);
    }

    activeModelNode = modelRoot;
    borrowedModelTransform = modelRoot === opts.model ? snapshotLocalTransform(modelRoot) : null;
    ownsActiveModel = owned;
    currentLoadStatus = loadStatus;

    body.position.set(0, 0, 0);
    body.rotation.set(0, 0, 0);
    body.add(modelRoot);

    let local = collectHeroLocalBounds(modelRoot);
    if (opts.targetHeight && opts.targetHeight > 0 && !local.modelBox.isEmpty()) {
      const height = local.modelBox.max.y - local.modelBox.min.y;
      if (height > 1e-4 && Math.abs(height - opts.targetHeight) > 0.02) {
        modelRoot.scale.multiplyScalar(opts.targetHeight / height);
        local = collectHeroLocalBounds(modelRoot);
      }
    }
    if (!local.modelBox.isEmpty() && Math.abs(local.modelBox.min.y) > 0.001) {
      modelRoot.position.y -= local.modelBox.min.y;
      local = collectHeroLocalBounds(modelRoot);
    }
    root.updateWorldMatrix(true, true);

    const preservedTextures = new Set<THREE.Texture>();
    const uniqueMaterials = new Set<THREE.Material>();
    const roleMatCache = new Map<VerifiedVehicleMaterialRole, THREE.Material>();
    const skipOutlineMeshes = new Set<THREE.Mesh>();
    let triangleCount = 0;
    let meshCount = 0;
    let boneCount = 0;
    let hasSkinnedMesh = false;
    let authoredOutlineCount = 0;
    const editableMaterials = new Map<THREE.MeshStandardMaterial, THREE.MeshStandardMaterial>();
    const editableMaterial = (original: THREE.MeshStandardMaterial) => {
      let copy = editableMaterials.get(original);
      if (!copy) {
        copy = original.clone();
        copy.onBeforeCompile = original.onBeforeCompile;
        copy.customProgramCacheKey = original.customProgramCacheKey;
        editableMaterials.set(original, copy);
        ownedMaterials.push(copy);
      }
      return copy;
    };

    const upgradeSingleMaterial = (orig: THREE.Material, mesh: THREE.Mesh): THREE.Material => {
      const pbrTextures = collectMaterialPbrTextures(orig);
      for (const tex of pbrTextures) preservedTextures.add(tex);
      const hasTextures = pbrTextures.length > 0;
      const role: VerifiedVehicleMaterialRole =
        assetKind === "vehicle" ? classifyVerifiedMaterialRole(orig.name || "", mesh.name || "") : "generic";

      if (role === "glass" || role === "headlight" || role === "taillight" || orig.transparent) {
        skipOutlineMeshes.add(mesh);
      }

      if (hasTextures) {
        if (orig instanceof THREE.MeshStandardMaterial) {
          if (look === "stylized-cel") {
            const upgraded = editableMaterial(orig);
            applyContrastPreservingStylizedRim(upgraded, lighting);
            if (role === "taillight") {
              brakeTargetMaterials.push({ mat: upgraded, baseEmissive: upgraded.emissiveIntensity || 1.4 });
            }
            uniqueMaterials.add(upgraded);
            return upgraded;
          }
          if (look === "unbound-neon") {
            const input = orig instanceof THREE.MeshPhysicalMaterial ? editableMaterial(orig) : orig;
            const upgraded = upgradeTexturedMaterialForUnboundNeon(input);
            if (upgraded !== input) ownedMaterials.push(upgraded);
            if (role === "taillight") {
              brakeTargetMaterials.push({ mat: upgraded, baseEmissive: upgraded.emissiveIntensity || 1.8 });
            }
            uniqueMaterials.add(upgraded);
            return upgraded;
          }
          const upgraded = editableMaterial(orig);
          upgraded.envMapIntensity = Math.max(upgraded.envMapIntensity ?? 1, 1.15);
          uniqueMaterials.add(upgraded);
          return upgraded;
        }
        uniqueMaterials.add(orig);
        return orig;
      }

      if (assetKind === "vehicle" && role !== "generic" && !opts.preserveAuthoredMaterials) {
        let cached = roleMatCache.get(role);
        if (!cached) {
          cached = createVerifiedRoleMaterial(role, look, scene, lighting, opts.accentColor);
          roleMatCache.set(role, cached);
          ownedMaterials.push(cached);
        }
        if (role === "taillight" && cached instanceof THREE.MeshStandardMaterial) {
          if (!brakeTargetMaterials.some((entry) => entry.mat === cached)) {
            brakeTargetMaterials.push({ mat: cached, baseEmissive: cached.emissiveIntensity });
          }
        }
        uniqueMaterials.add(cached);
        return cached;
      }

      if (orig instanceof THREE.MeshStandardMaterial) {
        if (look === "stylized-cel") {
          const upgraded = editableMaterial(orig);
          applyContrastPreservingStylizedRim(upgraded, lighting);
          uniqueMaterials.add(upgraded);
          return upgraded;
        } else if (look === "unbound-neon") {
          const input = orig instanceof THREE.MeshPhysicalMaterial ? editableMaterial(orig) : orig;
          const upgraded = upgradeTexturedMaterialForUnboundNeon(input);
          if (upgraded !== input) ownedMaterials.push(upgraded);
          uniqueMaterials.add(upgraded);
          return upgraded;
        }
      }
      uniqueMaterials.add(orig);
      return orig;
    };

    modelRoot.traverse((obj) => {
      if ((obj as THREE.Bone).isBone) boneCount += 1;
      const mesh = obj as THREE.Mesh;
      if (!mesh.isMesh) return;
      originalMeshes.set(mesh, { material: mesh.material, castShadow: mesh.castShadow, receiveShadow: mesh.receiveShadow });
      if (isAuthoredOutline(mesh)) {
        authoredOutlineCount++;
        mesh.castShadow = mesh.receiveShadow = false;
        return;
      }
      if ((mesh as THREE.SkinnedMesh).isSkinnedMesh) hasSkinnedMesh = true;
      meshCount += 1;
      triangleCount += countMeshTriangles(mesh);
      mesh.castShadow = castShadow;
      mesh.receiveShadow = receiveShadow;
      if (Array.isArray(mesh.material)) {
        mesh.material = mesh.material.map((m) => upgradeSingleMaterial(m, mesh));
      } else if (mesh.material) {
        mesh.material = upgradeSingleMaterial(mesh.material, mesh);
      }
    });

    const fullBox = local.modelBox;
    const fullCenter = fullBox.getCenter(new THREE.Vector3());
    const fullSize = fullBox.isEmpty() ? new THREE.Vector3(1.85, 1.3, 4.2) : fullBox.getSize(new THREE.Vector3());

    const wheelMount = mountVehicleWheelRig({
      modelRoot,
      local,
      contract,
      assetKind,
      look,
      hasSkinnedMesh,
      boneCount,
      meshCount,
      allowFallbackAccents,
      wheelGroundGroup,
    });
    extractedWheels = wheelMount.extractedWheels;
    ownedGeometries.push(...wheelMount.ownedGeometries);
    ownedMaterials.push(...wheelMount.ownedMaterials);
    const { rigStatus } = wheelMount;

    if (opts.driver) {
      const driverOpts: SeatedDriverOptions = typeof opts.driver === "object" ? opts.driver : {};
      const { scale: _mountScale, ...chibiCreateOpts } = driverOpts;
      if (!driverHandle) {
        const driverObj =
          driverOpts.model ??
          createStylizedChibiDriver({
            look,
            lighting,
            scene,
            ...(opts.accentColor !== undefined ? { stripeColor: opts.accentColor } : {}),
            ...chibiCreateOpts,
          });
        driverHandle = mountSeatedDriver(body, driverObj, {
          ...driverOpts,
          fitBounds: fullBox,
        });
      } else {
        if (driverHandle.root.parent !== body) body.add(driverHandle.root);
        refitSeatedDriverRoot(driverHandle.root, driverHandle.driver, body, fullBox, driverOpts);
      }
    }

    if (wantOutline && authoredOutlineCount === 0) {
      const isHighPoly = triangleCount > 15_000;
      const thickness = isHighPoly
        ? clamp(opts.outlineThickness ?? 0.56, 0.48, 0.65)
        : opts.outlineThickness ?? 0.82;
      appliedOutlineThickness = thickness;
      activeOutline = attachSmoothOutline(root, {
        scene,
        lighting,
        thickness,
        minWidth: isHighPoly ? 0.005 : 0.0075,
        maxWidth: isHighPoly ? 0.02 : 0.03,
        color: opts.outlineColor ?? "#151326",
        maxDistance: isHighPoly ? 220 : 260,
        skipTransparent: true,
        filter: (mesh) =>
          mesh !== contactShadowBundle?.mesh &&
          mesh.parent !== headlightBundle?.group &&
          mesh.parent !== taillightBundle?.group &&
          !skipOutlineMeshes.has(mesh),
      });
    }

    if (contactShadowBundle) {
      const w = Math.max(1.1, fullSize.x * 1.38);
      const d = Math.max(1.1, fullSize.z * 1.18);
      contactShadowBundle.mesh.scale.set(w, 1, d);
      contactShadowBundle.mesh.position.set(fullCenter.x, 0.022, fullCenter.z);
    }

    alignVehicleLightBundles({
      modelRoot,
      body,
      fullBox,
      fullCenter,
      fullSize,
      headlightBundle,
      taillightBundle,
    });

    root.updateWorldMatrix(true, true);
    wheelRigState = wheelMount.wheelRig;

    heroInfoState = {
      assetKind,
      rigStatus,
      triangleCount,
      wheelCount: wheelRigState.wheelCount,
      texturesPreserved: preservedTextures.size,
      meshCount,
      materialCount: uniqueMaterials.size,
      loadStatus,
      articulatedWheels: wheelRigState.articulated,
      usingFallbackAccents: wheelRigState.usingFallbackAccents,
      outlineCount: authoredOutlineCount + (activeOutline?.outlines.length ?? 0),
      outlineThickness: appliedOutlineThickness,
      hasContactShadow: Boolean(contactShadowBundle),
      hasHeadlightHaze: Boolean(headlightBundle),
      hasTaillightGlow: Boolean(taillightBundle),
    };
  }

  const createFallbackNode = (): THREE.Group => {
    if (opts.fallbackBuilder) return opts.fallbackBuilder();
    if (assetKind === "character") return createStylizedArticulatedRig();
    if (assetKind === "prop") {
      const g = new THREE.Group();
      g.name = "PressMakeFallbackProp";
      const m = new THREE.Mesh(
        new THREE.CapsuleGeometry(0.45, 0.7, 6, 12),
        new THREE.MeshStandardMaterial({ color: opts.accentColor ?? 0xd97706, roughness: 0.45 }),
      );
      m.position.y = 0.8;
      g.add(m);
      return g;
    }
    return buildFallbackVehicleModel(opts.accentColor);
  };

  let actorLoaderHandle: ReturnType<typeof loadActorWithContract> | null = null;
  let readyPromise: Promise<HeroPresentationHandle>;

  const upAxis = new THREE.Vector3(0, 1, 0);
  const tmpGroundNormal = new THREE.Vector3();
  const tmpLocalNormal = new THREE.Vector3();
  const tmpRootInvQuat = new THREE.Quaternion();
  const tmpShadowQuat = new THREE.Quaternion();

  const handle: HeroPresentationHandle = {
    root,
    body,
    wheelGroundGroup,
    contactShadow: contactShadowBundle?.mesh ?? null,
    headlightCones: headlightBundle?.group ?? null,
    taillightGlow: taillightBundle?.group ?? null,
    get ready() {
      return readyPromise;
    },
    get wheelRig() {
      return wheelRigState;
    },
    get driverHandle() {
      return driverHandle;
    },
    setMotion(motion: HeroMotionState): void {
      if (disposed) return;
      const dt = Math.max(0, Math.min(0.1, Number.isFinite(motion.dt) ? motion.dt : 0));
      const speed = Number.isFinite(motion.speed) ? motion.speed : 0;
      const steer = clamp(Number.isFinite(motion.steer) ? motion.steer! : 0, -0.65, 0.65);
      const slip = clamp(Number.isFinite(motion.slip) ? motion.slip! : 0, -1.25, 1.25);
      const brake = clamp(Number.isFinite(motion.brake) ? motion.brake! : 0, 0, 1);
      const boost = clamp(Number.isFinite(motion.boost) ? motion.boost! : 0, 0, 1);
      const reducedMotion = Boolean(motion.reducedMotion);

      const r = Math.max(0.12, wheelRigState.wheelRadius);
      wheelSpinRad += (speed / r) * dt;
      for (const sp of wheelRigState.frontSteerPivots) {
        sp.rotation.y = steer;
      }
      for (const wp of wheelRigState.wheelSpinPivots) {
        wp.rotation.x = -wheelSpinRad;
      }

      const targetPitch = reducedMotion ? 0 : clamp(boost * 0.032 - brake * 0.042, -0.06, 0.05);
      const slipWeight = clamp(Math.abs(slip) * 2.5, 0, 1);
      const rollInput = steer * (1 - slipWeight) + slip * (0.65 + 0.35 * slipWeight);
      const targetRoll = reducedMotion ? 0 : clamp(-rollInput * 0.085, -0.095, 0.095);
      const dampAlpha = dt > 0 ? 1 - Math.exp(-10 * dt) : 1;
      curPitch += (targetPitch - curPitch) * dampAlpha;
      curRoll += (targetRoll - curRoll) * dampAlpha;
      body.rotation.set(curPitch, 0, curRoll);
      body.position.y = Math.abs(curRoll) * 0.22 + Math.abs(curPitch) * 0.12;

      if (taillightBundle) {
        const baseEm = look === "unbound-neon" ? 3.0 : 2.2;
        taillightBundle.material.emissiveIntensity = baseEm + brake * 2.4;
        taillightBundle.brakeLight.intensity = look === "unbound-neon" ? 4.2 + brake * 4.5 : brake * 3.5;
      }
      for (const entry of brakeTargetMaterials) {
        entry.mat.emissiveIntensity = entry.baseEmissive + brake * 2.2;
      }

      if (contactShadowBundle && motion.groundNormal) {
        readVec3(motion.groundNormal, tmpGroundNormal);
        if (tmpGroundNormal.lengthSq() > 1e-6) {
          tmpGroundNormal.normalize();
          root.updateMatrixWorld(true);
          root.getWorldQuaternion(tmpRootInvQuat).invert();
          tmpLocalNormal.copy(tmpGroundNormal).applyQuaternion(tmpRootInvQuat).normalize();
          tmpShadowQuat.setFromUnitVectors(upAxis, tmpLocalNormal);
          contactShadowBundle.mesh.quaternion.copy(tmpShadowQuat);
        }
      }

      if (driverHandle) {
        driverHandle.update(motion);
      }

      root.updateMatrixWorld(true);
      lighting.updateHeroMatrix(root.matrixWorld);
    },
    getHeroInfo(): HeroPresentationInfo {
      return { ...heroInfoState };
    },
    dispose(): void {
      if (disposed) return;
      disposed = true;
      cleanupPresentationExtras();
      if (actorLoaderHandle) {
        actorLoaderHandle.dispose();
        actorLoaderHandle = null;
      } else if (activeModelNode && ownsActiveModel) {
        disposeObjectTree(activeModelNode);
      }
      if (borrowedModelTransform) restoreLocalTransform(borrowedModelTransform);
      else activeModelNode?.removeFromParent();
      borrowedModelTransform = null;
      activeModelNode = null;

      if (contactShadowBundle) {
        contactShadowBundle.mesh.geometry.dispose();
        (contactShadowBundle.mesh.material as THREE.Material).dispose();
        contactShadowBundle.texture.dispose();
      }
      if (headlightBundle) {
        headlightBundle.geometry.dispose();
        headlightBundle.material.dispose();
      }
      if (driverHandle) {
        driverHandle.dispose();
        driverHandle = null;
      }
      if (taillightBundle) {
        taillightBundle.geometry.dispose();
        taillightBundle.material.dispose();
      }
      root.removeFromParent();
      root.clear();
    },
  };

  if (opts.model) {
    adoptHeroModel(opts.model, "loaded", opts.contract ?? null, false);
    readyPromise = Promise.resolve(handle);
    opts.onReady?.(handle);
  } else if (opts.glbUrl) {
    const initialFallback = createFallbackNode();
    adoptHeroModel(initialFallback, "loading", opts.contract ?? null, true);

    actorLoaderHandle = loadActorWithContract({
      glbUrl: opts.glbUrl,
      ...(opts.contractUrl ? { contractUrl: opts.contractUrl } : {}),
      ...(opts.contract ? { contract: opts.contract } : {}),
      castShadow,
      receiveShadow,
      bindHumanoidPose: opts.bindHumanoidPose ?? assetKind === "character",
      fallbackBuilder: () => ({ root: new THREE.Group() }),
    });

    readyPromise = actorLoaderHandle.ready.then((asset: LoadedGlbAsset) => {
      if (disposed) return handle;
      if (asset.status === "loaded") {
        const resolvedContract = (asset.contract as HeroActorContract | null) ?? opts.contract ?? null;
        adoptHeroModel(asset.root, "loaded", resolvedContract, false);
      } else {
        currentLoadStatus = "fallback";
        heroInfoState = { ...heroInfoState, loadStatus: "fallback" };
      }
      opts.onReady?.(handle);
      return handle;
    });
  } else {
    const fallbackNode = createFallbackNode();
    adoptHeroModel(fallbackNode, "fallback", opts.contract ?? null, true);
    readyPromise = Promise.resolve(handle);
    opts.onReady?.(handle);
  }

  return handle;
}
