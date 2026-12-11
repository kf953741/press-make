import * as THREE from "three";
import type { RiderId } from "./types.js";
import type { NozzlePose } from "./rider.js";

interface HeroVfxTheme {
  styleIndex: number;
  ink: THREE.Color;
  primary: THREE.Color;
  secondary: THREE.Color;
  aspect: number;
  upright: boolean;
}

const HERO_VFX: Record<RiderId, HeroVfxTheme> = {
  "corvus-x": {
    styleIndex: 0,
    ink: new THREE.Color("#2D0410"),
    primary: new THREE.Color("#FF2244"),
    secondary: new THREE.Color("#FFAE33"),
    aspect: 2.25,
    upright: false,
  },
  "oni-zero": {
    styleIndex: 1,
    ink: new THREE.Color("#0A1E62"),
    primary: new THREE.Color("#00F2FF"),
    secondary: new THREE.Color("#2F70FF"),
    aspect: 0.78,
    upright: false,
  },
  "eclipse-00": {
    styleIndex: 2,
    ink: new THREE.Color("#2B1604"),
    primary: new THREE.Color("#FFB830"),
    secondary: new THREE.Color("#FFF6D2"),
    aspect: 1.0,
    upright: false,
  },
  "kitsune-zero": {
    styleIndex: 3,
    ink: new THREE.Color("#3A0836"),
    primary: new THREE.Color("#FF2EE6"),
    secondary: new THREE.Color("#FF426E"),
    aspect: 1.78,
    upright: false,
  },
  "beat-frog": {
    styleIndex: 4,
    ink: new THREE.Color("#1A0B3B"),
    primary: new THREE.Color("#6CE052"),
    secondary: new THREE.Color("#FF9B26"),
    aspect: 1.15,
    upright: true,
  },
  pressmake: {
    styleIndex: 5,
    ink: new THREE.Color("#1E243B"),
    primary: new THREE.Color("#FFD43B"),
    secondary: new THREE.Color("#FF5333"),
    aspect: 1.0,
    upright: false,
  },
};

// Premultiplied ink-backed billboard spark shader (v2.1 — board energy ribbons OFF by design)
const SPARK_VERT = /* glsl */ `
attribute vec3 aCenter;
attribute vec4 aParams;
attribute vec4 aStyle;

varying vec2 vUv;
varying vec4 vParams;
varying vec4 vStyle;

void main() {
  vUv = uv;
  vParams = aParams;
  vStyle = aStyle;

  float size = aParams.x;
  float angle = aParams.y;
  float aspect = aStyle.y;

  if (size <= 0.0001 || aParams.z <= 0.0) {
    gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
    return;
  }

  vec3 camRight = vec3(viewMatrix[0][0], viewMatrix[1][0], viewMatrix[2][0]);
  vec3 camUp = vec3(viewMatrix[0][1], viewMatrix[1][1], viewMatrix[2][1]);

  vec2 local = position.xy * size * vec2(aspect, 1.0);
  float c = cos(angle);
  float s = sin(angle);
  vec2 rotated = vec2(local.x * c - local.y * s, local.x * s + local.y * c);

  vec3 worldPos = aCenter + camRight * rotated.x + camUp * rotated.y;
  gl_Position = projectionMatrix * viewMatrix * vec4(worldPos, 1.0);
}
`;

const SPARK_FRAG = /* glsl */ `
uniform float uTime;
uniform vec3 uInkColor;
uniform vec3 uPrimaryColor;
uniform vec3 uSecondaryColor;

varying vec2 vUv;
varying vec4 vParams;
varying vec4 vStyle;

float sdSegment(vec2 p, vec2 a, vec2 b) {
  vec2 pa = p - a;
  vec2 ba = b - a;
  float h = clamp(dot(pa, ba) / dot(ba, ba), 0.0, 1.0);
  return length(pa - ba * h);
}

float sdBox(vec2 p, vec2 b) {
  vec2 d = abs(p) - b;
  return length(max(d, 0.0)) + min(max(d.x, d.y), 0.0);
}

float sdStar5(vec2 p, float r, float rf) {
  const vec2 k1 = vec2(0.809016994375, -0.587785252292);
  const vec2 k2 = vec2(-k1.x, k1.y);
  p.x = abs(p.x);
  p -= 2.0 * max(dot(k1, p), 0.0) * k1;
  p -= 2.0 * max(dot(k2, p), 0.0) * k2;
  p.x = abs(p.x);
  p.y -= r;
  vec2 ba = rf * vec2(-k1.y, k1.x) - vec2(0.0, 1.0);
  float h = clamp(dot(p, ba) / dot(ba, ba), 0.0, r);
  return length(p - ba * h) * sign(p.y * ba.x - p.x * ba.y);
}

void main() {
  vec2 p = vUv * 2.0 - 1.0;
  float life01 = clamp(vParams.z, 0.0, 1.0);
  float seed = vParams.w;
  int styleId = int(floor(vStyle.x + 0.5));
  float variant = vStyle.z;
  float intensity = vStyle.w;

  float fade = smoothstep(0.0, 0.16, life01) * smoothstep(1.0, 0.72, life01);
  vec3 neon = mix(uPrimaryColor, uSecondaryColor, variant);
  float inkMask = 0.0;
  float coreMask = 0.0;

  if (styleId == 0) {
    // CORVUS-X: razor-tapered needle-tip sweeping obsidian-crimson katana energy slash
    vec2 sc = p - vec2(0.0, -0.58);
    float r = length(sc);
    float ang = atan(sc.x, sc.y);
    float span = 0.88;
    float tipTaper = clamp(1.0 - pow(abs(ang) / span, 2.2), 0.0, 1.0);
    float halfThick = 0.145 * tipTaper;
    float radial = abs(r - 0.92) - halfThick;
    float arcCap = (abs(ang) - span) * 0.82;
    float d = max(radial, arcCap);
    inkMask = 1.0 - smoothstep(0.0, 0.045, d);
    coreMask = 1.0 - smoothstep(-0.025, 0.012, d);
    float spine = 1.0 - smoothstep(0.0, 0.045, abs(r - 0.92));
    neon = mix(neon, vec3(1.0, 0.92, 0.78), spine * tipTaper * 0.72);
  } else if (styleId == 1) {
    // ONI-ZERO: sharp 4-segment zigzag Raijin lightning bolt + crackling side arc
    float s1 = sdSegment(p, vec2(-0.18, 0.92), vec2(0.24, 0.42));
    float s2 = sdSegment(p, vec2(0.24, 0.42), vec2(-0.22, 0.02));
    float s3 = sdSegment(p, vec2(-0.22, 0.02), vec2(0.26, -0.42));
    float s4 = sdSegment(p, vec2(0.26, -0.42), vec2(-0.16, -0.92));
    float spur = sdSegment(p, vec2(-0.08, 0.14), vec2(0.46, -0.06));
    float d = min(min(min(s1, s2), min(s3, s4)), spur) - 0.052;
    inkMask = 1.0 - smoothstep(0.01, 0.058, d);
    coreMask = 1.0 - smoothstep(-0.022, 0.018, d);
    neon = mix(neon, vec3(0.92, 1.0, 1.0), smoothstep(0.01, -0.035, d) * 0.78);
  } else if (styleId == 2) {
    // ECLIPSE-00: luminous 4-point celestial astroid starburst
    vec2 ap = abs(p);
    float astroid = pow(ap.x, 0.58) + pow(ap.y, 0.58) - 0.88;
    float coreDot = length(p) - 0.21;
    float d = min(astroid * 0.72, coreDot);
    inkMask = 1.0 - smoothstep(0.01, 0.058, d);
    coreMask = 1.0 - smoothstep(-0.035, 0.012, d);
    neon = mix(neon, vec3(1.0, 0.99, 0.90), 1.0 - smoothstep(0.0, 0.28, length(p)));
  } else if (styleId == 3) {
    // KITSUNE-ZERO: elongated 1.78:1 fluttering notched sakura / shrine petal
    vec2 q = vec2(p.x * 1.15, p.y);
    float petal = length(vec2(q.x * 1.10, q.y * 0.92)) - 0.70;
    float notch = length(vec2(q.x, q.y - 0.75)) - 0.24;
    float taper = abs(q.x) - (0.64 - max(0.0, -q.y) * 0.56);
    float d = max(max(petal, -notch), taper * 0.65);
    inkMask = 1.0 - smoothstep(0.008, 0.052, d);
    coreMask = 1.0 - smoothstep(-0.03, 0.014, d);
    neon = mix(neon, vec3(1.0, 0.90, 0.98), smoothstep(0.0, -0.18, d) * 0.52);
  } else if (styleId == 4) {
    // BEAT-FROG: borderless 4-column 128BPM LED EQ bars (tight per-bar ink halo, zero black box!)
    float beat = uTime * 2.1333 * 6.2831853;
    float minBarD = 9.0;
    float colGlow = 0.0;
    float barColIdx = 0.0;
    for (int i = 0; i < 4; i++) {
      float fi = float(i);
      float cx = -0.57 + fi * 0.38;
      float h = 0.30 + 0.58 * (0.5 + 0.5 * sin(beat + fi * 1.35 + seed * 6.283));
      vec2 bp = p - vec2(cx, -0.68 + h * 0.68);
      float bar = sdBox(bp, vec2(0.115, h * 0.68)) - 0.025;
      minBarD = min(minBarD, bar);
      float ledSeg = step(0.16, fract((p.y + 0.70) * 4.8));
      float hit = (1.0 - smoothstep(-0.015, 0.015, bar)) * ledSeg;
      if (hit > colGlow) {
        colGlow = hit;
        barColIdx = fi / 3.0;
      }
    }
    inkMask = 1.0 - smoothstep(0.012, 0.056, minBarD);
    coreMask = colGlow;
    neon = mix(uPrimaryColor, uSecondaryColor, smoothstep(0.28, 0.85, (p.y + 0.7) * 0.78 + barColIdx * 0.25));
  } else {
    // PRESSMAKE: crisp 5-point arcade yellow/coral speed star
    float d = sdStar5(p, 0.78, 0.42);
    inkMask = 1.0 - smoothstep(0.01, 0.055, d);
    coreMask = 1.0 - smoothstep(-0.032, 0.012, d);
    neon = mix(neon, vec3(1.0, 0.98, 0.82), smoothstep(0.0, -0.14, d) * 0.58);
  }

  float a = clamp(inkMask * fade * intensity * 0.68, 0.0, 0.86);
  float glowA = clamp(coreMask * fade * intensity, 0.0, 1.0);
  float outA = max(a, glowA * 0.90);
  if (outA < 0.02) discard;
  vec3 rgb = uInkColor * (a * (1.0 - coreMask * 0.92)) + neon * (glowA * 1.48);
  gl_FragColor = vec4(rgb, outA);
}
`;

const SNOW_PUFF_VERT = /* glsl */ `
attribute vec3 aCenter;
attribute vec4 aParams;

varying vec2 vUv;
varying float vLife;
varying float vSeed;

void main() {
  vUv = uv;
  vLife = aParams.z;
  vSeed = aParams.w;
  float size = aParams.x;
  float angle = aParams.y;
  if (size <= 0.0001 || vLife <= 0.0) {
    gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
    return;
  }
  vec3 camRight = vec3(viewMatrix[0][0], viewMatrix[1][0], viewMatrix[2][0]);
  vec3 camUp = vec3(viewMatrix[0][1], viewMatrix[1][1], viewMatrix[2][1]);
  vec2 local = position.xy * size;
  float c = cos(angle);
  float s = sin(angle);
  vec2 rot = vec2(local.x * c - local.y * s, local.x * s + local.y * c);
  vec3 wp = aCenter + camRight * rot.x + camUp * rot.y;
  gl_Position = projectionMatrix * viewMatrix * vec4(wp, 1.0);
}
`;

const SNOW_PUFF_FRAG = /* glsl */ `
varying vec2 vUv;
varying float vLife;
varying float vSeed;

void main() {
  vec2 p = vUv * 2.0 - 1.0;
  // Multi-lobe soft alpine powder cloud puff (zero hard polygon edges!)
  float d0 = length(p);
  float d1 = length(p - vec2(0.30, 0.14) * (0.7 + 0.5 * vSeed)) - 0.56;
  float d2 = length(p - vec2(-0.28, -0.10)) - 0.58;
  float d3 = length(p - vec2(0.05, -0.26)) - 0.52;
  float cloud = min(min(d0 - 0.64, d1), min(d2, d3));
  float softMask = 1.0 - smoothstep(-0.22, 0.34, cloud);
  float fade = smoothstep(0.0, 0.14, vLife) * (1.0 - smoothstep(0.35, 1.0, vLife));
  float alpha = softMask * fade * 0.72;
  if (alpha < 0.015) discard;
  vec3 sunlitTop = vec3(0.99, 1.0, 1.0);
  vec3 glacierShadow = vec3(0.76, 0.88, 0.99);
  vec3 col = mix(glacierShadow, sunlitTop, smoothstep(-0.55, 0.55, p.y));
  gl_FragColor = vec4(col, alpha);
}
`;

const JET_CONE_VERT = /* glsl */ `
varying vec2 vUv;
void main() {
  vUv = uv;
  gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
}
`;

const JET_CONE_FRAG = /* glsl */ `
uniform float uTime;
uniform float uLayer;
uniform float uAlpha;
uniform vec3 uInkColor;
uniform vec3 uFlameColor;

varying vec2 vUv;

void main() {
  float along = vUv.y;
  float wave = sin(along * 18.0 - uTime * 42.0 + vUv.x * 12.566) * 0.5 + 0.5;
  float flicker = 0.84 + 0.16 * wave;
  float tipFade = pow(max(0.0, 1.0 - along), uLayer > 1.5 ? 1.8 : 1.15);
  float seatFade = smoothstep(0.0, 0.08, along);
  float mask = tipFade * seatFade * flicker * uAlpha;
  if (mask < 0.02) discard;

  if (uLayer < 0.5) {
    float a = clamp(mask * 0.82, 0.0, 0.92);
    gl_FragColor = vec4(uInkColor * a, a);
  } else if (uLayer < 1.5) {
    float a = clamp(mask * 0.78, 0.0, 0.92);
    vec3 rgb = uInkColor * a * 0.45 + uFlameColor * (mask * 1.35);
    gl_FragColor = vec4(rgb, a);
  } else {
    float a = clamp(mask * 0.65, 0.0, 0.9);
    vec3 rgb = uFlameColor * (mask * 1.55);
    gl_FragColor = vec4(rgb, a);
  }
}
`;

interface SparkParticle {
  pos: THREE.Vector3;
  vel: THREE.Vector3;
  age: number;
  maxAge: number;
  size: number;
  angle: number;
  spin: number;
  seed: number;
  variant: number;
  intensity: number;
}

interface SnowPuff {
  pos: THREE.Vector3;
  vel: THREE.Vector3;
  age: number;
  maxAge: number;
  baseRadius: number;
}

export interface VfxUpdateInput {
  riderId: RiderId;
  playerPos: THREE.Vector3;
  playerVel: THREE.Vector3;
  carveAngle: number;
  speed: number;
  grounded: boolean;
  boosting: boolean;
  nozzles: { L: NozzlePose; R: NozzlePose };
  boardEdgePos: THREE.Vector3;
  vfxIntensity: number;
  time: number;
  dt: number;
}

export interface AlpineVfxSystem {
  setRider(id: RiderId): void;
  triggerSwapBurst(center: THREE.Vector3, id: RiderId, intensity?: number): void;
  triggerRingBurst(center: THREE.Vector3, intensity?: number): void;
  triggerJumpBurst(center: THREE.Vector3, intensity?: number): void;
  triggerLandingBurst(center: THREE.Vector3, impact: number): void;
  update(input: VfxUpdateInput): void;
  reset(): void;
  dispose(): void;
}

const MAX_SPARKS = 260;
const MAX_SNOW = 180;
const UP_VEC = new THREE.Vector3(0, 1, 0);

function makePremultMaterial(opts: THREE.ShaderMaterialParameters): THREE.ShaderMaterial {
  return new THREE.ShaderMaterial({
    ...opts,
    transparent: true,
    depthWrite: false,
    blending: THREE.CustomBlending,
    blendEquation: THREE.AddEquation,
    blendSrc: THREE.OneFactor,
    blendDst: THREE.OneMinusSrcAlphaFactor,
  });
}

export function createAlpineVfx(scene: THREE.Scene, initialRider: RiderId): AlpineVfxSystem {
  let currentRider: RiderId = initialRider;
  let theme = HERO_VFX[currentRider];
  let randState = 1337;

  const nextRand = (): number => {
    randState = (randState * 1664525 + 1013904223) >>> 0;
    return randState / 4294967296;
  };

  // 1. Instanced camera-facing billboard quads for 6 bespoke SDF hero sparks
  const basePlane = new THREE.PlaneGeometry(1, 1);
  const sparkGeo = new THREE.InstancedBufferGeometry();
  sparkGeo.index = basePlane.index;
  sparkGeo.setAttribute("position", basePlane.getAttribute("position"));
  sparkGeo.setAttribute("uv", basePlane.getAttribute("uv"));
  basePlane.dispose();

  const centers = new Float32Array(MAX_SPARKS * 3);
  const params = new Float32Array(MAX_SPARKS * 4);
  const styles = new Float32Array(MAX_SPARKS * 4);

  const centerAttr = new THREE.InstancedBufferAttribute(centers, 3);
  const paramAttr = new THREE.InstancedBufferAttribute(params, 4);
  const styleAttr = new THREE.InstancedBufferAttribute(styles, 4);
  centerAttr.setUsage(THREE.DynamicDrawUsage);
  paramAttr.setUsage(THREE.DynamicDrawUsage);
  styleAttr.setUsage(THREE.DynamicDrawUsage);

  sparkGeo.setAttribute("aCenter", centerAttr);
  sparkGeo.setAttribute("aParams", paramAttr);
  sparkGeo.setAttribute("aStyle", styleAttr);
  sparkGeo.instanceCount = MAX_SPARKS;

  const sparkUniforms = {
    uTime: { value: 0 },
    uInkColor: { value: theme.ink.clone() },
    uPrimaryColor: { value: theme.primary.clone() },
    uSecondaryColor: { value: theme.secondary.clone() },
  };
  const sparkMat = makePremultMaterial({
    vertexShader: SPARK_VERT,
    fragmentShader: SPARK_FRAG,
    uniforms: sparkUniforms,
    side: THREE.DoubleSide,
  });
  const sparkMesh = new THREE.Mesh(sparkGeo, sparkMat);
  sparkMesh.name = "alpine-hero-sparks";
  sparkMesh.frustumCulled = false;
  sparkMesh.renderOrder = 6;
  scene.add(sparkMesh);

  const sparks: SparkParticle[] = Array.from({ length: MAX_SPARKS }, () => ({
    pos: new THREE.Vector3(),
    vel: new THREE.Vector3(),
    age: 1,
    maxAge: 0.5,
    size: 0,
    angle: 0,
    spin: 0,
    seed: 0,
    variant: 0,
    intensity: 1,
  }));
  let sparkCursor = 0;

  // 2. 3-Layer Seated Tapered Plasma Jetpack Cones (L & R)
  const coneGeo = new THREE.CylinderGeometry(0.03, 1.0, 1.0, 16, 6, true);
  coneGeo.translate(0, 0.5, 0);

  const buildThruster = (name: string) => {
    const group = new THREE.Group();
    group.name = name;
    group.visible = false;

    const layers = [0, 1, 2].map((layer) => {
      const uniforms = {
        uTime: { value: 0 },
        uLayer: { value: layer },
        uAlpha: { value: 0 },
        uInkColor: { value: theme.ink.clone() },
        uFlameColor: { value: layer === 2 ? new THREE.Color("#FFFDE8") : theme.primary.clone() },
      };
      const mat = makePremultMaterial({
        vertexShader: JET_CONE_VERT,
        fragmentShader: JET_CONE_FRAG,
        uniforms,
        side: THREE.DoubleSide,
      });
      const mesh = new THREE.Mesh(coneGeo, mat);
      mesh.frustumCulled = false;
      mesh.renderOrder = 4 + layer;
      group.add(mesh);
      return { mesh, uniforms, mat };
    });

    scene.add(group);
    return { group, layers };
  };

  const thrusterL = buildThruster("jet-plume-L");
  const thrusterR = buildThruster("jet-plume-R");
  const thrusters = [thrusterL, thrusterR] as const;

  // 3. Soft Multi-Lobe Billowy Powder-Snow Carve Spray (camera-facing clouds, ZERO faceted icospheres!)
  const snowBasePlane = new THREE.PlaneGeometry(1, 1);
  const snowGeo = new THREE.InstancedBufferGeometry();
  snowGeo.index = snowBasePlane.index;
  snowGeo.setAttribute("position", snowBasePlane.getAttribute("position"));
  snowGeo.setAttribute("uv", snowBasePlane.getAttribute("uv"));
  snowBasePlane.dispose();

  const snowCenters = new Float32Array(MAX_SNOW * 3);
  const snowParams = new Float32Array(MAX_SNOW * 4);
  const snowCenterAttr = new THREE.InstancedBufferAttribute(snowCenters, 3);
  const snowParamAttr = new THREE.InstancedBufferAttribute(snowParams, 4);
  snowCenterAttr.setUsage(THREE.DynamicDrawUsage);
  snowParamAttr.setUsage(THREE.DynamicDrawUsage);
  snowGeo.setAttribute("aCenter", snowCenterAttr);
  snowGeo.setAttribute("aParams", snowParamAttr);
  snowGeo.instanceCount = MAX_SNOW;

  const snowMat = new THREE.ShaderMaterial({
    vertexShader: SNOW_PUFF_VERT,
    fragmentShader: SNOW_PUFF_FRAG,
    transparent: true,
    depthWrite: false,
    side: THREE.DoubleSide,
  });
  const snowMesh = new THREE.Mesh(snowGeo, snowMat);
  snowMesh.name = "powder-snow-spray";
  snowMesh.frustumCulled = false;
  snowMesh.renderOrder = 3;
  scene.add(snowMesh);

  const snowPuffs: Array<SnowPuff & { angle: number; spin: number; seed: number }> = Array.from(
    { length: MAX_SNOW },
    () => ({
      pos: new THREE.Vector3(0, -200, 0),
      vel: new THREE.Vector3(),
      age: 1,
      maxAge: 0.5,
      baseRadius: 0,
      angle: 0,
      spin: 0,
      seed: 0,
    }),
  );
  let snowCursor = 0;

  let boostEmitAcc = 0;
  let snowEmitAcc = 0;
  let boostSmooth = 0;
  const tmpDir = new THREE.Vector3();
  const tmpQuat = new THREE.Quaternion();

  function emitSpark(
    pos: THREE.Vector3,
    vel: THREE.Vector3,
    size: number,
    maxAge: number,
    intensity: number,
    variant = nextRand() > 0.65 ? 1 : 0,
  ): void {
    const p = sparks[sparkCursor]!;
    sparkCursor = (sparkCursor + 1) % MAX_SPARKS;
    p.pos.copy(pos);
    p.vel.copy(vel);
    p.age = 0;
    p.maxAge = maxAge;
    p.size = size;
    p.angle = theme.upright ? 0 : nextRand() * Math.PI * 2;
    p.spin = theme.upright ? 0 : (nextRand() - 0.5) * 6.0;
    p.seed = nextRand();
    p.variant = variant;
    p.intensity = intensity;
  }

  function emitSnow(pos: THREE.Vector3, vel: THREE.Vector3, radius: number, maxAge: number): void {
    const s = snowPuffs[snowCursor]!;
    snowCursor = (snowCursor + 1) % MAX_SNOW;
    s.pos.copy(pos);
    s.vel.copy(vel);
    s.age = 0;
    s.maxAge = maxAge;
    s.baseRadius = radius;
    s.angle = nextRand() * Math.PI * 2;
    s.spin = (nextRand() - 0.5) * 3.2;
    s.seed = nextRand();
  }

  function setRider(id: RiderId): void {
    currentRider = id;
    theme = HERO_VFX[id];
    sparkUniforms.uInkColor.value.copy(theme.ink);
    sparkUniforms.uPrimaryColor.value.copy(theme.primary);
    sparkUniforms.uSecondaryColor.value.copy(theme.secondary);
    for (const t of thrusters) {
      t.layers[0]!.uniforms.uInkColor.value.copy(theme.ink);
      t.layers[1]!.uniforms.uInkColor.value.copy(theme.ink);
      t.layers[1]!.uniforms.uFlameColor.value.copy(theme.primary);
      t.layers[2]!.uniforms.uInkColor.value.copy(theme.ink);
    }
  }

  function triggerSwapBurst(center: THREE.Vector3, id: RiderId, intensity = 1.1): void {
    setRider(id);
    const clamped = Math.max(0.25, Math.min(2.0, intensity));
    const burstPos = center.clone().add(new THREE.Vector3(0, 0.95, 0));
    const count = Math.round(9 * clamped);
    for (let i = 0; i < count; i++) {
      const a = (i / count) * Math.PI * 2 + nextRand() * 0.3;
      const elev = (nextRand() - 0.35) * 1.4;
      const spd = 2.6 + nextRand() * 3.8;
      tmpDir.set(Math.cos(a) * spd, 1.2 + elev * 2.2, Math.sin(a) * spd);
      emitSpark(burstPos, tmpDir, (0.095 + nextRand() * 0.15) * Math.sqrt(clamped), 0.32 + nextRand() * 0.14, 0.9);
    }
  }

  function triggerRingBurst(center: THREE.Vector3, intensity = 1.1): void {
    const clamped = Math.max(0.2, Math.min(2.0, intensity));
    const count = Math.round(20 * clamped);
    for (let i = 0; i < count; i++) {
      const a = (i / count) * Math.PI * 2;
      const spd = 4.5 + nextRand() * 4.5;
      tmpDir.set(Math.cos(a) * spd, Math.sin(a) * spd * 0.85 + 1.2, (nextRand() - 0.5) * 3.0);
      emitSpark(center, tmpDir, (0.42 + nextRand() * 0.28) * Math.sqrt(clamped), 0.45 + nextRand() * 0.25, 1.1);
    }
  }

  function triggerJumpBurst(center: THREE.Vector3, intensity = 1.1): void {
    const clamped = Math.max(0.2, Math.min(2.0, intensity));
    const groundPos = center.clone().add(new THREE.Vector3(0, 0.14, 0));
    const count = Math.round(12 * clamped);
    for (let i = 0; i < count; i++) {
      const a = (i / count) * Math.PI * 2;
      tmpDir.set(Math.cos(a) * 3.4, 1.4 + nextRand() * 1.8, Math.sin(a) * 3.4);
      emitSnow(groundPos, tmpDir, 0.16 + nextRand() * 0.12, 0.42 + nextRand() * 0.2);
    }
  }

  function triggerLandingBurst(center: THREE.Vector3, impact: number): void {
    const clamped = Math.max(0.25, Math.min(1.5, impact));
    const groundPos = center.clone().add(new THREE.Vector3(0, 0.12, 0));
    const count = Math.round(14 + clamped * 16);
    for (let i = 0; i < count; i++) {
      const a = nextRand() * Math.PI * 2;
      const spd = 2.0 + nextRand() * 3.8 * clamped;
      tmpDir.set(Math.cos(a) * spd, 1.2 + nextRand() * 2.4 * clamped, Math.sin(a) * spd);
      emitSnow(groundPos, tmpDir, 0.14 + nextRand() * 0.15 * clamped, 0.45 + nextRand() * 0.25);
    }
  }

  function update(input: VfxUpdateInput): void {
    const dt = Math.min(Math.max(input.dt, 0), 0.08);
    const intensity = Math.max(0, Math.min(2.0, input.vfxIntensity));
    if (input.riderId !== currentRider) setRider(input.riderId);

    sparkUniforms.uTime.value = input.time;
    const targetBoost = input.boosting && intensity > 0.01 ? 1 : 0;
    boostSmooth += (targetBoost - boostSmooth) * (1 - Math.exp(-18 * dt));
    if (!input.boosting && boostSmooth < 0.03) boostSmooth = 0;

    // Compute cohesive aft-downward slipstream exhaust vector so flames & sparks flow as ONE jet wake!
    const slipstream = tmpDir.set(-input.playerVel.x, -Math.max(8, input.speed * 0.48), -input.playerVel.z);
    if (slipstream.lengthSq() < 0.01) slipstream.set(0, -0.5, 0.86);
    slipstream.normalize();

    // Update 3-layer seated jetpack cones anchored directly at live Chest nozzles, aligned with wake
    const nozzleList = [input.nozzles.L, input.nozzles.R] as const;
    const exhaustDirs = [new THREE.Vector3(), new THREE.Vector3()] as const;
    for (let i = 0; i < 2; i++) {
      const t = thrusters[i]!;
      const nz = nozzleList[i]!;
      const exDir = exhaustDirs[i]!;
      exDir.copy(nz.direction).multiplyScalar(0.26).addScaledVector(slipstream, 0.74).normalize();

      const show = boostSmooth > 0.025 && intensity > 0.01;
      t.group.visible = show;
      if (!show) continue;

      t.group.position.copy(nz.position);
      tmpQuat.setFromUnitVectors(UP_VEC, exDir);
      t.group.quaternion.copy(tmpQuat);

      const pulse = 0.90 + 0.16 * Math.sin(input.time * 54 + i * 2.1);
      const r = nz.exitRadius * (1.32 + 0.22 * intensity);
      const len = (1.28 + 0.72 * intensity) * boostSmooth * pulse;

      t.layers[0]!.mesh.scale.set(r * 1.48, len * 1.16, r * 1.48);
      t.layers[1]!.mesh.scale.set(r * 1.12, len * 1.0, r * 1.12);
      t.layers[2]!.mesh.scale.set(r * 0.62, len * 0.72, r * 0.62);

      for (const layer of t.layers) {
        layer.uniforms.uTime.value = input.time + i * 0.37;
        layer.uniforms.uAlpha.value = boostSmooth * Math.min(1.3, 0.78 + intensity * 0.45);
      }
    }

    // Emit rich bespoke SDF hero sparks directly along the EXACT same cohesive jet exhaust cone
    if (input.boosting && intensity > 0.05) {
      boostEmitAcc += dt * (104 * intensity);
      while (boostEmitAcc >= 1) {
        boostEmitAcc -= 1;
        const sideIdx = nextRand() > 0.5 ? 0 : 1;
        const nz = nozzleList[sideIdx]!;
        const exDir = exhaustDirs[sideIdx]!;
        const spread = 1.55;
        tmpDir.copy(exDir).multiplyScalar(8.5 + nextRand() * 5.2);
        tmpDir.x += (nextRand() - 0.5) * spread;
        tmpDir.y += (nextRand() - 0.5) * spread * 0.75;
        tmpDir.z += (nextRand() - 0.5) * spread;
        const spawn = nz.position.clone().addScaledVector(exDir, 0.38 + nextRand() * 0.45);
        emitSpark(
          spawn,
          tmpDir,
          (0.28 + nextRand() * 0.25) * Math.min(1.32, 0.74 + intensity * 0.40),
          0.34 + nextRand() * 0.22,
          Math.min(1.3, 0.84 + intensity * 0.35),
        );
      }
    } else {
      boostEmitAcc = 0;
    }

    // Authentic billowy white powder-snow carve spray when grounded & carving
    const carveAbs = Math.abs(input.carveAngle);
    if (input.grounded && input.speed > 5.5) {
      const rate = (12 + carveAbs * 56) * Math.min(1.5, input.speed / 26);
      snowEmitAcc += dt * rate;
      while (snowEmitAcc >= 1) {
        snowEmitAcc -= 1;
        const sideSign = input.carveAngle >= 0 ? -1 : 1;
        tmpDir.set(
          sideSign * (1.4 + carveAbs * 4.2) + (nextRand() - 0.5) * 1.5,
          0.9 + carveAbs * 2.2 + nextRand() * 1.1,
          input.playerVel.z * 0.12 + 2.2 + nextRand() * 1.8,
        );
        emitSnow(
          input.boardEdgePos,
          tmpDir,
          0.42 + carveAbs * 0.38 + nextRand() * 0.24,
          0.42 + nextRand() * 0.28,
        );
      }
    } else {
      snowEmitAcc = 0;
    }

    const styleIdx = theme.styleIndex;
    const aspect = theme.aspect;
    for (let i = 0; i < MAX_SPARKS; i++) {
      const p = sparks[i]!;
      const i3 = i * 3;
      const i4 = i * 4;
      if (p.age < p.maxAge) {
        p.age += dt;
        p.pos.addScaledVector(p.vel, dt);
        p.vel.multiplyScalar(Math.exp(-2.2 * dt));
        p.vel.y += (styleIdx === 3 ? 0.65 : 0.12) * dt;
        p.angle += p.spin * dt;
        const life01 = Math.min(1, p.age / p.maxAge);
        const scaleCurve = (1.0 - life01 * 0.58) * Math.min(1, life01 * 7.0 + 0.35);
        centers[i3] = p.pos.x;
        centers[i3 + 1] = p.pos.y;
        centers[i3 + 2] = p.pos.z;
        params[i4] = p.size * scaleCurve;
        params[i4 + 1] = p.angle;
        params[i4 + 2] = life01;
        params[i4 + 3] = p.seed;
        styles[i4] = styleIdx;
        styles[i4 + 1] = aspect;
        styles[i4 + 2] = p.variant;
        styles[i4 + 3] = p.intensity;
      } else {
        params[i4] = 0;
        params[i4 + 2] = 0;
      }
    }
    centerAttr.needsUpdate = true;
    paramAttr.needsUpdate = true;
    styleAttr.needsUpdate = true;

    for (let i = 0; i < MAX_SNOW; i++) {
      const s = snowPuffs[i]!;
      const i3 = i * 3;
      const i4 = i * 4;
      if (s.age < s.maxAge) {
        s.age += dt;
        s.vel.y -= 3.6 * dt;
        s.vel.multiplyScalar(Math.exp(-2.4 * dt));
        s.pos.addScaledVector(s.vel, dt);
        s.angle += s.spin * dt;
        const t01 = Math.min(1, s.age / s.maxAge);
        const size = s.baseRadius * (0.55 + t01 * 1.15);
        snowCenters[i3] = s.pos.x;
        snowCenters[i3 + 1] = s.pos.y;
        snowCenters[i3 + 2] = s.pos.z;
        snowParams[i4] = size;
        snowParams[i4 + 1] = s.angle;
        snowParams[i4 + 2] = t01;
        snowParams[i4 + 3] = s.seed;
      } else {
        snowParams[i4] = 0;
        snowParams[i4 + 2] = 0;
      }
    }
    snowCenterAttr.needsUpdate = true;
    snowParamAttr.needsUpdate = true;


  }

  function reset(): void {
    for (const p of sparks) p.age = p.maxAge;
    for (const s of snowPuffs) s.age = s.maxAge;
    for (const t of thrusters) t.group.visible = false;
    boostSmooth = 0;
    boostEmitAcc = 0;
    snowEmitAcc = 0;
  }

  function dispose(): void {
    sparkGeo.dispose();
    sparkMat.dispose();
    coneGeo.dispose();
    for (const t of thrusters) {
      for (const l of t.layers) l.mat.dispose();
    }
    snowGeo.dispose();
    snowMat.dispose();
  }

  return {
    setRider,
    triggerSwapBurst,
    triggerRingBurst,
    triggerJumpBurst,
    triggerLandingBurst,
    update,
    reset,
    dispose,
  };
}
