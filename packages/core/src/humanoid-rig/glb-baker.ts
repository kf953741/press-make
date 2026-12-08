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
import { CC0_MOTION_CLIPS, CC0_PACK_REFERENCE_HEIGHT } from "./cc0-motion-pack.js";
import type { AnalyzedActorGeometry } from "./glb-geometry.js";
import { computeInverseBindMatrix, MAT4_IDENTITY, m4Mul, v3Dist } from "./math.js";
import { evaluateSkeletonFK, isCombatWristContactFrame, type BakedAnimationClip } from "./retarget-ik.js";
import {
  CANONICAL_22_JOINT_INDEX,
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
  type Quat,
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
  readonly rigInputGlbSha256?: string;
  readonly signal?: AbortSignal;
  readonly cancelFlag?: Int32Array;
}): Promise<BakeRiggedGlbOutcome> {
  const { geo, skeleton, joints0, weights0, bakedClips, originalSourceGlbSha256, rigInputGlbSha256, signal, cancelFlag } = params;
  const warnings: string[] = [];
  const socketMap = buildSocketMap();

  checkRigCancelled(signal, cancelFlag);
  const toleranceScale = Math.min(1, skeleton.heightMeters / CC0_PACK_REFERENCE_HEIGHT);
  const maxFootDrift = 0.02 * toleranceScale;
  const maxWristError = 0.01 * toleranceScale;
  const invalidClip = (warning: string): BakeRiggedGlbOutcome => ({
    ok: false, reasonCodes: ["clip_validation_failed"], warnings: [warning],
    maxBindPoseErrorMeters: 0, animationPackBytes: 0, socketMap,
  });

  const badPlant = bakedClips.find(clip => !Number.isFinite(clip.maxFootPlantDriftMeters) || clip.maxFootPlantDriftMeters > maxFootDrift);
  if (badPlant) {
    return invalidClip(Number.isFinite(badPlant.maxFootPlantDriftMeters)
      ? `Clip ${badPlant.name} exceeded its planted ankle tolerance (${badPlant.maxFootPlantDriftMeters.toFixed(4)} m).`
      : `Clip ${badPlant.name} has an unreachable planted foot pose.`);
  }
  const badContact = bakedClips.find(clip => !Number.isFinite(clip.maxCombatWristErrorMeters) || clip.maxCombatWristErrorMeters > maxWristError);
  if (badContact) {
    return invalidClip(`Clip ${badContact.name} missed its combat wrist target by ${badContact.maxCombatWristErrorMeters.toFixed(4)} m.`);
  }
  // Check the Float32 tracks themselves at every authored contact frame.
  for (const clip of bakedClips) {
    checkRigCancelled(signal, cancelFlag);
    const definition = CC0_MOTION_CLIPS.find((candidate) => candidate.name === clip.name);
    if (!definition || clip.contactFrames?.length !== clip.times.length || clip.times.length < 2) {
      return invalidClip(`Clip ${clip.name} has incomplete contact frames.`);
    }
    for (let f = 0; f < clip.times.length; f++) {
      const time = f === clip.times.length - 1 ? (definition.loop ? 0 : definition.durationSec) : clip.times[f]!;
      const authored = definition.sampleFrame(time, definition.durationSec);
      const contact = clip.contactFrames[f]!;
      if (
        !contact ||
        (isCombatWristContactFrame(definition, time) && (!contact.leftWristTarget || !contact.rightWristTarget)) ||
        (authored.plantLeftFoot && !contact.plantLeftFoot) ||
        (authored.plantRightFoot && !contact.plantRightFoot)
      ) {
        return invalidClip(`Clip ${clip.name} frame ${f} is missing required contact data.`);
      }
      const { hand_l, hand_r, foot_l, foot_r } = CANONICAL_22_JOINT_INDEX;
      const targets = [
        [hand_l, contact.leftWristTarget, maxWristError],
        [hand_r, contact.rightWristTarget, maxWristError],
        [foot_l, contact.plantLeftFoot ? skeleton.joints[foot_l]!.worldPos : undefined, maxFootDrift],
        [foot_r, contact.plantRightFoot ? skeleton.joints[foot_r]!.worldPos : undefined, maxFootDrift],
      ] as const;
      if (targets.every(([, target]) => target === undefined)) continue;

      const frameRots: Quat[] = skeleton.joints.map((j) => j.localRotation);
      let frameHipPos: Vec3 = skeleton.joints[0]!.localTranslation;
      for (const tr of clip.tracks) {
        frameRots[tr.jointIndex] = [
          tr.rotations[f * 4]!,
          tr.rotations[f * 4 + 1]!,
          tr.rotations[f * 4 + 2]!,
          tr.rotations[f * 4 + 3]!,
        ];
        if (tr.jointIndex === 0 && tr.translations) {
          frameHipPos = [tr.translations[f * 3]!, tr.translations[f * 3 + 1]!, tr.translations[f * 3 + 2]!];
        }
      }
      const fk = evaluateSkeletonFK(skeleton, frameRots, frameHipPos);
      for (const [jointIndex, target, tolerance] of targets) {
        if (!target) continue;
        const err = v3Dist(fk.worldPos[jointIndex]!, target);
        if (!Number.isFinite(err) || err > tolerance) {
          return invalidClip(`Clip ${clip.name} frame ${f} missed its ${CANONICAL_22_JOINTS[jointIndex]} contact by ${err.toFixed(4)} m.`);
        }
      }
    }
  }

  // 1. Compute exact rest joint world transforms & exact IBMs (`IBM_j = inv(M_j^0) * M_m^0`, with M_m^0 = I)
  const restLocalRots = skeleton.joints.map((j) => j.localRotation);
  const fkRest = evaluateSkeletonFK(skeleton, restLocalRots, skeleton.joints[0]!.localTranslation);
  const restSkinMatrices: Mat4[] = [];
  const ibmFlat = new Float32Array(skeleton.joints.length * 16);
  for (let j = 0; j < skeleton.joints.length; j++) {
    const ibm = computeInverseBindMatrix(fkRest.worldMat[j]!, MAT4_IDENTITY);
    for (let k = 0; k < 16; k++) {
      const stored = Math.fround(ibm[k]!);
      if (!Number.isFinite(stored)) {
        return {
          ok: false,
          reasonCodes: ["bind_pose_error"],
          warnings: [`Non-finite inverse-bind matrix for joint ${skeleton.joints[j]!.name}`],
          maxBindPoseErrorMeters: Infinity,
          animationPackBytes: 0,
          socketMap,
        };
      }
      ibmFlat[j * 16 + k] = stored;
    }
    restSkinMatrices.push(m4Mul(fkRest.worldMat[j]!, Array.from(ibmFlat.subarray(j * 16, j * 16 + 16)) as unknown as Mat4));
  }

  // Check every vertex against the actual float32 inverse bind matrices.
  let maxBindPoseErrorMeters = 0;
  for (let v = 0; v < geo.vertexCount; v++) {
    if ((v & 8191) === 0) checkRigCancelled(signal, cancelFlag);
    const x = geo.positions[v * 3]!, y = geo.positions[v * 3 + 1]!, z = geo.positions[v * 3 + 2]!;
    let sx = 0, sy = 0, sz = 0, sum = 0, seenJoints = 0;
    for (let k = v * 4; k < v * 4 + 4; k++) {
      const joint = joints0[k]!;
      const matrix = restSkinMatrices[joint];
      const weight = weights0[k]!;
      if (weight === 0 && matrix) continue;
      if (!matrix || !Number.isFinite(weight) || weight < 0 || weight > 1 || (seenJoints & (1 << joint))) {
        return {
          ok: false, reasonCodes: ["skin_weight_error"], warnings: [`Invalid skin influence at vertex ${v}`],
          maxBindPoseErrorMeters: Infinity, animationPackBytes: 0, socketMap,
        };
      }
      seenJoints |= 1 << joint;
      sum += weight;
      sx += weight * (matrix[0] * x + matrix[4] * y + matrix[8] * z + matrix[12]);
      sy += weight * (matrix[1] * x + matrix[5] * y + matrix[9] * z + matrix[13]);
      sz += weight * (matrix[2] * x + matrix[6] * y + matrix[10] * z + matrix[14]);
    }
    if (Math.abs(sum - 1) > 1e-7) {
      return {
        ok: false, reasonCodes: ["skin_weight_error"], warnings: [`Weights at vertex ${v} sum to ${sum}`],
        maxBindPoseErrorMeters: Infinity, animationPackBytes: 0, socketMap,
      };
    }
    maxBindPoseErrorMeters = Math.max(maxBindPoseErrorMeters, Math.hypot(sx - x, sy - y, sz - z));
  }
  const maxAllowedBindErr = 1e-4 * skeleton.heightMeters;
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
    const anim = doc.createAnimation(baked.name).setExtras({
      pressmakeMotion: {
        runtimeSlot: baked.runtimeSlot,
        loop: baked.loop,
        clampLastFrame: baked.clampLastFrame,
        inPlace: baked.inPlace,
        referenceSpeedMps: baked.referenceSpeedMps,
        ...(baked.markers ? { markers: baked.markers } : {}),
      },
    });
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
        ...(rigInputGlbSha256 ? { rigInputGlbSha256 } : {}),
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
  const report = await inspectGlbBufferAsync(glbBytes, {
    strictGeometry: { maxTriangles: geo.triangleCount, maxVertices: Math.max(geo.vertexCount, geo.triangleCount * 3) },
    ...(signal ? { signal } : {}),
  });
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
