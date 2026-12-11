import {
  Accessor,
  Document,
  Logger,
  PropertyType,
  type Node as GltfNode,
} from "@gltf-transform/core";
import { prune, unpartition } from "@gltf-transform/functions";
import { DRACO_EXTENSION } from "./glb.js";
import {
  createConfiguredNodeIO,
  readOptimizationDocument,
  validateOptimizationGeometry,
} from "./glb-wasm-optimizer.js";
import { MESHOPT_EXTENSIONS } from "./gltf-accessors.js";

export interface GlbAnimationClipDonor {
  readonly clipName: string;
  readonly bytes: Uint8Array;
}

export interface CloudRigGlbMetadata {
  readonly provider?: string | undefined;
  readonly rigTaskId?: string | undefined;
  readonly rigVersionId?: string | undefined;
  readonly clipMap?: Readonly<Record<string, string>> | undefined;
}

export interface MergeGlbAnimationsOptions {
  readonly baseRiggedBytes: Uint8Array;
  readonly donors: readonly GlbAnimationClipDonor[];
  readonly replaceExistingAnimations?: boolean | undefined;
  readonly cloudRigMetadata?: CloudRigGlbMetadata | undefined;
  readonly signal?: AbortSignal | undefined;
}

export interface MergeGlbAnimationsResult {
  readonly bytes: Uint8Array;
  readonly clipNames: readonly string[];
  readonly mergedCount: number;
}

function cleanBoneKey(name: string): string {
  const withoutNs = name.includes(":")
    ? name.slice(name.lastIndexOf(":") + 1)
    : name.includes("|")
      ? name.slice(name.lastIndexOf("|") + 1)
      : name;
  return withoutNs.toLowerCase().replace(/[^a-z0-9]/g, "");
}

function buildParentMap(doc: Document): Map<GltfNode, GltfNode | null> {
  const parentMap = new Map<GltfNode, GltfNode | null>();
  for (const node of doc.getRoot().listNodes()) {
    if (!parentMap.has(node)) parentMap.set(node, null);
    for (const child of node.listChildren()) {
      parentMap.set(child, node);
    }
  }
  return parentMap;
}

function getAncestorNormChain(node: GltfNode, parentMap: Map<GltfNode, GltfNode | null>): string[] {
  const chain: string[] = [];
  let cur = parentMap.get(node) ?? null;
  const seen = new Set<GltfNode>();
  while (cur && !seen.has(cur)) {
    seen.add(cur);
    const norm = cleanBoneKey(cur.getName().trim());
    if (norm) chain.push(norm);
    cur = parentMap.get(cur) ?? null;
  }
  return chain;
}

function isNodeAncestor(
  candidateAncestor: GltfNode,
  node: GltfNode,
  parentMap: Map<GltfNode, GltfNode | null>,
): boolean {
  let cur = parentMap.get(node) ?? null;
  const seen = new Set<GltfNode>();
  while (cur && !seen.has(cur)) {
    if (cur === candidateAncestor) return true;
    seen.add(cur);
    cur = parentMap.get(cur) ?? null;
  }
  return false;
}

function buildSkinIbmByNode(doc: Document): Map<GltfNode, Float32Array> {
  const byNode = new Map<GltfNode, Float32Array>();
  for (const skin of doc.getRoot().listSkins()) {
    const joints = skin.listJoints();
    const ibmArr = skin.getInverseBindMatrices()?.getArray();
    if (!ibmArr || ibmArr.length < joints.length * 16) continue;
    for (let i = 0; i < joints.length; i++) {
      const joint = joints[i];
      if (!joint || byNode.has(joint)) continue;
      const mat = new Float32Array(16);
      for (let k = 0; k < 16; k++) {
        mat[k] = Number(ibmArr[i * 16 + k]);
      }
      byNode.set(joint, mat);
    }
  }
  return byNode;
}

function quatAngleDiff(
  a: readonly [number, number, number, number],
  b: readonly [number, number, number, number],
): number {
  const lenA = Math.hypot(a[0], a[1], a[2], a[3]) || 1;
  const lenB = Math.hypot(b[0], b[1], b[2], b[3]) || 1;
  const dot = Math.min(
    1,
    Math.abs(
      (a[0] / lenA) * (b[0] / lenB) +
        (a[1] / lenA) * (b[1] / lenB) +
        (a[2] / lenA) * (b[2] / lenB) +
        (a[3] / lenA) * (b[3] / lenB),
    ),
  );
  return 2 * Math.acos(dot);
}

function assertNodeLocalRotationScaleCompatible(
  donorNode: GltfNode,
  baseNode: GltfNode,
  label: string,
  clipLabel: string,
): void {
  const dq = donorNode.getRotation();
  const bq = baseNode.getRotation();
  if (quatAngleDiff(dq, bq) > 0.05) {
    throw new Error(
      `Donor clip "${clipLabel}" bind-pose rotation/axis mismatch on ${label} "${donorNode.getName()}"`,
    );
  }
  const ds = donorNode.getScale();
  const bs = baseNode.getScale();
  for (let k = 0; k < 3; k++) {
    const dv = ds[k]!;
    const bv = bs[k]!;
    if (Math.abs(dv - bv) > 1e-3 * Math.max(1, Math.abs(dv), Math.abs(bv))) {
      throw new Error(
        `Donor clip "${clipLabel}" bind-pose scale mismatch on ${label} "${donorNode.getName()}"`,
      );
    }
  }
}

function assertBindPoseSpatialCompatibility(
  donorNode: GltfNode,
  baseNode: GltfNode,
  donorIbm: Float32Array | undefined,
  baseIbm: Float32Array | undefined,
  clipLabel: string,
): void {
  assertNodeLocalRotationScaleCompatible(donorNode, baseNode, "node", clipLabel);
  const dt = donorNode.getTranslation();
  const bt = baseNode.getTranslation();
  const dist = Math.hypot(dt[0] - bt[0], dt[1] - bt[1], dt[2] - bt[2]);
  const transTol = Math.max(
    1e-3,
    1e-2 * Math.max(Math.hypot(dt[0], dt[1], dt[2]), Math.hypot(bt[0], bt[1], bt[2])),
  );
  if (dist > transTol) {
    throw new Error(
      `Donor clip "${clipLabel}" bind-pose local translation mismatch on node "${donorNode.getName()}"`,
    );
  }
  if (donorIbm && baseIbm) {
    for (let i = 0; i < 16; i++) {
      const a = donorIbm[i]!;
      const b = baseIbm[i]!;
      const isTranslationCol = i === 12 || i === 13 || i === 14;
      const tol = isTranslationCol
        ? Math.max(0.01, 0.02 * Math.max(Math.abs(a), Math.abs(b)))
        : 0.02;
      if (Math.abs(a - b) > tol) {
        throw new Error(
          `Donor clip "${clipLabel}" inverseBindMatrices space mismatch on node "${donorNode.getName()}"`,
        );
      }
    }
  }
}

function buildStrictBaseNodeResolver(baseDoc: Document) {
  const baseNodes = baseDoc.getRoot().listNodes();
  const baseParentMap = buildParentMap(baseDoc);
  const baseSkinJointSet = new Set<GltfNode>();
  for (const skin of baseDoc.getRoot().listSkins()) {
    for (const joint of skin.listJoints()) baseSkinJointSet.add(joint);
  }
  const baseSkinIbmByNode = buildSkinIbmByNode(baseDoc);

  const byExact = new Map<string, GltfNode[]>();
  const byNorm = new Map<string, GltfNode[]>();
  const baseIndex = new Map<GltfNode, number>();

  baseNodes.forEach((node, idx) => {
    baseIndex.set(node, idx);
    const raw = node.getName().trim();
    if (!raw) return;
    const exactList = byExact.get(raw);
    if (exactList) exactList.push(node);
    else byExact.set(raw, [node]);

    const norm = cleanBoneKey(raw);
    if (!norm) return;
    const normList = byNorm.get(norm);
    if (normList) normList.push(node);
    else byNorm.set(norm, [node]);
  });

  return (
    donorDoc: Document,
    donorTargets: ReadonlySet<GltfNode>,
    clipLabel: string,
  ): Map<GltfNode, GltfNode> => {
    const donorParentMap = buildParentMap(donorDoc);
    const donorSkinJointSet = new Set<GltfNode>();
    for (const skin of donorDoc.getRoot().listSkins()) {
      for (const joint of skin.listJoints()) donorSkinJointSet.add(joint);
    }
    const donorSkinIbmByNode = buildSkinIbmByNode(donorDoc);

    const map = new Map<GltfNode, GltfNode>();
    const reverseMap = new Map<GltfNode, GltfNode>();

    for (const donorNode of donorTargets) {
      const raw = donorNode.getName().trim();
      const norm = cleanBoneKey(raw);
      if (!raw || !norm) {
        throw new Error(`Donor clip "${clipLabel}" targets an unnamed node`);
      }

      const exactCandidates = byExact.get(raw) ?? [];
      let candidates = exactCandidates.length > 0 ? exactCandidates : (byNorm.get(norm) ?? []);
      if (candidates.length === 0) {
        throw new Error(
          `Donor clip "${clipLabel}" references unmappable target node "${raw}"`,
        );
      }

      if (donorSkinJointSet.size > 0 && baseSkinJointSet.size > 0) {
        const donorIsJoint = donorSkinJointSet.has(donorNode);
        candidates = candidates.filter((c) => baseSkinJointSet.has(c) === donorIsJoint);
        if (candidates.length === 0) {
          throw new Error(
            `Donor clip "${clipLabel}" target node "${raw}" has incompatible joint role with base skeleton`,
          );
        }
      } else if (candidates.length > 1 && baseSkinJointSet.size > 0) {
        const jointsOnly = candidates.filter((c) => baseSkinJointSet.has(c));
        if (jointsOnly.length > 0) candidates = jointsOnly;
      }

      if (candidates.length > 1) {
        const donorChain = getAncestorNormChain(donorNode, donorParentMap);
        for (let depth = 0; depth < donorChain.length && candidates.length > 1; depth++) {
          const expectedAnc = donorChain[depth]!;
          const narrowed = candidates.filter(
            (c) => getAncestorNormChain(c, baseParentMap)[depth] === expectedAnc,
          );
          if (narrowed.length > 0) candidates = narrowed;
        }
      }

      if (candidates.length !== 1) {
        throw new Error(
          `Donor clip "${clipLabel}" has ambiguous target node "${raw}" (${candidates.length} candidates)`,
        );
      }

      const chosen = candidates[0]!;
      const existingDonor = reverseMap.get(chosen);
      if (existingDonor && existingDonor !== donorNode) {
        throw new Error(
          `Donor clip "${clipLabel}" maps multiple nodes ("${existingDonor.getName()}" and "${raw}") onto base node "${chosen.getName()}"`,
        );
      }
      map.set(donorNode, chosen);
      reverseMap.set(chosen, donorNode);
    }

    // Verify direct-parent hierarchy, ancestor consistency, and bind-pose local TRS / IBM spatial compatibility.
    for (const [donorNode, baseNode] of map.entries()) {
      const donorParent = donorParentMap.get(donorNode) ?? null;
      const baseParent = baseParentMap.get(baseNode) ?? null;
      if (donorParent && map.has(donorParent)) {
        const mappedParent = map.get(donorParent)!;
        if (mappedParent !== baseParent) {
          throw new Error(
            `Donor clip "${clipLabel}" hierarchy mismatch: "${donorNode.getName()}" direct parent "${donorParent.getName()}" mapped to "${mappedParent.getName()}", expected "${baseParent?.getName() ?? "(root)"}"`,
          );
        }
      } else if (donorParent !== null && baseParent !== null) {
        const donorParentNorm = cleanBoneKey(donorParent.getName().trim());
        const baseParentNorm = cleanBoneKey(baseParent.getName().trim());
        const parentIsBone =
          donorSkinJointSet.has(donorParent) ||
          baseSkinJointSet.has(baseParent) ||
          (Boolean(donorParentNorm) && (byNorm.get(donorParentNorm)?.some((n) => baseSkinJointSet.has(n)) ?? false));
        if (parentIsBone && donorParentNorm !== baseParentNorm) {
          throw new Error(
            `Donor clip "${clipLabel}" hierarchy mismatch: "${donorNode.getName()}" direct parent is "${donorParent.getName()}" in donor, but "${baseParent.getName()}" in base`,
          );
        }
        assertNodeLocalRotationScaleCompatible(donorParent, baseParent, "parent", clipLabel);
      } else if ((donorParent === null) !== (baseParent === null)) {
        const nonNullParent = donorParent ?? baseParent!;
        const nonNullNorm = cleanBoneKey(nonNullParent.getName().trim());
        const parentIsBone =
          (baseParent !== null && baseSkinJointSet.has(baseParent)) ||
          (donorParent !== null && donorSkinJointSet.has(donorParent)) ||
          (Boolean(nonNullNorm) && (byNorm.get(nonNullNorm)?.some((n) => baseSkinJointSet.has(n)) ?? false));
        if (parentIsBone) {
          throw new Error(
            `Donor clip "${clipLabel}" hierarchy mismatch: "${donorNode.getName()}" parent "${nonNullParent.getName()}" is absent in ${donorParent === null ? "donor" : "base"}`,
          );
        }
        const pq = nonNullParent.getRotation();
        const ps = nonNullParent.getScale();
        if (
          quatAngleDiff(pq, [0, 0, 0, 1]) > 0.05 ||
          ps.some((v) => Math.abs(v - 1) > 1e-3)
        ) {
          throw new Error(
            `Donor clip "${clipLabel}" parent space mismatch on "${nonNullParent.getName()}" for "${donorNode.getName()}"`,
          );
        }
      }

      assertBindPoseSpatialCompatibility(
        donorNode,
        baseNode,
        donorSkinIbmByNode.get(donorNode),
        baseSkinIbmByNode.get(baseNode),
        clipLabel,
      );

      const baseChain = getAncestorNormChain(baseNode, baseParentMap);
      let curDonorParent = donorParent;
      const seen = new Set<GltfNode>();
      while (curDonorParent && !seen.has(curDonorParent)) {
        seen.add(curDonorParent);
        const mappedParent = map.get(curDonorParent);
        if (mappedParent) {
          if (!isNodeAncestor(mappedParent, baseNode, baseParentMap)) {
            throw new Error(
              `Donor clip "${clipLabel}" hierarchy mismatch: "${donorNode.getName()}" is under "${curDonorParent.getName()}" in donor, but "${baseNode.getName()}" is not under "${mappedParent.getName()}" in base`,
            );
          }
          break;
        }
        const donorParentNorm = cleanBoneKey(curDonorParent.getName().trim());
        if (
          donorParentNorm &&
          donorSkinJointSet.has(curDonorParent) &&
          byNorm.has(donorParentNorm) &&
          !baseChain.includes(donorParentNorm)
        ) {
          throw new Error(
            `Donor clip "${clipLabel}" hierarchy mismatch: "${donorNode.getName()}" is under skeleton joint "${curDonorParent.getName()}" in donor, which is not an ancestor of "${baseNode.getName()}" in base`,
          );
        }
        curDonorParent = donorParentMap.get(curDonorParent) ?? null;
      }
    }

    return map;
  };
}

/**
 * Merges animation clips from one or more single-clip GLB artifacts into a base rigged GLB
 * in pure JS/WASM (zero Blender), preserving original mesh, materials, textures, skin, and IBMs.
 * Uses strict 1-to-1 semantic/hierarchy node mapping and fails closed on any unmappable or dropped track.
 */
export async function mergeGlbAnimations(
  options: MergeGlbAnimationsOptions,
): Promise<MergeGlbAnimationsResult> {
  options.signal?.throwIfAborted();
  if (options.donors.length === 0) {
    throw new Error("mergeGlbAnimations requires at least one animation donor GLB");
  }

  const { io } = await createConfiguredNodeIO(false);
  options.signal?.throwIfAborted();
  const baseDoc = await readOptimizationDocument(io, options.baseRiggedBytes);
  validateOptimizationGeometry(baseDoc);
  baseDoc.setLogger(new Logger(Logger.Verbosity.SILENT));

  const root = baseDoc.getRoot();
  const buffer = root.listBuffers()[0] ?? baseDoc.createBuffer("buffer");
  if (options.replaceExistingAnimations !== false) {
    for (const existingAnim of [...root.listAnimations()]) {
      existingAnim.dispose();
    }
  }

  const resolveNodeMap = buildStrictBaseNodeResolver(baseDoc);
  const clipNames: string[] = [];
  const usedClipNames = new Set<string>(
    root.listAnimations().map((anim) => anim.getName()).filter(Boolean),
  );

  for (const donor of options.donors) {
    options.signal?.throwIfAborted();
    const desiredName = donor.clipName.trim();
    if (!desiredName) {
      throw new Error("mergeGlbAnimations donor clipName must be non-empty");
    }
    if (usedClipNames.has(desiredName)) {
      throw new Error(`Duplicate clipName "${desiredName}" in mergeGlbAnimations`);
    }

    const donorDoc = await readOptimizationDocument(io, donor.bytes);
    validateOptimizationGeometry(donorDoc);
    const donorAnims = donorDoc.getRoot().listAnimations();
    const sourceAnim =
      donorAnims.find((anim) => anim.listChannels().length > 0) ?? donorAnims[0];
    if (!sourceAnim || sourceAnim.listChannels().length === 0) {
      throw new Error(`Donor GLB for clip "${desiredName}" contains no animation channels`);
    }

    const channels = sourceAnim.listChannels();
    const donorTargets = new Set<GltfNode>();
    for (const channel of channels) {
      const donorTarget = channel.getTargetNode();
      const targetPath = channel.getTargetPath();
      const sampler = channel.getSampler();
      if (!donorTarget || !targetPath || !sampler) {
        throw new Error(`Donor clip "${desiredName}" contains an incomplete animation channel`);
      }
      donorTargets.add(donorTarget);
    }

    const nodeMap = resolveNodeMap(donorDoc, donorTargets, desiredName);
    const clonedAccessors = new Map<Accessor, Accessor>();
    const cloneAccessor = (src: Accessor, label: string, checkTimestamps = false): Accessor => {
      const cached = clonedAccessors.get(src);
      if (cached) return cached;
      const arr = src.getArray();
      if (!arr || arr.length === 0) {
        throw new Error(`Donor clip "${desiredName}" has empty animation accessor (${label})`);
      }
      if (arr instanceof Float32Array && arr.some((v) => !Number.isFinite(v))) {
        throw new Error(`Donor clip "${desiredName}" has non-finite animation values (${label})`);
      }
      if (checkTimestamps) {
        let last = -1;
        for (let i = 0; i < arr.length; i++) {
          const t = Number(arr[i]);
          if (!Number.isFinite(t) || t < 0 || t <= last) {
            throw new Error(`Donor clip "${desiredName}" has non-monotonic animation timestamps`);
          }
          last = t;
        }
        if (last <= 0) {
          throw new Error(`Donor clip "${desiredName}" has zero animation duration`);
        }
      }
      const copy = baseDoc
        .createAccessor(label)
        .setType(src.getType())
        .setNormalized(src.getNormalized())
        .setArray(arr.slice())
        .setBuffer(buffer);
      clonedAccessors.set(src, copy);
      return copy;
    };

    const destAnim = baseDoc.createAnimation(desiredName);
    const seenTargets = new Set<string>();
    const baseNodeList = baseDoc.getRoot().listNodes();
    let boundChannels = 0;

    try {
      for (const channel of channels) {
        const donorTarget = channel.getTargetNode()!;
        const targetPath = channel.getTargetPath()!;
        const sampler = channel.getSampler()!;
        const baseTarget = nodeMap.get(donorTarget);
        if (!baseTarget) {
          throw new Error(
            `Donor clip "${desiredName}" references unmappable target node "${donorTarget.getName() || "(unnamed)"}"`,
          );
        }

        const targetKey = `${baseNodeList.indexOf(baseTarget)}:${targetPath}`;
        if (seenTargets.has(targetKey)) {
          throw new Error(
            `Donor clip "${desiredName}" has duplicate animation channel for "${baseTarget.getName()}:${targetPath}"`,
          );
        }

        const srcInput = sampler.getInput();
        const srcOutput = sampler.getOutput();
        if (!srcInput || !srcOutput) {
          throw new Error(`Donor clip "${desiredName}" sampler is missing input or output accessor`);
        }
        const interpolation = sampler.getInterpolation();
        const expectedOutputType =
          targetPath === "rotation"
            ? "VEC4"
            : targetPath === "translation" || targetPath === "scale"
              ? "VEC3"
              : "SCALAR";
        if (srcInput.getType() !== "SCALAR" || srcOutput.getType() !== expectedOutputType) {
          throw new Error(
            `Donor clip "${desiredName}" sampler accessor type mismatch for "${baseTarget.getName()}:${targetPath}"`,
          );
        }
        const expectedCount =
          interpolation === "CUBICSPLINE" && targetPath !== "weights"
            ? srcInput.getCount() * 3
            : srcInput.getCount();
        if (targetPath !== "weights" && srcOutput.getCount() !== expectedCount) {
          throw new Error(
            `Donor clip "${desiredName}" sampler keyframe count mismatch (${srcOutput.getCount()} vs ${expectedCount}) for "${baseTarget.getName()}:${targetPath}"`,
          );
        }

        const inputCopy = cloneAccessor(srcInput, `${desiredName}_times`, true);
        const outputCopy = cloneAccessor(srcOutput, `${desiredName}_${targetPath}`, false);

        const destSampler = baseDoc
          .createAnimationSampler()
          .setInput(inputCopy)
          .setOutput(outputCopy)
          .setInterpolation(interpolation);
        const destChannel = baseDoc
          .createAnimationChannel()
          .setTargetNode(baseTarget)
          .setTargetPath(targetPath)
          .setSampler(destSampler);
        destAnim.addSampler(destSampler).addChannel(destChannel);
        seenTargets.add(targetKey);
        boundChannels += 1;
      }

      if (boundChannels !== channels.length) {
        throw new Error(
          `Donor clip "${desiredName}" dropped channels (${boundChannels}/${channels.length})`,
        );
      }
    } catch (err) {
      destAnim.dispose();
      throw err;
    }

    usedClipNames.add(desiredName);
    clipNames.push(desiredName);
  }

  if (options.cloudRigMetadata) {
    const asset = root.getAsset();
    const prevExtras =
      asset.extras && typeof asset.extras === "object"
        ? (asset.extras as Record<string, unknown>)
        : {};
    const prevPm =
      prevExtras.pressmake && typeof prevExtras.pressmake === "object"
        ? (prevExtras.pressmake as Record<string, unknown>)
        : {};
    asset.extras = {
      ...prevExtras,
      pressmake: {
        ...prevPm,
        cloudRig: {
          ...(options.cloudRigMetadata.provider ? { provider: options.cloudRigMetadata.provider } : {}),
          ...(options.cloudRigMetadata.rigTaskId ? { rigTaskId: options.cloudRigMetadata.rigTaskId } : {}),
          ...(options.cloudRigMetadata.rigVersionId ? { rigVersionId: options.cloudRigMetadata.rigVersionId } : {}),
          ...(options.cloudRigMetadata.clipMap ? { clipMap: options.cloudRigMetadata.clipMap } : {}),
        },
      },
    };
  }

  for (const name of [...MESHOPT_EXTENSIONS, DRACO_EXTENSION]) {
    baseDoc.disposeExtension(name);
  }
  await baseDoc.transform(
    prune({
      keepAttributes: true,
      keepSolidTextures: true,
      keepLeaves: true,
      propertyTypes: [PropertyType.ACCESSOR, PropertyType.BUFFER],
    }),
  );
  if (root.listBuffers().length > 1) {
    await baseDoc.transform(unpartition());
  }

  options.signal?.throwIfAborted();
  const outBytes = await io.writeBinary(baseDoc);
  return {
    bytes: new Uint8Array(outBytes.buffer, outBytes.byteOffset, outBytes.byteLength),
    clipNames,
    mergedCount: clipNames.length,
  };
}
