import * as THREE from "three";

export interface MergeStaticPropEntry {
  readonly geometry: THREE.BufferGeometry;
  /** Optional explicit transform matrix (overrides position/rotation/quaternion/scale when provided). */
  readonly matrix?: THREE.Matrix4;
  readonly position?: readonly [number, number, number] | THREE.Vector3;
  readonly rotation?: readonly [number, number, number] | THREE.Euler;
  readonly quaternion?: THREE.Quaternion;
  readonly scale?: number | readonly [number, number, number] | THREE.Vector3;
  /** Optional per-part RGB vertex color tint (enables varied foliage/stone shades in 1 draw call). */
  readonly color?: THREE.ColorRepresentation;
}

export type StaticPropMergeInput = THREE.BufferGeometry | THREE.Mesh | MergeStaticPropEntry;

export interface MergeStaticPropsOptions {
  /** Optional material; when provided (or when merging `THREE.Mesh` inputs), creates `result.mesh`. */
  readonly material?: THREE.Material;
  /** Optional scene to add the merged `mesh` to automatically. */
  readonly scene?: THREE.Scene | null;
  readonly name?: string;
  readonly castShadow?: boolean;
  readonly receiveShadow?: boolean;
  /** Automatically set `material.vertexColors = true` when merged geometry carries vertex colors (default true). */
  readonly enableVertexColors?: boolean;
  /** Compute vertex normals if missing from any input geometry (default true). */
  readonly computeNormals?: boolean;
  /** Dispose deduplicated source geometries after cloning/merging (default false). */
  readonly disposeInputs?: boolean;
  /** Dispose `material` when `result.dispose()` is called (default false). */
  readonly disposeMaterial?: boolean;
  /** Optional `userData.pressmakeRole` tag applied to the created mesh. */
  readonly role?: string;
}

export interface MergedStaticPropsResult {
  readonly geometry: THREE.BufferGeometry;
  readonly mesh: THREE.Mesh | null;
  readonly mergedCount: number;
  readonly vertexCount: number;
  readonly triangleCount: number;
  readonly hasVertexColors: boolean;
  dispose(): void;
}

function isThreeBufferGeometry(input: StaticPropMergeInput): input is THREE.BufferGeometry {
  return (input as THREE.BufferGeometry).isBufferGeometry === true;
}

function isThreeMesh(input: StaticPropMergeInput): input is THREE.Mesh {
  return (input as THREE.Mesh).isMesh === true;
}

function buildEntryMatrix(entry: MergeStaticPropEntry, out: THREE.Matrix4): THREE.Matrix4 | null {
  if (entry.matrix) {
    return out.copy(entry.matrix);
  }
  const hasPos = entry.position !== undefined;
  const hasRot = entry.rotation !== undefined || entry.quaternion !== undefined;
  const hasScale = entry.scale !== undefined;
  if (!hasPos && !hasRot && !hasScale) return null;

  const pos = new THREE.Vector3();
  if (entry.position) {
    if (Array.isArray(entry.position)) pos.set(entry.position[0], entry.position[1], entry.position[2]);
    else pos.copy(entry.position as THREE.Vector3);
  }
  const quat = new THREE.Quaternion();
  if (entry.quaternion) {
    quat.copy(entry.quaternion);
  } else if (entry.rotation) {
    if (Array.isArray(entry.rotation)) {
      quat.setFromEuler(new THREE.Euler(entry.rotation[0], entry.rotation[1], entry.rotation[2]));
    } else {
      quat.setFromEuler(entry.rotation as THREE.Euler);
    }
  }
  const scale = new THREE.Vector3(1, 1, 1);
  if (typeof entry.scale === "number") {
    scale.setScalar(entry.scale);
  } else if (Array.isArray(entry.scale)) {
    scale.set(entry.scale[0], entry.scale[1], entry.scale[2]);
  } else if (entry.scale) {
    scale.copy(entry.scale as THREE.Vector3);
  }
  return out.compose(pos, quat, scale);
}

/**
 * Merges static environment props (geometries, transformed entries, or meshes) into a single
 * indexed `BufferGeometry` (and optional single-draw-call `THREE.Mesh`), preserving normals, UVs,
 * and optional per-prop vertex colors while preventing `PRIMITIVE_DRESSING_SPAM` and draw-call bloat.
 */
export function mergeStaticProps(
  inputs: readonly StaticPropMergeInput[],
  options: MergeStaticPropsOptions = {},
): MergedStaticPropsResult {
  const computeNormals = options.computeNormals ?? true;
  const parts: Array<{
    readonly geo: THREE.BufferGeometry;
    readonly color: THREE.Color | null;
    readonly flipWinding: boolean;
  }> = [];
  const sourceGeosToDispose = options.disposeInputs ? new Set<THREE.BufferGeometry>() : null;
  let inferredMaterial: THREE.Material | null = null;
  const tmpMatrix = new THREE.Matrix4();

  for (let i = 0; i < inputs.length; i++) {
    const item = inputs[i];
    if (!item) continue;

    let srcGeo: THREE.BufferGeometry | null = null;
    let matrix: THREE.Matrix4 | null = null;
    let tint: THREE.Color | null = null;

    if (isThreeBufferGeometry(item)) {
      srcGeo = item;
    } else if (isThreeMesh(item)) {
      srcGeo = item.geometry;
      item.updateMatrixWorld(true);
      matrix = tmpMatrix.copy(item.matrixWorld);
      if (!inferredMaterial && !Array.isArray(item.material)) {
        inferredMaterial = item.material;
      }
    } else if (item.geometry && item.geometry.isBufferGeometry) {
      srcGeo = item.geometry;
      matrix = buildEntryMatrix(item, tmpMatrix);
      if (item.color !== undefined) {
        tint = new THREE.Color(item.color);
      }
    }

    if (!srcGeo) continue;
    const posAttr = srcGeo.getAttribute("position");
    if (!posAttr || posAttr.count <= 0) continue;

    if (sourceGeosToDispose) sourceGeosToDispose.add(srcGeo);

    const cloned = srcGeo.clone();
    let flipWinding = false;
    if (matrix) {
      flipWinding = matrix.determinant() < 0;
      cloned.applyMatrix4(matrix);
    }
    if (computeNormals && !cloned.getAttribute("normal")) {
      cloned.computeVertexNormals();
    }
    parts.push({ geo: cloned, color: tint, flipWinding });
  }

  const merged = new THREE.BufferGeometry();
  let totalVertices = 0;
  let totalIndices = 0;
  let includeNormals = false;
  let includeUvs = false;
  let includeColors = false;

  for (let i = 0; i < parts.length; i++) {
    const part = parts[i]!;
    const pos = part.geo.getAttribute("position")!;
    totalVertices += pos.count;
    totalIndices += part.geo.index ? part.geo.index.count : pos.count;
    if (part.geo.getAttribute("normal")) includeNormals = true;
    if (part.geo.getAttribute("uv")) includeUvs = true;
    if (part.color !== null || part.geo.getAttribute("color")) includeColors = true;
  }

  if (parts.length > 0 && totalVertices > 0 && totalIndices > 0) {
    const positions = new Float32Array(totalVertices * 3);
    const normals = includeNormals ? new Float32Array(totalVertices * 3) : null;
    const uvs = includeUvs ? new Float32Array(totalVertices * 2) : null;
    const colors = includeColors ? new Float32Array(totalVertices * 3) : null;
    const indices = totalVertices > 65535 ? new Uint32Array(totalIndices) : new Uint16Array(totalIndices);

    let vertexOffset = 0;
    let indexOffset = 0;

    for (let p = 0; p < parts.length; p++) {
      const { geo, color, flipWinding } = parts[p]!;
      const pos = geo.getAttribute("position")!;
      const norm = normals ? geo.getAttribute("normal") : null;
      const uv = uvs ? geo.getAttribute("uv") : null;
      const col = colors ? geo.getAttribute("color") : null;
      const vCount = pos.count;

      if (normals && !norm) {
        geo.computeVertexNormals();
      }
      const resolvedNorm = normals ? geo.getAttribute("normal") : null;

      for (let v = 0; v < vCount; v++) {
        const i3 = (vertexOffset + v) * 3;
        positions[i3] = pos.getX(v);
        positions[i3 + 1] = pos.getY(v);
        positions[i3 + 2] = pos.getZ(v);

        if (normals) {
          if (resolvedNorm) {
            const sign = flipWinding ? -1 : 1;
            normals[i3] = resolvedNorm.getX(v) * sign;
            normals[i3 + 1] = resolvedNorm.getY(v) * sign;
            normals[i3 + 2] = resolvedNorm.getZ(v) * sign;
          } else {
            normals[i3] = 0;
            normals[i3 + 1] = 1;
            normals[i3 + 2] = 0;
          }
        }

        if (uvs) {
          const i2 = (vertexOffset + v) * 2;
          if (uv) {
            uvs[i2] = uv.getX(v);
            uvs[i2 + 1] = uv.getY(v);
          } else {
            uvs[i2] = 0;
            uvs[i2 + 1] = 0;
          }
        }

        if (colors) {
          const baseR = col ? col.getX(v) : 1;
          const baseG = col ? col.getY(v) : 1;
          const baseB = col ? col.getZ(v) : 1;
          colors[i3] = color ? baseR * color.r : baseR;
          colors[i3 + 1] = color ? baseG * color.g : baseG;
          colors[i3 + 2] = color ? baseB * color.b : baseB;
        }
      }

      if (geo.index) {
        const srcIdx = geo.index;
        const iCount = srcIdx.count;
        if (flipWinding) {
          for (let k = 0; k + 2 < iCount; k += 3) {
            indices[indexOffset + k] = srcIdx.getX(k) + vertexOffset;
            indices[indexOffset + k + 1] = srcIdx.getX(k + 2) + vertexOffset;
            indices[indexOffset + k + 2] = srcIdx.getX(k + 1) + vertexOffset;
          }
          for (let k = iCount - (iCount % 3); k < iCount; k++) {
            indices[indexOffset + k] = srcIdx.getX(k) + vertexOffset;
          }
        } else {
          for (let k = 0; k < iCount; k++) {
            indices[indexOffset + k] = srcIdx.getX(k) + vertexOffset;
          }
        }
        indexOffset += iCount;
      } else {
        if (flipWinding) {
          for (let k = 0; k + 2 < vCount; k += 3) {
            indices[indexOffset + k] = vertexOffset + k;
            indices[indexOffset + k + 1] = vertexOffset + k + 2;
            indices[indexOffset + k + 2] = vertexOffset + k + 1;
          }
          for (let k = vCount - (vCount % 3); k < vCount; k++) {
            indices[indexOffset + k] = vertexOffset + k;
          }
        } else {
          for (let k = 0; k < vCount; k++) {
            indices[indexOffset + k] = vertexOffset + k;
          }
        }
        indexOffset += vCount;
      }

      vertexOffset += vCount;
      geo.dispose();
    }

    merged.setAttribute("position", new THREE.BufferAttribute(positions, 3));
    if (normals) merged.setAttribute("normal", new THREE.BufferAttribute(normals, 3));
    if (uvs) merged.setAttribute("uv", new THREE.BufferAttribute(uvs, 2));
    if (colors) merged.setAttribute("color", new THREE.BufferAttribute(colors, 3));
    merged.setIndex(new THREE.BufferAttribute(indices, 1));
    merged.computeBoundingBox();
    merged.computeBoundingSphere();
  } else {
    for (let i = 0; i < parts.length; i++) parts[i]!.geo.dispose();
  }

  if (sourceGeosToDispose) {
    for (const srcGeo of sourceGeosToDispose) {
      srcGeo.dispose();
    }
  }

  const resolvedMaterial = options.material ?? inferredMaterial;
  let mesh: THREE.Mesh | null = null;
  if (resolvedMaterial && parts.length > 0) {
    if (includeColors && options.enableVertexColors !== false && "vertexColors" in resolvedMaterial) {
      const vcMat = resolvedMaterial as THREE.Material & { vertexColors?: boolean };
      if (!vcMat.vertexColors) {
        vcMat.vertexColors = true;
        vcMat.needsUpdate = true;
      }
    }
    mesh = new THREE.Mesh(merged, resolvedMaterial);
    mesh.name = options.name ?? "PressMakeMergedStaticProps";
    mesh.castShadow = options.castShadow ?? true;
    mesh.receiveShadow = options.receiveShadow ?? true;
    if (options.role) {
      mesh.userData.pressmakeRole = options.role;
    }
    if (options.scene) {
      options.scene.add(mesh);
    }
  }

  let disposed = false;
  return {
    geometry: merged,
    mesh,
    mergedCount: parts.length,
    vertexCount: totalVertices,
    triangleCount: Math.floor(totalIndices / 3),
    hasVertexColors: includeColors,
    dispose(): void {
      if (disposed) return;
      disposed = true;
      if (mesh && mesh.parent) {
        mesh.parent.remove(mesh);
      }
      merged.dispose();
      if (options.disposeMaterial && resolvedMaterial) {
        resolvedMaterial.dispose();
      }
    },
  };
}
