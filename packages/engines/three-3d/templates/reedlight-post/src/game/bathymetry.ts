import * as T from "three";
import { WATER_CENTER, WATER_LEVEL, WATER_LIMITS } from "./river.ts";
import { bedSurfaceAt } from "./state.ts";

export const FIELD_SIZE = WATER_LIMITS.maxZ - WATER_LIMITS.minZ + 12;
export const FIELD_ORIGIN = `vec2(${WATER_CENTER.x.toFixed(1)}, ${WATER_CENTER.z.toFixed(1)})`;
export const FIELD_UV = `vec2 fieldUV(vec2 p) { return (p - ${FIELD_ORIGIN}) / ${FIELD_SIZE.toFixed(1)} + .5; }`;

// Signed depth for the fixed riverbed. Moving fish and reeds only affect the refraction pass.
export function createBathymetry(): T.DataTexture {
  const size = 384;
  const depths = new Uint16Array(size * size);
  for (let row = 0; row < size; row++) {
    const z = WATER_CENTER.z + ((row + .5) / size - .5) * FIELD_SIZE;
    for (let column = 0; column < size; column++) {
      const x = WATER_CENTER.x + ((column + .5) / size - .5) * FIELD_SIZE;
      depths[row*size+column]=T.DataUtils.toHalfFloat(WATER_LEVEL-bedSurfaceAt(x,z));
    }
  }
  const texture = new T.DataTexture(depths,size,size,T.RedFormat,T.HalfFloatType);
  texture.minFilter = texture.magFilter = T.LinearFilter;
  texture.name = "Signed riverbed depth";
  texture.needsUpdate = true;
  return texture;
}
