/**
 * Rigged & animated glTF 2.0 GLB baker and strict post-bake verifier.
 * Preserves all original materials, textures, UVs, and extensions while attaching:
 * - Identity-node canonical actor-space meshes
 * - Transform-only `root` + 22 canonical deformation joints + exact `IBM_j = inv(M_j^0) * M_m^0`
 * - 8 semantic socket ordinary nodes (`Socket_head`, `Socket_portraitAim`, `Socket_chest`,
 *   `Socket_leftHand`, `Socket_rightHand`, `Socket_weaponGrip`, `Socket_leftFoot`, `Socket_rightFoot`)
 * - 10 first-party CC0 fighting & locomotion `Animation` clips with shared timestamps
 */

import {
  Document,
  Logger,
  NodeIO,
  PropertyType,
  type Accessor,
  type Mesh,
  type Node,
  type Primitive,
} from "@gltf-transform/core";
import { ALL_EXTENSIONS, EXTTextureWebP } from "@gltf-transform/extensions";
import { prune, unpartition } from "@gltf-transform/functions";
import { DRACO_EXTENSION, inspectGlbBufferAsync } from "../glb.js";
import { MESHOPT_EXTENSIONS } from "../gltf-accessors.js";
import type { AnalyzedActorGeometry } from "./glb-geometry.js";
import { computeInverseBindMatrix, MAT4_IDENTITY, v3Dist } from "./math.js";
import { evaluateSkeletonFK, evaluateSkinnedVertex, type BakedAnimationClip } from "./retarget-ik.js";
import {
  CANONICAL_22_JOINTS,
  CANONICAL_COMBAT_CLIP_MAP,
  CANONICAL_SOCKET_NODES,
  CC0_MOTION_PACK_VERSION,
  checkRigCancelled,
  LOCAL_AUTORIG_ALGORITHM_VERSION,
  type CanonicalSocketKey,
  type FittedSkeleton,
  type LocalRigReasonCode,
  type Mat4,
  type Vec3,
} from "./types.js";

export interface BakeRiggedGlbOutcome {
  readonly ok: boolean;
  readonly reasonCodes: readonly LocalRigReasonCode[];
  readonly warnings: readonly string[];
  readonly bytes?: Uint8Array;
  readonly maxBindPoseErrorMeters: number;
  readonly animationPackBytes: number;
  readonly socketMap: Readonly<Record<CanonicalSocketKey, string>>;
}

function buildSocketMap(): Readonly<Record<CanonicalSocketKey, string>> {
  return {
    head: CANONICAL_SOCKET_NODES.head.nodeName,
    portraitAim: CANONICAL_SOCKET_NODES.portraitAim.nodeName,
    chest: CANONICAL_SOCKET_NODES.chest.nodeName,
    leftHand: CANONICAL_SOCKET_NODES.leftHand.nodeName,
    rightHand: CANONICAL_SOCKET_NODES.rightHand.nodeName,
    weaponGrip: CANONICAL_SOCKET_NODES.weaponGrip.nodeName,
    leftFoot: CANONICAL_SOCKET_NODES.leftFoot.nodeName,
    rightFoot: CANONICAL_SOCKET_NODES.rightFoot.nodeName,
  };
}

/**
 * Bake the 22-joint skeleton, geodesic skin weights, semantic sockets, and 10 CC0 animations
 * into a self-contained uncompressed verified glTF 2.0 GLB preserving original materials/textures.
 */
export async function bakeAndVerifyRiggedGlb(params: {
  readonly geo: AnalyzedActorGeometry;
  readonly skeleton: FittedSkeleton;
  readonly joints0: Uint8Array;
  readonly weights0: Float32Array;
  readonly bakedClips: readonly BakedAnimationClip[];
  readonly originalSourceGlbSha256: string;
  readonly signal?: AbortSignal;
  readonly cancelFlag?: Int32Array;
}): Promise<BakeRiggedGlbOutcome> {
  const { geo, skeleton, joints0, weights0, bakedClips, originalSourceGlbSha256, signal, cancelFlag } = params;
  const warnings: string[] = [];
  const socketMap = buildSocketMap();

  checkRigCancelled(signal, cancelFlag);

  // 1. Compute exact rest joint world transforms & exact IBMs (`IBM_j = inv(M_j^0) * M_m^0`, with M_m^0 = I)
  const restLocalRots = skeleton.joints.map((j) => j.localRotation);
  const fkRest = evaluateSkeletonFK(skeleton, restLocalRots, skeleton.joints[0]!.localTranslation);
  const ibms: Mat4[] = [];
  const ibmFlat = new Float32Array(skeleton.joints.length * 16);
  for (let j = 0; j < skeleton.joints.length; j++) {
    const ibm = computeInverseBindMatrix(fkRest.worldMat[j]!, MAT4_IDENTITY);
    ibms.push(ibm);
    for (let k = 0; k < 16; k++) {
      if (!Number.isFinite(ibm[k]!)) {
        return {
          ok: false,
          reasonCodes: ["bind_pose_error"],
          warnings: [`Non-finite inverse-bind matrix for joint ${skeleton.joints[j]!.name}`],
          maxBindPoseErrorMeters: Infinity,
          animationPackBytes: 0,
          socketMap,
        };
      }
      ibmFlat[j * 16 + k] = ibm[k]!;
    }
  }

  // 2. Verify bind-pose reconstruction error (`<= 1e-4 * H`) across vertices BEFORE writing GLB!
  let maxBindPoseErrorMeters = 0;
  const checkStep = geo.vertexCount > 25_000 ? Math.floor(geo.vertexCount / 12_000) : 1;
  for (let v = 0; v < geo.vertexCount; v += checkStep) {
    const p: Vec3 = [geo.positions[v * 3]!, geo.positions[v * 3 + 1]!, geo.positions[v * 3 + 2]!];
    const j4: [number, number, number, number] = [
      joints0[v * 4]!, joints0[v * 4 + 1]!, joints0[v * 4 + 2]!, joints0[v * 4 + 3]!,
    ];
    const w4: [number, number, number, number] = [
      weights0[v * 4]!, weights0[v * 4 + 1]!, weights0[v * 4 + 2]!, weights0[v * 4 + 3]!,
    ];
    const skinned = evaluateSkinnedVertex(p, j4, w4, fkRest.worldMat, ibms);
    const err = v3Dist(p, skinned);
    if (err > maxBindPoseErrorMeters) maxBindPoseErrorMeters = err;
  }
  const maxAllowedBindErr = Math.max(1e-4 * skeleton.heightMeters, 1e-4);
  if (!Number.isFinite(maxBindPoseErrorMeters) || maxBindPoseErrorMeters > maxAllowedBindErr) {
    return {
      ok: false,
      reasonCodes: ["bind_pose_error"],
      warnings: [
        `Bind-pose vertex reconstruction error ${maxBindPoseErrorMeters.toExponential(2)}m exceeded limit ${maxAllowedBindErr.toExponential(2)}m`,
      ],
      maxBindPoseErrorMeters,
      animationPackBytes: 0,
      socketMap,
    };
  }

  checkRigCancelled(signal, cancelFlag);

  // 3. Build clean derived Document preserving all textures, materials, UVs, and colors from `geo.sourceDoc`!
  const doc: Document = geo.sourceDoc;
  doc.setLogger(new Logger(Logger.Verbosity.SILENT));
  const root = doc.getRoot();
  const buffer = root.listBuffers()[0] ?? doc.createBuffer("buffer");

  // Clear existing scenes, nodes, meshes, skins, animations (preserving materials & textures cleanly!)
  for (const anim of [...root.listAnimations()]) anim.dispose();
  for (const skin of [...root.listSkins()]) skin.dispose();
  for (const scene of [...root.listScenes()]) scene.dispose();
  for (const node of [...root.listNodes()]) node.dispose();

  // Keep source primitives' preserved attributes (TEXCOORD_*, COLOR_*, material) before disposing old meshes
  interface PreservedPrimData {
    material: ReturnType<Primitive["getMaterial"]>;
    extraAttrs: Array<{ semantic: string; accessor: Accessor }>;
  }
  const preservedPerPrim: PreservedPrimData[] = geo.primitives.map((fp) => {
    const extraAttrs: Array<{ semantic: string; accessor: Accessor }> = [];
    for (const semantic of fp.sourcePrimitive.listSemantics()) {
      if (
        semantic === "POSITION" ||
        semantic === "NORMAL" ||
        semantic === "TANGENT" ||
        semantic.startsWith("JOINTS_") ||
        semantic.startsWith("WEIGHTS_")
      ) {
        continue;
      }
      const acc = fp.sourcePrimitive.getAttribute(semantic);
      if (acc && acc.getCount() === fp.vertexCount) {
        // Clone accessor array if shared across multiple instanced primitives
        const rawArr = acc.getArray();
        if (rawArr) {
          const copied = doc
            .createAccessor(semantic)
            .setType(acc.getType())
            .setNormalized(acc.getNormalized())
            .setArray(rawArr.slice())
            .setBuffer(buffer);
          extraAttrs.push({ semantic, accessor: copied });
        }
      }
    }
    return { material: fp.sourcePrimitive.getMaterial(), extraAttrs };
  });

  for (const oldMesh of [...root.listMeshes()]) {
    for (const oldPrim of [...oldMesh.listPrimitives()]) oldPrim.dispose();
    oldMesh.dispose();
  }

  // Dispose compressed geometry extensions so the baked reference output is verified uncompressed float32
  for (const extName of [...MESHOPT_EXTENSIONS, DRACO_EXTENSION]) {
    doc.disposeExtension(extName);
  }
  if (root.listTextures().some((tex) => tex.getMimeType().toLowerCase() === "image/webp")) {
    doc.createExtension(EXTTextureWebP).setRequired(true);
  }

  // Create canonical scene
  const scene = doc.createScene("ActorScene");
  root.setDefaultScene(scene);

  // Create transform-only `root` parent node + 22 canonical deformation joint nodes
  const rootJointNode = doc.createNode("root").setTranslation([0, 0, 0]).setRotation([0, 0, 0, 1]).setScale([1, 1, 1]);
  scene.addChild(rootJointNode);

  const jointNodes: Node[] = [];
  for (let j = 0; j < skeleton.joints.length; j++) {
    const jt = skeleton.joints[j]!;
    const jNode = doc
      .createNode(jt.name)
      .setTranslation([jt.localTranslation[0], jt.localTranslation[1], jt.localTranslation[2]])
      .setRotation([jt.localRotation[0], jt.localRotation[1], jt.localRotation[2], jt.localRotation[3]])
      .setScale([1, 1, 1]);
    jointNodes.push(jNode);
    if (jt.parentIndex < 0) {
      rootJointNode.addChild(jNode);
    } else {
      jointNodes[jt.parentIndex]!.addChild(jNode);
    }
  }

  // Attach semantic socket ordinary child nodes (NOT in skin.joints!)
  for (const [key, cfg] of Object.entries(CANONICAL_SOCKET_NODES) as Array<
    [CanonicalSocketKey, (typeof CANONICAL_SOCKET_NODES)[CanonicalSocketKey]]
  >) {
    const sockSpec = skeleton.sockets[key];
    const parentIdx = CANONICAL_22_JOINTS.indexOf(cfg.parentJoint);
    const parentNode = jointNodes[parentIdx] ?? rootJointNode;
    const sNode = doc
      .createNode(cfg.nodeName)
      .setTranslation([sockSpec.localTranslation[0], sockSpec.localTranslation[1], sockSpec.localTranslation[2]])
      .setRotation([
        sockSpec.localRotation[0],
        sockSpec.localRotation[1],
        sockSpec.localRotation[2],
        sockSpec.localRotation[3],
      ])
      .setScale([1, 1, 1]);
    parentNode.addChild(sNode);
  }

  // Create Skin (22 deformation joints, exact column-major IBMs, skeleton = root)
  const ibmAccessor = doc
    .createAccessor("inverseBindMatrices")
    .setType("MAT4")
    .setArray(ibmFlat)
    .setBuffer(buffer);
  const skin = doc.createSkin("PressMakeHumanoidSkin").setSkeleton(rootJointNode).setInverseBindMatrices(ibmAccessor);
  for (const jNode of jointNodes) {
    skin.addJoint(jNode);
  }

  // Create identity-node canonical mesh containing all baked actor-space primitives
  const actorMesh: Mesh = doc.createMesh("HumanoidActor");
  for (let pIdx = 0; pIdx < geo.primitives.length; pIdx++) {
    const fp = geo.primitives[pIdx]!;
    const preserved = preservedPerPrim[pIdx]!;
    const prim = doc.createPrimitive();

    const posAcc = doc.createAccessor("POSITION").setType("VEC3").setArray(fp.positions).setBuffer(buffer);
    prim.setAttribute("POSITION", posAcc);

    if (fp.normals) {
      const normAcc = doc.createAccessor("NORMAL").setType("VEC3").setArray(fp.normals).setBuffer(buffer);
      prim.setAttribute("NORMAL", normAcc);
    }
    if (fp.tangents) {
      const tanAcc = doc.createAccessor("TANGENT").setType("VEC4").setArray(fp.tangents).setBuffer(buffer);
      prim.setAttribute("TANGENT", tanAcc);
    }
    for (const extra of preserved.extraAttrs) {
      prim.setAttribute(extra.semantic, extra.accessor);
    }

    // Slice per-primitive JOINTS_0 (U8 VEC4) and WEIGHTS_0 (F32 VEC4)
    const primJoints = joints0.slice(fp.vertexOffset * 4, (fp.vertexOffset + fp.vertexCount) * 4);
    const primWeights = weights0.slice(fp.vertexOffset * 4, (fp.vertexOffset + fp.vertexCount) * 4);
    const jAcc = doc.createAccessor("JOINTS_0").setType("VEC4").setArray(primJoints).setBuffer(buffer);
    const wAcc = doc.createAccessor("WEIGHTS_0").setType("VEC4").setArray(primWeights).setBuffer(buffer);
    prim.setAttribute("JOINTS_0", jAcc);
    prim.setAttribute("WEIGHTS_0", wAcc);

    // Compact indices: Uint16 when vertexCount <= 65535 else Uint32
    const idxArray = fp.vertexCount <= 65_535 ? new Uint16Array(fp.indices) : fp.indices;
    const idxAcc = doc.createAccessor("indices").setType("SCALAR").setArray(idxArray).setBuffer(buffer);
    prim.setIndices(idxAcc);

    if (preserved.material) {
      prim.setMaterial(preserved.material);
    }
    actorMesh.addPrimitive(prim);
  }

  const meshNode = doc
    .createNode("HumanoidActorMesh")
    .setMesh(actorMesh)
    .setSkin(skin)
    .setTranslation([0, 0, 0])
    .setRotation([0, 0, 0, 1])
    .setScale([1, 1, 1]);
  scene.addChild(meshNode);

  // 4. Bake all 10 CC0 animation clips with shared time accessors and LINEAR interpolation
  let animationPackBytes = 0;
  for (const baked of bakedClips) {
    checkRigCancelled(signal, cancelFlag);
    const anim = doc.createAnimation(baked.name);
    const timeAcc = doc
      .createAccessor(`${baked.name}_times`)
      .setType("SCALAR")
      .setArray(baked.times)
      .setBuffer(buffer);
    animationPackBytes += baked.times.byteLength;

    for (const track of baked.tracks) {
      const targetNode = jointNodes[track.jointIndex]!;
      const rotAcc = doc
        .createAccessor(`${baked.name}_j${track.jointIndex}_rot`)
        .setType("VEC4")
        .setArray(track.rotations)
        .setBuffer(buffer);
      animationPackBytes += track.rotations.byteLength;
      const rotSampler = doc
        .createAnimationSampler()
        .setInput(timeAcc)
        .setOutput(rotAcc)
        .setInterpolation("LINEAR");
      const rotChannel = doc
        .createAnimationChannel()
        .setTargetNode(targetNode)
        .setTargetPath("rotation")
        .setSampler(rotSampler);
      anim.addSampler(rotSampler).addChannel(rotChannel);

      if (track.translations) {
        const transAcc = doc
          .createAccessor(`${baked.name}_j${track.jointIndex}_pos`)
          .setType("VEC3")
          .setArray(track.translations)
          .setBuffer(buffer);
        animationPackBytes += track.translations.byteLength;
        const transSampler = doc
          .createAnimationSampler()
          .setInput(timeAcc)
          .setOutput(transAcc)
          .setInterpolation("LINEAR");
        const transChannel = doc
          .createAnimationChannel()
          .setTargetNode(targetNode)
          .setTargetPath("translation")
          .setSampler(transSampler);
        anim.addSampler(transSampler).addChannel(transChannel);
      }
    }
  }

  // Record provenance metadata in asset.extras.pressmake
  const asset = root.getAsset();
  const prevExtras = (asset.extras && typeof asset.extras === "object" ? asset.extras : {}) as Record<string, unknown>;
  const prevPm = (prevExtras.pressmake && typeof prevExtras.pressmake === "object" ? prevExtras.pressmake : {}) as Record<string, unknown>;
  asset.extras = {
    ...prevExtras,
    pressmake: {
      ...prevPm,
      localAutoRig: {
        algorithmVersion: LOCAL_AUTORIG_ALGORITHM_VERSION,
        motionPackVersion: CC0_MOTION_PACK_VERSION,
        originalSourceGlbSha256,
        landmarkRevision: skeleton.landmarkRevision,
        detectedPose: skeleton.detectedPose,
        clipMap: { ...CANONICAL_COMBAT_CLIP_MAP },
        socketMap: { ...socketMap },
      },
    },
  };

  // Prune orphan accessors from disposed source meshes and consolidate into a single binary chunk
  await doc.transform(
    prune({
      keepAttributes: true,
      keepSolidTextures: true,
      keepLeaves: true,
      propertyTypes: [PropertyType.ACCESSOR, PropertyType.BUFFER],
    }),
  );
  if (root.listBuffers().length > 1) {
    await doc.transform(unpartition());
  }

  checkRigCancelled(signal, cancelFlag);
  const io = new NodeIO().registerExtensions(ALL_EXTENSIONS);
  const glbBytes = await io.writeBinary(doc);

  // 5. Strict post-bake structural + intake verification on the serialized bytes!
  const report = await inspectGlbBufferAsync(glbBytes, signal ? { signal } : {});
  if (
    !report.valid ||
    !report.selfContained ||
    report.geometryVerified === false ||
    !report.hasSkinningAttributes ||
    report.invalidSkinningAttributes ||
    report.unsupportedSkinningInfluences ||
    report.skinCount < 1 ||
    report.jointCount !== CANONICAL_22_JOINTS.length ||
    report.humanoidRigCoverage < 0.95
  ) {
    return {
      ok: false,
      reasonCodes: ["intake_rejected"],
      warnings: [
        `Baked GLB failed structural skin check (valid=${report.valid}, joints=${report.jointCount}, cov=${report.humanoidRigCoverage}, invalidSkin=${String(report.invalidSkinningAttributes)})`,
      ],
      maxBindPoseErrorMeters,
      animationPackBytes,
      socketMap,
    };
  }
  if ((report.playableAnimationCount ?? 0) !== bakedClips.length) {
    return {
      ok: false,
      reasonCodes: ["clip_validation_failed"],
      warnings: [
        `Baked GLB playableAnimationCount=${String(report.playableAnimationCount)} !== expected ${bakedClips.length}`,
      ],
      maxBindPoseErrorMeters,
      animationPackBytes,
      socketMap,
    };
  }

  return {
    ok: true,
    reasonCodes: [],
    warnings,
    bytes: glbBytes,
    maxBindPoseErrorMeters,
    animationPackBytes,
    socketMap,
  };
}
