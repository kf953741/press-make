import * as T from "three";
import { Reflector } from "three/addons/objects/Reflector.js";
import type { BoundArtRecipe } from "@pressmake/three-runtime/look-spec-adapter";
import { FIELD_SIZE, FIELD_UV, createBathymetry } from "./bathymetry.ts";
import { STEP, clamp, type Pose } from "./state.ts";
import { HULL_SECTIONS, SUN_OFFSET, WATER_CENTER, WATER_LEVEL, inWater } from "./river.ts";

const FIELD_RES = 352;
const WAKE_POINTS = 24;
const RING_COUNT = 12;
const HULL_PROFILE=HULL_SECTIONS.map(section=>`vec4(${section.map(value=>value.toFixed(4)).join(",")})`).join(",");
export const HULL_WATER_MASK = `
  uniform mat4 uHullFromWorld;
  bool underDeck(vec3 world) {
    const vec4 frames[${HULL_SECTIONS.length}] = vec4[](${HULL_PROFILE});
    vec3 inside = (uHullFromWorld*vec4(world,1.)).xyz;
    if (abs(inside.x) > .76 || inside.z < frames[0].x) return false;
    for (int index=1; index<${HULL_SECTIONS.length}; ++index) {
      vec4 next=frames[index];
      if (inside.z >= next.x) continue;
      vec4 previous=frames[index-1];
      vec4 frame=mix(previous,next,(inside.z-previous.x)/(next.x-previous.x));
      if (inside.y < frame.w || inside.y > frame.z) return false;
      float crossSection=(frame.z-inside.y)/(frame.z-frame.w);
      float hullWidth=frame.y-.008;
      return inside.x*inside.x < hullWidth*hullWidth*(1.-crossSection*crossSection);
    }
    return false;
  }
`;
const FULLSCREEN = `varying vec2 vUv;
void main() { vUv = uv; gl_Position = vec4(position.xy, 0.0, 1.0); }`;

function screenPass(material: T.ShaderMaterial): T.Scene {
  const scene = new T.Scene();
  const quad = new T.Mesh(new T.PlaneGeometry(2, 2), material);
  quad.frustumCulled = false;
  scene.add(quad);
  return scene;
}

class WaveField {
  readonly texel: T.Vector2;
  private front: T.WebGLRenderTarget;
  private back: T.WebGLRenderTarget;
  private readonly dots = Array.from({ length: 8 }, () => new T.Vector4());
  private dotCount = 0;
  private accumulated = 0;
  private readonly uniforms: {
    previous: { value: T.Texture };
    texel: { value: T.Vector2 };
    count: { value: number };
    dots: { value: T.Vector4[] };
    bathymetry: { value: T.Texture | null };
  };
  private readonly scene: T.Scene;
  private readonly camera = new T.Camera();

  constructor(private readonly renderer: T.WebGLRenderer, bathymetry: T.Texture) {
    this.texel = new T.Vector2(1 / FIELD_RES, 1 / FIELD_RES);
    this.front = this.createTarget();
    this.back = this.createTarget();
    this.uniforms = {
      previous: { value: this.front.texture },
      texel: { value: this.texel },
      count: { value: 0 },
      dots: { value: this.dots },
      bathymetry: { value: bathymetry },
    };
    this.scene = screenPass(new T.ShaderMaterial({
      uniforms: this.uniforms,
      vertexShader: FULLSCREEN,
      depthTest: false,
      depthWrite: false,
      toneMapped: false,
      fragmentShader: `
      varying vec2 vUv;
      uniform sampler2D previous;
      uniform sampler2D bathymetry;
      uniform vec2 texel;
      uniform int count;
      uniform vec4 dots[8];
      void main() {
        vec2 prior = texture2D(previous, vUv).rg;
        float riverDepth = texture2D(bathymetry, vUv).r;
        float shoreline = smoothstep(.015,.55,riverDepth);
        vec2 sx = vec2(texel.x, 0.0), sy = vec2(0.0, texel.y);
        float neighbors = texture2D(previous, vUv + sx).r + texture2D(previous, vUv - sx).r
          + texture2D(previous, vUv + sy).r + texture2D(previous, vUv - sy).r;
        float edge = min(min(vUv.x, 1.0 - vUv.x), min(vUv.y, 1.0 - vUv.y));
        float speed = (prior.g + (neighbors - 4.0 * prior.r) * mix(.08,.229,shoreline))
          * mix(0.74, 0.977, shoreline * smoothstep(0.007, 0.062, edge));
        for (int n = 0; n < 8; n++) {
          if (n >= count) break;
          vec2 off = (vUv - dots[n].xy) / dots[n].w;
          speed += dots[n].z * exp(-dot(off, off) * 1.7);
        }
        gl_FragColor = vec4(clamp((prior.r + speed) * 0.997, -1.3, 1.3), speed, 0., 1.) * shoreline;
      }
    `,
    }));
    this.reset();
  }

  private createTarget(): T.WebGLRenderTarget {
    return new T.WebGLRenderTarget(FIELD_RES, FIELD_RES, {
      type: T.HalfFloatType, depthBuffer: false,
      magFilter: T.LinearFilter, minFilter: T.LinearFilter,
    });
  }

  dispose(): void {
    this.front.dispose();
    this.back.dispose();
  }

  get texture(): T.Texture { return this.front.texture; }

  reset(): void {
    const oldTarget = this.renderer.getRenderTarget();
    const color = this.renderer.getClearColor(new T.Color());
    const alpha = this.renderer.getClearAlpha();
    this.renderer.setClearColor(0x000000, 0);
    for (const target of [this.front, this.back]) {
      this.renderer.setRenderTarget(target);
      this.renderer.clear(true, false, false);
    }
    this.renderer.setRenderTarget(oldTarget);
    this.renderer.setClearColor(color, alpha);
    this.dotCount = 0;
    this.accumulated = 0;
  }

  add(x: number, z: number, push: number, radius: number): void {
    if (this.dotCount === this.dots.length) return;
    this.dots[this.dotCount++]!.set(.5 + (x-WATER_CENTER.x) / FIELD_SIZE,
      .5 + (z-WATER_CENTER.z) / FIELD_SIZE, push, radius / FIELD_SIZE);
  }

  advance(dt: number): void {
    const oldTarget = this.renderer.getRenderTarget();
    this.accumulated = Math.min(this.accumulated + dt, STEP * 3);
    while (this.accumulated >= STEP) {
      this.uniforms.previous.value = this.front.texture;
      this.uniforms.count.value = this.dotCount;
      this.renderer.setRenderTarget(this.back);
      this.renderer.render(this.scene, this.camera);
      [this.front, this.back] = [this.back, this.front];
      this.dotCount = 0;
      this.accumulated -= STEP;
    }
    this.renderer.setRenderTarget(oldTarget);
  }
}

const SURFACE_VERTEX = `
  varying vec4 vClip;
  varying vec4 vMirror;
  varying vec3 vWorld;
  uniform mat4 textureMatrix;
  uniform sampler2D uHeight;
  uniform float uWaves;
  uniform float uTime;
  ${FIELD_UV}
  void main() {
    vec4 flatWater = vec4(position, 1.0);
    vec4 world = modelMatrix * flatWater;
    vec2 p = world.xz;
    float swell = .012 * sin(dot(p,vec2(1.69,.87)) - uTime*1.12)
      + .009 * sin(dot(p,vec2(-1.22,2.83)) + uTime*.73);
    world.y += uWaves * (swell + .117 * texture2D(uHeight,fieldUV(p)).r);
    vWorld = world.xyz;
    vMirror = textureMatrix * flatWater;
    vClip = projectionMatrix * viewMatrix * world;
    gl_Position = vClip;
  }
`;

const SURFACE_FRAGMENT = `
  varying vec4 vClip;
  varying vec4 vMirror;
  varying vec3 vWorld;
  uniform sampler2D uBed;
  uniform sampler2D uDepth;
  uniform sampler2D uBathymetry;
  uniform sampler2D tDiffuse;
  uniform sampler2D uHeight;
  uniform vec2 uTexel;
  uniform vec2 uNearFar;
  uniform vec4 uBoat;
  uniform float uBoatSpeed;
  uniform float uAspect;
  uniform vec3 uLight;
  uniform float uTime;
  uniform float uWaves;
  uniform vec4 uWakeBound;
  uniform int uTrailCount;
  uniform vec4 uTrail[${WAKE_POINTS}];
  uniform vec4 uRingBound;
  uniform int uRingCount;
  uniform vec4 uRings[${RING_COUNT}];
  uniform vec3 shallow;
  uniform vec3 deep;
  uniform vec3 sky;

  ${FIELD_UV}
  float hash(vec2 p) {
    vec3 q = fract(p.xyx * vec3(.1031,.1019,.1099));
    q += dot(q,q.yzx+28.12);
    return fract((q.x+q.y)*q.z);
  }

  float noise(vec2 p) {
    vec2 i = floor(p), f = fract(p);
    f = f * f * (3.0 - 2.0 * f);
    return mix(mix(hash(i),hash(i+vec2(1,0)),f.x),mix(hash(i+vec2(0,1)),hash(i+1.0),f.x),f.y);
  }

  bool outside(vec2 p, vec4 b) {
    return p.x < b.x || p.y < b.y || p.x > b.z || p.y > b.w;
  }

  float waterPath(vec2 uv, float metresPerViewUnit) {
    float z = texture2D(uDepth,uv).r;
    float distance = uNearFar.x*uNearFar.y/(uNearFar.y - z*(uNearFar.y-uNearFar.x));
    return max(0.0,(distance-vClip.w)*metresPerViewUnit);
  }

  ${HULL_WATER_MASK}

  vec2 trailFoam(vec2 p, float grain, float lace) {
    if (outside(p,uWakeBound)) return vec2(0.);
    float distanceSq = 1e4, end = 0.;
    vec3 ribbon = vec3(0.);
    for (int i=1; i<${WAKE_POINTS}; ++i) {
      if (i >= uTrailCount) break;
      vec4 a = uTrail[i-1], b = uTrail[i];
      vec2 side = b.xy-a.xy, delta = p-a.xy;
      float len = length(side);
      if (len < .035) continue;
      float fraction = dot(side,delta)/(len*len);
      float onPath = clamp(fraction,0.,1.);
      vec2 gap = delta - side*onPath;
      float d = dot(gap,gap);
      if (d < distanceSq) {
        distanceSq = d;
        ribbon = vec3(abs(delta.x*side.y-delta.y*side.x)/len,mix(a.zw,b.zw,onPath));
        end = 1.-smoothstep(.055,.42,abs(fraction-onPath)*len);
      }
    }
    if (distanceSq == 1e4) return vec2(0.);
    float elapsed = ribbon.y, speed = ribbon.z;
    float spread = .40 + elapsed*(.31 + .097*speed);
    spread += .057 * sin(elapsed*12.7 + grain*2.9);
    float edge = abs(ribbon.x-spread);
    float inner = abs(ribbon.x-spread*.66);
    float fade = smoothstep(.55,2.9,speed)*exp(-.97*elapsed)*end;
    float foam = (1.-smoothstep(.027,.095+elapsed*.033,edge)) * (.35 + .65*lace);
    foam += .38*(1.-smoothstep(.009,.048+elapsed*.037,inner)) * grain;
    foam += .15*(1.-smoothstep(.03,.31,ribbon.x))*lace*exp(-1.8*elapsed);
    return fade*vec2(foam,(1.-smoothstep(.17,.43,edge))*.65+.21*(1.-smoothstep(.07,.6,ribbon.x)));
  }

  float impactRings(vec2 p, float lace) {
    if (outside(p,uRingBound)) return 0.;
    float foam = 0.;
    for (int i=0; i<${RING_COUNT}; ++i) {
      if (i >= uRingCount) break;
      vec4 hit = uRings[i];
      float radius = .11+hit.z*(1.13+.33*hit.w);
      float distance = length(p-hit.xy);
      float rim = 1.-smoothstep(.023,.058+hit.z*.025,abs(distance-radius));
      float echo = 1.-smoothstep(.014,.041+hit.z*.018,abs(distance-radius*.73));
      foam += (rim + .29*echo)*hit.w*exp(-2.05*hit.z);
    }
    return foam*(.28+.72*lace);
  }

  void main() {
    vec2 p = vWorld.xz;
    vec2 rel = p-uBoat.xy;
    if (dot(rel,rel) < 4.4 && underDeck(vWorld)) discard;
    vec2 baseUV = vClip.xy/vClip.w * .5 + .5;
    vec3 ray = cameraPosition - vWorld;
    vec3 V = normalize(ray);
    float metresPerViewUnit = length(ray)/vClip.w;
    vec2 field = fieldUV(p), texelX = vec2(uTexel.x,0.), texelZ = vec2(0.,uTexel.y);
    float shelf = max(0.,texture2D(uBathymetry,field).r);
    float openWater = smoothstep(.12,.94,shelf);
    float west = texture2D(uHeight,field-texelX).r, east = texture2D(uHeight,field+texelX).r;
    float north = texture2D(uHeight,field-texelZ).r, south = texture2D(uHeight,field+texelZ).r;
    vec2 impulse = vec2(east-west,south-north);
    float crest = max(0.,texture2D(uHeight,field).r-(west+east+north+south)*.25);

    float lowAir = noise(p*.29+vec2(-uTime*.054,uTime*.031));
    vec2 shifted = p + vec2(sin(p.y*.70-uTime*.28),sin(p.x*.78+uTime*.35))*.19;
    vec2 wind = vec2(.91,.41)*cos(dot(shifted,vec2(3.43,1.51))-uTime*1.43)*.064
      + vec2(-.32,.95)*cos(dot(shifted,vec2(-1.38,4.55))+uTime*.94)*.046
      + vec2(.58,.82)*cos(dot(shifted,vec2(9.20,13.04))-uTime*2.71)*.026;
    vec2 slope = wind * (.53+.84*lowAir) + impulse * (.57*uWaves);
    vec3 N = normalize(vec3(-slope.x,1.,-slope.y));

    float originalPath = waterPath(baseUV,metresPerViewUnit);
    vec2 bend = (mat3(viewMatrix)*vec3(slope.x,0.,slope.y)).xy;
    bend.x /= uAspect;
    vec2 displacedUV = clamp(baseUV+bend*.084*smoothstep(.12,1.9,originalPath),.002,.998);
    float displacedPath = waterPath(displacedUV,metresPerViewUnit);
    float refraction = smoothstep(.055,.23,displacedPath) * (1.-smoothstep(.69,1.75,abs(displacedPath-originalPath)));
    vec2 roomUV = mix(baseUV,displacedUV,refraction);
    vec3 bottom = texture2D(uBed,roomUV).rgb;
    float lengthInWater = mix(originalPath,displacedPath,refraction);
    float wetShelf = smoothstep(.025,.48,lengthInWater)*(1.-smoothstep(.64,1.83,shelf));
    bottom *= 1.-vec3(.28,.17,.12)*wetShelf;
    vec3 absorption = exp(-vec3(.72,.33,.21)*min(7.0,lengthInWater));
    vec3 volume = mix(shallow,deep,smoothstep(.19,2.76,shelf));
    vec3 color = mix(volume,bottom,absorption);

    vec2 local = vec2(rel.x*uBoat.z-rel.y*uBoat.w,rel.x*uBoat.w+rel.y*uBoat.z);
    vec2 sunDrop = normalize(uLight.xz)*min(.44,shelf*.24);
    float softHullShadow = length((local + sunDrop - vec2(.045,-.12)) / vec2(.91,1.99));
    color *= .68 + .32*smoothstep(.58,1.61,softHullShadow);
    vec3 reflectedDir = reflect(-V,N);
    vec3 atmosphere = sky * mix(.58,.94,smoothstep(.22,1.,reflectedDir.y));
    vec2 mirrorUV = vMirror.xy/vMirror.w + vec2(-bend.x,bend.y)*.16;
    vec4 mirror = texture2D(tDiffuse,clamp(mirrorUV,.004,.996));
    float frameFade = smoothstep(.002,.085,min(min(mirrorUV.x,mirrorUV.y),min(1.-mirrorUV.x,1.-mirrorUV.y)));
    vec3 reflected = atmosphere*(1.-mirror.a*frameFade)+mirror.rgb*vec3(.74,.89,.87)*frameFade;
    float grazing = pow(1.-clamp(dot(N,V),0.,1.),3.65);
    float reflection = (.022+.27*grazing+.071*mirror.a*frameFade)*mix(.32,1.,openWater);
    color = mix(color,reflected,reflection);

    vec2 flow = vec2(dot(p,vec2(.92,-.39)),dot(p,vec2(.39,.92)));
    float grain = noise(flow*vec2(2.3,4.8)-vec2(.16,-.39)*uTime);
    float lace = smoothstep(.33,.76,noise(flow*vec2(8.1,13.2)+uTime*vec2(.58,.17))*.76 +grain*.24);
    float sunDot = max(0.,dot(N,normalize(V+uLight)));
    float lightBands = smoothstep(.57,.84,grain*.44+lowAir*.56);
    float spark = smoothstep(.72,.89,noise(flow*vec2(6.4,23.5)+uTime*vec2(-.16,.64)));
    float sheen = pow(sunDot,102.)*(.023+.065*lightBands+.15*spark*lightBands);
    vec3 sheenColor = mix(vec3(.35,.59,.59),vec3(.68,.57,.32),smoothstep(.46,.83,lowAir)*.69);

    float bladeFoam = impactRings(p,lace);
    vec2 wake = trailFoam(p,grain,lace);
    float move = smoothstep(.5,3.8,abs(uBoatSpeed));
    float front = -local.y*sign(uBoatSpeed);
    float shoulder = abs(local.x);
    float bow = uBoatSpeed >= 0. ? 1.97-.88*shoulder*shoulder : 1.56-.22*shoulder*shoulder;
    float arc = abs(front-bow-.046*(grain-.5));
    float bowFoam = (1.-smoothstep(.025,.105,arc))*smoothstep(.27,.58,shoulder)
      *(1.-smoothstep(.84,1.19,shoulder))*smoothstep(.75,1.51,front)*move;
    float wash = bladeFoam*.23+(wake.x*.46+bowFoam*.33)*uWaves;
    float whitecaps = smoothstep(.020,.10,crest)*.13*lace*uWaves;
    color += sheenColor*(sheen+whitecaps)*openWater+vec3(.052,.135,.117)*wake.y*uWaves;
    color = mix(color,vec3(.68,.84,.77),clamp(wash,0.,.58));

    gl_FragColor = vec4(color,1.);
    #include <tonemapping_fragment>
    #include <colorspace_fragment>
  }
`;

export class RiverSurface {
  private readonly wave: WaveField;
  private readonly surface: Reflector;
  private readonly bedTarget = new T.WebGLRenderTarget(1,1,{
    type: T.HalfFloatType, depthTexture: new T.DepthTexture(1,1,T.UnsignedIntType),
  });
  private readonly frameTarget: T.WebGLRenderTarget;
  private readonly bloomTarget = new T.WebGLRenderTarget(1,1,{type:T.HalfFloatType,depthBuffer:false});
  private readonly trail = Array.from({length:WAKE_POINTS},()=>new T.Vector4());
  private readonly rings = Array.from({length:RING_COUNT},()=>new T.Vector4());
  private readonly stamps: { x: number; z: number; t: number; speed: number }[] = [];
  private readonly impacts: { x: number; z: number; t: number; strength: number }[] = [];
  private readonly uniforms;
  private readonly bloomUniforms = { source: {value:null as T.Texture | null}, stepUV: {value:new T.Vector2()} };
  private readonly bloom = screenPass(new T.ShaderMaterial({
    uniforms: this.bloomUniforms, vertexShader: FULLSCREEN, depthWrite: false, depthTest: false, toneMapped: false,
    fragmentShader: `
      varying vec2 vUv;
      uniform sampler2D source;
      uniform vec2 stepUV;
      vec3 extract(vec2 uv) {
        vec3 lit = texture2D(source,uv).rgb;
        float value = max(lit.r,max(lit.g,lit.b));
        return lit * smoothstep(1.11,2.35,value);
      }
      void main() {
        vec3 light = extract(vUv)*.36;
        light += .16*(extract(vUv+vec2(stepUV.x,0.))+extract(vUv-vec2(stepUV.x,0.))
          +extract(vUv+vec2(0.,stepUV.y))+extract(vUv-vec2(0.,stepUV.y)));
        gl_FragColor = vec4(light,1.);
      }
    `,
  }));
  private readonly finishUniforms = {
    sceneColor: {value:null as T.Texture | null},
    lightSpill: {value:this.bloomTarget.texture},
    texel: {value:new T.Vector2()},
    focus: {value:new T.Vector2(.5,.45)},
  };
  private readonly finish = screenPass(new T.ShaderMaterial({
    uniforms: this.finishUniforms, vertexShader: FULLSCREEN, depthTest: false, depthWrite: false,
    fragmentShader: `
      varying vec2 vUv;
      uniform sampler2D sceneColor;
      uniform sampler2D lightSpill;
      uniform vec2 texel;
      uniform vec2 focus;
      void main() {
        vec2 rel = vUv - focus;
        float softness = smoothstep(.31,.73,length(rel*vec2(.94,.91)));
        vec2 b = texel*(.72+3.1*softness);
        vec3 center = texture2D(sceneColor,vUv).rgb;
        vec3 blur = (texture2D(sceneColor,vUv+vec2(b.x,0.)).rgb
          +texture2D(sceneColor,vUv-vec2(b.x,0.)).rgb+texture2D(sceneColor,vUv+vec2(0.,b.y)).rgb
          +texture2D(sceneColor,vUv-vec2(0.,b.y)).rgb)*.25;
        vec2 glow = texel*6.5;
        vec3 spill = texture2D(lightSpill,vUv).rgb*.36
          + .16*(texture2D(lightSpill,vUv+vec2(glow.x,glow.y)).rgb
                +texture2D(lightSpill,vUv+vec2(-glow.x,glow.y)).rgb
                +texture2D(lightSpill,vUv+vec2(glow.x,-glow.y)).rgb
                +texture2D(lightSpill,vUv-vec2(glow.x,glow.y)).rgb);
        vec3 lit = mix(center,blur,softness*.40) + spill*.067;
        lit *= 1.0-.09*smoothstep(.40,.79,length(vUv-.5));
        gl_FragColor = vec4(lit,1.0);
        #include <tonemapping_fragment>
        #include <colorspace_fragment>
      }
    `,
  }));
  private readonly screen = new T.Camera();
  private readonly projected = new T.Vector3();
  private readonly previousClear = new T.Color();
  private readonly baseShallow = new T.Color("#49a9c5");
  private readonly baseDeep = new T.Color("#246f98");
  private readonly baseSky = new T.Color("#9ec8dc");
  private nextStamp = 0;
  private time = 0;
  private frameNumber = 0;
  private refreshMirror = true;

  constructor(
    private readonly renderer:T.WebGLRenderer,
    private readonly bed:T.Scene,
    scene:T.Scene,
  ) {
    this.frameTarget = new T.WebGLRenderTarget(1,1,{type:T.HalfFloatType,samples:2});
    this.bloomUniforms.source.value = this.frameTarget.texture;
    this.finishUniforms.sceneColor.value = this.frameTarget.texture;
    const bathymetry = createBathymetry();
    this.wave = new WaveField(renderer,bathymetry);
    this.uniforms = {
      uHeight:{value:this.wave.texture}, uBed:{value:this.bedTarget.texture},
      uDepth:{value:this.bedTarget.depthTexture}, uBathymetry:{value:bathymetry}, uTexel:{value:this.wave.texel},
      uNearFar:{value:new T.Vector2(.15,100)}, uTime:{value:0}, uWaves:{value:1},
      uBoat:{value:new T.Vector4()}, uWakeBound:{value:new T.Vector4()},
      uHullFromWorld:{value:new T.Matrix4()},
      uLight:{value:new T.Vector3(...SUN_OFFSET).normalize()},
      uTrail:{value:this.trail}, uTrailCount:{value:0},
      uRingBound:{value:new T.Vector4()}, uRings:{value:this.rings}, uRingCount:{value:0},
      uBoatSpeed:{value:0}, uAspect:{value:1},
      shallow:{value:new T.Color("#49a9c5")}, deep:{value:new T.Color("#246f98")}, sky:{value:new T.Color("#9ec8dc")},
    };
    const surface = new Reflector(new T.PlaneGeometry(142,142,170,170),{
      multisample:0, clipBias:.0015, textureWidth:1, textureHeight:1,
      shader:{
        name:"Reedlight water", vertexShader:SURFACE_VERTEX, fragmentShader:SURFACE_FRAGMENT,
        uniforms:{color:{value:new T.Color()},tDiffuse:{value:null},textureMatrix:{value:new T.Matrix4()}},
      },
    });
    Object.assign((surface.material as T.ShaderMaterial).uniforms,this.uniforms);
    const drawMirror = surface.onBeforeRender.bind(surface);
    surface.onBeforeRender = (...args) => {
      if (!this.refreshMirror) return;
      this.refreshMirror = false;
      const background = scene.background;
      const alpha = renderer.getClearAlpha();
      renderer.getClearColor(this.previousClear);
      // An empty mirror texel lets the sky color follow the local wave normal.
      scene.background = null;
      renderer.setClearColor(0,0);
      try {
        drawMirror(...args);
      } finally {
        scene.background = background;
        renderer.setClearColor(this.previousClear,alpha);
      }
    };
    surface.rotation.x = -Math.PI/2;
    surface.position.set(WATER_CENTER.x,WATER_LEVEL,WATER_CENTER.z);
    surface.name = "River surface";
    this.surface = surface;
    scene.add(surface);
  }

  reset(): void {
    this.wave.reset();
    this.stamps.length = 0;
    this.impacts.length = 0;
    this.nextStamp = 0;
    this.time = 0;
    this.refreshMirror = true;
  }

  setArtRecipePalette(recipe: BoundArtRecipe | null): void {
    if (!recipe) {
      this.uniforms.shallow.value.copy(this.baseShallow);
      this.uniforms.deep.value.copy(this.baseDeep);
      this.uniforms.sky.value.copy(this.baseSky);
      this.refreshMirror = true;
      return;
    }
    const isNoir = recipe.family === "atmospheric-twilight-noir";
    this.uniforms.shallow.value
      .copy(this.baseShallow)
      .lerp(new T.Color(isNoir ? recipe.palette.skyHorizon : recipe.palette.skyHorizon), isNoir ? 0.58 : 0.36);
    this.uniforms.deep.value
      .copy(this.baseDeep)
      .lerp(new T.Color(isNoir ? recipe.palette.skyZenith : recipe.palette.shadowTint), isNoir ? 0.62 : 0.38);
    this.uniforms.sky.value
      .copy(this.baseSky)
      .lerp(new T.Color(recipe.palette.skyZenith), isNoir ? 0.68 : 0.48);
    this.refreshMirror = true;
  }

  disturb(x:number,z:number,strength:number,radius:number,visibleRing=false):void {
    if (!inWater(x,z)) return;
    this.wave.add(x,z,strength,radius);
    if (visibleRing) {
      this.impacts.unshift({x,z,t:this.time,strength:Math.min(1,strength*2.3)});
      if (this.impacts.length > RING_COUNT) this.impacts.pop();
    }
  }

  resize(width:number,height:number,ratio:number):void {
    const w = Math.max(1,Math.round(width*ratio)), h = Math.max(1,Math.round(height*ratio));
    const bedScale = .79;
    this.bedTarget.setSize(Math.max(1,Math.round(w*bedScale)),Math.max(1,Math.round(h*bedScale)));
    this.frameTarget.setSize(w,h);
    const mirrorScale = Math.min(.49,920/Math.max(w,h));
    this.surface.getRenderTarget().setSize(Math.max(1,Math.round(w*mirrorScale)),Math.max(1,Math.round(h*mirrorScale)));
    this.bloomTarget.setSize(Math.max(1,Math.round(w*.25)),Math.max(1,Math.round(h*.25)));
    this.bloomUniforms.stepUV.value.set(3.2/w,3.2/h);
    this.finishUniforms.texel.value.set(1/w,1/h);
    this.refreshMirror = true;
  }

  dispose(): void {
    this.wave.dispose();
    this.bedTarget.depthTexture?.dispose();
    this.bedTarget.dispose();
    this.frameTarget.dispose();
    this.bloomTarget.dispose();
    this.surface.getRenderTarget().dispose();
    this.surface.dispose();
  }

  private setTrail(pose:Pose,seconds:number,advancing:boolean):void {
    if (advancing && Math.abs(pose.speed) > .55 && seconds >= this.nextStamp) {
      const origin = pose.speed >= 0 ? 1.34 : -1.59;
      this.stamps.unshift({x:pose.x+Math.sin(pose.yaw)*origin,
        z:pose.z+Math.cos(pose.yaw)*origin,t:seconds,speed:Math.abs(pose.speed)});
      if (this.stamps.length > WAKE_POINTS) this.stamps.pop();
      this.nextStamp = seconds + .095;
    }
    while (this.stamps.length && seconds-this.stamps.at(-1)!.t > 3.1) this.stamps.pop();
    const bounds = this.uniforms.uWakeBound.value.set(Infinity,Infinity,-Infinity,-Infinity);
    this.stamps.forEach(({x,z,t,speed},index)=>{
      this.trail[index]!.set(x,z,seconds-t,speed);
      bounds.set(Math.min(bounds.x,x-2.9),Math.min(bounds.y,z-2.9),Math.max(bounds.z,x+2.9),Math.max(bounds.w,z+2.9));
    });
    if (this.stamps.length < 2) bounds.set(1,1,-1,-1);
    this.uniforms.uTrailCount.value = this.stamps.length;
  }

  private setRings(seconds:number):void {
    while (this.impacts.length && seconds-this.impacts.at(-1)!.t > 1.72) this.impacts.pop();
    const bounds = this.uniforms.uRingBound.value.set(Infinity,Infinity,-Infinity,-Infinity);
    this.impacts.forEach(({x,z,t,strength},index)=>{
      const age = seconds-t;
      const radius = .28+age*1.47;
      this.rings[index]!.set(x,z,age,strength);
      bounds.set(Math.min(bounds.x,x-radius),Math.min(bounds.y,z-radius),Math.max(bounds.z,x+radius),Math.max(bounds.w,z+radius));
    });
    if (this.impacts.length === 0) bounds.set(1,1,-1,-1);
    this.uniforms.uRingCount.value = this.impacts.length;
  }

  render(scene:T.Scene,camera:T.PerspectiveCamera,pose:Pose,hull:T.Matrix4,seconds:number,dt:number,waveStrength:number,focusHeight:number):void {
    this.time = seconds;
    this.setTrail(pose,seconds,dt > 0);
    this.setRings(seconds);
    this.wave.advance(dt);
    this.uniforms.uHeight.value = this.wave.texture;
    this.uniforms.uTime.value = seconds;
    this.uniforms.uWaves.value = waveStrength;
    this.uniforms.uAspect.value = camera.aspect;
    this.uniforms.uBoatSpeed.value = pose.speed;
    this.uniforms.uNearFar.value.set(camera.near,camera.far);
    this.uniforms.uBoat.value.set(pose.x,pose.z,Math.cos(pose.yaw),Math.sin(pose.yaw));
    this.uniforms.uHullFromWorld.value.copy(hull).invert();
    this.projected.set(pose.x,focusHeight,pose.z).project(camera);
    this.finishUniforms.focus.value.set(clamp(.5+.5*this.projected.x,.1,.9),clamp(.5+.5*this.projected.y,.14,.82));
    this.renderer.setRenderTarget(this.bedTarget);
    this.renderer.render(this.bed,camera);
    if (dt > 0 && this.frameNumber++ % 2 === 0) this.refreshMirror = true;
    this.renderer.setRenderTarget(this.frameTarget);
    this.renderer.render(scene,camera);
    this.renderer.setRenderTarget(this.bloomTarget);
    this.renderer.render(this.bloom,this.screen);
    this.renderer.setRenderTarget(null);
    this.renderer.render(this.finish,this.screen);
  }
}
