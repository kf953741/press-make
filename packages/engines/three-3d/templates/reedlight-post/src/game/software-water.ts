import * as T from "three";
import type { BoundArtRecipe } from "@pressmake/three-runtime/look-spec-adapter";
import { FIELD_UV, createBathymetry } from "./bathymetry.ts";
import { WATER_CENTER, WATER_LEVEL, inWater } from "./river.ts";
import type { Pose } from "./state.ts";
import { HULL_WATER_MASK } from "./water.ts";

const RIPPLE_COUNT = 4;

// CPU rasterizers get one scene pass. Sample the same riverbed depth as the
// refractive water and draw ripples and wake directly on the water surface.
export class SoftwareRiverSurface {
  private readonly depth = createBathymetry(128);
  private readonly ripples = Array.from({ length: RIPPLE_COUNT }, () => new T.Vector4(0, 0, -10, 0));
  private readonly uniforms = {
    depthMap: { value: this.depth },
    time: { value: 0 },
    waves: { value: 1 },
    glow: { value: 1 },
    boat: { value: new T.Vector4() },
    uHullFromWorld: { value: new T.Matrix4() },
    speed: { value: 0 },
    ripples: { value: this.ripples },
    shallow: { value: new T.Color("#57afad") },
    deep: { value: new T.Color("#246f98") },
    sand: { value: new T.Color("#caba8c") },
  };
  private readonly surface = new T.Mesh(new T.PlaneGeometry(142, 142), new T.ShaderMaterial({
    uniforms: this.uniforms,
    vertexShader: `
      varying vec3 vWorld;
      void main() {
        vec4 world = modelMatrix * vec4(position, 1.0);
        vWorld = world.xyz;
        gl_Position = projectionMatrix * viewMatrix * world;
      }
    `,
    fragmentShader: `
      varying vec3 vWorld;
      uniform sampler2D depthMap;
      uniform float time, waves, glow, speed;
      uniform vec4 boat, ripples[${RIPPLE_COUNT}];
      uniform vec3 shallow, deep, sand;
      ${FIELD_UV}
      ${HULL_WATER_MASK}
      void main() {
        vec2 p = vWorld.xz;
        vec2 rel = p - boat.xy;
        if (dot(rel, rel) < 4.4 && underDeck(vWorld)) discard;
        float depth = texture2D(depthMap, fieldUV(p)).r;
        vec3 color = mix(shallow, deep, smoothstep(.3, 3.0, depth));
        color = mix(color, sand, .69 * (1.0 - smoothstep(.03, .94, depth)));
        float bands = sin(dot(p, vec2(3.0, 1.4)) - time * 1.75)
                    * sin(dot(p, vec2(-1.1, 3.5)) + time * 1.11);
        float glint = smoothstep(.62, .98, bands);
        color += vec3(.045, .08, .07) * (.52 * bands * waves + glint);
        color += vec3(.039, .038, .024) * glow * glint * (1.0 - smoothstep(.12, 1.65, depth));
        if (dot(rel, rel) < 52.0) {
          vec2 local = vec2(rel.x * boat.z - rel.y * boat.w, rel.x * boat.w + rel.y * boat.z);
          // Contact shading and a widening stern wake follow the moving skiff.
          color *= .72 + .28 * smoothstep(.53, 1.53, length(local / vec2(1.05, 2.05)));
          float aft = local.y * sign(speed) - 1.3;
          float edge = abs(abs(local.x) - (.26 + max(aft, 0.0) * .39));
          float wake = (1.0 - smoothstep(.045, .28, edge))
            * smoothstep(0.0, .42, aft) * (1.0 - smoothstep(2.5, 5.9, aft))
            * smoothstep(.45, 2.8, abs(speed));
          color = mix(color, vec3(.67, .84, .76), wake * (.48 + .12 * bands) * min(1.0, waves));
        }
        for (int index = 0; index < ${RIPPLE_COUNT}; ++index) {
          vec4 ripple = ripples[index];
          float age = time - ripple.z;
          vec2 diff = p - ripple.xy;
          if (age < 1.1 && dot(diff, diff) < 3.3) {
            float ring = abs(length(diff) - (.13 + age * 1.38));
            color += vec3(.19, .26, .22) * (1.0 - smoothstep(.012, .07, ring))
              * (1.0 - age / 1.1) * ripple.w;
          }
        }
        gl_FragColor = vec4(color, 1.0);
        #include <tonemapping_fragment>
        #include <colorspace_fragment>
      }
    `,
  }));
  private readonly baseShallow = new T.Color("#57afad");
  private readonly baseDeep = new T.Color("#246f98");
  private readonly baseSand = new T.Color("#caba8c");
  private nextRipple = 0;

  constructor(private readonly renderer: T.WebGLRenderer, scene: T.Scene) {
    this.surface.name = "River surface";
    this.surface.rotation.x = -Math.PI / 2;
    this.surface.position.set(WATER_CENTER.x, WATER_LEVEL, WATER_CENTER.z);
    scene.add(this.surface);
  }

  reset(): void {
    this.uniforms.time.value = 0;
    this.nextRipple = 0;
    for (const ripple of this.ripples) ripple.z = -10;
  }

  setArtRecipePalette(recipe: BoundArtRecipe | null): void {
    if (!recipe) {
      this.uniforms.shallow.value.copy(this.baseShallow);
      this.uniforms.deep.value.copy(this.baseDeep);
      this.uniforms.sand.value.copy(this.baseSand);
      return;
    }
    const isNoir = recipe.family === "atmospheric-twilight-noir";
    this.uniforms.shallow.value
      .copy(this.baseShallow)
      .lerp(new T.Color(recipe.palette.skyHorizon), isNoir ? 0.58 : 0.36);
    this.uniforms.deep.value
      .copy(this.baseDeep)
      .lerp(new T.Color(isNoir ? recipe.palette.skyZenith : recipe.palette.shadowTint), isNoir ? 0.62 : 0.38);
    this.uniforms.sand.value
      .copy(this.baseSand)
      .lerp(new T.Color(recipe.palette.surfaceBase), isNoir ? 0.55 : 0.34);
  }

  disturb(x: number, z: number, strength: number, radius: number, visibleRing = false): void {
    if (!inWater(x, z) || (!visibleRing && strength < .085)) return;
    this.ripples[this.nextRipple]!.set(x, z, this.uniforms.time.value, Math.min(1, strength * (1.5 + radius)));
    this.nextRipple = (this.nextRipple + 1) % RIPPLE_COUNT;
  }

  render(scene: T.Scene, camera: T.Camera, pose: Pose, hull: T.Matrix4, seconds: number, waves: number, glow: number): void {
    this.uniforms.time.value = seconds;
    this.uniforms.waves.value = waves;
    this.uniforms.glow.value = glow;
    this.uniforms.boat.value.set(pose.x, pose.z, Math.cos(pose.yaw), Math.sin(pose.yaw));
    this.uniforms.uHullFromWorld.value.copy(hull).invert();
    this.uniforms.speed.value = pose.speed;
    this.renderer.render(scene, camera);
  }

  dispose(): void {
    this.depth.dispose();
    this.surface.geometry.dispose();
    this.surface.material.dispose();
  }
}
