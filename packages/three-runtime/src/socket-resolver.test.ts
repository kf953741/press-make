import * as THREE from "three";
import { describe, expect, it, vi } from "vitest";
import {
  STANDARD_ACTOR_SOCKETS,
  attachToSocket,
  getSocket,
  normalizeActorSocketName,
  resolveActorSockets,
} from "./socket-resolver.js";
import { createStylizedArticulatedRig } from "./rig-ik.js";
import { createVfxLabManager } from "./vfx-lab/index.js";

function buildStaticActorMesh(width = 0.6, height = 1.8, depth = 0.4): THREE.Group {
  const root = new THREE.Group();
  root.name = "StaticFighter";
  const geo = new THREE.BoxGeometry(width, height, depth);
  // Grounded from y=0..height centered in XZ
  geo.translate(0, height * 0.5, 0);
  const mesh = new THREE.Mesh(geo, new THREE.MeshStandardMaterial());
  mesh.name = "BodyMesh";
  root.add(mesh);
  return root;
}

describe("Unified Actor SocketResolver", () => {
  it("normalizes canonical socket names and legacy boundary aliases deterministically", () => {
    expect(normalizeActorSocketName("rightHand")).toBe("rightHand");
    expect(normalizeActorSocketName("handRight")).toBe("rightHand");
    expect(normalizeActorSocketName("hand_r")).toBe("rightHand");
    expect(normalizeActorSocketName("hand_item_r")).toBe("rightHand");
    expect(normalizeActorSocketName("Socket_RightHand")).toBe("rightHand");
    expect(normalizeActorSocketName("Mount_Hand_L")).toBe("leftHand");
    expect(normalizeActorSocketName("handLeft")).toBe("leftHand");
    expect(normalizeActorSocketName("footLeft")).toBe("leftFoot");
    expect(normalizeActorSocketName("footRight")).toBe("rightFoot");
    expect(normalizeActorSocketName("backpack")).toBe("chest");
    expect(normalizeActorSocketName("Anchor_Chest")).toBe("chest");
    expect(normalizeActorSocketName("Socket_Head")).toBe("head");
    expect(normalizeActorSocketName("Socket_CustomBanner")).toBeNull();
  });

  it("enforces priority: explicit socketMap & author nodes > unique bone nodes > local AABB anchors", () => {
    const root = new THREE.Group();
    const hips = new THREE.Bone();
    hips.name = "mixamorigHips";
    const spine2 = new THREE.Bone();
    spine2.name = "mixamorigSpine2";
    spine2.position.set(0, 0.5, 0);
    const head = new THREE.Bone();
    head.name = "mixamorigHead";
    head.position.set(0, 0.4, 0);
    const rightHandBone = new THREE.Bone();
    rightHandBone.name = "mixamorigRightHand";
    rightHandBone.position.set(-0.4, 0.1, 0);
    const leftHandBone = new THREE.Bone();
    leftHandBone.name = "mixamorigLeftHand";
    leftHandBone.position.set(0.4, 0.1, 0);

    // Explicit author node overrides bone for rightHand
    const authorRightHand = new THREE.Group();
    authorRightHand.name = "Socket_RightHand";
    authorRightHand.position.set(0, -0.05, 0.08);
    rightHandBone.add(authorRightHand);

    // Explicit socketMap node overrides bone for head
    const customCrownMount = new THREE.Group();
    customCrownMount.name = "CrownMountPoint";
    customCrownMount.position.set(0, 0.15, 0);
    head.add(customCrownMount);

    // Custom non-standard author socket
    const bannerSocket = new THREE.Group();
    bannerSocket.name = "Mount_BackBanner";
    spine2.add(bannerSocket);

    hips.add(spine2);
    spine2.add(head, rightHandBone, leftHandBone);
    root.add(hips);

    const resolver = resolveActorSockets(root, {
      contract: {
        heightMeters: 1.8,
        socketMap: { head: "CrownMountPoint" },
      },
    });

    // Priority 1a: contract.socketMap
    expect(resolver.getSocket("head")).toBe(customCrownMount);
    expect(resolver.getSocketInfo("head")?.source).toBe("socket-map");

    // Priority 1b: explicit author Socket_ node beats bone
    expect(resolver.getSocket("rightHand")).toBe(authorRightHand);
    expect(resolver.getSocket("handRight")).toBe(authorRightHand); // legacy alias
    expect(resolver.getSocketInfo("rightHand")?.source).toBe("author-node");

    // Priority 2: unique humanoid bone alias (leftHand & chest)
    expect(resolver.getSocketInfo("leftHand")?.source).toBe("bone");
    expect(resolver.getSocketInfo("leftHand")?.parentNode).toBe(leftHandBone);
    expect(resolver.getSocketInfo("chest")?.source).toBe("bone");
    expect(resolver.getSocketInfo("chest")?.parentNode).toBe(spine2);

    // Priority 3: missing foot bones fall back cleanly to fixed AABB anchors
    expect(resolver.getSocketInfo("leftFoot")?.source).toBe("aabb-anchor");
    expect(resolver.getSocketInfo("rightFoot")?.source).toBe("aabb-anchor");

    // Custom author socket remains directly retrievable
    expect(resolver.getSocket("Mount_BackBanner")).toBe(bannerSocket);

    // Moving the bone updates the bone-mounted socket world transform automatically
    leftHandBone.position.set(0.85, 0.25, 0.3);
    const leftPos = resolver.getSocketWorldPosition("leftHand")!;
    expect(leftPos.x).toBeCloseTo(0.85, 4);
    expect(leftPos.y).toBeCloseTo(0.75, 4);
    expect(leftPos.z).toBeCloseTo(0.3, 4);

    resolver.dispose();
  });

  it("matches PressMake canonical boneMap and skips ambiguous duplicate bone names safely", () => {
    const rig = createStylizedArticulatedRig();
    const resolver = resolveActorSockets(rig, {
      contract: {
        boneMap: {
          hand_item_r: "hand_item_r",
          hand_l: "hand_l",
          spine2: "spine2",
          head: "head",
          foot_l: "foot_l",
          foot_r: "foot_r",
        },
      },
    });

    for (const key of STANDARD_ACTOR_SOCKETS) {
      expect(resolver.getSocketInfo(key)?.source).toBe("bone");
      expect(resolver.getSocket(key)).toBeInstanceOf(THREE.Object3D);
    }
    expect(resolver.getSocketInfo("rightHand")?.matchedNodeName).toBe("hand_item_r");
    resolver.dispose();

    // Duplicate ambiguous bone names must NOT guess arbitrarily — fall back cleanly to aabb-anchor
    const dupRoot = buildStaticActorMesh(0.8, 2.0, 0.4);
    const b1 = new THREE.Bone();
    b1.name = "RightHand";
    const b2 = new THREE.Bone();
    b2.name = "RightHand";
    dupRoot.add(b1, b2);
    const dupResolver = resolveActorSockets(dupRoot);
    expect(dupResolver.getSocketInfo("rightHand")?.source).toBe("aabb-anchor");
    dupResolver.dispose();
  });

  it("places fixed AABB anchors ONCE using normalized local proportions and contract local left-right axis", () => {
    const staticActor = buildStaticActorMesh(0.8, 2.0, 0.4);
    const resolver = resolveActorSockets(staticActor);

    // Rest bounds measured once in local space
    expect(resolver.restBounds.size[0]).toBeCloseTo(0.8, 4);
    expect(resolver.restBounds.size[1]).toBeCloseTo(2.0, 4);
    expect(resolver.restBounds.size[2]).toBeCloseTo(0.4, 4);

    const head = resolver.getSocket("head")!;
    const chest = resolver.getSocket("chest")!;
    const leftHand = resolver.getSocket("leftHand")!;
    const rightHand = resolver.getSocket("rightHand")!;
    const leftFoot = resolver.getSocket("leftFoot")!;
    const rightFoot = resolver.getSocket("rightFoot")!;

    expect(head.position.y).toBeCloseTo(2.0 * 0.90, 4);
    expect(chest.position.y).toBeCloseTo(2.0 * 0.68, 4);
    expect(leftHand.position.y).toBeCloseTo(2.0 * 0.52, 4);
    expect(rightHand.position.y).toBeCloseTo(2.0 * 0.52, 4);
    expect(leftFoot.position.y).toBeCloseTo(2.0 * 0.04, 4);
    expect(rightFoot.position.y).toBeCloseTo(2.0 * 0.04, 4);

    // Character local left (+X in glTF +Z-forward) vs right (-X), independent of any world/camera yaw!
    expect(leftHand.position.x).toBeCloseTo(0.8 * 0.43, 4);
    expect(rightHand.position.x).toBeCloseTo(-0.8 * 0.43, 4);
    expect(leftFoot.position.x).toBeGreaterThan(0);
    expect(rightFoot.position.x).toBeLessThan(0);

    // Rotating the actor 180 deg in world space flips world X of hands while local anchors stay fixed (never screen-axis!)
    staticActor.rotation.y = Math.PI;
    const rightHandWorld = resolver.getSocketWorldPosition("rightHand")!;
    const leftHandWorld = resolver.getSocketWorldPosition("leftHand")!;
    expect(rightHandWorld.x).toBeCloseTo(0.8 * 0.43, 4);
    expect(leftHandWorld.x).toBeCloseTo(-0.8 * 0.43, 4);

    resolver.dispose();
  });

  it("attachToSocket returns an idempotent detach() handle and NEVER disposes caller-owned geometry/materials", () => {
    const actor = buildStaticActorMesh();
    const resolver = resolveActorSockets(actor);

    const weaponGeo = new THREE.BoxGeometry(0.1, 0.8, 0.1);
    const weaponMat = new THREE.MeshStandardMaterial();
    const geoDisposeSpy = vi.spyOn(weaponGeo, "dispose");
    const matDisposeSpy = vi.spyOn(weaponMat, "dispose");
    const sword = new THREE.Mesh(weaponGeo, weaponMat);

    const handle = attachToSocket(resolver, "handRight", sword, {
      position: [0, 0.12, 0.25],
      rotation: [Math.PI / 4, 0, 0],
    });
    expect(handle.socketName).toBe("rightHand");
    expect(handle.attached).toBe(true);
    expect(sword.parent).toBe(getSocket(resolver, "rightHand"));
    expect(sword.position.y).toBeCloseTo(0.12, 5);
    expect(sword.position.z).toBeCloseTo(0.25, 5);
    expect(sword.rotation.x).toBeCloseTo(Math.PI / 4, 5);

    // Idempotent detach: calling multiple times is safe and never disposes shared weapon assets
    handle.detach();
    expect(handle.attached).toBe(false);
    expect(sword.parent).toBeNull();
    expect(() => handle.detach()).not.toThrow();
    expect(geoDisposeSpy).not.toHaveBeenCalled();
    expect(matDisposeSpy).not.toHaveBeenCalled();

    // Dispose removes resolver-created anchors and detaches active weapons without disposing them
    const handle2 = resolver.attachToSocket("leftHand", sword);
    expect(handle2.attached).toBe(true);
    resolver.dispose();
    expect(handle2.attached).toBe(false);
    expect(sword.parent).toBeNull();
    expect(geoDisposeSpy).not.toHaveBeenCalled();
    expect(matDisposeSpy).not.toHaveBeenCalled();
    expect(actor.children.some((c) => c.userData?.pmResolverSocket)).toBe(false);

    weaponGeo.dispose();
    weaponMat.dispose();
  });

  it("reuses root-based socket lookups, fits all vertices along the contract axis and retires stale attachments", () => {
    const actor = buildStaticActorMesh();
    const positions = new Float32Array(20_001 * 3);
    positions.set([0, 2, 0], 3);
    positions.set([0, 0, 1], 6);
    positions.set([0, 0, -1], 9);
    (actor.children[0] as THREE.Mesh).geometry.setAttribute("position", new THREE.BufferAttribute(positions, 3));
    const options = { contract: { localLeftAxis: [0, 0, -1] as const } };
    const hand = getSocket(actor, "handRight", options)!;
    expect(hand.position.y).toBeCloseTo(1.04);
    expect(hand.position.z).toBeCloseTo(0.86);
    expect(getSocket(actor, "rightHand")).toBe(hand);
    expect(actor.children.filter((child) => child.userData.pmResolverSocket)).toHaveLength(6);
    expect(normalizeActorSocketName("constructor")).toBeNull();

    const sword = new THREE.Group();
    const old = attachToSocket(actor, "rightHand", sword);
    const next = attachToSocket(actor, "handRight", sword);
    old.detach();
    expect(next.attached).toBe(true);
    expect(() => attachToSocket(actor, "head", actor)).toThrow(/cycle/);
    resolveActorSockets(actor).dispose();
    expect(next.attached).toBe(false);
    expect(hand.parent).toBeNull();
    expect(actor.children).toHaveLength(1);
  });

  it("returns an Object3D from getSocket() directly usable as VfxLabManager.spawnCustom({ attachTo })", () => {
    const scene = new THREE.Scene();
    const actor = buildStaticActorMesh(0.7, 1.8, 0.4);
    actor.position.set(2, 0, -1);
    scene.add(actor);

    const resolver = resolveActorSockets(actor);
    const rightHandSocket = resolver.getSocket("rightHand");
    expect(rightHandSocket).not.toBeNull();

    const vfx = createVfxLabManager(scene, { maxActiveInstances: 8 });
    const inst = vfx.spawnCustom({
      schemaVersion: 1,
      id: "socket-glow",
      name: "Socket glow",
      layers: [{ type: "mesh", prim: "sphere", noise: "hex", grad: ["#1b0b4d", "#7c3aed", "#38bdf8"] }],
    }, {
      attachTo: rightHandSocket!,
      scale: 0.9,
      palette: "ember",
    });
    expect(inst.isActive()).toBe(true);
    expect(rightHandSocket!.children.length).toBeGreaterThanOrEqual(1);

    vfx.update(0.1);
    resolver.dispose();
    expect(inst.root.parent).toBeNull();
    vfx.dispose();
  });
});
