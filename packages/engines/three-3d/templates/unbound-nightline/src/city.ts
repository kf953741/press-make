import * as THREE from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { LAMP_SPACING, ROAD_HALF_WIDTH, type ClosedCircuitTrack } from './track';

export interface CitySceneryRig {
  group: THREE.Group;
  update: (time: number, carPos: THREE.Vector3, playerS: number) => void;
}

function makeHaloTexture(innerColor: string, midColor: string): THREE.CanvasTexture {
  const c = document.createElement('canvas');
  c.width = 128;
  c.height = 128;
  const ctx = c.getContext('2d')!;
  const g = ctx.createRadialGradient(64, 64, 2, 64, 64, 62);
  g.addColorStop(0, innerColor);
  g.addColorStop(0.28, midColor);
  g.addColorStop(1, 'rgba(0,0,0,0)');
  ctx.fillStyle = g;
  ctx.fillRect(0, 0, 128, 128);
  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}

function createTriplanarWindowMaterial(biasWarm: number, isStorefront = false): THREE.MeshPhysicalMaterial {
  const mat = new THREE.MeshPhysicalMaterial({
    color: new THREE.Color(0x0a1324),
    emissive: new THREE.Color(0xffffff),
    emissiveIntensity: 1.0,
    metalness: 0.84,
    roughness: 0.12,
    clearcoat: 0.92,
    clearcoatRoughness: 0.08,
    envMapIntensity: 1.45,
  });

  mat.onBeforeCompile = (shader) => {
    shader.uniforms.uBiasWarm = { value: biasWarm };
    shader.uniforms.uStorefront = { value: isStorefront ? 1.0 : 0.0 };

    shader.vertexShader = shader.vertexShader
      .replace(
        '#include <common>',
        `#include <common>
        varying vec3 vArchWorldPos;
        varying vec3 vArchWorldNor;`,
      )
      .replace(
        '#include <worldpos_vertex>',
        `#include <worldpos_vertex>
        vec4 archLocalPos = vec4(transformed, 1.0);
        vec3 archLocalNor = objectNormal;
        #ifdef USE_INSTANCING
          archLocalPos = instanceMatrix * archLocalPos;
          archLocalNor = mat3(instanceMatrix) * archLocalNor;
        #endif
        vArchWorldPos = (modelMatrix * archLocalPos).xyz;
        vArchWorldNor = normalize(mat3(modelMatrix) * archLocalNor);`,
      );

    shader.fragmentShader = shader.fragmentShader
      .replace(
        '#include <common>',
        `#include <common>
        uniform float uBiasWarm;
        uniform float uStorefront;
        varying vec3 vArchWorldPos;
        varying vec3 vArchWorldNor;
        float archHash21(vec2 p) {
          p = fract(p * vec2(234.34, 435.345));
          p += dot(p, p + 34.23);
          return fract(p.x * p.y);
        }`,
      )
      .replace(
        '#include <color_fragment>',
        `#include <color_fragment>
        vec3 aNor = abs(vArchWorldNor);
        float faceU = aNor.x > aNor.z ? vArchWorldPos.z : vArchWorldPos.x;
        float faceV = vArchWorldPos.y;
        float cellW = mix(1.75, 3.4, uStorefront);
        float cellH = mix(3.15, 4.6, uStorefront);
        vec2 winGrid = vec2(faceU / cellW, faceV / cellH);
        vec2 winCell = floor(winGrid);
        vec2 winUv = fract(winGrid);

        float mullionX = step(winUv.x, 0.09) + step(0.91, winUv.x);
        float mullionY = step(winUv.y, 0.16) + step(0.90, winUv.y);
        float subMullion = step(abs(winUv.x - 0.5), 0.025);
        float mullionMask = clamp(mullionX + mullionY + subMullion * 0.75, 0.0, 1.0);

        diffuseColor.rgb = mix(vec3(0.024, 0.044, 0.082), vec3(0.055, 0.068, 0.092), mullionMask);`,
      )
      .replace(
        '#include <roughnessmap_fragment>',
        `#include <roughnessmap_fragment>
        roughnessFactor = mix(0.07, 0.58, mullionMask);`,
      )
      .replace(
        '#include <emissivemap_fragment>',
        `#include <emissivemap_fragment>
        float roomRnd = archHash21(winCell + vec2(aNor.x > aNor.z ? 11.3 : 29.7, floor(vArchWorldPos.x * 0.04)));
        float tintRnd = archHash21(winCell * 1.7 + 7.1);
        float blindRnd = archHash21(winCell * 2.3 + 19.4);

        float litThresh = mix(0.61, 0.48, uStorefront);
        float isLit = smoothstep(litThresh, litThresh + 0.03, roomRnd);

        float ceilingGrad = mix(0.32, 1.15, smoothstep(0.16, 0.88, winUv.y));
        float blinds = mix(1.0, 0.45 + 0.55 * step(0.38, fract(winUv.y * 14.0)), step(0.45, blindRnd) * smoothstep(0.42, 0.88, winUv.y));
        float furniture = mix(0.38, 1.0, smoothstep(0.18, 0.36, winUv.y + 0.08 * sin(winUv.x * 9.0 + roomRnd * 12.0)));

        vec3 warmCol = vec3(1.00, 0.68, 0.34);
        vec3 coolCol = vec3(0.46, 0.78, 1.00);
        vec3 tealCol = vec3(0.18, 0.88, 0.96);
        vec3 amberCol = vec3(0.96, 0.48, 0.18);
        float warmPick = step(0.5 - uBiasWarm * 0.32, tintRnd);
        vec3 roomCol = mix(coolCol, warmCol, warmPick);
        if (tintRnd > 0.88) roomCol = tealCol;
        else if (tintRnd < 0.08) roomCol = amberCol;

        float intensity = (0.34 + 0.56 * fract(roomRnd * 17.3)) * mix(1.0, 0.78, uStorefront);
        totalEmissiveRadiance = roomCol * isLit * ceilingGrad * blinds * furniture * intensity * (1.0 - mullionMask);`,
      );
  };
  mat.customProgramCacheKey = () => `triplanar-win-inst-${biasWarm.toFixed(2)}-${isStorefront ? 1 : 0}`;
  return mat;
}

function createGantrySignTextures(): THREE.CanvasTexture[] {
  const specs = [
    { badge: 'HWY 04', badgeBg: '#00e5ff', badgeFg: '#050811', top: 'APEX NIGHTLINE // SECTOR 01', sub: 'BAYSIDE EXPRESSWAY   •   FAST SWEEP', accent: '#b8ff2c' },
    { badge: 'M-08', badgeBg: '#ff2288', badgeFg: '#ffffff', top: 'MIDNIGHT LOOP // CHICANE', sub: 'DOWNTOWN S-CURVE   •   WATCH APEX', accent: '#00e8ff' },
    { badge: 'S-14', badgeBg: '#b8ff2c', badgeFg: '#050811', top: 'LAKESHORE EXPWY // HAIRPIN', sub: 'DRIFT ZONE AHEAD   •   CHARGE NITRO', accent: '#ff2288' },
    { badge: 'W-01', badgeBg: '#ff9d1c', badgeFg: '#050811', top: 'WANGAN TUNNEL // FINAL SPRINT', sub: 'FULL THROTTLE   •   FINISH LINE AHEAD', accent: '#00e8ff' },
  ];

  return specs.map((s) => {
    const c = document.createElement('canvas');
    c.width = 1024;
    c.height = 256;
    const ctx = c.getContext('2d')!;

    const bg = ctx.createLinearGradient(0, 0, 0, 256);
    bg.addColorStop(0, '#071c28');
    bg.addColorStop(1, '#04101a');
    ctx.fillStyle = bg;
    ctx.fillRect(0, 0, 1024, 256);

    ctx.strokeStyle = s.badgeBg;
    ctx.lineWidth = 10;
    ctx.strokeRect(14, 14, 996, 228);

    ctx.fillStyle = 'rgba(255,255,255,0.03)';
    for (let y = 24; y < 236; y += 8) ctx.fillRect(20, y, 984, 2);

    ctx.fillStyle = s.badgeBg;
    ctx.fillRect(42, 46, 154, 96);
    ctx.fillStyle = s.badgeFg;
    ctx.font = '900 38px Inter, system-ui, sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(s.badge, 119, 96);

    ctx.textAlign = 'left';
    ctx.fillStyle = '#f2fbff';
    ctx.font = '900 44px Inter, system-ui, sans-serif';
    ctx.fillText(s.top, 224, 92);

    ctx.fillStyle = s.accent;
    ctx.font = '700 28px Inter, system-ui, sans-serif';
    ctx.fillText(s.sub, 224, 152);

    ctx.fillStyle = '#e8f6ff';
    for (const ax of [260, 480, 700, 900]) {
      ctx.beginPath();
      ctx.moveTo(ax, 222);
      ctx.lineTo(ax - 18, 194);
      ctx.lineTo(ax - 7, 194);
      ctx.lineTo(ax - 7, 174);
      ctx.lineTo(ax + 7, 174);
      ctx.lineTo(ax + 7, 194);
      ctx.lineTo(ax + 18, 194);
      ctx.closePath();
      ctx.fill();
    }

    const tex = new THREE.CanvasTexture(c);
    tex.colorSpace = THREE.SRGBColorSpace;
    tex.flipY = false;
    tex.needsUpdate = true;
    return tex;
  });
}

function createVariedPylonBillboardTextures(): THREE.CanvasTexture[] {
  const designs = [
    { bg: '#06111e', border: '#00ecff', accent: '#ff2288', jp: ['深', '夜', '高', '速'], tag: 'NIGHTLINE 04', stripe: '#b8ff2c' },
    { bg: '#0e1108', border: '#b8ff2c', accent: '#ff2288', jp: ['不', '羁', '街', '区'], tag: 'UNBOUND SPEC', stripe: '#b8ff2c' },
    { bg: '#180910', border: '#ff9618', accent: '#ff1f58', jp: ['湾', '岸', '改', '装'], tag: 'APEX TUNING', stripe: '#ff9618' },
    { bg: '#10081c', border: '#d838ff', accent: '#00f0ff', jp: ['電', '脳', '車', '庫'], tag: 'GARAGE 09', stripe: '#00f0ff' },
    { bg: '#180614', border: '#ff2288', accent: '#f4fbff', jp: ['速', '度', '超', '過'], tag: 'OVERDRIVE GT', stripe: '#ff2288' },
    { bg: '#05151a', border: '#00f0c8', accent: '#ffb224', jp: ['高', '架', '本', '線'], tag: 'SECTOR 07', stripe: '#00f0c8' },
  ];

  return designs.map((d, idx) => {
    const c = document.createElement('canvas');
    c.width = 256;
    c.height = 512;
    const ctx = c.getContext('2d')!;

    ctx.fillStyle = d.bg;
    ctx.fillRect(0, 0, 256, 512);

    ctx.strokeStyle = 'rgba(255,255,255,0.06)';
    ctx.lineWidth = 1;
    for (let x = 0; x < 256; x += 24) {
      ctx.beginPath();
      ctx.moveTo(x, 0);
      ctx.lineTo(x, 512);
      ctx.stroke();
    }
    for (let y = 0; y < 512; y += 24) {
      ctx.beginPath();
      ctx.moveTo(0, y);
      ctx.lineTo(256, y);
      ctx.stroke();
    }

    ctx.save();
    ctx.beginPath();
    ctx.rect(14, 14, 228, 34);
    ctx.rect(14, 464, 228, 34);
    ctx.clip();
    ctx.fillStyle = d.stripe;
    for (let x = -40; x < 300; x += 26) {
      ctx.beginPath();
      ctx.moveTo(x, 0);
      ctx.lineTo(x + 14, 0);
      ctx.lineTo(x - 16, 520);
      ctx.lineTo(x - 30, 520);
      ctx.closePath();
      ctx.fill();
    }
    ctx.restore();

    ctx.strokeStyle = d.border;
    ctx.lineWidth = 8;
    ctx.strokeRect(10, 10, 236, 492);

    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.font = '900 72px "Hiragino Sans", "PingFang SC", sans-serif';
    d.jp.forEach((ch, ci) => {
      const y = 116 + ci * 72;
      ctx.fillStyle = ci % 2 === 0 ? d.border : d.accent;
      ctx.fillText(ch, 128, y);
    });

    ctx.fillStyle = d.accent;
    ctx.fillRect(28, 404, 200, 40);
    ctx.fillStyle = '#06080f';
    ctx.font = '900 22px Inter, system-ui, sans-serif';
    ctx.fillText(d.tag, 128, 425);

    ctx.fillStyle = d.border;
    ctx.font = '700 14px monospace';
    ctx.fillText(`// NODE 0${idx + 1}`, 128, 66);

    const tex = new THREE.CanvasTexture(c);
    tex.colorSpace = THREE.SRGBColorSpace;
    tex.needsUpdate = true;
    return tex;
  });
}

function createDistantSkylineRing(): THREE.Mesh {
  const w = 2048;
  const h = 512;
  const c = document.createElement('canvas');
  c.width = w;
  c.height = h;
  const ctx = c.getContext('2d')!;
  ctx.clearRect(0, 0, w, h);

  const haze = ctx.createLinearGradient(0, h, 0, 0);
  haze.addColorStop(0, 'rgba(14, 42, 72, 0.78)');
  haze.addColorStop(0.28, 'rgba(26, 22, 54, 0.42)');
  haze.addColorStop(0.62, 'rgba(7, 14, 28, 0.12)');
  haze.addColorStop(1, 'rgba(0, 0, 0, 0.0)');
  ctx.fillStyle = haze;
  ctx.fillRect(0, 0, w, h);

  let seed = 42;
  const rand = () => {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    return seed / 4294967296;
  };

  const drawLayer = (count: number, minH: number, maxH: number, fill: string, winAlpha: number) => {
    for (let i = 0; i < count; i++) {
      const bw = 22 + rand() * 58;
      const bh = minH + rand() * (maxH - minH);
      const bx = (i / count) * w + (rand() - 0.5) * 28;
      const by = h - bh;
      ctx.fillStyle = fill;
      ctx.fillRect(bx, by, bw, bh);
      if (rand() > 0.55) ctx.fillRect(bx + bw * 0.2, by - 18 - rand() * 30, bw * 0.6, 36);
      if (rand() > 0.78) {
        ctx.fillRect(bx + bw * 0.46, by - 55, 3, 55);
        ctx.fillStyle = 'rgba(255, 32, 68, 0.9)';
        ctx.fillRect(bx + bw * 0.45, by - 58, 5, 5);
      }
      for (let wy = by + 10; wy < h - 14; wy += 9) {
        if (rand() < 0.28) continue;
        for (let wx = bx + 4; wx < bx + bw - 6; wx += 7) {
          if (rand() < 0.64) continue;
          const pick = rand();
          if (pick < 0.52) ctx.fillStyle = `rgba(170, 220, 255, ${winAlpha})`;
          else if (pick < 0.80) ctx.fillStyle = `rgba(255, 198, 122, ${winAlpha * 0.9})`;
          else if (pick < 0.92) ctx.fillStyle = `rgba(0, 235, 255, ${winAlpha * 1.05})`;
          else ctx.fillStyle = `rgba(255, 36, 136, ${winAlpha * 1.05})`;
          ctx.fillRect(wx, wy, 3.5, 4.5);
        }
      }
    }
  };

  drawLayer(72, 135, 390, '#060c18', 0.36);
  drawLayer(56, 85, 265, '#091222', 0.58);

  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.wrapS = THREE.RepeatWrapping;
  tex.repeat.set(2, 1);

  const geo = new THREE.CylinderGeometry(350, 350, 145, 64, 1, true);
  const mat = new THREE.MeshBasicMaterial({
    map: tex,
    side: THREE.BackSide,
    transparent: true,
    depthWrite: false,
    fog: false,
  });
  const mesh = new THREE.Mesh(geo, mat);
  mesh.position.y = 62;
  return mesh;
}

interface NeonPaletteTheme {
  primary: THREE.MeshStandardMaterial;
  secondary: THREE.MeshStandardMaterial;
  tertiary: THREE.MeshStandardMaterial;
}

function makeNeonMat(hex: number, intensity: number): THREE.MeshStandardMaterial {
  return new THREE.MeshStandardMaterial({
    color: hex,
    emissive: hex,
    emissiveIntensity: intensity,
    roughness: 0.15,
    toneMapped: false,
  });
}

function findPrefab(scene: THREE.Object3D, expectedName: string): THREE.Object3D | null {
  const exact = scene.getObjectByName(expectedName);
  if (exact) return exact;
  const target = expectedName.toLowerCase();
  let found: THREE.Object3D | null = null;
  scene.traverse((obj) => {
    if (!found && obj.name && obj.name.toLowerCase().startsWith(target)) found = obj;
  });
  return found;
}

interface PrefabMeshPart {
  geometry: THREE.BufferGeometry;
  localMatrix: THREE.Matrix4;
  origMaterialName: string;
}

function extractPrefabParts(prefab: THREE.Object3D, hideNeonPanels = false): PrefabMeshPart[] {
  const clone = prefab.clone(true);
  clone.position.set(0, 0, 0);
  clone.rotation.set(0, 0, 0);
  clone.scale.set(1, 1, 1);
  clone.updateMatrixWorld(true);

  const parts: PrefabMeshPart[] = [];
  clone.traverse((child) => {
    if (!(child instanceof THREE.Mesh)) return;
    if (Array.isArray(child.material)) {
      // Split or pick primary material if multi-material
      const matName = (child.material[0]?.name || '').toLowerCase();
      parts.push({
        geometry: child.geometry,
        localMatrix: child.matrixWorld.clone(),
        origMaterialName: matName,
      });
    } else if (child.material) {
      const matName = (child.material.name || '').toLowerCase();
      if (hideNeonPanels && (matName.includes('neon_magenta') || matName.includes('neon_amber') || matName.includes('neon_cyan'))) {
        return;
      }
      parts.push({
        geometry: child.geometry,
        localMatrix: child.matrixWorld.clone(),
        origMaterialName: matName,
      });
    }
  });
  return parts;
}

function addInstancedPrefabGroup(
  parent: THREE.Group,
  parts: PrefabMeshPart[],
  transforms: THREE.Matrix4[],
  resolveMat: (origName: string) => THREE.Material,
) {
  if (transforms.length === 0 || parts.length === 0) return;
  const combined = new THREE.Matrix4();
  for (const part of parts) {
    const mat = resolveMat(part.origMaterialName);
    const inst = new THREE.InstancedMesh(part.geometry, mat, transforms.length);
    for (let i = 0; i < transforms.length; i++) {
      combined.multiplyMatrices(transforms[i], part.localMatrix);
      inst.setMatrixAt(i, combined);
    }
    inst.instanceMatrix.needsUpdate = true;
    inst.frustumCulled = false;
    parent.add(inst);
  }
}

export async function buildKitbashCity(
  loader: GLTFLoader,
  track: ClosedCircuitTrack,
): Promise<CitySceneryRig> {
  const group = new THREE.Group();
  group.name = 'KitbashCityCircuit';

  const skylineRing = createDistantSkylineRing();
  group.add(skylineRing);

  const gltf = await loader.loadAsync('./assets/models/city_kitbash.glb');

  const winCoolMat = createTriplanarWindowMaterial(-0.45, false);
  const winWarmMat = createTriplanarWindowMaterial(0.55, false);
  const storefrontMat = createTriplanarWindowMaterial(0.35, true);

  const glassTowerMat = new THREE.MeshPhysicalMaterial({
    color: 0x060f1e,
    metalness: 0.86,
    roughness: 0.14,
    clearcoat: 0.9,
    clearcoatRoughness: 0.08,
    envMapIntensity: 1.25,
  });
  const darkSteelMat = new THREE.MeshStandardMaterial({
    color: 0x171f2e,
    metalness: 0.80,
    roughness: 0.34,
    envMapIntensity: 1.3,
  });
  const brushedSteelMat = new THREE.MeshStandardMaterial({
    color: 0x2c3648,
    metalness: 0.86,
    roughness: 0.28,
    envMapIntensity: 1.4,
  });
  const concreteDarkMat = new THREE.MeshStandardMaterial({
    color: 0x131823,
    metalness: 0.16,
    roughness: 0.72,
    envMapIntensity: 0.8,
  });
  const lampEmissiveMat = makeNeonMat(0xd4ecff, 3.0);
  const beaconRedMat = makeNeonMat(0xff102c, 3.2);

  const neonThemes: NeonPaletteTheme[] = [
    { primary: makeNeonMat(0x00dcff, 2.35), secondary: makeNeonMat(0xff1884, 2.45), tertiary: makeNeonMat(0xff9614, 2.15) },
    { primary: makeNeonMat(0xb8ff2c, 2.15), secondary: makeNeonMat(0xa028ff, 2.35), tertiary: makeNeonMat(0x00e0ff, 2.25) },
    { primary: makeNeonMat(0xff8c18, 2.20), secondary: makeNeonMat(0x00d8c8, 2.25), tertiary: makeNeonMat(0xff2266, 2.30) },
    { primary: makeNeonMat(0x3898ff, 2.30), secondary: makeNeonMat(0xff2088, 2.40), tertiary: makeNeonMat(0xb8ff2c, 2.10) },
  ];

  const resolveThemedMat = (origName: string, theme: NeonPaletteTheme, isTower: boolean, gantrySignTex?: THREE.CanvasTexture): THREE.Material => {
    const n = origName.toLowerCase();
    if (n.includes('sign_gantry')) {
      if (gantrySignTex) {
        return new THREE.MeshStandardMaterial({
          map: gantrySignTex,
          emissive: new THREE.Color(0xffffff),
          emissiveMap: gantrySignTex,
          emissiveIntensity: 1.32,
          roughness: 0.22,
          metalness: 0.1,
          side: THREE.DoubleSide,
          toneMapped: false,
        });
      }
      return darkSteelMat;
    }
    if (n.includes('neon_cyan')) return theme.primary;
    if (n.includes('neon_magenta')) return theme.secondary;
    if (n.includes('neon_amber')) return theme.tertiary;
    if (n.includes('beacon')) return beaconRedMat;
    if (n.includes('lamp')) return isTower ? storefrontMat : lampEmissiveMat;
    if (n.includes('window_warm')) return winWarmMat;
    if (n.includes('window_cool') || n.includes('window')) return winCoolMat;
    if (n.includes('glass')) return glassTowerMat;
    if (n.includes('steel_brushed')) return brushedSteelMat;
    if (n.includes('steel')) return darkSteelMat;
    if (n.includes('concrete')) return concreteDarkMat;
    return concreteDarkMat;
  };

  const prefabs = {
    towerGlass: findPrefab(gltf.scene, 'Tower_Glass_A'),
    towerCyber: findPrefab(gltf.scene, 'Tower_Cyber_B'),
    towerMidrise: findPrefab(gltf.scene, 'Tower_Midrise_C'),
    gantry: findPrefab(gltf.scene, 'Gantry_Truss'),
    lamp: findPrefab(gltf.scene, 'Streetlamp_Arc'),
    pylon: findPrefab(gltf.scene, 'Neon_Sign_Pylon'),
  };

  const measureHalfWidth = (obj: THREE.Object3D | null, fallback: number): number => {
    if (!obj) return fallback;
    const box = new THREE.Box3().setFromObject(obj);
    const size = new THREE.Vector3();
    box.getSize(size);
    return Math.max(size.x, size.z) * 0.5 || fallback;
  };

  const towerList = [prefabs.towerGlass, prefabs.towerCyber, prefabs.towerMidrise].filter(Boolean) as THREE.Object3D[];
  const towerParts = towerList.map((t) => extractPrefabParts(t, false));
  const towerHalfWidths = towerList.map((t) => measureHalfWidth(t, 10));

  let rng = 2026;
  const rand = () => {
    rng = (rng * 1664525 + 1013904223) >>> 0;
    return rng / 4294967296;
  };

  const dummy = new THREE.Object3D();
  const tmpPos = new THREE.Vector3();
  const tmpTan = new THREE.Vector3();
  const tmpRight = new THREE.Vector3();

  // Collect instanced tower transforms grouped by (towerIdx, themeIdx)
  const towerBuckets: THREE.Matrix4[][][] = towerList.map(() => neonThemes.map(() => []));

  if (towerList.length > 0) {
    // 1. Front-row skyscraper canyon along both sides of closed track
    for (const side of [-1, 1]) {
      let s = 12;
      let idx = 0;
      while (s < track.totalLength - 12) {
        const smp = track.sampleAtS(s, tmpPos, tmpTan, tmpRight);
        const tIdx = (idx + (side > 0 ? 1 : 0)) % towerList.length;
        const halfW = towerHalfWidths[tIdx];
        const themeIdx = (idx + (side > 0 ? 2 : 0)) % neonThemes.length;

        const sx = 0.90 + rand() * 0.24;
        const sy = 0.85 + rand() * 0.48;
        const sz = 0.90 + rand() * 0.24;

        const latOffset = 17.4 + halfW * sx + rand() * 4.2;
        const wx = smp.pos.x + tmpRight.x * side * latOffset;
        const wz = smp.pos.z + tmpRight.z * side * latOffset;

        // Guarantee building never clips any other segment of the closed circuit!
        const minClearance = ROAD_HALF_WIDTH + halfW * Math.max(sx, sz) + 4.8;
        if (track.distanceToTrack(wx, wz) >= minClearance) {
          dummy.position.set(wx, 0, wz);
          dummy.rotation.set(0, smp.heading + (side < 0 ? Math.PI * 0.5 : -Math.PI * 0.5), 0);
          dummy.scale.set(sx, sy, sz);
          dummy.updateMatrix();
          towerBuckets[tIdx][themeIdx].push(dummy.matrix.clone());
        }

        s += 26.0 + rand() * 9.0;
        idx++;
      }
    }

    // 2. Second-row skyline towers for deep urban canyon
    for (const side of [-1, 1]) {
      let s = 22;
      let idx = 0;
      while (s < track.totalLength - 18) {
        const smp = track.sampleAtS(s, tmpPos, tmpTan, tmpRight);
        const tIdx = idx % Math.min(2, towerList.length);
        const halfW = towerHalfWidths[tIdx];
        const themeIdx = (idx + 1) % neonThemes.length;

        const sx = 1.12 + rand() * 0.34;
        const sy = 1.25 + rand() * 0.62;
        const latOffset = 48.0 + rand() * 18.0;
        const wx = smp.pos.x + tmpRight.x * side * latOffset;
        const wz = smp.pos.z + tmpRight.z * side * latOffset;

        const minClearance = ROAD_HALF_WIDTH + halfW * sx + 5.5;
        if (track.distanceToTrack(wx, wz) >= minClearance) {
          dummy.position.set(wx, 0, wz);
          dummy.rotation.set(0, smp.heading + Math.floor(rand() * 4) * (Math.PI * 0.5), 0);
          dummy.scale.set(sx, sy, sx);
          dummy.updateMatrix();
          towerBuckets[tIdx][themeIdx].push(dummy.matrix.clone());
        }

        s += 38.0 + rand() * 12.0;
        idx++;
      }
    }

    for (let tIdx = 0; tIdx < towerList.length; tIdx++) {
      for (let th = 0; th < neonThemes.length; th++) {
        addInstancedPrefabGroup(
          group,
          towerParts[tIdx],
          towerBuckets[tIdx][th],
          (orig) => resolveThemedMat(orig, neonThemes[th], true),
        );
      }
    }
  }

  // 3. Varied Overhead Expressway Gantries (avoiding Start/Finish at 0 & checkpoints at 0.25, 0.50, 0.75)
  const gantryTextures = createGantrySignTextures();
  if (prefabs.gantry) {
    const gantryFracs = [0.09, 0.34, 0.59, 0.80];
    gantryFracs.forEach((frac, gi) => {
      const smp = track.sampleAtS(track.totalLength * frac);
      const g = prefabs.gantry!.clone(true);
      const signTex = gantryTextures[gi % gantryTextures.length];
      g.traverse((child) => {
        if (child instanceof THREE.Mesh) {
          if (Array.isArray(child.material)) {
            child.material = child.material.map((m) => resolveThemedMat(m.name || '', neonThemes[gi % neonThemes.length], false, signTex));
          } else if (child.material) {
            child.material = resolveThemedMat(child.material.name || '', neonThemes[gi % neonThemes.length], false, signTex);
          }
        }
      });
      g.position.copy(smp.pos);
      g.rotation.set(0, smp.heading, 0);
      group.add(g);
    });
  }

  // 4. Neon Light Tunnel / Illuminated Expressway Arch Ribs on the final sprint sweep!
  {
    const { startS, endS } = track.tunnelRange;
    const ribSpacing = 12.0;
    const ribCount = Math.floor((endS - startS) / ribSpacing) + 1;
    const archWidth = ROAD_HALF_WIDTH * 2 + 2.4;
    const archHeight = 7.4;

    const frameMat = darkSteelMat;
    const cyanRibMat = makeNeonMat(0x00f0ff, 2.5);
    const magRibMat = makeNeonMat(0xff2288, 2.5);

    const postGeo = new THREE.BoxGeometry(0.42, archHeight, 0.55);
    const topGeo = new THREE.BoxGeometry(archWidth, 0.45, 0.55);
    const neonTopGeo = new THREE.BoxGeometry(archWidth - 1.2, 0.16, 0.22);
    const neonSideGeo = new THREE.BoxGeometry(0.16, archHeight - 0.8, 0.22);

    const topInst = new THREE.InstancedMesh(topGeo, frameMat, ribCount);
    const postInst = new THREE.InstancedMesh(postGeo, frameMat, ribCount * 2);
    const cyanTopInst = new THREE.InstancedMesh(neonTopGeo, cyanRibMat, Math.ceil(ribCount / 2));
    const magTopInst = new THREE.InstancedMesh(neonTopGeo, magRibMat, Math.ceil(ribCount / 2));
    const sideGlowInst = new THREE.InstancedMesh(neonSideGeo, cyanRibMat, ribCount * 2);

    let cIdx = 0;
    let mIdx = 0;
    for (let i = 0; i < ribCount; i++) {
      const s = startS + i * ribSpacing;
      const smp = track.sampleAtS(s, tmpPos, tmpTan, tmpRight);

      dummy.position.set(smp.pos.x, archHeight, smp.pos.z);
      dummy.rotation.set(0, smp.heading, 0);
      dummy.scale.set(1, 1, 1);
      dummy.updateMatrix();
      topInst.setMatrixAt(i, dummy.matrix);

      dummy.position.set(smp.pos.x, archHeight - 0.26, smp.pos.z);
      dummy.updateMatrix();
      if (i % 2 === 0 && cIdx < cyanTopInst.count) cyanTopInst.setMatrixAt(cIdx++, dummy.matrix);
      else if (mIdx < magTopInst.count) magTopInst.setMatrixAt(mIdx++, dummy.matrix);

      for (let si = 0; si < 2; si++) {
        const side = si === 0 ? -1 : 1;
        dummy.position.copy(smp.pos).addScaledVector(tmpRight, side * (ROAD_HALF_WIDTH + 0.9));
        dummy.position.y = archHeight * 0.5;
        dummy.updateMatrix();
        postInst.setMatrixAt(i * 2 + si, dummy.matrix);

        dummy.position.copy(smp.pos).addScaledVector(tmpRight, side * (ROAD_HALF_WIDTH + 0.68));
        dummy.position.y = archHeight * 0.5;
        dummy.updateMatrix();
        sideGlowInst.setMatrixAt(i * 2 + si, dummy.matrix);
      }
    }
    cyanTopInst.count = cIdx;
    magTopInst.count = mIdx;
    [topInst, postInst, cyanTopInst, magTopInst, sideGlowInst].forEach((inst) => {
      inst.instanceMatrix.needsUpdate = true;
      inst.frustumCulled = false;
      group.add(inst);
    });
  }

  // 5. Arched Streetlamps + Mist Halo Sprites along Closed Track (InstancedMesh!)
  const coolHaloTex = makeHaloTexture('rgba(225,245,255,0.92)', 'rgba(55,175,255,0.34)');
  const magHaloTex = makeHaloTexture('rgba(255,215,238,0.88)', 'rgba(255,36,142,0.30)');
  const coolHaloMat = new THREE.SpriteMaterial({
    map: coolHaloTex,
    transparent: true,
    blending: THREE.AdditiveBlending,
    depthWrite: false,
    opacity: 0.40,
  });
  const magHaloMat = new THREE.SpriteMaterial({
    map: magHaloTex,
    transparent: true,
    blending: THREE.AdditiveBlending,
    depthWrite: false,
    opacity: 0.32,
  });

  if (prefabs.lamp) {
    const lampParts = extractPrefabParts(prefabs.lamp, false);
    const lampBox = new THREE.Box3().setFromObject(prefabs.lamp);
    const lampCenter = new THREE.Vector3();
    lampBox.getCenter(lampCenter);
    const lampTopY = Math.max(7.2, lampBox.max.y - 0.5);
    const armFacesPosX = lampCenter.x >= 0;

    const lampMatrices: THREE.Matrix4[] = [];
    const lampCount = Math.floor(track.totalLength / LAMP_SPACING);
    for (let i = 0; i < lampCount; i++) {
      const s = i * LAMP_SPACING;
      const smp = track.sampleAtS(s, tmpPos, tmpTan, tmpRight);
      const isMag = i % 2 === 1;

      for (const side of [-1, 1]) {
        const lx = smp.pos.x + tmpRight.x * side * 12.25;
        const lz = smp.pos.z + tmpRight.z * side * 12.25;
        const inwardYaw = side < 0 ? (armFacesPosX ? 0 : Math.PI) : (armFacesPosX ? Math.PI : 0);

        dummy.position.set(lx, 0, lz);
        dummy.rotation.set(0, smp.heading + inwardYaw, 0);
        dummy.scale.set(1, 1, 1);
        dummy.updateMatrix();
        lampMatrices.push(dummy.matrix.clone());

        const sp = new THREE.Sprite(isMag ? magHaloMat : coolHaloMat);
        sp.position.set(
          smp.pos.x + tmpRight.x * side * 8.45,
          lampTopY - 0.15,
          smp.pos.z + tmpRight.z * side * 8.45,
        );
        sp.scale.set(3.8, 3.8, 1);
        group.add(sp);
      }
    }

    addInstancedPrefabGroup(group, lampParts, lampMatrices, (orig) => resolveThemedMat(orig, neonThemes[0], false));
  }

  // 6. Varied Roadside Neon Sign Pylons (Instanced pylon bodies + 6 distinct billboard InstancedMeshes!)
  const billboardTextures = createVariedPylonBillboardTextures();
  const billboardGeo = new THREE.BoxGeometry(2.15, 4.85, 0.56);
  const billboardMaterials = billboardTextures.map((tex) => [
    darkSteelMat,
    darkSteelMat,
    darkSteelMat,
    darkSteelMat,
    new THREE.MeshStandardMaterial({
      map: tex,
      emissive: new THREE.Color(0xffffff),
      emissiveMap: tex,
      emissiveIntensity: 1.35,
      roughness: 0.20,
      metalness: 0.12,
      toneMapped: false,
    }),
    new THREE.MeshStandardMaterial({
      map: tex,
      emissive: new THREE.Color(0xffffff),
      emissiveMap: tex,
      emissiveIntensity: 1.35,
      roughness: 0.20,
      metalness: 0.12,
      toneMapped: false,
    }),
  ]);

  if (prefabs.pylon) {
    const pylonParts = extractPrefabParts(prefabs.pylon, true);
    const pylonMatrices: THREE.Matrix4[] = [];
    const boardBuckets: THREE.Matrix4[][] = billboardMaterials.map(() => []);
    const pylonSpacing = 52;
    let pIdx = 0;

    for (let s = 26; s < track.totalLength - 26; s += pylonSpacing) {
      for (const side of [-1, 1]) {
        const ps = track.wrapS(s + (side > 0 ? 22 : 0));
        const smp = track.sampleAtS(ps, tmpPos, tmpTan, tmpRight);
        const px = smp.pos.x + tmpRight.x * side * 13.85;
        const pz = smp.pos.z + tmpRight.z * side * 13.85;

        if (track.distanceToTrack(px, pz) < ROAD_HALF_WIDTH + 1.8) continue;

        const scale = 0.94 + (pIdx % 3) * 0.10;
        const rotY = smp.heading + (side < 0 ? 0.34 : -0.34 + Math.PI);

        dummy.position.set(px, 0, pz);
        dummy.rotation.set(0, rotY, 0);
        dummy.scale.setScalar(scale);
        dummy.updateMatrix();
        const pylonMat = dummy.matrix.clone();
        pylonMatrices.push(pylonMat);

        const boardLocal = new THREE.Matrix4().makeTranslation(0.85, 4.95, 0);
        boardBuckets[pIdx % billboardMaterials.length].push(new THREE.Matrix4().multiplyMatrices(pylonMat, boardLocal));
        pIdx++;
      }
    }

    addInstancedPrefabGroup(group, pylonParts, pylonMatrices, (orig) => resolveThemedMat(orig, neonThemes[0], false));
    boardBuckets.forEach((mats, bi) => {
      if (mats.length === 0) return;
      const inst = new THREE.InstancedMesh(billboardGeo, billboardMaterials[bi], mats.length);
      mats.forEach((m, i) => inst.setMatrixAt(i, m));
      inst.instanceMatrix.needsUpdate = true;
      inst.frustumCulled = false;
      group.add(inst);
    });
  }

  // 7. Distant Elevated Skyway Ambient Traffic Streaks (high above track so never confused with AI opponents!)
  const trafficGroup = new THREE.Group();
  trafficGroup.name = 'DistantTrafficLights';
  const redTrafficTex = makeHaloTexture('rgba(255,40,70,0.92)', 'rgba(255,15,40,0.32)');
  const amberTrafficTex = makeHaloTexture('rgba(255,235,190,0.90)', 'rgba(255,175,90,0.30)');
  const redTrafficMat = new THREE.SpriteMaterial({ map: redTrafficTex, transparent: true, blending: THREE.AdditiveBlending, depthWrite: false, opacity: 0.72 });
  const warmTrafficMat = new THREE.SpriteMaterial({ map: amberTrafficTex, transparent: true, blending: THREE.AdditiveBlending, depthWrite: false, opacity: 0.62 });

  interface SkywayCar { sOff: number; lat: number; height: number; speed: number; sprites: THREE.Sprite[] }
  const skywayCars: SkywayCar[] = [
    { sOff: 95, lat: 36, height: 14.5, speed: 24, sprites: [] },
    { sOff: 165, lat: -38, height: 16.0, speed: -26, sprites: [] },
    { sOff: 230, lat: 40, height: 15.0, speed: 22, sprites: [] },
    { sOff: 310, lat: -35, height: 14.2, speed: -25, sprites: [] },
  ];
  for (const tc of skywayCars) {
    const mat = tc.speed < 0 ? warmTrafficMat : redTrafficMat;
    for (const sideOff of [-0.72, 0.72]) {
      const sp = new THREE.Sprite(mat);
      sp.scale.set(1.05, 0.62, 1);
      sp.userData.sideOff = sideOff;
      trafficGroup.add(sp);
      tc.sprites.push(sp);
    }
  }
  group.add(trafficGroup);

  // 8. Moving Boulevard Accent Lights following player around the closed loop
  const movingNeonCyan = new THREE.PointLight(0x00e0ff, 8.5, 38, 1.5);
  const movingNeonMag = new THREE.PointLight(0xff2288, 4.2, 34, 1.7);
  const movingLampWarm = new THREE.PointLight(0xffd296, 7.0, 34, 1.5);
  group.add(movingNeonCyan, movingNeonMag, movingLampWarm);

  const lPos = new THREE.Vector3();
  const lTan = new THREE.Vector3();
  const lRight = new THREE.Vector3();

  const update = (time: number, carPos: THREE.Vector3, playerS: number) => {
    skylineRing.position.x = carPos.x;
    skylineRing.position.z = carPos.z;

    const sA = track.wrapS(playerS + 18);
    const sB = track.wrapS(playerS + 42);
    const sC = track.wrapS(playerS - 14);

    const smpA = track.sampleAtS(sA, lPos, lTan, lRight);
    movingNeonCyan.position.set(smpA.pos.x - lRight.x * 10.5, 8.2, smpA.pos.z - lRight.z * 10.5);

    const smpB = track.sampleAtS(sB, lPos, lTan, lRight);
    movingNeonMag.position.set(smpB.pos.x + lRight.x * 11.2, 8.6, smpB.pos.z + lRight.z * 11.2);

    const smpC = track.sampleAtS(sC, lPos, lTan, lRight);
    movingLampWarm.position.set(smpC.pos.x + lRight.x * 8.5, 9.6, smpC.pos.z + lRight.z * 8.5);

    for (const tc of skywayCars) {
      const s = track.wrapS(playerS + tc.sOff + Math.sin(time * 0.4 + tc.sOff) * 8);
      const smp = track.sampleAtS(s, lPos, lTan, lRight);
      for (const sp of tc.sprites) {
        const lat = tc.lat + (sp.userData.sideOff as number);
        sp.position.set(smp.pos.x + lRight.x * lat, tc.height, smp.pos.z + lRight.z * lat);
      }
    }
  };

  return { group, update };
}
