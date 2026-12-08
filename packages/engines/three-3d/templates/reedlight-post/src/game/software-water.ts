import * as T from "three";
import type { BoundArtRecipe } from "@pressmake/three-runtime/look-spec-adapter";
import { createReactiveWater, type ReactiveWaterHandle } from "@pressmake/three-runtime/reactive-water";
import { createBathymetry } from "./bathymetry.ts";
import { SUN_OFFSET, WATER_LEVEL, inWater } from "./river.ts";
import type { Pose } from "./state.ts";
import {
  REEDLIGHT_FIELD_BOUNDS,
  REEDLIGHT_SURFACE_BOUNDS,
  createReedlightWaterStyle,
  type ReedlightBoatUniforms,
} from "./water.ts";

// CPU rasterizers get one scene pass. Sample the same riverbed depth as the
// refractive water and draw ripples and wake directly on the water surface.
export class SoftwareRiverSurface {
  private readonly water: ReactiveWaterHandle;
  private readonly boatUniforms: ReedlightBoatUniforms;
  private readonly baseShallow = new T.Color("#57afad");
  private readonly baseDeep = new T.Color("#246f98");
  private readonly baseSand = new T.Color("#caba8c");
  private readonly workShallow = new T.Color();
  private readonly workDeep = new T.Color();
  private readonly workSand = new T.Color();
  private time = 0;

  constructor(
    private readonly renderer: T.WebGLRenderer,
    scene: T.Scene,
  ) {
    const { uniforms, style } = createReedlightWaterStyle();
    this.boatUniforms = uniforms;
    this.water = createReactiveWater(scene, {
      renderer,
      bounds: REEDLIGHT_FIELD_BOUNDS,
      y: WATER_LEVEL,
      depth: { texture: createBathymetry(128), ownership: "transfer" },
      isWet: inWater,
      surface: {
        bounds: REEDLIGHT_SURFACE_BOUNDS,
        segments: [1, 1],
        clipDry: false,
      },
      tier: "low-capability",
      palette: {
        shallow: "#57afad",
        deep: "#246f98",
        sand: "#caba8c",
      },
      sunDirection: SUN_OFFSET,
      style,
      caustics: false,
    });
  }

  reset(): void {
    this.time = 0;
    this.water.reset();
  }

  setArtRecipePalette(recipe: BoundArtRecipe | null): void {
    if (!recipe) {
      this.water.setPalette({
        shallow: this.baseShallow,
        deep: this.baseDeep,
        sand: this.baseSand,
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
    this.workSand
      .copy(this.baseSand)
      .lerp(new T.Color(recipe.palette.surfaceBase), isNoir ? 0.55 : 0.34);
    this.water.setPalette({
      shallow: this.workShallow,
      deep: this.workDeep,
      sand: this.workSand,
    });
  }

  disturb(x: number, z: number, strength: number, radius: number, visibleRing = false): void {
    this.water.addImpulse(x, z, strength, radius, { ring: visibleRing, time: this.time });
  }

  render(
    scene: T.Scene,
    camera: T.Camera,
    pose: Pose,
    hull: T.Matrix4,
    seconds: number,
    waves: number,
    glow: number,
  ): void {
    this.time = seconds;
    this.boatUniforms.uRlGlow.value = glow;
    this.boatUniforms.uRlBoat.value.set(pose.x, pose.z, Math.cos(pose.yaw), Math.sin(pose.yaw));
    this.boatUniforms.uRlHullFromWorld.value.copy(hull).invert();
    this.boatUniforms.uRlBoatSpeed.value = pose.speed;
    this.water.prepare(camera, { time: seconds, waves });
    this.renderer.render(scene, camera);
  }

  dispose(): void {
    this.water.dispose();
  }
}
