import * as THREE from "three";
import type { AlpineDriftSim } from "./sim.js";
import { COURSE_LENGTH, centerX, terrainCover, terrainHeight, terrainNormal } from "./terrain.js";
import { DEFAULT_RIDERS, type AlpineState, type AlpineTuning, type JumpRamp, type ObjectRef, type PlayerPose, type RiderId, type SkiRing } from "./types.js";
import { createRiderController } from "./rider.js";
import { createAlpineVfx } from "./vfx.js";

export interface AlpineView {
  readonly renderer: "webgl2" | "canvas2d";
  readonly ready: Promise<void>;
  setRider(id: RiderId, triggerBurst?: boolean): Promise<void>;
  setSelectedObjectId(objectId: string | null): void;
  triggerRingBurst(ringId?: string): void;
  triggerJumpBurst(): void;
  triggerLandingBurst(impact: number): void;
  rebuildCourse(sim: AlpineDriftSim): void;
  reset(sim: AlpineDriftSim): void;
  render(sim: AlpineDriftSim, dt: number, tuning: AlpineTuning, poseOverride?: Readonly<PlayerPose>): void;
  objects(state: AlpineState): ObjectRef[];
  pickAtNormalized(normX: number, normY: number, state: AlpineState): ObjectRef | null;
  dispose(): void;
}

const SKY_VERT = /* glsl */ `
varying vec3 vDir;
void main() {
  vDir = normalize(position);
  vec4 mv = modelViewMatrix * vec4(position, 1.0);
  gl_Position = projectionMatrix * mv;
}
`;

const SKY_FRAG = /* glsl */ `
uniform vec3 uSunDir;
varying vec3 vDir;

float ridgeHeight(float az) {
  float h = 0.085 * abs(sin(az * 3.0 + 0.4))
          + 0.062 * abs(sin(az * 7.5 - 1.1))
          + 0.032 * abs(sin(az * 17.0 + 2.3));
  return max(0.02, h + 0.045);
}

void main() {
  vec3 d = normalize(vDir);
  float h = clamp(d.y, -0.25, 1.0);

  vec3 zenith = vec3(0.025, 0.19, 0.74);
  vec3 midSky = vec3(0.14, 0.54, 0.98);
  vec3 horizon = vec3(0.68, 0.88, 1.00);
  vec3 lowMist = vec3(0.84, 0.93, 1.00);

  vec3 sky = mix(horizon, midSky, smoothstep(-0.02, 0.28, h));
  sky = mix(sky, zenith, smoothstep(0.22, 0.82, h));
  if (h < -0.02) {
    sky = mix(horizon, lowMist, smoothstep(-0.02, -0.22, h));
  }

  // Stylized warm alpine sun disk + atmospheric golden halo
  vec3 sunDir = normalize(uSunDir);
  float sunCos = max(dot(d, sunDir), 0.0);
  float sunHalo = pow(sunCos, 12.0) * 0.46 + pow(sunCos, 96.0) * 0.60;
  float sunDisk = smoothstep(0.9962, 0.9984, sunCos);
  sky += vec3(1.0, 0.94, 0.76) * sunHalo + vec3(1.0, 0.99, 0.90) * sunDisk;

  // Dramatic sunlit jagged alpine mountain peaks ringing the horizon
  float az = atan(d.x, -d.z);
  float farRidge = ridgeHeight(az) * 1.15;
  float nearRidge = ridgeHeight(az * 1.55 + 1.8) * 0.78;
  float facetSun = smoothstep(-0.2, 0.6, sin(az * 14.0 + 0.9));
  if (d.y < farRidge && d.y > -0.22) {
    float snowCap = smoothstep(farRidge - 0.055, farRidge - 0.012, d.y);
    vec3 shadowFace = vec3(0.32, 0.50, 0.82);
    vec3 litFace = vec3(0.76, 0.89, 1.0);
    vec3 peakCol = mix(mix(shadowFace, litFace, facetSun * 0.7), vec3(0.97, 0.99, 1.0), snowCap);
    sky = mix(sky, peakCol, 0.92);
  }
  if (d.y < nearRidge && d.y > -0.22) {
    float snowCap2 = smoothstep(nearRidge - 0.042, nearRidge - 0.008, d.y);
    vec3 shadowNear = vec3(0.22, 0.39, 0.70);
    vec3 litNear = vec3(0.64, 0.81, 0.98);
    vec3 nearCol = mix(mix(shadowNear, litNear, facetSun * 0.75), vec3(0.94, 0.98, 1.0), snowCap2);
    sky = mix(sky, nearCol, 0.95);
  }

  // Subtle horizon alpine haze (keeps peaks sharp!)
  float mist = 1.0 - smoothstep(-0.08, 0.09, abs(d.y));
  sky = mix(sky, lowMist, mist * 0.22);

  gl_FragColor = vec4(sky, 1.0);
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
}
`;

const SNOW_VERT = /* glsl */ `
attribute vec3 color;
varying vec3 vWorldPos;
varying vec3 vWorldNormal;
varying vec3 vCol;
varying float vFogDepth;

void main() {
  vec4 wp = modelMatrix * vec4(position, 1.0);
  vec4 mv = viewMatrix * wp;
  gl_Position = projectionMatrix * mv;
  vWorldPos = wp.xyz;
  vWorldNormal = normalize(mat3(modelMatrix) * normal);
  vCol = color;
  vFogDepth = -mv.z;
}
`;

const SNOW_FRAG = /* glsl */ `
uniform vec3 uSunDir;
uniform vec3 uFogColor;
uniform float uFogNear;
uniform float uFogFar;
uniform vec3 uPlayerPos;
uniform float uPlayerAlt;

varying vec3 vWorldPos;
varying vec3 vWorldNormal;
varying vec3 vCol;
varying float vFogDepth;

float hash21(vec2 p) {
  p = fract(p * vec2(123.34, 456.21));
  p += dot(p, p + 45.32);
  return fract(p.x * p.y);
}

void main() {
  vec3 N = normalize(vWorldNormal);
  vec3 L = normalize(uSunDir);
  vec3 V = normalize(cameraPosition - vWorldPos);

  float ndotl = dot(N, L);
  float cel = smoothstep(-0.06, 0.32, ndotl);
  float brightCrest = smoothstep(0.58, 0.90, ndotl);

  vec3 sunlit = vec3(1.06, 1.05, 1.01);
  vec3 shadow = vec3(0.45, 0.68, 0.96);
  vec3 col = vCol * mix(shadow, sunlit, cel);
  col += vec3(0.06, 0.055, 0.04) * brightCrest;

  // Delicate circular crystalline snow glints (NEVER blocky squares!)
  vec2 gridUv = vWorldPos.xz * 12.0;
  vec2 cell = floor(gridUv);
  vec2 localUv = fract(gridUv) - 0.5;
  float sparkleSeed = hash21(cell);
  float dotCircle = 1.0 - smoothstep(0.06, 0.16, length(localUv));
  vec3 H = normalize(L + V);
  float specAngle = pow(max(dot(N, H), 0.0), 28.0);
  float sparkle = step(0.955, sparkleSeed) * dotCircle * specAngle * smoothstep(42.0, 5.0, vFogDepth);
  col += vec3(0.75, 0.90, 1.0) * sparkle * 0.9;

  float grit = (hash21(floor(vWorldPos.xz * 9.0)) - 0.5) * 0.019;
  col += vec3(grit) * (1.0 - smoothstep(8.0, 50.0, vFogDepth));

  // Crisp alpine blue contact shadow projected directly below the hero
  vec2 shadowOffset = (vWorldPos.xz - uPlayerPos.xz) - vec2(-0.35, -0.22) * clamp(uPlayerAlt, 0.0, 4.0) * 0.32;
  float shRadius = 0.85 + clamp(uPlayerAlt, 0.0, 5.0) * 0.24;
  float shDist = length(shadowOffset * vec2(1.25, 0.72));
  float shMask = (1.0 - smoothstep(shRadius * 0.25, shRadius, shDist)) * (1.0 - clamp(uPlayerAlt / 6.5, 0.0, 0.68));
  col = mix(col, col * vec3(0.52, 0.66, 0.88), shMask * 0.72);

  float fog = smoothstep(uFogNear, uFogFar, vFogDepth) * 0.64;
  col = mix(col, uFogColor, fog);

  gl_FragColor = vec4(col, 1.0);
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
}
`;

const SUN_DIR = new THREE.Vector3(0.56, 0.76, -0.34).normalize();
const FOG_COLOR = new THREE.Color("#C4E2FF");

function entryFor(id: RiderId) {
  return DEFAULT_RIDERS.find((r) => r.id === id) ?? DEFAULT_RIDERS[0]!;
}

function buildRampTexture(): THREE.CanvasTexture {
  const c = document.createElement("canvas");
  c.width = 128;
  c.height = 256;
  const ctx = c.getContext("2d")!;
  ctx.fillStyle = "#EBF6FF";
  ctx.fillRect(0, 0, 128, 256);

  // Side ice-blue edge trim
  ctx.fillStyle = "#2E8CE8";
  ctx.fillRect(0, 0, 12, 256);
  ctx.fillRect(116, 0, 12, 256);

  // Crisp coral-orange directional launch chevrons pointing uphill-lip (v=1)
  ctx.fillStyle = "#FF5333";
  for (let i = 0; i < 4; i++) {
    const y = 36 + i * 56;
    ctx.beginPath();
    ctx.moveTo(22, y + 26);
    ctx.lineTo(64, y);
    ctx.lineTo(106, y + 26);
    ctx.lineTo(106, y + 40);
    ctx.lineTo(64, y + 14);
    ctx.lineTo(22, y + 40);
    ctx.closePath();
    ctx.fill();
  }

  // Bright gold launch lip bar
  ctx.fillStyle = "#FFD43B";
  ctx.fillRect(12, 0, 104, 16);

  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.anisotropy = 4;
  return tex;
}

function buildTerrainMesh(): {
  mesh: THREE.Mesh;
  uniforms: {
    uSunDir: { value: THREE.Vector3 };
    uFogColor: { value: THREE.Color };
    uFogNear: { value: number };
    uFogFar: { value: number };
    uPlayerPos: { value: THREE.Vector3 };
    uPlayerAlt: { value: number };
  };
} {
  const segX = 88;
  const segZ = 420;
  const halfSpan = 64;
  const zStart = 44;
  const zEnd = -COURSE_LENGTH - 130;

  const vertsX = segX + 1;
  const vertsZ = segZ + 1;
  const count = vertsX * vertsZ;

  const positions = new Float32Array(count * 3);
  const normals = new Float32Array(count * 3);
  const colors = new Float32Array(count * 3);
  const indices: number[] = [];

  const colPiste = new THREE.Color("#F4FAFF");
  const colPowder = new THREE.Color("#E7F3FF");
  const colWall = new THREE.Color("#C2DCF6");
  const colRidge = new THREE.Color("#EFF7FF");
  const colGrass = new THREE.Color("#6b9949");
  const colDryGrass = new THREE.Color("#a5b568");
  const colSand = new THREE.Color("#ba9565");
  const patchCol = new THREE.Color();
  const tmpCol = new THREE.Color();

  for (let iz = 0; iz <= segZ; iz++) {
    const tz = iz / segZ;
    const z = zStart + (zEnd - zStart) * tz;
    const cx = centerX(z);
    for (let ix = 0; ix <= segX; ix++) {
      const tx = ix / segX;
      const localX = (tx * 2 - 1) * halfSpan;
      const x = cx + localX;
      const y = terrainHeight(x, z);
      const n = terrainNormal(x, z);

      const idx = iz * vertsX + ix;
      positions[idx * 3] = x;
      positions[idx * 3 + 1] = y;
      positions[idx * 3 + 2] = z;

      normals[idx * 3] = n.x;
      normals[idx * 3 + 1] = n.y;
      normals[idx * 3 + 2] = n.z;

      const absX = Math.abs(localX);
      const drift = Math.sin(x * 0.057 + z * 0.11) * Math.cos(z * 0.085 - x * 0.022);
      const face = Math.min(1, Math.abs(n.x) * (0.82 + drift * 0.17));
      tmpCol.copy(colPiste).lerp(colPowder, 0.35 + drift * 0.26).lerp(colWall, face * 0.55);
      tmpCol.lerp(colRidge, Math.max(0, Math.min(1, (absX - 41) / 24)) * 0.65);
      const cover = terrainCover(x, z);
      patchCol.copy(colGrass).lerp(colDryGrass, 0.27 + drift * 0.21);
      tmpCol.lerp(patchCol, cover.grass * (1 - face * 0.52)).lerp(colSand, cover.sand * 0.82);

      colors[idx * 3] = tmpCol.r;
      colors[idx * 3 + 1] = tmpCol.g;
      colors[idx * 3 + 2] = tmpCol.b;
    }
  }

  for (let iz = 0; iz < segZ; iz++) {
    for (let ix = 0; ix < segX; ix++) {
      const a = iz * vertsX + ix;
      const b = a + 1;
      const c = a + vertsX;
      const d = c + 1;
      indices.push(a, b, c, b, d, c);
    }
  }

  const geo = new THREE.BufferGeometry();
  geo.setAttribute("position", new THREE.BufferAttribute(positions, 3));
  geo.setAttribute("normal", new THREE.BufferAttribute(normals, 3));
  geo.setAttribute("color", new THREE.BufferAttribute(colors, 3));
  geo.setIndex(indices);
  geo.computeBoundingSphere();

  const uniforms = {
    uSunDir: { value: SUN_DIR.clone() },
    uFogColor: { value: FOG_COLOR.clone() },
    uFogNear: { value: 240 },
    uFogFar: { value: 780 },
    uPlayerPos: { value: new THREE.Vector3() },
    uPlayerAlt: { value: 0 },
  };
  const mat = new THREE.ShaderMaterial({
    vertexShader: SNOW_VERT,
    fragmentShader: SNOW_FRAG,
    uniforms,
  });

  const mesh = new THREE.Mesh(geo, mat);
  mesh.name = "alpine-snow-terrain";
  mesh.receiveShadow = true;
  return { mesh, uniforms };
}

function buildRampMesh(ramp: JumpRamp, deckMat: THREE.Material, sideMat: THREE.Material): THREE.Group {
  const group = new THREE.Group();
  group.name = ramp.id;

  const segX = 6;
  const segZ = 10;
  const halfW = ramp.width * 0.5;
  const zEntry = ramp.z + ramp.length * 0.5;
  const vertsX = segX + 1;
  const vertsZ = segZ + 1;

  const topPos = new Float32Array(vertsX * vertsZ * 3);
  const topUv = new Float32Array(vertsX * vertsZ * 2);
  const topIdx: number[] = [];

  for (let iz = 0; iz <= segZ; iz++) {
    const u = iz / segZ; // 0 at entry, 1 at lip
    const wz = zEntry - u * ramp.length;
    for (let ix = 0; ix <= segX; ix++) {
      const tx = ix / segX;
      const localX = (tx * 2 - 1) * halfW;
      const wx = ramp.x + localX;
      const edgeNorm = Math.abs(localX) / halfW;
      const feather = 1 - Math.max(0, Math.min(1, (edgeNorm - 0.84) / 0.16)) * 0.22;
      const lift = ramp.height * (0.35 * u + 0.65 * u * u) * feather;
      const wy = terrainHeight(wx, wz) + lift + 0.04;

      const i = iz * vertsX + ix;
      topPos[i * 3] = wx;
      topPos[i * 3 + 1] = wy;
      topPos[i * 3 + 2] = wz;
      topUv[i * 2] = tx;
      topUv[i * 2 + 1] = u;
    }
  }

  for (let iz = 0; iz < segZ; iz++) {
    for (let ix = 0; ix < segX; ix++) {
      const a = iz * vertsX + ix;
      const b = a + 1;
      const c = a + vertsX;
      const d = c + 1;
      topIdx.push(a, b, c, b, d, c);
    }
  }

  const topGeo = new THREE.BufferGeometry();
  topGeo.setAttribute("position", new THREE.BufferAttribute(topPos, 3));
  topGeo.setAttribute("uv", new THREE.BufferAttribute(topUv, 2));
  topGeo.setIndex(topIdx);
  topGeo.computeVertexNormals();
  const deck = new THREE.Mesh(topGeo, deckMat);
  deck.receiveShadow = true;
  group.add(deck);

  // Sculpted snow skirt walls along sides and lip drop-off
  const skirtVerts: number[] = [];
  const pushQuad = (a: number[], b: number[], c: number[], d: number[]) => {
    skirtVerts.push(...a, ...b, ...c, ...b, ...d, ...c);
  };
  for (const side of [-1, 1]) {
    const ix = side < 0 ? 0 : segX;
    for (let iz = 0; iz < segZ; iz++) {
      const i0 = (iz * vertsX + ix) * 3;
      const i1 = ((iz + 1) * vertsX + ix) * 3;
      const x0 = topPos[i0]!, y0 = topPos[i0 + 1]!, z0 = topPos[i0 + 2]!;
      const x1 = topPos[i1]!, y1 = topPos[i1 + 1]!, z1 = topPos[i1 + 2]!;
      const g0 = terrainHeight(x0, z0) - 0.3;
      const g1 = terrainHeight(x1, z1) - 0.3;
      if (side > 0) {
        pushQuad([x0, y0, z0], [x1, y1, z1], [x0, g0, z0], [x1, g1, z1]);
      } else {
        pushQuad([x1, y1, z1], [x0, y0, z0], [x1, g1, z1], [x0, g0, z0]);
      }
    }
  }
  for (let ix = 0; ix < segX; ix++) {
    const i0 = (segZ * vertsX + ix) * 3;
    const i1 = (segZ * vertsX + ix + 1) * 3;
    const x0 = topPos[i0]!, y0 = topPos[i0 + 1]!, z0 = topPos[i0 + 2]!;
    const x1 = topPos[i1]!, y1 = topPos[i1 + 1]!, z1 = topPos[i1 + 2]!;
    const g0 = terrainHeight(x0, z0) - 0.3;
    const g1 = terrainHeight(x1, z1) - 0.3;
    pushQuad([x1, y1, z1], [x0, y0, z0], [x1, g1, z1], [x0, g0, z0]);
  }
  const skirtGeo = new THREE.BufferGeometry();
  skirtGeo.setAttribute("position", new THREE.Float32BufferAttribute(skirtVerts, 3));
  skirtGeo.computeVertexNormals();
  group.add(new THREE.Mesh(skirtGeo, sideMat));

  return group;
}

function buildRingGate(ring: SkiRing): {
  group: THREE.Group;
  innerMesh: THREE.Mesh;
  innerMat: THREE.MeshStandardMaterial;
  outerMat: THREE.MeshStandardMaterial;
  passed: boolean;
} {
  const group = new THREE.Group();
  group.name = ring.id;
  group.position.set(ring.x, ring.y, ring.z);

  const outerMat = new THREE.MeshStandardMaterial({
    color: "#253452",
    roughness: 0.35,
    metalness: 0.55,
  });
  const innerMat = new THREE.MeshStandardMaterial({
    color: "#FFE055",
    emissive: "#FFB01A",
    emissiveIntensity: 1.75,
    roughness: 0.18,
    metalness: 0.12,
  });

  // Sleek radiant golden primary ring + razor-thin dark tech accent rim (NO thick black rubber tire!)
  const innerMesh = new THREE.Mesh(new THREE.TorusGeometry(ring.radius * 0.94, 0.20, 12, 32), innerMat);
  group.add(innerMesh);

  const outerRing = new THREE.Mesh(new THREE.TorusGeometry(ring.radius * 1.03, 0.068, 10, 32), outerMat);
  group.add(outerRing);

  // Luminous translucent alpine aura disc inside the gate for crisp downhill readability
  const haloMesh = new THREE.Mesh(
    new THREE.RingGeometry(ring.radius * 0.68, ring.radius * 0.90, 32),
    new THREE.MeshBasicMaterial({
      color: "#FFE98A",
      transparent: true,
      opacity: 0.22,
      side: THREE.DoubleSide,
      depthWrite: false,
    }),
  );
  group.add(haloMesh);

  // Twin slender snow-anchored pylons extending deeply into the snow beneath the gate
  const groundY = terrainHeight(ring.x, ring.z);
  const pylonH = Math.max(2.0, ring.y - groundY - ring.radius * 0.45 + 1.1);
  const pylonGeo = new THREE.CylinderGeometry(0.08, 0.12, pylonH, 6);
  const pylonMat = new THREE.MeshLambertMaterial({ color: "#334A70" });
  for (const side of [-1, 1]) {
    const pylon = new THREE.Mesh(pylonGeo, pylonMat);
    pylon.position.set(side * (ring.radius * 0.92), -(ring.radius * 0.45 + pylonH * 0.5), 0);
    group.add(pylon);
  }

  return { group, innerMesh, innerMat, outerMat, passed: ring.passed };
}

function buildSummitArch(finishZ: number): { group: THREE.Group; crystal: THREE.Mesh } {
  const cx = centerX(finishZ);
  const cy = terrainHeight(cx, finishZ);
  const group = new THREE.Group();
  group.name = "summit-arch";
  group.position.set(cx, cy, finishZ);

  const pillarMat = new THREE.MeshLambertMaterial({ color: "#1A2338" });
  const accentMat = new THREE.MeshStandardMaterial({
    color: "#FFD43B",
    emissive: "#FF9F1A",
    emissiveIntensity: 1.1,
    roughness: 0.25,
  });
  const snowTrimMat = new THREE.MeshLambertMaterial({ color: "#F2F8FF" });

  const span = 18;
  const height = 11.5;
  for (const side of [-1, 1]) {
    const tower = new THREE.Mesh(new THREE.BoxGeometry(1.4, height, 1.4), pillarMat);
    tower.position.set(side * span * 0.5, height * 0.5 - 0.5, 0);
    group.add(tower);

    const stripe = new THREE.Mesh(new THREE.BoxGeometry(1.52, 1.4, 1.52), accentMat);
    stripe.position.set(side * span * 0.5, height * 0.72, 0);
    group.add(stripe);

    const cap = new THREE.Mesh(new THREE.ConeGeometry(1.15, 1.6, 4), snowTrimMat);
    cap.position.set(side * span * 0.5, height + 0.3, 0);
    cap.rotation.y = Math.PI * 0.25;
    group.add(cap);
  }

  const beam = new THREE.Mesh(new THREE.BoxGeometry(span + 2.2, 1.45, 1.3), pillarMat);
  beam.position.set(0, height - 1.1, 0);
  group.add(beam);

  const glowBar = new THREE.Mesh(new THREE.BoxGeometry(span - 1.4, 0.45, 1.42), accentMat);
  glowBar.position.set(0, height - 1.1, 0);
  group.add(glowBar);

  const crystal = new THREE.Mesh(
    new THREE.OctahedronGeometry(1.5, 0),
    new THREE.MeshStandardMaterial({
      color: "#4CE8FF",
      emissive: "#00D8FF",
      emissiveIntensity: 1.45,
      roughness: 0.15,
    }),
  );
  crystal.position.set(0, height + 1.8, 0);
  group.add(crystal);

  return { group, crystal };
}

// Natural feathered carved snow trench behind the snowboard (NOT a harsh carpet or glowing ribbon!)
function createSnowTrack(scene: THREE.Scene) {
  const maxSegments = 96;
  const positions = new Float32Array(maxSegments * 2 * 3);
  const uvs = new Float32Array(maxSegments * 2 * 2);
  const indices: number[] = [];
  for (let i = 0; i < maxSegments - 1; i++) {
    const a = i * 2;
    const b = a + 1;
    const c = a + 2;
    const d = a + 3;
    indices.push(a, b, c, b, d, c);
  }
  const geo = new THREE.BufferGeometry();
  const posAttr = new THREE.BufferAttribute(positions, 3);
  const uvAttr = new THREE.BufferAttribute(uvs, 2);
  posAttr.setUsage(THREE.DynamicDrawUsage);
  uvAttr.setUsage(THREE.DynamicDrawUsage);
  geo.setAttribute("position", posAttr);
  geo.setAttribute("uv", uvAttr);
  geo.setIndex(indices);
  geo.setDrawRange(0, 0);

  const mat = new THREE.ShaderMaterial({
    vertexShader: /* glsl */ `
      varying vec2 vUv;
      void main() {
        vUv = uv;
        gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
      }
    `,
    fragmentShader: /* glsl */ `
      varying vec2 vUv;
      void main() {
        float across = abs(vUv.x * 2.0 - 1.0);
        float trench = (1.0 - smoothstep(0.18, 0.96, across));
        float tailFade = smoothstep(0.0, 0.25, vUv.y) * (1.0 - smoothstep(0.92, 1.0, vUv.y));
        float alpha = trench * tailFade * 0.44;
        if (alpha < 0.01) discard;
        vec3 col = mix(vec3(0.56, 0.74, 0.95), vec3(0.76, 0.88, 0.99), across);
        gl_FragColor = vec4(col, alpha);
      }
    `,
    transparent: true,
    side: THREE.DoubleSide,
    depthWrite: false,
    polygonOffset: true,
    polygonOffsetFactor: -2,
    polygonOffsetUnits: -2,
  });

  const mesh = new THREE.Mesh(geo, mat);
  mesh.name = "snow-carve-track";
  mesh.frustumCulled = false;
  scene.add(mesh);

  const trail: Array<{ lx: number; ly: number; lz: number; rx: number; ry: number; rz: number }> = [];
  let lastX = 0;
  let lastZ = 999;

  return {
    reset() {
      trail.length = 0;
      lastZ = 999;
      geo.setDrawRange(0, 0);
    },
    push(x: number, y: number, z: number, yaw: number, grounded: boolean) {
      if (!grounded) {
        lastZ = 999;
        return;
      }
      if (lastZ !== 999 && Math.hypot(x - lastX, z - lastZ) < 0.75) return;
      lastX = x;
      lastZ = z;
      const halfW = 0.26;
      const rx = Math.cos(yaw) * halfW;
      const rz = -Math.sin(yaw) * halfW;
      trail.push({
        lx: x - rx,
        ly: y + 0.045,
        lz: z - rz,
        rx: x + rx,
        ry: y + 0.045,
        rz: z + rz,
      });
      if (trail.length > maxSegments) trail.shift();
      const denom = Math.max(1, trail.length - 1);
      for (let i = 0; i < trail.length; i++) {
        const pt = trail[i]!;
        const o = i * 6;
        positions[o] = pt.lx;
        positions[o + 1] = pt.ly;
        positions[o + 2] = pt.lz;
        positions[o + 3] = pt.rx;
        positions[o + 4] = pt.ry;
        positions[o + 5] = pt.rz;
        const uo = i * 4;
        const along = i / denom;
        uvs[uo] = 0;
        uvs[uo + 1] = along;
        uvs[uo + 2] = 1;
        uvs[uo + 3] = along;
      }
      posAttr.needsUpdate = true;
      uvAttr.needsUpdate = true;
      geo.setDrawRange(0, Math.max(0, (trail.length - 1) * 6));
    },
    dispose() {
      geo.dispose();
      mat.dispose();
    },
  };
}

function createCanvas2DFallbackView(stage: HTMLElement, initialSim: AlpineDriftSim): AlpineView {
  const canvas = document.createElement("canvas");
  canvas.setAttribute("aria-label", "极雪御行 2D 兼容雪道画面");
  stage.innerHTML = "";
  stage.appendChild(canvas);
  const ctx = canvas.getContext("2d");

  let activeRider: RiderId = initialSim.state.riderId;
  let selectedId: string | null = null;
  let simRef = initialSim;
  let elapsed = 0;
  let lastObjects: ObjectRef[] = [];

  const resize = () => {
    const w = Math.max(1, stage.clientWidth || window.innerWidth || 1280);
    const h = Math.max(1, stage.clientHeight || window.innerHeight || 720);
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    canvas.width = Math.round(w * dpr);
    canvas.height = Math.round(h * dpr);
  };
  window.addEventListener("resize", resize);
  resize();

  function projectPoint(wx: number, wy: number, wz: number, p: AlpineState["player"], w: number, h: number) {
    const dz = p.z - wz; // positive ahead downhill
    if (dz < -2 || dz > 190) return null;
    const depth = dz + 11.5;
    const scale = (h * 0.85) / depth;
    const sx = w * 0.5 + (wx - p.x) * scale;
    const sy = h * 0.54 - (wy - (p.y + 2.2)) * scale;
    return { sx, sy, scale, depth };
  }

  function computeObjects(state: AlpineState): ObjectRef[] {
    const w = Math.max(1, canvas.width);
    const h = Math.max(1, canvas.height);
    const p = state.player;
    const entry = entryFor(state.riderId);
    const refs: ObjectRef[] = [
      {
        sceneId: state.sceneId,
        objectId: "player-rider",
        kind: "player",
        label: `${entry.name} · ${entry.rideName}`,
        screenBounds: { x: 0.43, y: 0.54, w: 0.14, h: 0.22 },
      },
    ];

    for (const ring of simRef.rings) {
      if (ring.passed) continue;
      const proj = projectPoint(ring.x, ring.y, ring.z, p, w, h);
      if (!proj || proj.depth < 6 || proj.depth > 155) continue;
      const rPx = ring.radius * proj.scale;
      const x0 = Math.max(0, Math.min(1, (proj.sx - rPx) / w));
      const y0 = Math.max(0, Math.min(1, (proj.sy - rPx) / h));
      const x1 = Math.max(0, Math.min(1, (proj.sx + rPx) / w));
      const y1 = Math.max(0, Math.min(1, (proj.sy + rPx) / h));
      if (x1 > x0 && y1 > y0) {
        refs.push({
          sceneId: state.sceneId,
          objectId: ring.id,
          kind: "collectible",
          label: `雪岭光环 ${ring.id}`,
          screenBounds: { x: x0, y: y0, w: x1 - x0, h: y1 - y0 },
        });
      }
      if (refs.length >= 6) break;
    }

    const finX = centerX(-COURSE_LENGTH);
    const finY = terrainHeight(finX, -COURSE_LENGTH) + 5;
    const finProj = projectPoint(finX, finY, -COURSE_LENGTH, p, w, h);
    if (finProj && finProj.depth > 5 && finProj.depth < 220) {
      const rw = 10 * finProj.scale;
      const rh = 7 * finProj.scale;
      const x0 = Math.max(0, Math.min(1, (finProj.sx - rw) / w));
      const y0 = Math.max(0, Math.min(1, (finProj.sy - rh) / h));
      const x1 = Math.max(0, Math.min(1, (finProj.sx + rw) / w));
      const y1 = Math.max(0, Math.min(1, (finProj.sy + rh) / h));
      if (x1 > x0 && y1 > y0) {
        refs.push({
          sceneId: state.sceneId,
          objectId: "summit-arch",
          kind: "goal",
          label: "雪岭终点门",
          screenBounds: { x: x0, y: y0, w: x1 - x0, h: y1 - y0 },
        });
      }
    }

    lastObjects = refs;
    return refs;
  }

  return {
    renderer: "canvas2d",
    ready: Promise.resolve(),
    async setRider(id: RiderId) {
      activeRider = id;
    },
    setSelectedObjectId(objectId: string | null) {
      selectedId = objectId;
    },
    triggerRingBurst() {},
    triggerJumpBurst() {},
    triggerLandingBurst() {},
    rebuildCourse(sim: AlpineDriftSim) {
      simRef = sim;
    },
    reset(sim: AlpineDriftSim) {
      simRef = sim;
      elapsed = 0;
    },
    render(sim: AlpineDriftSim, dt: number, _tuning: AlpineTuning, poseOverride?: Readonly<PlayerPose>) {
      simRef = sim;
      elapsed += dt;
      if (!ctx) return;

      const w = canvas.width;
      const h = canvas.height;
      const state = sim.state;
      const p = poseOverride ?? state.player;
      const entry = entryFor(activeRider);

      // Sunlit alpine sky gradient
      const sky = ctx.createLinearGradient(0, 0, 0, h * 0.56);
      sky.addColorStop(0, "#1E5EC8");
      sky.addColorStop(0.55, "#74BDF8");
      sky.addColorStop(1, "#DEF0FF");
      ctx.fillStyle = sky;
      ctx.fillRect(0, 0, w, h);

      // Distant snow peaks
      ctx.fillStyle = "#B8D6F3";
      ctx.beginPath();
      ctx.moveTo(0, h * 0.46);
      for (let i = 0; i <= 12; i++) {
        const px = (i / 12) * w;
        const py = h * (0.34 + 0.08 * Math.sin(i * 1.65) + 0.04 * Math.cos(i * 3.1));
        ctx.lineTo(px, py);
      }
      ctx.lineTo(w, h * 0.55);
      ctx.lineTo(0, h * 0.55);
      ctx.closePath();
      ctx.fill();

      // Sunlit snow valley slope
      const snow = ctx.createLinearGradient(0, h * 0.44, 0, h);
      snow.addColorStop(0, "#E3F1FE");
      snow.addColorStop(0.5, "#F4FAFF");
      snow.addColorStop(1, "#D2E6FA");
      ctx.fillStyle = snow;
      ctx.fillRect(0, h * 0.44, w, h * 0.56);

      // Project low-frequency meadow and sand patches across the slope.
      for (let depth = 137; depth >= 7; depth -= 6) {
        const z = p.z - depth;
        const nearZ = z + 6;
        for (let lane = -44; lane < 44; lane += 5.5) {
          const x = centerX(z) + lane;
          const nearX = centerX(nearZ) + lane;
          const cover = terrainCover(x + 2.75, z + 3);
          if (cover.grass < 0.05 && cover.sand < 0.05) continue;
          const quad = [[x, z], [x + 5.5, z], [nearX + 5.5, nearZ], [nearX, nearZ]]
            .map(([gx, gz]) => projectPoint(gx!, terrainHeight(gx!, gz!), gz!, p, w, h));
          if (quad.some((point) => !point)) continue;
          ctx.fillStyle = cover.sand > cover.grass
            ? `rgba(185, 143, 89, ${cover.sand * 0.84})`
            : `rgba(109, 154, 75, ${cover.grass * 0.87})`;
          ctx.beginPath();
          quad.forEach((point, index) => {
            if (index === 0) ctx.moveTo(point!.sx, point!.sy);
            else ctx.lineTo(point!.sx, point!.sy);
          });
          ctx.closePath();
          ctx.fill();
        }
      }

      // Draw the ramp lips and trees over the terrain.
      for (const ramp of sim.ramps) {
        const pr = projectPoint(ramp.x, ramp.y + ramp.height * 0.5, ramp.z, p, w, h);
        if (!pr || pr.depth < 4 || pr.depth > 165) continue;
        const rw = ramp.width * pr.scale;
        const rh = Math.max(6, ramp.height * pr.scale * 0.9);
        ctx.fillStyle = "#FF5333";
        ctx.fillRect(pr.sx - rw * 0.5, pr.sy - rh * 0.5, rw, rh);
        ctx.fillStyle = "#FFD43B";
        ctx.fillRect(pr.sx - rw * 0.45, pr.sy - rh * 0.5, rw * 0.9, Math.max(3, rh * 0.25));
      }

      for (const prop of sim.props) {
        if (prop.kind !== "pine") continue;
        const pr = projectPoint(prop.x, prop.y, prop.z, p, w, h);
        if (!pr || pr.depth < 4 || pr.depth > 140) continue;
        const sz = 2.6 * prop.scale * pr.scale;
        ctx.fillStyle = "#1D4A5C";
        ctx.beginPath();
        ctx.moveTo(pr.sx, pr.sy - sz * 1.4);
        ctx.lineTo(pr.sx - sz * 0.48, pr.sy);
        ctx.lineTo(pr.sx + sz * 0.48, pr.sy);
        ctx.closePath();
        ctx.fill();
      }

      for (const ring of sim.rings) {
        const pr = projectPoint(ring.x, ring.y, ring.z, p, w, h);
        if (!pr || pr.depth < 4 || pr.depth > 165) continue;
        const rPx = ring.radius * pr.scale;
        ctx.strokeStyle = ring.passed ? "#4CE8A0" : "#1B253B";
        ctx.lineWidth = Math.max(3, rPx * 0.14);
        ctx.beginPath();
        ctx.arc(pr.sx, pr.sy, rPx, 0, Math.PI * 2);
        ctx.stroke();

        ctx.strokeStyle = ring.passed ? "#72FFBE" : "#FFD43B";
        ctx.lineWidth = Math.max(2, rPx * 0.08);
        ctx.beginPath();
        ctx.arc(pr.sx, pr.sy, rPx * 0.9, 0, Math.PI * 2);
        ctx.stroke();
      }

      // Draw active hero stylized snowboarder silhouette + jetpack flare
      const heroX = state.phase === "menu" ? w * 0.68 : w * 0.5;
      const alt = Math.max(0, p.y - terrainHeight(p.x, p.z));
      const heroY = h * 0.67 - Math.min(h * 0.22, alt * h * 0.028);
      const unit = Math.min(w, h) * 0.065;

      ctx.save();
      ctx.translate(heroX, heroY);
      ctx.rotate(p.carveAngle * 0.45);

      // Snow ground shadow
      ctx.fillStyle = "rgba(30, 65, 115, 0.24)";
      ctx.beginPath();
      ctx.ellipse(0, unit * 0.85, unit * 0.8, unit * 0.22, 0, 0, Math.PI * 2);
      ctx.fill();

      // Jetpack plasma flames when boosting
      if (p.boosting) {
        for (const side of [-1, 1]) {
          ctx.fillStyle = entry.ink;
          ctx.beginPath();
          ctx.moveTo(side * unit * 0.28 - unit * 0.14, unit * 0.05);
          ctx.lineTo(side * unit * 0.28 + unit * 0.14, unit * 0.05);
          ctx.lineTo(side * unit * 0.36, unit * (0.95 + 0.18 * Math.sin(elapsed * 40)));
          ctx.closePath();
          ctx.fill();

          ctx.fillStyle = entry.accent;
          ctx.beginPath();
          ctx.moveTo(side * unit * 0.28 - unit * 0.08, unit * 0.05);
          ctx.lineTo(side * unit * 0.28 + unit * 0.08, unit * 0.05);
          ctx.lineTo(side * unit * 0.34, unit * (0.78 + 0.15 * Math.sin(elapsed * 40)));
          ctx.closePath();
          ctx.fill();
        }
      }

      // Ride deck
      ctx.fillStyle = entry.ink;
      ctx.beginPath();
      ctx.roundRect(-unit * 0.85, unit * 0.45, unit * 1.7, unit * 0.28, unit * 0.14);
      ctx.fill();
      ctx.fillStyle = entry.accent;
      ctx.beginPath();
      ctx.roundRect(-unit * 0.78, unit * 0.5, unit * 1.56, unit * 0.18, unit * 0.09);
      ctx.fill();

      // Torso + helmet + visor
      ctx.fillStyle = entry.ink;
      ctx.beginPath();
      ctx.roundRect(-unit * 0.34, -unit * 0.52, unit * 0.68, unit * 0.92, unit * 0.2);
      ctx.fill();
      ctx.fillStyle = entry.secondary;
      ctx.beginPath();
      ctx.roundRect(-unit * 0.27, -unit * 0.46, unit * 0.54, unit * 0.8, unit * 0.16);
      ctx.fill();

      ctx.fillStyle = entry.ink;
      ctx.beginPath();
      ctx.arc(0, -unit * 0.72, unit * 0.28, 0, Math.PI * 2);
      ctx.fill();
      ctx.fillStyle = entry.accent;
      ctx.fillRect(-unit * 0.2, -unit * 0.78, unit * 0.4, unit * 0.12);

      ctx.restore();

      // Selection highlight ring for Studio Preview Bridge
      const objs = computeObjects(state);
      if (selectedId) {
        const sel = objs.find((o) => o.objectId === selectedId);
        if (sel?.screenBounds) {
          const b = sel.screenBounds;
          ctx.strokeStyle = "#FFD43B";
          ctx.lineWidth = 3;
          ctx.strokeRect(b.x * w, b.y * h, b.w * w, b.h * h);
        }
      }
    },
    objects: computeObjects,
    pickAtNormalized(normX: number, normY: number, state: AlpineState) {
      const objs = lastObjects.length ? lastObjects : computeObjects(state);
      for (const obj of objs) {
        const b = obj.screenBounds;
        if (!b) continue;
        if (normX >= b.x && normX <= b.x + b.w && normY >= b.y && normY <= b.y + b.h) {
          return obj;
        }
      }
      return null;
    },
    dispose() {
      window.removeEventListener("resize", resize);
    },
  };
}

export function createAlpineView(stage: HTMLElement, initialSim: AlpineDriftSim, forceCanvas2D = false): AlpineView {
  if (forceCanvas2D) return createCanvas2DFallbackView(stage, initialSim);

  const webglCanvas = document.createElement("canvas");
  webglCanvas.setAttribute("aria-label", "极雪御行 3D 雪山速降画面");

  let gl2: WebGL2RenderingContext | null = null;
  try {
    // Three.js r174 strictly requires WebGL2; NEVER request WebGL1 on this canvas!
    gl2 = webglCanvas.getContext("webgl2", {
      alpha: false,
      antialias: true,
      powerPreference: "high-performance",
    });
  } catch {
    gl2 = null;
  }

  if (!gl2 || gl2.isContextLost()) {
    return createCanvas2DFallbackView(stage, initialSim);
  }

  stage.innerHTML = "";
  stage.appendChild(webglCanvas);

  const renderer = new THREE.WebGLRenderer({
    canvas: webglCanvas,
    context: gl2,
    alpha: false,
    antialias: true,
    powerPreference: "high-performance",
  });
  renderer.toneMapping = THREE.ACESFilmicToneMapping;
  renderer.toneMappingExposure = 1.06;
  renderer.shadowMap.enabled = true;
  renderer.shadowMap.type = THREE.PCFSoftShadowMap;

  const scene = new THREE.Scene();
  scene.background = new THREE.Color("#74B9F7");

  const camera = new THREE.PerspectiveCamera(54, 16 / 9, 0.15, 760);

  // Crisp alpine daylight lighting
  const hemi = new THREE.HemisphereLight("#C8E6FF", "#76A4D4", 1.15);
  scene.add(hemi);

  const sun = new THREE.DirectionalLight("#FFF8E8", 2.1);
  sun.position.copy(SUN_DIR).multiplyScalar(60);
  sun.castShadow = true;
  sun.shadow.mapSize.set(1024, 1024);
  sun.shadow.camera.near = 2;
  sun.shadow.camera.far = 140;
  sun.shadow.camera.left = -28;
  sun.shadow.camera.right = 28;
  sun.shadow.camera.top = 28;
  sun.shadow.camera.bottom = -28;
  sun.shadow.bias = -0.0005;
  scene.add(sun);
  scene.add(sun.target);

  // Sky dome with alpine gradient, sun disk, and distant mountain silhouette peaks
  const skyDome = new THREE.Mesh(
    new THREE.SphereGeometry(540, 32, 18),
    new THREE.ShaderMaterial({
      vertexShader: SKY_VERT,
      fragmentShader: SKY_FRAG,
      uniforms: { uSunDir: { value: SUN_DIR.clone() } },
      side: THREE.BackSide,
      depthWrite: false,
    }),
  );
  skyDome.name = "alpine-sky-dome";
  skyDome.frustumCulled = false;
  scene.add(skyDome);

  // Sculpted snow mountain terrain with dynamic hero contact shadow
  const { mesh: terrainMesh, uniforms: terrainUniforms } = buildTerrainMesh();
  scene.add(terrainMesh);

  // Natural cool-blue snow carving trench
  const snowTrack = createSnowTrack(scene);

  // 6-Hero cel-shaded 36-joint rider controller
  const rider = createRiderController(initialSim.state.riderId);
  rider.root.rotation.order = "YXZ";
  scene.add(rider.root);

  // v2.1 6-style premultiplied ink-backed GLSL VFX system (board ribbons OFF!)
  const vfx = createAlpineVfx(scene, initialSim.state.riderId);

  // Grand summit finish arch at z = -COURSE_LENGTH
  const summitArch = buildSummitArch(-COURSE_LENGTH);
  scene.add(summitArch.group);

  // Studio preview bridge selection highlight ring
  const selectionRing = new THREE.Mesh(
    new THREE.RingGeometry(1.15, 1.4, 32),
    new THREE.MeshBasicMaterial({
      color: "#FFD43B",
      side: THREE.DoubleSide,
      transparent: true,
      opacity: 0.92,
      depthTest: false,
    }),
  );
  selectionRing.name = "studio-selection-ring";
  selectionRing.visible = false;
  selectionRing.renderOrder = 10;
  scene.add(selectionRing);

  // Dynamic course container (rings, ramps, pines, boulders, banners, beacons)
  const courseGroup = new THREE.Group();
  courseGroup.name = "alpine-course-group";
  scene.add(courseGroup);

  const rampTex = buildRampTexture();
  const rampDeckMat = new THREE.MeshLambertMaterial({ map: rampTex });
  const rampSideMat = new THREE.MeshLambertMaterial({ color: "#D6EAFC" });

  let ringViews: Array<ReturnType<typeof buildRingGate> & { ring: SkiRing }> = [];
  let rampGroups: Array<{ id: string; group: THREE.Group; ramp: JumpRamp }> = [];
  let selectedObjectId: string | null = null;
  let simRef = initialSim;
  let elapsed = 0;
  let freshCamera = true;
  let prevPhase = "";

  const camPos = new THREE.Vector3();
  const camAim = new THREE.Vector3();
  const nextCamPos = new THREE.Vector3();
  const nextCamAim = new THREE.Vector3();
  const tmpPlayerPos = new THREE.Vector3();
  const tmpPlayerVel = new THREE.Vector3();
  const tmpEdgePos = new THREE.Vector3();
  const tmpProj = new THREE.Vector3();
  const tmpWorld = new THREE.Vector3();
  const raycaster = new THREE.Raycaster();
  const ndc = new THREE.Vector2();

  function clearCourseGroup(): void {
    while (courseGroup.children.length > 0) {
      const child = courseGroup.children[0]!;
      courseGroup.remove(child);
      child.traverse((obj) => {
        if (obj instanceof THREE.Mesh) {
          obj.geometry.dispose();
          if (obj.material !== rampDeckMat && obj.material !== rampSideMat) {
            if (Array.isArray(obj.material)) obj.material.forEach((m) => m.dispose());
            else obj.material.dispose();
          }
        }
      });
    }
    ringViews = [];
    rampGroups = [];
  }

  function rebuildCourse(sim: AlpineDriftSim): void {
    simRef = sim;
    clearCourseGroup();

    // 1. Ski-ring gates
    for (const ring of sim.rings) {
      const gate = buildRingGate(ring);
      courseGroup.add(gate.group);
      ringViews.push({ ...gate, ring });
    }

    // 2. Sculpted snow jump ramps
    for (const ramp of sim.ramps) {
      const meshGroup = buildRampMesh(ramp, rampDeckMat, rampSideMat);
      courseGroup.add(meshGroup);
      rampGroups.push({ id: ramp.id, group: meshGroup, ramp });
    }

    // 3. Instanced cel-shaded snow pines, granite boulders, banners & beacons
    const pines = sim.props.filter((p) => p.kind === "pine");
    const rocks = sim.props.filter((p) => p.kind === "rock");
    const banners = sim.props.filter((p) => p.kind === "banner" || p.kind === "beacon");
    const dummy = new THREE.Object3D();

    if (pines.length > 0) {
      const trunkMat = new THREE.MeshLambertMaterial({ color: "#4D372B" });
      const foliageMat = new THREE.MeshLambertMaterial({ color: "#154D5E" });
      const snowCapMat = new THREE.MeshLambertMaterial({ color: "#FFFFFF" });
      const pineGreen = new THREE.Color("#326f45");
      const frosted = new THREE.Color("#f5faff");
      const topColor = new THREE.Color();
      const shadowDiscMat = new THREE.MeshBasicMaterial({
        color: "#6A94C8",
        transparent: true,
        opacity: 0.34,
        depthWrite: false,
      });

      const trunks = new THREE.InstancedMesh(new THREE.CylinderGeometry(0.18, 0.30, 3.2, 6), trunkMat, pines.length);
      const tier1 = new THREE.InstancedMesh(new THREE.ConeGeometry(1.72, 3.1, 7), foliageMat, pines.length);
      const tier2 = new THREE.InstancedMesh(new THREE.ConeGeometry(1.26, 2.6, 7), foliageMat, pines.length);
      const snowCap = new THREE.InstancedMesh(new THREE.ConeGeometry(0.88, 1.62, 7), snowCapMat, pines.length);
      const shadowDisc = new THREE.InstancedMesh(new THREE.CircleGeometry(1.7, 12), shadowDiscMat, pines.length);

      pines.forEach((prop, i) => {
        const s = prop.scale;
        // Anchor trunk deeply underground (-1.15m) so trees NEVER float on steep valley walls!
        dummy.position.set(prop.x, prop.y + 0.45 * s, prop.z);
        dummy.rotation.set(0, prop.rotY, 0);
        dummy.scale.setScalar(s);
        dummy.updateMatrix();
        trunks.setMatrixAt(i, dummy.matrix);

        dummy.position.set(prop.x, prop.y + 2.25 * s, prop.z);
        dummy.updateMatrix();
        tier1.setMatrixAt(i, dummy.matrix);

        dummy.position.set(prop.x, prop.y + 3.92 * s, prop.z);
        dummy.updateMatrix();
        tier2.setMatrixAt(i, dummy.matrix);

        dummy.position.set(prop.x, prop.y + 5.02 * s, prop.z);
        dummy.updateMatrix();
        snowCap.setMatrixAt(i, dummy.matrix);
        topColor.copy(frosted).lerp(pineGreen, terrainCover(prop.x, prop.z).grass);
        snowCap.setColorAt(i, topColor);

        dummy.position.set(prop.x, prop.y + 0.08, prop.z);
        dummy.rotation.set(-Math.PI * 0.5, 0, 0);
        dummy.scale.setScalar(s);
        dummy.updateMatrix();
        shadowDisc.setMatrixAt(i, dummy.matrix);
      });
      trunks.instanceMatrix.needsUpdate = true;
      tier1.instanceMatrix.needsUpdate = true;
      tier2.instanceMatrix.needsUpdate = true;
      snowCap.instanceMatrix.needsUpdate = true;
      if (snowCap.instanceColor) snowCap.instanceColor.needsUpdate = true;
      shadowDisc.instanceMatrix.needsUpdate = true;
      courseGroup.add(trunks, tier1, tier2, snowCap, shadowDisc);
    }

    if (rocks.length > 0) {
      const rockMat = new THREE.MeshLambertMaterial({ color: "#5C718D" });
      const rockCapMat = new THREE.MeshLambertMaterial({ color: "#F2F8FF" });
      const rockGeo = new THREE.DodecahedronGeometry(1.0, 0);
      const rockInst = new THREE.InstancedMesh(rockGeo, rockMat, rocks.length);
      const capInst = new THREE.InstancedMesh(new THREE.DodecahedronGeometry(0.86, 0), rockCapMat, rocks.length);
      rocks.forEach((prop, i) => {
        const s = prop.scale;
        // Seat rocks firmly into steep snow hillside (zero overhang!)
        dummy.position.set(prop.x, prop.y - 0.34 * s, prop.z);
        dummy.rotation.set(0.2, prop.rotY, 0.15);
        dummy.scale.set(s * 1.28, s * 0.92, s * 1.12);
        dummy.updateMatrix();
        rockInst.setMatrixAt(i, dummy.matrix);

        dummy.position.set(prop.x, prop.y + 0.04 * s, prop.z);
        dummy.scale.set(s * 1.06, s * 0.48, s * 0.94);
        dummy.updateMatrix();
        capInst.setMatrixAt(i, dummy.matrix);
      });
      rockInst.instanceMatrix.needsUpdate = true;
      capInst.instanceMatrix.needsUpdate = true;
      courseGroup.add(rockInst, capInst);
    }

    if (banners.length > 0) {
      const poleMat = new THREE.MeshLambertMaterial({ color: "#1C263B" });
      const flagMat = new THREE.MeshLambertMaterial({ color: "#FF5333", side: THREE.DoubleSide });
      const poleInst = new THREE.InstancedMesh(new THREE.CylinderGeometry(0.08, 0.1, 4.4, 6), poleMat, banners.length);
      const flagInst = new THREE.InstancedMesh(new THREE.PlaneGeometry(1.5, 0.85), flagMat, banners.length);
      banners.forEach((prop, i) => {
        const s = prop.scale;
        dummy.position.set(prop.x, prop.y + 2.1 * s, prop.z);
        dummy.rotation.set(0, prop.rotY, 0);
        dummy.scale.setScalar(s);
        dummy.updateMatrix();
        poleInst.setMatrixAt(i, dummy.matrix);

        dummy.position.set(prop.x + Math.cos(prop.rotY) * 0.78 * s, prop.y + 3.65 * s, prop.z - Math.sin(prop.rotY) * 0.78 * s);
        dummy.updateMatrix();
        flagInst.setMatrixAt(i, dummy.matrix);
      });
      poleInst.instanceMatrix.needsUpdate = true;
      flagInst.instanceMatrix.needsUpdate = true;
      courseGroup.add(poleInst, flagInst);
    }
  }

  rebuildCourse(initialSim);

  function resize(): void {
    const w = Math.max(1, stage.clientWidth || window.innerWidth || 1280);
    const h = Math.max(1, stage.clientHeight || window.innerHeight || 720);
    camera.aspect = w / h;
    camera.updateProjectionMatrix();
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    renderer.setPixelRatio(dpr);
    renderer.setSize(w, h, false);
    freshCamera = true;
  }
  window.addEventListener("resize", resize);
  resize();

  function projectObjectRef(
    sceneId: string,
    objectId: string,
    kind: string,
    label: string,
    worldCenter: THREE.Vector3,
    radius: number,
  ): ObjectRef {
    tmpProj.copy(worldCenter).project(camera);
    const dist = camera.position.distanceTo(worldCenter);
    if (tmpProj.z < -1 || tmpProj.z > 1 || dist < 0.4) {
      return { sceneId, objectId, kind, label };
    }
    const sx = 0.5 + tmpProj.x * 0.5;
    const sy = 0.5 - tmpProj.y * 0.5;
    const halfH = Math.min(0.42, (radius / Math.max(2.2, dist)) * 0.95);
    const halfW = halfH / Math.max(0.5, camera.aspect);
    const x0 = Math.max(0, Math.min(1, sx - halfW));
    const y0 = Math.max(0, Math.min(1, sy - halfH));
    const x1 = Math.max(0, Math.min(1, sx + halfW));
    const y1 = Math.max(0, Math.min(1, sy + halfH));
    if (x1 - x0 <= 0.002 || y1 - y0 <= 0.002) {
      return { sceneId, objectId, kind, label };
    }
    return {
      sceneId,
      objectId,
      kind,
      label,
      screenBounds: { x: x0, y: y0, w: x1 - x0, h: y1 - y0 },
    };
  }

  function objects(state: AlpineState): ObjectRef[] {
    const entry = entryFor(state.riderId);
    const p = state.player;
    const refs: ObjectRef[] = [
      projectObjectRef(
        state.sceneId,
        "player-rider",
        "player",
        `${entry.name} · ${entry.rideName}`,
        tmpWorld.set(p.x, p.y + 0.95, p.z),
        1.1,
      ),
    ];

    // Nearest upcoming & active ski rings
    const nearbyRings = simRef.rings
      .filter((r) => !r.passed && r.z <= p.z + 10 && r.z >= p.z - 220)
      .sort((a, b) => Math.abs(a.z - p.z) - Math.abs(b.z - p.z))
      .slice(0, 4);
    for (const r of nearbyRings) {
      refs.push(
        projectObjectRef(
          state.sceneId,
          r.id,
          "collectible",
          `雪岭光环 ${r.id}`,
          tmpWorld.set(r.x, r.y, r.z),
          r.radius * 0.78,
        ),
      );
    }

    // Nearest upcoming snow jump ramp
    const nearRamp = simRef.ramps
      .filter((rp) => rp.z <= p.z + 8 && rp.z >= p.z - 160)
      .sort((a, b) => Math.abs(a.z - p.z) - Math.abs(b.z - p.z))[0];
    if (nearRamp) {
      refs.push(
        projectObjectRef(
          state.sceneId,
          nearRamp.id,
          "prop",
          `粉雪跳台 ${nearRamp.id}`,
          tmpWorld.set(nearRamp.x, nearRamp.y + nearRamp.height * 0.5, nearRamp.z),
          nearRamp.width * 0.55,
        ),
      );
    }

    // Summit finish arch
    const finPos = summitArch.group.position;
    refs.push(
      projectObjectRef(
        state.sceneId,
        "summit-arch",
        "goal",
        "雪岭终点门",
        tmpWorld.set(finPos.x, finPos.y + 5.5, finPos.z),
        8.5,
      ),
    );

    return refs;
  }

  function pickAtNormalized(normX: number, normY: number, state: AlpineState): ObjectRef | null {
    if (!Number.isFinite(normX) || !Number.isFinite(normY)) return null;
    ndc.set(normX * 2 - 1, -(normY * 2 - 1));
    raycaster.setFromCamera(ndc, camera);

    const targets: Array<{ id: string; obj: THREE.Object3D }> = [
      { id: "player-rider", obj: rider.root },
      { id: "summit-arch", obj: summitArch.group },
      ...ringViews.map((rv) => ({ id: rv.ring.id, obj: rv.group })),
      ...rampGroups.map((rg) => ({ id: rg.id, obj: rg.group })),
    ];

    const refs = objects(state);
    const refById = new Map(refs.map((r) => [r.objectId, r]));

    let bestDist = Infinity;
    let bestId: string | null = null;
    for (const t of targets) {
      const hits = raycaster.intersectObject(t.obj, true);
      if (hits.length > 0 && hits[0]!.distance < bestDist) {
        bestDist = hits[0]!.distance;
        bestId = t.id;
      }
    }
    if (bestId && refById.has(bestId)) return refById.get(bestId)!;

    // Fallback to screen bounds overlap
    for (const ref of refs) {
      const b = ref.screenBounds;
      if (!b) continue;
      if (normX >= b.x && normX <= b.x + b.w && normY >= b.y && normY <= b.y + b.h) {
        return ref;
      }
    }
    return null;
  }

  function updateSelectionRing(state: AlpineState): void {
    if (!selectedObjectId) {
      selectionRing.visible = false;
      return;
    }
    let targetPos: THREE.Vector3 | null = null;
    let radius = 1.4;
    if (selectedObjectId === "player-rider") {
      targetPos = tmpWorld.set(state.player.x, state.player.y + 1.0, state.player.z);
      radius = 1.25;
    } else if (selectedObjectId === "summit-arch") {
      targetPos = tmpWorld.copy(summitArch.group.position).add(new THREE.Vector3(0, 5.5, 0));
      radius = 7.5;
    } else {
      const rv = ringViews.find((r) => r.ring.id === selectedObjectId);
      if (rv) {
        targetPos = tmpWorld.set(rv.ring.x, rv.ring.y, rv.ring.z);
        radius = rv.ring.radius * 0.9;
      } else {
        const rg = rampGroups.find((r) => r.id === selectedObjectId);
        if (rg) {
          targetPos = tmpWorld.set(rg.ramp.x, rg.ramp.y + rg.ramp.height * 0.6, rg.ramp.z);
          radius = rg.ramp.width * 0.55;
        }
      }
    }
    if (!targetPos) {
      selectionRing.visible = false;
      return;
    }
    selectionRing.visible = true;
    selectionRing.position.copy(targetPos);
    selectionRing.scale.setScalar(radius);
    selectionRing.lookAt(camera.position);
  }

  return {
    renderer: "webgl2",
    ready: rider.ready,
    async setRider(id: RiderId, triggerBurst = false) {
      await rider.setRider(id);
      const p = simRef.state.player;
      tmpPlayerPos.set(p.x, p.y, p.z);
      if (simRef.state.riderId !== id) return;
      if (triggerBurst) {
        vfx.triggerSwapBurst(tmpPlayerPos, id, simRef.tuning.vfxIntensity);
      } else {
        vfx.setRider(id);
      }
    },
    setSelectedObjectId(objectId: string | null) {
      selectedObjectId = objectId;
    },
    triggerRingBurst(ringId?: string) {
      const ring = ringId ? simRef.rings.find((r) => r.id === ringId) : null;
      if (ring) {
        tmpWorld.set(ring.x, ring.y, ring.z);
      } else {
        const p = simRef.state.player;
        tmpWorld.set(p.x, p.y + 1.0, p.z);
      }
      vfx.triggerRingBurst(tmpWorld, simRef.tuning.vfxIntensity);
    },
    triggerJumpBurst() {
      const p = simRef.state.player;
      vfx.triggerJumpBurst(tmpWorld.set(p.x, p.y, p.z), simRef.tuning.vfxIntensity);
    },
    triggerLandingBurst(impact: number) {
      const p = simRef.state.player;
      vfx.triggerLandingBurst(tmpWorld.set(p.x, p.y, p.z), impact);
    },
    rebuildCourse,
    reset(sim: AlpineDriftSim) {
      simRef = sim;
      rebuildCourse(sim);
      snowTrack.reset();
      vfx.reset();
      freshCamera = true;
      prevPhase = "";
    },
    render(sim: AlpineDriftSim, dt: number, tuning: AlpineTuning, poseOverride?: Readonly<PlayerPose>) {
      simRef = sim;
      const state = sim.state;
      const p = poseOverride ?? state.player;
      const paused = state.phase === "paused";
      const motionDt = paused ? 0 : Math.min(Math.max(dt, 0), 0.08);
      elapsed += motionDt;

      // Position & orient rider directly along mountain slope + heading yaw (crisp +0.05m snow clearance)
      const groundUnderRider = terrainHeight(p.x, p.z);
      const renderY = Math.max(p.y, groundUnderRider) + 0.05;
      rider.root.position.set(p.x, renderY, p.z);
      rider.root.rotation.set(p.pitch, p.yaw, 0);

      // Update dynamic terrain contact shadow beneath rider
      terrainUniforms.uPlayerPos.value.set(p.x, groundUnderRider, p.z);
      terrainUniforms.uPlayerAlt.value = Math.max(0, renderY - groundUnderRider);

      rider.update(
        {
          speed: p.speed,
          carveAngle: p.carveAngle,
          yaw: p.yaw,
          pitch: p.pitch,
          grounded: p.grounded,
          boosting: p.boosting,
          airTime: p.airTime,
          spinAngle: p.spinAngle,
          landingImpact: p.landingImpact,
          boostCharge: state.boostCharge,
          phase: state.phase,
          time: elapsed,
          reducedMotion: tuning.reducedMotion,
        },
        motionDt,
      );

      // Update snow carving trench when actively snowboarding on snow
      if (state.phase === "playing") {
        snowTrack.push(p.x, p.y, p.z, p.yaw, p.grounded);
      }

      // Update v2.1 VFX (3-layer seated jetpack cones, 6 bespoke SDF hero sparks, powder snow spray, rings)
      const nozzles = rider.getNozzleWorldPoses();
      rider.getBoardEdgeWorldPos(p.carveAngle, tmpEdgePos);
      vfx.update({
        riderId: state.riderId,
        playerPos: tmpPlayerPos.set(p.x, p.y, p.z),
        playerVel: tmpPlayerVel.set(p.vx, p.vy, p.vz),
        carveAngle: p.carveAngle,
        speed: p.speed,
        grounded: p.grounded && state.phase === "playing",
        boosting: p.boosting && state.phase === "playing",
        nozzles,
        boardEdgePos: tmpEdgePos,
        vfxIntensity: tuning.vfxIntensity,
        time: elapsed,
        dt: motionDt,
      });

      // Animate ski rings & summit crystal
      for (let i = 0; i < ringViews.length; i++) {
        const rv = ringViews[i]!;
        rv.innerMesh.rotation.z = elapsed * (rv.ring.passed ? 3.5 : 1.45) + i * 0.7;
        if (rv.ring.passed && !rv.passed) {
          rv.passed = true;
          rv.innerMat.color.set("#62FFC1");
          rv.innerMat.emissive.set("#1FE898");
          rv.innerMat.emissiveIntensity = 1.6;
        }
        const scale = rv.ring.passed ? 1.12 : 1.0 + 0.03 * Math.sin(elapsed * 3.0 + i);
        rv.group.scale.setScalar(scale);
      }
      summitArch.crystal.rotation.y = elapsed * 1.3;
      summitArch.crystal.position.y = 13.3 + Math.sin(elapsed * 2.2) * 0.35;

      // Dynamic camera: Heroic 3/4 showcase on Menu, exhilarating downhill chase in Play, victory orbit on Cleared
      const isPortrait = camera.aspect < 0.85;
      const reduced = tuning.reducedMotion;
      let targetFov = isPortrait ? 60 : 52;

      if (state.phase === "menu") {
        // Heroic 3/4 FRONT low-angle showcase (vivid cobalt sky & jagged alpine peaks framing shoulders!)
        const sway = reduced ? 0 : Math.sin(elapsed * 0.42) * 0.16;
        const radius = isPortrait ? 3.85 : 3.18;
        const angle = (isPortrait ? 0.44 : 0.56) + sway;
        nextCamPos.set(
          p.x + Math.sin(angle) * radius,
          renderY + (isPortrait ? 1.28 : 1.02),
          p.z - Math.cos(angle) * radius,
        );
        // Desktop: shift aim toward camera-left (+cos, +sin) so hero stands in unobstructed right half!
        // Mobile portrait: shift aim lower so hero stands cleanly in upper 50% ABOVE title & hero dock!
        const leftShift = isPortrait ? 0 : 0.84;
        nextCamAim.set(
          p.x + Math.cos(angle) * leftShift,
          renderY + (isPortrait ? 0.38 : 1.02),
          p.z + Math.sin(angle) * leftShift,
        );
        targetFov = isPortrait ? 48 : 42;
      } else if (state.phase === "paused") {
        // Tab hero-drawer / Pause: heroic 3/4 front-right showcase safely above snow (NEVER top-down or clipped!)
        const angle = 0.58;
        const radius = isPortrait ? 4.0 : 3.45;
        nextCamPos.set(
          p.x + Math.sin(angle) * radius,
          Math.max(renderY + 1.45, terrainHeight(p.x + Math.sin(angle) * radius, p.z - Math.cos(angle) * radius) + 1.1),
          p.z - Math.cos(angle) * radius,
        );
        nextCamAim.set(p.x, renderY + 0.95, p.z);
        targetFov = 44;
      } else if (state.phase === "cleared") {
        const orbit = reduced ? 0.85 : elapsed * 0.55;
        nextCamPos.set(p.x + Math.sin(orbit) * 5.2, renderY + 2.3, p.z - Math.cos(orbit) * 5.2);
        nextCamAim.set(p.x, renderY + 1.1, p.z);
        targetFov = 46;
      } else {
        // Tight heroic downhill chase cam (fills 22-28% height in both ski & boost, frames cobalt sky + rings!)
        const speedNorm = THREE.MathUtils.clamp((p.speed - 14) / 34, 0, 1.25);
        const boostKick = p.boosting ? 1 : 0;
        const camYaw = p.yaw * 0.38;
        const chaseDist = (isPortrait ? 4.75 : 3.82) + speedNorm * 0.48 + boostKick * 0.14;
        const chaseHeight = (isPortrait ? 2.15 : 1.66) + speedNorm * 0.10;
        const lateralOffset = reduced ? 0 : p.carveAngle * 0.62;
        const forwardLook = 16.5 + speedNorm * 4.5;

        nextCamPos.set(
          p.x + Math.sin(camYaw) * chaseDist - lateralOffset,
          renderY + chaseHeight,
          p.z + Math.cos(camYaw) * chaseDist,
        );
        // Keep chase camera safely above snow without skyrocketing onto valley walls
        const camGround = terrainHeight(nextCamPos.x, nextCamPos.z);
        if (nextCamPos.y < camGround + 1.05) nextCamPos.y = Math.min(renderY + 3.2, camGround + 1.05);

        const lookZ = p.z - Math.cos(camYaw) * forwardLook;
        const lookX = p.x - Math.sin(camYaw) * forwardLook + lateralOffset * 0.45;
        const slopeAheadY = terrainHeight(lookX, lookZ);
        nextCamAim.set(
          lookX,
          Math.max(slopeAheadY + 2.1, renderY - 0.85) + (boostKick ? 0.35 : 0),
          lookZ,
        );
        targetFov = (isPortrait ? 56 : 51) + (reduced ? 0 : speedNorm * 5.5 + boostKick * 4.0);
      }

      const snapCam = freshCamera || prevPhase !== state.phase;
      const lerpFactor = snapCam ? 1 : 1 - Math.exp(-(state.phase === "menu" ? 5.5 : 8.5) * Math.max(dt, 1 / 120));
      camPos.lerp(nextCamPos, lerpFactor);
      camAim.lerp(nextCamAim, lerpFactor);

      camera.position.copy(camPos);
      camera.lookAt(camAim);
      if (state.phase === "playing" && !reduced) {
        camera.rotation.z += -p.carveAngle * 0.055;
      }
      if (Math.abs(camera.fov - targetFov) > 0.05) {
        camera.fov += (targetFov - camera.fov) * (snapCam ? 1 : Math.min(1, dt * 7));
        camera.updateProjectionMatrix();
      }
      camera.updateMatrixWorld(true);

      // Keep sky dome & directional shadow frustum centered on rider
      skyDome.position.copy(camera.position);
      sun.position.set(p.x + SUN_DIR.x * 55, p.y + SUN_DIR.y * 55, p.z + SUN_DIR.z * 55);
      sun.target.position.set(p.x, p.y, p.z - 12);
      sun.target.updateMatrixWorld(true);

      updateSelectionRing(state);
      prevPhase = state.phase;
      freshCamera = false;

      renderer.render(scene, camera);
    },
    objects,
    pickAtNormalized,
    dispose() {
      window.removeEventListener("resize", resize);
      clearCourseGroup();
      rider.dispose();
      vfx.dispose();
      snowTrack.dispose();
      rampTex.dispose();
      rampDeckMat.dispose();
      rampSideMat.dispose();
      terrainMesh.geometry.dispose();
      (terrainMesh.material as THREE.Material).dispose();
      skyDome.geometry.dispose();
      (skyDome.material as THREE.Material).dispose();
      renderer.dispose();
    },
  };
}
