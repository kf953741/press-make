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

function buildBaseNodeResolver(baseDoc: Document): (donorDoc: Document) => Map<GltfNode, GltfNode> {
  const baseNodes = baseDoc.getRoot().listNodes();
  const byExact = new Map<string, GltfNode>();
  const ambiguousExact = new Set<string>();
  const byNorm = new Map<string, GltfNode>();
  const ambiguousNorm = new Set<string>();

  for (const node of baseNodes) {
    const raw = node.getName().trim();
    if (!raw) continue;
    if (byExact.has(raw)) ambiguousExact.add(raw);
    else byExact.set(raw, node);

    const norm = cleanBoneKey(raw);
    if (!norm) continue;
    if (byNorm.has(norm)) ambiguousNorm.add(norm);
    else byNorm.set(norm, node);
  }

  const baseSkinJoints = baseDoc.getRoot().listSkins()[0]?.listJoints() ?? [];

  return (donorDoc: Document): Map<GltfNode, GltfNode> => {
    const map = new Map<GltfNode, GltfNode>();
    const donorSkinJoints = donorDoc.getRoot().listSkins()[0]?.listJoints() ?? [];
    if (
      baseSkinJoints.length > 0 &&
      donorSkinJoints.length === baseSkinJoints.length
    ) {
      let matches = 0;
      for (let i = 0; i < baseSkinJoints.length; i++) {
        if (cleanBoneKey(donorSkinJoints[i]!.getName()) === cleanBoneKey(baseSkinJoints[i]!.getName())) {
          matches += 1;
        }
      }
      if (matches >= Math.max(1, Math.floor(baseSkinJoints.length * 0.5))) {
        for (let i = 0; i < baseSkinJoints.length; i++) {
          map.set(donorSkinJoints[i]!, baseSkinJoints[i]!);
        }
      }
    }

    for (const donorNode of donorDoc.getRoot().listNodes()) {
      if (map.has(donorNode)) continue;
      const raw = donorNode.getName().trim();
      if (!raw) continue;
      if (!ambiguousExact.has(raw)) {
        const exact = byExact.get(raw);
        if (exact) {
          map.set(donorNode, exact);
          continue;
        }
      }
      const norm = cleanBoneKey(raw);
      if (norm && !ambiguousNorm.has(norm)) {
        const normalized = byNorm.get(norm);
        if (normalized) {
          map.set(donorNode, normalized);
        }
      }
    }
    return map;
  };
}

/**
 * Merges animation clips from one or more single-clip GLB artifacts into a base rigged GLB
 * in pure JS/WASM (zero Blender), preserving original mesh, materials, textures, skin, and IBMs.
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

  const resolveNodeMap = buildBaseNodeResolver(baseDoc);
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

    const nodeMap = resolveNodeMap(donorDoc);
    const clonedAccessors = new Map<Accessor, Accessor>();
    const cloneAccessor = (src: Accessor, label: string): Accessor => {
      const cached = clonedAccessors.get(src);
      if (cached) return cached;
      const arr = src.getArray();
      if (!arr || arr.length === 0) {
        throw new Error(`Donor clip "${desiredName}" has empty animation accessor (${label})`);
      }
      if (arr instanceof Float32Array && arr.some((v) => !Number.isFinite(v))) {
        throw new Error(`Donor clip "${desiredName}" has non-finite animation values (${label})`);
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
    let boundChannels = 0;

    for (const channel of sourceAnim.listChannels()) {
      const donorTarget = channel.getTargetNode();
      const targetPath = channel.getTargetPath();
      const sampler = channel.getSampler();
      if (!donorTarget || !targetPath || !sampler) continue;

      const baseTarget = nodeMap.get(donorTarget);
      if (!baseTarget) continue;

      const targetKey = `${baseDoc.getRoot().listNodes().indexOf(baseTarget)}:${targetPath}`;
      if (seenTargets.has(targetKey)) continue;

      const srcInput = sampler.getInput();
      const srcOutput = sampler.getOutput();
      if (!srcInput || !srcOutput) continue;

      const inputCopy = cloneAccessor(srcInput, `${desiredName}_times`);
      const outputCopy = cloneAccessor(srcOutput, `${desiredName}_${targetPath}`);

      const destSampler = baseDoc
        .createAnimationSampler()
        .setInput(inputCopy)
        .setOutput(outputCopy)
        .setInterpolation(sampler.getInterpolation());
      const destChannel = baseDoc
        .createAnimationChannel()
        .setTargetNode(baseTarget)
        .setTargetPath(targetPath)
        .setSampler(destSampler);
      destAnim.addSampler(destSampler).addChannel(destChannel);
      seenTargets.add(targetKey);
      boundChannels += 1;
    }

    if (boundChannels === 0) {
      destAnim.dispose();
      throw new Error(
        `Donor clip "${desiredName}" had 0 channels matching the rigged base skeleton`,
      );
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
