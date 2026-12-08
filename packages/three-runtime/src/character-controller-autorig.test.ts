/**
 * Item 66 · Three.js Runtime Integration Proof:
 * Loads a locally auto-rigged 22-joint + 10-clip CC0 humanoid GLB into Three.js,
 * proves `cloneCharacterVisual` isolation between P1 & P2, verifies `createCharacterAnimationController`
 * (`strictClipBinding: true`, all 9 combat slots bound with `simplifiedMotion: false`),
 * fixed-tick active hit windows, hit-stop, KO hold, and `resolveActorSockets` (`weaponGrip`, `portraitAim`, etc.).
 */

import * as THREE from "three";
import { describe, expect, it } from "vitest";
import {
  CANONICAL_COMBAT_CLIP_MAP,
  runLocalHumanoidAutoRig,
} from "../../core/dist/humanoid-rig/index.js";
import { buildStaticHumanoidGlb } from "../../core/dist/humanoid-rig/test-fixtures.js";
import { readGlbDocument } from "../../core/dist/glb.js";
import { createAccessorReader } from "../../core/dist/gltf-accessors.js";
import { cloneCharacterVisual, createCharacterAnimationController } from "./character-controller.js";
import { resolveActorSockets } from "./socket-resolver.js";

/** Build a real Three.js SkinnedMesh + Skeleton + AnimationClip[] from serialized uncompressed GLB bytes. */
function buildThreeSceneFromRiggedGlb(glbBytes: Uint8Array): {
  root: THREE.Group;
  clips: THREE.AnimationClip[];
} {
  const { doc, binary } = readGlbDocument(Buffer.from(glbBytes));
  const accessors = (doc.accessors ?? []) as Record<string, unknown>[];
  const bufferViews = (doc.bufferViews ?? []) as Record<string, unknown>[];
  const buffers = (doc.buffers ?? []) as Record<string, unknown>[];
  const readAcc = createAccessorReader(accessors, bufferViews, buffers, binary);

  const nodes = (doc.nodes ?? []) as Array<{
    name?: string;
    mesh?: number;
    skin?: number;
    children?: number[];
    translation?: [number, number, number];
    rotation?: [number, number, number, number];
    scale?: [number, number, number];
  }>;
  const meshes = (doc.meshes ?? []) as Array<{
    primitives: Array<{ attributes: Record<string, number>; indices?: number }>;
  }>;
  const skins = (doc.skins ?? []) as Array<{ joints: number[]; inverseBindMatrices?: number }>;
  const skin = skins[0]!;
  const jointSet = new Set(skin.joints);

  const objects: THREE.Object3D[] = nodes.map((n, i) => {
    let obj: THREE.Object3D;
    if (jointSet.has(i)) {
      obj = new THREE.Bone();
    } else if (typeof n.mesh === "number") {
      const prim = meshes[n.mesh]!.primitives[0]!;
      const posR = readAcc(prim.attributes.POSITION!, "VEC3")!;
      const jR = readAcc(prim.attributes.JOINTS_0!, "VEC4")!;
      const wR = readAcc(prim.attributes.WEIGHTS_0!, "VEC4")!;
      const posArr = new Float32Array(posR.count * 3);
      const jArr = new Uint16Array(jR.count * 4);
      const wArr = new Float32Array(wR.count * 4);
      for (let v = 0; v < posR.count; v++) {
        posArr[v * 3] = posR.read(v, 0);
        posArr[v * 3 + 1] = posR.read(v, 1);
        posArr[v * 3 + 2] = posR.read(v, 2);
        for (let k = 0; k < 4; k++) {
          jArr[v * 4 + k] = jR.read(v, k);
          wArr[v * 4 + k] = wR.read(v, k);
        }
      }
      const geom = new THREE.BufferGeometry();
      geom.setAttribute("position", new THREE.BufferAttribute(posArr, 3));
      geom.setAttribute("skinIndex", new THREE.BufferAttribute(jArr, 4));
      geom.setAttribute("skinWeight", new THREE.BufferAttribute(wArr, 4));
      if (typeof prim.indices === "number") {
        const idxR = readAcc(prim.indices, "SCALAR")!;
        const idxArr = new Uint32Array(idxR.count);
        for (let k = 0; k < idxR.count; k++) idxArr[k] = idxR.read(k, 0);
        geom.setIndex(new THREE.BufferAttribute(idxArr, 1));
      }
      obj = new THREE.SkinnedMesh(geom, new THREE.MeshStandardMaterial());
    } else {
      obj = new THREE.Group();
    }
    obj.name = n.name ?? `node_${i}`;
    if (n.translation) obj.position.set(n.translation[0], n.translation[1], n.translation[2]);
    if (n.rotation) obj.quaternion.set(n.rotation[0], n.rotation[1], n.rotation[2], n.rotation[3]);
    if (n.scale) obj.scale.set(n.scale[0], n.scale[1], n.scale[2]);
    return obj;
  });

  for (let i = 0; i < nodes.length; i++) {
    for (const c of nodes[i]!.children ?? []) {
      objects[i]!.add(objects[c]!);
    }
  }
  const root = new THREE.Group();
  root.name = "LoadedActorScene";
  const sceneNodes = ((doc.scenes as Array<{ nodes?: number[] }>)[0]?.nodes) ?? [];
  for (const idx of sceneNodes) root.add(objects[idx]!);
  root.updateMatrixWorld(true);

  const bones = skin.joints.map((ji) => objects[ji] as THREE.Bone);
  const ibmR = readAcc(skin.inverseBindMatrices!, "MAT4")!;
  const boneInverses: THREE.Matrix4[] = [];
  for (let j = 0; j < bones.length; j++) {
    const arr = new Array<number>(16);
    for (let k = 0; k < 16; k++) arr[k] = ibmR.read(j, k);
    boneInverses.push(new THREE.Matrix4().fromArray(arr));
  }
  const skeleton = new THREE.Skeleton(bones, boneInverses);
  root.traverse((o) => {
    if ((o as THREE.SkinnedMesh).isSkinnedMesh) {
      (o as THREE.SkinnedMesh).bind(skeleton, new THREE.Matrix4());
    }
  });

  const animations = (doc.animations ?? []) as Array<{
    name?: string;
    channels: Array<{ sampler: number; target: { node: number; path: string } }>;
    samplers: Array<{ input: number; output: number }>;
  }>;
  const clips = animations.map((anim) => {
    const tracks: THREE.KeyframeTrack[] = [];
    for (const ch of anim.channels) {
      const sampler = anim.samplers[ch.sampler]!;
      const tR = readAcc(sampler.input, "SCALAR")!;
      const times = new Float32Array(tR.count);
      for (let i = 0; i < tR.count; i++) times[i] = tR.read(i, 0);
      const targetName = nodes[ch.target.node]?.name ?? `node_${ch.target.node}`;
      if (ch.target.path === "rotation") {
        const vR = readAcc(sampler.output, "VEC4")!;
        const vals = new Float32Array(vR.count * 4);
        for (let i = 0; i < vR.count; i++) {
          for (let k = 0; k < 4; k++) vals[i * 4 + k] = vR.read(i, k);
        }
        tracks.push(new THREE.QuaternionKeyframeTrack(`${targetName}.quaternion`, times, vals));
      } else if (ch.target.path === "translation") {
        const vR = readAcc(sampler.output, "VEC3")!;
        const vals = new Float32Array(vR.count * 3);
        for (let i = 0; i < vR.count; i++) {
          for (let k = 0; k < 3; k++) vals[i * 3 + k] = vR.read(i, k);
        }
        tracks.push(new THREE.VectorKeyframeTrack(`${targetName}.position`, times, vals));
      }
    }
    return new THREE.AnimationClip(anim.name ?? "clip", -1, tracks);
  });

  return { root, clips };
}

describe("Item 66 · Three-runtime local auto-rigged character controller & socket integration", () => {
  it("binds all 9 combat slots cleanly with strictClipBinding, isolated P1/P2 clones, real grip motion, hit windows, hit-stop, and KO hold", async () => {
    const rawGlb = await buildStaticHumanoidGlb({ variant: "a-pose", targetTriangles: 1_800 });
    const rigged = await runLocalHumanoidAutoRig(rawGlb);
    expect(rigged.status).toBe("verified");
    expect(rigged.bytes).toBeDefined();

    const loaded = buildThreeSceneFromRiggedGlb(rigged.bytes!);
    expect(loaded.clips.length).toBe(10);

    const p1Visual = cloneCharacterVisual(loaded.root);
    const p2Visual = cloneCharacterVisual(loaded.root);

    const p1 = createCharacterAnimationController({
      visualRoot: p1Visual,
      actorId: "p1-fighter",
      clips: loaded.clips,
      clipMap: CANONICAL_COMBAT_CLIP_MAP,
      strictClipBinding: true,
    });
    const p2 = createCharacterAnimationController({
      visualRoot: p2Visual,
      actorId: "p2-fighter",
      clips: loaded.clips,
      clipMap: CANONICAL_COMBAT_CLIP_MAP,
      strictClipBinding: true,
    });

    const diag = p1.getAnimationDiagnostics();
    expect(diag.simplifiedMotion).toBe(false);
    expect(diag.hasRiggedBones).toBe(true);
    expect(diag.clipCount).toBe(10);
    for (const slot of ["idle", "move", "run", "block", "light", "heavy", "special", "hit", "ko"] as const) {
      expect(diag.slotSources[slot]).toBe("clip");
    }

    // All 8 semantic sockets resolve (even without passing explicit socketMap!)
    const p1Sockets = resolveActorSockets(p1Visual);
    const p2Sockets = resolveActorSockets(p2Visual);
    for (const key of ["head", "leftHand", "rightHand", "leftFoot", "rightFoot", "chest", "weaponGrip", "portraitAim"] as const) {
      expect(p1Sockets.getSocket(key)).not.toBeNull();
    }

    const restGrip = p1Sockets.getSocketWorldPosition("weaponGrip")!.clone();
    expect(p1.playAction({ kind: "heavy" })).toBe(true);
    p2.setLocomotion({ speed: 0, guarding: true });

    let activeOpened = -1;
    let activeClosed = -1;
    for (let tick = 1; tick <= 28; tick++) {
      const d1 = p1.stepFixed({ tick, dt: 1 / 60 });
      p2.stepFixed({ tick, dt: 1 / 60 });
      if (d1.activeWindowOpen && activeOpened === -1) activeOpened = tick;
      if (!d1.activeWindowOpen && activeOpened !== -1 && activeClosed === -1) activeClosed = tick;
      if (tick === 12) {
        p1Visual.updateMatrixWorld(true);
        p2Visual.updateMatrixWorld(true);
        const p1Grip = p1Sockets.getSocketWorldPosition("weaponGrip")!;
        const p2Grip = p2Sockets.getSocketWorldPosition("weaponGrip")!;
        // Heavy slash drives real wrist/grip motion and P1/P2 skeletons remain completely isolated!
        expect(p1Grip.distanceTo(restGrip)).toBeGreaterThan(0.15);
        expect(p1Grip.distanceTo(p2Grip)).toBeGreaterThan(0.10);
      }
    }
    expect(activeOpened).toBeGreaterThanOrEqual(9);
    expect(activeClosed).toBeGreaterThan(activeOpened);

    // Hit-stop freezes visual playback deterministically
    expect(p1.playAction({ kind: "light", force: true })).toBe(true);
    expect(p1.stepFixed({ tick: 40, dt: 1 / 60, hitStopped: true }).hitStopped).toBe(true);

    // KO clamps into ko-hold
    expect(p1.playAction({ kind: "ko", force: true })).toBe(true);
    let koDiag = p1.getAnimationDiagnostics();
    for (let tick = 41; tick <= 80; tick++) {
      koDiag = p1.stepFixed({ tick, dt: 1 / 60 });
    }
    expect(koDiag.isKo).toBe(true);
    expect(koDiag.actionPhase).toBe("ko-hold");

    p1.dispose();
    p2.dispose();
  });
});
