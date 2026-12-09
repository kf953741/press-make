import { existsSync, lstatSync, renameSync, unlinkSync } from "node:fs";
import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  ACTOR_BUDGET_TIERS,
  MODEL3D_DRACO_DEFAULT,
  assertSafeRelativePosixPath,
  assertTrackedSourcePath,
  AssetsManifestSchema,
  isOfflineArtSourcePath,
  type ActorBudgetTier,
  type GlbRuntimeProfile,
  type Model3dAssetTier,
} from "@pressmake/protocol";
import { sha256Hex } from "@pressmake/protocol/node";
import {
  buildBlenderChildEnv,
  discoverBlenderCli,
  runProcessCollect,
  type BlenderSpawnSpec,
} from "./blender-tools.js";
import { findModel3dSlotsAtPath } from "./glb-generator.js";
import {
  collectGltfSceneNodes, DEFAULT_MAX_GLB_FILE_BYTES, inspectGlbBufferAsync, inspectGlbTextures,
  readGlbDocument, visitGltfPositionBounds, type GlbInspectionReport,
} from "./glb.js";
import {
  classifyModel3dAssetTier,
  createConfiguredNodeIO,
  extractGlbBinSha256,
  inspectGlbDracoCoverage,
  inspectGlbTextureAudit,
  normalizeDracoGlbViaJsonRootTrs,
  optimizeGlbZeroBlender,
  readOptimizationDocument,
  type GlbDracoCoverageReport,
  type GlbTextureAuditEntry,
} from "./glb-wasm-optimizer.js";
import {
  buildWheelFitFromDetectedNodes,
  estimateVehicleWheelFitFromDoc,
  separateVehicleWheelsZeroBlender,
  type ActorWheelFit,
  type ActorWheelFitEntry,
  type SeparateVehicleWheelsOptions,
  type SeparateVehicleWheelsResult,
  type VehicleWheelFitSource,
  type VehicleWheelSeparationStatus,
  type VehicleWheelSlotId,
} from "./vehicle-wheel-separation.js";

export {
  buildWheelFitFromDetectedNodes,
  estimateVehicleWheelFitFromDoc,
  separateVehicleWheelsZeroBlender,
  type ActorWheelFit,
  type ActorWheelFitEntry,
  type SeparateVehicleWheelsOptions,
  type SeparateVehicleWheelsResult,
  type VehicleWheelFitSource,
  type VehicleWheelSeparationStatus,
  type VehicleWheelSlotId,
};
import { createAccessorReader } from "./gltf-accessors.js";
import {
  runLocalHumanoidAutoRig,
  runLocalHumanoidAutoRigInWorker,
  type LandmarkOverrides,
  type LocalHumanoidRigResult,
  type LocalRigOutcomeStatus,
  type LocalRigReasonCode,
} from "./humanoid-rig/index.js";
import { inspectGlbSmoothNormals } from "./kitbash-pipeline.js";
import {
  ensureParentDirsNoSymlink,
  assertNoSymlinkPathSync,
  createRestrictedWorkspaceOps,
  readRegularFileBounded,
  withWorkspaceFileLocks,
  resolveWorkspacePath,
  WorkspaceFileHashConflictError,
} from "./sandbox.js";

const CORE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
export function resolveActorScriptPath(configuredScriptPath?: string): string {
  const resources = (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath;
  const script = "process_actor_glb.py";
  const candidates = [configuredScriptPath, process.env.PRESSMAKE_PROCESS_ACTOR_SCRIPT,
    resources && path.join(resources, "pressmake-runtime", "scripts", script),
    path.resolve(path.dirname(process.argv[1] ?? process.execPath), "../scripts", script),
    path.join(CORE_ROOT, "scripts", script)];
  for (const candidate of candidates) {
    if (candidate && path.isAbsolute(candidate) && !candidate.split(/[\\/]/).some(part => part.toLowerCase() === "app.asar")
        && existsSync(candidate) && lstatSync(candidate).isFile()) return candidate;
  }
  throw new Error("Cannot locate the unpacked PressMake actor processor");
}

export type ActorRole = "humanoid_actor" | "creature_actor" | "vehicle_prop" | "environment_prop";
export type ActorStylePreset = "pbr" | "cel-stylized";
export type ActorStyleMode = "stylized-cel" | "unbound-neon" | "pbr";
export type ActorRigStatus = "articulated-wheels" | "skinned-rig" | "fused-single-mesh" | "static-prop";
export type ActorRigRoute = "local-autorig" | "cloud-rig" | "existing-rig" | "blender-rig" | "static-preview";

export interface RigidAttachmentBinding {
  meshName: string;
  bone: string;
}

export interface ActorContractFile {
  schemaVersion: 1;
  actorId: string;
  role: ActorRole;
  stylePreset: ActorStylePreset;
  styleMode?: ActorStyleMode;
  hasSmoothNormals?: boolean;
  wheelNodes?: string[];
  wheelNodeIndices?: number[];
  wheelFit?: ActorWheelFit;
  meshCount?: number;
  materialCount?: number;
  rigStatus?: ActorRigStatus;
  rigRoute?: ActorRigRoute;
  rigOutcome?: LocalRigOutcomeStatus;
  rigReasonCodes?: LocalRigReasonCode[];
  rigAlgorithmVersion?: string;
  motionPackVersion?: string;
  landmarkRevision?: string;
  clipMap?: Record<string, string>;
  perSlotClipSource?: Record<string, "local-cc0-pack" | "none">;
  rigidAttachments?: RigidAttachmentBinding[];
  sourceGlbPath: string;
  sourceGlbSha256: string;
  originalSourceGlbSha256?: string;
  heightMeters: number;
  recommendedScale: number;
  pivotOffsetY: number;
  pivotGrounded: boolean;
  facingYawDeg?: number;
  localLeftAxis?: [number, number, number];
  skinCount: number;
  jointCount: number;
  hasSkinningAttributes: boolean;
  humanoidRigCoverage: number;
  readyForAnimation: boolean;
  boneMap: Record<string, string>;
  socketMap?: Record<string, string>;
  sockets: {
    footLeft: [number, number, number];
    footRight: [number, number, number];
    backpack: [number, number, number];
    handRight: [number, number, number];
    head: [number, number, number];
  };
  collider: {
    kind: "capsule" | "box";
    radius: number;
    height: number;
    width: number;
    depth: number;
  };
  pipelineVersion: string;
  warnings: string[];
}

export function validateActorContractFile(raw: unknown): ActorContractFile {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error("Invalid actor contract: expected object");
  }
  const c = raw as Record<string, unknown>;
  if (c.schemaVersion !== 1 || typeof c.actorId !== "string" || !c.actorId.trim()) {
    throw new Error("Invalid actor contract: missing schemaVersion=1 or actorId");
  }
  if (c.role !== "humanoid_actor" && c.role !== "creature_actor" && c.role !== "vehicle_prop" && c.role !== "environment_prop") {
    throw new Error(`Invalid actor contract role: ${String(c.role)}`);
  }
  if (typeof c.heightMeters !== "number" || !Number.isFinite(c.heightMeters) || c.heightMeters <= 0) {
    throw new Error("Invalid actor contract heightMeters");
  }
  if (typeof c.sourceGlbSha256 !== "string" || !/^[a-f0-9]{64}$/i.test(c.sourceGlbSha256)) {
    throw new Error("Invalid actor contract sourceGlbSha256");
  }
  if (
    c.originalSourceGlbSha256 !== undefined &&
    (typeof c.originalSourceGlbSha256 !== "string" || !/^[a-f0-9]{64}$/i.test(c.originalSourceGlbSha256))
  ) {
    throw new Error("Invalid actor contract originalSourceGlbSha256");
  }
  if (
    c.rigRoute !== undefined &&
    !["local-autorig", "cloud-rig", "existing-rig", "blender-rig", "static-preview"].includes(String(c.rigRoute))
  ) {
    throw new Error("Invalid actor contract rigRoute");
  }
  if (
    c.rigOutcome !== undefined &&
    !["verified", "needs-pins", "static-preview", "failed"].includes(String(c.rigOutcome))
  ) {
    throw new Error("Invalid actor contract rigOutcome");
  }
  if (
    c.rigReasonCodes !== undefined &&
    (!Array.isArray(c.rigReasonCodes) || !c.rigReasonCodes.every((code) => typeof code === "string" && code.trim().length > 0))
  ) {
    throw new Error("Invalid actor contract rigReasonCodes");
  }
  if (
    c.clipMap !== undefined &&
    (!c.clipMap || typeof c.clipMap !== "object" || Array.isArray(c.clipMap) ||
      !Object.entries(c.clipMap).every(([k, v]) => k.trim() && typeof v === "string" && v.trim()))
  ) {
    throw new Error("Invalid actor contract clipMap");
  }
  if (c.perSlotClipSource !== undefined &&
      (!c.perSlotClipSource || typeof c.perSlotClipSource !== "object" || Array.isArray(c.perSlotClipSource) ||
        !Object.entries(c.perSlotClipSource).every(([slot, source]) => slot.trim() && (source === "local-cc0-pack" || source === "none")))) {
    throw new Error("Invalid actor contract perSlotClipSource");
  }
  const finite = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
  if (!finite(c.recommendedScale) || c.recommendedScale <= 0 || !finite(c.pivotOffsetY)) throw new Error("Invalid actor scale or pivot");
  if (c.facingYawDeg !== undefined && !finite(c.facingYawDeg)) throw new Error("Invalid actor facingYawDeg");
  if (c.localLeftAxis !== undefined && (!Array.isArray(c.localLeftAxis) || c.localLeftAxis.length !== 3 ||
      !c.localLeftAxis.every(finite) || Math.hypot(...c.localLeftAxis) < 1e-4)) throw new Error("Invalid actor localLeftAxis");
  if (c.socketMap !== undefined && (!c.socketMap || typeof c.socketMap !== "object" || Array.isArray(c.socketMap) ||
      !Object.entries(c.socketMap).every(([key, value]) => key.trim() && typeof value === "string" && value.trim()))) {
    throw new Error("Invalid actor socketMap");
  }
  const sockets = c.sockets as Record<string, unknown> | undefined;
  for (const key of ["footLeft", "footRight", "backpack", "handRight", "head"]) {
    const v = sockets?.[key];
    if (!Array.isArray(v) || v.length !== 3 || !v.every(finite)) throw new Error("Invalid actor socket: " + key);
  }
  const collider = c.collider as Record<string, unknown> | undefined;
  if (!collider || !["box", "capsule"].includes(String(collider.kind)) ||
      !["height", "width", "depth", "radius"].every(key => finite(collider[key]) && collider[key] > 0)) {
    throw new Error("Invalid actor collider");
  }
  if (!c.boneMap || typeof c.boneMap !== "object" || Array.isArray(c.boneMap)) throw new Error("Invalid actor bone map");
  if (typeof c.sourceGlbPath !== "string" || !assertSafeRelativePosixPath(c.sourceGlbPath).toLowerCase().endsWith(".glb") ||
      !["pbr", "cel-stylized"].includes(String(c.stylePreset)) ||
      (c.styleMode !== undefined && !["stylized-cel", "unbound-neon", "pbr"].includes(String(c.styleMode))) ||
      (c.hasSmoothNormals !== undefined && typeof c.hasSmoothNormals !== "boolean") ||
      (c.wheelNodes !== undefined && (!Array.isArray(c.wheelNodes) || !c.wheelNodes.every(w => typeof w === "string" && w.trim().length > 0))) ||
      (c.wheelNodeIndices !== undefined && (!Array.isArray(c.wheelNodeIndices) ||
        !c.wheelNodeIndices.every(index => Number.isSafeInteger(index) && index >= 0) ||
        new Set(c.wheelNodeIndices).size !== c.wheelNodeIndices.length)) ||
      (c.meshCount !== undefined && (!Number.isSafeInteger(c.meshCount) || Number(c.meshCount) < 0)) ||
      (c.materialCount !== undefined && (!Number.isSafeInteger(c.materialCount) || Number(c.materialCount) < 0)) ||
      (c.rigStatus !== undefined && !["articulated-wheels", "skinned-rig", "fused-single-mesh", "static-prop"].includes(String(c.rigStatus))) ||
      typeof c.pipelineVersion !== "string" ||
      !Array.isArray(c.warnings) || !c.warnings.every(w => typeof w === "string") ||
      !["skinCount", "jointCount"].every(k => Number.isSafeInteger(c[k]) && Number(c[k]) >= 0) ||
      !finite(c.humanoidRigCoverage) || c.humanoidRigCoverage < 0 || c.humanoidRigCoverage > 1 ||
      !["readyForAnimation","pivotGrounded","hasSkinningAttributes"].every(k => typeof c[k] === "boolean")) {
    throw new Error("Invalid actor contract metadata");
  }
  if (c.rigidAttachments !== undefined) {
    if (!Array.isArray(c.rigidAttachments)) {
      throw new Error("Invalid actor contract rigidAttachments");
    }
    const seenMeshes = new Set<string>();
    for (const entry of c.rigidAttachments) {
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
        throw new Error("Invalid actor contract rigidAttachments entry");
      }
      const item = entry as Record<string, unknown>;
      if (
        typeof item.meshName !== "string" || !item.meshName.trim() ||
        typeof item.bone !== "string" || !item.bone.trim() ||
        seenMeshes.has(item.meshName)
      ) {
        throw new Error("Invalid actor contract rigidAttachments entry");
      }
      seenMeshes.add(item.meshName);
    }
  }
  if (c.wheelFit !== undefined) {
    if (!c.wheelFit || typeof c.wheelFit !== "object" || Array.isArray(c.wheelFit)) {
      throw new Error("Invalid actor contract wheelFit");
    }
    const wf = c.wheelFit as Record<string, unknown>;
    const validSources = ["separated-wheel-nodes", "glb-wheel-nodes", "connected-component-analysis", "lower-quadrant-estimate"];
    const validSlots = ["FL", "FR", "RL", "RR", "F", "R", "ML", "MR", "M1L", "M1R", "M2L", "M2R"];
    if (
      wf.coordinateSpace !== "actor-local" ||
      typeof wf.glbSha256 !== "string" || !/^[a-f0-9]{64}$/i.test(wf.glbSha256) ||
      wf.glbSha256.toLowerCase() !== String(c.sourceGlbSha256).toLowerCase() ||
      typeof wf.articulated !== "boolean" ||
      !validSources.includes(String(wf.source)) ||
      !finite(wf.confidence) || wf.confidence < 0 || wf.confidence > 1 ||
      !Array.isArray(wf.wheels)
    ) {
      throw new Error("Invalid actor contract wheelFit metadata");
    }
    for (const entry of wf.wheels) {
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
        throw new Error("Invalid actor contract wheelFit entry");
      }
      const w = entry as Record<string, unknown>;
      const aabb = w.aabb as Record<string, unknown> | undefined;
      const vec3Ok = (v: unknown): boolean => Array.isArray(v) && v.length === 3 && v.every(finite);
      if (
        !validSlots.includes(String(w.slot)) ||
        typeof w.front !== "boolean" ||
        !["left", "right", "center"].includes(String(w.side)) ||
        !vec3Ok(w.center) ||
        !finite(w.radius) || w.radius <= 0 ||
        !finite(w.width) || w.width <= 0 ||
        !vec3Ok(w.axis) || Math.hypot(...(w.axis as [number, number, number])) < 1e-4 ||
        !aabb || !vec3Ok(aabb.min) || !vec3Ok(aabb.max) ||
        !finite(w.confidence) || w.confidence < 0 || w.confidence > 1 ||
        !validSources.includes(String(w.source))
      ) {
        throw new Error("Invalid actor contract wheelFit wheel entry");
      }
    }
  }
  const names = Object.values(c.boneMap);
  if (names.some(v => typeof v !== "string" || !v) || new Set(names).size !== names.length) throw new Error("Duplicate or invalid actor bone");
  return c as unknown as ActorContractFile;
}

const CANONICAL_BONE_MATCHERS: ReadonlyArray<{ canonical: string; patterns: readonly string[] }> = [
  { canonical: "hips", patterns: ["hips", "hip", "pelvis", "root_hips"] },
  { canonical: "spine", patterns: ["spine", "spine1", "waist"] },
  { canonical: "spine1", patterns: ["spine1", "spine_01", "chest"] },
  { canonical: "spine2", patterns: ["spine2", "spine_02", "chest", "upperchest"] },
  { canonical: "neck", patterns: ["neck"] },
  { canonical: "head", patterns: ["head"] },
  { canonical: "upperarm_l", patterns: ["upperarm_l", "arm_upperl", "leftarm", "arm_l", "shoulder_l"] },
  { canonical: "lowerarm_l", patterns: ["lowerarm_l", "arm_lowerl", "leftforearm", "forearm_l"] },
  { canonical: "hand_l", patterns: ["hand_l", "handl", "lefthand"] },
  { canonical: "upperarm_r", patterns: ["upperarm_r", "arm_upperr", "rightarm", "arm_r", "shoulder_r"] },
  { canonical: "lowerarm_r", patterns: ["lowerarm_r", "arm_lowerr", "rightforearm", "forearm_r"] },
  { canonical: "hand_r", patterns: ["hand_r", "handr", "righthand"] },
  { canonical: "thigh_l", patterns: ["thigh_l", "leg_upperl", "leftupleg", "upleg_l"] },
  { canonical: "calf_l", patterns: ["calf_l", "leg_lowerl", "leftleg", "shin_l", "lowerleg_l"] },
  { canonical: "foot_l", patterns: ["foot_l", "footl", "leftfoot"] },
  { canonical: "thigh_r", patterns: ["thigh_r", "leg_upperr", "rightupleg", "upleg_r"] },
  { canonical: "calf_r", patterns: ["calf_r", "leg_lowerr", "rightleg", "shin_r", "lowerleg_r"] },
  { canonical: "foot_r", patterns: ["foot_r", "footr", "rightfoot"] },
];

function cleanBoneToken(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9_]/g, "");
}

const WHEEL_EXCLUDE_SUBSTRINGS = [
  "steering", "wheel_well", "wheelwell", "wheel_arch", "wheelarch", "wheelhouse", "fender", "spoiler", "trim",
];
const WHEEL_TOKEN_PATTERN = /^(?:wheel|wheels|tire|tires|tyre|tyres|rim|rims|whl)(?:fl|fr|rl|rr|lf|rf|lr|l|r|\d+)?$/;
function isWheelNodeName(name: string): boolean {
  const n = name.trim().toLowerCase();
  if (!n || WHEEL_EXCLUDE_SUBSTRINGS.some(bad => n.includes(bad))) return false;
  return n.split(/[^a-z0-9]+/).some(tok => tok.length > 0 && WHEEL_TOKEN_PATTERN.test(tok));
}

export interface GlbDetectedWheelNodeBounds {
  readonly name: string;
  readonly nodeIndex: number;
  readonly min: readonly [number, number, number];
  readonly max: readonly [number, number, number];
}

export interface GlbRigMetadata {
  wheelNodes: string[];
  wheelNodeIndices: number[];
  wheelBounds?: GlbDetectedWheelNodeBounds[];
  meshCount: number;
  materialCount: number;
  rigStatus: ActorRigStatus;
  rigidAttachments?: RigidAttachmentBinding[];
}

function isValidWheelCount(count: number): boolean {
  return count >= 2 && count <= 8 && count % 2 === 0;
}

function deriveRigStatus(params: {
  role: ActorRole;
  inspection: GlbInspectionReport;
  wheelNodes: readonly string[];
}): ActorRigStatus {
  const { role, inspection, wheelNodes } = params;
  if (inspection.skinCount > 0 && inspection.hasSkinningAttributes && inspection.jointCount > 0) {
    return "skinned-rig";
  }
  if (isValidWheelCount(wheelNodes.length)) {
    return "articulated-wheels";
  }
  if (inspection.meshCount <= 1 && (role === "vehicle_prop" || role === "humanoid_actor" || role === "creature_actor")) {
    return "fused-single-mesh";
  }
  return "static-prop";
}

type WheelBounds = { min: [number, number, number]; max: [number, number, number] };

function findGlbWheelNodes(doc: Record<string, unknown>, binary: Buffer | undefined, inspection: GlbInspectionReport, role: ActorRole) {
  if (!inspection.bounds || inspection.geometryVerified === false) return [];
  const meshBounds = new Map<number, WheelBounds>();
  const nodes = collectGltfSceneNodes(doc);
  const meshes = Array.isArray(doc.meshes) ? doc.meshes : [];
  const accessors = Array.isArray(doc.accessors) ? doc.accessors : [];
  const readAccessor = createAccessorReader(accessors,
    Array.isArray(doc.bufferViews) ? doc.bufferViews : [], Array.isArray(doc.buffers) ? doc.buffers : [], binary);
  const asset = doc.asset as { extras?: { pressmake?: { wheelNodes?: unknown; wheelNodeIndices?: unknown } } } | undefined;
  const hints = asset?.extras?.pressmake;
  const names = new Set(Array.isArray(hints?.wheelNodes) ? hints.wheelNodes : []);
  const indices = new Set(Array.isArray(hints?.wheelNodeIndices) ? hints.wheelNodeIndices : []);

  const emptyBox = (): WheelBounds => ({ min: [Infinity, Infinity, Infinity], max: [-Infinity, -Infinity, -Infinity] });
  // Assemble subtree bounds bottom-up, including ancestor scale and orientation.
  for (const [index, { node, matrix, parentIndex }] of [...nodes].reverse()) {
    const box = meshBounds.get(index) ?? emptyBox();
    const mesh = typeof node.mesh === "number" ? meshes[node.mesh] : undefined;
    for (const prim of Array.isArray(mesh?.primitives) ? mesh.primitives : []) {
      const position = prim?.attributes?.POSITION;
      if (typeof position !== "number") continue;
      visitGltfPositionBounds(accessors[position], matrix, () => readAccessor(position, "VEC3"), (x, y, z) => {
        const point = [x, y, z];
        for (const axis of [0, 1, 2] as const) {
          box.min[axis] = Math.min(box.min[axis], point[axis]!);
          box.max[axis] = Math.max(box.max[axis], point[axis]!);
        }
      });
    }
    if (!Number.isFinite(box.min[0])) continue;
    meshBounds.set(index, box);
    if (parentIndex !== null) {
      const parent = meshBounds.get(parentIndex) ?? emptyBox();
      for (const axis of [0, 1, 2] as const) {
        parent.min[axis] = Math.min(parent.min[axis], box.min[axis]);
        parent.max[axis] = Math.max(parent.max[axis], box.max[axis]);
      }
      meshBounds.set(parentIndex, parent);
    }
  }

  const { min, size: [width, height, length] } = inspection.bounds;
  if (Math.min(width, height, length) <= 1e-4) return [];
  type Hub = { index: number; name: string; x: number; z: number; height: number; priority: number; box: WheelBounds };
  const candidates = new Map<number, Hub>();
  const select = (geometric: boolean) => {
    const hintsByNode = new Map<number, boolean>();
    const selectedGroups = new Set<number>();
    for (const [index, { node, parentIndex }] of nodes) {
      if (parentIndex !== null && selectedGroups.has(parentIndex)) {
        selectedGroups.add(index);
        continue;
      }
      const box = meshBounds.get(index);
      if (!box) continue;
      const mesh = typeof node.mesh === "number" ? meshes[node.mesh] : undefined;
      const nodeName = typeof node.name === "string" ? node.name.trim() : "";
      const meshName = typeof mesh?.name === "string" ? mesh.name.trim() : "";
      const explicit = indices.has(index) || (!indices.size && (names.has(nodeName) || names.has(meshName)));
      const named = isWheelNodeName(nodeName) || isWheelNodeName(meshName);
      const hinted = explicit || named || (parentIndex !== null && hintsByNode.get(parentIndex) === true);
      hintsByNode.set(index, hinted);
      if (!hinted && !(geometric && mesh)) continue;

      const x = (box.min[0] + box.max[0] - width) * 0.5 - min[0];
      const y = (box.min[1] + box.max[1] - height) * 0.5 - min[1];
      const z = (box.min[2] + box.max[2] - length) * 0.5 - min[2];
      const sx = box.max[0] - box.min[0], sy = box.max[1] - box.min[1], sz = box.max[2] - box.min[2];
      const isInline = Math.abs(x) <= width * 0.28 && Math.abs(z) >= length * 0.12;
      const isLateral = Math.abs(x) >= width * 0.12;
      const maxWidthRatio = isInline ? 0.85 : 0.52;
      if ((!isInline && !isLateral) ||
          sx > width * maxWidthRatio || sz > length * 0.52 || sy < height * 0.10 || sy > height * 0.75 ||
          box.min[1] > min[1] + height * 0.32 || y >= 0) continue;
      const priority = explicit ? 3 : named ? 2 : hinted ? 1 : 0;
      const previous = candidates.get(index);
      if (!previous || priority > previous.priority || (priority === previous.priority && sy > previous.height)) {
        candidates.set(index, { index, name: nodeName || meshName || `node_${index}`, x, z, height: sy, priority, box });
      }
      if (hinted && (!indices.size || explicit)) selectedGroups.add(index);
    }
  };

  const selectSymmetricLayout = (raw: Hub[]): Hub[] => {
    if (raw.length === 0) return [];
    const ordered = [...raw].sort((a, b) =>
      b.priority - a.priority || b.height - a.height || a.index - b.index,
    );
    const deduped: Hub[] = [];
    for (const hub of ordered) {
      if (deduped.some(kept =>
        Math.abs(hub.x - kept.x) <= Math.max(width * 0.10, 0.05) &&
        Math.abs(hub.z - kept.z) <= Math.max(length * 0.10, 0.05))) {
        continue;
      }
      deduped.push(hub);
    }

    const lateral = deduped.filter(h => Math.abs(h.x) >= width * 0.12);
    const inline = deduped.filter(h => Math.abs(h.x) < width * 0.12 && Math.abs(h.z) >= length * 0.12);

    // 4/6/8-wheel paired-axle vehicles (left/right matched along longitudinal Z).
    if (lateral.length >= 4 && !inline.some(h => h.priority >= 2)) {
      const left = lateral.filter(h => h.x < 0).sort((a, b) => a.z - b.z);
      const right = lateral.filter(h => h.x > 0).sort((a, b) => a.z - b.z);
      if (left.length === right.length && left.length >= 2 && left.length <= 4) {
        const axles: Array<{ z: number; left: Hub; right: Hub }> = [];
        let ok = true;
        for (let k = 0; k < left.length; k++) {
          const l = left[k]!;
          const r = right[k]!;
          if (Math.abs(l.z - r.z) > length * 0.22) {
            ok = false;
            break;
          }
          axles.push({ z: 0.5 * (l.z + r.z), left: l, right: r });
        }
        if (ok && axles[0]!.z <= -length * 0.12 && axles[axles.length - 1]!.z >= length * 0.12 &&
            axles.every((axle, k) => k === 0 || axle.z - axles[k - 1]!.z >= length * 0.12)) {
          return axles.flatMap(axle => [axle.left, axle.right]);
        }
      }
    }

    // 2-wheel motorcycles (front + rear inline) or coaxial 2-wheelers.
    if (deduped.length === 2) {
      const [a, b] = [...deduped].sort((u, v) => u.z - v.z) as [Hub, Hub];
      if (a.z <= -length * 0.12 && b.z >= length * 0.12 &&
          Math.abs(a.x) <= width * 0.28 && Math.abs(b.x) <= width * 0.28 &&
          Math.abs(a.x - b.x) <= width * 0.25) {
        return [a, b];
      }
      if (a.x * b.x < 0 && Math.abs(a.x) >= width * 0.12 && Math.abs(b.x) >= width * 0.12 &&
          Math.abs(a.z - b.z) <= length * 0.22) {
        return a.x < b.x ? [a, b] : [b, a];
      }
    }
    return [];
  };

  select(false);
  const explicitLayout = selectSymmetricLayout([...candidates.values()]);
  if (explicitLayout.length > 0) return explicitLayout;
  if (role === "vehicle_prop") {
    select(true);
    return selectSymmetricLayout([...candidates.values()]);
  }
  return [];
}

function extractRigidAttachmentsFromGlb(doc: Record<string, unknown>): RigidAttachmentBinding[] {
  const asset = doc.asset as { extras?: { pressmake?: { rigidAttachments?: unknown } } } | undefined;
  const raw = asset?.extras?.pressmake?.rigidAttachments;
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: RigidAttachmentBinding[] = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
    const item = entry as Record<string, unknown>;
    if (typeof item.meshName !== "string" || !item.meshName.trim()) continue;
    if (typeof item.bone !== "string" || !item.bone.trim()) continue;
    if (seen.has(item.meshName)) continue;
    seen.add(item.meshName);
    out.push({ meshName: item.meshName, bone: item.bone });
  }
  return out;
}

export function inspectGlbRigMetadata(
  bytes: Buffer,
  role: ActorRole,
  inspection: GlbInspectionReport,
): GlbRigMetadata {
  let wheels: ReturnType<typeof findGlbWheelNodes> = [];
  let rigidAttachments: RigidAttachmentBinding[] = [];
  try {
    const { doc, binary } = readGlbDocument(bytes);
    wheels = findGlbWheelNodes(doc, binary, inspection, role);
    rigidAttachments = extractRigidAttachmentsFromGlb(doc);
  } catch {
    // Derive static or skinned status from the validated GLB inspection.
  }
  const wheelNodes = wheels.map(wheel => wheel.name);
  const wheelBounds: GlbDetectedWheelNodeBounds[] = wheels.map(wheel => ({
    name: wheel.name,
    nodeIndex: wheel.index,
    min: [wheel.box.min[0], wheel.box.min[1], wheel.box.min[2]],
    max: [wheel.box.max[0], wheel.box.max[1], wheel.box.max[2]],
  }));
  return {
    wheelNodes,
    wheelNodeIndices: wheels.map(wheel => wheel.index),
    ...(wheelBounds.length > 0 ? { wheelBounds } : {}),
    meshCount: inspection.meshCount,
    materialCount: inspection.materialCount,
    rigStatus: deriveRigStatus({ role, inspection, wheelNodes }),
    ...(rigidAttachments.length > 0 ? { rigidAttachments } : {}),
  };
}

export function buildActorContractFromInspection(params: {
  actorId: string;
  role: ActorRole;
  stylePreset: ActorStylePreset;
  styleMode?: ActorStyleMode;
  hasSmoothNormals?: boolean;
  wheelNodes?: string[];
  wheelNodeIndices?: number[];
  wheelFit?: ActorWheelFit;
  meshCount?: number;
  materialCount?: number;
  rigStatus?: ActorRigStatus;
  rigRoute?: ActorRigRoute;
  rigOutcome?: LocalRigOutcomeStatus;
  rigReasonCodes?: readonly LocalRigReasonCode[];
  rigAlgorithmVersion?: string;
  motionPackVersion?: string;
  landmarkRevision?: string;
  clipMap?: Readonly<Record<string, string>>;
  perSlotClipSource?: Readonly<Record<string, "local-cc0-pack" | "none">>;
  socketMap?: Readonly<Record<string, string>>;
  facingYawDeg?: number;
  rigidAttachments?: RigidAttachmentBinding[];
  sourceGlbPath: string;
  sourceGlbSha256: string;
  originalSourceGlbSha256?: string;
  targetHeightMeters?: number;
  inspection: GlbInspectionReport;
}): ActorContractFile {
  const { inspection, role } = params;
  const targetHeight = params.targetHeightMeters ?? (role === "humanoid_actor" ? 1.75 : role === "creature_actor" ? 1.4 : 1.0);
  const rawHeight = inspection.heightMeters && inspection.heightMeters > 0.001 ? inspection.heightMeters : targetHeight;
  const recommendedScale = Number((targetHeight / rawHeight).toFixed(4));
  const minY = inspection.bounds ? inspection.bounds.min[1] : 0;
  const pivotOffsetY = Number((-minY * recommendedScale).toFixed(4));

  const boneMap: Record<string, string> = {};
  const used = new Set<string>();
  const matchers = [...CANONICAL_BONE_MATCHERS, ...[
    "root", "clavicle_l", "clavicle_r", "index1_l", "index2_l", "thumb1_l", "index1_r", "index2_r",
    "thumb1_r", "toe_l", "toe_r", "backpack_socket", "board_socket", "hand_item_l", "hand_item_r",
    "cape_root", "cape_mid", "cape_tip",
  ].map(canonical => ({ canonical, patterns: [canonical] }))];
  // Reserve exact canonical names before assigning importer-specific aliases.
  for (const exact of [true, false]) {
    for (const { canonical, patterns } of matchers) {
      if (boneMap[canonical]) continue;
      const match = inspection.jointNames.find(name => !used.has(name) && (exact
        ? cleanBoneToken(name) === canonical : patterns.some(p => cleanBoneToken(name).endsWith(p))));
      if (match) { boneMap[canonical] = match; used.add(match); }
    }
  }

  const h = targetHeight;
  const rawW = inspection.bounds ? inspection.bounds.size[0] * recommendedScale : h * 0.42;
  const rawD = inspection.bounds ? inspection.bounds.size[2] * recommendedScale : h * 0.34;
  const width = Number(Math.max(0.2, rawW).toFixed(3));
  const depth = Number(Math.max(0.2, rawD).toFixed(3));
  const radius = Number(Math.max(0.18, Math.min(width, depth) * 0.45).toFixed(3));

  const warnings = [...inspection.warnings];
  const wheelNodes = params.wheelNodes ? [...params.wheelNodes] : [];
  const meshCount = params.meshCount ?? inspection.meshCount;
  const materialCount = params.materialCount ?? inspection.materialCount;
  const rigStatus = params.rigStatus ?? deriveRigStatus({ role, inspection, wheelNodes });

  const hasVerifiedGeometry =
    inspection.geometryVerified !== false &&
    inspection.vertexCount > 0 &&
    (inspection.heightMeters ?? 0) > 0;
  const readyForAnimation = hasVerifiedGeometry && (
    role === "humanoid_actor"
      ? inspection.skinCount > 0 &&
        inspection.hasSkinningAttributes &&
        inspection.jointCount >= 12 &&
        inspection.humanoidRigCoverage >= 0.65
      : role === "vehicle_prop"
        ? rigStatus === "articulated-wheels" || rigStatus === "skinned-rig"
        : true
  );

  if (role === "humanoid_actor" && !readyForAnimation) {
    warnings.push(
      `Humanoid actor lacks animation-ready skinning (skins=${inspection.skinCount}, joints=${inspection.jointCount}, coverage=${Math.round(inspection.humanoidRigCoverage * 100)}%). Use cloud auto-rigging (Meshy/Tripo), import a rigged GLB, or drive with the zero-Blender runtime character controller.`,
    );
  }

  if (!inspection.pivotGrounded) {
    warnings.push(
      `Actor pivot is not grounded (minY=${minY.toFixed(3)}m); apply pivotOffsetY=${pivotOffsetY}m at runtime or normalize with zero-Blender WASM optimization.`,
    );
  }
  if (role === "vehicle_prop" && !readyForAnimation) {
    warnings.push(
      `Vehicle actor lacks independent wheel nodes (rigStatus=${rigStatus}, wheelNodes=${wheelNodes.length}, readyForAnimation=false); preserve PBR maps, do not drive dead wheels as articulated, and either supply an articulated 4-wheel GLB or mount replacement PBR wheels on a clean wheel-less chassis.`,
    );
  }

  return validateActorContractFile({
    schemaVersion: 1,
    actorId: params.actorId,
    role,
    stylePreset: params.stylePreset,
    ...(params.styleMode ? { styleMode: params.styleMode } : {}),
    ...(params.hasSmoothNormals !== undefined ? { hasSmoothNormals: params.hasSmoothNormals } : {}),
    wheelNodes,
    ...(params.wheelNodeIndices ? { wheelNodeIndices: [...params.wheelNodeIndices] } : {}),
    ...(params.wheelFit ? { wheelFit: params.wheelFit } : {}),
    meshCount,
    materialCount,
    rigStatus,
    ...(params.rigRoute ? { rigRoute: params.rigRoute } : {}),
    ...(params.rigOutcome ? { rigOutcome: params.rigOutcome } : {}),
    ...(params.rigReasonCodes && params.rigReasonCodes.length > 0 ? { rigReasonCodes: [...params.rigReasonCodes] } : {}),
    ...(params.rigAlgorithmVersion ? { rigAlgorithmVersion: params.rigAlgorithmVersion } : {}),
    ...(params.motionPackVersion ? { motionPackVersion: params.motionPackVersion } : {}),
    ...(params.landmarkRevision ? { landmarkRevision: params.landmarkRevision } : {}),
    ...(params.clipMap && Object.keys(params.clipMap).length > 0 ? { clipMap: { ...params.clipMap } } : {}),
    ...(params.perSlotClipSource ? { perSlotClipSource: { ...params.perSlotClipSource } } : {}),
    ...(params.socketMap && Object.keys(params.socketMap).length > 0 ? { socketMap: { ...params.socketMap } } : {}),
    ...(params.facingYawDeg !== undefined ? { facingYawDeg: params.facingYawDeg } : {}),
    ...(params.rigidAttachments && params.rigidAttachments.length > 0
      ? { rigidAttachments: params.rigidAttachments.map(item => ({ meshName: item.meshName, bone: item.bone })) }
      : {}),
    sourceGlbPath: params.sourceGlbPath,
    sourceGlbSha256: params.sourceGlbSha256,
    ...(params.originalSourceGlbSha256 ? { originalSourceGlbSha256: params.originalSourceGlbSha256 } : {}),
    heightMeters: Number(targetHeight.toFixed(4)),
    recommendedScale,
    pivotOffsetY,
    pivotGrounded: inspection.pivotGrounded,
    skinCount: inspection.skinCount,
    jointCount: inspection.jointCount,
    hasSkinningAttributes: inspection.hasSkinningAttributes,
    humanoidRigCoverage: inspection.humanoidRigCoverage,
    readyForAnimation,
    boneMap,
    sockets: {
      footLeft: [-0.14, 0.04, -0.18],
      footRight: [0.14, 0.04, 0.18],
      backpack: [0, Number((h * 0.68).toFixed(3)), Number((depth * 0.36).toFixed(3))],
      handRight: [Number((width * 0.44).toFixed(3)), Number((h * 0.52).toFixed(3)), 0],
      head: [0, Number((h * 0.91).toFixed(3)), 0],
    },
    collider: {
      kind: role === "humanoid_actor" || role === "creature_actor" ? "capsule" : "box",
      radius,
      height: Number(h.toFixed(3)),
      width,
      depth,
    },
    pipelineVersion: "pressmake-actor-v1",
    warnings,
  });
}

export interface ActorRuntimeBudget {
  readonly maxTriangles: number;
  readonly maxTextureDimension: number;
  readonly maxBytes: number;
}

export const ACTOR_ROLE_BUDGETS: Readonly<Record<ActorBudgetTier, ActorRuntimeBudget>> = {
  hero: { maxTriangles: 100_000, maxTextureDimension: 2048, maxBytes: 12 * 1024 * 1024 },
  humanoid_actor: { maxTriangles: 50_000, maxTextureDimension: 2048, maxBytes: 10 * 1024 * 1024 },
  creature_actor: { maxTriangles: 50_000, maxTextureDimension: 2048, maxBytes: 10 * 1024 * 1024 },
  vehicle_prop: { maxTriangles: 50_000, maxTextureDimension: 2048, maxBytes: 10 * 1024 * 1024 },
  environment_prop: { maxTriangles: 50_000, maxTextureDimension: 2048, maxBytes: 8 * 1024 * 1024 },
};

export function resolveActorRuntimeBudget(role: ActorRole, budgetTier?: ActorBudgetTier): ActorRuntimeBudget {
  const tier = budgetTier === undefined ? role : budgetTier;
  if (!ACTOR_BUDGET_TIERS.includes(tier)) throw new Error(`Unknown actor budgetTier: ${String(tier)}`);
  return ACTOR_ROLE_BUDGETS[tier];
}

export interface ResolveActorBudgetInput {
  readonly role?: ActorRole | undefined;
  readonly budgetTier?: ActorBudgetTier | undefined;
  readonly assetTier?: Model3dAssetTier | undefined;
  readonly profile?: GlbRuntimeProfile | undefined;
  readonly slotId?: string | null | undefined;
  readonly slotLabel?: string | null | undefined;
  readonly actorId?: string | null | undefined;
  readonly outputPath?: string | null | undefined;
  readonly inputPath?: string | null | undefined;
  readonly prompt?: string | null | undefined;
  readonly maxTriangles?: number | undefined;
  readonly maxTextureDimension?: number | undefined;
  readonly maxBytes?: number | undefined;
  readonly draco?: boolean | undefined;
  readonly preserveOriginalGeometry?: boolean | undefined;
  readonly textureEncoding?: "webp" | "preserve" | undefined;
}

export interface ResolvedActorBudget {
  readonly role: ActorRole;
  readonly budgetTier: ActorBudgetTier;
  readonly assetTier: Model3dAssetTier;
  readonly maxTriangles: number;
  readonly maxTextureDimension: number;
  readonly maxBytes: number;
  readonly draco: boolean;
  readonly textureEncoding: "webp" | "preserve";
  readonly explicitTriangles: boolean;
  readonly explicitTextureDimension: boolean;
  readonly explicitBytes: boolean;
  readonly explicitDraco: boolean;
  readonly preserveOriginalGeometry: boolean;
}

/**
 * Single authoritative budget resolver shared across generation, recovery, runtime intake,
 * actor normalization, and slot adoption:
 * - Standard runtime models: 50,000 tris / 2,048 px / Draco
 * - Hero / player-controlled subjects (racing car, character, ship, spacecraft): 100,000 tris / 2,048 px / Draco
 * - Role stays decoupled from usage tier (`role: "vehicle_prop"` + `budgetTier: "hero"` -> 100K).
 * - Explicit caller overrides (`maxTriangles`, `maxTextureDimension`, `maxBytes`, `draco`, `preserveOriginalGeometry`)
 *   are always preserved and never silently reverted to defaults.
 */
export function resolveActorPipelineBudget(input: ResolveActorBudgetInput = {}): ResolvedActorBudget {
  const role: ActorRole =
    input.role ??
    (input.profile === "articulated-vehicle"
      ? "vehicle_prop"
      : input.profile === "animated-humanoid"
        ? "humanoid_actor"
        : "environment_prop");
  if (!["humanoid_actor", "creature_actor", "vehicle_prop", "environment_prop"].includes(role)) {
    throw new Error(`Invalid actor role: ${String(role)}`);
  }
  if (input.budgetTier !== undefined && !ACTOR_BUDGET_TIERS.includes(input.budgetTier)) {
    throw new Error(`Unknown actor budgetTier: ${String(input.budgetTier)}`);
  }
  if (input.assetTier !== undefined && input.assetTier !== "standard" && input.assetTier !== "hero") {
    throw new Error(`Unknown assetTier: ${String(input.assetTier)}`);
  }

  let budgetTier: ActorBudgetTier;
  let assetTier: Model3dAssetTier;
  if (input.budgetTier !== undefined) {
    budgetTier = input.budgetTier;
    assetTier = input.assetTier ?? (budgetTier === "hero" ? "hero" : "standard");
  } else if (input.assetTier !== undefined) {
    assetTier = input.assetTier;
    budgetTier = assetTier === "hero" ? "hero" : role;
  } else {
    const inferred = classifyModel3dAssetTier({
      slotId: input.slotId ?? input.actorId,
      slotLabel: input.slotLabel,
      outputPath: input.outputPath ?? input.inputPath,
      prompt: input.prompt,
    });
    // Environment props never silently promote to hero unless explicitly opted in via budgetTier/assetTier.
    if (inferred === "hero" && input.role !== "environment_prop") {
      assetTier = "hero";
      budgetTier = "hero";
    } else {
      assetTier = "standard";
      budgetTier = role;
    }
  }

  const base = resolveActorRuntimeBudget(role, budgetTier);
  const explicitTriangles = input.maxTriangles !== undefined;
  const maxTriangles = input.maxTriangles ?? base.maxTriangles;
  if (!Number.isSafeInteger(maxTriangles) || maxTriangles < 100 || maxTriangles > 300_000) {
    throw new Error("Actor maxTriangles must be an integer from 100 to 300000");
  }
  const explicitTextureDimension = input.maxTextureDimension !== undefined;
  const maxTextureDimension = input.maxTextureDimension ?? base.maxTextureDimension;
  if (!Number.isSafeInteger(maxTextureDimension) || maxTextureDimension < 256 || maxTextureDimension > 4096) {
    throw new Error("Actor maxTextureDimension must be an integer from 256 to 4096");
  }
  const explicitBytes = input.maxBytes !== undefined;
  const maxBytes = input.maxBytes ?? base.maxBytes;
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1) {
    throw new Error("Runtime byte budget must be a positive integer");
  }
  const preserveOriginalGeometry = input.preserveOriginalGeometry === true;
  const explicitDraco = input.draco !== undefined;
  const draco = input.draco ?? (preserveOriginalGeometry ? false : MODEL3D_DRACO_DEFAULT);
  const textureEncoding: "webp" | "preserve" = input.textureEncoding ?? "preserve";

  return {
    role,
    budgetTier,
    assetTier,
    maxTriangles,
    maxTextureDimension,
    maxBytes,
    draco,
    textureEncoding,
    explicitTriangles,
    explicitTextureDimension,
    explicitBytes,
    explicitDraco,
    preserveOriginalGeometry,
  };
}

export type ActorProcessingRoute =
  | "passthrough-copy"
  | "json-root-trs"
  | "wasm-optimize"
  | "local-autorig"
  | "blender-normalize"
  | "contract-sidecar";

export interface ActorFidelityMetrics {
  readonly route: ActorProcessingRoute;
  readonly budgetTier: ActorBudgetTier;
  readonly assetTier: Model3dAssetTier;
  readonly requestedMaxTriangles: number | null;
  readonly inputTriangles: number;
  readonly outputTriangles: number;
  readonly requestedMaxTextureDimension: number | null;
  readonly textureEncoding: "webp" | "preserve";
  readonly inputBytes: number;
  readonly outputBytes: number;
  readonly inputBinSha256: string | null;
  readonly outputBinSha256: string | null;
  readonly binPreserved: boolean;
  readonly dracoRequested: boolean;
  readonly dracoCoverage: GlbDracoCoverageReport;
  readonly textures: readonly GlbTextureAuditEntry[];
}

export interface ProcessActorGlbOptions {
  workspaceDir: string;
  inputRelPath: string;
  outputRelPath?: string;
  contractRelPath?: string;
  actorId?: string;
  role?: ActorRole;
  stylePreset?: ActorStylePreset;
  styleMode?: ActorStyleMode;
  bakeSmoothNormals?: boolean;
  targetHeightMeters?: number;
  budgetTier?: ActorBudgetTier;
  /** Optional usage tier alias (`"hero"` -> 100K/2K/Draco, `"standard"` -> 50K/2K/Draco). */
  assetTier?: Model3dAssetTier;
  maxTriangles?: number;
  maxTextureDimension?: number;
  /** Default `"preserve"` keeps compliant embedded textures byte-identical; `"webp"` forces WebP encoding. */
  textureEncoding?: "webp" | "preserve";
  /** Skip automatic role-based geometry/texture reduction when explicitly keeping source detail. */
  preserveOriginalGeometry?: boolean;
  autoRig?: boolean;
  /** Enable/disable zero-Blender discrete connected-component four-wheel separation on vehicle_prop (default true when writing to a separate output). */
  detachWheels?: boolean;
  rigidAttachments?: boolean;
  smoothWeights?: boolean;
  configuredBlenderPath?: string;
  /** Explicit opt-in to use Blender for special repairs (legacy materials or offline baking). */
  useBlender?: boolean;
  scriptPath?: string;
  timeoutMs?: number;
  signal?: AbortSignal;
  /** Prefer zero-Blender WASM normalization (defaults to true for unrigged static/vehicle assets). */
  preferWasm?: boolean;
  /** Center an off-axis model even if its height and ground plane already match. */
  centerOnOrigin?: boolean;
  /** Enable/disable Draco mesh compression when using the zero-Blender WASM normalization path. */
  draco?: boolean;
  /** Optional 13-pin overrides for Tier 2 zero-Blender local humanoid auto-rigging. */
  landmarkOverrides?: LandmarkOverrides;
  /** Optional front-facing yaw override in degrees before local humanoid fitting. */
  facingYawDeg?: number;
  /** Optional expected humanoid pose preset ("a-pose" default or "t-pose"). */
  posePreset?: "a-pose" | "t-pose";
  /** Run local humanoid auto-rigging in an isolated Node worker thread (default true). */
  useWorkerThread?: boolean;
  /** Optional test hook to invoke a controlled helper instead of system Blender. */
  spawnSpec?: BlenderSpawnSpec;
  /** Internal test hook to simulate Draco encoder unavailability (`null`). */
  _dracoEncoderOverride?: unknown | null;
}

export interface ProcessActorGlbResult {
  ok: true;
  mode: "blender-normalized" | "wasm-normalized" | "local-autorig" | "contract-sidecar";
  processingRoute: ActorProcessingRoute;
  inputPath: string;
  outputPath: string;
  contractPath: string;
  outputSha256: string;
  originalSourceGlbSha256?: string;
  blenderVersion: string | null;
  readyForAnimation: boolean;
  inspection: GlbInspectionReport;
  contract: ActorContractFile;
  metrics: ActorFidelityMetrics;
  wheelSeparation?: Omit<SeparateVehicleWheelsResult, "bytes">;
  rigResult?: Omit<LocalHumanoidRigResult, "bytes">;
  warnings: string[];
}

const manifestPath = "src/assets.manifest.json";

function validateDestination(file: string): void {
  assertNoSymlinkPathSync(file, { leaf: "file", allowMissing: true });
  const existing = lstatSync(file, { throwIfNoEntry: false });
  if (existing && existing.nlink !== 1) throw new Error("Actor destination has multiple hard links: " + file);
}

async function publishActorFiles(root: string, files: Map<string, Buffer>, signal?: AbortSignal): Promise<void> {
  const staged: { destination: string; directory: string; next: string; backup?: string; published: boolean }[] = [];
  try {
    for (const [relative, bytes] of files) {
      const destination = await resolveWorkspacePath(root, relative, { allowMissingLeaf: true });
      validateDestination(destination);
      const parent = await ensureParentDirsNoSymlink(root, relative.split("/"));
      assertNoSymlinkPathSync(parent, { leaf: "directory" });
      const directory = await mkdtemp(path.join(parent, ".pm-actor-"));
      const next = path.join(directory, "next");
      const entry: typeof staged[number] = { destination, directory, next, published: false };
      staged.push(entry);
      assertNoSymlinkPathSync(directory, { leaf: "directory" });
      await writeFile(next, bytes, { flag: "wx", mode: 0o600, signal });
      if (existsSync(destination)) {
        const previous = await readRegularFileBounded(destination, DEFAULT_MAX_GLB_FILE_BYTES, signal);
        entry.backup = path.join(directory, "previous");
        await writeFile(entry.backup, previous, { flag: "wx", mode: 0o600, signal });
      }
    }
    signal?.throwIfAborted();
    for (const entry of staged) {
      validateDestination(entry.destination);
      validateDestination(entry.next);
      renameSync(entry.next, entry.destination);
      entry.published = true;
    }
  } catch (err) {
    for (const entry of staged.reverse()) {
      if (!entry.published) continue;
      validateDestination(entry.destination);
      if (entry.backup) {
        validateDestination(entry.backup);
        renameSync(entry.backup, entry.destination);
      } else unlinkSync(entry.destination);
    }
    throw err;
  } finally {
    for (const { directory } of staged) {
      assertNoSymlinkPathSync(directory, { leaf: "directory" });
      await rm(directory, { recursive: true, force: true });
    }
  }
}

/** Collect the verified GLB and its matching contract as one workspace write. */
export async function publishCollectedActor(
  workspaceDir: string,
  outputPath: string,
  bytes: Buffer,
  contract: ActorContractFile,
  expectedBaseHash: string | null,
  signal?: AbortSignal,
): Promise<void> {
  const modelPath = assertTrackedSourcePath(outputPath);
  const contractPath = modelPath.replace(/\.glb$/i, ".actor.json");
  const outputHash = sha256Hex(bytes);
  validateActorContractFile(contract);
  if (contractPath === modelPath || isOfflineArtSourcePath(modelPath) ||
      contract.sourceGlbPath !== modelPath || contract.sourceGlbSha256 !== outputHash) {
    throw new Error("Collected actor contract does not match the destination GLB");
  }
  const root = await realpath(workspaceDir);
  await withWorkspaceFileLocks(root, [modelPath, contractPath], async () => {
    const destination = await resolveWorkspacePath(root, modelPath, { allowMissingLeaf: true });
    validateDestination(destination);
    const currentHash = existsSync(destination)
      ? sha256Hex(await readRegularFileBounded(destination, DEFAULT_MAX_GLB_FILE_BYTES, signal)) : null;
    if (currentHash !== expectedBaseHash && currentHash !== outputHash) throw new WorkspaceFileHashConflictError(modelPath);
    const sidecar = await resolveWorkspacePath(root, contractPath, { allowMissingLeaf: true });
    validateDestination(sidecar);
    if (existsSync(sidecar)) {
      const previous = validateActorContractFile(JSON.parse((await readRegularFileBounded(sidecar, 2 * 1024 * 1024, signal)).toString("utf8")));
      if (previous.sourceGlbPath !== modelPath || (previous.sourceGlbSha256 !== currentHash && previous.sourceGlbSha256 !== expectedBaseHash)) {
        throw new WorkspaceFileHashConflictError(contractPath);
      }
    }
    await publishActorFiles(root, new Map([
      [modelPath, bytes],
      [contractPath, Buffer.from(JSON.stringify(contract, null, 2) + "\n")],
    ]), signal);
  });
}

async function inspectActorAsync(bytes: Buffer, signal?: AbortSignal): Promise<GlbInspectionReport> {
  const report = await inspectGlbBufferAsync(bytes, signal ? { signal } : {});
  if (!report.selfContained) throw new Error("Actor requires a self-contained GLB with embedded buffers and images");
  if (report.geometryVerified !== false && report.invalidSkinningAttributes) throw new Error("Invalid GLB skinning attributes");
  if (report.unsupportedSkinningInfluences) throw new Error("The runtime only supports skin weights in JOINTS_0/WEIGHTS_0");
  return report;
}

function findLostTextureSlot(source: ReturnType<typeof inspectGlbTextures>, output: ReturnType<typeof inspectGlbTextures>) {
  const names = new Set<string>();
  const duplicateNames = new Set<string>();
  for (const name of source.materialNames) {
    if (!name) continue;
    if (names.has(name)) duplicateNames.add(name);
    names.add(name);
  }
  const outputNames = new Set(output.materialNames);
  const countBySlot = new Map<string, number>();
  const countByMaterial = new Map<string, number>();
  for (const { materialIndex, slot } of output.slots) {
    const key = JSON.stringify([output.materialNames[materialIndex], slot]);
    countByMaterial.set(key, (countByMaterial.get(key) ?? 0) + 1);
    countBySlot.set(slot, (countBySlot.get(slot) ?? 0) + 1);
  }
  return source.slots.find(({ materialIndex, slot, usesGlossiness }) => {
    const name = source.materialNames[materialIndex];
    const stableName = name && !duplicateNames.has(name) && outputNames.has(name) ? name : undefined;
    const available = (key: string) => Math.min(
      countBySlot.get(key) ?? 0,
      stableName ? countByMaterial.get(JSON.stringify([stableName, key])) ?? 0 : Infinity,
    );
    let equivalents = [slot];
    if (available(slot) < 1 && slot === "diffuseTexture") equivalents = ["baseColorTexture"];
    if (available(slot) < 1 && slot === "specularGlossinessTexture") {
      equivalents = usesGlossiness ? ["specularColorTexture", "metallicRoughnessTexture"] : ["specularColorTexture"];
    }
    if (equivalents.some(key => available(key) < 1)) return true;
    for (const key of equivalents) {
      countBySlot.set(key, countBySlot.get(key)! - 1);
      if (stableName) {
        const materialKey = JSON.stringify([stableName, key]);
        countByMaterial.set(materialKey, countByMaterial.get(materialKey)! - 1);
      }
    }
    return false;
  });
}

export async function processActorGlbInWorkspace(options: ProcessActorGlbOptions): Promise<ProcessActorGlbResult> {
  const inputPath = assertSafeRelativePosixPath(options.inputRelPath.replace(/\\/g, "/"));
  const isSourceMaster = isOfflineArtSourcePath(inputPath);
  if (isSourceMaster && (!options.outputRelPath || !options.outputRelPath.trim())) {
    throw new Error("Source models under art-source/ are read-only masters; specify a separate outputPath under assets/");
  }
  const outputPath = assertTrackedSourcePath(options.outputRelPath?.replace(/\\/g, "/") ?? inputPath);
  if (isOfflineArtSourcePath(outputPath)) {
    throw new Error("Actor output must be outside art-source/");
  }
  if (![inputPath, outputPath].every(p => /\.glb$/i.test(p))) throw new Error("Actor input and output must end in .glb");
  const contractPath = assertTrackedSourcePath(options.contractRelPath?.replace(/\\/g, "/") ?? outputPath.replace(/\.glb$/i, ".actor.json"));
  if (isOfflineArtSourcePath(contractPath)) throw new Error("Actor contract must be outside art-source/");
  const paths = [inputPath, outputPath, contractPath, manifestPath];
  const folded = paths.map(p => p.normalize("NFC").toLowerCase());
  if (!/\.json$/i.test(contractPath) || folded.filter(p => p === folded[2]).length !== 1 ||
      (folded[0] === folded[1] && inputPath !== outputPath) ||
      folded.some(p => folded.some(q => q.startsWith(p + "/")))) throw new Error("Actor paths must be distinct files");
  const absInput = await resolveWorkspacePath(options.workspaceDir, inputPath);
  const root = await realpath(options.workspaceDir);
  for (const rel of paths.slice(1)) validateDestination(await resolveWorkspacePath(root, rel, { allowMissingLeaf: true }));
  const role = options.role ?? "humanoid_actor";
  if (!["humanoid_actor", "creature_actor", "vehicle_prop", "environment_prop"].includes(role)) throw new Error("Invalid actor role");
  if (options.preserveOriginalGeometry !== undefined && typeof options.preserveOriginalGeometry !== "boolean") {
    throw new Error("preserveOriginalGeometry must be a boolean");
  }
  if (options.textureEncoding !== undefined && options.textureEncoding !== "webp" && options.textureEncoding !== "preserve") {
    throw new Error("Invalid actor textureEncoding");
  }
  const actorId = options.actorId?.trim() || path.basename(outputPath, path.extname(outputPath));
  const resolvedBudget = resolveActorPipelineBudget({
    role,
    budgetTier: options.budgetTier,
    assetTier: options.assetTier,
    actorId,
    outputPath,
    inputPath,
    maxTriangles: options.maxTriangles,
    maxTextureDimension: options.maxTextureDimension,
    draco: options.draco,
    preserveOriginalGeometry: options.preserveOriginalGeometry,
    textureEncoding: options.textureEncoding,
  });
  const applyDefaultTierBudget = isSourceMaster || options.budgetTier !== undefined || options.assetTier !== undefined;
  const roleBudget = applyDefaultTierBudget
    ? resolveActorRuntimeBudget(role, resolvedBudget.budgetTier)
    : undefined;
  const defaultBudget = options.preserveOriginalGeometry ? undefined : roleBudget;
  const styleMode = options.styleMode ?? (options.stylePreset === "cel-stylized" ? "stylized-cel" : "pbr");
  if (!["stylized-cel", "unbound-neon", "pbr"].includes(styleMode)) {
    throw new Error(`Invalid actor styleMode: ${String(styleMode)}`);
  }
  const stylePreset: ActorStylePreset = styleMode === "stylized-cel" ? "cel-stylized" : "pbr";
  const targetHeight = options.targetHeightMeters ?? (role === "humanoid_actor" ? 1.75 : role === "creature_actor" ? 1.4 : 1.0);
  if (!Number.isFinite(targetHeight) || targetHeight <= 0) throw new Error("Invalid actor target height");
  const signal = options.signal;
  const input = await readRegularFileBounded(absInput, DEFAULT_MAX_GLB_FILE_BYTES, signal);
  const inputSha256 = sha256Hex(input);
  const inputBinSha256 = extractGlbBinSha256(input);
  let bytes = input;
  let inspection = await inspectActorAsync(input, signal);
  const inputTriangles = inspection.triangleCount;
  const inputDracoCoverage = inspectGlbDracoCoverage(input);
  const inputHasDraco = inputDracoCoverage.compressedPrimitives > 0 || inspection.extensionsUsed?.includes("KHR_draco_mesh_compression") === true;
  const inputFullDraco = inputDracoCoverage.fullCoverage;
  let previousLocalRig: ActorContractFile | undefined;
  if (inspection.hasSkinningAttributes) {
    const inputContractPath = inputPath.replace(/\.glb$/i, ".actor.json");
    try {
      const previousPath = await resolveWorkspacePath(root, inputContractPath, { allowMissingLeaf: true });
      if (existsSync(previousPath)) {
        const previous = validateActorContractFile(JSON.parse((await readRegularFileBounded(previousPath, 2 * 1024 * 1024, signal)).toString("utf8")));
        if (previous.sourceGlbPath === inputPath && previous.sourceGlbSha256 === inputSha256 &&
            previous.rigRoute === "local-autorig" && previous.rigOutcome === "verified") previousLocalRig = previous;
      }
    } catch {
      signal?.throwIfAborted();
    }
  }
  const originalSourceGlbSha256 = previousLocalRig?.originalSourceGlbSha256 ?? inputSha256;
  const explicitMaxTriangles = options.maxTriangles !== undefined;
  const maxTriangles = options.maxTriangles ?? defaultBudget?.maxTriangles;
  if (maxTriangles !== undefined && (!Number.isSafeInteger(maxTriangles) || maxTriangles < 100 || maxTriangles > 300_000)) {
    throw new Error("Actor maxTriangles must be an integer from 100 to 300000");
  }
  const hasDeformation = inspection.skinCount > 0 || inspection.hasSkinningAttributes || inspection.hasMorphTargets === true;
  const hasAuthoredMotion = hasDeformation || inspection.animationCount > 0;
  const autoRig = options.autoRig === true && !hasAuthoredMotion;
  const hardTriangleLimit = !hasDeformation || explicitMaxTriangles ? maxTriangles : undefined;
  const needsSimplify = hardTriangleLimit !== undefined && inspection.triangleCount > hardTriangleLimit;
  const warnings: string[] = [];
  const separateOutputHint =
    "Use an offline master such as art-source/<name>_raw.glb as inputPath and write the normalized runtime output to a separate path under assets/models/<name>.glb.";
  if (needsSimplify && options.preserveOriginalGeometry) {
    throw new Error("Requested triangle budget requires simplification, which conflicts with preserving the original geometry");
  }
  if (needsSimplify && hasDeformation) {
    throw new Error(
      "Cannot simplify a skinned actor or morph-target geometry automatically. Keep an unrigged raw master under art-source/<name>_raw.glb as inputPath, simplify/normalize it to assets/models/<name>.glb before rigging, or omit explicit maxTriangles to preserve the existing rig.",
    );
  }
  const textureLimit = options.maxTextureDimension ?? defaultBudget?.maxTextureDimension;
  if (textureLimit !== undefined && (!Number.isSafeInteger(textureLimit) || textureLimit < 256 || textureLimit > 4096)) {
    throw new Error("Actor maxTextureDimension must be an integer from 256 to 4096");
  }
  // Default `textureEncoding: "preserve"` keeps compliant embedded textures byte-identical;
  // only explicit `webp`, texture resize, or legacy material conversion transcodes textures.
  const textureEncoding: "webp" | "preserve" = options.textureEncoding ?? "preserve";
  const needsMaterialUpgrade = inspection.extensionsUsed?.includes("KHR_materials_pbrSpecularGlossiness") === true;
  if (needsMaterialUpgrade && outputPath === inputPath) {
    throw new Error(`Converting legacy specular-glossiness materials requires a separate output path. ${separateOutputHint}`);
  }
  const sourceTextures = textureLimit !== undefined || textureEncoding === "webp" || needsMaterialUpgrade
    ? inspectGlbTextures(input) : undefined;
  const needsTextureResize = textureLimit !== undefined &&
    sourceTextures?.images.some(t => Math.max(t.width, t.height) > textureLimit) === true;
  const needsTextureEncode = textureEncoding === "webp" && sourceTextures?.canEncodeWebp === true;
  if (needsTextureResize && outputPath === inputPath) {
    throw new Error(`Texture resizing requires a separate output path; original source is preserved. ${separateOutputHint}`);
  }
  if (needsSimplify && outputPath === inputPath) {
    throw new Error(`Triangle reduction requires a separate output path; original source is preserved. ${separateOutputHint}`);
  }
  if (needsTextureEncode && outputPath === inputPath) {
    throw new Error(`Texture WebP optimization requires a separate output path; original source is preserved. ${separateOutputHint}`);
  }
  const needsDecompress = inspection.geometryVerified === false;
  if (needsDecompress && outputPath === inputPath) {
    throw new Error(`Decoding a compressed source GLB requires a separate output path; original source is preserved. ${separateOutputHint}`);
  }
  const wantDraco =
    options.draco === false
      ? false
      : options.draco === true
        ? true
        : options.preserveOriginalGeometry === true
          ? inputHasDraco
          : Boolean(
              inputHasDraco ||
              isSourceMaster ||
              needsSimplify ||
              ((options.budgetTier !== undefined || options.assetTier !== undefined) && !hasDeformation && inspection.triangleCount >= 12),
            );
  const needsDracoEncode = wantDraco && !inputFullDraco && !hasDeformation && inspection.triangleCount > 0;
  const requireDraco = wantDraco && !hasDeformation && inspection.triangleCount > 0;
  if (options.draco === true && needsDracoEncode && outputPath === inputPath) {
    throw new Error(`Draco compression requires a separate output path; original source is preserved. ${separateOutputHint}`);
  }

  let hasSmoothNormals = inspectGlbSmoothNormals(input);
  let mode: ProcessActorGlbResult["mode"] = "contract-sidecar";
  let processingRoute: ActorProcessingRoute = outputPath === inputPath ? "contract-sidecar" : "passthrough-copy";
  let blenderVersion: string | null = null;
  const wantsSmoothNormals = options.bakeSmoothNormals ?? (styleMode === "stylized-cel");
  const needsStylePass = Boolean(
    (wantsSmoothNormals && !hasSmoothNormals) ||
    styleMode !== "pbr",
  );
  const needsCentering = options.centerOnOrigin && inspection.bounds && [0, 2].some((axis) =>
    Math.abs(inspection.bounds!.min[axis]! * 0.5 + inspection.bounds!.max[axis]! * 0.5) > 0.002);
  const needsBoundsNormalization = Boolean(
    needsCentering ||
    !inspection.bounds ||
    Math.abs(inspection.bounds.min[1]) > 0.002 ||
    Math.abs(inspection.bounds.max[1] - targetHeight) > 0.002,
  );
  const needsGeometryPass = needsDecompress || needsSimplify || needsMaterialUpgrade || autoRig ||
    needsBoundsNormalization ||
    (role === "humanoid_actor" && !inspection.hasSkinningAttributes) ||
    needsStylePass;
  const needsProcessing = needsGeometryPass || needsTextureResize || needsTextureEncode || needsDracoEncode;
  if (
    (needsBoundsNormalization || needsSimplify || needsTextureResize || needsTextureEncode || needsDecompress || needsMaterialUpgrade) &&
    (options.budgetTier !== undefined || options.assetTier !== undefined || options.textureEncoding === "webp") &&
    outputPath === inputPath
  ) {
    throw new Error(`Actor optimization requires a separate output path; original source is preserved. ${separateOutputHint}`);
  }
  const canUseWasmFallback = !options.spawnSpec && !needsMaterialUpgrade;
  const explicitBlenderRequested = Boolean(
    options.useBlender === true ||
    options.preferWasm === false ||
    options.spawnSpec ||
    (options.configuredBlenderPath && options.preferWasm !== true) ||
    needsMaterialUpgrade ||
    (wantsSmoothNormals && !hasSmoothNormals && options.preferWasm !== true && !autoRig) ||
    (options.textureEncoding === "webp" &&
      options.preferWasm !== true &&
      options.draco === undefined &&
      options.budgetTier === undefined &&
      options.assetTier === undefined),
  );
  const needsWasmTransform = Boolean(
    needsBoundsNormalization ||
    needsSimplify ||
    needsDecompress ||
    needsTextureResize ||
    needsTextureEncode ||
    needsDracoEncode,
  );

  const runWasmNormalization = async (overrideTextureEncoding?: "webp" | "preserve"): Promise<void> => {
    const effectiveTextureEncoding = overrideTextureEncoding ?? textureEncoding;
    const convertResizedToWebp =
      effectiveTextureEncoding === "preserve" && needsTextureResize && options.textureEncoding !== "preserve";
    const wasmTargetPolycount = needsSimplify && hardTriangleLimit !== undefined
      ? hardTriangleLimit
      : Math.max(inspection.triangleCount, 50_000);
    const wasmRes = await optimizeGlbZeroBlender(input, {
      targetPolycount: wasmTargetPolycount,
      maxTextureDimension: textureLimit ?? 4096,
      draco: wantDraco,
      requireDraco,
      ...(needsBoundsNormalization ? { targetHeightMeters: targetHeight, groundAndCenter: true } : {}),
      textureEncoding: effectiveTextureEncoding,
      convertResizedToWebp,
      skipSimplify: !needsSimplify,
      preserveDeformationGeometry: true,
      ...(options._dracoEncoderOverride !== undefined ? { _dracoEncoderOverride: options._dracoEncoderOverride } : {}),
      ...(signal ? { signal } : {}),
    });
    bytes = Buffer.from(wasmRes.bytes.buffer, wasmRes.bytes.byteOffset, wasmRes.bytes.byteLength);
    inspection = await inspectActorAsync(bytes, signal);
    if (inspection.geometryVerified === false) {
      throw new Error("WASM actor normalization did not produce verified runtime geometry");
    }
    if (requireDraco && !inspectGlbDracoCoverage(bytes).fullCoverage) {
      throw new Error("WASM actor normalization failed to produce full Draco coverage");
    }
    hasSmoothNormals = inspectGlbSmoothNormals(bytes);
    if (needsBoundsNormalization) {
      const tolerance = Math.max(0.002, targetHeight * 0.005);
      if (!inspection.bounds || Math.abs(inspection.bounds.min[1]) > tolerance || Math.abs(inspection.bounds.max[1] - targetHeight) > tolerance) {
        throw new Error("Exported actor world bounds do not match the requested ground and height");
      }
    }
    warnings.push(...wasmRes.warnings);
    mode = "wasm-normalized";
    processingRoute = "wasm-optimize";
    blenderVersion = null;
  };

  let localRigSummary: Omit<LocalHumanoidRigResult, "bytes"> | undefined;
  let rigRoute: ActorRigRoute | undefined = previousLocalRig?.rigRoute ?? (inspection.hasSkinningAttributes ? "existing-rig" : undefined);

  const wantsLocalAutoRig = Boolean(
    role === "humanoid_actor" &&
    !hasAuthoredMotion &&
    !explicitBlenderRequested &&
    (autoRig || options.landmarkOverrides !== undefined),
  );

  if (needsProcessing) {
    let handledByLocalAutoRig = false;
    if (wantsLocalAutoRig) {
      // Tier 2 · Zero-Blender local auto-rigging: simplify static mesh first only when explicitly over budget.
      let rigInputBytes: Uint8Array = new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
      if (needsSimplify && hardTriangleLimit !== undefined) {
        const preSimp = await optimizeGlbZeroBlender(rigInputBytes, {
          targetPolycount: hardTriangleLimit,
          maxTextureDimension: textureLimit ?? 4096,
          draco: false,
          textureEncoding: "preserve",
          skipSimplify: false,
          preserveDeformationGeometry: true,
          ...(signal ? { signal } : {}),
        });
        rigInputBytes = preSimp.bytes;
        warnings.push(...preSimp.warnings);
      }

      const rigOpts = {
        targetHeightMeters: targetHeight,
        ...(rigInputBytes.buffer !== input.buffer ? { originalSourceGlbSha256 } : {}),
        ...(options.landmarkOverrides ? { landmarkOverrides: options.landmarkOverrides } : {}),
        ...(options.facingYawDeg !== undefined ? { facingYawDeg: options.facingYawDeg } : {}),
        ...(options.posePreset ? { posePreset: options.posePreset } : {}),
        ...(signal ? { signal } : {}),
      };
      const localRes = options.useWorkerThread === false
        ? await runLocalHumanoidAutoRig(rigInputBytes, rigOpts)
        : await runLocalHumanoidAutoRigInWorker(rigInputBytes, {
            ...rigOpts,
            ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
          });
      if (localRes.reasonCodes.includes("cancelled")) {
        const abortErr = new Error("Actor local auto-rigging was cancelled");
        abortErr.name = "AbortError";
        throw abortErr;
      }

      const { bytes: riggedBytesRaw, ...rigMetaSummary } = localRes;
      localRigSummary = rigMetaSummary;

      if (localRes.status === "verified" && riggedBytesRaw) {
        let derivedBytes = Buffer.from(riggedBytesRaw.buffer, riggedBytesRaw.byteOffset, riggedBytesRaw.byteLength);
        const wantsPostRigOptimize = Boolean(
          options.draco === true ||
          needsTextureResize ||
          needsTextureEncode ||
          (defaultBudget && derivedBytes.length > defaultBudget.maxBytes && options.draco !== false),
        );
        if (wantsPostRigOptimize) {
          // Optimize compares the NEWLY RIGGED uncompressed GLB against its Draco-decoded candidate via
          // verifyRiggedGlbEquivalence and automatically falls back to the verified plain rigged GLB on mismatch.
          try {
            const postOpt = await optimizeGlbZeroBlender(derivedBytes, {
              targetPolycount: Math.max(inspection.triangleCount, 100_000),
              maxTextureDimension: textureLimit ?? 4096,
              draco: options.draco ?? (defaultBudget ? derivedBytes.length > defaultBudget.maxBytes : false),
              textureEncoding,
              convertResizedToWebp: textureEncoding === "preserve" && needsTextureResize && options.textureEncoding !== "preserve",
              skipSimplify: true,
              preserveDeformationGeometry: true,
              ...(signal ? { signal } : {}),
            });
            if (defaultBudget && postOpt.bytes.byteLength > defaultBudget.maxBytes && derivedBytes.byteLength <= defaultBudget.maxBytes) {
              warnings.push("Retained the verified plain rig within the actor byte budget.");
            } else {
              derivedBytes = Buffer.from(postOpt.bytes.buffer, postOpt.bytes.byteOffset, postOpt.bytes.byteLength);
            }
            warnings.push(...postOpt.warnings);
          } catch (error) {
            signal?.throwIfAborted();
            if (needsTextureResize) throw error;
            warnings.push("Retained the verified plain rig after optional optimization failed.");
          }
        }
        bytes = derivedBytes;
        inspection = await inspectActorAsync(bytes, signal);
        if (inspection.geometryVerified === false || !inspection.hasSkinningAttributes || inspection.playableAnimationCount !== 10) {
          throw new Error("Local auto-rigging did not produce verified runtime geometry");
        }
        hasSmoothNormals = inspectGlbSmoothNormals(bytes);
        const tolerance = Math.max(0.002, targetHeight * 0.005);
        if (!inspection.bounds || Math.abs(inspection.bounds.min[1]) > tolerance || Math.abs(inspection.bounds.max[1] - targetHeight) > tolerance) {
          throw new Error("Exported actor world bounds do not match the requested ground and height");
        }
        warnings.push(...localRes.warnings);
        mode = "local-autorig";
        processingRoute = "local-autorig";
        rigRoute = "local-autorig";
        blenderVersion = null;
        localRigSummary = { ...localRigSummary, derivedGlbSha256: sha256Hex(bytes) };
        if (needsStylePass) warnings.push("零 Blender 路径将风格化着色与描边交由运行时材质接管。");
        handledByLocalAutoRig = true;
      } else {
        rigRoute = "static-preview";
        if (localRes.diagnosticZh) warnings.push(localRes.diagnosticZh);
        warnings.push(...localRes.warnings);
      }
    }

    if (!handledByLocalAutoRig) {
      // Zero-Blender is the default for unrigged vehicle/static actors: NEVER probe or spawn Blender
      // unless explicitly opted in (useBlender / preferWasm=false / configuredBlenderPath / spawnSpec / legacy material repair).
      const useZeroBlenderRoute = !explicitBlenderRequested && canUseWasmFallback;
      const blender = useZeroBlenderRoute
        ? undefined
        : options.spawnSpec
          ? { compatible: true, binaryPath: options.spawnSpec.command, version: "test-helper" }
          : await discoverBlenderCli({
              ...(options.configuredBlenderPath ? { configuredPath: options.configuredBlenderPath } : {}),
              ...(signal ? { signal } : {}),
            });
      if (blender?.compatible && blender.binaryPath) {
        const script = resolveActorScriptPath(options.scriptPath);
        const temp = await mkdtemp(path.join(await realpath(os.tmpdir()), "pm-actor-"));
        try {
          const source = path.join(temp, "source.glb"), output = path.join(temp, "actor.glb");
          await writeFile(source, input, { flag: "wx", mode: 0o600, signal });
          const args = options.spawnSpec?.args ?? ["--background", "--factory-startup", "--disable-autoexec", "--python-exit-code", "1", "--python", script];
          const extraFlags = ["--style-mode", styleMode];
          if (wantsSmoothNormals) extraFlags.push("--bake-smooth-normals");
          else if (options.bakeSmoothNormals === false) extraFlags.push("--no-bake-smooth-normals");
          if (options.rigidAttachments === true || (options.rigidAttachments === undefined && role === "humanoid_actor" && autoRig)) {
            extraFlags.push("--rigid-attachments");
          } else if (options.rigidAttachments === false) {
            extraFlags.push("--no-rigid-attachments");
          }
          if (options.smoothWeights === true) extraFlags.push("--smooth-weights");
          else if (options.smoothWeights === false) extraFlags.push("--no-smooth-weights");
          if (!needsGeometryPass) extraFlags.push("--texture-only");
          if (needsSimplify && hardTriangleLimit !== undefined) extraFlags.push("--max-triangles", String(hardTriangleLimit));
          if (textureLimit !== undefined) extraFlags.push("--max-texture-dimension", String(textureLimit));
          if (textureEncoding === "webp" || (needsTextureResize && options.textureEncoding !== "preserve")) {
            extraFlags.push("--texture-encoding", "webp");
          }
          const run = await runProcessCollect(blender.binaryPath, [...args, "--", source, output, role, String(targetHeight), autoRig ? "1" : "0", stylePreset, ...extraFlags], {
            cwd: temp, env: buildBlenderChildEnv(), timeoutMs: options.timeoutMs ?? 120_000, ...(signal ? { signal } : {}),
          });
          signal?.throwIfAborted();
          if (run.code !== 0 || run.timedOut) throw new Error("Blender actor normalization failed: " + (run.stderr || run.stdout).slice(-1200));
          bytes = await readRegularFileBounded(output, DEFAULT_MAX_GLB_FILE_BYTES, signal);
          inspection = await inspectActorAsync(bytes, signal);
          if (inspection.geometryVerified === false) throw new Error("Blender did not produce uncompressed runtime geometry");
          if (inspection.extensionsUsed?.includes("KHR_materials_pbrSpecularGlossiness")) {
            throw new Error("Blender did not convert the legacy specular-glossiness material");
          }
          hasSmoothNormals = inspectGlbSmoothNormals(bytes);
          const tolerance = Math.max(0.002, targetHeight * 0.005);
          if (!inspection.bounds || Math.abs(inspection.bounds.min[1]) > tolerance || Math.abs(inspection.bounds.max[1] - targetHeight) > tolerance) {
            throw new Error("Exported actor world bounds do not match the requested ground and height");
          }
          // Blender Python GLB is an uncompressed intermediate artifact: finalize Draco & quality checks in Node.
          const blenderOutputDeforming =
            inspection.skinCount > 0 || inspection.hasSkinningAttributes || inspection.hasMorphTargets === true;
          const wantsPostBlenderDraco = Boolean(
            wantDraco &&
            (!options.spawnSpec || options.draco === true || inputHasDraco) &&
            (!blenderOutputDeforming || options.draco === true) &&
            (!hasSmoothNormals || options.draco === true || inputHasDraco),
          );
          if (wantsPostBlenderDraco && !inspectGlbDracoCoverage(bytes).fullCoverage) {
            const postDraco = await optimizeGlbZeroBlender(bytes, {
              targetPolycount: Math.max(inspection.triangleCount, 100_000),
              maxTextureDimension: 4096,
              draco: true,
              requireDraco: !blenderOutputDeforming,
              textureEncoding: "preserve",
              skipSimplify: true,
              preserveDeformationGeometry: true,
              ...(options._dracoEncoderOverride !== undefined ? { _dracoEncoderOverride: options._dracoEncoderOverride } : {}),
              ...(signal ? { signal } : {}),
            });
            bytes = Buffer.from(postDraco.bytes.buffer, postDraco.bytes.byteOffset, postDraco.bytes.byteLength);
            inspection = await inspectActorAsync(bytes, signal);
            if (!inspection.geometryVerified || (!blenderOutputDeforming && !inspectGlbDracoCoverage(bytes).fullCoverage)) {
              throw new Error("Post-Blender Node Draco finalization did not produce verified Draco output");
            }
            hasSmoothNormals = inspectGlbSmoothNormals(bytes);
            warnings.push(...postDraco.warnings);
          }
          mode = "blender-normalized";
          processingRoute = "blender-normalize";
          rigRoute = inspection.hasSkinningAttributes ? (rigRoute ?? "blender-rig") : "static-preview";
          blenderVersion = blender.version;
        } finally { await rm(temp, { recursive: true, force: true }); }
      } else if (needsMaterialUpgrade) {
        throw new Error(
          "该 GLB 使用了已废弃的旧版 KHR_materials_pbrSpecularGlossiness 材质扩展，请重新导出为标准 glTF 2.0 PBR Metallic-Roughness 格式的 GLB 后导入。",
        );
      } else if (canUseWasmFallback) {
        if (options.autoRig && !inspection.hasSkinningAttributes && !localRigSummary?.diagnosticZh) {
          warnings.push(
            "当前走零 Blender 纯 WASM/契约路径，未执行离线自动绑骨；如需骨骼动作，请使用云端自动绑骨（Meshy/Tripo）或导入已带骨骼的 GLB，运行时也将自动启用程序动作。",
          );
        }
        if (needsStylePass) {
          warnings.push(
            "零 Blender WASM/契约路径将风格化着色与描边交由运行时材质接管。",
          );
        }
        // Fast path 1: Already-compliant Draco static GLB needing ONLY scale/ground/center -> safe GLB JSON root TRS (BIN unchanged!).
        let handledByJsonRootTrs = false;
        if (
          inputFullDraco &&
          inspection.geometryVerified === true &&
          !needsDecompress &&
          !needsSimplify &&
          !needsTextureResize &&
          !needsTextureEncode &&
          !hasDeformation &&
          inspection.animationCount === 0 &&
          needsBoundsNormalization
        ) {
          const trs = normalizeDracoGlbViaJsonRootTrs(input, {
            targetHeightMeters: targetHeight,
            groundAndCenter: true,
            centerXZ: true,
            inspection,
          });
          if (trs.applied) {
            const candidateInspection = await inspectActorAsync(trs.bytes, signal);
            const tolerance = Math.max(0.002, targetHeight * 0.005);
            const boundsOk = Boolean(
              candidateInspection.bounds &&
              Math.abs(candidateInspection.bounds.min[1]) <= tolerance &&
              Math.abs(candidateInspection.bounds.max[1] - targetHeight) <= tolerance,
            );
            if (
              candidateInspection.geometryVerified === true &&
              candidateInspection.triangleCount === inspection.triangleCount &&
              boundsOk &&
              inspectGlbDracoCoverage(trs.bytes).fullCoverage
            ) {
              bytes = trs.bytes;
              inspection = candidateInspection;
              hasSmoothNormals = inspectGlbSmoothNormals(bytes);
              mode = "wasm-normalized";
              processingRoute = "json-root-trs";
              blenderVersion = null;
              handledByJsonRootTrs = true;
            }
          }
        }
        if (!handledByJsonRootTrs && needsWasmTransform) {
          await runWasmNormalization();
          // If an uncompressed-texture asset exceeds byte budget under default preserve mode, try purpose-aware WebP encoding.
          if (defaultBudget && bytes.length > defaultBudget.maxBytes && options.textureEncoding === undefined && sourceTextures?.canEncodeWebp) {
            await runWasmNormalization("webp");
          }
        }
      } else {
        warnings.push("已生成角色契约并在运行时进行尺寸与朝向规范化（无需安装外部 3D 软件）。");
      }
    }
  }

  // P1 · Zero-Blender vehicle wheel separation & honest actor-local wheelFit metadata.
  let rigMeta = inspectGlbRigMetadata(bytes, role, inspection);
  let wheelFit: ActorWheelFit | undefined;
  let wheelSeparationSummary: Omit<SeparateVehicleWheelsResult, "bytes"> | undefined;
  if (role === "vehicle_prop") {
    const vehicleCenter: readonly [number, number, number] = inspection.bounds
      ? [
          (inspection.bounds.min[0] + inspection.bounds.max[0]) * 0.5,
          (inspection.bounds.min[1] + inspection.bounds.max[1]) * 0.5,
          (inspection.bounds.min[2] + inspection.bounds.max[2]) * 0.5,
        ]
      : [0, 0, 0];
    if (rigMeta.wheelNodes.length > 0 && rigMeta.wheelBounds && rigMeta.wheelBounds.length === rigMeta.wheelNodes.length) {
      wheelFit = buildWheelFitFromDetectedNodes({
        glbSha256: sha256Hex(bytes),
        source: "glb-wheel-nodes",
        vehicleCenter,
        wheels: rigMeta.wheelBounds,
      });
    } else if (!hasDeformation && inspection.geometryVerified !== false && inspection.triangleCount >= 16) {
      const canAttemptSeparation =
        options.detachWheels !== false &&
        outputPath !== inputPath &&
        (!options.preserveOriginalGeometry || options.detachWheels === true) &&
        !options.spawnSpec;
      if (canAttemptSeparation) {
        const sep = await separateVehicleWheelsZeroBlender(bytes, {
          draco: wantDraco,
          requireDraco,
          ...(options._dracoEncoderOverride !== undefined ? { _dracoEncoderOverride: options._dracoEncoderOverride } : {}),
          ...(signal ? { signal } : {}),
        });
        const { bytes: separatedBytes, ...sepMeta } = sep;
        wheelSeparationSummary = sepMeta;
        if (sep.separated) {
          bytes = separatedBytes;
          inspection = await inspectActorAsync(bytes, signal);
          rigMeta = inspectGlbRigMetadata(bytes, role, inspection);
          wheelFit = sep.wheelFit;
          if (mode === "contract-sidecar") {
            mode = "wasm-normalized";
            processingRoute = "wasm-optimize";
          }
        } else {
          wheelFit = sep.wheelFit;
        }
      } else {
        try {
          const { io } = await createConfiguredNodeIO(false);
          const estDoc = await readOptimizationDocument(io, bytes);
          wheelFit = estimateVehicleWheelFitFromDoc(
            estDoc,
            sha256Hex(bytes),
            outputPath === inputPath ? "in-place-sidecar-estimate" : "wheel-separation-disabled",
          );
        } catch {
          signal?.throwIfAborted();
        }
      }
    }
  }

  if ((maxTriangles !== undefined && inspection.triangleCount < 1) ||
      (hardTriangleLimit !== undefined && inspection.triangleCount > hardTriangleLimit)) {
    throw new Error(`Processed actor did not meet its triangle budget: ${inspection.triangleCount} triangles, limit ${maxTriangles}`);
  }
  if (hardTriangleLimit === undefined && maxTriangles !== undefined && inspection.triangleCount > maxTriangles) {
    warnings.push(`Preserved skinned or morph-target geometry (${inspection.triangleCount} triangles; default budget ${maxTriangles}).`);
  }
  if (defaultBudget && bytes.length > defaultBudget.maxBytes) {
    throw new Error(`Processed actor did not meet its file byte budget: ${bytes.length} bytes, limit ${defaultBudget.maxBytes}`);
  }
  const skipSmoothNormalDracoGate =
    mode === "blender-normalized" && hasSmoothNormals && options.draco !== true && !inputHasDraco;
  if (requireDraco && !skipSmoothNormalDracoGate && !inspectGlbDracoCoverage(bytes).fullCoverage) {
    throw new Error("Processed actor failed required Draco compression coverage check");
  }
  if (sourceTextures) {
    const out = bytes === input ? sourceTextures : inspectGlbTextures(bytes);
    const lostSlot = findLostTextureSlot(sourceTextures, out);
    if (lostSlot) throw new Error(`Processed actor lost an embedded texture slot: material ${lostSlot.materialIndex} ${lostSlot.slot}`);
    if ((sourceTextures.slots.length === 0 && out.images.length < sourceTextures.images.length) ||
        (textureLimit !== undefined && out.images.some(t => Math.max(t.width, t.height) > textureLimit))) {
      throw new Error("Processed actor lost an embedded texture or did not meet its texture dimension budget");
    }
    if (textureEncoding === "webp" && out.canEncodeWebp) {
      warnings.push("Some textures retain their original format to preserve channels or avoid increasing file size.");
    }
  }
  const outputSha256 = sha256Hex(bytes);
  const outputBinSha256 = extractGlbBinSha256(bytes);
  const outputDracoCoverage = inspectGlbDracoCoverage(bytes);
  const outputTexturesAudit = inspectGlbTextureAudit(bytes);
  const metrics: ActorFidelityMetrics = {
    route: processingRoute,
    budgetTier: resolvedBudget.budgetTier,
    assetTier: resolvedBudget.assetTier,
    requestedMaxTriangles: maxTriangles ?? null,
    inputTriangles,
    outputTriangles: inspection.triangleCount,
    requestedMaxTextureDimension: textureLimit ?? null,
    textureEncoding,
    inputBytes: input.byteLength,
    outputBytes: bytes.byteLength,
    inputBinSha256,
    outputBinSha256,
    binPreserved: inputBinSha256 !== null && outputBinSha256 === inputBinSha256,
    dracoRequested: wantDraco,
    dracoCoverage: outputDracoCoverage,
    textures: outputTexturesAudit,
  };
  const rigProvenance = localRigSummary ? {
    rigOutcome: localRigSummary.status,
    rigReasonCodes: localRigSummary.reasonCodes,
    rigAlgorithmVersion: localRigSummary.algorithmVersion,
    motionPackVersion: localRigSummary.motionPackVersion,
    landmarkRevision: localRigSummary.landmarkRevision,
    ...(localRigSummary.clipMap ? { clipMap: localRigSummary.clipMap } : {}),
    ...(localRigSummary.socketMap ? { socketMap: localRigSummary.socketMap } : {}),
    ...(localRigSummary.perSlotClipSource ? { perSlotClipSource: localRigSummary.perSlotClipSource } : {}),
  } : previousLocalRig ? {
    rigOutcome: "verified" as const,
    ...(previousLocalRig.rigAlgorithmVersion ? { rigAlgorithmVersion: previousLocalRig.rigAlgorithmVersion } : {}),
    ...(previousLocalRig.motionPackVersion ? { motionPackVersion: previousLocalRig.motionPackVersion } : {}),
    ...(previousLocalRig.landmarkRevision ? { landmarkRevision: previousLocalRig.landmarkRevision } : {}),
    ...(previousLocalRig.clipMap ? { clipMap: previousLocalRig.clipMap } : {}),
    ...(previousLocalRig.socketMap ? { socketMap: previousLocalRig.socketMap } : {}),
    ...(previousLocalRig.perSlotClipSource ? { perSlotClipSource: previousLocalRig.perSlotClipSource } : {}),
  } : {};
  const contract = buildActorContractFromInspection({
    actorId,
    role,
    stylePreset,
    styleMode,
    hasSmoothNormals,
    wheelNodes: rigMeta.wheelNodes,
    wheelNodeIndices: rigMeta.wheelNodeIndices,
    ...(wheelFit ? { wheelFit } : {}),
    meshCount: rigMeta.meshCount,
    materialCount: rigMeta.materialCount,
    rigStatus: rigMeta.rigStatus,
    ...(rigRoute ? { rigRoute } : {}),
    ...rigProvenance,
    ...(rigMeta.rigidAttachments ? { rigidAttachments: rigMeta.rigidAttachments } : {}),
    sourceGlbPath: outputPath,
    sourceGlbSha256: outputSha256,
    ...(originalSourceGlbSha256 !== outputSha256 || isSourceMaster || localRigSummary
      ? { originalSourceGlbSha256 }
      : {}),
    targetHeightMeters: targetHeight,
    inspection,
  });
  contract.warnings.push(...warnings);
  validateActorContractFile(contract);
  await withWorkspaceFileLocks(root, paths, async () => {
    signal?.throwIfAborted();
    if (!input.equals(await readRegularFileBounded(absInput, DEFAULT_MAX_GLB_FILE_BYTES, signal))) throw new Error("Actor input changed during processing");
    if (localRigSummary && localRigSummary.status !== "verified" && outputPath !== inputPath) {
      const currentPath = await resolveWorkspacePath(root, outputPath, { allowMissingLeaf: true });
      if (existsSync(currentPath)) {
        const previous = await readRegularFileBounded(currentPath, DEFAULT_MAX_GLB_FILE_BYTES, signal);
        const previousInspection = await inspectActorAsync(previous, signal);
        if (previousInspection.hasSkinningAttributes || previousInspection.animationCount > 0) {
          throw new Error(localRigSummary.diagnosticZh ?? "绑骨未通过变形检查，已保留原模型");
        }
      }
    }
    const files = new Map<string, Buffer>();
    if (inputPath !== outputPath || bytes !== input) files.set(outputPath, bytes);
    files.set(contractPath, Buffer.from(JSON.stringify(contract, null, 2) + "\n"));
    const manifestAbs = await resolveWorkspacePath(root, manifestPath, { allowMissingLeaf: true });
    if (existsSync(manifestAbs)) {
      const manifest = AssetsManifestSchema.parse(JSON.parse((await readRegularFileBounded(manifestAbs, 2 * 1024 * 1024)).toString("utf8")));
      const matches = await findModel3dSlotsAtPath(createRestrictedWorkspaceOps(root), manifest.slots, outputPath);
      if (matches.some(slot => slot.adoptedHash !== outputSha256)) {
        for (const slot of matches) slot.adoptedHash = outputSha256;
        files.set(manifestPath, Buffer.from(JSON.stringify(manifest, null, 2) + "\n"));
      }
    }
    await publishActorFiles(root, files, signal);
  });
  return {
    ok: true,
    mode,
    processingRoute,
    inputPath,
    outputPath,
    contractPath,
    outputSha256,
    originalSourceGlbSha256,
    blenderVersion,
    readyForAnimation: contract.readyForAnimation,
    inspection,
    contract,
    metrics,
    ...(wheelSeparationSummary ? { wheelSeparation: wheelSeparationSummary } : {}),
    ...(localRigSummary ? { rigResult: localRigSummary } : {}),
    warnings: contract.warnings,
  };
}
