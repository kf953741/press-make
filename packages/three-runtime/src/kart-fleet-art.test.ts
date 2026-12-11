import * as THREE from "three";
import { GLTFLoader, type GLTF } from "three/addons/loaders/GLTFLoader.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  cloneAnimatedKartDriver,
  fitAnimatedKartDriver,
  fitPosedKartDriver,
  inspectKartFleetPair,
  loadKartFleetRacer,
  mountKartShell,
} from "./kart-fleet-art.js";

import { mountSeatedDriver } from "./hero-presentation.js";
import { VOXA_HUMANOID_52_EXPECTED_PARENT } from "./voxa-humanoid-skeleton.js";

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function pair() {
  const body = new THREE.Group(), driver = new THREE.Group();
  const mesh = () => new THREE.Mesh(new THREE.BoxGeometry(), new THREE.MeshStandardMaterial());
  const seat = new THREE.Object3D();
  seat.name = "Socket_Seat";
  body.add(seat);
  for (const name of ["wheel_FL", "wheel_FR", "wheel_RL", "wheel_RR"]) {
    const wheel = new THREE.Group();
    wheel.name = name;
    wheel.add(mesh());
    body.add(wheel);
  }
  const torso = new THREE.Group(), helmet = new THREE.Group();
  torso.name = "Driver_torso"; helmet.name = "Driver_helmet";
  helmet.add(mesh()); torso.add(helmet); driver.add(torso);
  return { body, driver };
}

describe("separate kart and driver asset contract", () => {
  it("requires a unique visible seat/axle/driver configuration", () => {
    const { body, driver } = pair();
    expect(inspectKartFleetPair(body, driver)).toEqual([]);
    const duplicate = new THREE.Object3D();
    duplicate.name = "socket_seat";
    body.add(duplicate);
    body.getObjectByName("wheel_FR")!.visible = false;
    driver.getObjectByName("Driver_helmet")!.visible = false;
    expect(inspectKartFleetPair(body, driver)).toEqual([
      "missing-wheel:wheel_fr", "missing-seat-socket", "missing-articulated-driver",
    ]);
  });

  it("rejects same asset for body and driver as well as a cancelled load", async () => {
    const scene = new THREE.Scene();
    const params = { role:"player" as const, objectId:"hero", bodyUrl:"./same.glb", driverUrl:"./same.glb" };
    await expect(loadKartFleetRacer(scene, params)).rejects.toThrow(/separate asset URLs/);
    await expect(loadKartFleetRacer(scene, { ...params, signal:AbortSignal.abort() })).rejects.toThrow(/abort/i);
    expect(scene.children).toHaveLength(0);
  });
});

it("mounts a named wheel-and-seat donor under the full-resolution visual shell without editing geometry", () => {
  const { body, driver } = pair();
  const placeholder = new THREE.Mesh(new THREE.BoxGeometry(2,1,2),new THREE.MeshStandardMaterial());
  body.add(placeholder);
  const visual = new THREE.Mesh(new THREE.BoxGeometry(.075,.038,.15), new THREE.MeshStandardMaterial());
  const shell = new THREE.Group();
  shell.add(visual);
  const originalPositions = visual.geometry.getAttribute("position").array.slice();
  const restore = mountKartShell(body, shell, {
    glbUrl:"./source.glb",lengthMeters:3,groundClearanceMeters:.1,yawRadians:Math.PI,seatOffset:[0,.54,.06],
  });
  expect(placeholder.parent).toBeNull();
  expect(inspectKartFleetPair(body,driver)).toEqual([]);
  const measured = new THREE.Box3().setFromObject(shell);
  expect(measured.max.z-measured.min.z).toBeCloseTo(3);
  expect(measured.min.y).toBeCloseTo(.1);
  expect(visual.geometry.getAttribute("position").array).toEqual(originalPositions);
  restore();
  expect(shell.parent).toBeNull();
  expect(placeholder.parent).toBe(body);
});

it("requires explicit opt-in for posed art and keeps the original geometry with the pelvis at the seat", () => {
  const { body } = pair();
  const source = new THREE.Group();
  const mesh = new THREE.Mesh(new THREE.BoxGeometry(.6, 2, 1), new THREE.MeshStandardMaterial());
  mesh.name = "face_and_helmet_single_piece";
  mesh.position.set(1, 2, 3);
  source.add(mesh);
  expect(inspectKartFleetPair(body, source)).toContain("missing-articulated-driver");
  expect(inspectKartFleetPair(body, source, "posed")).toEqual([]);
  expect(() => fitPosedKartDriver(source, { seatedHeightMeters:1, pelvisAnchor:[0,0,0] })).toThrow(/pelvis/);
  expect(source.parent).toBeNull();
  const anchor = new THREE.Vector3(1, 1.4, 3.2);
  const fit = fitPosedKartDriver(source, { seatedHeightMeters:1, pelvisAnchor:[1,1.4,3.2], yawRadians:Math.PI });
  expect(source.localToWorld(anchor).length()).toBeLessThan(1e-9);
  expect(new THREE.Box3().setFromObject(fit).getSize(new THREE.Vector3()).y).toBeCloseTo(1);
  const original = mesh.rotation.clone();
  const driver = mountSeatedDriver(body, fit, { scale:1, baseLean:0, rigPolicy:"whole-body" });
  driver.update({ speed:15, steer:1, dt:.06 });
  expect(mesh.rotation.equals(original)).toBe(true);
  expect(driver.headPivot).toBe(driver.torsoPivot);
  expect(driver.torsoPivot.rotation.y).toBe(0);
  expect(driver.torsoPivot.rotation.z).not.toBe(0);
  driver.dispose();
  expect(fit.parent).toBeNull();
});

function buildSkinnedTPoseDriverFixture() {
  const root = new THREE.Group();
  root.name = "VoxaRiggedDriverScene";

  const hips = new THREE.Bone();
  hips.name = "Hips";
  hips.position.set(0, 0.9, 0);

  const spine = new THREE.Bone();
  spine.name = "Spine";
  spine.position.set(0, 0.25, 0);
  hips.add(spine);

  const head = new THREE.Bone();
  head.name = "Head";
  head.position.set(0, 0.25, 0);
  spine.add(head);

  const thighL = new THREE.Bone();
  thighL.name = "Thigh_L";
  thighL.position.set(-0.11, -0.05, 0);
  hips.add(thighL);

  const thighR = new THREE.Bone();
  thighR.name = "Thigh_R";
  thighR.position.set(0.11, -0.05, 0);
  hips.add(thighR);

  const armR = new THREE.Bone();
  armR.name = "Arm_R";
  armR.position.set(0.2, 0.15, 0);
  spine.add(armR);

  const bones = [hips, spine, head, thighL, thighR, armR];

  // Merge 5 weighted sub-boxes into one SkinnedMesh in standing T-Pose (y = 0.0 .. 1.80).
  const parts: Array<{ geo: THREE.BufferGeometry; boneIndex: number }> = [
    { geo: new THREE.BoxGeometry(0.4, 0.6, 0.24).translate(0, 1.1, 0), boneIndex: 0 }, // Pelvis/torso: y = 0.80..1.40
    { geo: new THREE.BoxGeometry(0.24, 0.4, 0.24).translate(0, 1.6, 0), boneIndex: 2 }, // Head: y = 1.40..1.80
    { geo: new THREE.BoxGeometry(0.14, 0.85, 0.16).translate(-0.11, 0.425, 0), boneIndex: 3 }, // Thigh_L: y = 0.0..0.85
    { geo: new THREE.BoxGeometry(0.14, 0.85, 0.16).translate(0.11, 0.425, 0), boneIndex: 4 }, // Thigh_R: y = 0.0..0.85
    { geo: new THREE.BoxGeometry(0.4, 0.15, 0.12).translate(0.4, 1.275, 0), boneIndex: 5 }, // Arm_R: x = 0.2..0.6
  ];

  const positions: number[] = [];
  const normals: number[] = [];
  const skinIndices: number[] = [];
  const skinWeights: number[] = [];

  for (const part of parts) {
    const nonIdx = part.geo.index ? part.geo.toNonIndexed() : part.geo;
    const pos = nonIdx.getAttribute("position");
    const norm = nonIdx.getAttribute("normal");
    for (let i = 0; i < pos.count; i++) {
      positions.push(pos.getX(i), pos.getY(i), pos.getZ(i));
      normals.push(norm.getX(i), norm.getY(i), norm.getZ(i));
      skinIndices.push(part.boneIndex, 0, 0, 0);
      skinWeights.push(1, 0, 0, 0);
    }
    if (nonIdx !== part.geo) nonIdx.dispose();
    part.geo.dispose();
  }

  const geo = new THREE.BufferGeometry();
  geo.setAttribute("position", new THREE.Float32BufferAttribute(positions, 3));
  geo.setAttribute("normal", new THREE.Float32BufferAttribute(normals, 3));
  geo.setAttribute("skinIndex", new THREE.Uint16BufferAttribute(skinIndices, 4));
  geo.setAttribute("skinWeight", new THREE.Float32BufferAttribute(skinWeights, 4));
  geo.computeBoundingBox();

  const mat = new THREE.MeshStandardMaterial({ name: "driver_suit", color: 0x3b82f6 });
  const skinnedMesh = new THREE.SkinnedMesh(geo, mat);
  skinnedMesh.name = "Driver_Body_Skinned";

  root.add(hips);
  root.add(skinnedMesh);
  root.updateMatrixWorld(true);

  const skeleton = new THREE.Skeleton(bones);
  skinnedMesh.bind(skeleton);

  // Seated driving clip: thighs swing forward -90deg (min.y = 0.77, seated height = 1.03m vs T-pose 1.80m),
  // and Arm_R steers over t = 0..1s.
  const sitQuat = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(1, 0, 0), -Math.PI / 2);
  const armStart = new THREE.Quaternion();
  const armMid = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 1, 0), Math.PI / 3);
  const sitValues = [sitQuat.x, sitQuat.y, sitQuat.z, sitQuat.w, sitQuat.x, sitQuat.y, sitQuat.z, sitQuat.w];

  const drivingClip = new THREE.AnimationClip("Driving_Seated", 1.0, [
    new THREE.QuaternionKeyframeTrack("Thigh_L.quaternion", [0, 1], sitValues),
    new THREE.QuaternionKeyframeTrack("Thigh_R.quaternion", [0, 1], sitValues),
    new THREE.QuaternionKeyframeTrack(
      "Arm_R.quaternion",
      [0, 0.5, 1],
      [
        armStart.x, armStart.y, armStart.z, armStart.w,
        armMid.x, armMid.y, armMid.z, armMid.w,
        armStart.x, armStart.y, armStart.z, armStart.w,
      ],
    ),
  ]);

  const idleClip = new THREE.AnimationClip("Idle_Standing", 1.0, [
    new THREE.QuaternionKeyframeTrack(
      "Spine.quaternion",
      [0, 0.5, 1],
      [0, 0, 0, 1, 0.05, 0, 0, 1, 0, 0, 0, 1],
    ),
  ]);

  return { root, skinnedMesh, skeleton, bones, drivingClip, idleClip };
}

function buildKartBodyFixture() {
  const body = new THREE.Group();
  body.name = "KartDonorScene";
  const seat = new THREE.Object3D();
  seat.name = "Socket_Seat";
  seat.position.set(0, 0.42, 0.08);
  body.add(seat);

  const chassis = new THREE.Mesh(
    new THREE.BoxGeometry(1.4, 0.65, 2.4),
    new THREE.MeshStandardMaterial({ name: "body_paint", color: 0xdc2626 }),
  );
  chassis.position.set(0, 0.55, 0);
  body.add(chassis);

  const wheelDefs: readonly [string, number, number][] = [
    ["wheel_FL", -0.75, -0.82],
    ["wheel_FR", 0.75, -0.82],
    ["wheel_RL", -0.78, 0.84],
    ["wheel_RR", 0.78, 0.84],
  ];
  for (const [name, x, z] of wheelDefs) {
    const wheel = new THREE.Group();
    wheel.name = name;
    wheel.position.set(x, 0.25, z);
    wheel.add(new THREE.Mesh(
      new THREE.CylinderGeometry(0.25, 0.25, 0.2, 12).rotateZ(Math.PI / 2),
      new THREE.MeshStandardMaterial({ name: "tire_rubber", color: 0x18181b }),
    ));
    body.add(wheel);
  }
  return { body, seat };
}

describe("skinned animated GLB kart driver support", () => {
  it("validates skinned mesh, skeleton, and animation clips in inspectKartFleetPair", () => {
    const { body } = buildKartBodyFixture();
    const { root, skinnedMesh, drivingClip } = buildSkinnedTPoseDriverFixture();

    // Valid animated driver passes.
    expect(inspectKartFleetPair(body, root, "animated", [drivingClip])).toEqual([]);

    // Missing clips fails with explicit diagnostic.
    expect(inspectKartFleetPair(body, root, "animated", [])).toEqual(["missing-animated-driver-clips"]);

    // Empty tracks clip fails.
    const emptyClip = new THREE.AnimationClip("Empty", 1, []);
    expect(inspectKartFleetPair(body, root, "animated", [emptyClip])).toEqual(["missing-animated-driver-clips"]);

    // Static non-skinned mesh fails.
    const staticDriver = new THREE.Group();
    staticDriver.add(new THREE.Mesh(new THREE.BoxGeometry(), new THREE.MeshStandardMaterial()));
    expect(inspectKartFleetPair(body, staticDriver, "animated", [drivingClip])).toEqual([
      "missing-animated-driver-skinned-mesh",
    ]);

    // Invisible SkinnedMesh fails.
    skinnedMesh.visible = false;
    expect(inspectKartFleetPair(body, root, "animated", [drivingClip])).toEqual([
      "missing-animated-driver-skinned-mesh",
    ]);
    skinnedMesh.visible = true;

    // SkinnedMesh without skeleton bones fails.
    skinnedMesh.skeleton = new THREE.Skeleton([]);
    expect(inspectKartFleetPair(body, root, "animated", [drivingClip])).toEqual([
      "missing-animated-driver-skeleton",
    ]);
  });

  it("measures seated animation bounds rather than T-pose bind bounds and seats pelvis on Socket_Seat", () => {
    const { body, seat } = buildKartBodyFixture();
    const { root, skinnedMesh, drivingClip, idleClip } = buildSkinnedTPoseDriverFixture();

    // Standing T-pose bind height is 1.80m; seated height in Driving_Seated frame 0 is 1.03m.
    const bindBounds = new THREE.Box3().setFromObject(root, true);
    expect(bindBounds.max.y - bindBounds.min.y).toBeCloseTo(1.8, 3);

    // Should auto-select Driving_Seated over Idle_Standing, scale to 0.90m seated height,
    // and place the pelvis bottom (y = 0.80 in bind coords) at y = 0 (seat surface).
    const fit = fitAnimatedKartDriver(root, [idleClip, drivingClip], {
      seatedHeightMeters: 0.9,
      yawRadians: Math.PI,
      seatOffset: [0, 0.02, -0.03],
    });
    expect(fit.clip.name).toBe("Driving_Seated");
    expect(fit.pelvisBone?.name).toBe("Hips");
    // Scale must come from seated height (1.03m), NOT T-pose height (1.80m).
    expect(fit.scale).toBeCloseTo(0.9 / 1.03, 3);

    const seatedBounds = new THREE.Box3().setFromObject(fit.root, true);
    expect(seatedBounds.max.y - seatedBounds.min.y).toBeCloseTo(0.9, 3);
    // Pelvis bottom (0.80) sits at seatOffset.y (0.02), while thigh bottom (0.77) sits at -0.03*scale + 0.02.
    expect(seatedBounds.min.y).toBeCloseTo(0.02 - 0.03 * fit.scale, 3);

    // Mount into kart body and verify pelvis lands on Socket_Seat + seatOffset.
    const mounted = mountSeatedDriver(body, fit.root, { scale: 1, baseLean: 0, rigPolicy: "whole-body" });
    body.updateMatrixWorld(true);
    const seatWorld = seat.getWorldPosition(new THREE.Vector3());
    const mountedBounds = new THREE.Box3().setFromObject(fit.root, true);
    // Head top must be ~seatedHeight above seat minus pelvis-to-thigh margin, never floating at T-pose offset.
    expect(mountedBounds.max.y).toBeCloseTo(seatWorld.y + 0.02 + (1.8 - 0.8) * fit.scale, 2);

    // Verify advancing animation updates skeleton bone matrices and deforms vertices.
    const armBefore = skinnedMesh.skeleton.boneMatrices.slice();
    const posAttr = skinnedMesh.geometry.getAttribute("position");
    let handTipIdx = posAttr.count - 1;
    let maxArmX = -Infinity;
    for (let i = 0; i < posAttr.count; i++) {
      if (posAttr.getX(i) > maxArmX) {
        maxArmX = posAttr.getX(i);
        handTipIdx = i;
      }
    }
    const posBefore = new THREE.Vector3();
    skinnedMesh.getVertexPosition(handTipIdx, posBefore);

    fit.update(0.1);
    const armAfter = skinnedMesh.skeleton.boneMatrices;
    const posAfter = new THREE.Vector3();
    skinnedMesh.getVertexPosition(handTipIdx, posAfter);

    expect(Array.from(armAfter)).not.toEqual(Array.from(armBefore));
    expect(posAfter.distanceTo(posBefore)).toBeGreaterThan(0.05);

    // Reduced motion holds pose without advancing mixer time.
    const timeBeforeReduced = fit.mixer.time;
    fit.update(0.1, true);
    expect(fit.mixer.time).toBe(timeBeforeReduced);

    // dt is clamped to [0, 0.1].
    fit.update(5.0, false);
    expect(fit.mixer.time).toBeCloseTo(timeBeforeReduced + 0.1, 5);

    fit.dispose();
    mounted.dispose();
  });

  it("clones skinned drivers safely with independent skeletons and AnimationMixers", () => {
    const { root, drivingClip } = buildSkinnedTPoseDriverFixture();
    const cloneA = cloneAnimatedKartDriver(root);
    const cloneB = cloneAnimatedKartDriver(root);

    const fitA = fitAnimatedKartDriver(cloneA, [drivingClip], { seatedHeightMeters: 1.0 });
    const fitB = fitAnimatedKartDriver(cloneB, [drivingClip], { seatedHeightMeters: 1.0 });

    fitA.update(0.1);
    for (let i = 0; i < 5; i++) fitB.update(0.08);

    const armA = cloneA.getObjectByName("Arm_R")!;
    const armB = cloneB.getObjectByName("Arm_R")!;
    expect(armA).not.toBe(armB);
    expect(armA.quaternion.angleTo(armB.quaternion)).toBeGreaterThan(0.4);

    fitA.dispose();
    // Disposing A must leave B intact and functional.
    expect(() => fitB.update(0.05)).not.toThrow();
    fitB.dispose();
  });

  it("supports explicit clipName selection and rejects invalid animatedDriver fits", () => {
    const { root, drivingClip, idleClip } = buildSkinnedTPoseDriverFixture();
    const sitClip = new THREE.AnimationClip("Cockpit_Sit", 1.0, drivingClip.tracks);
    const clone = cloneAnimatedKartDriver(root);

    const fitExplicit = fitAnimatedKartDriver(clone, [drivingClip, sitClip, idleClip], {
      seatedHeightMeters: 1.0,
      clipName: "Cockpit_Sit",
    });
    expect(fitExplicit.clip.name).toBe("Cockpit_Sit");
    fitExplicit.dispose();

    const cloneBad = cloneAnimatedKartDriver(root);
    expect(() =>
      fitAnimatedKartDriver(cloneBad, [drivingClip], { seatedHeightMeters: 1.0, clipName: "Missing_Clip" }),
    ).toThrow(/not found/);
    expect(() =>
      fitAnimatedKartDriver(cloneBad, [drivingClip], { seatedHeightMeters: 0.05 }),
    ).toThrow(/Invalid animated kart driver fit/);
    expect(() =>
      fitAnimatedKartDriver(cloneBad, [drivingClip], { seatedHeightMeters: 3.0 }),
    ).toThrow(/Invalid animated kart driver fit/);
  });

  it("loads an animated GLB driver end-to-end via loadKartFleetRacer, updates mixer on setMotion, and disposes cleanly", async () => {
    vi.stubGlobal("window", {});
    const { body } = buildKartBodyFixture();
    const { root: driverRoot, skinnedMesh, skeleton, drivingClip } = buildSkinnedTPoseDriverFixture();

    const bodyGltf: GLTF = {
      scene: body, scenes: [body], animations: [], cameras: [], asset: { version: "2.0" },
      parser: {} as GLTF["parser"], userData: {},
    };
    const driverGltf: GLTF = {
      scene: driverRoot, scenes: [driverRoot], animations: [drivingClip], cameras: [], asset: { version: "2.0" },
      parser: {} as GLTF["parser"], userData: {},
    };

    vi.spyOn(GLTFLoader.prototype, "loadAsync").mockImplementation(async (url: string) => {
      if (url.includes("kart")) return bodyGltf;
      return driverGltf;
    });
    const stopAllSpy = vi.spyOn(THREE.AnimationMixer.prototype, "stopAllAction");
    const uncacheRootSpy = vi.spyOn(THREE.AnimationMixer.prototype, "uncacheRoot");
    const disposeSkeletonSpy = vi.spyOn(skeleton, "dispose");

    const scene = new THREE.Scene();
    const hero = await loadKartFleetRacer(scene, {
      bodyUrl: "./kart_body.glb",
      driverUrl: "./voxa_driver.glb",
      objectId: "hero-kart",
      role: "player",
      look: "stylized-cel",
      outline: false,
      vehicleLights: false,
      animatedDriver: {
        seatedHeightMeters: 0.95,
        pelvisBoneHint: "Hips",
        yawRadians: Math.PI,
      },
    });

    expect(hero.root.userData.pressmakeRole).toBe("player");
    expect(hero.root.userData.pressmakeDriverArticulation).toBe("skinned-animated-driver");
    expect(hero.wheelRig.articulated).toBe(true);
    expect(hero.driverHandle).not.toBeNull();

    const matricesBefore = skinnedMesh.skeleton.boneMatrices.slice();
    hero.setMotion({ dt: 0.1, speed: 18, steer: 0.5, slip: 0, brake: 0, boost: 0 });
    expect(Array.from(skinnedMesh.skeleton.boneMatrices)).not.toEqual(Array.from(matricesBefore));
    // Whole-body lean/roll still responds to steering!
    expect(hero.driverHandle!.torsoPivot.rotation.z).not.toBe(0);

    hero.dispose();
    hero.dispose(); // Idempotent dispose
    expect(stopAllSpy).toHaveBeenCalled();
    expect(uncacheRootSpy).toHaveBeenCalled();
    expect(disposeSkeletonSpy).toHaveBeenCalledTimes(1);
    expect(scene.children).toHaveLength(0);
  });

  it("precomputes conservative bounds once and performs zero per-frame vertex bounding scans in update()", () => {
    const { root, skinnedMesh, drivingClip } = buildSkinnedTPoseDriverFixture();
    const fit = fitAnimatedKartDriver(root, [drivingClip], { seatedHeightMeters: 0.95 });

    // Precomputed conservative local boundingBox and boundingSphere must already exist.
    expect(skinnedMesh.boundingBox).not.toBeNull();
    expect(skinnedMesh.boundingBox!.isEmpty()).toBe(false);
    expect(skinnedMesh.boundingSphere).not.toBeNull();
    expect(skinnedMesh.boundingSphere!.radius).toBeGreaterThan(0);

    const computeBoxSpy = vi.spyOn(THREE.SkinnedMesh.prototype, "computeBoundingBox");
    const computeSphereSpy = vi.spyOn(THREE.SkinnedMesh.prototype, "computeBoundingSphere");
    const getVertexSpy = vi.spyOn(THREE.SkinnedMesh.prototype, "getVertexPosition");

    const matricesAtStart = skinnedMesh.skeleton.boneMatrices.slice();
    // Advance 30 frames (0.5s -> peak arm swing) and confirm 0 CPU vertex scans happen inside update().
    for (let i = 0; i < 30; i++) {
      fit.update(1 / 60);
    }

    expect(computeBoxSpy).not.toHaveBeenCalled();
    expect(computeSphereSpy).not.toHaveBeenCalled();
    expect(getVertexSpy).not.toHaveBeenCalled();
    expect(Array.from(skinnedMesh.skeleton.boneMatrices)).not.toEqual(Array.from(matricesAtStart));

    // Verify all deformed vertices at peak swing remain inside the precomputed conservative boundingBox/Sphere.
    getVertexSpy.mockRestore();
    const posAttr = skinnedMesh.geometry.getAttribute("position");
    const v = new THREE.Vector3();
    for (let i = 0; i < posAttr.count; i++) {
      skinnedMesh.getVertexPosition(i, v);
      expect(skinnedMesh.boundingBox!.containsPoint(v)).toBe(true);
      expect(skinnedMesh.boundingSphere!.containsPoint(v)).toBe(true);
    }

    fit.dispose();
  });

  it("disposes standalone cloned skeleton boneTextures on dispose() without touching shared source skeletons", () => {
    const { root, skeleton: sourceSkeleton, drivingClip } = buildSkinnedTPoseDriverFixture();
    sourceSkeleton.computeBoneTexture();
    expect(sourceSkeleton.boneTexture).not.toBeNull();
    const sourceSkeletonDisposeSpy = vi.spyOn(sourceSkeleton, "dispose");
    const sourceBoneTextureDisposeSpy = vi.spyOn(sourceSkeleton.boneTexture!, "dispose");

    const clones = Array.from({ length: 4 }, () => cloneAnimatedKartDriver(root));
    const fits = clones.map((clone) => fitAnimatedKartDriver(clone, [drivingClip], { seatedHeightMeters: 1.0 }));
    const cloneEntries = clones.map((clone) => {
      let clonedMesh: THREE.SkinnedMesh | undefined;
      clone.traverse((obj) => {
        if ((obj as THREE.SkinnedMesh).isSkinnedMesh) clonedMesh = obj as THREE.SkinnedMesh;
      });
      expect(clonedMesh).toBeDefined();
      const clonedSkeleton = clonedMesh!.skeleton;
      expect(clonedSkeleton).not.toBe(sourceSkeleton);
      // Simulate WebGLRenderer allocating each clone's boneTexture.
      clonedSkeleton.computeBoneTexture();
      expect(clonedSkeleton.boneTexture).not.toBeNull();
      return {
        skeleton: clonedSkeleton,
        skeletonDisposeSpy: vi.spyOn(clonedSkeleton, "dispose"),
        boneTextureDisposeSpy: vi.spyOn(clonedSkeleton.boneTexture!, "dispose"),
      };
    });

    for (const fit of fits) {
      fit.dispose();
      fit.dispose(); // Idempotent
    }

    for (const entry of cloneEntries) {
      expect(entry.skeletonDisposeSpy).toHaveBeenCalledTimes(1);
      expect(entry.boneTextureDisposeSpy).toHaveBeenCalledTimes(1);
      expect(entry.skeleton.boneTexture).toBeNull();
    }

    // Shared source skeleton & boneTexture must remain untouched.
    expect(sourceSkeletonDisposeSpy).not.toHaveBeenCalled();
    expect(sourceBoneTextureDisposeSpy).not.toHaveBeenCalled();
    expect(sourceSkeleton.boneTexture).not.toBeNull();

    // Direct non-cloned fitAnimatedKartDriver must NOT dispose caller/loader-owned skeleton either.
    const directFit = fitAnimatedKartDriver(root, [drivingClip], { seatedHeightMeters: 1.0 });
    directFit.dispose();
    expect(sourceSkeletonDisposeSpy).not.toHaveBeenCalled();
    expect(sourceBoneTextureDisposeSpy).not.toHaveBeenCalled();

    // Clean up source fixture texture at end of test.
    sourceSkeleton.dispose();
  });

  it("rejects animated driver when GLB lacks clips in loadKartFleetRacer", async () => {
    vi.stubGlobal("window", {});
    const { body } = buildKartBodyFixture();
    const { root: driverRoot } = buildSkinnedTPoseDriverFixture();

    vi.spyOn(GLTFLoader.prototype, "loadAsync").mockImplementation(async (url: string) => ({
      scene: url.includes("kart") ? body : driverRoot,
      scenes: [url.includes("kart") ? body : driverRoot],
      animations: [],
      cameras: [],
      asset: { version: "2.0" },
      parser: {} as GLTF["parser"],
      userData: {},
    }));

    const scene = new THREE.Scene();
    await expect(loadKartFleetRacer(scene, {
      bodyUrl: "./kart_body.glb",
      driverUrl: "./driver_no_clips.glb",
      objectId: "hero-kart",
      role: "player",
      animatedDriver: { seatedHeightMeters: 0.95 },
    })).rejects.toThrow(/missing-animated-driver-clips/);
    expect(scene.children).toHaveLength(0);
  });

  it("automatically identifies Voxa 52-bone `bone_0` as pelvis in fitAnimatedKartDriver without pelvisBoneHint (even when skeleton.bones is reordered)", () => {
    const root = new THREE.Group();
    root.name = "Voxa52KartDriver";
    const worldPos: Array<[number, number, number]> = new Array(52);
    worldPos[0] = [0, 0.90, 0];
    worldPos[1] = [0, 1.05, 0];
    worldPos[2] = [0, 1.20, 0];
    worldPos[3] = [0, 1.36, 0];
    worldPos[4] = [0, 1.50, 0];
    worldPos[5] = [0, 1.64, 0.01];
    const fillArm = (base: number, sx: number) => {
      worldPos[base] = [sx * 0.09, 1.42, 0];
      worldPos[base + 1] = [sx * 0.20, 1.40, 0];
      worldPos[base + 2] = [sx * 0.44, 1.38, 0];
      worldPos[base + 3] = [sx * 0.68, 1.36, 0.01];
      for (let f = 0; f < 5; f++) {
        const b = base + 4 + f * 3;
        worldPos[b] = [sx * 0.72, 1.36, 0.02 - f * 0.01];
        worldPos[b + 1] = [sx * 0.75, 1.355, 0.02 - f * 0.01];
        worldPos[b + 2] = [sx * 0.78, 1.35, 0.02 - f * 0.01];
      }
    };
    fillArm(6, 1);
    fillArm(25, -1);
    const fillLeg = (base: number, sx: number) => {
      worldPos[base] = [sx * 0.11, 0.86, 0];
      worldPos[base + 1] = [sx * 0.11, 0.46, 0];
      worldPos[base + 2] = [sx * 0.11, 0.08, -0.02];
      worldPos[base + 3] = [sx * 0.11, 0.02, 0.12];
    };
    fillLeg(44, 1);
    fillLeg(48, -1);

    const bones = Array.from({ length: 52 }, (_, i) => {
      const b = new THREE.Bone();
      b.name = `bone_${i}`;
      return b;
    });
    for (let i = 0; i < 52; i++) {
      const p = VOXA_HUMANOID_52_EXPECTED_PARENT[i]!;
      const [wx, wy, wz] = worldPos[i]!;
      const [px, py, pz] = p >= 0 ? worldPos[p]! : [0, 0, 0];
      bones[i]!.position.set(wx - px, wy - py, wz - pz);
      if (p >= 0) bones[p]!.add(bones[i]!);
      else root.add(bones[i]!);
    }

    // Reorder skeleton.bones so `bone_5` (head) is index 0 — naive fallback `skeletonBones[0]` would pick head instead of `bone_0`!
    const reorderedBones = [bones[5]!, ...bones.slice(0, 5), ...bones.slice(6)];
    const pelvisBoneIdx = reorderedBones.indexOf(bones[0]!);
    const geo = new THREE.BoxGeometry(0.42, 1.75, 0.24).translate(0, 0.875, 0);
    const count = geo.getAttribute("position").count;
    const skinIndices = new Uint16Array(count * 4);
    const skinWeights = new Float32Array(count * 4);
    for (let i = 0; i < count; i++) {
      skinIndices[i * 4] = pelvisBoneIdx;
      skinWeights[i * 4] = 1;
    }
    geo.setAttribute("skinIndex", new THREE.Uint16BufferAttribute(skinIndices, 4));
    geo.setAttribute("skinWeight", new THREE.Float32BufferAttribute(skinWeights, 4));
    const mesh = new THREE.SkinnedMesh(geo, new THREE.MeshStandardMaterial());
    root.add(mesh);
    root.updateMatrixWorld(true);
    mesh.bind(new THREE.Skeleton(reorderedBones));

    const driveClip = new THREE.AnimationClip("drive", 1.0, [
      new THREE.QuaternionKeyframeTrack("bone_44.quaternion", [0, 1], [-0.7071, 0, 0, 0.7071, -0.7071, 0, 0, 0.7071]),
      new THREE.QuaternionKeyframeTrack("bone_48.quaternion", [0, 1], [-0.7071, 0, 0, 0.7071, -0.7071, 0, 0, 0.7071]),
    ]);

    const fitted = fitAnimatedKartDriver(root, [driveClip], {
      seatedHeightMeters: 0.92,
      yawRadians: Math.PI,
    });
    expect(fitted.pelvisBone?.name).toBe("bone_0");
    expect(fitted.clip.name).toBe("drive");
    fitted.dispose();
  });
});
