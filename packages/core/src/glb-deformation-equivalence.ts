import type { Accessor, Document, Node, Primitive } from "@gltf-transform/core";

export interface RiggedGlbEquivalenceOptions {
  readonly matrixTolerance?: number;
  readonly attributeTolerance?: number;
  readonly animationTolerance?: number;
  /** Draco can change vertex and triangle order and quantize base attributes. */
  readonly dracoCompressed?: boolean;
}

export interface RiggedGlbEquivalenceResult {
  readonly equivalent: boolean;
  readonly reasons: readonly string[];
  readonly summary: {
    readonly skinCount: number;
    readonly totalJoints: number;
    readonly animationCount: number;
    readonly channelCount: number;
    readonly morphTargetCount: number;
    readonly maxIbmError: number;
    readonly maxWeightSumError: number;
    readonly maxVertexPositionError: number;
    readonly maxAnimationValueError: number;
  };
}

const SKIN_ATTRIBUTE = /^(?:JOINTS|WEIGHTS)_\d+$/;
const exactWeightTolerance = 1e-3;

/** Check every primitive against the smallest palette of the skins that can use it. */
export function validatePrimitiveSkinning(primitive: Primitive, jointCount: number, count: number): number {
  const semantics = primitive.listSemantics().filter((name) => /^(?:JOINTS|WEIGHTS)_/.test(name));
  if (!semantics.length && !jointCount) return 0;
  if (!jointCount) throw new Error("Malformed GLB: mesh primitive has JOINTS/WEIGHTS attributes unbound to any skin");
  if (semantics.some((name) => !SKIN_ATTRIBUTE.test(name))) throw new Error("Malformed GLB: invalid skin attribute set name");
  for (const name of semantics) {
    const [kind, index] = name.split("_");
    const pair = `${kind === "JOINTS" ? "WEIGHTS" : "JOINTS"}_${index}`;
    if (!primitive.getAttribute(pair)) throw new Error(`Malformed GLB: ${name} has no paired ${pair} attribute`);
  }
  const sets = semantics.filter((name) => name.startsWith("JOINTS_")).sort((a, b) => Number(a.slice(7)) - Number(b.slice(7)));
  if (!sets.length || sets.some((name, i) => name !== `JOINTS_${i}`)) {
    throw new Error("Malformed GLB: skinned primitive requires consecutive JOINTS_0/WEIGHTS_0 sets");
  }
  const pairs = sets.map((name, i) => {
    const joints = primitive.getAttribute(name)!;
    const weights = primitive.getAttribute(`WEIGHTS_${i}`)!;
    if (joints.getType() !== "VEC4" || weights.getType() !== "VEC4" ||
        joints.getCount() !== count || weights.getCount() !== count ||
        ![5121, 5123].includes(joints.getComponentType()) || joints.getNormalized() ||
        !(weights.getComponentType() === 5126 ? !weights.getNormalized()
          : [5121, 5123].includes(weights.getComponentType()) && weights.getNormalized())) {
      throw new Error(`Malformed GLB: invalid ${name}/WEIGHTS_${i} accessor type or alignment`);
    }
    return { joints, weights };
  });
  const exactIntegerWeights = pairs.every(({ weights }) => weights.getComponentType() !== 5126);
  const j = [0, 0, 0, 0];
  const w = [0, 0, 0, 0];
  const influenced = new Set<number>();
  let maxError = 0;
  for (let v = 0; v < count; v++) {
    let sum = 0;
    influenced.clear();
    for (const { joints, weights } of pairs) {
      joints.getElement(v, j);
      weights.getElement(v, w);
      for (let i = 0; i < 4; i++) {
        const joint = j[i]!;
        const weight = w[i]!;
        if (!Number.isInteger(joint) || joint < 0 || joint >= jointCount) {
          throw new Error("Malformed GLB: skin joint index out of bounds");
        }
        if (!Number.isFinite(weight) || weight < 0 || weight > 1 || (weight > 0 && influenced.has(joint))) {
          throw new Error("Malformed GLB: invalid or repeated skin joint weight");
        }
        if (weight > 0) influenced.add(joint);
        sum += weight;
      }
    }
    const error = Math.abs(sum - 1);
    if (error > (exactIntegerWeights ? 1e-7 : exactWeightTolerance)) {
      throw new Error("Malformed GLB: vertex skin weights are not normalized");
    }
    maxError = Math.max(maxError, error);
  }
  return maxError;
}

function errorBetween(a: ArrayLike<number>, b: ArrayLike<number>, sign = 1): number {
  if (a.length !== b.length) return Infinity;
  let error = 0;
  for (let i = 0; i < a.length; i++) {
    const diff = Math.abs(a[i]! - sign * b[i]!);
    if (!Number.isFinite(diff)) return Infinity;
    error = Math.max(error, diff);
  }
  return error;
}

function compatibleAccessorFormat(a: Accessor, b: Accessor): boolean {
  return a.getType() === b.getType() &&
    a.getComponentType() === b.getComponentType() && a.getNormalized() === b.getNormalized() &&
    !!a.getArray() && !!b.getArray();
}

function compatibleAccessors(a: Accessor, b: Accessor): boolean {
  return a.getCount() === b.getCount() && compatibleAccessorFormat(a, b);
}

function indexProperties<T>(items: readonly T[]): ReadonlyMap<T, number> {
  return new Map(items.map((item, index) => [item, index]));
}

function jointPalettes(nodes: readonly Node[]) {
  const counts = new Map<NonNullable<ReturnType<Node["getMesh"]>>, number>();
  for (const node of nodes) {
    const mesh = node.getMesh();
    const skin = node.getSkin();
    if (mesh && skin) counts.set(mesh, Math.min(counts.get(mesh) ?? Infinity, skin.listJoints().length));
  }
  return counts;
}

function triangleKey(a: number, b: number, c: number): string {
  // Permit cyclic rotation of a face while retaining winding and multiplicity.
  if (b < a && b <= c) return `${b},${c},${a}`;
  if (c < a && c <= b) return `${c},${a},${b}`;
  return `${a},${b},${c}`;
}

function matchingTopology(
  source: Primitive,
  derived: Primitive,
  sourceCount: number,
  derivedCount: number,
  remap?: Int32Array,
  sourceToDerived?: Int32Array,
): boolean {
  const ai = source.getIndices();
  const bi = derived.getIndices();
  const length = ai?.getCount() ?? sourceCount;
  if (length !== (bi?.getCount() ?? derivedCount)) return false;
  const a = (i: number) => {
    const raw = ai?.getScalar(i) ?? i;
    return sourceToDerived ? (sourceToDerived[raw] ?? -1) : raw;
  };
  const b = (i: number) => {
    const mapped = bi?.getScalar(i) ?? i;
    return remap ? (remap[mapped] ?? -1) : mapped;
  };
  if (!remap && !sourceToDerived || source.getMode() !== 4) {
    for (let i = 0; i < length; i++) if (a(i) !== b(i)) return false;
    return true;
  }
  const faces = new Map<string, number>();
  for (let i = 0; i < length; i += 3) {
    const key = triangleKey(a(i), a(i + 1), a(i + 2));
    faces.set(key, (faces.get(key) ?? 0) + 1);
  }
  for (let i = 0; i < length; i += 3) {
    const key = triangleKey(b(i), b(i + 1), b(i + 2));
    const remaining = faces.get(key);
    if (!remaining) return false;
    if (remaining === 1) faces.delete(key);
    else faces.set(key, remaining - 1);
  }
  return faces.size === 0;
}

function comparePrimitive(source: Primitive, derived: Primitive, draco: boolean, tolerance: number): {
  reason?: string;
  positionError: number;
} {
  const fail = (reason: string) => ({ reason, positionError });
  let positionError = 0;
  const aPos = source.getAttribute("POSITION");
  const bPos = derived.getAttribute("POSITION");
  const aTargets = source.listTargets();
  const bTargets = derived.listTargets();
  if (source.getMode() !== derived.getMode()) return fail("primitive mode changed");
  if (aTargets.length !== bTargets.length) return fail("morph target count changed");
  if (aTargets.some((target, i) => target.getName() !== bTargets[i]!.getName())) return fail("morph target names changed");
  const allowDracoDedup = draco && aTargets.length === 0 && source.getMode() === 4 &&
    !!aPos && !!bPos && compatibleAccessorFormat(aPos, bPos) && bPos.getCount() > 0 && bPos.getCount() < aPos.getCount();
  if (!aPos || !bPos || (!allowDracoDedup && !compatibleAccessors(aPos, bPos))) return fail("POSITION layout changed");
  const aCount = aPos.getCount();
  const bCount = bPos.getCount();
  const min = draco ? aPos.getMin([0, 0, 0]) : [];
  const positionTolerance = draco
    ? Math.max(1e-6, Math.hypot(...aPos.getMax([0, 0, 0]).map((value, i) => value - min[i]!)) * 2e-4)
    : tolerance;

  const attrs: { a: Accessor; b: Accessor; epsilon: number; av: number[]; bv: number[] }[] = [];
  const inputAttributes = [source, ...aTargets];
  const outputAttributes = [derived, ...bTargets];
  for (const [i, input] of inputAttributes.entries()) {
    const output = outputAttributes[i]!;
    const semantics = input.listSemantics();
    if (semantics.length !== output.listSemantics().length) return fail("attribute set changed");
    for (const semantic of semantics) {
      if (i === 0 && semantic === "POSITION") continue;
      const a = input.getAttribute(semantic)!;
      const b = output.getAttribute(semantic);
      const okLayout = allowDracoDedup
        ? (!!b && compatibleAccessorFormat(a, b) && a.getCount() === aCount && b.getCount() === bCount)
        : (!!b && compatibleAccessors(a, b));
      if (!okLayout) return fail(`${semantic} attribute layout changed`);
      let epsilon = tolerance;
      if (semantic.startsWith("JOINTS_")) epsilon = 0;
      else if (i > 0) epsilon = Math.min(tolerance, 1e-4);
      else if (draco) epsilon = semantic === "NORMAL" ? 0.008 : Math.min(tolerance, 0.002);
      attrs.push({ a, b: b!, epsilon, av: [], bv: [] });
    }
  }

  const attrsMatchScore = (aIndex: number, bIndex: number): number => {
    let total = 0;
    for (const { a, b, epsilon, av, bv } of attrs) {
      const diff = errorBetween(a.getElement(aIndex, av), b.getElement(bIndex, bv));
      if (diff > epsilon) return Infinity;
      if (epsilon > 0) total += diff / epsilon;
    }
    return total;
  };
  const av = [0, 0, 0];
  const bv = [0, 0, 0];

  if (allowDracoDedup) {
    // Draco merged bit/quantization-identical vertices (no morph targets).
    // Prove every source vertex maps to a matching derived vertex (exact JOINTS_0, within tolerance on all attrs)
    // and that every directed/cyclic triangle matches 1-to-1 in topology & winding!
    const derivedBuckets = new Map<string, number[]>();
    for (let i = 0; i < bCount; i++) {
      bPos.getElement(i, bv);
      const key = bv.map((value) => Math.floor(value / positionTolerance)).join(",");
      const bucket = derivedBuckets.get(key);
      if (bucket) bucket.push(i);
      else derivedBuckets.set(key, [i]);
    }
    const sourceToDerived = new Int32Array(aCount);
    const derivedUsed = new Uint8Array(bCount);
    for (let j = 0; j < aCount; j++) {
      aPos.getElement(j, av);
      const [x, y, z] = av.map((value) => Math.floor(value / positionTolerance)) as [number, number, number];
      let best = -1;
      let bestUsed = 1;
      let bestScore = Infinity;
      let distance = Infinity;
      for (let dx = -1; dx <= 1; dx++) for (let dy = -1; dy <= 1; dy++) for (let dz = -1; dz <= 1; dz++) {
        const candidates = derivedBuckets.get(`${x + dx},${y + dy},${z + dz}`);
        if (!candidates) continue;
        if (candidates.length > 64) return fail("Draco vertex correspondence is ambiguous");
        for (const i of candidates) {
          bPos.getElement(i, bv);
          const error = Math.hypot(av[0]! - bv[0]!, av[1]! - bv[1]!, av[2]! - bv[2]!);
          if (error > positionTolerance) continue;
          const used = derivedUsed[i]!;
          if (used > bestUsed) continue;
          const attrScore = attrsMatchScore(j, i);
          if (!Number.isFinite(attrScore)) continue;
          const score = error / positionTolerance + attrScore;
          if (used < bestUsed || score < bestScore) {
            best = i;
            bestUsed = used;
            bestScore = score;
            distance = error;
          }
        }
      }
      if (best < 0) return fail(`Draco source vertex ${j} lost position or skin correspondence`);
      sourceToDerived[j] = best;
      derivedUsed[best] = 1;
      positionError = Math.max(positionError, distance);
    }
    for (let i = 0; i < bCount; i++) {
      if (!derivedUsed[i]) return fail(`Draco introduced unmapped derived vertex ${i}`);
    }
    return matchingTopology(source, derived, aCount, bCount, undefined, sourceToDerived)
      ? { positionError }
      : fail("primitive topology or winding changed");
  }

  const remap = draco ? new Int32Array(bCount) : undefined;
  const claimed = draco ? new Uint8Array(aCount) : undefined;
  const buckets = new Map<string, number[]>();
  if (remap) {
    for (let i = 0; i < aCount; i++) {
      aPos.getElement(i, av);
      const key = av.map((value) => Math.floor(value / positionTolerance)).join(",");
      const bucket = buckets.get(key);
      if (bucket) bucket.push(i);
      else buckets.set(key, [i]);
    }
  }
  for (let i = 0; i < bCount; i++) {
    bPos.getElement(i, bv);
    let distance = Infinity;
    if (remap && claimed) {
      const [x, y, z] = bv.map((value) => Math.floor(value / positionTolerance)) as [number, number, number];
      let best = -1;
      let bestScore = Infinity;
      for (let dx = -1; dx <= 1; dx++) for (let dy = -1; dy <= 1; dy++) for (let dz = -1; dz <= 1; dz++) {
        const candidates = buckets.get(`${x + dx},${y + dy},${z + dz}`);
        if (!candidates) continue;
        // A very dense or ambiguous bucket falls back to the verified uncompressed representation.
        if (candidates.length > 64) return fail("Draco vertex correspondence is ambiguous");
        for (const j of candidates) {
          if (claimed[j]) continue;
          aPos.getElement(j, av);
          const error = Math.hypot(av[0]! - bv[0]!, av[1]! - bv[1]!, av[2]! - bv[2]!);
          if (error > positionTolerance) continue;
          const attrScore = attrsMatchScore(j, i);
          if (!Number.isFinite(attrScore)) continue;
          const score = error / positionTolerance + attrScore;
          if (score < bestScore) {
            best = j;
            bestScore = score;
            distance = error;
          }
        }
      }
      if (best < 0) return fail(`Draco vertex ${i} lost position, skin or morph correspondence`);
      remap[i] = best;
      claimed[best] = 1;
    } else {
      distance = errorBetween(aPos.getElement(i, av), bv);
      if (distance > positionTolerance || !Number.isFinite(attrsMatchScore(i, i))) {
        return fail(`vertex ${i} position, skin or morph attributes changed`);
      }
    }
    positionError = Math.max(positionError, distance);
  }
  return matchingTopology(source, derived, aCount, bCount, remap) ? { positionError } : fail("primitive topology or winding changed");
}

/** The two documents must have the same intentional scene transforms before comparing serialized geometry. */
export function verifyRiggedGlbEquivalence(
  sourceDoc: Document,
  derivedDoc: Document,
  options: RiggedGlbEquivalenceOptions = {},
): RiggedGlbEquivalenceResult {
  const matrixTolerance = options.matrixTolerance ?? 1e-4;
  const draco = options.dracoCompressed === true;
  const attrTolerance = options.attributeTolerance ?? (draco ? 0.002 : 1e-4);
  const animTolerance = options.animationTolerance ?? 1e-4;
  const source = sourceDoc.getRoot();
  const derived = derivedDoc.getRoot();
  const aNodes = source.listNodes();
  const bNodes = derived.listNodes();
  const ai = indexProperties(aNodes);
  const bi = indexProperties(bNodes);
  const aMeshes = source.listMeshes();
  const bMeshes = derived.listMeshes();
  const aMeshIds = indexProperties(aMeshes);
  const bMeshIds = indexProperties(bMeshes);
  const aMaterials = indexProperties(source.listMaterials());
  const bMaterials = indexProperties(derived.listMaterials());
  const aScenes = source.listScenes();
  const bScenes = derived.listScenes();
  const aSkins = source.listSkins();
  const bSkins = derived.listSkins();
  const aSkinIds = indexProperties(aSkins);
  const bSkinIds = indexProperties(bSkins);
  const aClips = source.listAnimations();
  const bClips = derived.listAnimations();
  const reasons: string[] = [];
  const addReason = (message: string) => { if (reasons.length < 20) reasons.push(message); };
  const summary = {
    skinCount: aSkins.length,
    totalJoints: aSkins.reduce((total, skin) => total + skin.listJoints().length, 0),
    animationCount: aClips.length,
    channelCount: aClips.reduce((total, clip) => total + clip.listChannels().length, 0),
    morphTargetCount: 0,
    maxIbmError: 0,
    maxWeightSumError: 0,
    maxVertexPositionError: 0,
    maxAnimationValueError: 0,
  };

  if (aScenes.length !== bScenes.length || aScenes.indexOf(source.getDefaultScene()!) !== bScenes.indexOf(derived.getDefaultScene()!) ||
      aScenes.some((scene, i) => errorBetween(scene.listChildren().map((node) => ai.get(node)!),
        bScenes[i]!.listChildren().map((node) => bi.get(node)!)) !== 0)) addReason("Scene root bindings changed");
  if (aNodes.length !== bNodes.length) addReason("Node count changed");
  for (const [index, a] of aNodes.entries()) {
    const b = bNodes[index];
    if (!b || a.getName() !== b.getName() || ai.get(a.getParentNode()!) !== bi.get(b.getParentNode()!) ||
        errorBetween(a.getMatrix(), b.getMatrix()) > matrixTolerance) addReason(`Node[${index}] name, hierarchy or rest transform changed`);
    if (!b) continue;
    if (aMeshIds.get(a.getMesh()!) !== bMeshIds.get(b.getMesh()!) ||
        aSkinIds.get(a.getSkin()!) !== bSkinIds.get(b.getSkin()!)) addReason(`Node[${index}] mesh or skin attachment changed`);
    if (errorBetween(a.getWeights(), b.getWeights()) > matrixTolerance) addReason(`Node[${index}] default morph weights changed`);
  }

  if (aSkins.length !== bSkins.length) addReason("Skin count changed");
  for (const [index, a] of aSkins.entries()) {
    const b = bSkins[index];
    if (!b) continue;
    const aJoints = a.listJoints();
    const bJoints = b.listJoints();
    if (!aJoints.length || aJoints.length !== bJoints.length || aJoints.some((joint, i) =>
      ai.get(joint) !== bi.get(bJoints[i]!) || joint.getName() !== bJoints[i]!.getName())) {
      addReason(`Skin[${index}] joint name/order mismatch`);
    }
    if (ai.get(a.getSkeleton()!) !== bi.get(b.getSkeleton()!)) addReason(`Skin[${index}] skeleton root changed`);
    const x = a.getInverseBindMatrices();
    const y = b.getInverseBindMatrices();
    if (!x && !y) continue;
    const error = x && y && compatibleAccessors(x, y) && x.getType() === "MAT4" && x.getComponentType() === 5126 &&
      !x.getNormalized() && x.getCount() >= aJoints.length ? errorBetween(x.getArray()!, y.getArray()!) : Infinity;
    summary.maxIbmError = Math.max(summary.maxIbmError, error);
    if (error > matrixTolerance) addReason(`Skin[${index}] inverseBindMatrices changed or are invalid`);
  }

  const aPalettes = jointPalettes(aNodes);
  const bPalettes = jointPalettes(bNodes);
  if (aMeshes.length !== bMeshes.length) addReason("Mesh count changed");
  for (const [mi, a] of aMeshes.entries()) {
    const b = bMeshes[mi];
    if (!b) continue;
    const aPrims = a.listPrimitives();
    const bPrims = b.listPrimitives();
    if (aPrims.length !== bPrims.length) addReason(`Mesh[${mi}] primitive count changed`);
    if (errorBetween(a.getWeights(), b.getWeights()) > matrixTolerance) {
      addReason(`Mesh[${mi}] default morph weights changed`);
    }
    for (const [pi, x] of aPrims.entries()) {
      const y = bPrims[pi];
      if (!y) continue;
      const label = `Mesh[${mi}].primitive[${pi}]`;
      const xTargets = x.listTargets().length;
      summary.morphTargetCount += xTargets;
      try {
        summary.maxWeightSumError = Math.max(summary.maxWeightSumError,
          validatePrimitiveSkinning(x, aPalettes.get(a) ?? 0, x.getAttribute("POSITION")?.getCount() ?? 0),
          validatePrimitiveSkinning(y, bPalettes.get(b) ?? 0, y.getAttribute("POSITION")?.getCount() ?? 0));
      } catch (error) {
        addReason(`${label}: ${(error as Error).message}`);
        continue;
      }
      if (!aPalettes.has(a) && !bPalettes.has(b) && !xTargets && !y.listTargets().length) continue;
      if (aMaterials.get(x.getMaterial()!) !== bMaterials.get(y.getMaterial()!)) addReason(`${label} material binding changed`);
      const result = comparePrimitive(x, y, draco, attrTolerance);
      if (result.reason) addReason(`${label}: ${result.reason}`);
      summary.maxVertexPositionError = Math.max(summary.maxVertexPositionError, result.positionError);
    }
  }

  if (aClips.length !== bClips.length) addReason("Animation clip count changed");
  for (const [index, a] of aClips.entries()) {
    const b = bClips[index];
    if (!b) continue;
    const label = `Animation[${index}]`;
    if (a.getName() !== b.getName()) addReason(`${label} clip name changed`);
    const aChannels = a.listChannels();
    const bChannels = b.listChannels();
    if (aChannels.length !== bChannels.length || !aChannels.length) addReason(`${label} channel count changed or is empty`);
    const keyFor = (channel: typeof aChannels[number], ids: ReadonlyMap<Node, number>) =>
      `${ids.get(channel.getTargetNode()!)}:${channel.getTargetPath()}`;
    const bByKey = new Map(bChannels.map((channel) => [keyFor(channel, bi), channel]));
    for (const x of aChannels) {
      const key = keyFor(x, ai);
      const y = bByKey.get(key);
      bByKey.delete(key);
      if (!y || !x.getTargetNode()) {
        addReason(`${label} channel target ${key} changed or is invalid`);
        continue;
      }
      const xs = x.getSampler();
      const ys = y.getSampler();
      if (xs?.getInterpolation() !== ys?.getInterpolation()) addReason(`${label} interpolation mismatch for ${key}`);
      const cubic = xs?.getInterpolation() === "CUBICSPLINE";
      const xt = xs?.getInput(), yt = ys?.getInput(), xv = xs?.getOutput(), yv = ys?.getOutput();
      const path = x.getTargetPath();
      const valueType = path === "rotation" ? "VEC4" : path === "weights" ? "SCALAR" : "VEC3";
      const morphCount = path === "weights" ? x.getTargetNode()?.getMesh()?.listPrimitives()[0]?.listTargets().length ?? 0 : 1;
      if (!xt || !yt || !xv || !yv || !compatibleAccessors(xt, yt) || !compatibleAccessors(xv, yv) ||
          xt.getType() !== "SCALAR" || xt.getComponentType() !== 5126 || xt.getNormalized() || !xt.getCount() ||
          !path || !["translation", "rotation", "scale", "weights"].includes(path) || xv.getType() !== valueType || !morphCount ||
          xv.getCount() !== xt.getCount() * morphCount * (cubic ? 3 : 1)) {
        addReason(`${label} invalid keyframe layout for ${key}`);
        continue;
      }
      for (let i = 0, lastA = -1, lastB = -1; i < xt.getCount(); i++) {
        const at = xt.getScalar(i);
        const bt = yt.getScalar(i);
        if (!Number.isFinite(at) || !Number.isFinite(bt) || at < 0 || bt < 0 || at <= lastA || bt <= lastB || Math.abs(at - bt) > animTolerance) {
          addReason(`${label} keyframe times changed or are invalid for ${key}`);
          break;
        }
        lastA = at;
        lastB = bt;
      }
      let valueError = 0;
      const av: number[] = [];
      const bv: number[] = [];
      if (path === "rotation" && cubic) {
        // A cubic quaternion curve only survives a common sign flip of all values and tangents.
        valueError = Math.min(errorBetween(xv.getArray()!, yv.getArray()!), errorBetween(xv.getArray()!, yv.getArray()!, -1));
      } else {
        for (let i = 0; i < xv.getCount(); i++) {
          xv.getElement(i, av);
          yv.getElement(i, bv);
          const error = errorBetween(av, bv);
          valueError = Math.max(valueError, path === "rotation" ? Math.min(error, errorBetween(av, bv, -1)) : error);
        }
      }
      summary.maxAnimationValueError = Math.max(summary.maxAnimationValueError, valueError);
      if (valueError > animTolerance) addReason(`${label} keyframe values changed for ${key}`);
    }
  }

  return { equivalent: reasons.length === 0, reasons, summary };
}
