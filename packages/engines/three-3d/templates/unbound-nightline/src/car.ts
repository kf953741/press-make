import * as THREE from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';

export interface SupercarLivery {
  name: string;
  paintHex: number;
  caliperHex: number;
  badgeHex: number;
  iridescence: number;
  isPlayer: boolean;
}

export interface HeroCarRig {
  root: THREE.Group;
  bodyGroup: THREE.Group;
  vfxMount: THREE.Group;
  updateVisuals: (
    dt: number,
    time: number,
    wheelSpin: number,
    steerAngle: number,
    bodyPitch: number,
    bodyRoll: number,
    nitro: number,
    braking: number,
  ) => void;
  anchors: {
    rearLeft: THREE.Vector3;
    rearRight: THREE.Vector3;
    exhaustCenter: THREE.Vector3;
    exhaustLeft: THREE.Vector3;
    exhaustRight: THREE.Vector3;
    tailLeft: THREE.Vector3;
    tailRight: THREE.Vector3;
  };
}

export const HERO_LIVERY: SupercarLivery = {
  name: 'PLAYER',
  paintHex: 0x3a4d6e,
  caliperHex: 0xea162b,
  badgeHex: 0xf5c838,
  iridescence: 0.42,
  isPlayer: true,
};

export const RIVAL_LIVERIES: SupercarLivery[] = [
  {
    name: 'VORTEX',
    paintHex: 0x00cbe6,
    caliperHex: 0x00f0ff,
    badgeHex: 0x00f0ff,
    iridescence: 0.28,
    isPlayer: false,
  },
  {
    name: 'PHANTOM',
    paintHex: 0x8624ff,
    caliperHex: 0xff2288,
    badgeHex: 0xff2288,
    iridescence: 0.35,
    isPlayer: false,
  },
  {
    name: 'SOLARIS',
    paintHex: 0xff9212,
    caliperHex: 0xff2a1a,
    badgeHex: 0xffe640,
    iridescence: 0.24,
    isPlayer: false,
  },
];

function createVolumetricBeam(length: number, farRadius: number): THREE.Mesh {
  const geo = new THREE.CylinderGeometry(0.11, farRadius, length, 20, 1, true);
  geo.rotateX(Math.PI / 2);
  geo.translate(0, 0, -length * 0.5);

  const mat = new THREE.ShaderMaterial({
    transparent: true,
    depthWrite: false,
    blending: THREE.AdditiveBlending,
    side: THREE.FrontSide,
    uniforms: {
      uColor: { value: new THREE.Color(0xcce8ff) },
      uOpacity: { value: 0.10 },
    },
    vertexShader: /* glsl */ `
      varying vec2 vUv;
      varying vec3 vNormalView;
      varying vec3 vViewPos;
      void main() {
        vUv = uv;
        vec4 mvPos = modelViewMatrix * vec4(position, 1.0);
        vViewPos = -mvPos.xyz;
        vNormalView = normalize(normalMatrix * normal);
        gl_Position = projectionMatrix * mvPos;
      }
    `,
    fragmentShader: /* glsl */ `
      uniform vec3 uColor;
      uniform float uOpacity;
      varying vec2 vUv;
      varying vec3 vNormalView;
      varying vec3 vViewPos;
      void main() {
        vec3 V = normalize(vViewPos);
        float fresnel = pow(max(abs(dot(normalize(vNormalView), V)), 0.0001), 2.5);
        float axial = smoothstep(0.0, 0.85, vUv.y) * smoothstep(1.0, 0.88, vUv.y);
        float alpha = fresnel * axial * uOpacity;
        if (alpha < 0.002) discard;
        gl_FragColor = vec4(uColor * alpha, alpha);
      }
    `,
  });

  const mesh = new THREE.Mesh(geo, mat);
  mesh.renderOrder = 9;
  return mesh;
}

function createContactShadowTexture(): THREE.CanvasTexture {
  const c = document.createElement('canvas');
  c.width = 256;
  c.height = 512;
  const ctx = c.getContext('2d')!;
  ctx.clearRect(0, 0, 256, 512);

  const grad = ctx.createRadialGradient(128, 256, 18, 128, 256, 122);
  grad.addColorStop(0, 'rgba(0, 0, 0, 0.99)');
  grad.addColorStop(0.58, 'rgba(0, 0, 0, 0.92)');
  grad.addColorStop(0.84, 'rgba(0, 0, 0, 0.42)');
  grad.addColorStop(1, 'rgba(0, 0, 0, 0.0)');
  ctx.save();
  ctx.scale(1, 2);
  ctx.fillStyle = grad;
  ctx.fillRect(0, 0, 256, 256);
  ctx.restore();

  const tirePads: [number, number][] = [
    [56, 134],
    [200, 134],
    [56, 376],
    [200, 376],
  ];
  for (const [tx, ty] of tirePads) {
    const tg = ctx.createRadialGradient(tx, ty, 6, tx, ty, 38);
    tg.addColorStop(0, 'rgba(0, 0, 0, 1.0)');
    tg.addColorStop(0.65, 'rgba(0, 0, 0, 0.85)');
    tg.addColorStop(1, 'rgba(0, 0, 0, 0.0)');
    ctx.fillStyle = tg;
    ctx.beginPath();
    ctx.ellipse(tx, ty, 32, 46, 0, 0, Math.PI * 2);
    ctx.fill();
  }

  return new THREE.CanvasTexture(c);
}

function createGlowSpriteTexture(innerHex: string, outerHex: string): THREE.CanvasTexture {
  const c = document.createElement('canvas');
  c.width = 128;
  c.height = 128;
  const ctx = c.getContext('2d')!;
  const g = ctx.createRadialGradient(64, 64, 2, 64, 64, 62);
  g.addColorStop(0, innerHex);
  g.addColorStop(0.28, outerHex);
  g.addColorStop(1, 'rgba(0,0,0,0)');
  ctx.fillStyle = g;
  ctx.fillRect(0, 0, 128, 128);
  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}

interface SharedCarResources {
  glassMat: THREE.MeshPhysicalMaterial;
  carbonMat: THREE.MeshPhysicalMaterial;
  rimMat: THREE.MeshPhysicalMaterial;
  tireMat: THREE.MeshPhysicalMaterial;
  discMat: THREE.MeshStandardMaterial;
  exhaustMat: THREE.MeshStandardMaterial;
  boreMat: THREE.MeshStandardMaterial;
  wheelWellMat: THREE.MeshStandardMaterial;
  interiorDarkMat: THREE.MeshStandardMaterial;
  interiorLeatherMat: THREE.MeshStandardMaterial;
  headlightMat: THREE.MeshStandardMaterial;
  shadowTex: THREE.CanvasTexture;
  hlSpriteMat: THREE.SpriteMaterial;
  archGeo: THREE.CylinderGeometry;
}

function buildRigFromTemplate(
  baseScene: THREE.Group,
  livery: SupercarLivery,
  shared: SharedCarResources,
): HeroCarRig {
  const root = new THREE.Group();
  root.name = `SupercarRoot_${livery.name}`;

  const wheelGroundGroup = new THREE.Group();
  wheelGroundGroup.name = 'GroundedWheelRig';
  root.add(wheelGroundGroup);

  const bodyGroup = new THREE.Group();
  bodyGroup.name = 'HeroSupercarBody';
  root.add(bodyGroup);

  const vfxMount = new THREE.Group();
  vfxMount.name = 'HeroCarVfxMount';
  bodyGroup.add(vfxMount);

  const shadowGeo = new THREE.PlaneGeometry(2.70, 5.20);
  shadowGeo.rotateX(-Math.PI / 2);
  const shadowMat = new THREE.MeshBasicMaterial({
    map: shared.shadowTex,
    transparent: true,
    depthWrite: false,
    opacity: 0.98,
    polygonOffset: true,
    polygonOffsetFactor: -1,
  });
  const shadowMesh = new THREE.Mesh(shadowGeo, shadowMat);
  shadowMesh.position.set(0, 0.011, 0.12);
  shadowMesh.renderOrder = 2;
  root.add(shadowMesh);

  const model = baseScene.clone(true);

  const paintMat = new THREE.MeshPhysicalMaterial({
    color: new THREE.Color(livery.paintHex),
    metalness: 0.86,
    roughness: 0.16,
    clearcoat: 1.0,
    clearcoatRoughness: 0.038,
    iridescence: livery.iridescence,
    iridescenceIOR: 1.34,
    iridescenceThicknessRange: [180, 420],
    envMapIntensity: 1.95,
    reflectivity: 1.0,
  });

  const caliperMat = new THREE.MeshPhysicalMaterial({
    color: new THREE.Color(livery.caliperHex),
    emissive: new THREE.Color(livery.caliperHex),
    emissiveIntensity: 0.25,
    metalness: 0.45,
    roughness: 0.22,
    clearcoat: 0.88,
    envMapIntensity: 1.4,
  });

  const badgeMat = new THREE.MeshStandardMaterial({
    color: new THREE.Color(livery.badgeHex),
    metalness: 0.86,
    roughness: 0.18,
    envMapIntensity: 1.9,
  });

  const taillightMat = new THREE.MeshStandardMaterial({
    color: new THREE.Color(0xff1434),
    emissive: new THREE.Color(0xff0b2c),
    emissiveIntensity: 3.3,
    roughness: 0.1,
    metalness: 0.1,
    toneMapped: false,
  });

  const mapMaterial = (orig: THREE.Material, meshName: string): THREE.Material => {
    const n = (orig.name || '').toLowerCase();
    const mn = meshName.toLowerCase();
    if (mn.includes('plastic_gray') || mn.includes('carpet')) return shared.wheelWellMat;
    if (n.includes('body_paint') || n.includes('body')) return paintMat;
    if (n.includes('glass')) return shared.glassMat;
    if (n.includes('taillight') || n.includes('lights_red') || n.includes('tail')) return taillightMat;
    if (n.includes('headlight') || n.includes('led')) return shared.headlightMat;
    if (n.includes('carbon') || n.includes('trim')) return shared.carbonMat;
    if (n.includes('wheel_rim') || n.includes('rim')) return shared.rimMat;
    if (n.includes('tire')) return shared.tireMat;
    if (n.includes('caliper')) return caliperMat;
    if (n.includes('disc')) return shared.discMat;
    if (n.includes('exhaust_bore') || n.includes('bore')) return shared.boreMat;
    if (n.includes('exhaust') || n.includes('chrome')) return shared.exhaustMat;
    if (n.includes('leather')) return shared.interiorLeatherMat;
    if (n.includes('interior')) return shared.interiorDarkMat;
    if (n.includes('badge') || n.includes('accent')) return badgeMat;
    return shared.carbonMat;
  };

  const diffuserNode = model.getObjectByName('gt_rear_diffuser_exhaust');
  if (diffuserNode) {
    diffuserNode.traverse((child) => {
      if (child instanceof THREE.Mesh && child.material && !Array.isArray(child.material)) {
        const mName = (child.material.name || '').toLowerCase();
        if (mName.includes('exhaust_chrome') || mName.includes('exhaust_bore')) {
          child.visible = false;
        }
      }
    });
  }

  const wingNode = model.getObjectByName('gt_rear_wing');
  if (wingNode) {
    wingNode.scale.set(0.95, 0.90, 0.94);
    wingNode.position.y -= 0.04;
  }

  model.traverse((obj) => {
    if (obj instanceof THREE.Mesh) {
      obj.castShadow = false;
      obj.receiveShadow = false;
      if (Array.isArray(obj.material)) {
        obj.material = obj.material.map((m) => mapMaterial(m, obj.name));
      } else if (obj.material) {
        obj.material = mapMaterial(obj.material, obj.name);
      }
    }
  });

  model.updateMatrixWorld(true);
  const bbox = new THREE.Box3().setFromObject(model);
  const groundShiftY = Math.abs(bbox.min.y) > 0.001 ? -bbox.min.y : 0;
  model.position.y += groundShiftY;
  model.updateMatrixWorld(true);
  bodyGroup.add(model);

  const wheelSpinNodes: THREE.Object3D[] = [];
  const frontSteerPivots: THREE.Object3D[] = [];
  const wheelNames = ['wheel_fl', 'wheel_fr', 'wheel_rl', 'wheel_rr'];
  const worldPos = new THREE.Vector3();
  const worldQuat = new THREE.Quaternion();
  const worldScale = new THREE.Vector3();

  for (const wName of wheelNames) {
    const wObj = model.getObjectByName(wName);
    if (!wObj) continue;
    wObj.updateMatrixWorld(true);
    wObj.matrixWorld.decompose(worldPos, worldQuat, worldScale);

    const wBox = new THREE.Box3().setFromObject(wObj);
    const tireLift = wBox.min.y < 0 ? -wBox.min.y : 0;

    const pivot = new THREE.Group();
    pivot.name = `${wName}_pivot`;
    pivot.position.set(worldPos.x, worldPos.y + tireLift, worldPos.z);
    wheelGroundGroup.add(pivot);

    wObj.parent?.remove(wObj);
    wObj.position.set(0, 0, 0);
    wObj.quaternion.copy(worldQuat);
    wObj.scale.copy(worldScale);
    pivot.add(wObj);

    wheelSpinNodes.push(wObj);
    if (wName === 'wheel_fl' || wName === 'wheel_fr') {
      frontSteerPivots.push(pivot);
    }
  }

  const archPositions: [number, number, number][] = [
    [-0.72, 0.36, -1.155],
    [0.72, 0.36, -1.155],
    [-0.70, 0.36, 1.495],
    [0.70, 0.36, 1.495],
  ];
  for (const [ax, ay, az] of archPositions) {
    const arch = new THREE.Mesh(shared.archGeo, shared.wheelWellMat);
    arch.position.set(ax, ay, az);
    bodyGroup.add(arch);
  }

  const hlLeftPos = new THREE.Vector3(-0.72, 0.62, -2.05);
  const hlRightPos = new THREE.Vector3(0.72, 0.62, -2.05);

  for (const hlPos of [hlLeftPos, hlRightPos]) {
    if (livery.isPlayer) {
      const spot = new THREE.SpotLight(0xdaf0ff, 15, 68, Math.PI * 0.22, 0.65, 1.45);
      spot.position.copy(hlPos);
      const target = new THREE.Object3D();
      target.position.set(hlPos.x * 1.15, 0.1, -24.0);
      bodyGroup.add(spot, target);
      spot.target = target;
    }

    const beam = createVolumetricBeam(livery.isPlayer ? 20.0 : 14.0, livery.isPlayer ? 2.75 : 2.1);
    beam.position.copy(hlPos);
    beam.rotation.x = -0.045;
    bodyGroup.add(beam);

    const sp = new THREE.Sprite(shared.hlSpriteMat);
    sp.position.copy(hlPos).add(new THREE.Vector3(0, 0.04, -0.06));
    sp.scale.set(0.62, 0.32, 1);
    bodyGroup.add(sp);
  }

  let tailLight: THREE.PointLight | null = null;
  let nitroLight: THREE.PointLight | null = null;

  if (livery.isPlayer) {
    tailLight = new THREE.PointLight(0xff102c, 5.8, 8.5, 2.0);
    tailLight.position.set(0, 0.48, 2.76);
    bodyGroup.add(tailLight);

    nitroLight = new THREE.PointLight(0x00e0ff, 0, 12, 1.8);
    nitroLight.position.set(0, 0.44, 2.85);
    bodyGroup.add(nitroLight);

    const bodySpecFill = new THREE.PointLight(0x98ccff, 5.2, 13, 1.5);
    bodySpecFill.position.set(-2.4, 2.8, -1.2);
    bodyGroup.add(bodySpecFill);

    const rearRimFill = new THREE.PointLight(0x7ab8ff, 4.2, 11, 1.5);
    rearRimFill.position.set(2.2, 2.6, 2.8);
    bodyGroup.add(rearRimFill);
  }

  const anchors = {
    rearLeft: new THREE.Vector3(-0.82, 0.04, 1.495),
    rearRight: new THREE.Vector3(0.82, 0.04, 1.495),
    exhaustCenter: new THREE.Vector3(0.0, 0.35, 2.27),
    exhaustLeft: new THREE.Vector3(-0.145, 0.35, 2.27),
    exhaustRight: new THREE.Vector3(0.145, 0.35, 2.27),
    tailLeft: new THREE.Vector3(-0.68, 0.87, 2.24),
    tailRight: new THREE.Vector3(0.68, 0.87, 2.24),
  };

  const updateVisuals = (
    _dt: number,
    time: number,
    wheelSpin: number,
    steerAngle: number,
    bodyPitch: number,
    bodyRoll: number,
    nitro: number,
    braking: number,
  ) => {
    for (const w of wheelSpinNodes) {
      w.rotation.x = -wheelSpin;
    }
    for (const p of frontSteerPivots) {
      p.rotation.y = steerAngle;
    }

    bodyGroup.rotation.x = bodyPitch;
    bodyGroup.rotation.z = bodyRoll;
    bodyGroup.position.y = Math.abs(bodyRoll) * 0.28 + Math.abs(bodyPitch) * 0.15;

    taillightMat.emissiveIntensity = 3.1 + braking * 1.4;
    if (tailLight) {
      tailLight.intensity = 6.0 + braking * 3.8;
    }
    if (nitroLight) {
      const flicker = 0.90 + 0.12 * Math.sin(time * 48);
      nitroLight.intensity = nitro * 10.5 * flicker;
      nitroLight.color.setHex(0x00d8ff);
    }
  };

  return {
    root,
    bodyGroup,
    vfxMount,
    updateVisuals,
    anchors,
  };
}

export interface SupercarFleet {
  player: HeroCarRig;
  rivals: HeroCarRig[];
}

export async function loadHeroSupercarFleet(loader: GLTFLoader): Promise<SupercarFleet> {
  const gltf = await loader.loadAsync('./assets/models/supercar_hero.glb');

  const archGeo = new THREE.CylinderGeometry(0.37, 0.37, 0.30, 18, 1, true);
  archGeo.rotateZ(Math.PI / 2);

  const shared: SharedCarResources = {
    glassMat: new THREE.MeshPhysicalMaterial({
      color: new THREE.Color(0x050912),
      metalness: 0.14,
      roughness: 0.04,
      clearcoat: 1.0,
      clearcoatRoughness: 0.02,
      envMapIntensity: 1.85,
      transparent: true,
      opacity: 0.94,
    }),
    carbonMat: new THREE.MeshPhysicalMaterial({
      color: new THREE.Color(0x161b24),
      metalness: 0.42,
      roughness: 0.28,
      clearcoat: 0.82,
      clearcoatRoughness: 0.14,
      envMapIntensity: 1.55,
    }),
    rimMat: new THREE.MeshPhysicalMaterial({
      color: new THREE.Color(0x8c97a8),
      metalness: 0.92,
      roughness: 0.19,
      clearcoat: 0.45,
      envMapIntensity: 1.15,
    }),
    tireMat: new THREE.MeshPhysicalMaterial({
      color: new THREE.Color(0x0f1116),
      metalness: 0.06,
      roughness: 0.36,
      clearcoat: 0.42,
      clearcoatRoughness: 0.24,
      envMapIntensity: 0.85,
    }),
    discMat: new THREE.MeshStandardMaterial({
      color: new THREE.Color(0x7c8696),
      metalness: 0.92,
      roughness: 0.27,
      envMapIntensity: 1.35,
    }),
    exhaustMat: new THREE.MeshStandardMaterial({
      color: new THREE.Color(0xc8d2df),
      metalness: 0.95,
      roughness: 0.14,
      envMapIntensity: 2.0,
    }),
    boreMat: new THREE.MeshStandardMaterial({
      color: new THREE.Color(0x040508),
      metalness: 0.25,
      roughness: 0.92,
    }),
    wheelWellMat: new THREE.MeshStandardMaterial({
      color: new THREE.Color(0x050609),
      metalness: 0.08,
      roughness: 0.90,
    }),
    interiorDarkMat: new THREE.MeshStandardMaterial({
      color: new THREE.Color(0x0b0e14),
      metalness: 0.08,
      roughness: 0.80,
    }),
    interiorLeatherMat: new THREE.MeshStandardMaterial({
      color: new THREE.Color(0x281a20),
      metalness: 0.08,
      roughness: 0.54,
    }),
    headlightMat: new THREE.MeshStandardMaterial({
      color: new THREE.Color(0xe6f4ff),
      emissive: new THREE.Color(0xcce8ff),
      emissiveIntensity: 3.0,
      roughness: 0.08,
      metalness: 0.1,
      toneMapped: false,
    }),
    shadowTex: createContactShadowTexture(),
    hlSpriteMat: new THREE.SpriteMaterial({
      map: createGlowSpriteTexture('rgba(240,250,255,0.92)', 'rgba(130,210,255,0.40)'),
      transparent: true,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
      opacity: 0.32,
    }),
    archGeo,
  };

  const player = buildRigFromTemplate(gltf.scene, HERO_LIVERY, shared);
  const rivals = RIVAL_LIVERIES.map((liv) => buildRigFromTemplate(gltf.scene, liv, shared));
  return { player, rivals };
}

export async function loadHeroSupercar(loader: GLTFLoader): Promise<HeroCarRig> {
  const fleet = await loadHeroSupercarFleet(loader);
  return fleet.player;
}
