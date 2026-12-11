import * as THREE from 'three';
import { Reflector } from 'three/addons/objects/Reflector.js';
import {
  FIELD_MIN_X,
  FIELD_MIN_Z,
  FIELD_RES,
  FIELD_SIZE_X,
  FIELD_SIZE_Z,
  LAMP_SPACING,
  ROAD_HALF_WIDTH,
  type ClosedCircuitTrack,
} from './track';

export { LAMP_SPACING, ROAD_HALF_WIDTH };

export interface WetRoadRig {
  group: THREE.Group;
  reflector: Reflector;
  uniforms: Record<string, THREE.IUniform>;
  setStartLights: (state: 'red' | 'amber' | 'green') => void;
  pulseCheckpoint: (index: number) => void;
  update: (
    time: number,
    carPos: THREE.Vector3,
    carForward: THREE.Vector3,
    carRight: THREE.Vector3,
    nitro: number,
    drift: number,
    braking: number,
    speed: number,
    wetness: number,
    rivalPositions: THREE.Vector3[],
    rivalForwards: THREE.Vector3[],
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
    tTrackField: { value: null },
    uFieldMin: { value: new THREE.Vector2(FIELD_MIN_X, FIELD_MIN_Z) },
    uFieldSize: { value: new THREE.Vector2(FIELD_SIZE_X, FIELD_SIZE_Z) },
    uTrackLength: { value: 2257.5 },
    uTime: { value: 0 },
    uCarPos: { value: new THREE.Vector3(0, 0, 0) },
    uCarForward: { value: new THREE.Vector3(0, 0, -1) },
    uCarRight: { value: new THREE.Vector3(1, 0, 0) },
    uNitro: { value: 0 },
    uDrift: { value: 0 },
    uBraking: { value: 0 },
    uSpeed: { value: 0 },
    uWetness: { value: 1.0 },
    uFogColor: { value: new THREE.Color(0x06101e) },
    uFogDensity: { value: 0.0052 },
    uRivalPos: {
      value: [new THREE.Vector3(9999, 0, 9999), new THREE.Vector3(9999, 0, 9999), new THREE.Vector3(9999, 0, 9999)],
    },
    uRivalFwd: {
      value: [new THREE.Vector3(0, 0, -1), new THREE.Vector3(0, 0, -1), new THREE.Vector3(0, 0, -1)],
    },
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
    uniform sampler2D tTrackField;
    uniform vec2 uFieldMin;
    uniform vec2 uFieldSize;
    uniform float uTrackLength;
    uniform float uTime;
    uniform vec3 uCarPos;
    uniform vec3 uCarForward;
    uniform vec3 uCarRight;
    uniform float uNitro;
    uniform float uDrift;
    uniform float uBraking;
    uniform float uSpeed;
    uniform float uWetness;
    uniform vec3 uFogColor;
    uniform float uFogDensity;
    uniform vec3 uRivalPos[3];
    uniform vec3 uRivalFwd[3];

    varying vec4 vReflectUv;
    varying vec3 vWorldPos;

    #include <logdepthbuf_pars_fragment>

    const float FIELD_RES_F = ${FIELD_RES}.0;
    const float LAMP_SPACING = 34.0;
    const float TWO_PI = 6.28318530718;

    vec4 sampleTrackField(vec2 worldXZ) {
      vec2 gridF = (worldXZ - uFieldMin) / uFieldSize * FIELD_RES_F - 0.5;
      vec2 i0 = clamp(floor(gridF), vec2(0.0), vec2(FIELD_RES_F - 2.0));
      vec2 f = clamp(gridF - i0, vec2(0.0), vec2(1.0));
      vec2 uv00 = (i0 + vec2(0.5, 0.5)) / FIELD_RES_F;
      vec2 uv10 = (i0 + vec2(1.5, 0.5)) / FIELD_RES_F;
      vec2 uv01 = (i0 + vec2(0.5, 1.5)) / FIELD_RES_F;
      vec2 uv11 = (i0 + vec2(1.5, 1.5)) / FIELD_RES_F;
      vec4 s00 = texture2D(tTrackField, uv00);
      vec4 s10 = texture2D(tTrackField, uv10);
      vec4 s01 = texture2D(tTrackField, uv01);
      vec4 s11 = texture2D(tTrackField, uv11);
      return mix(mix(s00, s10, f.x), mix(s01, s11, f.x), f.y);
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

      vec4 trk = sampleTrackField(vWorldPos.xz);
      float lateral = trk.r;
      float theta = atan(trk.b, trk.g);
      if (theta < 0.0) theta += TWO_PI;
      float trackS = (theta / TWO_PI) * uTrackLength;

      float absLat = abs(lateral);
      float isRoad = 1.0 - smoothstep(11.15, 11.45, absLat);
      float isSidewalk = smoothstep(11.15, 11.45, absLat) * (1.0 - smoothstep(15.2, 15.8, absLat));
      float viewDist = length(cameraPosition - vWorldPos);

      // Track-aligned UV for crisp curved asphalt grain & lane lines
      vec2 uvFine = vec2(lateral, trackS) * 0.52;
      vec2 uvMicro = vec2(lateral * 1.18 + trackS * 0.14, trackS * 1.18 - lateral * 0.14);
      vec2 uvMacro = vec2(lateral * 0.095 + trackS * 0.02, trackS * 0.095 - lateral * 0.02);

      vec3 diffFine = texture2D(tAsphaltDiff, uvFine).rgb;
      vec3 diffMacro = texture2D(tAsphaltDiff, uvMacro).rgb;
      vec3 asphaltAlbedo = mix(diffFine, diffMacro, 0.28);

      vec3 norFine = texture2D(tAsphaltNor, uvFine).xyz * 2.0 - 1.0;
      vec3 norMicro = texture2D(tAsphaltNor, uvMicro).xyz * 2.0 - 1.0;
      float closeWeight = 1.0 - smoothstep(4.0, 24.0, viewDist);
      vec2 microNor = mix(norFine.xy, (norFine.xy * 0.55 + norMicro.xy * 0.45), closeWeight);
      float roughMap = mix(texture2D(tAsphaltRough, uvFine).r, texture2D(tAsphaltRough, uvMacro).r, 0.25);

      // Puddle mask in track-aligned coordinates, modulated by uWetness
      float pNoise = fbm(vec2(lateral * 0.17, trackS * 0.068));
      float pDetail = vnoise(vec2(lateral * 0.52, trackS * 0.24)) * 0.16;
      float wheelRutPool = exp(-pow((absLat - 5.2) * 0.72, 2.0)) * 0.15
                         + exp(-pow((absLat - 9.4) * 0.85, 2.0)) * 0.24
                         + exp(-pow((absLat - 0.6) * 0.80, 2.0)) * 0.14;
      float wetShift = (uWetness - 1.0) * 0.22;
      float puddleRaw = pNoise + pDetail + wheelRutPool - roughMap * 0.24 + wetShift;
      float puddle = smoothstep(0.49, 0.61, puddleRaw) * clamp(uWetness * 1.05, 0.15, 1.0);
      float plazaPuddle = smoothstep(0.50, 0.64, pNoise + pDetail + wetShift) * clamp(uWetness, 0.15, 1.0);
      puddle = mix(plazaPuddle * 0.82, puddle, isRoad);

      float surfaceRough = mix(0.72 + roughMap * 0.16, 0.04, puddle);
      float wetness = mix(0.28 * clamp(uWetness, 0.2, 1.2), 1.0, puddle);

      vec3 rip = rainRipples(vWorldPos.xz * 1.15, uTime);
      float puddleFade = smoothstep(0.35, 0.85, puddle) * (1.0 - smoothstep(16.0, 62.0, viewDist)) * clamp(uWetness, 0.1, 1.0);
      vec2 rippleNor = rip.xy * puddleFade;
      float rippleRing = rip.z * puddleFade;

      float grainStrength = mix(0.46, 0.025, puddle) * mix(0.65, 1.0, isRoad);
      vec3 N = normalize(vec3(microNor.x * grainStrength + rippleNor.x, 1.0, microNor.y * grainStrength + rippleNor.y));
      vec3 V = normalize(cameraPosition - vWorldPos);
      float NdotV = clamp(dot(N, V), 0.02, 1.0);

      vec3 baseAlbedo = asphaltAlbedo * mix(0.54, 0.17, wetness);
      if (isRoad > 0.01) {
        float c1 = 1.0 - smoothstep(0.06, 0.11, abs(lateral - 0.18));
        float c2 = 1.0 - smoothstep(0.06, 0.11, abs(lateral + 0.18));
        float centerLine = clamp(c1 + c2, 0.0, 1.0);

        float dashPattern = smoothstep(0.44, 0.49, fract(trackS * 0.075)) * (1.0 - smoothstep(0.92, 0.97, fract(trackS * 0.075)));
        float lane1 = (1.0 - smoothstep(0.055, 0.105, abs(absLat - 3.9))) * dashPattern;
        float lane2 = (1.0 - smoothstep(0.055, 0.105, abs(absLat - 7.7))) * dashPattern;
        float edgeLine = 1.0 - smoothstep(0.08, 0.14, abs(absLat - 10.65));

        float paintWear = smoothstep(0.16, 0.62, asphaltAlbedo.r + 0.34) * mix(0.90, 0.32, puddle);
        baseAlbedo = mix(baseAlbedo, vec3(0.90, 0.56, 0.07) * paintWear, centerLine * isRoad * 0.88);
        baseAlbedo = mix(baseAlbedo, vec3(0.78, 0.84, 0.92) * paintWear, clamp(lane1 + lane2, 0.0, 1.0) * isRoad * 0.80);
        baseAlbedo = mix(baseAlbedo, vec3(0.84, 0.89, 0.96) * paintWear, edgeLine * isRoad * 0.82);

        // Start / Finish Checkered Strip at trackS ≈ 0
        float sfDist = min(trackS, uTrackLength - trackS);
        if (sfDist < 1.85 && absLat < 10.6) {
          float checkX = floor((lateral + 11.4) / 0.85);
          float checkS = floor((sfDist + 1.85) / 0.85);
          float chk = mod(checkX + checkS, 2.0);
          vec3 chkCol = mix(vec3(0.05, 0.06, 0.09), vec3(0.92, 0.96, 1.0), chk);
          baseAlbedo = mix(baseAlbedo, chkCol * mix(0.92, 0.46, puddle), isRoad * 0.90);
        }
      }

      if (isSidewalk > 0.01) {
        float slab = smoothstep(0.02, 0.05, abs(fract(trackS * 0.25) - 0.5))
                   * smoothstep(0.02, 0.05, abs(fract(absLat * 0.45) - 0.5));
        vec3 concreteCol = vec3(0.070, 0.082, 0.110) * (0.78 + 0.22 * slab) * mix(0.78, 0.36, puddle);
        baseAlbedo = mix(baseAlbedo, concreteCol, isSidewalk);
      } else if (isRoad < 0.01) {
        baseAlbedo *= 0.40;
      }

      // Planar Mirror Reflection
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

      vec3 rippleGlint = vec3(0.55, 0.78, 1.05) * rippleRing * (0.28 + 0.45 * length(refl) * 0.35);

      float f0 = mix(0.04, 0.32, puddle);
      float fresnel = f0 + (1.0 - f0) * pow(max(1.0 - NdotV, 0.0001), mix(4.8, 3.2, puddle));
      float reflStrength = clamp(fresnel * mix(0.32, 1.06, puddle), 0.03, 0.95);

      // === Analytical Dynamic Road Illumination (Player Car) ===
      vec2 relCar = vWorldPos.xz - uCarPos.xz;
      float localFwd = dot(relCar, uCarForward.xz);
      float localRight = dot(relCar, uCarRight.xz);
      vec3 dynamicLight = vec3(0.0);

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

      {
        float tailFwd = -localFwd - 1.85;
        float tailSpread = 0.80 + max(tailFwd, 0.0) * 0.30;
        float tailPool = exp(-pow(localRight / tailSpread, 2.0)) * smoothstep(-0.6, 0.4, tailFwd) * exp(-max(tailFwd, 0.0) * 0.24);
        float tailBoost = 1.0 + uBraking * 0.7 + uDrift * 0.35;
        vec3 tailDir = normalize(vec3((uCarPos.x - uCarForward.x * 2.1) - vWorldPos.x, 0.8, (uCarPos.z - uCarForward.z * 2.1) - vWorldPos.z));
        float tailSpec = pow(max(dot(N, normalize(tailDir + V)), 0.0001), mix(14.0, 75.0, puddle));
        dynamicLight += vec3(1.25, 0.06, 0.15) * tailPool * tailBoost * (0.45 + tailSpec * 1.05);
      }

      if (uNitro > 0.01) {
        float jetFwd = -localFwd - 2.05;
        float jetMask = exp(-pow(localRight / 0.85, 2.0)) * smoothstep(-0.4, 0.5, jetFwd) * exp(-max(jetFwd, 0.0) * 0.32);
        vec3 nitroCol = mix(vec3(0.05, 0.68, 1.35), vec3(0.95, 0.12, 0.58), clamp(abs(localRight) * 0.9, 0.0, 1.0));
        dynamicLight += nitroCol * jetMask * 0.58 * uNitro;
      }

      // === Rival Cars Headlight + Taillight Pools ===
      float totalAO = 1.0;
      for (int r = 0; r < 3; r++) {
        vec2 rRel = vWorldPos.xz - uRivalPos[r].xz;
        if (dot(rRel, rRel) < 2200.0) {
          vec2 rFwd2 = normalize(uRivalFwd[r].xz);
          vec2 rRight2 = vec2(-rFwd2.y, rFwd2.x);
          float rLf = dot(rRel, rFwd2);
          float rLr = dot(rRel, rRight2);

          if (rLf > 0.6 && rLf < 42.0) {
            float bDist = rLf - 1.5;
            float spr = 0.28 + max(bDist, 0.0) * 0.135;
            float cone = clamp(exp(-pow((rLr + 0.72) / spr, 2.0)) + exp(-pow((rLr - 0.72) / spr, 2.0)), 0.0, 1.2);
            float att = smoothstep(0.6, 2.2, rLf) * exp(-max(bDist, 0.0) * 0.055);
            dynamicLight += vec3(0.75, 0.88, 1.02) * cone * att * 0.36;
          }
          float tFwd = -rLf - 1.85;
          if (tFwd > -0.6 && tFwd < 14.0) {
            float tSpr = 0.75 + max(tFwd, 0.0) * 0.28;
            float tPool = exp(-pow(rLr / tSpr, 2.0)) * smoothstep(-0.5, 0.4, tFwd) * exp(-max(tFwd, 0.0) * 0.28);
            dynamicLight += vec3(1.05, 0.05, 0.14) * tPool * 0.46;
          }
          vec2 rBox = abs(vec2(rLr, rLf)) - vec2(0.88, 2.06);
          float rSdf = length(max(rBox, 0.0)) + min(max(rBox.x, rBox.y), 0.0);
          totalAO = min(totalAO, smoothstep(-0.20, 0.72, rSdf));
        }
      }

      // === Periodic Overhead Streetlamp Light Pools along Track ===
      {
        float lampIdx = floor(trackS / LAMP_SPACING + 0.5);
        float lampS = lampIdx * LAMP_SPACING;
        float dLampS = trackS - lampS;
        float lampSide = lateral >= 0.0 ? 1.0 : -1.0;
        float dLampLat = lateral - lampSide * 8.6;
        float d2 = dLampS * dLampS + dLampLat * dLampLat + 8.9 * 8.9;
        float atten = 1.0 / (1.0 + d2 * 0.0085);
        vec3 L = normalize(vec3(-dLampLat * 0.25, 8.9, -dLampS * 0.25));
        float diff = max(dot(N, L), 0.0);
        float spec = pow(max(dot(N, normalize(L + V)), 0.0001), mix(18.0, 115.0, puddle));
        float isMagenta = step(0.5, fract(lampIdx * 0.5));
        vec3 lampCol = mix(vec3(0.28, 0.76, 1.15), vec3(0.96, 0.36, 0.72), isMagenta * 0.42);
        dynamicLight += lampCol * atten * (diff * 0.28 + spec * mix(0.32, 1.45, puddle)) * isRoad;
      }

      vec3 ambient = baseAlbedo * vec3(0.11, 0.16, 0.26);
      vec3 surface = ambient + baseAlbedo * dynamicLight * 1.15 + dynamicLight * mix(0.10, 0.40, puddle);
      vec3 finalCol = mix(surface, refl, reflStrength) + refl * puddle * 0.08 + rippleGlint;

      // Pitch-Black Chassis + 4-Tire Contact Shadow AO (Player + Rivals)
      {
        vec2 boxDist = abs(vec2(localRight, localFwd)) - vec2(0.88, 2.06);
        float sdf = length(max(boxDist, 0.0)) + min(max(boxDist.x, boxDist.y), 0.0);
        float chassisAO = smoothstep(-0.22, 0.76, sdf);

        float dFL = length((vec2(localRight, localFwd) - vec2(-0.84, 1.16)) * vec2(1.8, 1.2));
        float dFR = length((vec2(localRight, localFwd) - vec2(0.83, 1.16)) * vec2(1.8, 1.2));
        float dRL = length((vec2(localRight, localFwd) - vec2(-0.82, -1.50)) * vec2(1.7, 1.15));
        float dRR = length((vec2(localRight, localFwd) - vec2(0.82, -1.50)) * vec2(1.7, 1.15));
        float tireAO = min(min(smoothstep(0.28, 0.85, dFL), smoothstep(0.28, 0.85, dFR)),
                           min(smoothstep(0.28, 0.85, dRL), smoothstep(0.28, 0.85, dRR)));

        totalAO = min(totalAO, min(chassisAO, tireAO));
        finalCol *= mix(0.03, 1.0, totalAO);
      }

      float fogFactor = 1.0 - exp(-pow(viewDist * uFogDensity, 2.0));
      finalCol = mix(finalCol, uFogColor, clamp(fogFactor, 0.0, 1.0));

      gl_FragColor = vec4(finalCol, 1.0);

      #include <tonemapping_fragment>
      #include <colorspace_fragment>
    }
  `,
};

function buildClosedTrackBarriers(track: ClosedCircuitTrack): THREE.Group {
  const group = new THREE.Group();
  group.name = 'ClosedTrackBarriers';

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

  const step = 4.5;
  const segCount = Math.floor(track.totalLength / step);
  const actualStep = track.totalLength / segCount;

  const curbGeo = new THREE.BoxGeometry(0.62, 0.28, actualStep + 0.28);
  const railGeo = new THREE.BoxGeometry(0.14, 0.24, actualStep + 0.28);
  const postGeo = new THREE.BoxGeometry(0.14, 0.78, 0.14);
  const stripGeo = new THREE.BoxGeometry(0.06, 0.10, 1.15);

  const totalSegs = segCount * 2;
  const curbInst = new THREE.InstancedMesh(curbGeo, curbMat, totalSegs);
  const railInst = new THREE.InstancedMesh(railGeo, railMat, totalSegs);
  const postInst = new THREE.InstancedMesh(postGeo, railMat, totalSegs);
  const stripCyanInst = new THREE.InstancedMesh(stripGeo, chevronCyanMat, Math.ceil(totalSegs / 2));
  const stripMagInst = new THREE.InstancedMesh(stripGeo, chevronMagMat, Math.ceil(totalSegs / 2));

  const dummy = new THREE.Object3D();
  const pos = new THREE.Vector3();
  const tan = new THREE.Vector3();
  const right = new THREE.Vector3();
  let idx = 0;
  let cIdx = 0;
  let mIdx = 0;

  for (let i = 0; i < segCount; i++) {
    const s = (i + 0.5) * actualStep;
    const smp = track.sampleAtS(s, pos, tan, right);

    for (const side of [-1, 1]) {
      dummy.position.copy(smp.pos).addScaledVector(right, side * (ROAD_HALF_WIDTH + 0.25));
      dummy.position.y = 0.12;
      dummy.rotation.set(0, smp.heading, 0);
      dummy.scale.set(1, 1, 1);
      dummy.updateMatrix();
      curbInst.setMatrixAt(idx, dummy.matrix);

      dummy.position.copy(smp.pos).addScaledVector(right, side * (ROAD_HALF_WIDTH + 0.55));
      dummy.position.y = 0.65;
      dummy.updateMatrix();
      railInst.setMatrixAt(idx, dummy.matrix);

      dummy.position.copy(smp.pos).addScaledVector(right, side * (ROAD_HALF_WIDTH + 0.62));
      dummy.position.y = 0.39;
      dummy.updateMatrix();
      postInst.setMatrixAt(idx, dummy.matrix);

      if (i % 3 === 0) {
        dummy.position.copy(smp.pos).addScaledVector(right, side * (ROAD_HALF_WIDTH + 0.46));
        dummy.position.y = 0.66;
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

function createChevronTexture(turnRight: boolean): THREE.CanvasTexture {
  const c = document.createElement('canvas');
  c.width = 256;
  c.height = 128;
  const ctx = c.getContext('2d')!;
  ctx.fillStyle = '#070b14';
  ctx.fillRect(0, 0, 256, 128);

  ctx.strokeStyle = '#ff9d1c';
  ctx.lineWidth = 8;
  ctx.strokeRect(4, 4, 248, 120);

  // Two crisp directional arrows pointing right or left
  ctx.fillStyle = '#ffb82e';
  for (const cx of [78, 174]) {
    ctx.beginPath();
    if (turnRight) {
      ctx.moveTo(cx - 26, 22);
      ctx.lineTo(cx + 6, 22);
      ctx.lineTo(cx + 34, 64);
      ctx.lineTo(cx + 6, 106);
      ctx.lineTo(cx - 26, 106);
      ctx.lineTo(cx + 2, 64);
    } else {
      ctx.moveTo(cx + 26, 22);
      ctx.lineTo(cx - 6, 22);
      ctx.lineTo(cx - 34, 64);
      ctx.lineTo(cx - 6, 106);
      ctx.lineTo(cx + 26, 106);
      ctx.lineTo(cx - 2, 64);
    }
    ctx.closePath();
    ctx.fill();
  }

  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.needsUpdate = true;
  return tex;
}

function buildCornerWarningChevrons(track: ClosedCircuitTrack): THREE.Group {
  const group = new THREE.Group();
  group.name = 'CornerChevrons';

  const rightTex = createChevronTexture(true);
  const leftTex = createChevronTexture(false);
  const makeBoardMat = (tex: THREE.CanvasTexture) =>
    new THREE.MeshStandardMaterial({
      map: tex,
      emissive: new THREE.Color(0xffaa22),
      emissiveMap: tex,
      emissiveIntensity: 1.5,
      roughness: 0.25,
      toneMapped: false,
    });
  const rightMat = makeBoardMat(rightTex);
  const leftMat = makeBoardMat(leftTex);
  const postMat = new THREE.MeshStandardMaterial({ color: 0x222a38, metalness: 0.8, roughness: 0.35 });

  const rightMarkers = track.cornerChevrons.filter((m) => m.turnSign > 0);
  const leftMarkers = track.cornerChevrons.filter((m) => m.turnSign < 0);

  const boardGeo = new THREE.BoxGeometry(2.3, 1.15, 0.16);
  const poleGeo = new THREE.CylinderGeometry(0.08, 0.08, 2.2, 8);
  const dummy = new THREE.Object3D();

  const populate = (markers: typeof rightMarkers, mat: THREE.Material) => {
    if (markers.length === 0) return;
    const boardInst = new THREE.InstancedMesh(boardGeo, mat, markers.length);
    const poleInst = new THREE.InstancedMesh(poleGeo, postMat, markers.length);
    markers.forEach((m, i) => {
      dummy.position.set(m.pos.x, 1.85, m.pos.z);
      dummy.rotation.set(0, m.heading + m.turnSign * 0.24, 0);
      dummy.scale.set(1, 1, 1);
      dummy.updateMatrix();
      boardInst.setMatrixAt(i, dummy.matrix);

      dummy.position.set(m.pos.x, 1.0, m.pos.z);
      dummy.updateMatrix();
      poleInst.setMatrixAt(i, dummy.matrix);
    });
    boardInst.instanceMatrix.needsUpdate = true;
    poleInst.instanceMatrix.needsUpdate = true;
    boardInst.frustumCulled = false;
    poleInst.frustumCulled = false;
    group.add(boardInst, poleInst);
  };

  populate(rightMarkers, rightMat);
  populate(leftMarkers, leftMat);
  return group;
}

function createStartFinishArch(track: ClosedCircuitTrack) {
  const smp = track.sampleAtS(0);
  const archGroup = new THREE.Group();
  archGroup.name = 'StartFinishGantry';
  archGroup.position.copy(smp.pos);
  archGroup.rotation.y = smp.heading;

  const darkSteel = new THREE.MeshStandardMaterial({ color: 0x161d2b, metalness: 0.86, roughness: 0.28 });
  const limeNeon = new THREE.MeshStandardMaterial({ color: 0xc8ff2e, emissive: 0xc8ff2e, emissiveIntensity: 2.3, toneMapped: false });
  const magNeon = new THREE.MeshStandardMaterial({ color: 0xff2288, emissive: 0xff2288, emissiveIntensity: 2.3, toneMapped: false });

  // Twin side towers
  const pillarGeo = new THREE.BoxGeometry(1.15, 9.2, 1.5);
  for (const side of [-1, 1]) {
    const pillar = new THREE.Mesh(pillarGeo, darkSteel);
    pillar.position.set(side * (ROAD_HALF_WIDTH + 1.1), 4.6, 0);
    archGroup.add(pillar);

    const strip = new THREE.Mesh(new THREE.BoxGeometry(0.16, 8.2, 0.16), side < 0 ? limeNeon : magNeon);
    strip.position.set(side * (ROAD_HALF_WIDTH + 0.45), 4.4, 0.6);
    archGroup.add(strip);
  }

  // Overhead span truss
  const spanWidth = (ROAD_HALF_WIDTH + 1.6) * 2;
  const beam = new THREE.Mesh(new THREE.BoxGeometry(spanWidth, 1.65, 1.65), darkSteel);
  beam.position.set(0, 8.6, 0);
  archGroup.add(beam);

  // Illuminated START / FINISH banner canvas
  const c = document.createElement('canvas');
  c.width = 1024;
  c.height = 192;
  const ctx = c.getContext('2d')!;
  ctx.fillStyle = '#070b15';
  ctx.fillRect(0, 0, 1024, 192);
  ctx.strokeStyle = '#c8ff2e';
  ctx.lineWidth = 8;
  ctx.strokeRect(8, 8, 1008, 176);

  // Checkered flank squares
  for (let sideX of [24, 916]) {
    for (let r = 0; r < 4; r++) {
      for (let col = 0; col < 2; col++) {
        ctx.fillStyle = (r + col) % 2 === 0 ? '#ffffff' : '#111622';
        ctx.fillRect(sideX + col * 42, 24 + r * 36, 42, 36);
      }
    }
  }
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillStyle = '#c8ff2e';
  ctx.font = '900 48px Inter, system-ui, sans-serif';
  ctx.fillText('UNBOUND // NIGHTLINE', 512, 72);
  ctx.fillStyle = '#ffffff';
  ctx.font = '800 28px Inter, system-ui, sans-serif';
  ctx.fillText('START  •  FINISH  •  2 LAPS', 512, 134);

  const bannerTex = new THREE.CanvasTexture(c);
  bannerTex.colorSpace = THREE.SRGBColorSpace;
  const bannerMat = new THREE.MeshStandardMaterial({
    map: bannerTex,
    emissive: new THREE.Color(0xffffff),
    emissiveMap: bannerTex,
    emissiveIntensity: 1.35,
    roughness: 0.25,
    toneMapped: false,
  });
  const banner = new THREE.Mesh(new THREE.PlaneGeometry(spanWidth - 3.6, 1.45), bannerMat);
  banner.position.set(0, 8.6, 0.85);
  archGroup.add(banner);
  const bannerBack = banner.clone();
  bannerBack.rotation.y = Math.PI;
  bannerBack.position.z = -0.85;
  archGroup.add(bannerBack);

  // 3 Start Light Pods on the gantry
  const lightMats: THREE.MeshStandardMaterial[] = [];
  const podGeo = new THREE.CylinderGeometry(0.32, 0.32, 0.35, 16);
  podGeo.rotateX(Math.PI / 2);
  for (const lx of [-2.4, 0, 2.4]) {
    const lm = new THREE.MeshStandardMaterial({
      color: 0xff1838,
      emissive: 0xff1838,
      emissiveIntensity: 3.4,
      toneMapped: false,
    });
    lightMats.push(lm);
    const pod = new THREE.Mesh(podGeo, lm);
    pod.position.set(lx, 7.25, 0.85);
    archGroup.add(pod);
  }

  return {
    archGroup,
    setStartLights(state: 'red' | 'amber' | 'green') {
      const hex = state === 'green' ? 0xb8ff2c : state === 'amber' ? 0xffa812 : 0xff1838;
      for (const m of lightMats) {
        m.color.setHex(hex);
        m.emissive.setHex(hex);
        m.emissiveIntensity = state === 'green' ? 4.2 : 3.4;
      }
    },
  };
}

function createBoostPadsRig(track: ClosedCircuitTrack) {
  const group = new THREE.Group();
  group.name = 'BoostPads';

  const padUniforms = {
    uTime: { value: 0 },
  };
  const padMat = new THREE.ShaderMaterial({
    transparent: true,
    depthWrite: false,
    blending: THREE.AdditiveBlending,
    uniforms: padUniforms,
    vertexShader: /* glsl */ `
      varying vec2 vUv;
      void main() {
        vUv = uv;
        gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
      }
    `,
    fragmentShader: /* glsl */ `
      uniform float uTime;
      varying vec2 vUv;
      void main() {
        // vUv.y goes 0 (back) -> 1 (front) along pad travel direction
        float border = smoothstep(0.0, 0.09, vUv.x) * smoothstep(1.0, 0.91, vUv.x)
                     * smoothstep(0.0, 0.06, vUv.y) * smoothstep(1.0, 0.94, vUv.y);
        float edgeGlow = (1.0 - smoothstep(0.04, 0.14, min(vUv.x, 1.0 - vUv.x)));
        float chevronCoord = fract((vUv.y * 3.5 - uTime * 2.8) + abs(vUv.x - 0.5) * 1.45);
        float chev = smoothstep(0.35, 0.45, chevronCoord) * (1.0 - smoothstep(0.75, 0.85, chevronCoord));
        vec3 col = mix(vec3(0.0, 0.92, 1.0), vec3(0.78, 1.0, 0.18), chev);
        float alpha = border * (0.28 + chev * 0.72 + edgeGlow * 0.35);
        gl_FragColor = vec4(col * 1.9, clamp(alpha, 0.0, 0.96));
      }
    `,
  });

  const padGeo = new THREE.PlaneGeometry(3.6, 9.0);
  padGeo.rotateX(-Math.PI / 2);

  for (const pad of track.boostPads) {
    const mesh = new THREE.Mesh(padGeo, padMat);
    mesh.position.set(pad.pos.x, 0.024, pad.pos.z);
    mesh.rotation.y = pad.heading;
    mesh.renderOrder = 3;
    group.add(mesh);
  }

  return {
    group,
    update(time: number) {
      padUniforms.uTime.value = time;
    },
  };
}

function createCheckpointGates(track: ClosedCircuitTrack) {
  const group = new THREE.Group();
  group.name = 'CheckpointGates';

  const gateColors = [0x00f0ff, 0xff2288, 0xc8ff2e];
  const gateMats: THREE.MeshStandardMaterial[] = [];
  const gateTimers = [0, 0, 0];

  const poleGeo = new THREE.BoxGeometry(0.42, 6.2, 0.42);
  const barGeo = new THREE.BoxGeometry(ROAD_HALF_WIDTH * 2 + 1.2, 0.24, 0.24);

  track.checkpoints.forEach((cp, idx) => {
    const g = new THREE.Group();
    g.position.copy(cp.pos);
    g.rotation.y = cp.heading;

    const neonMat = new THREE.MeshStandardMaterial({
      color: gateColors[idx % gateColors.length],
      emissive: gateColors[idx % gateColors.length],
      emissiveIntensity: 2.0,
      toneMapped: false,
      transparent: true,
      opacity: 0.88,
    });
    gateMats.push(neonMat);

    for (const side of [-1, 1]) {
      const pole = new THREE.Mesh(poleGeo, neonMat);
      pole.position.set(side * (ROAD_HALF_WIDTH + 0.55), 3.1, 0);
      g.add(pole);
    }
    const topBar = new THREE.Mesh(barGeo, neonMat);
    topBar.position.set(0, 6.1, 0);
    g.add(topBar);
    group.add(g);
  });

  return {
    group,
    pulse(idx: number) {
      if (idx >= 0 && idx < gateTimers.length) gateTimers[idx] = 1.0;
    },
    update(dt: number) {
      for (let i = 0; i < gateMats.length; i++) {
        gateTimers[i] = Math.max(0, gateTimers[i] - dt * 1.8);
        gateMats[i].emissiveIntensity = 1.85 + gateTimers[i] * 3.8;
      }
    },
  };
}

export async function createWetRoadRig(
  renderer: THREE.WebGLRenderer,
  track: ClosedCircuitTrack,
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
  group.name = 'WetAsphaltCircuit';

  // Symmetric 500x500 reflector plane moves with car in 20m snaps -> covers 360° headings cleanly!
  const planeGeo = new THREE.PlaneGeometry(500, 500, 1, 1);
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
  uniforms.tTrackField.value = track.fieldTexture;
  uniforms.uTrackLength.value = track.totalLength;
  uniforms.uFogColor.value.copy(fogColor);
  uniforms.uFogDensity.value = fogDensity;

  group.add(reflector);
  group.add(buildClosedTrackBarriers(track));
  group.add(buildCornerWarningChevrons(track));

  const startArch = createStartFinishArch(track);
  group.add(startArch.archGroup);

  const boostPadsRig = createBoostPadsRig(track);
  group.add(boostPadsRig.group);

  const cpGates = createCheckpointGates(track);
  group.add(cpGates.group);

  let prevTime = 0;

  return {
    group,
    reflector,
    uniforms,
    setStartLights: startArch.setStartLights,
    pulseCheckpoint: cpGates.pulse,
    update(time, carPos, carForward, carRight, nitro, drift, braking, speed, wetness, rivalPositions, rivalForwards) {
      const dt = Math.max(0, Math.min(0.05, time - prevTime));
      prevTime = time;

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
      uniforms.uWetness.value = wetness;

      const rPosArr = uniforms.uRivalPos.value as THREE.Vector3[];
      const rFwdArr = uniforms.uRivalFwd.value as THREE.Vector3[];
      for (let i = 0; i < 3; i++) {
        if (rivalPositions[i]) rPosArr[i].copy(rivalPositions[i]);
        if (rivalForwards[i]) rFwdArr[i].copy(rivalForwards[i]);
      }

      boostPadsRig.update(time);
      cpGates.update(dt);
    },
  };
}
