import * as THREE from "three";
import { describe, expect, it } from "vitest";
import { fitPosedKartDriver, inspectKartFleetPair, loadKartFleetRacer, mountKartShell } from "./kart-fleet-art.js";

import { mountSeatedDriver } from "./hero-presentation.js";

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
