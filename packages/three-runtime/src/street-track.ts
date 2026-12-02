import * as THREE from "three";
import type { SplineRoadTrack } from "./arcade-car-physics.js";
import { createSeededRng, validateGeometryCount } from "./physics.js";

export interface WetAsphaltRoadHandle {
  readonly group: THREE.Group;
  update(
    time: number,
    heroGlow?: { x: number; y: number; z: number; intensity?: number; colorHex?: number },
  ): void;
  dispose(): void;
}

/**
 * Generates a rain-slick midnight neon highway mesh directly from a SplineRoadTrack:
 * glossy specular asphalt with animated neon lane markers, puddle reflections,
 * glowing cyan/magenta jersey barrier strips, and overhead neon highway gantries.
 */
export function createWetAsphaltRoad(
  scene: THREE.Scene,
  track: SplineRoadTrack,
  opts?: { readonly seed?: number },
): WetAsphaltRoadHandle {
  const group = new THREE.Group();
  const frames = track.getFrames();
  const count = frames.length;
  const ringCount = track.closed ? count + 1 : count;
  const hw = track.roadHalfWidth;

  // Build road ribbon geometry (4 vertices per cross-section: left shoulder, left edge, right edge, right shoulder)
  const positions = new Float32Array(ringCount * 2 * 3);
  const normals = new Float32Array(ringCount * 2 * 3);
  const uvs = new Float32Array(ringCount * 2 * 2);
  const indices: number[] = [];

  for (let i = 0; i < ringCount; i++) {
    const f = frames[i % count]!;
    const sDist = i === count ? track.totalLength : f.s;
    const bankSin = Math.sin(f.bank);
    const bankCos = Math.cos(f.bank);

    const lx = f.x - f.rx * hw;
    const ly = f.y - bankSin * hw;
    const lz = f.z - f.rz * hw;

    const rx = f.x + f.rx * hw;
    const ry = f.y + bankSin * hw;
    const rz = f.z + f.rz * hw;

    const v0 = i * 2;
    positions[v0 * 3] = lx;
    positions[v0 * 3 + 1] = ly;
    positions[v0 * 3 + 2] = lz;
    positions[(v0 + 1) * 3] = rx;
    positions[(v0 + 1) * 3 + 1] = ry;
    positions[(v0 + 1) * 3 + 2] = rz;

    for (const k of [0, 1]) {
      normals[(v0 + k) * 3] = -f.rx * bankSin;
      normals[(v0 + k) * 3 + 1] = bankCos;
      normals[(v0 + k) * 3 + 2] = -f.rz * bankSin;
    }

    uvs[v0 * 2] = 0;
    uvs[v0 * 2 + 1] = sDist * 0.08;
    uvs[(v0 + 1) * 2] = 1;
    uvs[(v0 + 1) * 2 + 1] = sDist * 0.08;

    if (i > 0) {
      const a = (i - 1) * 2;
      const b = a + 1;
      const c = i * 2;
      const d = c + 1;
      // Upward-facing CCW winding (+Y normal so FrontSide NEVER backface-culls the road!)
      indices.push(a, b, c, b, d, c);
    }
  }

  const roadGeo = new THREE.BufferGeometry();
  roadGeo.setAttribute("position", new THREE.BufferAttribute(positions, 3));
  roadGeo.setAttribute("normal", new THREE.BufferAttribute(normals, 3));
  roadGeo.setAttribute("uv", new THREE.BufferAttribute(uvs, 2));
  roadGeo.setIndex(indices);

  const roadMat = new THREE.ShaderMaterial({
    side: THREE.DoubleSide,
    uniforms: {
      uTime: { value: 0 },
      uFogColor: { value: new THREE.Color(0x0b1024) },
      uFogDensity: { value: 0.0028 },
      uCarGlowPos: { value: new THREE.Vector4(0, 0, 0, 0) },
      uCarGlowColor: { value: new THREE.Color(0x22d3ee) },
    },
    vertexShader: /* glsl */ `
      varying vec2 vUv;
      varying vec3 vWorldPos;
      varying vec3 vNormal;
      void main() {
        vUv = uv;
        vec4 wp = modelMatrix * vec4(position, 1.0);
        vWorldPos = wp.xyz;
        vNormal = normalize(mat3(modelMatrix) * normal);
        gl_Position = projectionMatrix * viewMatrix * wp;
      }
    `,
    fragmentShader: /* glsl */ `
      uniform float uTime;
      uniform vec3 uFogColor;
      uniform float uFogDensity;
      uniform vec4 uCarGlowPos;
      uniform vec3 uCarGlowColor;
      varying vec2 vUv;
      varying vec3 vWorldPos;
      varying vec3 vNormal;

      float hash21(vec2 p) {
        p = fract(p * vec2(234.34, 435.345));
        p += dot(p, p + 34.23);
        return fract(p.x * p.y);
      }

      float noise(vec2 p) {
        vec2 i = floor(p);
        vec2 f = fract(p);
        f = f * f * (3.0 - 2.0 * f);
        return mix(
          mix(hash21(i), hash21(i + vec2(1.0, 0.0)), f.x),
          mix(hash21(i + vec2(0.0, 1.0)), hash21(i + vec2(1.0, 1.0)), f.x),
          f.y
        );
      }

      void main() {
        float u = vUv.x;
        float v = vUv.y;

        // Rain-slick wet asphalt puddle roughness pattern with sharp longitudinal specular streaks
        float grain = noise(vec2(u * 46.0, v * 16.0));
        float puddleMask = smoothstep(0.38, 0.70, noise(vec2(u * 7.0, v * 1.15)) * 0.65 + noise(vec2(u * 18.0, v * 0.65)) * 0.35);
        float streakNoise = noise(vec2(u * 26.0, v * 0.55));
        vec3 base = mix(vec3(0.036, 0.044, 0.072), vec3(0.068, 0.084, 0.135), grain * 0.5);

        // Crisp wet specular neon reflections from side rails & overhead gantries (no muddy banding!)
        vec3 V = normalize(cameraPosition - vWorldPos);
        float fresnel = pow(max(1.0 - clamp(dot(vNormal, V), 0.0, 1.0), 0.0), 3.2);
        vec3 cyanGlow = vec3(0.06, 0.72, 0.96);
        vec3 magentaGlow = vec3(0.96, 0.16, 0.58);
        vec3 amberGlow = vec3(1.0, 0.72, 0.28);

        float leftRailRefl = exp(-u * 6.5) * (0.45 + 0.55 * streakNoise);
        float rightRailRefl = exp(-(1.0 - u) * 6.5) * (0.45 + 0.55 * streakNoise);
        float lampColumn = pow(max(0.0, sin(v * 0.95 + 0.4)), 14.0) * smoothstep(0.15, 0.5, 1.0 - abs(u - 0.5) * 1.4);
        vec3 reflection = cyanGlow * leftRailRefl * 0.72 + magentaGlow * rightRailRefl * 0.72 + amberGlow * lampColumn * 0.48;
        base += reflection * puddleMask * (0.26 + fresnel * 0.95);

        // Crisp glowing road markings: edge neon borders + dashed center lane dividers
        float leftEdge = 1.0 - smoothstep(0.025, 0.045, u);
        float rightEdge = smoothstep(0.955, 0.975, u);
        float dash = step(0.45, fract(v * 0.65));
        float centerDouble = ((1.0 - smoothstep(0.005, 0.015, abs(u - 0.489))) +
          (1.0 - smoothstep(0.005, 0.015, abs(u - 0.511)))) * 0.82;
        float laneL = (1.0 - smoothstep(0.004, 0.010, abs(u - 0.26))) * dash;
        float laneR = (1.0 - smoothstep(0.004, 0.010, abs(u - 0.74))) * dash;

        base = mix(base, cyanGlow * 1.3, leftEdge * 0.9);
        base = mix(base, magentaGlow * 1.3, rightEdge * 0.9);
        base = mix(base, amberGlow * 1.08, clamp(centerDouble, 0.0, 1.0));
        base = mix(base, vec3(0.75, 0.92, 1.0), clamp(laneL + laneR, 0.0, 1.0) * 0.6);

        // Refined compact start/finish checkered strip near v == 0 (never washes out HUD!)
        if (v < 0.14) {
          float chk = mod(floor(u * 16.0) + floor(v * 22.0), 2.0);
          base = mix(base, mix(vec3(0.07, 0.09, 0.14), vec3(0.84, 0.88, 0.95), chk), 0.68);
        }

        // Seamless feathered shader underglow directly on rain-slick asphalt (ZERO flat quad edges!)
        if (uCarGlowPos.w > 0.01) {
          vec2 dCar = vWorldPos.xz - uCarGlowPos.xz;
          float carDist = length(dCar);
          float verticalFalloff = 1.0 - smoothstep(0.8, 3.0, abs(vWorldPos.y - uCarGlowPos.y));
          float underGlow = exp(-carDist * carDist * 0.19) * uCarGlowPos.w * verticalFalloff * (0.65 + 0.55 * puddleMask);
          base += uCarGlowColor * underGlow;
        }

        float dist = length(cameraPosition - vWorldPos);
        float fogDepth = dist * uFogDensity;
        float fogFactor = 1.0 - exp(-fogDepth * fogDepth);
        base = mix(base, uFogColor, clamp(fogFactor, 0.0, 1.0));

        gl_FragColor = vec4(base, 1.0);
        #include <colorspace_fragment>
      }
    `,
  });

  const roadMesh = new THREE.Mesh(roadGeo, roadMat);
  roadMesh.receiveShadow = true;
  group.add(roadMesh);

  // Continuous sleek extruded guardrails & neon edge ribbons along both sides (ZERO floating bricks!)
  const makeRailRibbon = (side: -1 | 1, yBot: number, yTop: number, latOffset: number): THREE.BufferGeometry => {
    const pos = new Float32Array(ringCount * 2 * 3);
    const idx: number[] = [];
    for (let i = 0; i < ringCount; i++) {
      const f = frames[i % count]!;
      const lat = side * (hw + latOffset);
      const px = f.x + f.rx * lat;
      const py = f.y + Math.sin(f.bank) * lat;
      const pz = f.z + f.rz * lat;
      const v0 = i * 2;
      pos[v0 * 3] = px;
      pos[v0 * 3 + 1] = py + yBot;
      pos[v0 * 3 + 2] = pz;
      pos[(v0 + 1) * 3] = px;
      pos[(v0 + 1) * 3 + 1] = py + yTop;
      pos[(v0 + 1) * 3 + 2] = pz;
      if (i > 0) {
        const a = (i - 1) * 2;
        const b = a + 1;
        const c = i * 2;
        const d = c + 1;
        idx.push(a, c, b, b, c, d);
      }
    }
    const g = new THREE.BufferGeometry();
    g.setAttribute("position", new THREE.BufferAttribute(pos, 3));
    g.setIndex(idx);
    g.computeVertexNormals();
    return g;
  };

  const railMat = new THREE.MeshStandardMaterial({
    color: 0x162033,
    metalness: 0.72,
    roughness: 0.3,
    side: THREE.DoubleSide,
  });
  const railGeoL = makeRailRibbon(-1, -0.95, 1.05, 0.35);
  const railGeoR = makeRailRibbon(1, -0.95, 1.05, 0.35);
  const neonGeoL = makeRailRibbon(-1, 0.62, 0.84, 0.28);
  const neonGeoR = makeRailRibbon(1, 0.62, 0.84, 0.28);
  const neonMatL = new THREE.MeshBasicMaterial({ color: 0x22d3ee, side: THREE.DoubleSide });
  const neonMatR = new THREE.MeshBasicMaterial({ color: 0xf43f5e, side: THREE.DoubleSide });
  group.add(
    new THREE.Mesh(railGeoL, railMat),
    new THREE.Mesh(railGeoR, railMat),
    new THREE.Mesh(neonGeoL, neonMatL),
    new THREE.Mesh(neonGeoR, neonMatR),
  );

  // Photoreal moody architectural glass curtain-wall facade texture (ZERO garish disco confetti!)
  let windowTex: THREE.CanvasTexture | null = null;
  if (typeof document !== "undefined") {
    const c = document.createElement("canvas");
    c.width = 256;
    c.height = 512;
    const ctx = c.getContext("2d");
    if (ctx) {
      ctx.fillStyle = "#060a14";
      ctx.fillRect(0, 0, 256, 512);
      // Subtle dark architectural mullion grid
      ctx.fillStyle = "#0b1324";
      for (let x = 0; x < 256; x += 16) ctx.fillRect(x, 0, 2, 512);
      for (let y = 0; y < 512; y += 10) ctx.fillRect(0, y, 256, 2);

      const texRng = createSeededRng((opts?.seed ?? 42) ^ 0x55aa);
      for (let row = 0; row < 50; row++) {
        // Group adjacent office windows into realistic floor bands
        const floorActive = texRng() > 0.36;
        const floorHue = texRng();
        for (let col = 0; col < 16; col++) {
          if (!floorActive && texRng() > 0.14) continue;
          const r = texRng();
          if (r > 0.48) {
            ctx.fillStyle =
              floorHue < 0.52
                ? r > 0.82
                  ? "#8ec8e8"
                  : "#5a8eb2"
                : floorHue < 0.84
                  ? r > 0.82
                    ? "#e0c492"
                    : "#a68a62"
                  : r > 0.92
                    ? "#66c2d8"
                    : "#466e8a";
            ctx.fillRect(3 + col * 16, 3 + row * 10, 11, 5);
          }
        }
      }
      windowTex = new THREE.CanvasTexture(c);
      windowTex.wrapS = windowTex.wrapT = THREE.RepeatWrapping;
      windowTex.repeat.set(1, 2.5);
      windowTex.colorSpace = THREE.SRGBColorSpace;
    }
  }

  // Midnight city skyline skyscrapers firmly grounded below any viaduct deck & strictly outside curves!
  let minTrackY = Infinity;
  for (const f of frames) {
    if (f.y < minTrackY) minTrackY = f.y;
  }
  const cityGroundY = Math.min(-42, minTrackY - 36);

  const rng = createSeededRng((opts?.seed ?? 42) ^ 0x9931a);
  const dummy = new THREE.Object3D();
  const bldgCount = 110;
  const bldgGeo = new THREE.BoxGeometry(1, 1, 1);
  const bldgMat = new THREE.MeshStandardMaterial({
    color: 0x162238,
    map: windowTex,
    emissive: 0xffffff,
    emissiveMap: windowTex,
    emissiveIntensity: 0.56,
    roughness: 0.42,
    metalness: 0.45,
  });
  const bldgs = new THREE.InstancedMesh(bldgGeo, bldgMat, bldgCount);
  const bldgColor = new THREE.Color();
  const footprintPoint = new THREE.Vector3();
  const footprintCorners = [[-0.5, -0.5], [0.5, -0.5], [0.5, 0.5], [-0.5, 0.5]] as const;
  function footprintOverlapsRoad(width: number, depth: number): boolean {
    const overlaps = (x: number, z: number, margin: number) => {
      footprintPoint.set(x, 0, z).applyMatrix4(dummy.matrix);
      const road = track.projectPoint(footprintPoint.x, footprintPoint.z);
      return Math.hypot(footprintPoint.x - road.centerX, footprintPoint.z - road.centerZ) < hw + 6.5 + margin;
    };
    if (overlaps(0, 0, 0)) return true;
    for (const [i, a] of footprintCorners.entries()) {
      const b = footprintCorners[(i + 1) % footprintCorners.length]!;
      const length = a[0] === b[0] ? depth : width;
      const steps = Math.ceil(length / 2);
      for (let j = 0; j < steps; j++) {
        const t = j / steps;
        if (overlaps(a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, 1)) return true;
      }
    }
    return false;
  }
  let bIdx = 0;
  for (let i = 0; i < count && bIdx < bldgCount; i += Math.max(1, Math.floor(count / 60))) {
    const f = frames[i]!;
    for (const side of [-1, 1]) {
      if (bIdx >= bldgCount) break;
      const bw = 10 + rng() * 16;
      const bd = 10 + rng() * 16;
      const topAboveRoad = 26 + rng() * 82;
      const halfFootprint = Math.hypot(bw, bd) * 0.5;
      const dist = hw + halfFootprint + 12 + rng() * 34;
      const bx = f.x + f.rx * side * dist;
      const bz = f.z + f.rz * side * dist;
      // Anchor base cleanly at cityGroundY so NO skyscraper ever floats under elevated curves!
      const topY = f.y + topAboveRoad;
      const totalH = Math.max(32, topY - cityGroundY);
      dummy.position.set(bx, cityGroundY + totalH * 0.5, bz);
      dummy.rotation.set(0, f.heading, 0);
      dummy.scale.set(bw, totalH, bd);
      dummy.updateMatrix();
      if (footprintOverlapsRoad(bw, bd)) continue;
      bldgs.setMatrixAt(bIdx, dummy.matrix);
      const tint = rng();
      bldgColor.setHex(tint < 0.4 ? 0x8ea8c6 : tint < 0.72 ? 0x9bb6d2 : tint < 0.9 ? 0xa2abc4 : 0xb8aa9c);
      bldgs.setColorAt(bIdx, bldgColor);
      bIdx += 1;
    }
  }
  bldgs.count = bIdx;
  bldgs.instanceMatrix.needsUpdate = true;
  if (bldgs.instanceColor) bldgs.instanceColor.needsUpdate = true;
  group.add(bldgs);

  // Bold illuminated neon highway gantries anchored cleanly into the viaduct side beams every ~100m
  const gantryStep = Math.max(10, Math.floor(count / 12));
  const postGeo = new THREE.BoxGeometry(1.1, 10.6, 1.1);
  const collarGeo = new THREE.BoxGeometry(1.8, 0.7, 1.8);
  const beamGeo = new THREE.BoxGeometry(hw * 2 + 2.4, 1.4, 1.1);
  const glowBarGeo = new THREE.BoxGeometry(hw * 2 + 1.2, 0.42, 0.38);
  const postMat = new THREE.MeshStandardMaterial({ color: 0x1e293b, metalness: 0.72, roughness: 0.3 });
  const glowMatCyan = new THREE.MeshBasicMaterial({ color: 0x38bdf8 });
  const glowMatPink = new THREE.MeshBasicMaterial({ color: 0xf43f5e });

  for (let i = 0; i < count; i += gantryStep) {
    const f = frames[i]!;
    const gantry = new THREE.Group();
    gantry.position.set(f.x, f.y, f.z);
    gantry.rotation.y = f.heading;
    const crossSlope = Math.sin(f.bank);
    const bankAngle = Math.atan(crossSlope);

    for (const side of [-1, 1]) {
      const lateral = side * (hw + 0.35);
      const deckY = crossSlope * lateral;
      const collar = new THREE.Mesh(collarGeo, postMat);
      collar.name = "Gantry deck collar";
      collar.position.set(lateral, deckY, 0);
      collar.rotation.z = bankAngle;
      const post = new THREE.Mesh(postGeo, postMat);
      post.position.set(lateral, deckY + 5.3, 0);
      gantry.add(collar, post);
    }
    const beam = new THREE.Mesh(beamGeo, postMat);
    beam.position.set(0, 10.6, 0);
    beam.rotation.z = bankAngle;
    const glow = new THREE.Mesh(glowBarGeo, (i / gantryStep) % 2 === 0 ? glowMatCyan : glowMatPink);
    glow.position.set(0, 10.1, 0.55);
    glow.rotation.z = bankAngle;
    gantry.add(beam, glow);
    group.add(gantry);
  }

  scene.add(group);

  return {
    group,
    update(time: number, heroGlow?: { x: number; y: number; z: number; intensity?: number; colorHex?: number }) {
      roadMat.uniforms.uTime!.value = time;
      if (heroGlow) {
        (roadMat.uniforms.uCarGlowPos!.value as THREE.Vector4).set(
          heroGlow.x,
          heroGlow.y,
          heroGlow.z,
          heroGlow.intensity ?? 0.85,
        );
        if (heroGlow.colorHex !== undefined) {
          (roadMat.uniforms.uCarGlowColor!.value as THREE.Color).setHex(heroGlow.colorHex);
        }
      } else {
        (roadMat.uniforms.uCarGlowPos!.value as THREE.Vector4).w = 0;
      }
      if (scene.fog instanceof THREE.FogExp2) {
        (roadMat.uniforms.uFogColor!.value as THREE.Color).copy(scene.fog.color);
        roadMat.uniforms.uFogDensity!.value = scene.fog.density;
      }
    },
    dispose() {
      scene.remove(group);
      roadGeo.dispose();
      roadMat.dispose();
      railGeoL.dispose();
      railGeoR.dispose();
      railMat.dispose();
      neonGeoL.dispose();
      neonGeoR.dispose();
      neonMatL.dispose();
      neonMatR.dispose();
      windowTex?.dispose();
      bldgs.dispose();
      bldgGeo.dispose();
      bldgMat.dispose();
      postGeo.dispose();
      collarGeo.dispose();
      beamGeo.dispose();
      glowBarGeo.dispose();
      postMat.dispose();
      glowMatCyan.dispose();
      glowMatPink.dispose();
    },
  };
}

export interface DualSkidMarksHandle {
  readonly mesh: THREE.Mesh;
  stamp(x: number, y: number, z: number, heading: number, intensity: number, bank?: number, trackS?: number): void;
  breakTrack?(): void;
  pointCount(): number;
  reset(): void;
  dispose(): void;
}

type SkidVertex = [number, number, number];
interface TireContact {
  x: number;
  y: number;
  z: number;
  rightX: number;
  rightZ: number;
  crossSlope: number;
  trackS: number | undefined;
  incoming?: { x: number; z: number; length: number };
  edges?: [SkidVertex, SkidVertex];
}

interface SkidSpan {
  start: TireContact;
  end: TireContact;
  hot: boolean;
}

/**
 * Continuous velocity-aligned dual-ribbon rubber tire skid mark system for high-speed street drifting.
 * Connects each rear wheel's actual contact patch smoothly along its true motion path (ZERO claw-mark fanning or sawtooth stepping!).
 */
export function createDualTireSkidSystem(
  scene: THREE.Scene,
  opts?: { readonly maxMarks?: number; readonly wheelTrackHalf?: number; readonly tireWidth?: number; readonly track?: SplineRoadTrack },
): DualSkidMarksHandle & { breakTrack(): void } {
  const maxSegments = Math.max(2, validateGeometryCount(opts?.maxMarks ?? 420, "Skid maxMarks", 1, 65_536));
  const wheelHalf = opts?.wheelTrackHalf ?? 0.82;
  const halfTire = (opts?.tireWidth ?? 0.28) * 0.5;
  if (![wheelHalf, halfTire].every(v => Number.isFinite(v) && v > 0)) {
    throw new RangeError("Skid wheelTrackHalf and tireWidth must be finite and positive");
  }

  // A disconnected span can use four vertices. Adjacent spans share the two vertices at their joint.
  const positions = new Float32Array(maxSegments * 4 * 3);
  const colors = new Float32Array(maxSegments * 4 * 3);
  const indices = new Uint32Array(maxSegments * 6);

  const geo = new THREE.BufferGeometry();
  const posAttr = new THREE.BufferAttribute(positions, 3);
  posAttr.setUsage(THREE.DynamicDrawUsage);
  const colAttr = new THREE.BufferAttribute(colors, 3);
  colAttr.setUsage(THREE.DynamicDrawUsage);
  geo.setAttribute("position", posAttr);
  geo.setAttribute("color", colAttr);
  const indexAttr = new THREE.BufferAttribute(indices, 1).setUsage(THREE.DynamicDrawUsage);
  geo.setIndex(indexAttr);
  geo.setDrawRange(0, 0);

  const mat = new THREE.MeshBasicMaterial({
    vertexColors: true,
    transparent: true,
    opacity: 0.72,
    depthWrite: false,
    side: THREE.DoubleSide,
    polygonOffset: true,
    polygonOffsetFactor: -2,
    polygonOffsetUnits: -2,
  });

  const mesh = new THREE.Mesh(geo, mat);
  mesh.userData.pressmakeRole = "vfx";
  mesh.frustumCulled = false;
  mesh.renderOrder = 3;
  scene.add(mesh);

  let segCursor = 0;
  let activeSegs = 0;
  let totalStamped = 0;
  const spans: SkidSpan[] = [];
  const prevWheel: [TireContact | null, TireContact | null] = [null, null];
  const breakTrack = () => { prevWheel[0] = prevWheel[1] = null; };

  function placeEdges(point: TireContact, offsetX: number, offsetZ: number): void {
    const edge = (sign: number): SkidVertex => {
      const x = point.x + offsetX * sign;
      const z = point.z + offsetZ * sign;
      const planarY = point.y + point.crossSlope * (point.rightX * offsetX + point.rightZ * offsetZ) * sign;
      const deck = opts?.track?.projectPoint(x, z, point.trackS, planarY);
      return [x, (deck?.roadHeight ?? planarY) + 0.045, z];
    };
    point.edges = [edge(-1), edge(1)];
  }

  function rebuildGeometry(): void {
    const vertices = new Map<TireContact, number>();
    const vertexPair = (point: TireContact, hot: boolean): number => {
      const packed = vertices.get(point);
      if (packed !== undefined) return packed;
      const start = vertices.size * 2;
      const color = hot ? [0.16, 0.08, 0.05] : [0.03, 0.04, 0.07];
      for (const [i, edge] of point.edges!.entries()) {
        positions.set(edge, (start + i) * 3);
        colors.set(color, (start + i) * 3);
      }
      vertices.set(point, start);
      return start;
    };
    const oldest = segCursor - activeSegs;
    for (let i = 0; i < activeSegs; i++) {
      const span = spans[(oldest + i) % maxSegments]!;
      const a = vertexPair(span.start, span.hot);
      const b = vertexPair(span.end, span.hot);
      indices.set([a, a + 1, b, a + 1, b + 1, b], i * 6);
    }
    posAttr.needsUpdate = true;
    colAttr.needsUpdate = true;
    indexAttr.needsUpdate = true;
    geo.setDrawRange(0, activeSegs * 6);
  }

  return {
    mesh,
    breakTrack,
    stamp(x, y, z, heading, intensity, bank = 0, trackS) {
      if (![x, y, z, heading, intensity, bank].every(Number.isFinite)) { breakTrack(); return; }
      const rightX = Math.cos(heading);
      const rightZ = -Math.sin(heading);
      const fwdX = -Math.sin(heading);
      const fwdZ = -Math.cos(heading);
      let wrote = false;

      for (let wi = 0; wi < 2; wi++) {
        const wheelLateral = wi === 0 ? -wheelHalf : wheelHalf;
        const crossSlope = Math.sin(bank);
        const curr: TireContact = {
          x: x + rightX * wheelLateral - fwdX * 1.18,
          y: y + crossSlope * wheelLateral,
          z: z + rightZ * wheelLateral - fwdZ * 1.18,
          rightX, rightZ, crossSlope, trackS,
        };
        const prev = prevWheel[wi];
        if (!prev) {
          prevWheel[wi] = curr;
          continue;
        }
        const dx = curr.x - prev.x;
        const dz = curr.z - prev.z;
        const length = Math.hypot(dx, dz);
        if (Math.hypot(length, curr.y - prev.y) > 4.8) {
          prevWheel[wi] = curr;
          continue;
        }
        if (length < 0.22) continue;
        const direction = { x: dx / length, z: dz / length, length };
        const incoming = prev.incoming;
        if (incoming && incoming.x * direction.x + incoming.z * direction.z < -0.85) {
          prevWheel[wi] = curr;
          continue;
        }
        const normalX = -direction.z;
        const normalZ = direction.x;
        const mx = normalX - (incoming?.z ?? direction.z);
        const mz = normalZ + (incoming?.x ?? direction.x);
        const norm = Math.hypot(mx, mz);
        const limit = Math.min(halfTire * 2, length * 0.8, (incoming?.length ?? length) * 0.8);
        const miter = Math.min(limit, halfTire * norm / (mx * normalX + mz * normalZ));
        placeEdges(prev, mx / norm * miter, mz / norm * miter);
        placeEdges(curr, normalX * halfTire, normalZ * halfTire);
        curr.incoming = direction;
        spans[segCursor % maxSegments] = { start: prev, end: curr, hot: intensity > 0.85 };
        segCursor++;
        activeSegs = Math.min(maxSegments, activeSegs + 1);
        totalStamped++;
        prevWheel[wi] = curr;
        wrote = true;
      }

      if (wrote) rebuildGeometry();
    },
    pointCount: () => totalStamped,
    reset() {
      segCursor = 0;
      activeSegs = 0;
      totalStamped = 0;
      breakTrack();
      spans.length = 0;
      geo.setDrawRange(0, 0);
    },
    dispose() {
      scene.remove(mesh);
      geo.dispose();
      mat.dispose();
    },
  };
}

export interface NitroExhaustHandle {
  readonly group: THREE.Group;
  update(active: boolean, intensity: number, time: number): void;
  dispose(): void;
}

/**
 * Twin socket-mounted cobalt-blue & white-core NFS afterburner jets with soft shader falloff.
 */
export function createNitroExhaustSystem(
  parent: THREE.Object3D,
  opts?: { readonly leftOffset?: readonly [number, number, number]; readonly rightOffset?: readonly [number, number, number] },
): NitroExhaustHandle {
  const group = new THREE.Group();
  const outerGeo = new THREE.ConeGeometry(0.22, 2.5, 16, 1, true);
  outerGeo.rotateX(Math.PI * 0.5);
  outerGeo.translate(0, 0, 1.25);

  const innerGeo = new THREE.ConeGeometry(0.11, 1.45, 12, 1, true);
  innerGeo.rotateX(Math.PI * 0.5);
  innerGeo.translate(0, 0, 0.72);

  const outerMat = new THREE.MeshBasicMaterial({
    color: 0x0ea5e9,
    transparent: true,
    opacity: 0,
    blending: THREE.AdditiveBlending,
    depthWrite: false,
    side: THREE.DoubleSide,
  });
  const innerMat = new THREE.MeshBasicMaterial({
    color: 0xe0f7ff,
    transparent: true,
    opacity: 0,
    blending: THREE.AdditiveBlending,
    depthWrite: false,
    side: THREE.DoubleSide,
  });

  const leftOff = opts?.leftOffset ?? [-0.46, 0.3, 2.32];
  const rightOff = opts?.rightOffset ?? [0.46, 0.3, 2.32];
  const nozzles: THREE.Group[] = [];
  for (const off of [leftOff, rightOff]) {
    const n = new THREE.Group();
    n.position.set(off[0], off[1], off[2]);
    n.add(new THREE.Mesh(outerGeo, outerMat), new THREE.Mesh(innerGeo, innerMat));
    group.add(n);
    nozzles.push(n);
  }
  group.traverse(node => { node.userData.pressmakeRole = "vfx"; });
  parent.add(group);

  return {
    group,
    update(active: boolean, intensity: number, time: number) {
      const clamped = Math.max(0, Math.min(1.6, intensity));
      const flicker = 0.8 + 0.2 * Math.sin(time * 58);
      const vis = Boolean(active) && clamped > 0.05;
      group.visible = vis;
      if (!vis) {
        outerMat.opacity = 0;
        innerMat.opacity = 0;
        return;
      }
      outerMat.opacity = Math.min(0.95, 0.72 * clamped * flicker);
      innerMat.opacity = Math.min(1.0, 0.9 * clamped * flicker);
      const lenScale = 0.85 + clamped * 0.45 + 0.24 * Math.sin(time * 73);
      for (const n of nozzles) {
        n.scale.set(0.85 + clamped * 0.2, 0.85 + clamped * 0.2, lenScale);
      }
    },
    dispose() {
      parent.remove(group);
      outerGeo.dispose();
      innerGeo.dispose();
      outerMat.dispose();
      innerMat.dispose();
    },
  };
}
