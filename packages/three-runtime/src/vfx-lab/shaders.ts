/*
 * Adapted from spellbound-labs/vfx.lab (https://github.com/spellbound-labs/vfx.lab)
 * Copyright (c) 2026 Spellbound Labs
 * Licensed under the MIT License. See THIRD_PARTY_NOTICES.md in the repository root.
 */

/**
 * WebGL2 GLSL shader chunks and programs adapted for Three.js r174 ShaderMaterial.
 * Note: Three.js r174 upgrades ShaderMaterial to `#version 300 es` on WebGL2,
 * enabling `texelFetch` alongside Three.js built-in uniforms (`modelMatrix`,
 * `modelViewMatrix`, `viewMatrix`, `projectionMatrix`, `normalMatrix`, `cameraPosition`).
 */

export const G_PATH = /* glsl */ `
uniform highp sampler2D uPathTex;
uniform float uClosed;
void pathAt(float u, out vec3 P, out vec3 Tn, out vec3 Nn) {
  u = uClosed > 0.5 ? fract(u) : clamp(u, 0.0, 1.0);
  float x = u * 255.0;
  float i = min(floor(x), 254.0);
  float f = x - i;
  int i0 = int(i);
  P = mix(texelFetch(uPathTex, ivec2(i0, 0), 0).xyz, texelFetch(uPathTex, ivec2(i0 + 1, 0), 0).xyz, f);
  vec3 rawT = mix(texelFetch(uPathTex, ivec2(i0, 1), 0).xyz, texelFetch(uPathTex, ivec2(i0 + 1, 1), 0).xyz, f);
  vec3 rawN = mix(texelFetch(uPathTex, ivec2(i0, 2), 0).xyz, texelFetch(uPathTex, ivec2(i0 + 1, 2), 0).xyz, f);
  Tn = length(rawT) > 1e-6 ? normalize(rawT) : vec3(0.0, 1.0, 0.0);
  Nn = length(rawN) > 1e-6 ? normalize(rawN) : vec3(1.0, 0.0, 0.0);
}
`;

export const G_NOISE = /* glsl */ `
float h21(vec2 p) {
  p = fract(p * vec2(123.34, 456.21));
  p += dot(p, p + 45.32);
  return fract(p.x * p.y);
}
float vnP(vec2 p, float per) {
  vec2 i = floor(p), f = fract(p);
  f = f * f * (3.0 - 2.0 * f);
  float x0 = mod(i.x, per), x1 = mod(i.x + 1.0, per);
  return mix(
    mix(h21(vec2(x0, i.y)), h21(vec2(x1, i.y)), f.x),
    mix(h21(vec2(x0, i.y + 1.0)), h21(vec2(x1, i.y + 1.0)), f.x),
    f.y
  );
}
float fbmP(vec2 p, float per) {
  float a = 0.5, s = 0.0;
  for (int i = 0; i < 4; i++) {
    s += a * vnP(p, per);
    p *= 2.0;
    p.y += 7.3;
    per *= 2.0;
    a *= 0.5;
  }
  return s / 0.9375;
}
float voroP(vec2 p, float per) {
  vec2 i = floor(p), f = fract(p);
  float md = 1.0;
  for (int y = -1; y <= 1; y++) {
    for (int x = -1; x <= 1; x++) {
      vec2 g = vec2(float(x), float(y));
      vec2 c = i + g;
      c.x = mod(c.x, per);
      vec2 o = vec2(h21(c), h21(c + 19.7));
      md = min(md, length(g + o - f));
    }
  }
  return md;
}
`;

export const G_TONE = /* glsl */ `
uniform float uToneCompress;
uniform float uDaylight;
uniform float uContrastBoost;
uniform float uDarkRim;
uniform float uDaylightRole;
vec3 vfxToneMap(vec3 c) {
  if (uToneCompress <= 0.001) return c;
  float m = max(c.r, max(c.g, c.b));
  if (m <= 1e-4) return c;
  float k = mix(0.68, 0.84, uDaylight);
  float mm = m < k ? m : k + (1.0 - exp(-(m - k) / max(0.05, 1.0 - k))) * (1.0 - k);
  vec3 tc = c * (mm / m);
  float desat = smoothstep(2.2, 7.5, m) * 0.38 * (1.0 - 0.85 * uDaylight);
  tc = mix(tc, vec3(mm), desat);
  return mix(c, tc, uToneCompress);
}
vec3 vfxDaylightGrade(vec3 c, float coreMask, float role) {
  if (uDaylight <= 0.001) return c;
  float lum = dot(c, vec3(0.299, 0.587, 0.114));
  float cMax = max(c.r, max(c.g, c.b));
  float cMin = min(c.r, min(c.g, c.b));
  float sat = (cMax - cMin) / max(cMax, 1e-4);

  // Ink role: achromatic white strokes convert to rich sumi-e obsidian ink on sunlit backgrounds.
  if (role > 1.5 && role < 2.5 && sat < 0.14 && lum > 0.55) {
    vec3 ink = mix(vec3(0.05, 0.045, 0.09), vec3(0.16, 0.17, 0.25), coreMask);
    return mix(c, ink, uDaylight);
  }

  // Comic-outline role: keep bright comic ivory/white core (bold dark ink rim frames it).
  if (role > 2.5 && role < 3.5 && sat < 0.14 && lum > 0.65) {
    vec3 comic = mix(vec3(0.94, 0.91, 0.82), vec3(1.0, 0.98, 0.92), coreMask);
    return mix(c, comic, uDaylight);
  }

  float boost = clamp(uContrastBoost, 0.5, 2.0);
  // 1. Deepen mid/pastel luminance so pale stops stop blending into bright stone.
  float deepenPow = mix(1.0, 1.0 + 0.58 * boost, uDaylight * (1.0 - coreMask * 0.62));
  vec3 graded = pow(max(c, vec3(0.0)), vec3(deepenPow));

  // 2. Boost chroma around luminance to turn pastels into vivid jewel tones.
  float gLum = dot(graded, vec3(0.299, 0.587, 0.114));
  float satBoost = mix(1.0, 1.0 + 0.78 * boost, uDaylight * (1.0 - coreMask * 0.48));
  graded = max(vec3(0.0), mix(vec3(gLum), graded, satBoost));

  // 3. Anchor high-luminance pastels by subtracting milky white floor outside the core.
  float pastelAmt = smoothstep(0.52, 0.92, lum) * smoothstep(0.06, 0.22, sat) * (1.0 - coreMask * 0.78);
  float gMin = min(graded.r, min(graded.g, graded.b));
  graded = max(vec3(0.0), graded - vec3(gMin * 0.55 * pastelAmt * uDaylight));

  return mix(c, graded, uDaylight);
}
vec3 vfxDaylightRimColor(vec3 c, float role) {
  // Comic-outline role anchors to crisp obsidian manga ink.
  if (role > 2.5 && role < 3.5) {
    return vec3(0.05, 0.045, 0.09);
  }
  float cMax = max(c.r, max(c.g, c.b));
  float cMin = min(c.r, min(c.g, c.b));
  float sat = (cMax - cMin) / max(cMax, 1e-4);
  // Keep chromatic hue depth instead of crushing warm/dark hues into dead black stripes.
  vec3 hueDir = c / max(cMax, 1e-4);
  vec3 richRim = hueDir * hueDir * 0.42;
  float warm = smoothstep(0.15, 0.65, hueDir.r - hueDir.b);
  richRim = mix(richRim, hueDir * vec3(0.56, 0.16, 0.04), warm * 0.72);
  return mix(vec3(0.06, 0.065, 0.12), richRim, smoothstep(0.08, 0.25, sat));
}
float vfxDaylightIntensity(float intensity) {
  float safeI = max(0.0, intensity);
  if (safeI < 0.72) return safeI * 1.15;
  return min(1.58, 0.82 + 0.30 * log2(1.0 + safeI));
}
float vfxDualBlendAdditive(float baseAdd, float coreMask, float rimBand, float role) {
  if (uDaylight <= 0.001) return baseAdd;
  if (role > 1.5 && role < 2.5) return mix(baseAdd, 0.0, uDaylight);
  if (role > 3.5) return mix(baseAdd, baseAdd * 0.20, uDaylight);
  float bodyCap = (role > 0.5 && role < 1.5) ? 0.24 : 0.12;
  float coreBoost = (role > 0.5 && role < 1.5) ? 0.50 : 0.34;
  float dayAdd = baseAdd * mix(bodyCap, bodyCap + coreBoost, coreMask * (1.0 - rimBand));
  dayAdd *= (1.0 - rimBand * 0.96);
  return mix(baseAdd, clamp(dayAdd, 0.0, 0.76), uDaylight);
}
`;

export const G_SURF = /* glsl */ `
uniform sampler2D uRamp;
uniform float uTime, uT, uPer, uPer2, uDistort, uCut, uFill, uSoft, uEdgeBoost, uEdgeW, uCore, uCoreThr, uBands, uIntensity, uAdditive, uAlpha, uSkew, uContrast;
uniform vec2 uTile, uScroll, uTile2, uScroll2;
uniform int uNoiseType, uGradMap;
uniform sampler2D uTex;
uniform float uTexColor, uTexLuma;
vec3 gTexCol = vec3(1.0);
${G_NOISE}
${G_TONE}
float ln(float d, float w) {
  return 1.0 - smoothstep(w * 0.45, w, abs(d));
}
float sigil(vec2 q) {
  float N = max(3.0, uPer);
  float r = q.y;
  float sx = fract(q.x);
  float th = (sx - 0.5) * 6.2831853 / N;
  float ap = cos(3.14159265 / N);
  float s = 0.0;
  s = max(s, ln(r - 0.965, 0.022));
  s = max(s, ln(r - 0.84, 0.014));
  s = max(s, ln(r - 0.47, 0.014));
  s = max(s, ln(r - 0.2, 0.016));
  float band = step(0.865, r) * step(r, 0.94);
  float cell = floor(mod(q.x, N) * 7.0);
  s = max(s, band * step(0.42, h21(vec2(cell, 3.0))) * step(0.18, fract(q.x * 7.0)) * step(fract(q.x * 7.0), 0.82) * 0.9);
  float d1 = r * cos(th) - 0.84 * ap;
  s = max(s, ln(d1, 0.014) * step(r, 0.85));
  float th2 = (fract(q.x + 0.5) - 0.5) * 6.2831853 / N;
  float d2 = r * cos(th2) - 0.84 * ap;
  s = max(s, ln(d2, 0.014) * step(r, 0.85));
  float d3 = r * cos(th2) - 0.47 * ap;
  s = max(s, ln(d3, 0.012) * step(r, 0.48));
  vec2 gp = vec2(th * r, r - 0.655);
  s = max(s, ln(length(gp) - 0.055, 0.014));
  s = max(s, 1.0 - smoothstep(0.012, 0.022, length(gp)));
  s = max(s, (1.0 - smoothstep(0.0, 0.02, abs(th2 * r))) * step(0.2, r) * step(r, 0.47) * 0.8);
  return s;
}
float hexGrid(vec2 q, float per) {
  // Seamless periodic pointy-top hexagonal honeycomb grid (horizontal period = per).
  vec2 s = vec2(1.0, 1.7320508);
  vec2 h = s * 0.5;
  vec2 a = mod(q, s) - h;
  vec2 b = mod(q - h, s) - h;
  vec2 gv = dot(a, a) < dot(b, b) ? a : b;
  vec2 cellId = floor((q - gv) / s + 0.5);
  cellId.x = mod(cellId.x, max(1.0, per));
  vec2 ap = abs(gv);
  float hexDist = max(dot(ap, vec2(0.5, 0.8660254)), ap.x);
  float edgeDist = max(0.0, 0.5 - hexDist);
  float lineW = clamp(0.115 / max(0.5, uContrast * 0.55), 0.05, 0.145);
  float border = 1.0 - smoothstep(lineW * 0.32, lineW, edgeDist);
  float pulse = 0.5 + 0.5 * sin(uTime * 2.4 + h21(cellId + 5.1) * 6.2831853);
  float panel = (1.0 - border) * (0.07 + 0.14 * pulse);
  return clamp(max(border, panel), 0.0, 1.0);
}
float pattern(vec2 q) {
  if (uNoiseType == 0) {
    float n = fbmP(q, uPer);
    return smoothstep(0.5 - 0.5 / uContrast, 0.5 + 0.5 / uContrast, n);
  }
  if (uNoiseType == 1) {
    float n = fbmP(q, uPer);
    n = 1.0 - abs(2.0 * n - 1.0);
    n *= n;
    return smoothstep(0.5 - 0.5 / uContrast, 0.5 + 0.5 / uContrast, n);
  }
  if (uNoiseType == 2) {
    float v = voroP(q, uPer);
    return clamp(pow(clamp(1.0 - v, 0.0, 1.0), uContrast), 0.0, 1.0);
  }
  if (uNoiseType == 3) return sigil(q);
  if (uNoiseType == 5) {
    float n = vnP(vec2(q.x * 4.0, q.y * 0.22), uPer * 4.0) * 0.65 + vnP(vec2(q.x * 9.0, q.y * 0.5 + 3.1), uPer * 9.0) * 0.35;
    return smoothstep(0.5 - 0.5 / uContrast, 0.5 + 0.5 / uContrast, n * n * 1.7);
  }
  if (uNoiseType == 6) {
    float n = 0.5 + 0.5 * sin(6.2831853 * (q.y + 0.25 * sin(6.2831853 * q.x) + 0.45 * fbmP(q, uPer)));
    return smoothstep(0.5 - 0.5 / uContrast, 0.5 + 0.5 / uContrast, n);
  }
  if (uNoiseType == 7) {
    vec2 id = floor(q);
    id.x = mod(id.x, uPer);
    vec2 f = fract(q) - 0.5;
    float r = 0.14 + 0.34 * h21(id + 3.7);
    return 1.0 - smoothstep(r * (1.0 - 0.6 / uContrast), r, length(f));
  }
  if (uNoiseType == 8) {
    vec4 t = texture2D(uTex, q);
    gTexCol = t.rgb;
    return (uTexLuma > 0.5 ? dot(t.rgb, vec3(0.299, 0.587, 0.114)) : 1.0) * t.a;
  }
  if (uNoiseType == 9) return hexGrid(q, uPer);
  return 1.0;
}
vec4 stylize(vec2 uv, float mask, float dissolve, float lifeCoord) {
  uv.x += uv.y * uSkew;
  vec2 q = uv * uTile - uTime * uScroll;
  if (uDistort > 0.0) {
    float dn = fbmP(uv * uTile2 - uTime * uScroll2, uPer2);
    q += (dn - 0.5) * uDistort;
  }
  float n = pattern(q);
  float v = mix(n, 1.0, uFill) * mask;
  float thr = mix(max(uCut, uSoft + 0.002), 1.0 + uSoft, clamp(dissolve, 0.0, 1.0));
  float a = smoothstep(thr - uSoft, thr + uSoft, v);
  float vr = clamp((v - thr) / max(0.001, 1.0 - thr), 0.0, 1.0);
  float vb = uBands > 0.5 ? floor(vr * uBands + 0.5) / uBands : vr;
  float gc = uGradMap == 0 ? lifeCoord : (uGradMap == 1 ? vb : uv.y);
  vec3 col = texture2D(uRamp, vec2(clamp(gc, 0.01, 0.99), 0.25)).rgb;
  if (uNoiseType == 8 && uTexColor > 0.5) col *= gTexCol;
  float ga = texture2D(uRamp, vec2(clamp(lifeCoord, 0.01, 0.99), 0.25)).a;
  float edge = 1.0 - smoothstep(thr + uSoft, thr + uSoft + uEdgeW + 0.0001, v);
  col *= 1.0 + uEdgeBoost * edge * mix(1.0, 0.45, uDaylight);

  // Tight luminous core in daylight mode prevents large whitewashed patches while keeping core-role filaments electric.
  float dayCoreFloor = (uDaylightRole > 0.5 && uDaylightRole < 1.5) ? 0.46 : 0.62;
  float dCoreThr = mix(uCoreThr, max(uCoreThr, dayCoreFloor), uDaylight);
  float core = smoothstep(dCoreThr, min(0.995, dCoreThr + max(uSoft * 1.4, 0.06)), vr);
  col = vfxDaylightGrade(col, core, uDaylightRole);
  vec3 rimCol = vfxDaylightRimColor(col, uDaylightRole);

  // Dark contrast/ink rim around silhouette edges (skip translucent shell glow; tighten on core filaments & low-additive solid flames).
  float rimWidth = (uDaylightRole > 2.5 && uDaylightRole < 3.5)
    ? 0.32
    : ((uDaylightRole > 0.5 && uDaylightRole < 1.5) ? 0.13 : 0.19);
  float rimBand = uDaylightRole > 3.5 ? 0.0 : (1.0 - smoothstep(0.01, rimWidth, vr));
  float rimGain = (uDaylightRole > 2.5 && uDaylightRole < 3.5)
    ? 1.12
    : ((uDaylightRole > 0.5 && uDaylightRole < 1.5) ? 0.55 : mix(0.52, 0.82, clamp(uAdditive, 0.0, 1.0)));
  float rimAmt = clamp(rimBand * uDarkRim * rimGain * uDaylight, 0.0, 0.92);

  vec3 coreTint = mix(vec3(1.0), clamp(col * 0.42 + vec3(0.75), vec3(0.0), vec3(1.0)), 0.28 * uDaylight);
  float coreMult = mix(1.0, (uDaylightRole > 0.5 && uDaylightRole < 1.5) ? 0.94 : 0.68, uDaylight);
  if (uDaylightRole > 1.5 && uDaylightRole < 2.5) coreMult *= (1.0 - 0.75 * uDaylight);
  col = mix(col, coreTint, core * uCore * coreMult);
  col = mix(col, rimCol, rimAmt);

  a *= ga * uAlpha;
  if (a <= 0.0005) discard;
  float effInt = mix(uIntensity, vfxDaylightIntensity(uIntensity), uDaylight);
  vec3 outCol = vfxToneMap(col * effInt);
  float effAdditive = vfxDualBlendAdditive(uAdditive, core, rimBand, uDaylightRole);
  float dayAlpha = clamp(a * mix(1.0, 1.0 + 0.26 * uAdditive + 0.24 * rimAmt, uDaylight), 0.0, 1.0);
  if (uDaylightRole > 3.5) dayAlpha = clamp(a * mix(1.0, 0.82, uDaylight), 0.0, 1.0);
  return vec4(outCol * dayAlpha, dayAlpha * (1.0 - effAdditive));
}
`;

export const P_VS = /* glsl */ `
attribute vec3 aPos;
attribute vec3 aVel;
attribute vec3 aEmit;
attribute vec3 aPath;
attribute vec2 aBL;
attribute vec4 aSeed;
uniform sampler2D uRamp;
uniform float uTime, uLoop, uDur, uGravity, uDrag, uOrbit, uConverge, uTurbAmp, uTurbFreq, uTurbSpeed, uStretch, uSpin, uRotRand, uPathTravel;
uniform int uMotion;
uniform vec2 uSize;
uniform vec3 uOffset, uAxis;
varying vec2 vUv;
varying float vT;
varying vec4 vSeed;
${G_PATH}
vec3 rotAx(vec3 v, vec3 k, float a) {
  float c = cos(a), s = sin(a);
  return v * c + cross(k, v) * s + k * dot(k, v) * (1.0 - c);
}
vec3 sn3(vec3 p) {
  return vec3(
    sin(p.y * 1.3 + sin(p.z * 1.7)) + sin(p.z * 2.1 + p.x),
    sin(p.z * 1.1 + sin(p.x * 1.9)) + sin(p.x * 2.3 + p.y),
    sin(p.x * 1.5 + sin(p.y * 1.3)) + sin(p.y * 1.9 + p.z)
  ) * 0.5;
}
vec3 ppos(float age, float life) {
  float t = age / life;
  vec3 p;
  float k = uDrag;
  float e = k > 1e-3 ? (1.0 - exp(-k * age)) / k : age;
  if (uMotion == 1) {
    vec3 P, Tn, Nn;
    pathAt(aPath.x + uPathTravel * t, P, Tn, Nn);
    vec3 B = cross(Tn, Nn);
    float ang = aPath.z + uOrbit * age;
    float r = aPath.y * (1.0 - uConverge * t);
    p = P + (Nn * cos(ang) + B * sin(ang)) * r + aVel * e;
  } else {
    vec3 d = aPos - aEmit + aVel * e;
    if (uOrbit != 0.0) d = rotAx(d, uAxis, uOrbit * age);
    d *= (1.0 - uConverge * t);
    p = aEmit + d;
  }
  float ge = k > 1e-3 ? (age - e) / k : 0.5 * age * age;
  p.y -= uGravity * ge;
  if (uTurbAmp > 0.0) p += sn3(aPos * uTurbFreq + aSeed.xyz * 6.2831853 + age * uTurbSpeed) * uTurbAmp * smoothstep(0.0, 0.35, t);
  return p;
}
void main() {
  float birth = aBL.x, life = aBL.y;
  float age = uLoop > 0.5 ? mod(uTime - birth, uDur) : uTime - birth;
  vSeed = aSeed;
  vUv = position.xy;
  vT = 0.0;
  if (age < 0.0 || age > life) {
    gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
    return;
  }
  float t = clamp(age / life, 0.0, 1.0);
  vT = t;
  vec3 p = ppos(age, life) + uOffset;
  vec4 mv = modelViewMatrix * vec4(p, 1.0);
  float worldScale = (length(modelMatrix[0].xyz) + length(modelMatrix[1].xyz) + length(modelMatrix[2].xyz)) / 3.0;
  float size = mix(uSize.x, uSize.y, aSeed.x) * texture2D(uRamp, vec2(clamp(t, 0.01, 0.99), 0.75)).r * worldScale;
  vec2 q = position.xy;
  vec2 ax = vec2(1.0, 0.0), ay = vec2(0.0, 1.0);
  float sx = 1.0;
  bool st = false;
  if (uStretch > 0.0) {
    vec3 p0 = ppos(age - 0.02, life) + uOffset;
    vec3 dv = (modelViewMatrix * vec4(p - p0, 0.0)).xyz / 0.02;
    float sp = length(dv.xy);
    if (sp > 1e-4) {
      ax = dv.xy / sp;
      ay = vec2(-ax.y, ax.x);
      sx = 1.0 + uStretch * sp / max(size, 1e-4);
      st = true;
    }
  }
  if (!st) {
    float a = aSeed.y * 6.2831853 * uRotRand + uSpin * age * (aSeed.z > 0.5 ? 1.0 : -1.0);
    ax = vec2(cos(a), sin(a));
    ay = vec2(-ax.y, ax.x);
  }
  mv.xy += (ax * q.x * sx + ay * q.y) * size;
  gl_Position = projectionMatrix * mv;
}
`;

export const P_FS = /* glsl */ `
uniform sampler2D uRamp;
uniform int uShape;
uniform float uSoft, uHalo, uDissolve, uCore, uIntensity, uAdditive, uHueVar, uFlicker, uTime, uAlpha, uShade;
uniform sampler2D uTex;
uniform vec2 uFlip;
uniform float uTexColor, uTexLuma, uFlipFps;
varying vec2 vUv;
varying float vT;
varying vec4 vSeed;
${G_NOISE}
${G_TONE}
vec3 hueRot(vec3 c, float a) {
  const vec3 k = vec3(0.57735);
  float ca = cos(a), sa = sin(a);
  return c * ca + cross(k, c) * sa + k * dot(k, c) * (1.0 - ca);
}
void main() {
  vec2 p = vUv;
  float r = length(p);
  float d;
  float a;
  if (uShape == 0) d = r - 0.45;
  else if (uShape == 1) d = r - 0.8;
  else if (uShape == 2) d = abs(r - 0.72) - 0.1;
  else if (uShape == 3) d = (sqrt(abs(p.x)) + sqrt(abs(p.y)) - 0.92) * 0.6;
  else if (uShape == 4) {
    float w = 0.26 * pow(clamp((p.x + 1.0) / 1.75, 0.0, 1.0), 1.4);
    d = max(abs(p.y) - w, (p.x - 0.75) * 0.8 + abs(p.y) * 0.6 - 0.1);
  } else if (uShape == 5) {
    float nz = fbmP(p * 1.4 + vSeed.xy * 17.0 + vec2(0.0, -vT * 0.5), 64.0);
    d = r - 0.72 + (nz - 0.5) * 0.6;
  } else if (uShape == 6) {
    vec2 f = vec2(p.x * (1.0 + (p.y + 1.0) * 0.6), p.y * 0.9 + 0.12);
    float nz = fbmP(vec2(p.x * 2.0, p.y * 1.5 - vT * 2.0) + vSeed.xy * 9.0, 64.0);
    d = length(f) - 0.7 + (nz - 0.5) * 0.5;
  } else if (uShape == 7) d = (abs(p.x) * 1.7 + abs(p.y) - 0.86) * 0.55;
  else if (uShape == 8) d = max(max(dot(p, vec2(0.9, 0.44)) - 0.34, dot(p, vec2(-0.75, 0.66)) - 0.3), -p.y * 0.9 - p.x * 0.25 - 0.5);
  else if (uShape == 9) d = min(max(abs(p.x) - 0.17, abs(p.y) - 0.85), max(abs(p.y) - 0.17, abs(p.x) - 0.85));
  else if (uShape == 10) d = max(r - 0.86, 0.72 - length(p - vec2(0.38, 0.0)));
  else if (uShape == 12) d = -0.5;
  else if (uShape == 13) {
    vec2 q = vec2(abs(p.x), p.y + 0.8) / 1.6;
    float dd;
    if (q.y + q.x > 1.0) dd = length(q - vec2(0.25, 0.75)) - 0.35355;
    else {
      vec2 a2 = q - vec2(0.0, 1.0), b2 = q - 0.5 * max(q.x + q.y, 0.0);
      dd = sqrt(min(dot(a2, a2), dot(b2, b2))) * sign(q.x - q.y);
    }
    d = dd * 1.6;
  } else if (uShape == 14) {
    d = p.y < -0.3 ? length(p + vec2(0.0, 0.3)) - 0.45 : max(abs(p.x) - 0.45 * (1.0 - (p.y + 0.3) / 1.15), p.y - 0.85);
  } else if (uShape == 15) {
    vec2 q = abs(p);
    d = max(abs(length(q - vec2(0.8)) - 0.55) - 0.11, max(q.x - 0.8, q.y - 0.8));
  } else if (uShape == 16) {
    float w = 0.12 + 0.11 * clamp((p.y + 0.3) / 1.15, 0.0, 1.0);
    d = min(max(abs(p.x) - w, abs(p.y - 0.28) - 0.58), length(p - vec2(0.0, -0.68)) - 0.17);
  } else if (uShape == 17) {
    float theta = p.x == 0.0 ? sign(p.y) * 1.5707963 : atan(p.y, p.x);
    float s2 = r * 2.4 - theta / 6.2831853;
    d = max((abs(fract(s2) - 0.5) - 0.2) * 0.32, r - 0.88);
  } else {
    d = max(abs(p.x), abs(p.y)) - 0.7;
  }

  if (uShape == 0) a = exp(-r * r * mix(9.0, 3.0, uSoft)) * (1.0 - smoothstep(0.7, 1.0, r));
  else a = 1.0 - smoothstep(-uSoft * 0.5 - 0.012, uSoft * 0.5 + 0.012, d);

  vec3 tcol = vec3(1.0);
  if (uShape == 12) {
    float nf = uFlip.x * uFlip.y;
    float fr = uFlipFps > 0.0 ? mod(floor(uTime * uFlipFps + vSeed.x * nf), nf) : min(floor(vT * nf), nf - 1.0);
    vec2 tuv = (vec2(mod(fr, uFlip.x), uFlip.y - 1.0 - floor(fr / uFlip.x)) + (p * 0.5 + 0.5)) / uFlip;
    vec4 t = texture2D(uTex, tuv);
    float imgBox = 1.0 - smoothstep(0.84, 1.0, max(abs(p.x), abs(p.y)));
    a = t.a * imgBox * (uTexLuma > 0.5 ? dot(t.rgb, vec3(0.299, 0.587, 0.114)) : 1.0);
    tcol = t.rgb;
    d = 0.3 - a;
  }

  float box = 1.0 - smoothstep(0.72, 1.0, max(abs(p.x), abs(p.y)));
  a = clamp(a + uHalo * exp(-max(d, 0.0) * 5.0) * box * (1.0 - a) * 0.75, 0.0, 1.0);
  if (uDissolve > 0.0) {
    float n2 = fbmP(p * 2.2 + vSeed.zw * 23.0, 64.0);
    float e = uDissolve * vT * 1.1;
    a *= smoothstep(e - 0.06, e + 0.06, n2 * 0.85 + 0.15);
  }

  vec4 g = texture2D(uRamp, vec2(clamp(vT, 0.01, 0.99), 0.25));
  vec3 col = g.rgb;
  if (uShape == 12 && uTexColor > 0.5) col *= tcol;
  if (uHueVar > 0.0) col = max(hueRot(col, (vSeed.w - 0.5) * uHueVar * 6.2831853), 0.0);
  if (uShade > 0.0) {
    float sh = smoothstep(-0.06, 0.06, dot(p, vec2(-0.45, 0.6)) + (fbmP(p * 1.8 + vSeed.xy * 31.0, 64.0) - 0.5) * 0.7 + 0.12);
    col *= mix(1.0 - uShade, 1.0, sh);
  }

  float dCoreOff = mix(0.38, 0.48, uDaylight);
  float core = 1.0 - smoothstep(-0.04, 0.04, d + dCoreOff);
  col = vfxDaylightGrade(col, core, uDaylightRole);
  vec3 rimCol = vfxDaylightRimColor(col, uDaylightRole);

  float rimBand = 0.0;
  if (uShape == 0) {
    rimBand = smoothstep(0.28, 0.78, r) * 0.42;
  } else if (uShape == 5) {
    rimBand = smoothstep(-0.14, 0.03, d) * 0.40;
  } else {
    float pRimW = (uDaylightRole > 2.5 && uDaylightRole < 3.5) ? 0.24 : 0.16;
    rimBand = smoothstep(-pRimW, 0.03, d);
  }
  float rimGain = (uDaylightRole > 2.5 && uDaylightRole < 3.5) ? 1.15 : 0.82;
  float rimAmt = clamp(rimBand * uDarkRim * rimGain * uDaylight, 0.0, 0.92);

  vec3 coreTint = mix(vec3(1.0), clamp(col * 0.45 + vec3(0.72), vec3(0.0), vec3(1.0)), 0.32 * uDaylight);
  float coreMult = mix(1.0, (uDaylightRole > 0.5 && uDaylightRole < 1.5) ? 0.86 : 0.65, uDaylight);
  if (uDaylightRole > 1.5 && uDaylightRole < 2.5) coreMult *= (1.0 - 0.75 * uDaylight);
  col = mix(col, coreTint, core * uCore * coreMult);
  col = mix(col, rimCol, rimAmt);

  a *= 1.0 - uFlicker * step(0.5, fract(vSeed.z * 13.0 + uTime * 17.0));
  a *= g.a * uAlpha;
  if (a <= 0.0005) discard;
  float effInt = mix(uIntensity, vfxDaylightIntensity(uIntensity), uDaylight);
  vec3 outCol = vfxToneMap(col * effInt);
  float effAdditive = vfxDualBlendAdditive(uAdditive, core, rimBand, uDaylightRole);
  float dayAlpha = clamp(a * mix(1.0, 1.0 + 0.25 * uAdditive + 0.22 * rimAmt, uDaylight), 0.0, 1.0);
  gl_FragColor = vec4(outCol * dayAlpha, dayAlpha * (1.0 - effAdditive));
}
`;

export const R_VS = /* glsl */ `
attribute float aS;
attribute float aSide;
attribute float aStrand;
uniform sampler2D uRamp;
uniform float uHead, uTail, uFrom, uTo, uLen, uWidth, uTime, uStrands, uHelixR, uHelixTurns, uHelixSpin, uJitAmp, uJitFreq, uJitRate, uPin, uStrandVar;
uniform int uFace;
uniform vec3 uOffset;
varying vec2 vUv;
varying float vU;
varying float vStrand;
varying float vSpan;
${G_PATH}
float n1(float x) {
  // Piecewise-linear vertex jitter creates sharp angular lightning zigzags instead of smooth noodles.
  float i = floor(x), f = fract(x);
  return mix(fract(sin(i * 127.1) * 43758.5453), fract(sin((i + 1.0) * 127.1) * 43758.5453), f);
}
vec3 rpos(float u, float un) {
  vec3 P, Tn, Nn;
  pathAt(u, P, Tn, Nn);
  vec3 rawB = cross(Tn, Nn);
  vec3 B = length(rawB) > 1e-6 ? normalize(rawB) : vec3(0.0, 0.0, 1.0);
  float env = mix(1.0, sin(3.14159265 * clamp(un, 0.0, 1.0)), uPin);
  if (uHelixR > 0.0) {
    float ph = aStrand / max(1.0, uStrands) * 6.2831853 + un * uHelixTurns * 6.2831853 + uTime * uHelixSpin;
    P += (Nn * cos(ph) + B * sin(ph)) * uHelixR * env;
  }
  if (uJitAmp > 0.0) {
    float st = (uJitRate > 0.0 ? floor(uTime * uJitRate) : 0.0) * 17.3 + aStrand * 31.7;
    float x = un * uJitFreq;
    vec2 j = vec2(
      n1(x + st) + 0.5 * n1(x * 2.3 + st + 5.0) + 0.25 * n1(x * 5.1 + st + 9.0),
      n1(x + st + 50.0) + 0.5 * n1(x * 2.3 + st + 55.0) + 0.25 * n1(x * 5.1 + st + 59.0)
    ) / 1.75 - 0.5;
    P += (Nn * j.x + B * j.y) * 2.0 * uJitAmp * env * (1.0 + aStrand * 0.25);
  }
  return P;
}
void main() {
  float hi = min(uHead, uTo), lo = max(max(uHead - uLen, uTail), uFrom);
  vUv = vec2(aS, aSide * 0.5 + 0.5);
  vStrand = aStrand;
  vU = 0.0;
  float span = max(1e-5, uTo - uFrom);
  float spanFrac = clamp((hi - lo) / span, 0.0, 1.0);
  vSpan = uClosed > 0.5 ? 1.0 : smoothstep(0.004, 0.08, spanFrac);
  if (hi <= lo + 1e-4 || vSpan <= 0.001) {
    gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
    return;
  }
  float u = mix(hi, lo, aS);
  float un = (u - uFrom) / span;
  vU = un;
  float sg = (uClosed < 0.5 && u + 0.004 > 1.0) ? -1.0 : 1.0;
  vec3 P = rpos(u, un);
  vec3 P2 = rpos(u + sg * 0.004, un + sg * 0.004 / span);
  vec3 Tg = (P2 - P) * sg;
  float tl = length(Tg);
  vec3 Pp, Tp, Np;
  pathAt(u, Pp, Tp, Np);
  Tg = tl > 1e-6 ? Tg / tl : Tp;
  mat3 mRot = mat3(modelMatrix);
  vec3 wp = (modelMatrix * vec4(P + uOffset, 1.0)).xyz;
  vec3 wTgRaw = mRot * Tg;
  vec3 wTg = length(wTgRaw) > 1e-6 ? normalize(wTgRaw) : vec3(0.0, 1.0, 0.0);
  vec3 wNpRaw = mRot * Np;
  vec3 wNp = length(wNpRaw) > 1e-6 ? normalize(wNpRaw) : vec3(1.0, 0.0, 0.0);
  vec3 side;
  if (uFace == 0) side = cross(wTg, cameraPosition - wp);
  else if (uFace == 1) side = cross(wTg, wNp);
  else side = wNp - wTg * dot(wNp, wTg);
  float sl = length(side);
  side = sl > 1e-6 ? side / sl : vec3(1.0, 0.0, 0.0);
  float worldScale = (length(modelMatrix[0].xyz) + length(modelMatrix[1].xyz) + length(modelMatrix[2].xyz)) / 3.0;
  float w = uWidth * texture2D(uRamp, vec2(clamp(aS, 0.01, 0.99), 0.75)).r * (1.0 - uStrandVar * fract(aStrand * 0.618 + 0.31)) * worldScale * mix(0.25, 1.0, vSpan);
  wp += side * aSide * w * 0.5;
  gl_Position = projectionMatrix * viewMatrix * vec4(wp, 1.0);
}
`;

export const R_FS = /* glsl */ `
uniform float uEdgePow, uBias, uTailErode, uAnchor, uClosed, uFullMode;
varying vec2 vUv;
varying float vU;
varying float vStrand;
varying float vSpan;
${G_SURF}
void main() {
  float y = pow(clamp(vUv.y, 0.0, 1.0), exp2(uBias * 1.6));
  float across = 1.0 - pow(abs(y * 2.0 - 1.0), uEdgePow);
  float endMask = 1.0;
  if (uClosed < 0.5) {
    float headW = uFullMode > 0.5 ? 0.015 : 0.045;
    float tailW = uFullMode > 0.5 ? 0.015 : 0.065;
    endMask = smoothstep(0.0, headW, vUv.x) * smoothstep(0.0, tailW, 1.0 - vUv.x);
  }
  vec2 uv = vec2(mix(vUv.x, vU, uAnchor) + vStrand * 0.37, vUv.y);
  float dissolve = 1.0 - texture2D(uRamp, vec2(clamp(uT, 0.01, 0.99), 0.75)).g * (1.0 - uTailErode * vUv.x);
  gl_FragColor = stylize(uv, across * endMask * vSpan, dissolve, vUv.x);
}
`;

export const M_VS = /* glsl */ `
uniform float uTwist, uWobble, uWobTile, uWobSpeed, uWobPer, uTimeV, uBillboard;
uniform mat3 uBillboardMat;
uniform vec3 uBillboardScale;
varying vec2 vUv;
varying vec3 vN;
varying vec3 vV;
${G_NOISE}
void main() {
  vec3 p = position;
  vec3 n = normal;
  if (uWobble > 0.0) {
    float w = fbmP(vec2(uv.x * uWobPer, uv.y * uWobTile - uTimeV * uWobSpeed), uWobPer);
    p += n * (w - 0.5) * 2.0 * uWobble;
  }
  if (uTwist != 0.0) {
    float a = uTwist * uv.y;
    float c = cos(a), s = sin(a);
    mat2 m = mat2(c, -s, s, c);
    p.xz = m * p.xz;
    n.xz = m * n.xz;
  }
  vec4 mv;
  if (uBillboard > 0.5) {
    vec4 centerMV = modelViewMatrix * vec4(0.0, 0.0, 0.0, 1.0);
    float instScale = (length(modelMatrix[0].xyz) + length(modelMatrix[1].xyz) + length(modelMatrix[2].xyz)) / 3.0;
    vec3 viewOff = uBillboardMat * (p * uBillboardScale * instScale);
    mv = vec4(centerMV.xyz + viewOff, 1.0);
    vec3 bn = uBillboardMat * n;
    vN = length(bn) > 1e-6 ? normalize(bn) : vec3(0.0, 0.0, 1.0);
  } else {
    mv = modelViewMatrix * vec4(p, 1.0);
    vec3 nn = normalMatrix * n;
    vN = length(nn) > 1e-6 ? normalize(nn) : vec3(0.0, 1.0, 0.0);
  }
  vV = -mv.xyz;
  vUv = uv;
  gl_Position = projectionMatrix * mv;
}
`;

export const M_FS = /* glsl */ `
uniform float uFadeV0, uFadeV1, uFresnel, uFresPow, uPlaneMask, uSpikeMask;
varying vec2 vUv;
varying vec3 vN;
varying vec3 vV;
${G_SURF}
void main() {
  float m = 1.0;
  if (uFadeV0 > 0.0) m *= smoothstep(0.0, uFadeV0, vUv.y);
  if (uFadeV1 > 0.0) m *= smoothstep(0.0, uFadeV1, 1.0 - vUv.y);
  if (uPlaneMask > 0.5) {
    float fu0 = max(uFadeV0, 0.08);
    float fu1 = max(uFadeV1, 0.08);
    m *= smoothstep(0.0, fu0, vUv.x) * smoothstep(0.0, fu1, 1.0 - vUv.x);
    if (uFadeV0 <= 0.0) m *= smoothstep(0.0, 0.08, vUv.y);
    if (uFadeV1 <= 0.0) m *= smoothstep(0.0, 0.08, 1.0 - vUv.y);
  }
  if (uSpikeMask > 0.5) {
    float su = clamp((fract(vUv.x) - 0.02) / 0.96, 0.0, 1.0);
    float halfW = max(0.04, 0.5 * (1.0 - clamp(vUv.y, 0.0, 1.0)));
    float edgeDist = clamp(1.0 - abs(su - 0.5) / halfW, 0.0, 1.0);
    m *= smoothstep(0.0, 0.32, edgeDist);
    if (uFadeV1 <= 0.0) m *= smoothstep(0.0, 0.08, 1.0 - vUv.y);
  }
  if (uFresnel != 0.0) {
    vec3 n = vN / max(length(vN), 1e-6);
    vec3 viewDir = vV / max(length(vV), 1e-6);
    float grazing = clamp(1.0 - abs(dot(n, viewDir)), 0.0, 1.0);
    float f = uFresPow > 0.0 ? pow(grazing, uFresPow) : 1.0;
    m *= uFresnel > 0.0 ? mix(1.0, f, uFresnel) : mix(1.0, 1.0 - f, -uFresnel);
  }
  float dissolve = 1.0 - texture2D(uRamp, vec2(clamp(uT, 0.01, 0.99), 0.75)).g;
  gl_FragColor = stylize(vUv, m, dissolve, uT);
}
`;
