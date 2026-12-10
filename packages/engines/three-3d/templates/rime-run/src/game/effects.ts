import * as THREE from "three";
import { biomeAt, clamp, climateWeights, damp, mix, RADIUS, randomFor } from "./terrain";
import type { Motion, Rider } from "./ride";
import type { RiderKinematics } from "./rider-frame";

export function makeSnowfall(seed: number) {
  const rng = randomFor(seed + 152);
  const positions: number[] = [];
  const sizes: number[] = [];
  for (let i = 0; i < 1280; i++) {
    positions.push(rng() * 90, rng() * 33, rng() * 112);
    sizes.push(0.053 + rng() ** 2.6 * 0.19);
  }
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute("position", new THREE.Float32BufferAttribute(positions, 3));
  geometry.setAttribute("grain", new THREE.Float32BufferAttribute(sizes, 1));
  const material = new THREE.ShaderMaterial({
    uniforms: {
      time: { value: 0 },
      center: { value: new THREE.Vector3() },
      amount: { value: 0.6 },
      resolution: { value: 720 },
      radius: { value: RADIUS },
    },
    depthWrite: false,
    transparent: true,
    vertexShader: [
      "uniform float time,resolution,radius;",
      "uniform vec3 center;",
      "attribute float grain;",
      "varying float bright;",
      "void main(){",
      "vec3 seed=position;",
      "float u=mod(seed.x-center.x+time*(1.9+grain*7.),90.)-45.+center.x;",
      "float h=mod(seed.y-center.y-time*(.68+grain*2.1),33.)-5.+center.y;",
      "float s=mod(seed.z-center.z+time*(.57+grain*1.4),112.)-25.+center.z;",
      "vec3 at=vec3(sin(u/radius)*(radius-h),radius-cos(u/radius)*(radius-h),-s);",
      "vec4 mv=modelViewMatrix*vec4(at,1.);",
      "float dist=-mv.z;",
      "bright=smoothstep(1.3,4.2,dist)*(1.-smoothstep(37.,72.,dist))*(.58+.42*sin(seed.x*1.5+time*3.));",
      "gl_PointSize=clamp(resolution*grain*.74/max(dist,.25),1.,5.8);",
      "gl_Position=projectionMatrix*mv;",
      "}",
    ].join("\n"),
    fragmentShader: [
      "uniform float amount;varying float bright;",
      "void main(){",
      "vec2 q=gl_PointCoord-.5;float f=1.-smoothstep(.08,.48,length(q*vec2(.84,1.3)));",
      "gl_FragColor=vec4(vec3(1.,.968,.88),bright*amount*f);",
      "#include <colorspace_fragment>",
      "}",
    ].join("\n"),
  });
  const cloud = new THREE.Points(geometry, material);
  cloud.frustumCulled = false;
  cloud.renderOrder = 6;
  let opacity = 0;
  let lastTime = -1;
  return {
    cloud,
    frame(motion: Motion, time: number, amount: number, pixels: number) {
      const dt = lastTime >= 0 ? clamp(time - lastTime, 0, 0.1) : 1 / 60;
      lastTime = time;
      opacity = damp(opacity, amount, 4.2, dt);
      material.uniforms.time!.value = time;
      material.uniforms.center!.value.set(motion.lane, motion.y + 3, motion.s);
      material.uniforms.resolution!.value = pixels;
      material.uniforms.amount!.value = opacity;
      cloud.visible = opacity > 0.015;
    },
  };
}

interface PlumeParticle {
  px: number; py: number; pz: number;
  vx: number; vy: number; vz: number;
  age: number; life: number;
  size0: number; grow: number;
  alpha: number; drag: number; gravity: number;
  angle: number; spin: number; style: number;
  topR: number; topG: number; topB: number;
  botR: number; botG: number; botB: number;
}

interface GrainParticle {
  px: number; py: number; pz: number;
  vx: number; vy: number; vz: number;
  age: number; life: number;
  size: number; alpha: number; drag: number; gravity: number;
  angle: number; spin: number; kind: number;
  r: number; g: number; b: number;
}

interface SparkParticle {
  px: number; py: number; pz: number;
  vx: number; vy: number; vz: number;
  age: number; life: number;
  size0: number; sizeEnd: number;
  alpha: number; drag: number; gravity: number;
  stretch: number; kind: number;
  coreR: number; coreG: number; coreB: number;
  edgeR: number; edgeG: number; edgeB: number;
}

// Palette tuned to match habitat-material.ts lighting & provide strong snow/sand/meadow readability.
const SNOW_TOP: [number, number, number] = [0.96, 0.99, 1.0];
const SNOW_BOT: [number, number, number] = [0.40, 0.58, 0.76];
const SAND_TOP: [number, number, number] = [0.98, 0.82, 0.62];
const SAND_BOT: [number, number, number] = [0.74, 0.45, 0.27];
const EARTH_TOP: [number, number, number] = [0.64, 0.67, 0.48];
const EARTH_BOT: [number, number, number] = [0.34, 0.41, 0.26];

const SNOW_GRAIN_COLORS: ReadonlyArray<[number, number, number]> = [
  [1.0, 1.0, 1.0],
  [0.86, 0.94, 1.0],
  [0.74, 0.87, 0.97],
];
const GRASS_CHIP_COLORS: ReadonlyArray<[number, number, number]> = [
  [0.44, 0.66, 0.27],
  [0.68, 0.79, 0.36],
  [0.27, 0.47, 0.21],
];
const SAND_GRIT_COLORS: ReadonlyArray<[number, number, number]> = [
  [0.92, 0.66, 0.4],
  [0.73, 0.4, 0.22],
  [0.97, 0.79, 0.56],
];

const TRACK_COLORS: readonly [[number, number, number], [number, number, number], [number, number, number]] = [
  [0.37, 0.52, 0.68], // snow carve groove
  [0.16, 0.29, 0.14], // meadow pressed wake
  [0.54, 0.28, 0.15], // sand warm furrow
];

const PLUME_POOL = 260;
const GRAIN_POOL = 240;
const SPARK_POOL = 220;
const TRACK_SEGMENTS = 160;

function makePlumeLayer() {
  const pos = new Float32Array(PLUME_POOL * 3);
  const param = new Float32Array(PLUME_POOL * 4);
  const topCol = new Float32Array(PLUME_POOL * 3);
  const botCol = new Float32Array(PLUME_POOL * 3);

  const geo = new THREE.BufferGeometry();
  geo.setAttribute("position", new THREE.BufferAttribute(pos, 3).setUsage(THREE.DynamicDrawUsage));
  geo.setAttribute("aParam", new THREE.BufferAttribute(param, 4).setUsage(THREE.DynamicDrawUsage));
  geo.setAttribute("aTop", new THREE.BufferAttribute(topCol, 3).setUsage(THREE.DynamicDrawUsage));
  geo.setAttribute("aBot", new THREE.BufferAttribute(botCol, 3).setUsage(THREE.DynamicDrawUsage));

  const mat = new THREE.ShaderMaterial({
    transparent: true,
    depthWrite: false,
    uniforms: { resolution: { value: 720 } },
    vertexShader: [
      "uniform float resolution;",
      "attribute vec4 aParam;",
      "attribute vec3 aTop,aBot;",
      "varying vec4 vMeta;",
      "varying vec3 vTop,vBot;",
      "void main(){",
      "vec4 mv=modelViewMatrix*vec4(position,1.);",
      "float dist=-mv.z;",
      "float nearFade=smoothstep(1.6,4.3,dist);",
      "float farFade=1.-smoothstep(54.,112.,dist);",
      "vMeta=vec4(aParam.x*nearFade*farFade,aParam.z,aParam.w,0.);",
      "vTop=aTop;vBot=aBot;",
      "gl_PointSize=aParam.x>.002?clamp(aParam.y*resolution/max(dist,.35),1.5,44.):0.;",
      "gl_Position=projectionMatrix*mv;",
      "}",
    ].join("\n"),
    fragmentShader: [
      "varying vec4 vMeta;",
      "varying vec3 vTop,vBot;",
      "void main(){",
      "if(vMeta.x<=.002)discard;",
      "vec2 uv=gl_PointCoord-.5;",
      "float c=cos(vMeta.y),s=sin(vMeta.y);",
      "vec2 q=vec2(c*uv.x-s*uv.y,s*uv.x+c*uv.y);",
      "float d0=length(q*vec2(1.05,1.1));",
      "float d1=length((q-vec2(.13,-.07))*1.38);",
      "float d2=length((q+vec2(.14,.06))*1.44);",
      "float d3=length((q-vec2(-.04,.13))*1.52);",
      "float puff=max(1.-smoothstep(.08,.48,d0),max(1.-smoothstep(.06,.45,d1),max(1.-smoothstep(.06,.45,d2),1.-smoothstep(.05,.43,d3)))*.85);",
      "float soft=1.-smoothstep(.04,.49,length(q*vec2(.92,1.12)));",
      "float mask=mix(pow(puff,1.35),pow(soft,1.85),vMeta.z);",
      "float lit=1.-smoothstep(-.32,.34,uv.y);",
      "vec3 col=mix(vBot,vTop,lit);",
      "gl_FragColor=vec4(col,vMeta.x*mask);",
      "#include <colorspace_fragment>",
      "}",
    ].join("\n"),
  });

  const mesh = new THREE.Points(geo, mat);
  mesh.frustumCulled = false;
  mesh.renderOrder = 4;
  return { mesh, geo, mat, pos, param, topCol, botCol };
}

function makeGrainLayer() {
  const pos = new Float32Array(GRAIN_POOL * 3);
  const param = new Float32Array(GRAIN_POOL * 4);
  const col = new Float32Array(GRAIN_POOL * 3);

  const geo = new THREE.BufferGeometry();
  geo.setAttribute("position", new THREE.BufferAttribute(pos, 3).setUsage(THREE.DynamicDrawUsage));
  geo.setAttribute("aParam", new THREE.BufferAttribute(param, 4).setUsage(THREE.DynamicDrawUsage));
  geo.setAttribute("aColor", new THREE.BufferAttribute(col, 3).setUsage(THREE.DynamicDrawUsage));

  const mat = new THREE.ShaderMaterial({
    transparent: true,
    depthWrite: false,
    uniforms: { resolution: { value: 720 } },
    vertexShader: [
      "uniform float resolution;",
      "attribute vec4 aParam;",
      "attribute vec3 aColor;",
      "varying vec3 vColor;",
      "varying vec3 vMeta;",
      "void main(){",
      "vec4 mv=modelViewMatrix*vec4(position,1.);",
      "float dist=-mv.z;",
      "float nearFade=smoothstep(1.1,3.1,dist);",
      "float farFade=1.-smoothstep(46.,92.,dist);",
      "vColor=aColor;",
      "vMeta=vec3(aParam.x*nearFade*farFade,aParam.z,aParam.w);",
      "gl_PointSize=aParam.x>.002?clamp(aParam.y*resolution/max(dist,.3),1.5,15.):0.;",
      "gl_Position=projectionMatrix*mv;",
      "}",
    ].join("\n"),
    fragmentShader: [
      "varying vec3 vColor;",
      "varying vec3 vMeta;",
      "void main(){",
      "if(vMeta.x<=.002)discard;",
      "vec2 uv=gl_PointCoord-.5;",
      "float c=cos(vMeta.y),s=sin(vMeta.y);",
      "vec2 q=vec2(c*uv.x-s*uv.y,s*uv.x+c*uv.y);",
      "float mask;",
      "if(vMeta.z<.5){",
      "  float d=length(q*vec2(1.12,.94))*.75+(abs(q.x)+abs(q.y))*.28;",
      "  mask=1.-smoothstep(.16,.44,d);",
      "}else if(vMeta.z<1.5){",
      "  vec2 b=q*vec2(1.05,2.9);",
      "  float d=max(length(b),abs(b.x)*1.1+abs(b.y)*.42);",
      "  mask=1.-smoothstep(.18,.46,d);",
      "}else{",
      "  float d=length(q*vec2(1.22,1.04));",
      "  mask=1.-smoothstep(.15,.42,d);",
      "}",
      "if(mask<=.01)discard;",
      "gl_FragColor=vec4(vColor,vMeta.x*mask);",
      "#include <colorspace_fragment>",
      "}",
    ].join("\n"),
  });

  const mesh = new THREE.Points(geo, mat);
  mesh.frustumCulled = false;
  mesh.renderOrder = 5;
  return { mesh, geo, mat, pos, param, col };
}

function makeSparkLayer() {
  const pos = new Float32Array(SPARK_POOL * 3);
  const dir = new Float32Array(SPARK_POOL * 3);
  const param = new Float32Array(SPARK_POOL * 4);
  const core = new Float32Array(SPARK_POOL * 3);
  const edge = new Float32Array(SPARK_POOL * 3);

  const geo = new THREE.BufferGeometry();
  geo.setAttribute("position", new THREE.BufferAttribute(pos, 3).setUsage(THREE.DynamicDrawUsage));
  geo.setAttribute("aDir", new THREE.BufferAttribute(dir, 3).setUsage(THREE.DynamicDrawUsage));
  geo.setAttribute("aParam", new THREE.BufferAttribute(param, 4).setUsage(THREE.DynamicDrawUsage));
  geo.setAttribute("aCore", new THREE.BufferAttribute(core, 3).setUsage(THREE.DynamicDrawUsage));
  geo.setAttribute("aEdge", new THREE.BufferAttribute(edge, 3).setUsage(THREE.DynamicDrawUsage));

  const mat = new THREE.ShaderMaterial({
    transparent: true,
    depthWrite: false,
    uniforms: { resolution: { value: 720 } },
    vertexShader: [
      "uniform float resolution;",
      "attribute vec3 aDir,aCore,aEdge;",
      "attribute vec4 aParam;",
      "varying vec2 vDir;",
      "varying vec3 vCore,vEdge,vMeta;",
      "void main(){",
      "vec4 mv=modelViewMatrix*vec4(position,1.);",
      "float dist=-mv.z;",
      "vec4 clip0=projectionMatrix*mv;",
      "vec4 clip1=projectionMatrix*(modelViewMatrix*vec4(position+aDir*.35,1.));",
      "vec2 d=clip1.xy/max(abs(clip1.w),.001)-clip0.xy/max(abs(clip0.w),.001);",
      "d.y=-d.y;",
      "float len=length(d);",
      "vDir=len>.0005?d/len:vec2(0.,1.);",
      "float nearFade=smoothstep(.85,2.5,dist);",
      "float farFade=1.-smoothstep(55.,120.,dist);",
      "vCore=aCore;vEdge=aEdge;",
      "vMeta=vec3(aParam.x*nearFade*farFade,aParam.z,aParam.w);",
      "gl_PointSize=aParam.x>.002?clamp(aParam.y*resolution/max(dist,.28),2.,30.):0.;",
      "gl_Position=clip0;",
      "}",
    ].join("\n"),
    fragmentShader: [
      "varying vec2 vDir;",
      "varying vec3 vCore,vEdge,vMeta;",
      "void main(){",
      "if(vMeta.x<=.002)discard;",
      "vec2 q=gl_PointCoord-.5;",
      "float along=dot(q,vDir);",
      "float across=dot(q,vec2(-vDir.y,vDir.x));",
      "float glow,hot;",
      "if(vMeta.z>.5&&vMeta.z<1.5){",
      "  float taper=mix(1.75,2.7,smoothstep(-.35,.38,along));",
      "  float r=length(vec2(along*1.12,across*taper));",
      "  glow=pow(1.-smoothstep(.04,.48,r),1.6);",
      "  hot=1.-smoothstep(.02,.24,r);",
      "}else{",
      "  float width=mix(vMeta.y*.72,vMeta.y*1.45,1.-smoothstep(-.42,.35,along));",
      "  float r=length(vec2(along*1.08,across*width));",
      "  glow=pow(1.-smoothstep(.02,.47,r),1.75);",
      "  hot=1.-smoothstep(.01,.20,length(vec2((along-.08)*1.3,across*width)));",
      "}",
      "if(glow<=.008)discard;",
      "vec3 col=mix(vEdge,vCore,hot);",
      "gl_FragColor=vec4(col,vMeta.x*glow);",
      "#include <colorspace_fragment>",
      "}",
    ].join("\n"),
  });

  const mesh = new THREE.Points(geo, mat);
  mesh.frustumCulled = false;
  mesh.renderOrder = 6;
  return { mesh, geo, mat, pos, dir, param, core, edge };
}

function makeTrackRibbon() {
  const pos = new Float32Array(TRACK_SEGMENTS * 12); // 4 vertices * 3 floats per segment
  const col = new Float32Array(TRACK_SEGMENTS * 12);
  const across = new Float32Array(TRACK_SEGMENTS * 4);
  const alpha = new Float32Array(TRACK_SEGMENTS * 4);
  const indices = new Uint16Array(TRACK_SEGMENTS * 6);

  for (let i = 0; i < TRACK_SEGMENTS; i++) {
    const v = i * 4;
    across[v] = -1;
    across[v + 1] = 1;
    across[v + 2] = -1;
    across[v + 3] = 1;
    const k = i * 6;
    indices[k] = v;
    indices[k + 1] = v + 1;
    indices[k + 2] = v + 2;
    indices[k + 3] = v + 1;
    indices[k + 4] = v + 3;
    indices[k + 5] = v + 2;
  }

  const geo = new THREE.BufferGeometry();
  geo.setAttribute("position", new THREE.BufferAttribute(pos, 3).setUsage(THREE.DynamicDrawUsage));
  geo.setAttribute("aColor", new THREE.BufferAttribute(col, 3).setUsage(THREE.DynamicDrawUsage));
  geo.setAttribute("aAcross", new THREE.BufferAttribute(across, 1));
  geo.setAttribute("aAlpha", new THREE.BufferAttribute(alpha, 1).setUsage(THREE.DynamicDrawUsage));
  geo.setIndex(new THREE.BufferAttribute(indices, 1));

  const mat = new THREE.ShaderMaterial({
    transparent: true,
    depthWrite: false,
    side: THREE.DoubleSide,
    polygonOffset: true,
    polygonOffsetFactor: -2,
    polygonOffsetUnits: -2,
    vertexShader: [
      "attribute vec3 aColor;",
      "attribute float aAcross,aAlpha;",
      "varying vec3 vColor;",
      "varying float vAcross,vAlpha;",
      "void main(){",
      "vColor=aColor;vAcross=aAcross;vAlpha=aAlpha;",
      "gl_Position=projectionMatrix*modelViewMatrix*vec4(position,1.);",
      "}",
    ].join("\n"),
    fragmentShader: [
      "varying vec3 vColor;",
      "varying float vAcross,vAlpha;",
      "void main(){",
      "if(vAlpha<=.002)discard;",
      "float a=abs(vAcross);",
      "float outer=1.-smoothstep(.68,1.,a);",
      "float railGroove=.55+.45*smoothstep(.25,.66,a);",
      "gl_FragColor=vec4(vColor,vAlpha*outer*railGroove);",
      "#include <colorspace_fragment>",
      "}",
    ].join("\n"),
  });

  const mesh = new THREE.Mesh(geo, mat);
  mesh.frustumCulled = false;
  mesh.renderOrder = 1;
  return { mesh, geo, pos, col, alpha };
}

export function makeRiderTrail(seed: number, kin: RiderKinematics) {
  let rng = randomFor(seed + 41947);

  const plumes: PlumeParticle[] = Array.from({ length: PLUME_POOL }, () => ({
    px: 0, py: 0, pz: 0, vx: 0, vy: 0, vz: 0,
    age: 1, life: 0, size0: 0, grow: 1, alpha: 0, drag: 2, gravity: 2,
    angle: 0, spin: 0, style: 0,
    topR: 1, topG: 1, topB: 1, botR: 0.7, botG: 0.8, botB: 0.9,
  }));
  const grains: GrainParticle[] = Array.from({ length: GRAIN_POOL }, () => ({
    px: 0, py: 0, pz: 0, vx: 0, vy: 0, vz: 0,
    age: 1, life: 0, size: 0, alpha: 0, drag: 1, gravity: 10,
    angle: 0, spin: 0, kind: 0, r: 1, g: 1, b: 1,
  }));
  const sparks: SparkParticle[] = Array.from({ length: SPARK_POOL }, () => ({
    px: 0, py: 0, pz: 0, vx: 0, vy: 0, vz: 0,
    age: 1, life: 0, size0: 0, sizeEnd: 0, alpha: 0, drag: 1, gravity: 8,
    stretch: 3, kind: 0,
    coreR: 1, coreG: 0.96, coreB: 0.84, edgeR: 1, edgeG: 0.56, edgeB: 0.16,
  }));

  const plumeLayer = makePlumeLayer();
  const grainLayer = makeGrainLayer();
  const sparkLayer = makeSparkLayer();
  const trackLayer = makeTrackRibbon();

  const vapour = new THREE.Group();
  vapour.name = "rider-vapour";
  vapour.add(plumeLayer.mesh, grainLayer.mesh, sparkLayer.mesh);

  const segAges = new Float32Array(TRACK_SEGMENTS).fill(10);
  const segLife = new Float32Array(TRACK_SEGMENTS).fill(4.5);
  const segBaseAlpha = new Float32Array(TRACK_SEGMENTS).fill(0);

  let plumeCursor = 0;
  let grainCursor = 0;
  let sparkCursor = 0;
  let trackCursor = 0;

  let plumeAccum = 0;
  let grainAccum = 0;
  let railAccum = 0;
  let jetPlumeAccum = 0;
  let jetEmberAccum = 0;
  let nozzleToggle = false;
  let lastLandSeq = 0;
  let wasOnRail = false;

  // Scratch vectors (zero GC allocations during frame loop)
  const riderVel = new THREE.Vector3();
  const spawnPos = new THREE.Vector3();
  const spawnGround = new THREE.Vector3();
  const trackSide = new THREE.Vector3();
  const currLeft = new THREE.Vector3();
  const currRight = new THREE.Vector3();
  const prevCenter = new THREE.Vector3();
  const prevLeft = new THREE.Vector3();
  const prevRight = new THREE.Vector3();
  let hasPrevTrack = false;

  function allocPlume(): PlumeParticle {
    const p = plumes[plumeCursor]!;
    plumeCursor = (plumeCursor + 1) % PLUME_POOL;
    return p;
  }
  function allocGrain(): GrainParticle {
    const p = grains[grainCursor]!;
    grainCursor = (grainCursor + 1) % GRAIN_POOL;
    return p;
  }
  function allocSpark(): SparkParticle {
    const p = sparks[sparkCursor]!;
    sparkCursor = (sparkCursor + 1) % SPARK_POOL;
    return p;
  }

  function emitSnowSpray(m: Motion, carve: number, outSign: number) {
    // Anchor emission along rear carving edge / board tail projected onto real snow surface.
    const zLocal = mix(0.54, 0.14, carve) + rng() * (0.22 + 0.42 * carve);
    const xLocal = -outSign * (0.04 + 0.16 * carve) + (rng() - 0.5) * 0.12;
    kin.boardPoint(spawnPos, xLocal, 0.03, zLocal);
    kin.projectToGround(spawnGround, spawnPos, 0.055 + rng() * 0.055);

    const p = allocPlume();
    p.px = spawnGround.x;
    p.py = spawnGround.y;
    p.pz = spawnGround.z;

    const sideKick = (1.7 + 6.0 * carve + rng() * 1.65) * outSign + (rng() - 0.5) * 1.1;
    const upKick = 0.92 + 1.9 * carve + rng() * 0.82;
    const backKick = 0.75 + 0.12 * m.speed + rng() * 0.9;
    p.vx = riderVel.x * 0.46 + kin.boardRight.x * sideKick + kin.groundUp.x * upKick + kin.boardBack.x * backKick;
    p.vy = riderVel.y * 0.46 + kin.boardRight.y * sideKick + kin.groundUp.y * upKick + kin.boardBack.y * backKick;
    p.vz = riderVel.z * 0.46 + kin.boardRight.z * sideKick + kin.groundUp.z * upKick + kin.boardBack.z * backKick;

    p.age = 0;
    p.life = 0.38 + rng() * 0.32 + carve * 0.12;
    p.size0 = 0.29 + rng() * 0.22 + carve * 0.18;
    p.grow = 1.7 + rng() * 0.55;
    p.alpha = 0.43 + carve * 0.28 + rng() * 0.08;
    p.drag = 2.7;
    p.gravity = 2.4;
    p.angle = rng() * Math.PI * 2;
    p.spin = (rng() - 0.5) * 2.2;
    p.style = 0; // sculpted fluffy snow puff
    p.topR = SNOW_TOP[0]; p.topG = SNOW_TOP[1]; p.topB = SNOW_TOP[2];
    p.botR = SNOW_BOT[0]; p.botG = SNOW_BOT[1]; p.botB = SNOW_BOT[2];
  }

  function emitSnowGrain(m: Motion, carve: number, outSign: number) {
    const zLocal = mix(0.5, 0.08, carve) + rng() * (0.24 + 0.48 * carve);
    const xLocal = -outSign * (0.06 + 0.15 * carve) + (rng() - 0.5) * 0.1;
    kin.boardPoint(spawnPos, xLocal, 0.03, zLocal);
    kin.projectToGround(spawnGround, spawnPos, 0.05 + rng() * 0.04);

    const g = allocGrain();
    g.px = spawnGround.x;
    g.py = spawnGround.y;
    g.pz = spawnGround.z;

    const sideKick = (1.8 + 5.6 * carve + rng() * 1.9) * outSign + (rng() - 0.5) * 1.4;
    const upKick = 1.4 + 2.5 * carve + rng() * 1.3;
    const backKick = 1.1 + 0.15 * m.speed + rng() * 1.1;
    g.vx = riderVel.x * 0.28 + kin.boardRight.x * sideKick + kin.groundUp.x * upKick + kin.boardBack.x * backKick;
    g.vy = riderVel.y * 0.28 + kin.boardRight.y * sideKick + kin.groundUp.y * upKick + kin.boardBack.y * backKick;
    g.vz = riderVel.z * 0.28 + kin.boardRight.z * sideKick + kin.groundUp.z * upKick + kin.boardBack.z * backKick;

    g.age = 0;
    g.life = 0.24 + rng() * 0.26;
    g.size = 0.055 + rng() * 0.062;
    g.alpha = 0.8 + rng() * 0.2;
    g.drag = 0.85;
    g.gravity = 11.5;
    g.angle = rng() * Math.PI * 2;
    g.spin = (rng() - 0.5) * 9;
    g.kind = 0;
    const swatch = SNOW_GRAIN_COLORS[Math.floor(rng() * SNOW_GRAIN_COLORS.length)]!;
    g.r = swatch[0]; g.g = swatch[1]; g.b = swatch[2];
  }

  function emitSandDust(m: Motion, carve: number, outSign: number) {
    const zLocal = 0.42 + rng() * 0.34;
    const xLocal = -outSign * (0.04 + 0.14 * carve) + (rng() - 0.5) * 0.18;
    kin.boardPoint(spawnPos, xLocal, 0.03, zLocal);
    kin.projectToGround(spawnGround, spawnPos, 0.06 + rng() * 0.07);

    const p = allocPlume();
    p.px = spawnGround.x;
    p.py = spawnGround.y;
    p.pz = spawnGround.z;

    const sideKick = (0.75 + 2.8 * carve + rng() * 1.1) * outSign + (rng() - 0.5) * 0.9;
    const upKick = 0.45 + 0.95 * carve + rng() * 0.55;
    const backKick = 0.5 + 0.07 * m.speed + rng() * 0.65;
    p.vx = riderVel.x * 0.18 + kin.boardRight.x * sideKick + kin.groundUp.x * upKick + kin.boardBack.x * backKick;
    p.vy = riderVel.y * 0.18 + kin.boardRight.y * sideKick + kin.groundUp.y * upKick + kin.boardBack.y * backKick;
    p.vz = riderVel.z * 0.18 + kin.boardRight.z * sideKick + kin.groundUp.z * upKick + kin.boardBack.z * backKick;

    p.age = 0;
    p.life = 0.95 + rng() * 0.78 + carve * 0.2; // longer lingering warm desert dust
    p.size0 = 0.28 + rng() * 0.22 + carve * 0.14;
    p.grow = 2.35 + rng() * 0.65;
    p.alpha = 0.26 + carve * 0.16 + rng() * 0.06;
    p.drag = 3.2;
    p.gravity = 0.68;
    p.angle = rng() * Math.PI * 2;
    p.spin = (rng() - 0.5) * 1.1;
    p.style = 1; // soft lingering dust wisp
    p.topR = SAND_TOP[0]; p.topG = SAND_TOP[1]; p.topB = SAND_TOP[2];
    p.botR = SAND_BOT[0]; p.botG = SAND_BOT[1]; p.botB = SAND_BOT[2];
  }

  function emitSandGrit(m: Motion, carve: number, outSign: number) {
    kin.boardPoint(spawnPos, -outSign * 0.12 + (rng() - 0.5) * 0.12, 0.03, 0.48 + rng() * 0.28);
    kin.projectToGround(spawnGround, spawnPos, 0.04 + rng() * 0.03);

    const g = allocGrain();
    g.px = spawnGround.x;
    g.py = spawnGround.y;
    g.pz = spawnGround.z;

    const sideKick = (1.3 + 4.0 * carve + rng() * 1.4) * outSign + (rng() - 0.5) * 1.2;
    const upKick = 0.95 + 1.8 * carve + rng() * 0.95;
    const backKick = 0.9 + 0.1 * m.speed + rng() * 0.8;
    g.vx = riderVel.x * 0.22 + kin.boardRight.x * sideKick + kin.groundUp.x * upKick + kin.boardBack.x * backKick;
    g.vy = riderVel.y * 0.22 + kin.boardRight.y * sideKick + kin.groundUp.y * upKick + kin.boardBack.y * backKick;
    g.vz = riderVel.z * 0.22 + kin.boardRight.z * sideKick + kin.groundUp.z * upKick + kin.boardBack.z * backKick;

    g.age = 0;
    g.life = 0.26 + rng() * 0.24;
    g.size = 0.05 + rng() * 0.05;
    g.alpha = 0.82 + rng() * 0.16;
    g.drag = 0.9;
    g.gravity = 12.2;
    g.angle = rng() * Math.PI * 2;
    g.spin = (rng() - 0.5) * 8;
    g.kind = 2;
    const swatch = SAND_GRIT_COLORS[Math.floor(rng() * SAND_GRIT_COLORS.length)]!;
    g.r = swatch[0]; g.g = swatch[1]; g.b = swatch[2];
  }

  function emitMeadowChip(m: Motion, carve: number, outSign: number) {
    const zLocal = 0.36 + rng() * 0.38;
    const xLocal = -outSign * (0.08 + 0.12 * carve) + (rng() - 0.5) * 0.18;
    kin.boardPoint(spawnPos, xLocal, 0.03, zLocal);
    kin.projectToGround(spawnGround, spawnPos, 0.045 + rng() * 0.04);

    const g = allocGrain();
    g.px = spawnGround.x;
    g.py = spawnGround.y;
    g.pz = spawnGround.z;

    const sideKick = (1.1 + 3.6 * carve + rng() * 1.4) * outSign + (rng() - 0.5) * 1.4;
    const upKick = 1.2 + 2.1 * carve + rng() * 1.1;
    const backKick = 0.8 + 0.12 * m.speed + rng() * 0.9;
    g.vx = riderVel.x * 0.24 + kin.boardRight.x * sideKick + kin.groundUp.x * upKick + kin.boardBack.x * backKick;
    g.vy = riderVel.y * 0.24 + kin.boardRight.y * sideKick + kin.groundUp.y * upKick + kin.boardBack.y * backKick;
    g.vz = riderVel.z * 0.24 + kin.boardRight.z * sideKick + kin.groundUp.z * upKick + kin.boardBack.z * backKick;

    g.age = 0;
    g.life = 0.28 + rng() * 0.28;
    g.size = 0.08 + rng() * 0.065;
    g.alpha = 0.86 + rng() * 0.14;
    g.drag = 1.65;
    g.gravity = 9.6;
    g.angle = rng() * Math.PI * 2;
    g.spin = (rng() - 0.5) * 14;
    g.kind = 1; // elongated tumbling grass blade
    const swatch = GRASS_CHIP_COLORS[Math.floor(rng() * GRASS_CHIP_COLORS.length)]!;
    g.r = swatch[0]; g.g = swatch[1]; g.b = swatch[2];
  }

  function emitMeadowDust(m: Motion, carve: number, outSign: number) {
    kin.boardPoint(spawnPos, -outSign * 0.1 + (rng() - 0.5) * 0.12, 0.03, 0.58 + rng() * 0.18);
    kin.projectToGround(spawnGround, spawnPos, 0.05 + rng() * 0.04);

    const p = allocPlume();
    p.px = spawnGround.x;
    p.py = spawnGround.y;
    p.pz = spawnGround.z;
    const sideKick = (0.8 + 2.2 * carve) * outSign + (rng() - 0.5) * 0.8;
    const upKick = 0.35 + 0.7 * carve + rng() * 0.35;
    p.vx = riderVel.x * 0.18 + kin.boardRight.x * sideKick + kin.groundUp.x * upKick + kin.boardBack.x * (0.4 + 0.05 * m.speed);
    p.vy = riderVel.y * 0.18 + kin.boardRight.y * sideKick + kin.groundUp.y * upKick + kin.boardBack.y * (0.4 + 0.05 * m.speed);
    p.vz = riderVel.z * 0.18 + kin.boardRight.z * sideKick + kin.groundUp.z * upKick + kin.boardBack.z * (0.4 + 0.05 * m.speed);
    p.age = 0;
    p.life = 0.34 + rng() * 0.22;
    p.size0 = 0.16 + rng() * 0.11;
    p.grow = 1.5;
    p.alpha = 0.18 + carve * 0.1;
    p.drag = 3.0;
    p.gravity = 1.8;
    p.angle = rng() * Math.PI * 2;
    p.spin = (rng() - 0.5) * 1.5;
    p.style = 0.8;
    p.topR = EARTH_TOP[0]; p.topG = EARTH_TOP[1]; p.topB = EARTH_TOP[2];
    p.botR = EARTH_BOT[0]; p.botG = EARTH_BOT[1]; p.botB = EARTH_BOT[2];
  }

  function emitLandingFan(biome: Rider["biome"], strength: number) {
    const s = clamp(strength, 0.18, 1);
    const plumeCount = biome === "snow"
      ? Math.round(12 + s * 18)
      : biome === "sand"
        ? Math.round(10 + s * 14)
        : Math.round(2 + s * 4);
    const grainCount = biome === "snow"
      ? Math.round(12 + s * 16)
      : biome === "sand"
        ? Math.round(10 + s * 10)
        : Math.round(7 + s * 11);

    for (let i = 0; i < plumeCount; i++) {
      // Wide symmetric fan around board sides & tail (leaves forward sightline clear).
      const t = plumeCount > 1 ? i / (plumeCount - 1) : 0.5;
      const fanAngle = mix(-Math.PI * 0.82, Math.PI * 0.82, t) + (rng() - 0.5) * 0.22;
      const sideCos = Math.sin(fanAngle);
      const backSin = Math.cos(fanAngle) * 0.72 + 0.28;
      const zLocal = mix(-0.25, 0.74, rng());
      kin.boardPoint(spawnPos, sideCos * 0.18, 0.03, zLocal);
      kin.projectToGround(spawnGround, spawnPos, 0.05 + rng() * 0.05);

      const p = allocPlume();
      p.px = spawnGround.x;
      p.py = spawnGround.y;
      p.pz = spawnGround.z;

      const radialSpeed = (2.6 + 4.4 * s) * (0.72 + rng() * 0.45);
      const upSpeed = (0.95 + 1.75 * s) * (0.65 + rng() * 0.55);
      p.vx = riderVel.x * 0.22 + (kin.boardRight.x * sideCos + kin.boardBack.x * backSin) * radialSpeed + kin.groundUp.x * upSpeed;
      p.vy = riderVel.y * 0.22 + (kin.boardRight.y * sideCos + kin.boardBack.y * backSin) * radialSpeed + kin.groundUp.y * upSpeed;
      p.vz = riderVel.z * 0.22 + (kin.boardRight.z * sideCos + kin.boardBack.z * backSin) * radialSpeed + kin.groundUp.z * upSpeed;

      p.age = 0;
      if (biome === "snow") {
        p.life = 0.44 + rng() * 0.34 + s * 0.14;
        p.size0 = 0.28 + rng() * 0.2 + s * 0.14;
        p.grow = 1.9 + rng() * 0.5;
        p.alpha = 0.44 + s * 0.2;
        p.drag = 2.9;
        p.gravity = 2.3;
        p.style = 0;
        p.topR = SNOW_TOP[0]; p.topG = SNOW_TOP[1]; p.topB = SNOW_TOP[2];
        p.botR = SNOW_BOT[0]; p.botG = SNOW_BOT[1]; p.botB = SNOW_BOT[2];
      } else if (biome === "sand") {
        p.life = 1.05 + rng() * 0.72 + s * 0.22;
        p.size0 = 0.3 + rng() * 0.2 + s * 0.14;
        p.grow = 2.5 + rng() * 0.5;
        p.alpha = 0.32 + s * 0.15;
        p.drag = 3.3;
        p.gravity = 0.65;
        p.style = 1;
        p.topR = SAND_TOP[0]; p.topG = SAND_TOP[1]; p.topB = SAND_TOP[2];
        p.botR = SAND_BOT[0]; p.botG = SAND_BOT[1]; p.botB = SAND_BOT[2];
      } else {
        p.life = 0.34 + rng() * 0.22;
        p.size0 = 0.18 + rng() * 0.12;
        p.grow = 1.5;
        p.alpha = 0.22 + s * 0.1;
        p.drag = 3.1;
        p.gravity = 1.9;
        p.style = 0.85;
        p.topR = EARTH_TOP[0]; p.topG = EARTH_TOP[1]; p.topB = EARTH_TOP[2];
        p.botR = EARTH_BOT[0]; p.botG = EARTH_BOT[1]; p.botB = EARTH_BOT[2];
      }
      p.angle = rng() * Math.PI * 2;
      p.spin = (rng() - 0.5) * 2.4;
    }

    for (let i = 0; i < grainCount; i++) {
      const fanAngle = (rng() - 0.5) * Math.PI * 1.7;
      const sideCos = Math.sin(fanAngle);
      const backSin = Math.cos(fanAngle) * 0.65 + 0.35;
      kin.boardPoint(spawnPos, sideCos * 0.2, 0.03, mix(-0.2, 0.72, rng()));
      kin.projectToGround(spawnGround, spawnPos, 0.05 + rng() * 0.04);

      const g = allocGrain();
      g.px = spawnGround.x;
      g.py = spawnGround.y;
      g.pz = spawnGround.z;

      const radialSpeed = (3.4 + 5.2 * s) * (0.65 + rng() * 0.55);
      const upSpeed = (1.8 + 2.8 * s) * (0.65 + rng() * 0.6);
      g.vx = riderVel.x * 0.26 + (kin.boardRight.x * sideCos + kin.boardBack.x * backSin) * radialSpeed + kin.groundUp.x * upSpeed;
      g.vy = riderVel.y * 0.26 + (kin.boardRight.y * sideCos + kin.boardBack.y * backSin) * radialSpeed + kin.groundUp.y * upSpeed;
      g.vz = riderVel.z * 0.26 + (kin.boardRight.z * sideCos + kin.boardBack.z * backSin) * radialSpeed + kin.groundUp.z * upSpeed;

      g.age = 0;
      g.life = 0.28 + rng() * 0.3;
      g.angle = rng() * Math.PI * 2;
      g.spin = (rng() - 0.5) * 14;
      if (biome === "snow") {
        g.size = 0.06 + rng() * 0.065;
        g.alpha = 0.88 + rng() * 0.12;
        g.drag = 0.85;
        g.gravity = 11.8;
        g.kind = 0;
        const swatch = SNOW_GRAIN_COLORS[Math.floor(rng() * SNOW_GRAIN_COLORS.length)]!;
        g.r = swatch[0]; g.g = swatch[1]; g.b = swatch[2];
      } else if (biome === "meadow") {
        g.size = 0.085 + rng() * 0.065;
        g.alpha = 0.9;
        g.drag = 1.65;
        g.gravity = 9.5;
        g.kind = 1;
        const swatch = GRASS_CHIP_COLORS[Math.floor(rng() * GRASS_CHIP_COLORS.length)]!;
        g.r = swatch[0]; g.g = swatch[1]; g.b = swatch[2];
      } else {
        g.size = 0.055 + rng() * 0.05;
        g.alpha = 0.86;
        g.drag = 0.9;
        g.gravity = 12.4;
        g.kind = 2;
        const swatch = SAND_GRIT_COLORS[Math.floor(rng() * SAND_GRIT_COLORS.length)]!;
        g.r = swatch[0]; g.g = swatch[1]; g.b = swatch[2];
      }
    }
  }

  function emitRailSpark(m: Motion, burst: boolean) {
    const zOff = (rng() - 0.5) * 0.42;
    const xOff = (rng() - 0.5) * 0.08;
    const sp = allocSpark();
    sp.px = kin.railContact.x + kin.boardBack.x * zOff + kin.boardRight.x * xOff;
    sp.py = kin.railContact.y + kin.boardBack.y * zOff + kin.boardRight.y * xOff;
    sp.pz = kin.railContact.z + kin.boardBack.z * zOff + kin.boardRight.z * xOff;

    const sideKick = (rng() - 0.5) * (burst ? 8.2 : 6.8);
    const upKick = (burst ? 1.8 : 1.0) + rng() * (burst ? 2.8 : 2.1);
    const backKick = (burst ? 2.2 : 3.2) + m.speed * 0.14 + rng() * 2.4;
    sp.vx = riderVel.x * 0.53 + kin.boardRight.x * sideKick + kin.boardUp.x * upKick + kin.boardBack.x * backKick;
    sp.vy = riderVel.y * 0.53 + kin.boardRight.y * sideKick + kin.boardUp.y * upKick + kin.boardBack.y * backKick;
    sp.vz = riderVel.z * 0.53 + kin.boardRight.z * sideKick + kin.boardUp.z * upKick + kin.boardBack.z * backKick;

    sp.age = 0;
    sp.life = (burst ? 0.22 : 0.17) + rng() * 0.21;
    sp.size0 = 0.20 + rng() * 0.13;
    sp.sizeEnd = 0.055;
    sp.alpha = 0.95;
    sp.drag = 0.95;
    sp.gravity = 11.8;
    sp.stretch = 3.1 + rng() * 1.1;
    sp.kind = 0;
    sp.coreR = 3.3; sp.coreG = 1.37; sp.coreB = 0.42;
    sp.edgeR = 1.0; sp.edgeG = 0.26 + rng() * 0.13; sp.edgeB = 0.035;
  }

  function emitJetExhaust(power: number, ember: boolean) {
    nozzleToggle = !nozzleToggle;
    const origin = nozzleToggle ? kin.nozzleLeft : kin.nozzleRight;
    const sp = allocSpark();

    const offset = 0.02 + rng() * 0.06;
    sp.px = origin.x + kin.nozzleDir.x * offset + (rng() - 0.5) * 0.03;
    sp.py = origin.y + kin.nozzleDir.y * offset + (rng() - 0.5) * 0.03;
    sp.pz = origin.z + kin.nozzleDir.z * offset + (rng() - 0.5) * 0.03;

    const spread = ember ? 1.5 : 0.52;
    const jetSpeed = ember ? 8.2 + rng() * 4.5 : 6.4 + rng() * 3.4;
    const jx = (rng() - 0.5) * spread;
    const jy = (rng() - 0.5) * spread;
    const inherit = ember ? 0.44 : 0.62;
    sp.vx = riderVel.x * inherit + kin.nozzleDir.x * jetSpeed + kin.boardRight.x * jx + kin.boardBack.x * jy;
    sp.vy = riderVel.y * inherit + kin.nozzleDir.y * jetSpeed + kin.boardRight.y * jx + kin.boardBack.y * jy;
    sp.vz = riderVel.z * inherit + kin.nozzleDir.z * jetSpeed + kin.boardRight.z * jx + kin.boardBack.z * jy;

    sp.age = 0;
    if (ember) {
      sp.life = 0.18 + rng() * 0.17;
      sp.size0 = 0.1 + rng() * 0.08;
      sp.sizeEnd = 0.03;
      sp.alpha = 0.85 * power;
      sp.drag = 1.6;
      sp.gravity = 4.2;
      sp.stretch = 3.2;
      sp.kind = 2;
      sp.coreR = 1.0; sp.coreG = 0.94; sp.coreB = 0.74;
      sp.edgeR = 1.0; sp.edgeG = 0.48; sp.edgeB = 0.14;
    } else {
      sp.life = 0.12 + rng() * 0.10;
      sp.size0 = (0.22 + rng() * 0.10) * (0.75 + 0.25 * power);
      sp.sizeEnd = 0.04;
      sp.alpha = 0.88 * power;
      sp.drag = 3.4;
      sp.gravity = 0.5;
      sp.stretch = 2.0;
      sp.kind = 1; // focused exhaust flame core
      sp.coreR = 3.0; sp.coreG = 1.48; sp.coreB = 0.63;
      sp.edgeR = 1.0; sp.edgeG = 0.58; sp.edgeB = 0.18;
    }
  }

  function stampTrack(m: Motion) {
    // Anchor track right beneath board tail/edge contact on terrain surface.
    spawnPos.copy(kin.tailGround).addScaledVector(kin.groundUp, 0.032);
    // Project boardRight onto terrain tangent plane for clean surface-hugging ribbon width.
    trackSide.copy(kin.boardRight).addScaledVector(kin.groundUp, -kin.boardRight.dot(kin.groundUp));
    if (trackSide.lengthSq() < 1e-4) trackSide.copy(kin.radialAcross);
    else trackSide.normalize();

    const halfWidth = 0.135 + 0.175 * m.carve;
    currLeft.copy(spawnPos).addScaledVector(trackSide, -halfWidth);
    currRight.copy(spawnPos).addScaledVector(trackSide, halfWidth);

    if (hasPrevTrack) {
      const dist = spawnPos.distanceTo(prevCenter);
      if (dist < 0.34) return;
      if (dist < 4.2) {
        const [w0, w1, w2] = climateWeights(kin.tailU, kin.tailS);
        const c0 = TRACK_COLORS[0];
        const c1 = TRACK_COLORS[1];
        const c2 = TRACK_COLORS[2];
        const cr = c0[0] * w0 + c1[0] * w1 + c2[0] * w2;
        const cg = c0[1] * w0 + c1[1] * w1 + c2[1] * w2;
        const cb = c0[2] * w0 + c1[2] * w1 + c2[2] * w2;

        const baseV = trackCursor * 12;
        const pos = trackLayer.pos;
        pos[baseV] = prevLeft.x; pos[baseV + 1] = prevLeft.y; pos[baseV + 2] = prevLeft.z;
        pos[baseV + 3] = prevRight.x; pos[baseV + 4] = prevRight.y; pos[baseV + 5] = prevRight.z;
        pos[baseV + 6] = currLeft.x; pos[baseV + 7] = currLeft.y; pos[baseV + 8] = currLeft.z;
        pos[baseV + 9] = currRight.x; pos[baseV + 10] = currRight.y; pos[baseV + 11] = currRight.z;

        const col = trackLayer.col;
        for (let k = 0; k < 4; k++) {
          col[baseV + k * 3] = cr;
          col[baseV + k * 3 + 1] = cg;
          col[baseV + k * 3 + 2] = cb;
        }

        segAges[trackCursor] = 0;
        segLife[trackCursor] = 5.4 * w0 + 3.4 * w1 + 5.0 * w2;
        segBaseAlpha[trackCursor] = (0.34 * w0 + 0.22 * w1 + 0.34 * w2) * (0.78 + 0.42 * m.carve);
        trackCursor = (trackCursor + 1) % TRACK_SEGMENTS;

        trackLayer.geo.attributes.position!.needsUpdate = true;
        trackLayer.geo.attributes.aColor!.needsUpdate = true;
      }
    }

    prevCenter.copy(spawnPos);
    prevLeft.copy(currLeft);
    prevRight.copy(currRight);
    hasPrevTrack = true;
  }

  function clearTrail() {
    rng = randomFor(seed + 41947);
    for (let i = 0; i < PLUME_POOL; i++) {
      plumes[i]!.age = 1;
      plumes[i]!.life = 0;
      plumeLayer.param[i * 4] = 0;
    }
    for (let i = 0; i < GRAIN_POOL; i++) {
      grains[i]!.age = 1;
      grains[i]!.life = 0;
      grainLayer.param[i * 4] = 0;
    }
    for (let i = 0; i < SPARK_POOL; i++) {
      sparks[i]!.age = 1;
      sparks[i]!.life = 0;
      sparkLayer.param[i * 4] = 0;
    }
    segAges.fill(10);
    segBaseAlpha.fill(0);
    trackLayer.alpha.fill(0);
    plumeLayer.geo.attributes.aParam!.needsUpdate = true;
    grainLayer.geo.attributes.aParam!.needsUpdate = true;
    sparkLayer.geo.attributes.aParam!.needsUpdate = true;
    trackLayer.geo.attributes.aAlpha!.needsUpdate = true;

    plumeAccum = 0;
    grainAccum = 0;
    railAccum = 0;
    jetPlumeAccum = 0;
    jetEmberAccum = 0;
    hasPrevTrack = false;
    lastLandSeq = 0;
    wasOnRail = false;
  }

  function frame(m: Motion, state: Rider, rawDt: number, pixels: number) {
    plumeLayer.mat.uniforms.resolution!.value = pixels;
    grainLayer.mat.uniforms.resolution!.value = pixels;
    sparkLayer.mat.uniforms.resolution!.value = pixels;

    const dt = clamp(Number.isFinite(rawDt) ? rawDt : 0, 0, 0.05);
    if (dt <= 0) return;

    const onRail = state.rail !== null;

    // True 3D rider velocity in world space.
    riderVel
      .copy(kin.radialAcross)
      .multiplyScalar(state.vLane)
      .addScaledVector(kin.radialUp, state.vy);
    riderVel.z -= state.vTrack;

    const playing = state.phase === "playing";
    const tailBiome = biomeAt(kin.tailU, kin.tailS);

    // Channel 1: Exact frame-rate-independent touchdown landing fan.
    if (state.landSeq < lastLandSeq) {
      lastLandSeq = state.landSeq;
    } else if (playing && state.landSeq > lastLandSeq) {
      lastLandSeq = state.landSeq;
      if (state.landStrength > 0.14) {
        emitLandingFan(tailBiome, state.landStrength);
      }
    }

    // Channel 2: Continuous ground-contact spray/dust/grass (independent of boost!).
    const onSurface = playing && state.grounded && !onRail && kin.tailClearance < 0.42 && m.speed > 2.2;
    if (onSurface) {
      const speedNorm = clamp((m.speed - 2.2) / 30, 0, 1);
      const carve = clamp(m.carve, 0, 1);
      const outSign = Math.abs(state.slip) > 0.4
        ? Math.sign(state.slip)
        : Math.abs(m.edge) > 0.08
          ? -Math.sign(m.edge)
          : (rng() < 0.5 ? -1 : 1);

      if (tailBiome === "snow") {
        plumeAccum = Math.min(plumeAccum + dt * (14 + 34 * speedNorm + 54 * carve), 10);
        grainAccum = Math.min(grainAccum + dt * (10 + 28 * speedNorm + 58 * carve), 12);
        while (plumeAccum >= 1) { emitSnowSpray(m, carve, outSign); plumeAccum -= 1; }
        while (grainAccum >= 1) { emitSnowGrain(m, carve, outSign); grainAccum -= 1; }
      } else if (tailBiome === "sand") {
        plumeAccum = Math.min(plumeAccum + dt * (11 + 25 * speedNorm + 38 * carve), 8);
        grainAccum = Math.min(grainAccum + dt * (6 + 15 * speedNorm + 28 * carve), 8);
        while (plumeAccum >= 1) { emitSandDust(m, carve, outSign); plumeAccum -= 1; }
        while (grainAccum >= 1) { emitSandGrit(m, carve, outSign); grainAccum -= 1; }
      } else {
        // Meadow: crisp sparse flying grass blades/chips, minimal earth puff only on hard carve/brake.
        grainAccum = Math.min(grainAccum + dt * (4 + 10 * speedNorm + 24 * carve), 6);
        while (grainAccum >= 1) { emitMeadowChip(m, carve, outSign); grainAccum -= 1; }
        if (carve > 0.45) {
          plumeAccum = Math.min(plumeAccum + dt * (4 + 12 * (carve - 0.45)), 3);
          while (plumeAccum >= 1) { emitMeadowDust(m, carve, outSign); plumeAccum -= 1; }
        }
      }
      stampTrack(m);
    } else {
      hasPrevTrack = false;
    }

    // Channel 3: Warm metallic rail sparks (independent of boost!).
    if (playing && onRail) {
      if (!wasOnRail) {
        for (let i = 0; i < 14; i++) emitRailSpark(m, true);
      }
      const railRate = 32 + 48 * clamp(m.speed / 35, 0, 1);
      railAccum = Math.min(railAccum + dt * railRate, 12);
      while (railAccum >= 1) { emitRailSpark(m, false); railAccum -= 1; }
    }
    wasOnRail = playing && onRail;

    // Channel 4: Independent twin-nozzle jetpack exhaust & embers anchored to backpack.
    const boostPower = playing ? clamp(m.boostPower, 0, 1) : 0;
    if (boostPower > 0.08) {
      jetPlumeAccum = Math.min(jetPlumeAccum + dt * 76 * boostPower, 12);
      jetEmberAccum = Math.min(jetEmberAccum + dt * 28 * boostPower, 6);
      while (jetPlumeAccum >= 1) { emitJetExhaust(boostPower, false); jetPlumeAccum -= 1; }
      while (jetEmberAccum >= 1) { emitJetExhaust(boostPower, true); jetEmberAccum -= 1; }
    }

    // Integrate Plumes in 3D world space with cylindrical radial gravity & exact exponential drag.
    const halfDtSq = 0.5 * dt * dt;
    for (let i = 0; i < PLUME_POOL; i++) {
      const p = plumes[i]!;
      const i3 = i * 3;
      const i4 = i * 4;
      if (p.age >= p.life) {
        plumeLayer.param[i4] = 0;
        continue;
      }
      p.age += dt;
      if (p.age >= p.life) {
        plumeLayer.param[i4] = 0;
        continue;
      }
      const f = p.age / p.life;
      const rx = -p.px;
      const ry = RADIUS - p.py;
      const invR = 1 / Math.max(Math.hypot(rx, ry), 1);
      const ax = -rx * invR * p.gravity;
      const ay = -ry * invR * p.gravity;

      const dampFactor = Math.exp(-p.drag * dt);
      p.px += p.vx * dt + ax * halfDtSq;
      p.py += p.vy * dt + ay * halfDtSq;
      p.pz += p.vz * dt;
      p.vx = (p.vx + ax * dt) * dampFactor;
      p.vy = (p.vy + ay * dt) * dampFactor;
      p.vz *= dampFactor;
      p.angle += p.spin * dt;

      const fadeIn = Math.min(1, f * 9);
      const fadeOut = (1 - f) ** (p.style > 0.5 ? 1.35 : 1.65);
      plumeLayer.pos[i3] = p.px;
      plumeLayer.pos[i3 + 1] = p.py;
      plumeLayer.pos[i3 + 2] = p.pz;
      plumeLayer.param[i4] = p.alpha * fadeIn * fadeOut;
      plumeLayer.param[i4 + 1] = p.size0 * (1 + f * (p.grow - 1));
      plumeLayer.param[i4 + 2] = p.angle;
      plumeLayer.param[i4 + 3] = p.style;
      plumeLayer.topCol[i3] = p.topR;
      plumeLayer.topCol[i3 + 1] = p.topG;
      plumeLayer.topCol[i3 + 2] = p.topB;
      plumeLayer.botCol[i3] = p.botR;
      plumeLayer.botCol[i3 + 1] = p.botG;
      plumeLayer.botCol[i3 + 2] = p.botB;
    }
    plumeLayer.geo.attributes.position!.needsUpdate = true;
    plumeLayer.geo.attributes.aParam!.needsUpdate = true;
    plumeLayer.geo.attributes.aTop!.needsUpdate = true;
    plumeLayer.geo.attributes.aBot!.needsUpdate = true;

    // Integrate Ballistic Grains (snow crystals, meadow blades, sand grit).
    for (let i = 0; i < GRAIN_POOL; i++) {
      const g = grains[i]!;
      const i3 = i * 3;
      const i4 = i * 4;
      if (g.age >= g.life) {
        grainLayer.param[i4] = 0;
        continue;
      }
      g.age += dt;
      if (g.age >= g.life) {
        grainLayer.param[i4] = 0;
        continue;
      }
      const f = g.age / g.life;
      const rx = -g.px;
      const ry = RADIUS - g.py;
      const invR = 1 / Math.max(Math.hypot(rx, ry), 1);
      const ax = -rx * invR * g.gravity;
      const ay = -ry * invR * g.gravity;

      const dampFactor = Math.exp(-g.drag * dt);
      g.px += g.vx * dt + ax * halfDtSq;
      g.py += g.vy * dt + ay * halfDtSq;
      g.pz += g.vz * dt;
      g.vx = (g.vx + ax * dt) * dampFactor;
      g.vy = (g.vy + ay * dt) * dampFactor;
      g.vz *= dampFactor;
      g.angle += g.spin * dt;

      const fadeOut = (1 - f) ** 1.3;
      grainLayer.pos[i3] = g.px;
      grainLayer.pos[i3 + 1] = g.py;
      grainLayer.pos[i3 + 2] = g.pz;
      grainLayer.param[i4] = g.alpha * fadeOut;
      grainLayer.param[i4 + 1] = g.size * (1 - 0.25 * f);
      grainLayer.param[i4 + 2] = g.angle;
      grainLayer.param[i4 + 3] = g.kind;
      grainLayer.col[i3] = g.r;
      grainLayer.col[i3 + 1] = g.g;
      grainLayer.col[i3 + 2] = g.b;
    }
    grainLayer.geo.attributes.position!.needsUpdate = true;
    grainLayer.geo.attributes.aParam!.needsUpdate = true;
    grainLayer.geo.attributes.aColor!.needsUpdate = true;

    // Integrate rail sparks and jetpack exhaust.
    for (let i = 0; i < SPARK_POOL; i++) {
      const sp = sparks[i]!;
      const i3 = i * 3;
      const i4 = i * 4;
      if (sp.age >= sp.life) {
        sparkLayer.param[i4] = 0;
        continue;
      }
      sp.age += dt;
      if (sp.age >= sp.life) {
        sparkLayer.param[i4] = 0;
        continue;
      }
      const f = sp.age / sp.life;
      const rx = -sp.px;
      const ry = RADIUS - sp.py;
      const invR = 1 / Math.max(Math.hypot(rx, ry), 1);
      const ax = -rx * invR * sp.gravity;
      const ay = -ry * invR * sp.gravity;

      const dampFactor = Math.exp(-sp.drag * dt);
      sp.px += sp.vx * dt + ax * halfDtSq;
      sp.py += sp.vy * dt + ay * halfDtSq;
      sp.pz += sp.vz * dt;
      sp.vx = (sp.vx + ax * dt) * dampFactor;
      sp.vy = (sp.vy + ay * dt) * dampFactor;
      sp.vz *= dampFactor;

      const speed = Math.hypot(sp.vx, sp.vy, sp.vz);
      const invSpd = speed > 0.05 ? 1 / speed : 0;
      const fadeOut = (1 - f) ** (sp.kind === 1 ? 1.55 : 1.35);

      sparkLayer.pos[i3] = sp.px;
      sparkLayer.pos[i3 + 1] = sp.py;
      sparkLayer.pos[i3 + 2] = sp.pz;
      sparkLayer.dir[i3] = invSpd ? sp.vx * invSpd : kin.nozzleDir.x;
      sparkLayer.dir[i3 + 1] = invSpd ? sp.vy * invSpd : kin.nozzleDir.y;
      sparkLayer.dir[i3 + 2] = invSpd ? sp.vz * invSpd : kin.nozzleDir.z;
      sparkLayer.param[i4] = sp.alpha * fadeOut;
      sparkLayer.param[i4 + 1] = mix(sp.size0, sp.sizeEnd, f);
      sparkLayer.param[i4 + 2] = sp.stretch;
      sparkLayer.param[i4 + 3] = sp.kind;
      sparkLayer.core[i3] = sp.coreR;
      sparkLayer.core[i3 + 1] = sp.coreG;
      sparkLayer.core[i3 + 2] = sp.coreB;
      sparkLayer.edge[i3] = sp.edgeR;
      sparkLayer.edge[i3 + 1] = sp.edgeG;
      sparkLayer.edge[i3 + 2] = sp.edgeB;
    }
    sparkLayer.geo.attributes.position!.needsUpdate = true;
    sparkLayer.geo.attributes.aDir!.needsUpdate = true;
    sparkLayer.geo.attributes.aParam!.needsUpdate = true;
    sparkLayer.geo.attributes.aCore!.needsUpdate = true;
    sparkLayer.geo.attributes.aEdge!.needsUpdate = true;

    // Fade carved surface ribbon segments.
    const tAlpha = trackLayer.alpha;
    for (let i = 0; i < TRACK_SEGMENTS; i++) {
      const life = segLife[i]!;
      const nextAge = Math.min(life, segAges[i]! + dt);
      segAges[i] = nextAge;
      const a = segBaseAlpha[i]! * clamp(1 - nextAge / life, 0, 1);
      const base = i * 4;
      tAlpha[base] = a;
      tAlpha[base + 1] = a;
      tAlpha[base + 2] = a;
      tAlpha[base + 3] = a;
    }
    trackLayer.geo.attributes.aAlpha!.needsUpdate = true;
  }

  return { track: trackLayer.mesh, vapour, frame, clearTrail };
}
