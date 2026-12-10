import * as THREE from "three";
import { RoundedBoxGeometry } from "three/addons/geometries/RoundedBoxGeometry.js";
import type { Motion } from "./ride";
import { clamp, damp, mix, randomFor, smooth } from "./terrain";

const Y_AXIS = new THREE.Vector3(0, 1, 0);
const COLORS = {
  coat: "#a93635",
  shoulder: "#c5523d",
  cloth: "#293442",
  knee: "#637683",
  pack: "#354552",
  wrap: "#e8b16a",
  porcelain: "#ddd6bd",
  straps: "#3a282e",
  steel: "#85959c",
  glass: "#233d54",
  sole: "#20282b",
} as const;

const shell = (color: string, roughness = .75, metalness = .04) =>
  new THREE.MeshStandardMaterial({ color, metalness, roughness });

const mats = {
  coat: shell(COLORS.coat, .86),
  shoulder: shell(COLORS.shoulder, .77),
  cloth: shell(COLORS.cloth, .94),
  knee: shell(COLORS.knee, .64),
  pack: shell(COLORS.pack, .61, .42),
  wrap: shell(COLORS.wrap, .83),
  porcelain: shell(COLORS.porcelain, .38, .14),
  straps: shell(COLORS.straps, .93),
  steel: shell(COLORS.steel, .31, .62),
  glass: shell(COLORS.glass, .19, .49),
  sole: shell(COLORS.sole, .93),
  dark: shell("#222b36", .49, .37),
};

function weaveSkin() {
  const width = 64;
  const pixels = new Uint8Array(width * width * 4);
  const random = randomFor(51);
  for (let y = 0; y < width; y++) for (let x = 0; x < width; x++) {
    const weave = Math.sin(2 * Math.PI * x / 8) * Math.sin(2 * Math.PI * y / 8 + (x % 2) * .38);
    const grain = Math.sin(y * Math.PI / 2) * Math.cos(x * Math.PI / 3);
    const value = Math.round(153 + weave * 27 + grain * 17 + (random() - .5) * 35);
    pixels.set([value,value,value,255],(y * width+x) * 4);
  }
  const map = new THREE.DataTexture(pixels, width, width, THREE.RGBAFormat);
  map.wrapS = map.wrapT = THREE.RepeatWrapping;
  map.repeat.set(4, 5);
  map.magFilter = THREE.LinearFilter;
  map.minFilter = THREE.LinearMipmapLinearFilter;
  map.generateMipmaps = true;
  map.needsUpdate = true;
  return map;
}
const weave = weaveSkin();
for (const cloth of [mats.coat,mats.shoulder,mats.cloth,mats.wrap]) {
  cloth.bumpMap = weave;
  cloth.bumpScale = .010;
}

function part(
  parent: THREE.Object3D, geometry: THREE.BufferGeometry, material: THREE.Material | THREE.Material[],
  x: number, y: number, z: number,
) {
  const object = new THREE.Mesh(geometry, material);
  object.position.set(x, y, z);
  object.castShadow = true;
  object.receiveShadow = true;
  parent.add(object);
  return object;
}

function box(
  parent: THREE.Object3D, material: THREE.Material,
  position: [number, number, number], size: [number, number, number], radius = .025,
) {
  return part(parent, new RoundedBoxGeometry(...size, 3, radius), material, ...position);
}

function oval(
  parent: THREE.Object3D, material: THREE.Material, position: [number, number, number],
  scale: [number, number, number],
) {
  const n = part(parent, new THREE.SphereGeometry(1, 24, 16), material, ...position);
  n.scale.set(...scale);
  return n;
}

function cylinder(
  parent: THREE.Object3D, material: THREE.Material, position: [number, number, number],
  radiusTop: number, radiusBottom: number, height: number, segments = 18,
) {
  return part(parent, new THREE.CylinderGeometry(radiusTop, radiusBottom, height, segments), material, ...position);
}

function stitch(parent: THREE.Object3D, points: THREE.Vector3[], radius: number, material: THREE.Material) {
  const line = new THREE.CatmullRomCurve3(points);
  return part(parent, new THREE.TubeGeometry(line, 14, radius, 5, false), material, 0, 0, 0);
}

function boardOutline(width: number, front: number, rear: number) {
  const shape = new THREE.Shape();
  shape.moveTo(-width, -rear + .2);
  shape.bezierCurveTo(-width, -rear - .04, width, -rear - .05, width, -rear + .21);
  shape.bezierCurveTo(width * .81, -.15, width * .87, .19, width * 1.08, front - .22);
  shape.bezierCurveTo(width * 1.11, front + .055, -width * 1.04, front + .075, -width * 1.08, front - .18);
  shape.bezierCurveTo(-width * .89, .25, -width * .79, -.18, -width, -rear + .2);
  return shape;
}

function makeBoard(root: THREE.Group) {
  const geometry = new THREE.ExtrudeGeometry(boardOutline(.202, .94, .78), {
    depth: .023, bevelEnabled: true, bevelSize: .016, bevelThickness: .008,
    bevelSegments: 2, curveSegments: 18, steps: 1,
  });
  geometry.rotateX(-Math.PI / 2);
  const top = new THREE.Color();
  const colors: number[] = [];
  const position = geometry.getAttribute("position");
  for (let i = 0; i < position.count; i++) {
    const z = position.getZ(i);
    const x = position.getX(i);
    const camber = .105 * Math.max(0, Math.abs(z + .045) - .45) ** 2 / .26;
    position.setY(i, position.getY(i) + camber);
    const stripe = x + z * .105;
    const paint = z < -.42 && stripe < .01 || stripe > .066 && stripe < .100 ? "#efc47c" : "#437481";
    top.set(z > .48 ? "#243441" : paint);
    colors.push(top.r, top.g, top.b);
  }
  geometry.setAttribute("color", new THREE.Float32BufferAttribute(colors, 3));
  geometry.computeVertexNormals();
  part(root, geometry, [
    new THREE.MeshStandardMaterial({ vertexColors: true, roughness: .47, metalness: .23 }),
    new THREE.MeshStandardMaterial({ color: "#24323c", roughness: .37, metalness: .57 }),
  ], 0, .04, 0);
  for (const fore of [-.38, .31]) {
    const bind = box(root, mats.dark, [0, .079, fore], [.29, .045, .31], .032);
    bind.rotation.y = .27;
    for (const off of [-.122, .121]) {
      cylinder(root, mats.steel, [off, .106, fore - .022], .018, .021, .016);
    }
  }
  for (const [x, z] of [[-.1, -.69], [.1, -.69], [.135, .60]] as const) {
    box(root, mats.porcelain, [x, .111, z], [.032, .016, .106], .008).rotation.y = -.22;
  }
}

function makeBoot(root: THREE.Group, x: number, z: number, twist: number) {
  const mount = new THREE.Group();
  mount.position.set(x, .124, z);
  mount.rotation.y = twist;
  root.add(mount);
  box(mount, mats.sole, [0, .013, -.033], [.193, .068, .365], .036);
  box(mount, mats.cloth, [0, .061, -.057], [.171, .103, .296], .041);
  box(mount, mats.knee, [0, .137, .030], [.163, .211, .175], .038);
  box(mount, mats.shoulder, [0, .11, .124], [.141, .136, .032], .018);
  for (let i = 0; i < 3; i++) {
    const strap = box(mount, mats.steel, [0, .114 - i * .006, -.05 - i * .047], [.154, .026, .033], .009);
    strap.rotation.z = .08;
  }
  return new THREE.Vector3(x, .32, z + .03);
}

interface Leg {
  upper: THREE.Mesh;
  lower: THREE.Mesh;
  knee: THREE.Group;
  boot: THREE.Vector3;
}

function makeLeg(root: THREE.Group, boot: THREE.Vector3) {
  const thigh = part(root, new THREE.CapsuleGeometry(.105, .40, 8, 14), mats.cloth, 0, 0, 0);
  const shin = part(root, new THREE.CapsuleGeometry(.085, .40, 8, 14), mats.cloth, 0, 0, 0);
  const kneecap = new THREE.Group();
  oval(kneecap, mats.knee, [0, 0, -.046], [.121, .113, .101]);
  box(kneecap, mats.porcelain, [0, .007, -.129], [.091, .076, .025], .013);
  for (const sign of [-1, 1]) {
    oval(kneecap, mats.dark, [sign * .097, -.006, -.043], [.025, .047, .055]);
  }
  root.add(kneecap);
  return { upper: thigh, lower: shin, knee: kneecap, boot };
}

function makeSleeve(body: THREE.Group, sign: -1 | 1) {
  const arm = new THREE.Group();
  arm.position.set(sign * .266, .365, -.017);
  body.add(arm);
  oval(arm, mats.shoulder, [0, -.059, 0], [.105, .158, .113]);
  const fore = new THREE.Group();
  fore.position.set(sign * .025, -.208, .001);
  arm.add(fore);
  oval(fore, mats.coat, [0, -.076, -.021], [.087, .141, .081]);
  oval(fore, mats.knee, [0, -.007, .04], [.087, .079, .049]);
  cylinder(fore, mats.wrap, [0, -.190, 0], .070, .070, .047, 12);
  oval(fore, mats.sole, [0, -.238, -.011], [.073, .074, .054]);
  oval(fore, mats.dark, [-sign * .041, -.227, -.046], [.035, .053, .032]);
  return { arm, fore };
}

function makeHelmet(body: THREE.Group) {
  const head = new THREE.Group();
  head.position.set(0, .632, -.014);
  body.add(head);
  oval(head, mats.cloth, [0, -.015, 0], [.188, .183, .188]);
  oval(head, mats.porcelain, [0, .035, .015], [.175, .154, .174]);
  box(head, mats.shoulder, [0, .162, .028], [.044, .023, .178], .011);
  oval(head, mats.straps, [0, .039, -.127], [.175, .071, .074]);
  oval(head, mats.glass, [0, .042, -.171], [.151, .058, .052]);
  const reflection = new THREE.MeshPhysicalMaterial({ color: "#a3d1d8", metalness: .53, roughness: .2, transparent: true, opacity: .58 });
  oval(head, reflection, [-.061, .064, -.213], [.048, .012, .009]);
  for (const sign of [-1, 1]) {
    const pad = cylinder(head, mats.dark, [sign * .173, -.006, .041], .068, .071, .041);
    pad.rotation.z = Math.PI / 2;
    const fastener = cylinder(head, mats.steel, [sign * .197, -.006, .041], .043, .045, .012);
    fastener.rotation.z = Math.PI / 2;
    const slots = box(head, mats.wrap, [sign * .183, -.045, .084], [.020, .043, .044], .009);
    slots.rotation.x = .20;
  }
  return head;
}

function makeBackpack(body: THREE.Group) {
  const pack = new THREE.Group();
  pack.position.set(0, .209, .239);
  body.add(pack);
  box(pack, mats.dark, [0, .006, .076], [.393, .424, .222], .078);
  box(pack, mats.pack, [0, .036, .194], [.324, .332, .094], .047);
  box(pack, mats.shoulder, [0, .123, .248], [.235, .106, .035], .027);
  box(pack, mats.porcelain, [-.017, .129, .273], [.113, .024, .012], .007);
  box(pack, mats.wrap, [-.101, .129, .273], [.033, .026, .012], .007);
  for (let i = 0; i < 4; i++) {
    box(pack, mats.knee, [0, -.001 - .03 * i, .248], [.22 - .01 * i, .011, .015], .006);
  }

  const flameMaterial = new THREE.MeshBasicMaterial({
    color: "#ffb252", transparent: true, opacity: .73, blending: THREE.AdditiveBlending, depthWrite: false,
  });
  const tilt = .27;
  const exhaustDirection = new THREE.Vector3(0, -Math.cos(tilt), Math.sin(tilt));
  const flames: { mesh: THREE.Mesh; outlet: THREE.Vector3 }[] = [];
  for (const side of [-1, 1]) {
    box(pack, mats.steel, [side * .166, .053, .139], [.053, .288, .047], .015);
    const motor = cylinder(pack, mats.steel, [side * .155, -.143, .163], .068, .089, .126);
    motor.rotation.x = -.26;
    cylinder(pack, mats.dark, [side * .155, -.211, .183], .066, .061, .019).rotation.x = -tilt;
    cylinder(pack, mats.wrap, [side * .155, -.105, .151], .077, .079, .033).rotation.x = -.26;
    const flame = new THREE.Mesh(new THREE.ConeGeometry(.082, .35, 13), flameMaterial);
    flame.rotation.x = Math.PI - tilt;
    flame.visible = false;
    pack.add(flame);
    flames.push({ mesh: flame, outlet: new THREE.Vector3(side * .155, -.221, .186) });
  }
  stitch(pack, [new THREE.Vector3(-.068, .212, .09), new THREE.Vector3(.0, .260, .087), new THREE.Vector3(.068, .212, .09)], .017, mats.dark);
  function locateExhaust(left: THREE.Vector3, right: THREE.Vector3, direction: THREE.Vector3) {
    pack.updateWorldMatrix(true, false);
    left.copy(flames[0]!.outlet).applyMatrix4(pack.matrixWorld);
    right.copy(flames[1]!.outlet).applyMatrix4(pack.matrixWorld);
    direction.copy(exhaustDirection).transformDirection(pack.matrixWorld);
  }

  return { flames, flameMaterial, exhaustDirection, locateExhaust };
}

export function createRiderModel() {
  const root = new THREE.Group();
  root.name = "rider";
  makeBoard(root);
  const torso = new THREE.Group();
  root.add(torso);
  const legA = makeLeg(root, makeBoot(root, .04, -.35, -.62));
  const legB = makeLeg(root, makeBoot(root, -.044, .314, .41));

  oval(torso, mats.cloth, [0, -.024, .028], [.237, .137, .159]);
  box(torso, mats.coat, [0, .177, .003], [.49, .48, .351], .11);
  oval(torso, mats.shoulder, [0, .308, .006], [.257, .135, .176]);
  box(torso, mats.coat, [0, .038, -.004], [.47, .123, .355], .048);
  cylinder(torso, mats.straps, [0, .022, .001], .194, .203, .043).scale.set(1.10, 1, .84);
  oval(torso, mats.wrap, [.015, .461, -.001], [.154, .061, .143]);
  for (const sign of [-1, 1]) {
    const strap = box(torso, mats.straps, [sign * .129, .280, -.170], [.054, .297, .044], .015);
    strap.rotation.z = sign * -.13;
    box(torso, mats.steel, [sign * .151, .212, -.205], [.049, .043, .025], .009);
    box(torso, mats.knee, [sign * .204, .078, -.095], [.092, .083, .091], .025);
    stitch(torso, [
      new THREE.Vector3(sign * .246, .195, -.01),
      new THREE.Vector3(sign * .22, .184, -.12),
      new THREE.Vector3(sign * .137, .161, -.171),
    ], .007, mats.straps);
  }

  const head = makeHelmet(torso);
  const left = makeSleeve(torso, -1);
  const right = makeSleeve(torso, 1);
  const { flames, flameMaterial, exhaustDirection, locateExhaust } = makeBackpack(torso);
  const scarf = new THREE.Group();
  scarf.position.set(-.094, .457, .122);
  torso.add(scarf);
  const scarfLinks: THREE.Group[] = [];
  let parent = scarf;
  for (let i = 0; i < 5; i++) {
    const hinge = new THREE.Group();
    if (i > 0) hinge.position.z = .109;
    parent.add(hinge);
    const tile = box(hinge, mats.wrap, [0, 0, .056], [.111 - i * .007, .026, .147], .013);
    if (i === 4) tile.rotation.y = .08;
    scarfLinks.push(hinge);
    parent = hinge;
  }

  const direction = new THREE.Vector3();
  const knee = new THREE.Vector3();
  const hip = new THREE.Vector3();
  const torsoShift = new THREE.Vector3();
  let scarfPhase = 0;
  let railStance = 0;
  const segment = (mesh: THREE.Mesh, a: THREE.Vector3, b: THREE.Vector3) => {
    direction.subVectors(b, a);
    mesh.position.copy(a).add(b).multiplyScalar(.5);
    mesh.quaternion.setFromUnitVectors(Y_AXIS, direction.clone().normalize());
    mesh.scale.y = Math.max(.43, direction.length() / .47);
  };

  function pose(motion: Motion, time: number, dt: number, grinding: boolean) {
    const roll = clamp(motion.lean, -1, 1);
    railStance = damp(railStance, grinding ? 1 : 0, 15, dt);
    const lift = mix(motion.lift, .18, railStance);
    const edgePressure = Math.abs(roll) * smooth(2, 15, motion.speed) * (1 - lift);
    const crouch = .16 * motion.compression + .205 * lift + .112 * edgePressure + .051 * motion.boostPower;
    const airborne = lift > .22;
    const idle = Math.sin(time * 2.84) * (airborne ? .006 : .013);
    torso.position.set(.042 * roll, .900 - crouch + idle, .007 + .04 * lift - .055 * edgePressure);
    torso.rotation.set(-.17 - .110 * lift + .08 * motion.compression - .12 * edgePressure, -.65 + roll * .30, .13 * roll);
    head.rotation.y = .19 + roll * .24;
    head.rotation.x = .07 + idle;
    left.arm.rotation.set(-.13 + lift * .25, .04, -.49 - roll * .26 - lift * .25);
    right.arm.rotation.set(-.15 - lift * .37, .04, .63 - roll * .30 + lift * .12);
    left.fore.rotation.x = -.44 - .23 * lift;
    right.fore.rotation.x = -.62 + .30 * lift;

    for (const [index, leg] of [legA, legB].entries()) {
      const sign = index === 0 ? -1 : 1;
      hip.set(.127 * sign, -.015, .127 * sign).applyEuler(torso.rotation);
      torsoShift.copy(torso.position);
      hip.add(torsoShift);
      knee.lerpVectors(leg.boot, hip, .54);
      knee.z -= .155 + .125 * lift + .072 * motion.compression + .105 * edgePressure;
      knee.x -= .045 + roll * .07;
      leg.knee.position.copy(knee);
      leg.knee.rotation.y = -.28 + .19 * roll;
      segment(leg.upper, hip, knee);
      segment(leg.lower, knee, leg.boot);
    }

    scarfPhase += dt * (4 + motion.speed * .14);
    for (let i = 0; i < scarfLinks.length; i++) {
      const hinge = scarfLinks[i]!;
      hinge.rotation.set(
        -.21 + Math.sin(scarfPhase - i * 1.11) * (.10 + i * .036) + (airborne ? -.11 : .035),
        .11 * Math.sin(time * 5.3 - i * .78) - .114 * roll,
        .045 * Math.sin(time * 3.4 - i),
      );
    }
    for (const [index, { mesh, outlet }] of flames.entries()) {
      mesh.visible = motion.boostPower > .05;
      mesh.scale.setScalar(.95 + .145 * Math.sin(time * 39 + index * 2));
      mesh.scale.y *= (.62 + .62 * motion.boostPower) + lift * .68;
      mesh.position.copy(outlet).addScaledVector(exhaustDirection, .175 * mesh.scale.y);
    }
    flameMaterial.opacity = motion.boostPower * (.79 + .18 * Math.sin(time * 31));
  }

  return { root, pose, locateExhaust };
}
