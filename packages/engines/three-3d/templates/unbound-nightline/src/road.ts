import * as THREE from 'three';
import { Reflector } from 'three/addons/objects/Reflector.js';

export const TRACK_PERIOD = 640.0;
const K1 = (Math.PI * 2) / TRACK_PERIOD;
const K2 = (Math.PI * 4) / TRACK_PERIOD;
export const ROAD_HALF_WIDTH = 11.4;
export const LAMP_SPACING = 34.0;

export function getRoadCenterX(z: number): number {
  return 18.0 * Math.sin(z * K1) + 7.0 * Math.cos(z * K2);
}

export function getRoadSlopeDXDZ(z: number): number {
  return 18.0 * K1 * Math.cos(z * K1) - 7.0 * K2 * Math.sin(z * K2);
}

export function getRoadHeading(z: number): number {
  const dxdz = getRoadSlopeDXDZ(z);
  return Math.atan2(dxdz, 1.0);
}

export interface WetRoadRig {
  group: THREE.Group;
  reflector: Reflector;
  uniforms: Record<string, THREE.IUniform>;
  update: (
    time: number,
    carPos: THREE.Vector3,
    carForward: THREE.Vector3,
    carRight: THREE.Vector3,
    nitro: number,
    drift: number,
    braking: number,
    speed: number,
  ) => void;
}

const WetAsphaltShader = {
  name: 'UnboundWetAsphaltReflectorShader',
  uniforms: {
    color: { value: new THREE.Color(0xffffff) },
    tDiffuse: { value: null },
    textureMatrix: { value: new THREE.Matrix4() },
    tAsphaltDiff: { value: null },
    tAsphaltNor: { value: null },
    tAsphaltRough: { value: null },
    uTime: { value: 0 },
    uCarPos: { value: new THREE.Vector3(0, 0, 0) },
    uCarForward: { value: new THREE.Vector3(0, 0, -1) },
    uCarRight: { value: new THREE.Vector3(1, 0, 0) },
    uNitro: { value: 0 },
    uDrift: { value: 0 },
    uBraking: { value: 0 },
    uSpeed: { value: 0 },
    uFogColor: { value: new THREE.Color(0x06101e) },
    uFogDensity: { value: 0.0056 },
  },
  vertexShader: /* glsl */ `
    uniform mat4 textureMatrix;
    varying vec4 vReflectUv;
    varying vec3 vWorldPos;

    #include <common>
    #include <logdepthbuf_pars_vertex>

    void main() {
      vReflectUv = textureMatrix * vec4(position, 1.0);
      vec4 worldPosition = modelMatrix * vec4(position, 1.0);
      vWorldPos = worldPosition.xyz;
      gl_Position = projectionMatrix * viewMatrix * worldPosition;
      #include <logdepthbuf_vertex>
    }
  `,
  fragmentShader: /* glsl */ `
    uniform vec3 color;
    uniform sampler2D tDiffuse;
    uniform sampler2D tAsphaltDiff;
    uniform sampler2D tAsphaltNor;
    uniform sampler2D tAsphaltRough;
    uniform float uTime;
    uniform vec3 uCarPos;
    uniform vec3 uCarForward;
    uniform vec3 uCarRight;
    uniform float uNitro;
    uniform float uDrift;
    uniform float uBraking;
    uniform float uSpeed;
    uniform vec3 uFogColor;
    uniform float uFogDensity;

    varying vec4 vReflectUv;
    varying vec3 vWorldPos;

    #include <logdepthbuf_pars_fragment>

    const float K1 = 6.28318530718 / 640.0;
    const float K2 = 12.56637061436 / 640.0;
    const float LAMP_SPACING = 34.0;

    float roadCenterX(float z) {
      return 18.0 * sin(z * K1) + 7.0 * cos(z * K2);
    }

    float hash21(vec2 p) {
      p = fract(p * vec2(123.34, 456.21));
      p += dot(p, p + 45.32);
      return fract(p.x * p.y);
    }

    float vnoise(vec2 p) {
      vec2 i = floor(p);
      vec2 f = fract(p);
      f = f * f * (3.0 - 2.0 * f);
      float a = hash21(i);
      float b = hash21(i + vec2(1.0, 0.0));
      float c = hash21(i + vec2(0.0, 1.0));
      float d = hash21(i + vec2(1.0, 1.0));
      return mix(mix(a, b, f.x), mix(c, d, f.x), f.y);
    }

    float fbm(vec2 p) {
      float v = 0.0;
      float a = 0.5;
      mat2 m = mat2(0.8, 0.6, -0.6, 0.8);
      for (int i = 0; i < 4; i++) {
        v += a * vnoise(p);
        p = m * p * 2.02 + vec2(17.1, 31.7);
        a *= 0.5;
      }
      return v;
    }

    // Crisp animated concentric raindrop splash rings in puddles: returns (normalX, normalZ, highlightRing)
    vec3 rainRipples(vec2 uv, float t) {
      vec2 n = vec2(0.0);
      float ringSparkle = 0.0;
      for (int layer = 0; layer < 2; layer++) {
        float scale = layer == 0 ? 1.15 : 1.95;
        vec2 p = uv * scale + vec2(float(layer) * 19.3, float(layer) * 7.7);
        vec2 cell = floor(p);
        vec2 f = fract(p);
        float rnd = hash21(cell + float(layer) * 37.0);
        float phase = fract(t * (1.2 + rnd * 0.65) + rnd * 6.2831);
        vec2 center = vec2(hash21(cell + 1.3), hash21(cell + 5.7)) * 0.60 + 0.20;
        vec2 d = f - center;
        float dist = length(d);
        float radius = phase * 0.44;
        float env = exp(-pow((dist - radius) * 34.0, 2.0));
        float wave = sin((dist - radius) * 72.0);
        float fade = pow(max(1.0 - phase, 0.0001), 1.8) * smoothstep(0.0, 0.07, phase);
        n += normalize(d + 1e-4) * env * wave * fade * (layer == 0 ? 0.052 : 0.036);
        ringSparkle += env * fade * (layer == 0 ? 0.22 : 0.14);
      }
      return vec3(n, ringSparkle);
    }

    void main() {
      #include <logdepthbuf_fragment>

      float rx = roadCenterX(vWorldPos.z);
      float lateral = vWorldPos.x - rx;
      float absLat = abs(lateral);
      float isRoad = 1.0 - smoothstep(11.15, 11.45, absLat);
      float isSidewalk = smoothstep(11.15, 11.45, absLat) * (1.0 - smoothstep(15.2, 15.8, absLat));
      float viewDist = length(cameraPosition - vWorldPos);

      // Fine-grained close-up Poly Haven asphalt micro-aggregate (tight scale eliminates blotchiness in Shot 4!)
      vec2 uvFine = vec2(lateral, vWorldPos.z) * 0.52;
      vec2 uvMicro = vec2(lateral * 1.18 + vWorldPos.z * 0.14, vWorldPos.z * 1.18 - lateral * 0.14);
      vec2 uvMacro = vec2(lateral * 0.095 + vWorldPos.z * 0.02, vWorldPos.z * 0.095 - lateral * 0.02);

      vec3 diffFine = texture2D(tAsphaltDiff, uvFine).rgb;
      vec3 diffMacro = texture2D(tAsphaltDiff, uvMacro).rgb;
      vec3 asphaltAlbedo = mix(diffFine, diffMacro, 0.28);

      vec3 norFine = texture2D(tAsphaltNor, uvFine).xyz * 2.0 - 1.0;
      vec3 norMicro = texture2D(tAsphaltNor, uvMicro).xyz * 2.0 - 1.0;
      float closeWeight = 1.0 - smoothstep(4.0, 24.0, viewDist);
      vec2 microNor = mix(norFine.xy, (norFine.xy * 0.55 + norMicro.xy * 0.45), closeWeight);
      float roughMap = mix(texture2D(tAsphaltRough, uvFine).r, texture2D(tAsphaltRough, uvMacro).r, 0.25);

      // HIGH-CONTRAST PUDDLE MASK: sharp contrast between gritty damp tire-tracks (rough ~0.78) & glassy dark mirror puddles (rough ~0.04)!
      float pNoise = fbm(vec2(lateral * 0.17, vWorldPos.z * 0.068));
      float pDetail = vnoise(vec2(lateral * 0.52, vWorldPos.z * 0.24)) * 0.16;
      // Tire tracks displace standing water slightly (gritty damp) while shoulders & ruts pool deep mirror puddles
      float wheelRutPool = exp(-pow((absLat - 5.2) * 0.72, 2.0)) * 0.15
                         + exp(-pow((absLat - 9.4) * 0.85, 2.0)) * 0.24
                         + exp(-pow((absLat - 0.6) * 0.80, 2.0)) * 0.14;
      float puddleRaw = pNoise + pDetail + wheelRutPool - roughMap * 0.24;
      float puddle = smoothstep(0.49, 0.61, puddleRaw);
      float plazaPuddle = smoothstep(0.50, 0.64, pNoise + pDetail);
      puddle = mix(plazaPuddle * 0.82, puddle, isRoad);

      // Physical surface roughness: 0.78 gritty damp asphalt vs 0.04 glassy standing puddle!
      float surfaceRough = mix(0.72 + roughMap * 0.16, 0.04, puddle);
      float wetness = mix(0.28, 1.0, puddle);

      // Raindrop splash ripples in standing puddles
      vec3 rip = rainRipples(vWorldPos.xz * 1.15, uTime);
      float puddleFade = smoothstep(0.35, 0.85, puddle) * (1.0 - smoothstep(16.0, 62.0, viewDist));
      vec2 rippleNor = rip.xy * puddleFade;
      float rippleRing = rip.z * puddleFade;

      // Surface normal: crisp fine asphalt aggregate on gritty damp patches, glassy calm + ripples in puddles
      float grainStrength = mix(0.46, 0.025, puddle) * mix(0.65, 1.0, isRoad);
      vec3 N = normalize(vec3(microNor.x * grainStrength + rippleNor.x, 1.0, microNor.y * grainStrength + rippleNor.y));
      vec3 V = normalize(cameraPosition - vWorldPos);
      float NdotV = clamp(dot(N, V), 0.02, 1.0);

      // Rich dark wet asphalt albedo (damp asphalt preserves crisp stone texture; standing puddles darken sharply)
      vec3 baseAlbedo = asphaltAlbedo * mix(0.54, 0.17, wetness);
      if (isRoad > 0.01) {
        float c1 = 1.0 - smoothstep(0.06, 0.11, abs(lateral - 0.18));
        float c2 = 1.0 - smoothstep(0.06, 0.11, abs(lateral + 0.18));
        float centerLine = clamp(c1 + c2, 0.0, 1.0);

        float dashPattern = smoothstep(0.44, 0.49, fract(vWorldPos.z * 0.075)) * (1.0 - smoothstep(0.92, 0.97, fract(vWorldPos.z * 0.075)));
        float lane1 = (1.0 - smoothstep(0.055, 0.105, abs(absLat - 3.9))) * dashPattern;
        float lane2 = (1.0 - smoothstep(0.055, 0.105, abs(absLat - 7.7))) * dashPattern;
        float edgeLine = 1.0 - smoothstep(0.08, 0.14, abs(absLat - 10.65));

        float paintWear = smoothstep(0.16, 0.62, asphaltAlbedo.r + 0.34) * mix(0.90, 0.32, puddle);
        baseAlbedo = mix(baseAlbedo, vec3(0.90, 0.56, 0.07) * paintWear, centerLine * isRoad * 0.88);
        baseAlbedo = mix(baseAlbedo, vec3(0.78, 0.84, 0.92) * paintWear, clamp(lane1 + lane2, 0.0, 1.0) * isRoad * 0.80);
        baseAlbedo = mix(baseAlbedo, vec3(0.84, 0.89, 0.96) * paintWear, edgeLine * isRoad * 0.82);
      }

      if (isSidewalk > 0.01) {
        float slab = smoothstep(0.02, 0.05, abs(fract(vWorldPos.z * 0.25) - 0.5))
                   * smoothstep(0.02, 0.05, abs(fract(absLat * 0.45) - 0.5));
        vec3 concreteCol = vec3(0.070, 0.082, 0.110) * (0.78 + 0.22 * slab) * mix(0.78, 0.36, puddle);
        baseAlbedo = mix(baseAlbedo, concreteCol, isSidewalk);
      } else if (isRoad < 0.01) {
        baseAlbedo *= 0.40;
      }

      // Planar Mirror Reflection with strong Rough-vs-Puddle contrast
      vec2 projUv = vReflectUv.xy / max(vReflectUv.w, 0.0001);
      float invDist = clamp(12.0 / max(vReflectUv.w, 2.0), 0.16, 1.25);
      vec2 distort = vec2(N.x, N.z) * mix(0.105, 0.012, puddle) * invDist;
      vec2 uvRef = clamp(projUv + distort, vec2(0.002), vec2(0.998));

      float blurScale = mix(0.022, 0.0008, puddle) * (0.65 + 0.65 * roughMap);
      vec3 refl = texture2D(tDiffuse, uvRef).rgb * 0.36;
      refl += texture2D(tDiffuse, clamp(uvRef + vec2(0.0, blurScale * 1.5), 0.002, 0.998)).rgb * 0.20;
      refl += texture2D(tDiffuse, clamp(uvRef - vec2(0.0, blurScale * 1.5), 0.002, 0.998)).rgb * 0.20;
      refl += texture2D(tDiffuse, clamp(uvRef + vec2(blurScale * 0.48, blurScale * 3.0), 0.002, 0.998)).rgb * 0.12;
      refl += texture2D(tDiffuse, clamp(uvRef - vec2(blurScale * 0.48, blurScale * 3.0), 0.002, 0.998)).rgb * 0.12;
      refl = clamp(refl, vec3(0.0), vec3(4.0));
      refl *= mix(vec3(0.68, 0.76, 0.90), vec3(0.96, 0.99, 1.04), puddle);

      // Crisp raindrop splash ring catchlights glistening in standing puddles
      vec3 rippleGlint = vec3(0.55, 0.78, 1.05) * rippleRing * (0.28 + 0.45 * length(refl) * 0.35);

      // Dramatic Roughness-Driven Schlick Fresnel: matte gritty asphalt vs deep dark mirror puddles!
      float f0 = mix(0.04, 0.32, puddle);
      float fresnel = f0 + (1.0 - f0) * pow(max(1.0 - NdotV, 0.0001), mix(4.8, 3.2, puddle));
      float reflStrength = clamp(fresnel * mix(0.32, 1.06, puddle), 0.03, 0.95);

      // === Analytical Dynamic Road Illumination ===
      vec2 relCar = vWorldPos.xz - uCarPos.xz;
      float localFwd = dot(relCar, uCarForward.xz);
      float localRight = dot(relCar, uCarRight.xz);
      vec3 dynamicLight = vec3(0.0);

      // 1. Dual Car Headlights
      if (localFwd > 0.6 && localFwd < 62.0) {
        float beamDist = localFwd - 1.6;
        float spread = 0.28 + max(beamDist, 0.0) * 0.145;
        float beamL = exp(-pow((localRight + 0.72) / spread, 2.0));
        float beamR = exp(-pow((localRight - 0.72) / spread, 2.0));
        float cone = clamp(beamL + beamR, 0.0, 1.35);
        float atten = smoothstep(0.6, 2.5, localFwd) * exp(-max(beamDist, 0.0) * 0.045);
        vec3 hlDir = normalize(vec3(uCarPos.x - vWorldPos.x, 0.75, uCarPos.z - vWorldPos.z));
        vec3 H = normalize(hlDir + V);
        float specPow = mix(16.0, 110.0, 1.0 - surfaceRough);
        float spec = pow(max(dot(N, H), 0.0001), specPow) * mix(0.35, 1.25, puddle);
        dynamicLight += vec3(0.84, 0.93, 1.05) * cone * atten * (0.34 + spec * 0.80);
      }

      // 2. Crimson LED Taillights behind diffuser
      {
        float tailFwd = -localFwd - 1.85;
        float tailSpread = 0.80 + max(tailFwd, 0.0) * 0.30;
        float tailPool = exp(-pow(localRight / tailSpread, 2.0)) * smoothstep(-0.6, 0.4, tailFwd) * exp(-max(tailFwd, 0.0) * 0.24);
        float tailBoost = 1.0 + uBraking * 0.7 + uDrift * 0.35;
        vec3 tailDir = normalize(vec3((uCarPos.x - uCarForward.x * 2.1) - vWorldPos.x, 0.8, (uCarPos.z - uCarForward.z * 2.1) - vWorldPos.z));
        float tailSpec = pow(max(dot(N, normalize(tailDir + V)), 0.0001), mix(14.0, 75.0, puddle));
        dynamicLight += vec3(1.25, 0.06, 0.15) * tailPool * tailBoost * (0.45 + tailSpec * 1.05);
      }

      // 3. Focused Cobalt-Cyan & Magenta Nitro Specular (crisp moody reflection, ZERO whitish-green floor wash!)
      if (uNitro > 0.01) {
        float jetFwd = -localFwd - 2.05;
        float jetMask = exp(-pow(localRight / 0.85, 2.0)) * smoothstep(-0.4, 0.5, jetFwd) * exp(-max(jetFwd, 0.0) * 0.32);
        vec3 nitroCol = mix(vec3(0.05, 0.68, 1.35), vec3(0.95, 0.12, 0.58), clamp(abs(localRight) * 0.9, 0.0, 1.0));
        dynamicLight += nitroCol * jetMask * 0.58 * uNitro;
      }

      // 4. Periodic Overhead Streetlamp Light Pools
      {
        float lampZ = floor(vWorldPos.z / LAMP_SPACING + 0.5) * LAMP_SPACING;
        float lampSide = lateral >= 0.0 ? 1.0 : -1.0;
        float lampX = roadCenterX(lampZ) + lampSide * 8.6;
        vec3 lampPos = vec3(lampX, 8.9, lampZ);
        vec3 toLamp = lampPos - vWorldPos;
        float d2 = dot(toLamp, toLamp);
        float atten = 1.0 / (1.0 + d2 * 0.0085);
        vec3 L = normalize(toLamp);
        float diff = max(dot(N, L), 0.0);
        float spec = pow(max(dot(N, normalize(L + V)), 0.0001), mix(18.0, 115.0, puddle));
        float lampIndex = floor(lampZ / LAMP_SPACING + 0.5);
        float isMagenta = step(0.5, fract(lampIndex * 0.5));
        vec3 lampCol = mix(vec3(0.28, 0.76, 1.15), vec3(0.96, 0.36, 0.72), isMagenta * 0.42);
        dynamicLight += lampCol * atten * (diff * 0.28 + spec * mix(0.32, 1.45, puddle));
      }

      vec3 ambient = baseAlbedo * vec3(0.11, 0.16, 0.26);
      vec3 surface = ambient + baseAlbedo * dynamicLight * 1.15 + dynamicLight * mix(0.10, 0.40, puddle);
      vec3 finalCol = mix(surface, refl, reflStrength) + refl * puddle * 0.08 + rippleGlint;

      // 5. Pitch-Black Chassis + 4-Tire Contact Shadow AO directly fused to the wet asphalt!
      {
        vec2 boxDist = abs(vec2(localRight, localFwd)) - vec2(0.88, 2.06);
        float sdf = length(max(boxDist, 0.0)) + min(max(boxDist.x, boxDist.y), 0.0);
        float chassisAO = smoothstep(-0.22, 0.76, sdf);

        // 4 individual tight tire-contact AO wells (FL, FR, RL, RR)
        float dFL = length((vec2(localRight, localFwd) - vec2(-0.84, 1.16)) * vec2(1.8, 1.2));
        float dFR = length((vec2(localRight, localFwd) - vec2(0.83, 1.16)) * vec2(1.8, 1.2));
        float dRL = length((vec2(localRight, localFwd) - vec2(-0.82, -1.50)) * vec2(1.7, 1.15));
        float dRR = length((vec2(localRight, localFwd) - vec2(0.82, -1.50)) * vec2(1.7, 1.15));
        float tireAO = min(min(smoothstep(0.28, 0.85, dFL), smoothstep(0.28, 0.85, dFR)),
                           min(smoothstep(0.28, 0.85, dRL), smoothstep(0.28, 0.85, dRR)));

        float totalAO = min(chassisAO, tireAO);
        finalCol *= mix(0.03, 1.0, totalAO);
      }

      // Deep teal-indigo atmospheric night mist matching scene.fog
      float fogFactor = 1.0 - exp(-pow(viewDist * uFogDensity, 2.0));
      finalCol = mix(finalCol, uFogColor, clamp(fogFactor, 0.0, 1.0));

      gl_FragColor = vec4(finalCol, 1.0);

      #include <tonemapping_fragment>
      #include <colorspace_fragment>
    }
  `,
};

function buildRoadsideBarriers(zMin: number, zMax: number, step: number): THREE.Group {
  const group = new THREE.Group();
  group.name = 'RoadsideBarriers';

  const curbMat = new THREE.MeshStandardMaterial({ color: 0x171d29, roughness: 0.45, metalness: 0.25 });
  const railMat = new THREE.MeshStandardMaterial({ color: 0x343f52, roughness: 0.30, metalness: 0.85 });
  const chevronCyanMat = new THREE.MeshStandardMaterial({
    color: 0x00f0ff,
    emissive: 0x00e5ff,
    emissiveIntensity: 2.2,
    toneMapped: false,
  });
  const chevronMagMat = new THREE.MeshStandardMaterial({
    color: 0xff2288,
    emissive: 0xff1f84,
    emissiveIntensity: 2.3,
    toneMapped: false,
  });

  const zCount = Math.floor((zMax - zMin) / step);
  const curbGeo = new THREE.BoxGeometry(0.62, 0.28, step + 0.14);
  const railGeo = new THREE.BoxGeometry(0.14, 0.22, step + 0.14);
  const postGeo = new THREE.BoxGeometry(0.14, 0.76, 0.14);
  const stripGeo = new THREE.BoxGeometry(0.06, 0.09, 1.05);

  const totalSegs = zCount * 2;
  const curbInst = new THREE.InstancedMesh(curbGeo, curbMat, totalSegs);
  const railInst = new THREE.InstancedMesh(railGeo, railMat, totalSegs);
  const postInst = new THREE.InstancedMesh(postGeo, railMat, totalSegs);
  const stripCyanInst = new THREE.InstancedMesh(stripGeo, chevronCyanMat, Math.ceil(totalSegs / 2));
  const stripMagInst = new THREE.InstancedMesh(stripGeo, chevronMagMat, Math.ceil(totalSegs / 2));

  const dummy = new THREE.Object3D();
  let idx = 0;
  let cIdx = 0;
  let mIdx = 0;

  for (let i = 0; i < zCount; i++) {
    const z = zMin + (i + 0.5) * step;
    const cx = getRoadCenterX(z);
    const yaw = getRoadHeading(z);
    for (const side of [-1, 1]) {
      const edgeX = cx + side * 11.55;
      dummy.position.set(edgeX, 0.12, z);
      dummy.rotation.set(0, yaw, 0);
      dummy.scale.set(1, 1, 1);
      dummy.updateMatrix();
      curbInst.setMatrixAt(idx, dummy.matrix);

      const railX = cx + side * 11.92;
      dummy.position.set(railX, 0.64, z);
      dummy.updateMatrix();
      railInst.setMatrixAt(idx, dummy.matrix);

      dummy.position.set(railX + side * 0.08, 0.38, z);
      dummy.updateMatrix();
      postInst.setMatrixAt(idx, dummy.matrix);

      if (i % 3 === 0) {
        dummy.position.set(railX - side * 0.08, 0.64, z);
        dummy.updateMatrix();
        if (side < 0) {
          if (cIdx < stripCyanInst.count) stripCyanInst.setMatrixAt(cIdx++, dummy.matrix);
        } else {
          if (mIdx < stripMagInst.count) stripMagInst.setMatrixAt(mIdx++, dummy.matrix);
        }
      }
      idx++;
    }
  }

  curbInst.count = idx;
  railInst.count = idx;
  postInst.count = idx;
  stripCyanInst.count = cIdx;
  stripMagInst.count = mIdx;
  [curbInst, railInst, postInst, stripCyanInst, stripMagInst].forEach((m) => {
    m.instanceMatrix.needsUpdate = true;
    m.frustumCulled = false;
  });

  group.add(curbInst, railInst, postInst, stripCyanInst, stripMagInst);
  return group;
}

export async function createWetRoadRig(
  renderer: THREE.WebGLRenderer,
  fogColor: THREE.Color,
  fogDensity: number,
): Promise<WetRoadRig> {
  const loader = new THREE.TextureLoader();
  const maxAniso = Math.min(16, renderer.capabilities.getMaxAnisotropy());

  const [diffTex, norTex, roughTex] = await Promise.all([
    loader.loadAsync('./assets/pbr/asphalt_diff.jpg'),
    loader.loadAsync('./assets/pbr/asphalt_nor.jpg'),
    loader.loadAsync('./assets/pbr/asphalt_rough.jpg'),
  ]);

  diffTex.colorSpace = THREE.SRGBColorSpace;
  norTex.colorSpace = THREE.NoColorSpace;
  roughTex.colorSpace = THREE.NoColorSpace;
  for (const tex of [diffTex, norTex, roughTex]) {
    tex.wrapS = THREE.RepeatWrapping;
    tex.wrapT = THREE.RepeatWrapping;
    tex.anisotropy = maxAniso;
    tex.needsUpdate = true;
  }

  const group = new THREE.Group();
  group.name = 'WetAsphaltBoulevard';

  const planeGeo = new THREE.PlaneGeometry(260, 720, 1, 1);
  const reflector = new Reflector(planeGeo, {
    clipBias: 0.004,
    textureWidth: 1024,
    textureHeight: 1024,
    color: 0xffffff,
    multisample: 4,
    shader: WetAsphaltShader,
  });
  reflector.rotation.x = -Math.PI / 2;
  reflector.position.y = 0;
  reflector.frustumCulled = false;

  const uniforms = (reflector.material as THREE.ShaderMaterial).uniforms;
  uniforms.tAsphaltDiff.value = diffTex;
  uniforms.tAsphaltNor.value = norTex;
  uniforms.tAsphaltRough.value = roughTex;
  uniforms.uFogColor.value.copy(fogColor);
  uniforms.uFogDensity.value = fogDensity;

  group.add(reflector);

  const barriers = buildRoadsideBarriers(-TRACK_PERIOD * 1.25, TRACK_PERIOD * 0.75, 4.0);
  group.add(barriers);

  return {
    group,
    reflector,
    uniforms,
    update(time, carPos, carForward, carRight, nitro, drift, braking, speed) {
      reflector.position.x = Math.round(carPos.x / 20) * 20;
      reflector.position.z = Math.round(carPos.z / 20) * 20;

      uniforms.uTime.value = time;
      uniforms.uCarPos.value.copy(carPos);
      uniforms.uCarForward.value.copy(carForward);
      uniforms.uCarRight.value.copy(carRight);
      uniforms.uNitro.value = nitro;
      uniforms.uDrift.value = drift;
      uniforms.uBraking.value = braking;
      uniforms.uSpeed.value = speed;
    },
  };
}
