import * as T from "three";
import type { BoundArtRecipe } from "@pressmake/three-runtime/look-spec-adapter";
import {
  createReactiveWater,
  type ReactiveWaterHandle,
  type WaterBounds,
  type WaterStyle,
} from "@pressmake/three-runtime/reactive-water";
import { FIELD_SIZE, createBathymetry } from "./bathymetry.ts";
import { STEP, clamp, type Pose } from "./state.ts";
import { HULL_SECTIONS, SUN_OFFSET, WATER_CENTER, WATER_LEVEL, inWater } from "./river.ts";

export const REEDLIGHT_FIELD_BOUNDS: WaterBounds = [
  WATER_CENTER.x - FIELD_SIZE * 0.5,
  WATER_CENTER.z - FIELD_SIZE * 0.5,
  WATER_CENTER.x + FIELD_SIZE * 0.5,
  WATER_CENTER.z + FIELD_SIZE * 0.5,
];

export const REEDLIGHT_SURFACE_BOUNDS: WaterBounds = [
  WATER_CENTER.x - 71,
  WATER_CENTER.z - 71,
  WATER_CENTER.x + 71,
  WATER_CENTER.z + 71,
];

const HULL_PROFILE = HULL_SECTIONS.map(
  (section) => `vec4(${section.map((value) => value.toFixed(4)).join(",")})`,
).join(",");

export const HULL_WATER_MASK = `
  uniform vec4 uRlBoat;
  uniform mat4 uRlHullFromWorld;
  bool underDeck(vec3 world) {
    const vec4 frames[${HULL_SECTIONS.length}] = vec4[](${HULL_PROFILE});
    vec3 inside = (uRlHullFromWorld*vec4(world,1.)).xyz;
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
  bool waterCutout(vec3 world) {
    vec2 rel = world.xz - uRlBoat.xy;
    return dot(rel, rel) < 4.4 && underDeck(world);
  }
`;

export interface ReedlightBoatUniforms {
  readonly uRlBoat: { value: T.Vector4 };
  readonly uRlHullFromWorld: { value: T.Matrix4 };
  readonly uRlBoatSpeed: { value: number };
  readonly uRlGlow: { value: number };
}

export function createReedlightWaterStyle(): {
  readonly uniforms: ReedlightBoatUniforms;
  readonly style: WaterStyle;
} {
  const uniforms: ReedlightBoatUniforms = {
    uRlBoat: { value: new T.Vector4() },
    uRlHullFromWorld: { value: new T.Matrix4() },
    uRlBoatSpeed: { value: 0 },
    uRlGlow: { value: 1 },
  };
  const style: WaterStyle = {
    uniforms: uniforms as unknown as Readonly<Record<string, T.IUniform>>,
    cutout: HULL_WATER_MASK,
    gpu: {
      declarations: `
        uniform float uRlBoatSpeed;
        vec2 rlBoatLocal(vec2 p) {
          vec2 rel = p - uRlBoat.xy;
          return vec2(rel.x * uRlBoat.z - rel.y * uRlBoat.w, rel.x * uRlBoat.w + rel.y * uRlBoat.z);
        }
      `,
      afterAbsorption: `
        vec2 rlLocal = rlBoatLocal(p);
        vec2 rlSunDrop = normalize(uLight.xz) * min(.44, shelf * .24);
        float rlSoftHullShadow = length((rlLocal + rlSunDrop - vec2(.045, -.12)) / vec2(.91, 1.99));
        color *= .68 + .32 * smoothstep(.58, 1.61, rlSoftHullShadow);
      `,
      bowFoam: `
        vec2 rlBowLocal = rlBoatLocal(p);
        float rlMove = smoothstep(.5, 3.8, abs(uRlBoatSpeed));
        float rlFront = -rlBowLocal.y * sign(uRlBoatSpeed);
        float rlShoulder = abs(rlBowLocal.x);
        float rlBow = uRlBoatSpeed >= 0. ? 1.97 - .88 * rlShoulder * rlShoulder : 1.56 - .22 * rlShoulder * rlShoulder;
        float rlArc = abs(rlFront - rlBow - .046 * (grain - .5));
        bowFoam = (1. - smoothstep(.025, .105, rlArc)) * smoothstep(.27, .58, rlShoulder)
          * (1. - smoothstep(.84, 1.19, rlShoulder)) * smoothstep(.75, 1.51, rlFront) * rlMove;
      `,
    },
    software: {
      declarations: `
        uniform float uRlBoatSpeed;
        uniform float uRlGlow;
      `,
      beforeRings: `
        color += vec3(.039, .038, .024) * uRlGlow * glint * (1.0 - smoothstep(.12, 1.65, depth));
        vec2 rlRel = p - uRlBoat.xy;
        if (dot(rlRel, rlRel) < 52.0) {
          vec2 rlLocal = vec2(rlRel.x * uRlBoat.z - rlRel.y * uRlBoat.w, rlRel.x * uRlBoat.w + rlRel.y * uRlBoat.z);
          // Contact shading and a widening stern wake follow the moving skiff.
          color *= .72 + .28 * smoothstep(.53, 1.53, length(rlLocal / vec2(1.05, 2.05)));
          float rlAft = rlLocal.y * sign(uRlBoatSpeed) - 1.3;
          float rlEdge = abs(abs(rlLocal.x) - (.26 + max(rlAft, 0.0) * .39));
          float rlWake = (1.0 - smoothstep(.045, .28, rlEdge))
            * smoothstep(0.0, .42, rlAft) * (1.0 - smoothstep(2.5, 5.9, rlAft))
            * smoothstep(.45, 2.8, abs(uRlBoatSpeed));
          color = mix(color, vec3(.67, .84, .76), rlWake * (.48 + .12 * bands) * min(1.0, uWaves));
        }
      `,
    },
  };
  return { uniforms, style };
}

const FULLSCREEN = `varying vec2 vUv;
void main() { vUv = uv; gl_Position = vec4(position.xy, 0.0, 1.0); }`;

function screenPass(geometry: T.PlaneGeometry, material: T.ShaderMaterial): T.Scene {
  const scene = new T.Scene();
  const quad = new T.Mesh(geometry, material);
  quad.frustumCulled = false;
  scene.add(quad);
  return scene;
}

export class RiverSurface {
  private readonly water: ReactiveWaterHandle;
  private readonly boatUniforms: ReedlightBoatUniforms;
  private frameTarget: T.WebGLRenderTarget | null = null;
  private bloomTarget: T.WebGLRenderTarget | null = null;
  private frameWidth = 1;
  private frameHeight = 1;
  private setupPost = true;
  private readonly screenGeometry = new T.PlaneGeometry(2, 2);
  private readonly bloomUniforms = {
    source: { value: null as T.Texture | null },
    stepUV: { value: new T.Vector2() },
  };
  private readonly bloomMaterial = new T.ShaderMaterial({
    uniforms: this.bloomUniforms,
    vertexShader: FULLSCREEN,
    depthWrite: false,
    depthTest: false,
    toneMapped: false,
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
  });
  private readonly bloom = screenPass(this.screenGeometry, this.bloomMaterial);
  private readonly finishUniforms = {
    sceneColor: { value: null as T.Texture | null },
    lightSpill: { value: null as T.Texture | null },
    texel: { value: new T.Vector2() },
    focus: { value: new T.Vector2(0.5, 0.45) },
  };
  private readonly finishMaterial = new T.ShaderMaterial({
    uniforms: this.finishUniforms,
    vertexShader: FULLSCREEN,
    depthTest: false,
    depthWrite: false,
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
  });
  private readonly finish = screenPass(this.screenGeometry, this.finishMaterial);
  private readonly screen = new T.Camera();
  private readonly projected = new T.Vector3();
  private readonly baseShallow = new T.Color("#49a9c5");
  private readonly baseDeep = new T.Color("#246f98");
  private readonly baseSky = new T.Color("#9ec8dc");
  private readonly workShallow = new T.Color();
  private readonly workDeep = new T.Color();
  private readonly workSky = new T.Color();
  private time = 0;
  private accumulated = 0;
  private waveTick = 0;
  private disposed = false;

  constructor(
    private readonly renderer: T.WebGLRenderer,
    bed: T.Scene,
    scene: T.Scene,
  ) {
    const { uniforms, style } = createReedlightWaterStyle();
    this.boatUniforms = uniforms;
    this.water = createReactiveWater(scene, {
      renderer,
      bounds: REEDLIGHT_FIELD_BOUNDS,
      y: WATER_LEVEL,
      depth: { texture: createBathymetry(384), ownership: "transfer" },
      isWet: inWater,
      surface: {
        bounds: REEDLIGHT_SURFACE_BOUNDS,
        segments: [170, 170],
        clipDry: false,
      },
      wave: {
        resolution: [352, 352],
        heightScale: 0.117,
      },
      // Preserve Reedlight's full hardware profile across desktop & touch viewports.
      tier: "high-desktop",
      optics: {
        bedScene: bed,
        bedScale: 0.79,
        reflection: {
          clipBias: 0.0015,
          scale: 0.49,
          maxSize: 920,
          everyFrames: 2,
          transparentBackground: true,
        },
      },
      palette: {
        shallow: "#49a9c5",
        deep: "#246f98",
        sky: "#9ec8dc",
      },
      sunDirection: SUN_OFFSET,
      style,
      caustics: false,
    });
    renderer.domElement.addEventListener("webglcontextlost", this.invalidatePost);
    renderer.domElement.addEventListener("webglcontextrestored", this.invalidatePost);
  }

  reset(): void {
    this.time = 0;
    this.accumulated = 0;
    this.waveTick = 0;
    this.water.reset();
  }

  setArtRecipePalette(recipe: BoundArtRecipe | null): void {
    if (!recipe) {
      this.water.setPalette({
        shallow: this.baseShallow,
        deep: this.baseDeep,
        sky: this.baseSky,
      });
      return;
    }
    const isNoir = recipe.family === "atmospheric-twilight-noir";
    this.workShallow
      .copy(this.baseShallow)
      .lerp(new T.Color(recipe.palette.skyHorizon), isNoir ? 0.58 : 0.36);
    this.workDeep
      .copy(this.baseDeep)
      .lerp(new T.Color(isNoir ? recipe.palette.skyZenith : recipe.palette.shadowTint), isNoir ? 0.62 : 0.38);
    this.workSky
      .copy(this.baseSky)
      .lerp(new T.Color(recipe.palette.skyZenith), isNoir ? 0.68 : 0.48);
    this.water.setPalette({
      shallow: this.workShallow,
      deep: this.workDeep,
      sky: this.workSky,
    });
  }

  disturb(x: number, z: number, strength: number, radius: number, visibleRing = false): void {
    this.water.addImpulse(x, z, strength, radius, { ring: visibleRing, time: this.time });
  }

  resize(width: number, height: number, ratio: number): void {
    this.water.resize(width, height, ratio);
    const w = Math.max(1, Math.round(width * ratio));
    const h = Math.max(1, Math.round(height * ratio));
    if (w !== this.frameWidth || h !== this.frameHeight) {
      this.frameWidth = w;
      this.frameHeight = h;
      this.invalidatePost();
    }
  }

  private readonly invalidatePost = (): void => {
    this.frameTarget?.dispose();
    this.bloomTarget?.dispose();
    this.frameTarget = this.bloomTarget = null;
    this.bloomUniforms.source.value = this.finishUniforms.sceneColor.value = this.finishUniforms.lightSpill.value = null;
    this.setupPost = true;
  };

  private configurePost(): void {
    const { renderer } = this;
    const gl = renderer.getContext() as WebGL2RenderingContext;
    const prevTarget = renderer.getRenderTarget();
    const face = renderer.getActiveCubeFace();
    const mip = renderer.getActiveMipmapLevel();
    const limit = Math.min(renderer.capabilities.maxTextureSize, gl.getParameter(gl.MAX_RENDERBUFFER_SIZE));
    const scale = Math.min(1, limit / Math.max(this.frameWidth, this.frameHeight));
    const w = Math.max(1, Math.round(this.frameWidth * scale));
    const h = Math.max(1, Math.round(this.frameHeight * scale));
    const samples = Array.from(gl.getInternalformatParameter(gl.RENDERBUFFER, gl.RGBA16F, gl.SAMPLES) ?? []);
    const depthSamples = Array.from(gl.getInternalformatParameter(gl.RENDERBUFFER, gl.DEPTH_COMPONENT24, gl.SAMPLES) ?? []);
    this.setupPost = false;

    const createTarget = (width: number, height: number, depth: boolean, count: number): T.WebGLRenderTarget | null => {
      const target = new T.WebGLRenderTarget(width, height, {
        type: T.HalfFloatType, samples: count, depthBuffer: depth,
      });
      try {
        renderer.setRenderTarget(target);
        if (gl.checkFramebufferStatus(gl.FRAMEBUFFER) === gl.FRAMEBUFFER_COMPLETE) return target;
      } catch {
        // A failed HDR attachment can be bypassed by the direct scene draw.
      }
      target.dispose();
      return null;
    };

    try {
      const canUseMsaa = samples.includes(2) && depthSamples.includes(2);
      this.frameTarget = (canUseMsaa ? createTarget(w, h, true, 2) : null) ?? createTarget(w, h, true, 0);
      if (!this.frameTarget) return;
      this.bloomTarget = createTarget(Math.max(1, Math.round(w * .25)), Math.max(1, Math.round(h * .25)), false, 0);
      if (!this.bloomTarget) {
        this.frameTarget.dispose();
        this.frameTarget = null;
        return;
      }
      this.bloomUniforms.source.value = this.finishUniforms.sceneColor.value = this.frameTarget.texture;
      this.finishUniforms.lightSpill.value = this.bloomTarget.texture;
      this.bloomUniforms.stepUV.value.set(3.2 / w, 3.2 / h);
      this.finishUniforms.texel.value.set(1 / w, 1 / h);
    } finally {
      renderer.setRenderTarget(prevTarget, face, mip);
    }
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.renderer.domElement.removeEventListener("webglcontextlost", this.invalidatePost);
    this.renderer.domElement.removeEventListener("webglcontextrestored", this.invalidatePost);
    this.water.dispose();
    this.invalidatePost();
    this.screenGeometry.dispose();
    this.bloomMaterial.dispose();
    this.finishMaterial.dispose();
  }

  render(
    scene: T.Scene,
    camera: T.PerspectiveCamera,
    pose: Pose,
    hull: T.Matrix4,
    seconds: number,
    dt: number,
    waveStrength: number,
    focusHeight: number,
  ): void {
    this.time = seconds;
    if (dt > 0 && Math.abs(pose.speed) > 0.55) {
      const origin = pose.speed >= 0 ? 1.34 : -1.59;
      this.water.recordWakePoint(
        pose.x + Math.sin(pose.yaw) * origin,
        pose.z + Math.cos(pose.yaw) * origin,
        pose.speed,
        { foamOnly: true, time: seconds },
      );
    }

    // Retain legacy render-time accumulator converted into the shared fixed-step queue.
    this.accumulated = Math.min(this.accumulated + dt, STEP * 3);
    while (this.accumulated >= STEP) {
      this.waveTick += 1;
      this.water.stepFixed(this.waveTick);
      this.accumulated -= STEP;
    }

    this.boatUniforms.uRlBoatSpeed.value = pose.speed;
    this.boatUniforms.uRlBoat.value.set(pose.x, pose.z, Math.cos(pose.yaw), Math.sin(pose.yaw));
    this.boatUniforms.uRlHullFromWorld.value.copy(hull).invert();

    this.projected.set(pose.x, focusHeight, pose.z).project(camera);
    this.finishUniforms.focus.value.set(
      clamp(0.5 + 0.5 * this.projected.x, 0.1, 0.9),
      clamp(0.5 + 0.5 * this.projected.y, 0.14, 0.82),
    );

    this.water.prepare(camera, { time: seconds, waves: waveStrength });

    const backend = this.water.getStatus().backend;
    if (backend === "lost") return;
    if (backend === "software") {
      if (this.frameTarget || this.bloomTarget) this.invalidatePost();
      this.renderer.render(scene, camera);
      return;
    }
    if (this.setupPost) this.configurePost();
    if (!this.frameTarget || !this.bloomTarget) {
      this.renderer.render(scene, camera);
      return;
    }

    const target = this.renderer.getRenderTarget();
    const face = this.renderer.getActiveCubeFace();
    const mip = this.renderer.getActiveMipmapLevel();
    try {
      this.renderer.setRenderTarget(this.frameTarget);
      this.renderer.render(scene, camera);
      this.renderer.setRenderTarget(this.bloomTarget);
      this.renderer.render(this.bloom, this.screen);
    } finally {
      this.renderer.setRenderTarget(target, face, mip);
    }
    this.renderer.render(this.finish, this.screen);
  }
}
