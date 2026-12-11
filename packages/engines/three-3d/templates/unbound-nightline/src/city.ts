import * as THREE from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { getRoadCenterX, getRoadHeading, LAMP_SPACING, TRACK_PERIOD } from './road';

export interface CitySceneryRig {
  group: THREE.Group;
  update: (time: number, carPos: THREE.Vector3) => void;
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

/**
 * World-Space Triplanar Architectural Dark-Glass & Lit-Interior Office Window Material.
 * Works cleanly even when GLB building facades have no UVs!
 * 62% unlit dark mirror glass reflecting night HDRI + 38% varied warm/cool lit offices with mullions & blinds.
 */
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
        vArchWorldPos = (modelMatrix * vec4(transformed, 1.0)).xyz;
        vArchWorldNor = normalize(mat3(modelMatrix) * objectNormal);`,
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

        // Crisp dark aluminum structural mullions & floor spandrel bands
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

        // ~38% lit rooms, ~62% unlit dark reflective midnight mirror glass!
        float litThresh = mix(0.61, 0.48, uStorefront);
        float isLit = smoothstep(litThresh, litThresh + 0.03, roomRnd);

        // Realistic office interior ceiling-to-floor falloff + Venetian blind micro-slats + desk silhouette
        float ceilingGrad = mix(0.32, 1.15, smoothstep(0.16, 0.88, winUv.y));
        float blinds = mix(1.0, 0.45 + 0.55 * step(0.38, fract(winUv.y * 14.0)), step(0.45, blindRnd) * smoothstep(0.42, 0.88, winUv.y));
        float furniture = mix(0.38, 1.0, smoothstep(0.18, 0.36, winUv.y + 0.08 * sin(winUv.x * 9.0 + roomRnd * 12.0)));

        // Rich varied warm tungsten / cool office fluorescent / subtle cyan-amber palette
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
  mat.customProgramCacheKey = () => `triplanar-win-${biasWarm.toFixed(2)}-${isStorefront ? 1 : 0}`;
  return mat;
}

/**
 * Generates 4 distinct crisp high-res expressway gantry signboards (1024x256) so gantries NEVER clone-stamp!
 */
function createGantrySignTextures(): THREE.CanvasTexture[] {
  const specs = [
    { badge: 'HWY 04', badgeBg: '#00e5ff', badgeFg: '#050811', top: 'APEX NIGHTLINE // SECTOR 04', sub: 'BAYSIDE EXPRESSWAY   •   EXIT 09', accent: '#b8ff2c' },
    { badge: 'M-08', badgeBg: '#ff2288', badgeFg: '#ffffff', top: 'MIDNIGHT LOOP // HARBOR', sub: 'DOWNTOWN TUNNEL   •   2.4 KM', accent: '#00e8ff' },
    { badge: 'S-14', badgeBg: '#b8ff2c', badgeFg: '#050811', top: 'LAKESHORE EXPWY // NORTH', sub: 'INDUSTRIAL DOCKS   •   EXIT 14', accent: '#ff2288' },
    { badge: 'W-01', badgeBg: '#ff9d1c', badgeFg: '#050811', top: 'WANGAN CROSSING // WEST', sub: 'SKYLINE TOLLWAY   •   EXPRESS LANES', accent: '#00e8ff' },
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
    tex.flipY = false; // Match glTF 2.0 UV convention on Gantry_Truss signboard!
    tex.needsUpdate = true;
    return tex;
  });
}

/**
 * Generates 6 totally distinct backlit vertical Japanese/Cyber/Motorsport roadside neon billboard textures
 * to break up repetitive VVV clone-army signage!
 */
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

export async function buildKitbashCity(loader: GLTFLoader): Promise<CitySceneryRig> {
  const group = new THREE.Group();
  group.name = 'KitbashCityBoulevard';

  const skylineRing = createDistantSkylineRing();
  group.add(skylineRing);

  const gltf = await loader.loadAsync('./assets/models/city_kitbash.glb');

  // Shared architectural PBR & World-Space Triplanar Window Shaders (kills blank pastel walls forever!)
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

  // 4 distinct neon colorway themes so adjacent skyscrapers NEVER look like identical clones!
  const neonThemes: NeonPaletteTheme[] = [
    { primary: makeNeonMat(0x00dcff, 2.35), secondary: makeNeonMat(0xff1884, 2.45), tertiary: makeNeonMat(0xff9614, 2.15) },
    { primary: makeNeonMat(0xb8ff2c, 2.15), secondary: makeNeonMat(0xa028ff, 2.35), tertiary: makeNeonMat(0x00e0ff, 2.25) },
    { primary: makeNeonMat(0xff8c18, 2.20), secondary: makeNeonMat(0x00d8c8, 2.25), tertiary: makeNeonMat(0xff2266, 2.30) },
    { primary: makeNeonMat(0x3898ff, 2.30), secondary: makeNeonMat(0xff2088, 2.40), tertiary: makeNeonMat(0xb8ff2c, 2.10) },
  ];

  const applyMaterials = (
    obj: THREE.Object3D,
    theme: NeonPaletteTheme,
    isTower: boolean,
    gantrySignTex?: THREE.CanvasTexture,
  ) => {
    const swap = (m: THREE.Material): THREE.Material => {
      const n = (m.name || '').toLowerCase();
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
        const cl = (m as THREE.MeshStandardMaterial).clone();
        cl.emissiveIntensity = 1.28;
        cl.toneMapped = false;
        return cl;
      }
      if (n.includes('neon_cyan')) return theme.primary;
      if (n.includes('neon_magenta')) return theme.secondary;
      if (n.includes('neon_amber')) return theme.tertiary;
      if (n.includes('beacon')) return beaconRedMat;
      // On Tower_Midrise_C, mat_lamp_emissive is the street-level storefront wall -> dark reflective storefront glass!
      if (n.includes('lamp')) return isTower ? storefrontMat : lampEmissiveMat;
      if (n.includes('window_warm')) return winWarmMat;
      if (n.includes('window_cool') || n.includes('window')) return winCoolMat;
      if (n.includes('glass')) return glassTowerMat;
      if (n.includes('steel_brushed')) return brushedSteelMat;
      if (n.includes('steel')) return darkSteelMat;
      if (n.includes('concrete')) return concreteDarkMat;
      return concreteDarkMat;
    };

    obj.traverse((child) => {
      if (child instanceof THREE.Mesh) {
        if (Array.isArray(child.material)) child.material = child.material.map(swap);
        else if (child.material) child.material = swap(child.material);
      }
    });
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
  const towerHalfWidths = towerList.map((t) => measureHalfWidth(t, 10));

  const cloneCentered = (prefab: THREE.Object3D): THREE.Object3D => {
    const c = prefab.clone(true);
    c.position.set(0, 0, 0);
    c.rotation.set(0, 0, 0);
    c.scale.set(1, 1, 1);
    return c;
  };

  const zStart = -TRACK_PERIOD * 1.25;
  const zEnd = TRACK_PERIOD * 0.6;

  let rng = 2026;
  const rand = () => {
    rng = (rng * 1664525 + 1013904223) >>> 0;
    return rng / 4294967296;
  };

  // === 1. Dense Front-Row Architectural Canyon (triplanar windows + 4 neon themes!) ===
  if (towerList.length > 0) {
    for (const side of [-1, 1]) {
      let z = zStart;
      let idx = 0;
      while (z < zEnd) {
        const tIdx = (idx + (side > 0 ? 1 : 0)) % towerList.length;
        const prefab = towerList[tIdx];
        const halfW = towerHalfWidths[tIdx];
        const clone = cloneCentered(prefab);
        applyMaterials(clone, neonThemes[(idx + (side > 0 ? 2 : 0)) % neonThemes.length], true);

        const sx = 0.92 + rand() * 0.26;
        const sy = 0.86 + rand() * 0.48;
        const sz = 0.92 + rand() * 0.24;
        clone.scale.set(sx, sy, sz);

        const cx = getRoadCenterX(z);
        const yaw = getRoadHeading(z);
        const latOffset = 16.6 + halfW * sx + rand() * 3.8;
        clone.position.set(cx + side * latOffset, 0, z);
        clone.rotation.y = yaw + (side < 0 ? Math.PI * 0.5 : -Math.PI * 0.5);
        group.add(clone);

        z += 23.0 + rand() * 8.5;
        idx++;
      }
    }

    // === 2. Second-Row Towering Skyline Depth ===
    for (const side of [-1, 1]) {
      let z = zStart + 14;
      let idx = 0;
      while (z < zEnd) {
        const tIdx = idx % Math.min(2, towerList.length);
        const prefab = towerList[tIdx];
        const clone = cloneCentered(prefab);
        applyMaterials(clone, neonThemes[(idx + 1) % neonThemes.length], true);

        const sx = 1.12 + rand() * 0.35;
        const sy = 1.28 + rand() * 0.65;
        clone.scale.set(sx, sy, sx);

        const cx = getRoadCenterX(z);
        const yaw = getRoadHeading(z);
        const latOffset = 46.0 + rand() * 18.0;
        clone.position.set(cx + side * latOffset, 0, z);
        clone.rotation.y = yaw + Math.floor(rand() * 4) * (Math.PI * 0.5);
        group.add(clone);

        z += 34.0 + rand() * 12.0;
        idx++;
      }
    }
  }

  // === 3. Varied Overhead Expressway Gantries (4 distinct signboards!) ===
  const gantryTextures = createGantrySignTextures();
  if (prefabs.gantry) {
    const gantrySpacing = 88;
    const firstGantryZ = -224 - Math.ceil((-224 - zStart) / gantrySpacing) * gantrySpacing;
    for (let z = firstGantryZ; z < zEnd; z += gantrySpacing) {
      const g = cloneCentered(prefabs.gantry);
      const distFromHero = Math.round((z - -224) / gantrySpacing);
      const signIdx = ((distFromHero % gantryTextures.length) + gantryTextures.length) % gantryTextures.length;
      applyMaterials(g, neonThemes[signIdx % neonThemes.length], false, gantryTextures[signIdx]);
      g.position.set(getRoadCenterX(z), 0, z);
      g.rotation.y = getRoadHeading(z);
      group.add(g);
    }
  }

  // === 4. Arched Highway Streetlamps + Volumetric Mist Halo Sprites ===
  const coolHaloTex = makeHaloTexture('rgba(225,245,255,0.92)', 'rgba(55,175,255,0.34)');
  const magHaloTex = makeHaloTexture('rgba(255,215,238,0.88)', 'rgba(255,36,142,0.30)');
  const coolHaloMat = new THREE.SpriteMaterial({
    map: coolHaloTex,
    transparent: true,
    blending: THREE.AdditiveBlending,
    depthWrite: false,
    opacity: 0.42,
  });
  const magHaloMat = new THREE.SpriteMaterial({
    map: magHaloTex,
    transparent: true,
    blending: THREE.AdditiveBlending,
    depthWrite: false,
    opacity: 0.34,
  });

  if (prefabs.lamp) {
    const lampBox = new THREE.Box3().setFromObject(prefabs.lamp);
    const lampCenter = new THREE.Vector3();
    lampBox.getCenter(lampCenter);
    const lampTopY = Math.max(7.2, lampBox.max.y - 0.5);
    const armFacesPosX = lampCenter.x >= 0;

    const firstLampZ = Math.floor(zStart / LAMP_SPACING) * LAMP_SPACING;
    for (let z = firstLampZ; z < zEnd; z += LAMP_SPACING) {
      const cx = getRoadCenterX(z);
      const yaw = getRoadHeading(z);
      const lampIdx = Math.round(z / LAMP_SPACING);
      const isMag = Math.abs(lampIdx) % 2 === 1;

      for (const side of [-1, 1]) {
        const lamp = cloneCentered(prefabs.lamp);
        applyMaterials(lamp, neonThemes[Math.abs(lampIdx) % neonThemes.length], false);
        lamp.position.set(cx + side * 12.25, 0, z);
        const inwardYaw = side < 0 ? (armFacesPosX ? 0 : Math.PI) : (armFacesPosX ? Math.PI : 0);
        lamp.rotation.y = yaw + inwardYaw;
        group.add(lamp);

        const sp = new THREE.Sprite(isMag ? magHaloMat : coolHaloMat);
        sp.position.set(cx + side * 8.45, lampTopY - 0.15, z);
        sp.scale.set(3.8, 3.8, 1);
        group.add(sp);
      }
    }
  }

  // === 5. Varied Roadside Cyber/Japanese Neon Sign Pylons (6 distinct backlit signs — ZERO VVV clones!) ===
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
    const pylonSpacing = 44;
    const firstPylonZ = -202 - Math.ceil((-202 - zStart) / pylonSpacing) * pylonSpacing;
    let pIdx = 0;
    for (let z = firstPylonZ; z < zEnd; z += pylonSpacing) {
      for (const side of [-1, 1]) {
        const zOff = side > 0 ? 18 : 0;
        const pz = z + zOff;
        const pcx = getRoadCenterX(pz);
        const pyaw = getRoadHeading(pz);

        const pylonHolder = new THREE.Group();
        const pylon = cloneCentered(prefabs.pylon);
        // Hide the repetitive inner VVV sign panel meshes BEFORE replacing materials so our 6 varied billboards sit proud & crisp!
        pylon.traverse((child) => {
          if (child instanceof THREE.Mesh && !Array.isArray(child.material) && child.material) {
            const mName = (child.material.name || '').toLowerCase();
            if (mName.includes('neon_magenta') || mName.includes('neon_amber') || mName.includes('neon_cyan')) {
              child.visible = false;
            }
          }
        });
        applyMaterials(pylon, neonThemes[pIdx % neonThemes.length], false);
        pylonHolder.add(pylon);

        const board = new THREE.Mesh(billboardGeo, billboardMaterials[pIdx % billboardMaterials.length]);
        board.position.set(0.85, 4.95, 0.0);
        pylonHolder.add(board);

        pylonHolder.position.set(pcx + side * 13.75, 0, pz);
        pylonHolder.rotation.y = pyaw + (side < 0 ? 0.34 : -0.34 + Math.PI);
        const scale = 0.94 + (pIdx % 3) * 0.10;
        pylonHolder.scale.setScalar(scale);
        group.add(pylonHolder);
        pIdx++;
      }
    }
  }

  // === 6. Distant Glowing Expressway Traffic Tail-Light & Headlight Streaks ===
  const trafficGroup = new THREE.Group();
  trafficGroup.name = 'DistantTrafficLights';
  const redTrafficTex = makeHaloTexture('rgba(255,40,70,0.95)', 'rgba(255,15,40,0.35)');
  const amberTrafficTex = makeHaloTexture('rgba(255,235,190,0.92)', 'rgba(255,175,90,0.32)');
  const redTrafficMat = new THREE.SpriteMaterial({ map: redTrafficTex, transparent: true, blending: THREE.AdditiveBlending, depthWrite: false, opacity: 0.85 });
  const warmTrafficMat = new THREE.SpriteMaterial({ map: amberTrafficTex, transparent: true, blending: THREE.AdditiveBlending, depthWrite: false, opacity: 0.72 });

  interface TrafficCar { zOffset: number; lane: number; speed: number; sprites: THREE.Sprite[] }
  const trafficCars: TrafficCar[] = [
    { zOffset: -92, lane: 2.1, speed: -24, sprites: [] },
    { zOffset: -135, lane: -5.5, speed: -28, sprites: [] },
    { zOffset: -168, lane: 5.8, speed: -22, sprites: [] },
    { zOffset: -208, lane: -2.2, speed: -26, sprites: [] },
    { zOffset: -248, lane: 5.4, speed: -25, sprites: [] },
    { zOffset: -118, lane: -8.6, speed: 22, sprites: [] },
    { zOffset: -190, lane: -8.8, speed: 24, sprites: [] },
  ];
  for (const tc of trafficCars) {
    const isOncoming = tc.speed > 0;
    const mat = isOncoming ? warmTrafficMat : redTrafficMat;
    for (const sideOff of [-0.72, 0.72]) {
      const sp = new THREE.Sprite(mat);
      sp.scale.set(isOncoming ? 1.05 : 1.15, 0.65, 1);
      sp.userData.sideOff = sideOff;
      trafficGroup.add(sp);
      tc.sprites.push(sp);
    }
  }
  group.add(trafficGroup);

  // === 7. Elevated Boulevard Accent Lights (no pink inner-rim bleed on the car!) ===
  const movingNeonCyan = new THREE.PointLight(0x00e0ff, 8.5, 36, 1.5);
  const movingNeonMag = new THREE.PointLight(0xff2288, 4.2, 32, 1.7);
  const movingLampWarm = new THREE.PointLight(0xffd296, 7.0, 32, 1.5);
  group.add(movingNeonCyan, movingNeonMag, movingLampWarm);

  const update = (time: number, carPos: THREE.Vector3) => {
    skylineRing.position.x = carPos.x;
    skylineRing.position.z = carPos.z;

    const baseLampZ = Math.round(carPos.z / LAMP_SPACING) * LAMP_SPACING;
    const zA = baseLampZ - LAMP_SPACING * 0.5;
    const zB = baseLampZ - LAMP_SPACING * 1.05;
    const zC = baseLampZ + LAMP_SPACING * 0.55;

    movingNeonCyan.position.set(getRoadCenterX(zA) - 10.5, 8.2, zA);
    movingNeonMag.position.set(getRoadCenterX(zB) + 11.2, 8.6, zB);
    movingLampWarm.position.set(getRoadCenterX(zC) + 8.5, 9.6, zC);

    for (const tc of trafficCars) {
      const z = carPos.z + tc.zOffset + Math.sin(time * 0.35 + tc.zOffset) * 3.0;
      const cx = getRoadCenterX(z);
      for (const sp of tc.sprites) {
        sp.position.set(cx + tc.lane + (sp.userData.sideOff as number), 0.72, z);
      }
    }
  };

  return { group, update };
}
