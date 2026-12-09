import * as THREE from "three";
import { GLTFLoader, type GLTF } from "three/addons/loaders/GLTFLoader.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SplineRoadTrack } from "./arcade-car-physics.js";
import { createFollowCamera3C } from "./camera-3c.js";
import { ContactBus } from "./contact-bus.js";
import {
  createHeroPresentation,
  createSignatureEffects,
  type HeroActorContract,
} from "./hero-presentation.js";
import { ProceduralHeightfield } from "./physics.js";
import { createMergedCelSmoke } from "./stylized-vfx.js";

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function buildTexturedVoxaCorsaFixture(opts?: {
  highPoly?: boolean;
  transparent?: boolean;
  alphaTest?: number;
}) {
  const root = new THREE.Group();
  root.name = "VoxaCorsaScene";

  const albedoMap = new THREE.DataTexture(new Uint8Array([220, 40, 30, 255]), 1, 1);
  const normalMap = new THREE.DataTexture(new Uint8Array([128, 128, 255, 255]), 1, 1);
  const roughnessMap = new THREE.DataTexture(new Uint8Array([110, 110, 110, 255]), 1, 1);
  const metalnessMap = new THREE.DataTexture(new Uint8Array([180, 180, 180, 255]), 1, 1);
  const emissiveMap = new THREE.DataTexture(new Uint8Array([255, 60, 20, 255]), 1, 1);

  const mat = new THREE.MeshStandardMaterial({
    name: "material",
    color: new THREE.Color("#ffffff"),
    map: albedoMap,
    normalMap,
    roughnessMap,
    metalnessMap,
    emissiveMap,
    emissive: new THREE.Color("#220404"),
    alphaTest: opts?.alphaTest ?? 0.35,
    transparent: Boolean(opts?.transparent),
    roughness: 0.4,
    metalness: 0.5,
  });

  // High-poly (>15k tris) when requested, simulating Voxa3D corsa-spider.glb
  const geo = opts?.highPoly
    ? new THREE.BoxGeometry(1.63, 1.34, 3.59, 42, 42, 42)
    : new THREE.BoxGeometry(1.63, 1.34, 3.59, 4, 4, 4);
  const mesh = new THREE.Mesh(geo, mat);
  mesh.name = "mesh.001";
  mesh.position.set(0, 0.67, 0);
  root.add(mesh);

  return {
    root,
    mesh,
    mat,
    textures: { albedoMap, normalMap, roughnessMap, metalnessMap, emissiveMap },
  };
}

function buildArticulatedCoupeFixture(withSockets = false) {
  const root = new THREE.Group();
  root.name = "HeroCoupeScene";

  const bodyPaint = new THREE.MeshStandardMaterial({ name: "body_paint", color: 0xcc2222 });
  const glass = new THREE.MeshStandardMaterial({ name: "glass_tinted", color: 0x111827, transparent: true, opacity: 0.85 });
  const carbon = new THREE.MeshStandardMaterial({ name: "carbon_trim", color: 0x1f2430 });
  const tireMat = new THREE.MeshStandardMaterial({ name: "tire_rubber", color: 0x18181f });
  const rimMat = new THREE.MeshStandardMaterial({ name: "wheel_rim", color: 0xd8c49a });
  const tailMat = new THREE.MeshStandardMaterial({ name: "taillight_led", color: 0xff1122, emissive: 0xff1122, emissiveIntensity: 2.0 });
  const headMat = new THREE.MeshStandardMaterial({ name: "headlight_led", color: 0xffffff, emissive: 0xffe4aa, emissiveIntensity: 2.0 });

  const chassis = new THREE.Mesh(new THREE.BoxGeometry(1.88, 0.55, 4.25), bodyPaint);
  chassis.name = "Coupe_Body_Shell";
  chassis.position.set(0, 0.62, 0);

  const canopy = new THREE.Mesh(new THREE.BoxGeometry(1.42, 0.42, 1.8), glass);
  canopy.name = "Coupe_Canopy";
  canopy.position.set(0, 1.05, 0.12);

  const wing = new THREE.Mesh(new THREE.BoxGeometry(1.75, 0.06, 0.28), carbon);
  wing.name = "Coupe_Aero_Details";
  wing.position.set(0, 1.15, 1.9);

  const hl = new THREE.Mesh(new THREE.BoxGeometry(0.32, 0.1, 0.08), headMat);
  hl.name = "Headlight_Mesh";
  hl.position.set(-0.68, 0.62, -2.12);

  const tl = new THREE.Mesh(new THREE.BoxGeometry(0.4, 0.1, 0.08), tailMat);
  tl.name = "Taillight_Mesh";
  tl.position.set(0.68, 0.72, 2.12);

  root.add(chassis, canopy, wing, hl, tl);

  const wheelGeo = new THREE.CylinderGeometry(0.35, 0.35, 0.28, 16);
  wheelGeo.rotateZ(Math.PI / 2);
  const rimGeo = new THREE.CylinderGeometry(0.22, 0.22, 0.29, 10);
  rimGeo.rotateZ(Math.PI / 2);

  const wheelDefs: readonly [string, number, number][] = [
    ["Wheel_FL", -0.86, -1.28],
    ["Wheel_FR", 0.86, -1.28],
    ["Wheel_RL", -0.88, 1.34],
    ["Wheel_RR", 0.88, 1.34],
  ];
  for (const [name, wx, wz] of wheelDefs) {
    const wGroup = new THREE.Group();
    wGroup.name = name;
    wGroup.position.set(wx, 0.35, wz);
    wGroup.add(new THREE.Mesh(wheelGeo, tireMat), new THREE.Mesh(rimGeo, rimMat));
    root.add(wGroup);
  }

  if (withSockets) {
    const hlL = new THREE.Object3D();
    hlL.name = "Socket_Headlight_L";
    hlL.position.set(-0.71, 0.64, -2.15);
    const hlR = new THREE.Object3D();
    hlR.name = "Socket_Headlight_R";
    hlR.position.set(0.71, 0.64, -2.15);
    const tlL = new THREE.Object3D();
    tlL.name = "Socket_Taillight_L";
    tlL.position.set(-0.66, 0.78, 2.16);
    const tlR = new THREE.Object3D();
    tlR.name = "Socket_Taillight_R";
    tlR.position.set(0.66, 0.78, 2.16);
    root.add(hlL, hlR, tlL, tlR);
  }

  return { root, chassis, canopy, tl };
}

describe("Hero presentation, drift camera framing, and signature VFX", () => {
  it("preserves every Voxa3D PBR texture & alpha flag under stylized-cel and unbound-neon without washing out", async () => {
    for (const look of ["stylized-cel", "unbound-neon"] as const) {
      const scene = new THREE.Scene();
      const fixture = buildTexturedVoxaCorsaFixture({
        highPoly: look === "stylized-cel",
        transparent: look === "unbound-neon",
        alphaTest: 0.42,
      });

      const hero = createHeroPresentation(scene, {
        model: fixture.root,
        assetKind: "vehicle",
        look,
      });
      await hero.ready;

      const mat = fixture.mesh.material as THREE.MeshStandardMaterial;
      expect(mat.map).toBe(fixture.textures.albedoMap);
      expect(mat.normalMap).toBe(fixture.textures.normalMap);
      expect(mat.roughnessMap).toBe(fixture.textures.roughnessMap);
      expect(mat.metalnessMap).toBe(fixture.textures.metalnessMap);
      expect(mat.emissiveMap).toBe(fixture.textures.emissiveMap);
      expect(mat.alphaTest).toBeCloseTo(0.42, 5);
      expect(mat.transparent).toBe(look === "unbound-neon");

      // Shadows always enabled on hero meshes
      expect(fixture.mesh.castShadow).toBe(true);
      expect(fixture.mesh.receiveShadow).toBe(true);

      const info = hero.getHeroInfo();
      expect(info.texturesPreserved).toBe(5);
      expect(info.rigStatus).toBe("fused-single-mesh");

      if (look === "stylized-cel") {
        expect(mat.userData.__pressmakeHeroStylized).toBe(true);
        // High-poly (>15k tris) outline thickness is clamped cleanly to 0.48–0.65 (zero ink speckle!)
        expect(info.triangleCount).toBeGreaterThan(15_000);
        expect(info.outlineCount).toBe(1);
        expect(info.outlineThickness).toBeGreaterThanOrEqual(0.48);
        expect(info.outlineThickness).toBeLessThanOrEqual(0.65);
      } else {
        expect(mat).toBeInstanceOf(THREE.MeshPhysicalMaterial);
        expect((mat as THREE.MeshPhysicalMaterial).clearcoat).toBeGreaterThanOrEqual(0.85);
      }

      hero.dispose();
      Object.values(fixture.textures).forEach((t) => t.dispose());
      fixture.mesh.geometry.dispose();
      fixture.mat.dispose();
    }
  });

  it("detects fused single-mesh Corsa-style vehicles honestly and keeps fallback rim accents static", async () => {
    const sceneA = new THREE.Scene();
    const fusedDefault = buildTexturedVoxaCorsaFixture();
    const heroDefault = createHeroPresentation(sceneA, {
      model: fusedDefault.root,
      assetKind: "vehicle",
      look: "stylized-cel",
    });
    await heroDefault.ready;

    expect(heroDefault.getHeroInfo().rigStatus).toBe("fused-single-mesh");
    expect(heroDefault.wheelRig.rigStatus).toBe("fused-single-mesh");
    expect(heroDefault.wheelRig.articulated).toBe(false);
    expect(heroDefault.wheelRig.wheelCount).toBe(0);
    expect(heroDefault.wheelRig.usingFallbackAccents).toBe(false);
    expect(heroDefault.wheelRig.wheelSpinPivots).toHaveLength(0);
    heroDefault.dispose();

    const sceneB = new THREE.Scene();
    const fusedAccents = buildTexturedVoxaCorsaFixture();
    const heroAccents = createHeroPresentation(sceneB, {
      model: fusedAccents.root,
      assetKind: "vehicle",
      look: "stylized-cel",
      allowStaticBodyWithSpinningWheels: true,
    });
    await heroAccents.ready;

    expect(heroAccents.getHeroInfo().rigStatus).toBe("fused-single-mesh");
    expect(heroAccents.getHeroInfo().articulatedWheels).toBe(false);
    expect(heroAccents.wheelRig.articulated).toBe(false);
    expect(heroAccents.wheelRig.wheelCount).toBe(0);
    expect(heroAccents.wheelRig.usingFallbackAccents).toBe(true);
    expect(heroAccents.wheelRig.frontSteerPivots).toHaveLength(0);
    expect(heroAccents.wheelRig.wheelSpinPivots).toHaveLength(0);
    expect(heroAccents.wheelGroundGroup.children).toHaveLength(4);

    heroAccents.setMotion({ speed: 22, steer: 0.28, slip: 0.35, brake: 0, boost: 0.5, dt: 0.1 });
    for (const steerPivot of heroAccents.wheelGroundGroup.children) {
      expect(steerPivot.rotation.y).toBe(0);
      for (const spinPivot of steerPivot.children) {
        expect(spinPivot.rotation.x).toBe(0);
      }
    }

    heroAccents.dispose();
    expect(sceneB.children).toHaveLength(0);
  });

  it("retains named wheels and authored lamp outline exclusions for non-vehicle asset kinds", () => {
    const scene = new THREE.Scene();
    const { root } = buildArticulatedCoupeFixture(false);
    const hero = createHeroPresentation(scene, { model: root, assetKind: "prop", look: "stylized-cel" });
    expect(hero.wheelRig.wheelNodeNames).toEqual(["Wheel_FL", "Wheel_FR", "Wheel_RL", "Wheel_RR"]);
    expect(root.getObjectByName("Headlight_Mesh")?.children).toHaveLength(0);
    hero.dispose();
    expect(root.getObjectByName("Wheel_FL")?.parent).toBe(root);
  });

  it("uses sidecar wheel identities and grounds a loaded vehicle at an elevated spawn", async () => {
    vi.stubGlobal("window", {});
    const scene = new THREE.Scene();
    const fixture = buildArticulatedCoupeFixture(true);
    const wheels = ["Wheel_FL", "Wheel_FR", "Wheel_RL", "Wheel_RR"].map(name => fixture.root.getObjectByName(name)!);
    const associations = new Map(wheels.map((wheel, i) => [wheel, { nodes: i + 10 }]));
    for (const [i, wheel] of wheels.entries()) wheel.name = `RenamedHub_${i}`;
    const gltf: GLTF = {
      scene: fixture.root,
      scenes: [fixture.root],
      animations: [],
      cameras: [],
      asset: { version: "2.0" },
      parser: { associations } as GLTF["parser"],
      userData: {},
    };
    vi.spyOn(GLTFLoader.prototype, "loadAsync").mockResolvedValue(gltf);

    const contract: HeroActorContract = {
      schemaVersion: 1,
      actorId: "hero-coupe",
      role: "vehicle_prop",
      heightMeters: 1.26,
      recommendedScale: 1,
      pivotOffsetY: 0,
      pivotGrounded: true,
      jointCount: 0,
      boneMap: {},
      sockets: {
        footLeft: [-0.1, 0, 0],
        footRight: [0.1, 0, 0],
        backpack: [0, 0.8, 0.5],
        handRight: [0.5, 0.6, 0],
        head: [0, 1.1, 0],
      },
      wheelNodes: ["Wheel_FL", "Wheel_FR", "Wheel_RL", "Wheel_RR"],
      wheelNodeIndices: [10, 11, 12, 13],
      rigStatus: "articulated-wheels",
    };

    const fetchContract = vi.fn().mockResolvedValue(Response.json(contract));
    vi.stubGlobal("fetch", fetchContract);
    const hero = createHeroPresentation(scene, {
      glbUrl: "assets/models/hero_coupe.glb",
      contractUrl: "assets/models/hero_coupe.actor.json",
      assetKind: "vehicle",
      look: "stylized-cel",
    });

    // Immediate sculpted fallback is mounted synchronously before GLB resolves
    expect(hero.root.parent).toBe(scene);
    expect(hero.getHeroInfo().loadStatus).toBe("loading");
    hero.root.position.set(12, 5, -20);

    await hero.ready;
    expect(fetchContract).toHaveBeenCalledTimes(1);
    expect(fetchContract).toHaveBeenCalledWith(
      "assets/models/hero_coupe.actor.json",
      expect.objectContaining({ credentials: "omit", signal: expect.any(AbortSignal) }),
    );
    expect(hero.wheelRig.wheelNodeNames).toEqual(wheels.map(wheel => wheel.name));
    for (const wheel of wheels) expect(new THREE.Box3().setFromObject(wheel).min.y).toBeCloseTo(5, 5);

    const info = hero.getHeroInfo();
    expect(info.loadStatus).toBe("loaded");
    expect(info.rigStatus).toBe("articulated-wheels");
    expect(info.articulatedWheels).toBe(true);
    expect(info.wheelCount).toBe(4);
    expect(info.hasContactShadow).toBe(true);
    expect(info.hasHeadlightHaze).toBe(true);
    expect(info.hasTaillightGlow).toBe(true);

    // Untextured verified slots upgraded cleanly (glass excluded from outline)
    expect(hero.wheelRig.frontWheelCount).toBe(2);
    expect(hero.wheelRig.rearWheelCount).toBe(2);
    expect(hero.wheelRig.frontSteerPivots).toHaveLength(2);
    expect(hero.wheelRig.wheelSpinPivots).toHaveLength(4);
    for (const sp of hero.wheelRig.frontSteerPivots) {
      expect(sp.parent).toBe(hero.wheelGroundGroup);
    }

    // Feathered contact shadow quad has a real alpha-feathered map & depthWrite=false
    expect(hero.contactShadow).not.toBeNull();
    const shadowMat = hero.contactShadow!.material as THREE.MeshBasicMaterial;
    expect(shadowMat.map).not.toBeNull();
    expect(shadowMat.transparent).toBe(true);
    expect(shadowMat.depthWrite).toBe(false);

    // Socket-mounted volumetric headlight cones & emissive brake/taillight glow
    expect(hero.headlightCones).not.toBeNull();
    const hlLeft = hero.headlightCones!.getObjectByName("HeadlightHaze_L") as THREE.Mesh;
    expect(hlLeft.position.x).toBeCloseTo(-0.71, 2);
    expect((hlLeft.material as THREE.ShaderMaterial).blending).toBe(THREE.AdditiveBlending);

    expect(hero.taillightGlow).not.toBeNull();
    const brakeLight = hero.taillightGlow!.getObjectByName("HeroBrakeLight") as THREE.PointLight;
    const baseBrakeIntensity = brakeLight.intensity;

    // Motion drives wheel spin, front steering, body roll/pitch, brake glow, and sloped contact shadow alignment
    hero.setMotion({
      speed: 28,
      steer: -0.34,
      slip: 0.45,
      brake: 0.9,
      boost: 0,
      dt: 0.1,
      groundNormal: [0.18, 0.98, 0],
    });
    for (const sp of hero.wheelRig.frontSteerPivots) {
      expect(sp.rotation.y).toBeCloseTo(-0.34, 4);
    }
    for (const wp of hero.wheelRig.wheelSpinPivots) {
      expect(wp.rotation.x).toBeLessThan(-5.0);
    }
    expect(hero.body.rotation.x).toBeLessThan(0); // Brake nose dive
    expect(Math.abs(hero.body.rotation.z)).toBeGreaterThan(0.005); // Drift body roll
    expect(brakeLight.intensity).toBeGreaterThan(baseBrakeIntensity + 2.5);
    expect(hero.contactShadow!.quaternion.angleTo(new THREE.Quaternion())).toBeGreaterThan(0.1);

    hero.dispose();
    hero.dispose(); // idempotent
    expect(scene.children).toHaveLength(0);
  });

  it("articulates four distinct meshes inside a single wheel-named group and restores the borrowed hierarchy", () => {
    const scene = new THREE.Scene();
    const modelParent = new THREE.Group();
    const model = new THREE.Group();
    model.position.y = 0.8;
    modelParent.add(model);
    const body = new THREE.Mesh(new THREE.BoxGeometry(1.8, 0.9, 4), new THREE.MeshStandardMaterial());
    body.position.y = 0.72;
    const container = new THREE.Group();
    container.name = "Wheels";
    container.position.set(0.1, 0.1, -0.2);
    model.add(body, container);
    const wheelGeometry = new THREE.CylinderGeometry(0.3, 0.3, 0.22).rotateZ(Math.PI / 2);
    const wheelMaterial = new THREE.MeshStandardMaterial();
    const wheels = [-1.25, 1.25].flatMap(z => [-0.82, 0.82].map(x => {
      const wheel = new THREE.Mesh(wheelGeometry, wheelMaterial);
      wheel.position.set(x - 0.1, 0.2, z + 0.2);
      wheel.rotation.set(0.13, 0, 0, "ZXY");
      wheel.scale.set(1.03, 1, 1);
      container.add(wheel);
      return wheel;
    }));
    const snapshots = wheels.map(wheel => ({
      position: wheel.position.toArray(), rotation: wheel.rotation.toArray(), scale: wheel.scale.toArray(),
    }));
    const hero = createHeroPresentation(scene, { model, assetKind: "vehicle", outline: false, vehicleLights: false });
    expect(hero.wheelRig).toMatchObject({ rigStatus: "articulated-wheels", wheelCount: 4, frontWheelCount: 2 });
    expect(new Set(hero.wheelRig.wheelSpinPivots.map(pivot => pivot.children[0])).size).toBe(4);
    hero.setMotion({ speed: 15, steer: 0.2, dt: 0.1 });
    hero.dispose();
    expect(model.parent).toBe(modelParent);
    expect(model.position.y).toBe(0.8);
    expect(container.children).toEqual(wheels);
    wheels.forEach((wheel, i) => {
      expect(wheel.parent).toBe(container);
      expect(wheel.position.toArray()).toEqual(snapshots[i]!.position);
      expect(wheel.rotation.toArray()).toEqual(snapshots[i]!.rotation);
      expect(wheel.scale.toArray()).toEqual(snapshots[i]!.scale);
      expect(wheel.material).toBe(wheelMaterial);
    });
  });

  it("leaves overlapping named rims static because they share one hub", () => {
    const scene = new THREE.Scene();
    const model = new THREE.Group();
    const body = new THREE.Mesh(new THREE.BoxGeometry(1.85, 1, 4), new THREE.MeshStandardMaterial());
    body.position.y = 0.75;
    model.add(body);
    for (const name of ["Rim_FL", "Rim_FR"]) {
      const rim = new THREE.Mesh(new THREE.BoxGeometry(0.22, 0.6, 0.6), new THREE.MeshStandardMaterial());
      rim.name = name;
      rim.position.set(-0.9, 0.3, -1.2);
      model.add(rim);
    }
    const hero = createHeroPresentation(scene, { model, assetKind: "vehicle" });
    expect(hero.wheelRig).toMatchObject({ rigStatus: "static-prop", articulated: false, wheelCount: 0, wheelSpinPivots: [] });
    hero.dispose();
  });

  it.each(["name", "tag", "backside"])("reuses an authored outline identified by %s and keeps it out of shadow maps", (kind) => {
    const scene = new THREE.Scene();
    const { root, mesh } = buildTexturedVoxaCorsaFixture();
    const material = new THREE.MeshBasicMaterial({ color: 0x111122, side: kind === "backside" ? THREE.BackSide : THREE.FrontSide });
    const shell = new THREE.Mesh(mesh.geometry, material);
    if (kind === "name") shell.name = "BodyOutline";
    if (kind === "tag") shell.userData.pressmakeOutline = true;
    shell.castShadow = shell.receiveShadow = true;
    mesh.add(shell);
    const hero = createHeroPresentation(scene, { model: root, look: "stylized-cel" });
    expect(hero.getHeroInfo().outlineCount).toBe(1);
    expect(mesh.children).toEqual([shell]);
    expect(mesh.castShadow).toBe(true);
    expect(shell.material).toBe(material);
    expect(shell.castShadow).toBe(false);
    expect(shell.receiveShadow).toBe(false);
    hero.dispose();
    expect(mesh.children).toEqual([shell]);
  });

  it("frames low-three-quarter-drift chase camera with slip swing, boost FOV kick, portrait pullback, and reducedMotion clamping", () => {
    const terrain = new ProceduralHeightfield({ seed: 11, slopeGrade: 0, ridgeAmplitude: 0 });
    const bus = new ContactBus();

    const stdCam = new THREE.PerspectiveCamera(60, 16 / 9, 0.1, 500);
    const driftCam = new THREE.PerspectiveCamera(60, 16 / 9, 0.1, 500);

    const std3c = createFollowCamera3C(stdCam, terrain, bus, { framing: "standard" });
    const drift3c = createFollowCamera3C(driftCam, terrain, bus, { framing: "low-three-quarter-drift" });

    const baseTarget = { x: 0, y: 0, z: 0, heading: 0, speed: 28, carveAngle: 0, slip: 0, boosting: false };
    std3c.reset(baseTarget);
    drift3c.reset(baseTarget);

    // Lower camera height & closer punchier chase distance than standard framing
    expect(driftCam.position.y).toBeLessThan(stdCam.position.y - 0.8);
    expect(driftCam.position.distanceTo(new THREE.Vector3(0, 0, 0))).toBeLessThan(
      stdCam.position.distanceTo(new THREE.Vector3(0, 0, 0)) - 1.0,
    );

    // Lateral drift swing exposes hero side profile symmetrically left vs right
    drift3c.reset({ ...baseTarget, slip: 0.78, carveAngle: 0.78 });
    const rightSwingX = driftCam.position.x;
    const rightLat = drift3c.getTelemetry().lateralOffset ?? 0;
    drift3c.reset({ ...baseTarget, slip: -0.78, carveAngle: -0.78 });
    const leftSwingX = driftCam.position.x;
    const leftLat = drift3c.getTelemetry().lateralOffset ?? 0;
    expect(rightSwingX).toBeGreaterThan(1.5);
    expect(leftSwingX).toBeLessThan(-1.5);
    expect(rightLat).toBeGreaterThan(1.5);
    expect(leftLat).toBeLessThan(-1.5);

    // Boost FOV kick (+6–10° range) + subtle roll when drifting + boosting
    drift3c.reset(baseTarget);
    const baseFov = driftCam.fov;
    for (let i = 0; i < 45; i++) {
      drift3c.update({ ...baseTarget, slip: 0.6, carveAngle: 0.6, boosting: true, boost: 1 }, 1 / 30);
    }
    const boostTelemetry = drift3c.getTelemetry();
    expect(boostTelemetry.fov - baseFov).toBeGreaterThanOrEqual(6.0);
    expect(boostTelemetry.fov - baseFov).toBeLessThanOrEqual(11.5);
    expect(Math.abs(boostTelemetry.rollRad ?? 0)).toBeGreaterThan(0.015);

    // Automatic portrait-safe pullback when camera.aspect < 1
    driftCam.aspect = 16 / 9;
    drift3c.reset(baseTarget);
    const landscapeDist = driftCam.position.distanceTo(new THREE.Vector3(0, 0, 0));
    driftCam.aspect = 9 / 16;
    drift3c.reset(baseTarget);
    const portraitDist = driftCam.position.distanceTo(new THREE.Vector3(0, 0, 0));
    expect(portraitDist).toBeGreaterThan(landscapeDist + 1.2);
    expect(drift3c.getTelemetry().portraitPullback ?? 0).toBeGreaterThan(1.2);

    // Strict reducedMotion clamping: zero boost FOV kick and zero camera roll
    driftCam.aspect = 16 / 9;
    drift3c.setReducedMotion(true);
    drift3c.reset(baseTarget);
    for (let i = 0; i < 30; i++) {
      drift3c.update({ ...baseTarget, slip: 0.9, carveAngle: 0.9, boosting: true, boost: 1 }, 1 / 30);
    }
    expect(drift3c.getTelemetry().fov).toBeCloseTo(baseFov, 2);
    expect(drift3c.getTelemetry().rollRad).toBe(0);

    std3c.dispose();
    drift3c.dispose();
  });

  it("supports bold-drift-plume ground-hugging cel smoke with portrait-safe scale clamping", () => {
    const scene = new THREE.Scene();
    const smoke = createMergedCelSmoke(scene, null, {
      style: "bold-drift-plume",
      groundHug: true,
      viewportAspect: 16 / 9,
      seed: 123,
    });

    smoke.emit([0, 0.2, 0], [0, 3.0, -2.0], 1.2, 1.4);
    for (let i = 0; i < 40; i++) smoke.update(1 / 30);

    const matLandscape = new THREE.Matrix4();
    const posL = new THREE.Vector3();
    const quatL = new THREE.Quaternion();
    const scaleL = new THREE.Vector3();
    smoke.fillMesh.getMatrixAt(0, matLandscape);
    matLandscape.decompose(posL, quatL, scaleL);

    // Ground-hugging clamps upward float & flattens billow profile (scaleX > scaleY)
    expect(posL.y).toBeLessThanOrEqual(1.65);
    expect(scaleL.x).toBeGreaterThan(scaleL.y);

    // Portrait aspect automatically clamps puff scale down so mobile HUD stays clean
    smoke.setViewportAspect(9 / 16);
    const matPortrait = new THREE.Matrix4();
    const posP = new THREE.Vector3();
    const quatP = new THREE.Quaternion();
    const scaleP = new THREE.Vector3();
    smoke.fillMesh.getMatrixAt(0, matPortrait);
    matPortrait.decompose(posP, quatP, scaleP);
    expect(scaleP.x).toBeLessThan(scaleL.x * 0.9);

    smoke.dispose();
    expect(scene.children).toHaveLength(0);
  });

  it("composes signature effects from one ContactBus with deterministic reset and leak-free disposal", () => {
    const track = new SplineRoadTrack({
      closed: false,
      points: [
        { x: 0, y: 0, z: 0 },
        { x: 0, y: 0, z: -60 },
        { x: 25, y: 1, z: -120 },
        { x: 65, y: 2, z: -180 },
      ],
    });

    const runScenario = (look: "stylized-cel" | "unbound-neon") => {
      const scene = new THREE.Scene();
      const bus = new ContactBus();
      const fx = createSignatureEffects(scene, bus, {
        look,
        track,
        seed: 777,
      });

      const stepSequence = () => {
        bus.emit({
          kind: "boost_ignite",
          tick: 1,
          position: [0, 0, -5],
          normal: [0, 1, 0],
          velocity: [0, 0, -28],
          speed: 28,
          surface: "asphalt",
          intensity: 0.95,
        });
        bus.emit({
          kind: "hazard_hit",
          tick: 2,
          position: [0.5, 0.1, -8],
          normal: [0, 1, 0],
          velocity: [2, 0, -20],
          speed: 20,
          surface: "asphalt",
          intensity: 0.85,
        });
        bus.emit({
          kind: "ground_carve",
          tick: 3,
          position: [0.6, 0.05, -10],
          normal: [0, 1, 0],
          velocity: [4, 0, -24],
          speed: 24,
          surface: "asphalt",
          intensity: 0.9,
        });

        for (let i = 0; i < 12; i++) {
          fx.update(1 / 30, {
            position: [i * 0.25, 0, -10 - i * 1.4],
            heading: -0.25,
            speed: 30,
            slip: 0.65,
            drifting: true,
            boosting: i < 6,
            boost: i < 6 ? 0.95 : 0,
            trackS: 10 + i * 1.4,
          });
        }

        const shardMat0 = new THREE.Matrix4();
        fx.impactShards.getMatrixAt(0, shardMat0);
        return {
          stats: fx.getStats(),
          exhaustLightIntensity: fx.exhaustLight.intensity,
          shardMatrix: Array.from(shardMat0.elements),
        };
      };

      const first = stepSequence();
      expect(first.stats.activeShards).toBeGreaterThan(0);
      expect(first.stats.skidPoints).toBeGreaterThan(4);
      if (look === "stylized-cel") {
        expect(first.stats.activeSmokePuffs).toBeGreaterThan(0);
        expect(fx.unboundVfx).toBeNull();
      } else {
        expect(first.stats.activeSparks).toBeGreaterThan(0);
        expect(fx.celSmoke).toBeNull();
      }

      // Deterministic reset clears state and reproduces identical matrices
      fx.reset(777);
      expect(fx.getStats()).toMatchObject({
        activeSmokePuffs: 0,
        activeSparks: 0,
        activeShards: 0,
        skidPoints: 0,
      });
      expect(fx.exhaustLight.intensity).toBe(0);

      const replay = stepSequence();
      expect(replay.stats).toEqual(first.stats);
      expect(replay.shardMatrix).toEqual(first.shardMatrix);

      // Tuning intensity=0 mutes all subsequent bus bursts
      fx.reset(777);
      fx.setTuning(0, true);
      bus.emit({
        kind: "hazard_hit",
        tick: 9,
        position: [0, 0, 0],
        normal: [0, 1, 0],
        velocity: [0, 0, -10],
        speed: 10,
        surface: "asphalt",
        intensity: 1,
      });
      fx.update(1 / 30, { position: [0, 0, -2], drifting: true, boosting: true, boost: 1 });
      expect(fx.getStats().activeShards).toBe(0);
      expect(fx.getStats().activeSmokePuffs).toBe(0);
      expect(fx.exhaustLight.intensity).toBe(0);

      // Clean disposal unsubscribes from bus and detaches from scene
      fx.dispose();
      fx.dispose(); // idempotent
      expect(scene.children).toHaveLength(0);
      bus.emit({
        kind: "hazard_hit",
        tick: 10,
        position: [0, 0, 0],
        normal: [0, 1, 0],
        velocity: [0, 0, -10],
        speed: 10,
        surface: "asphalt",
        intensity: 1,
      });
      expect(fx.getStats().activeShards).toBe(0);
    };

    runScenario("stylized-cel");
    runScenario("unbound-neon");
  });
});


it("preserves separate artist-authored paint colors for rigged fleet material kits", () => {
  const scene = new THREE.Scene();
  const materialOf = (paint: string) => {
    const mesh = new THREE.Mesh(new THREE.BoxGeometry(1.5, 0.5, 2.6),
      new THREE.MeshStandardMaterial({ color: paint, roughness: 0.26 }));
    mesh.name = "painted_chassis";
    mesh.material.name = "body_paint";
    const model = new THREE.Group();
    model.add(mesh);
    const racer = createHeroPresentation(scene, { model, assetKind: "vehicle", look: "stylized-cel",
      preserveAuthoredMaterials: true, vehicleLights: false, outline: false, contactShadow: false });
    const rgb = mesh.material.color.getHexString();
    const roughness = mesh.material.roughness;
    racer.dispose();
    return { rgb, roughness };
  };
  expect(materialOf("#ff6b32")).toEqual({ rgb: "ff6b32", roughness: 0.26 });
  expect(materialOf("#1bb9a3")).toEqual({ rgb: "1bb9a3", roughness: 0.26 });
});
