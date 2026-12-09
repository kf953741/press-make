import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  Document,
  Accessor,
  GLB_BUFFER,
  Logger,
  NodeIO,
  PropertyType,
  type Material,
  type Mesh,
  type Node as GltfNode,
  type Primitive,
  type Scene,
  type Texture,
  type GLTF,
  type ReaderContext,
} from "@gltf-transform/core";
import {
  ALL_EXTENSIONS,
  EXTTextureWebP,
  KHRDracoMeshCompression,
} from "@gltf-transform/extensions";
import { cloneDocument, draco, prune, simplify, unpartition, weld } from "@gltf-transform/functions";
import { MeshoptDecoder, MeshoptSimplifier } from "meshoptimizer";
import {
  MODEL3D_DRACO_DEFAULT,
  MODEL3D_HERO_POLYCOUNT,
  MODEL3D_STANDARD_POLYCOUNT,
  MODEL3D_TARGET_TEXTURE_SIZE,
  type ActorBudgetTier,
  type Model3dAssetTier,
} from "@pressmake/protocol";
import { MAX_DRACO_OUTPUT_BYTES, MAX_DRACO_TRIANGLES, MAX_DRACO_VERTICES } from "@pressmake/protocol/draco";
import { sha256Hex } from "@pressmake/protocol/node";
import { decodeDracoPrimitive, DRACO_EXTENSION, getDracoDecoderModule, getDracoEncoderModule, inspectGlbBuffer,
  inspectGlbTextures, multiplyGltfMatrices, readGlbDocument, transformGltfCoordinate,
  type GlbInspectionReport } from "./glb.js";
import { MESHOPT_EXTENSIONS } from "./gltf-accessors.js";
import { MAX_IMAGE_PIXELS, probeImageBytes } from "./image-probe.js";
import { validatePrimitiveSkinning, verifyRiggedGlbEquivalence, type RiggedGlbEquivalenceResult } from "./glb-deformation-equivalence.js";

export { verifyRiggedGlbEquivalence, type RiggedGlbEquivalenceOptions, type RiggedGlbEquivalenceResult } from "./glb-deformation-equivalence.js";

const MAX_EXPANDED_GLTF_BYTES = 128 * 1024 * 1024;

export {
  MODEL3D_DRACO_DEFAULT,
  MODEL3D_HERO_POLYCOUNT,
  MODEL3D_STANDARD_POLYCOUNT,
  MODEL3D_TARGET_TEXTURE_SIZE,
  type Model3dAssetTier,
};

export const MODEL3D_MAX_TARGET_POLYCOUNT = 300_000;

export interface Model3dPolycountResolutionContext {
  targetPolycount?: number | null | undefined;
  assetTier?: Model3dAssetTier | null | undefined;
  budgetTier?: ActorBudgetTier | null | undefined;
  slotId?: string | null | undefined;
  slotLabel?: string | null | undefined;
  outputPath?: string | null | undefined;
  prompt?: string | null | undefined;
}

const STRONG_MOB_OR_FODDER_EN_RE =
  /(?:^|[^a-z0-9])(minion|minions|mob|mobs|creep|creeps|grunt|grunts|goblin|goblins|slime|slimes|zombie|zombies|skeleton|skeletons|bandit|bandits|fodder|trash[-_\s]?mob|npc|villager|bystander|pedestrian)(?:$|[^a-z0-9])/i;
const STRONG_MOB_OR_FODDER_CJK_RE = /敌兵|小怪|杂兵|喽啰|小兵|炮灰|路人|村民|普通(?:敌人|怪|NPC)/i;

const ENV_OR_OBSTACLE_EN_RE =
  /(?:^|[^a-z0-9])(prop|props|crate|crates|barrel|barrels|barrier|barriers|barricade|barricades|obstacle|obstacles|cone|cones|wall|walls|pillar|pillars|rock|rocks|tree|trees|bush|house|building|buildings|lamp|bench|sign|fence|bridge|ground|terrain|floor|tile|road|track|skybox|background|backdrop|env|environment|debris|wreck|wrecked|wreckage|ruin|ruins|parked|traffic|decor|decoration|statue)(?:$|[^a-z0-9])/i;
const ENV_OR_OBSTACLE_CJK_RE =
  /路障|障碍物?|护栏|木箱|箱子|木桶|油桶|石头|岩石|树木|树丛|建筑|房屋|墙壁|柱子|路灯|环境|静态道具|道具|场景装饰|摆件|雕像|废墟|残骸|沉船|背景|路边|停放/;

const ENEMY_PREFIX_EN_RE = /(?:^|[^a-z0-9])(enemy|foe|hostile|rival)(?:$|[^a-z0-9])/i;
const ENEMY_PREFIX_CJK_RE = /敌方|敌人|敌军|反派/;

const EXPLICIT_PLAYER_OR_HERO_EN_RE =
  /(?:^|[^a-z0-9])(hero|heroes|player|protagonist|avatar|main[-_\s]?character|playable|player[-_\s]?controlled)(?:$|[^a-z0-9])/i;
const EXPLICIT_PLAYER_OR_HERO_CJK_RE = /主角|主人公|玩家|自己开的|主载具|玩家载具|可操控|自机|主控|亲手驾驶|玩家驾驶/;

const MOBA_CHAMPION_EN_RE = /(?:^|[^a-z0-9])(champion|valkyrie|moba[-_\s]?hero)(?:$|[^a-z0-9])/i;
const MOBA_CHAMPION_CJK_RE = /英雄|战姬/;

const HERO_VEHICLE_EN_RE =
  /(?:^|[^a-z0-9])(f1|formula[-_\s]?1|formula[-_\s]?one|grand[-_\s]?prix|race[-_\s]?car|racing[-_\s]?car|sports[-_\s]?car|supercar|kart|go[-_\s]?kart|racer|starfighter|spaceship|starship|battleship|warship|flagship|speedboat|sailboat|yacht|pirate[-_\s]?ship|mecha|mech|fighter[-_\s]?jet|chariot|hovercraft|player[-_\s]?(?:car|vehicle|ship|boat|craft|bike|tank)|hero[-_\s]?(?:car|vehicle|ship|boat|craft|bike|tank))(?:$|[^a-z0-9])/i;
const HERO_VEHICLE_CJK_RE =
  /方程式|赛车|跑车|超跑|卡丁车|战车|飞船|星舰|战机|战舰|旗舰|帆船|快艇|海盗船|机甲|座驾|摩托艇|主舰/;

const STRUCTURAL_PROP_SUFFIX_RE = /(?:^|[/_\s-])(prop|props|obstacle|barrier|barricade|crate|barrel|debris|wreck|env|environment|bg|background)(?:$|[/_.\s-])/i;

/**
 * Classifies a 3D asset as `"hero"` (100k triangles: player-controlled hero/character/MOBA champion
 * or player-driven racing car / ship / spacecraft) vs `"standard"` (50k triangles: general assets,
 * enemy mobs, and environmental props/obstacles).
 */
export function classifyModel3dAssetTier(ctx: Model3dPolycountResolutionContext = {}): Model3dAssetTier {
  if (ctx.assetTier === "hero" || ctx.assetTier === "standard") return ctx.assetTier;
  if (ctx.budgetTier === "hero") return "hero";

  const structural = [ctx.slotId ?? "", ctx.slotLabel ?? "", ctx.outputPath ?? ""].join(" ").trim();
  const prompt = (ctx.prompt ?? "").trim();
  const combined = `${structural} ${prompt}`.trim();
  if (!combined) return "standard";

  // A player slot identifies the subject even if its prompt describes surrounding enemies.
  if ((EXPLICIT_PLAYER_OR_HERO_EN_RE.test(structural) || EXPLICIT_PLAYER_OR_HERO_CJK_RE.test(structural)) &&
      !STRUCTURAL_PROP_SUFFIX_RE.test(structural) && !ENV_OR_OBSTACLE_CJK_RE.test(structural) &&
      !STRONG_MOB_OR_FODDER_EN_RE.test(structural) && !STRONG_MOB_OR_FODDER_CJK_RE.test(structural) &&
      !ENEMY_PREFIX_EN_RE.test(structural) && !ENEMY_PREFIX_CJK_RE.test(structural)) return "hero";

  // Explicit enemy fodder / mobs / NPCs always stay on the 50k standard tier.
  if (STRONG_MOB_OR_FODDER_EN_RE.test(combined) || STRONG_MOB_OR_FODDER_CJK_RE.test(combined)) {
    return "standard";
  }

  // Structural prop/environment identifiers (e.g. "hero-prop", "env/barrier.glb") stay standard
  // unless they explicitly describe a player-driven vehicle ("主载具" / "player-car").
  const structuralIsProp =
    STRUCTURAL_PROP_SUFFIX_RE.test(structural) ||
    ENV_OR_OBSTACLE_CJK_RE.test(structural);
  const hasExplicitPlayerCue =
    EXPLICIT_PLAYER_OR_HERO_EN_RE.test(combined) || EXPLICIT_PLAYER_OR_HERO_CJK_RE.test(combined);
  if (structuralIsProp && !/主载具|玩家载具|自己开的|player[-_\s]?(?:car|kart|vehicle|ship|boat|craft)/i.test(combined)) {
    return "standard";
  }

  // Enemy-prefixed assets stay standard UNLESS they are MOBA champions/heroes (e.g. rival champion/valkyrie).
  const isEnemyPrefixed = ENEMY_PREFIX_EN_RE.test(combined) || ENEMY_PREFIX_CJK_RE.test(combined);
  const isMobaChampion = MOBA_CHAMPION_EN_RE.test(combined) || MOBA_CHAMPION_CJK_RE.test(combined);
  if (isEnemyPrefixed) {
    return isMobaChampion ? "hero" : "standard";
  }

  // Environmental/obstacle/wreck/background prompts stay standard unless explicitly player-controlled.
  const hasEnvOrObstacleCue = ENV_OR_OBSTACLE_EN_RE.test(combined) || ENV_OR_OBSTACLE_CJK_RE.test(combined);
  if (hasEnvOrObstacleCue && !hasExplicitPlayerCue) {
    return "standard";
  }

  if (
    hasExplicitPlayerCue ||
    isMobaChampion ||
    HERO_VEHICLE_EN_RE.test(combined) ||
    HERO_VEHICLE_CJK_RE.test(combined)
  ) {
    return "hero";
  }

  return "standard";
}

/**
 * Resolves the target triangle count for a 3D generation or optimization pass:
 * - Explicit valid `targetPolycount` always wins (clamped to 100..300,000).
 * - `"hero"` tier (player-controlled heroes, MOBA champions, racing cars / ships / spacecraft) -> 100,000.
 * - All other standard 3D assets -> 50,000.
 */
export function resolveModel3dTargetPolycount(ctx: Model3dPolycountResolutionContext = {}): number {
  if (
    typeof ctx.targetPolycount === "number" &&
    Number.isFinite(ctx.targetPolycount) &&
    ctx.targetPolycount >= 100
  ) {
    return Math.min(MODEL3D_MAX_TARGET_POLYCOUNT, Math.max(100, Math.round(ctx.targetPolycount)));
  }
  return classifyModel3dAssetTier(ctx) === "hero"
    ? MODEL3D_HERO_POLYCOUNT
    : MODEL3D_STANDARD_POLYCOUNT;
}

interface SharpPipelineLike {
  metadata(): Promise<{ width?: number; height?: number; format?: string }>;
  resize(opts: {
    width: number;
    height: number;
    fit: "inside";
    withoutEnlargement: boolean;
    kernel?: string;
  }): SharpPipelineLike;
  ensureAlpha(): SharpPipelineLike;
  raw(): SharpPipelineLike;
  webp(opts: { quality: number; effort?: number; lossless?: boolean; exact?: boolean }): SharpPipelineLike;
  png(opts?: { compressionLevel?: number }): SharpPipelineLike;
  jpeg(opts?: { quality?: number }): SharpPipelineLike;
  toBuffer(): Promise<Buffer>;
  toBuffer(opts: { resolveWithObject: true }): Promise<{
    data: Buffer;
    info: { width: number; height: number; channels: number };
  }>;
}

interface SharpFactoryLike {
  (
    input: Buffer | Uint8Array,
    opts?: {
      limitInputPixels?: number;
      raw?: { width: number; height: number; channels: number };
    },
  ): SharpPipelineLike;
  kernel?: { lanczos3?: string };
}

const optimizerRequire = createRequire(import.meta.url);
const SHARP_PACKAGE_NAME = "sharp";
let cachedSharpLookup: { loaded: boolean; fn: SharpFactoryLike | null } | null = null;

function resolveSharpModuleCandidates(): string[] {
  const candidates: string[] = [SHARP_PACKAGE_NAME];
  const resourcesPath = (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath;
  if (resourcesPath) {
    candidates.push(path.join(resourcesPath, "pressmake-runtime", "sharp", "node_modules", SHARP_PACKAGE_NAME));
  }
  try {
    const here = path.dirname(fileURLToPath(import.meta.url));
    candidates.push(path.resolve(here, "../sharp/node_modules", SHARP_PACKAGE_NAME));
    candidates.push(path.resolve(here, "../extra-runtime/sharp/node_modules", SHARP_PACKAGE_NAME));
    candidates.push(path.resolve(here, "../../extra-runtime/sharp/node_modules", SHARP_PACKAGE_NAME));
  } catch {
    // ignore
  }
  return candidates;
}

function loadSharpModule(): SharpFactoryLike | null {
  if (cachedSharpLookup) return cachedSharpLookup.fn;
  for (const candidate of resolveSharpModuleCandidates()) {
    if (candidate !== SHARP_PACKAGE_NAME && !existsSync(candidate)) continue;
    try {
      const mod = optimizerRequire(candidate) as SharpFactoryLike | { default?: SharpFactoryLike };
      const fn = typeof mod === "function" ? mod : mod?.default;
      if (typeof fn === "function") {
        cachedSharpLookup = { loaded: true, fn };
        return fn;
      }
    } catch {
      // Try next candidate or gracefully degrade if native module is unavailable.
    }
  }
  cachedSharpLookup = { loaded: true, fn: null };
  return null;
}

let meshoptReadyPromise: Promise<void> | null = null;
async function ensureMeshoptReady(): Promise<void> {
  if (!meshoptReadyPromise) {
    meshoptReadyPromise = Promise.all([
      MeshoptSimplifier.ready,
      MeshoptDecoder.ready,
    ]).then(() => undefined);
  }
  await meshoptReadyPromise;
}

const safeSimplifier = {
  ...MeshoptSimplifier,
  simplify(...args: Parameters<typeof MeshoptSimplifier.simplify>): ReturnType<typeof MeshoptSimplifier.simplify> {
    const [indices, , , target] = args;
    if (target < 3 || target >= indices.length) return [indices, 0];
    const result = MeshoptSimplifier.simplify(...args);
    return result[0].length > 0 ? result : [indices, 0];
  },
  simplifyPoints(...args: Parameters<typeof MeshoptSimplifier.simplifyPoints>): Uint32Array {
    args[2] = Math.max(1, args[2]);
    return MeshoptSimplifier.simplifyPoints(...args);
  },
};

class BoundedDracoMeshCompression extends KHRDracoMeshCompression {
  private decoder: Awaited<ReturnType<typeof getDracoDecoderModule>> = null;

  override install(key: string, dependency: unknown): this {
    if (key !== "draco3d.decoder") return super.install(key, dependency);
    this.decoder = dependency as typeof this.decoder;
    return this;
  }

  override preread(context: ReaderContext): this {
    const { json } = context.jsonDoc;
    if (!this.decoder) throw new Error("Draco decoder is unavailable");
    const accessors = (json.accessors ?? []) as unknown as Record<string, unknown>[];
    let remainingBytes = MAX_DRACO_OUTPUT_BYTES;
    for (const mesh of json.meshes ?? []) {
      for (const primitive of mesh.primitives) {
        if (!Object.hasOwn(primitive.extensions ?? {}, DRACO_EXTENSION)) continue;
        const extension = primitive.extensions![DRACO_EXTENSION] as Record<string, unknown> | null;
        const view = typeof extension?.bufferView === "number" && Number.isSafeInteger(extension.bufferView)
          ? context.bufferViews[extension.bufferView]
          : undefined;
        if (!extension || !view) throw new Error("Missing Draco bufferView");
        const decoded = decodeDracoPrimitive(this.decoder, view, extension,
          primitive as unknown as Record<string, unknown>, accessors, remainingBytes);
        remainingBytes -= decoded.decodedBytes;
        for (const [semantic, attr] of decoded.attributes) {
          context.accessors[primitive.attributes[semantic]!]!.setArray(attr.array);
        }
        if (primitive.indices === undefined) {
          primitive.indices = context.accessors.length;
          context.accessors.push(this.document.createAccessor().setType("SCALAR"));
        }
        context.accessors[primitive.indices]!.setArray(decoded.indices.array);
      }
    }
    return this;
  }
}

// glTF Transform can skip a primitive after an encoder error. Scope its owned
// C++ wrappers to the write so skipped primitives still release their memory.
export function scopeDracoEncoder(module: object) {
  const owned = new Set<object>();
  const constructors = new Set(["MeshBuilder", "Mesh", "ExpertEncoder", "DracoInt8Array"]);
  const destroy = (value: object) => (module as { destroy(value: object): void }).destroy(value);
  const binding = new Proxy(module, {
    get(target, key) {
      if (key === "destroy") return (value: object) => {
        owned.delete(value);
        destroy(value);
      };
      const value = Reflect.get(target, key);
      if (typeof key !== "string" || !constructors.has(key) || typeof value !== "function") return value;
      return new Proxy(value, {
        construct(ctor, args) {
          const wrapper = Reflect.construct(ctor, args) as object;
          owned.add(wrapper);
          return wrapper;
        },
      });
    },
  });
  return {
    binding,
    release() {
      for (const wrapper of Array.from(owned).reverse()) {
        try { destroy(wrapper); } catch { /* A trapped module may reject destruction. */ }
      }
      owned.clear();
    },
  };
}

export async function createConfiguredNodeIO(wantEncoder: boolean): Promise<{
  io: NodeIO;
  dracoEncoder: unknown;
}> {
  const [dracoDecoder, dracoEncoder] = await Promise.all([
    getDracoDecoderModule(),
    wantEncoder ? getDracoEncoderModule() : null,
    ensureMeshoptReady(),
  ]);
  const deps: Record<string, unknown> = {
    "meshopt.decoder": MeshoptDecoder,
  };
  if (dracoDecoder) deps["draco3d.decoder"] = dracoDecoder;
  const io = new NodeIO()
    .setLogger(new Logger(Logger.Verbosity.SILENT))
    .registerExtensions(ALL_EXTENSIONS.map((ext) => ext === KHRDracoMeshCompression ? BoundedDracoMeshCompression : ext))
    .registerDependencies(deps);
  return { io, dracoEncoder };
}

function checkOptimizationLayout(json: GLTF.IGLTF, binBytes: number): void {
  let remainingBytes = MAX_EXPANDED_GLTF_BYTES;
  const consume = (bytes: number) => {
    if (!Number.isSafeInteger(bytes) || bytes < 1 || bytes > remainingBytes) {
      throw new Error("GLB exceeds its expanded buffer budget");
    }
    remainingBytes -= bytes;
  };
  const checkView = (bufferIndex: number, offset: number, size: number) => {
    const buffer = json.buffers?.[bufferIndex];
    if (!buffer || !Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(size) || size < 1 ||
        !Number.isSafeInteger(buffer.byteLength) || size > buffer.byteLength - offset) {
      throw new Error("Invalid GLB buffer range");
    }
  };
  for (const [i, buffer] of (json.buffers ?? []).entries()) {
    if ((buffer.uri !== undefined && !/^data:/i.test(buffer.uri)) ||
        (i === 0 && buffer.uri === undefined && buffer.byteLength > binBytes)) {
      throw new Error("Optimization requires embedded GLB buffers");
    }
  }
  if (json.images?.some((image) => image.uri !== undefined && !/^data:/i.test(image.uri))) {
    throw new Error("Optimization requires embedded GLB textures");
  }
  for (const view of json.bufferViews ?? []) {
    checkView(view.buffer, view.byteOffset ?? 0, view.byteLength);
    for (const name of MESHOPT_EXTENSIONS) {
      const ext = view.extensions?.[name] as {
        count: number; byteStride: number; buffer: number; byteOffset?: number; byteLength: number;
      } | undefined;
      if (!ext) continue;
      checkView(ext.buffer, ext.byteOffset ?? 0, ext.byteLength);
      const size = ext.count * ext.byteStride;
      if (!Number.isSafeInteger(ext.count) || ext.count < 1 || !Number.isSafeInteger(ext.byteStride) ||
          ext.byteStride < 1 || ext.byteStride > 256 || size !== view.byteLength) {
        throw new Error("Invalid meshopt buffer expansion");
      }
      consume(size);
    }
  }
  for (const acc of json.accessors ?? []) {
    const elementBytes = Accessor.getElementSize(acc.type) * Accessor.getComponentSize(acc.componentType);
    if (!Number.isSafeInteger(acc.count) || acc.count < 1 || acc.count > MAX_DRACO_TRIANGLES * 3) {
      throw new Error("GLB exceeds its accessor count budget");
    }
    consume(acc.count * elementBytes);
    if (acc.bufferView !== undefined) {
      const view = json.bufferViews?.[acc.bufferView];
      const offset = acc.byteOffset ?? 0;
      const stride = view?.byteStride ?? elementBytes;
      if (!view || !Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(stride) || stride < elementBytes ||
          elementBytes + (acc.count - 1) * stride > view.byteLength - offset) {
        throw new Error("Invalid GLB accessor buffer range");
      }
    }
  }
  const nodes = json.nodes ?? [];
  const parents = new Map<number, number>();
  for (const [i, node] of nodes.entries()) {
    for (const child of node.children ?? []) {
      if (!Number.isSafeInteger(child) || !nodes[child] || parents.has(child)) throw new Error("Invalid GLB scene hierarchy");
      parents.set(child, i);
    }
  }
  for (const i of parents.keys()) {
    let parent = parents.get(i);
    for (let depth = 0; parent !== undefined; depth++) {
      if (depth >= 256) throw new Error("Invalid or oversized GLB scene hierarchy");
      parent = parents.get(parent);
    }
  }
}

export async function readOptimizationDocument(io: NodeIO, bytes: Uint8Array): Promise<Document> {
  const { doc, binary } = readGlbDocument(Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength));
  const json = doc as unknown as GLTF.IGLTF;
  checkOptimizationLayout(json, binary?.length ?? 0);
  const bin = binary && (binary.buffer instanceof ArrayBuffer
    ? new Uint8Array(binary.buffer, binary.byteOffset, binary.byteLength)
    : Uint8Array.from(binary));
  return io.readJSON({ json, resources: bin ? { [GLB_BUFFER]: bin } : {} });
}

export function validateOptimizationGeometry(doc: Document): void {
  let vertices = 0;
  let elements = 0;
  const smallestPalette = new Map<Mesh, number>();
  const unskinnedMeshes = new Set<Mesh>();
  for (const node of doc.getRoot().listNodes()) {
    const mesh = node.getMesh();
    const skin = node.getSkin();
    if (skin && (!mesh || !skin.listJoints().length)) throw new Error("Malformed GLB: invalid skin attachment");
    if (!mesh) continue;
    if (!skin) unskinnedMeshes.add(mesh);
    else smallestPalette.set(mesh, Math.min(smallestPalette.get(mesh) ?? Infinity, skin.listJoints().length));
  }
  for (const mesh of doc.getRoot().listMeshes()) {
    const jointCount = smallestPalette.get(mesh) ?? 0;
    if (jointCount && unskinnedMeshes.has(mesh)) {
      throw new Error("Malformed GLB: mesh primitive has JOINTS/WEIGHTS attributes unbound to any skin on a mesh instance");
    }
    for (const prim of mesh.listPrimitives()) {
      const position = prim.getAttribute("POSITION");
      const count = position?.getCount() ?? 0;
      if (!count || position?.getType() !== "VEC3") throw new Error("GLB mesh has invalid positions");
      const indices = prim.getIndices()?.getArray();
      const elementCount = indices?.length ?? count;
      vertices += count;
      elements += elementCount;
      if (vertices > MAX_DRACO_VERTICES || elements > MAX_DRACO_TRIANGLES * 3) {
        throw new Error("GLB geometry exceeds its optimization budget");
      }
      if (prim.getMode() === 4 && elementCount % 3 !== 0) throw new Error("Invalid GLB triangle count");
      if (indices && (!(indices instanceof Uint8Array || indices instanceof Uint16Array || indices instanceof Uint32Array) ||
          indices.some((index) => index >= count))) throw new Error("Invalid GLB indices");
      for (const attribute of [...prim.listAttributes(), ...prim.listTargets().flatMap((target) => target.listAttributes())]) {
        const array = attribute.getArray();
        if (!array || attribute.getCount() !== count ||
            (array instanceof Float32Array && array.some((value) => !Number.isFinite(value)))) {
          throw new Error("Invalid GLB vertex attribute");
        }
      }
      validatePrimitiveSkinning(prim, jointCount, count);
    }
  }
}

function countPrimitiveTriangles(prim: Primitive): number {
  const mode = prim.getMode();
  const indices = prim.getIndices();
  const pos = prim.getAttribute("POSITION");
  const count = indices ? indices.getCount() : (pos?.getCount() ?? 0);
  if (mode === 4) return Math.floor(count / 3);
  if (mode === 5 || mode === 6) return Math.max(0, count - 2);
  return 0;
}

export function countDocumentTriangles(doc: Document): number {
  const root = doc.getRoot();
  const scene = root.getDefaultScene() ?? root.listScenes()[0];
  if (!scene) {
    let total = 0;
    for (const mesh of root.listMeshes()) {
      for (const prim of mesh.listPrimitives()) total += countPrimitiveTriangles(prim);
    }
    return total;
  }
  let total = 0;
  scene.traverse((node) => {
    const mesh = node.getMesh();
    if (!mesh) return;
    for (const prim of mesh.listPrimitives()) total += countPrimitiveTriangles(prim);
  });
  return total;
}

function computeSceneWorldBounds(scene: Scene): {
  min: [number, number, number];
  max: [number, number, number];
} | null {
  let minX = Infinity;
  let minY = Infinity;
  let minZ = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  let maxZ = -Infinity;
  let checkedPositions = 0;
  const sceneNodes = new Set<GltfNode>();
  scene.traverse((node) => sceneNodes.add(node));

  const visitNode = (node: GltfNode) => {
    const mesh = node.getMesh();
    if (mesh) {
      const m = node.getWorldMatrix();
      const skin = node.getSkin();
      const inverseBind = skin?.getInverseBindMatrices();
      const skinTransforms = skin?.listJoints().map((joint, i) => {
        if (!sceneNodes.has(joint)) throw new Error("GLB normalization requires skin joints in the mesh scene");
        const world = joint.getWorldMatrix();
        if (!inverseBind) return world;
        const bind = inverseBind.getElement(i, []);
        if (bind.length !== 16 || !bind.every(Number.isFinite)) throw new Error("GLB has invalid inverseBindMatrices");
        return multiplyGltfMatrices(world, bind);
      });
      for (const prim of mesh.listPrimitives()) {
        const pos = prim.getAttribute("POSITION");
        if (!pos) continue;
        const weights = node.getWeights().length ? node.getWeights() : mesh.getWeights();
        const morphs = prim.listTargets().flatMap((target, index) => {
          const accessor = target.getAttribute("POSITION");
          const weight = weights[index] ?? 0;
          return accessor && weight !== 0 ? [{ accessor, weight }] : [];
        });
        const count = pos.getCount();
        checkedPositions += count;
        if (checkedPositions > MAX_DRACO_VERTICES) throw new Error("GLB scene exceeds its position budget");
        const elem: [number, number, number] = [0, 0, 0];
        const delta: [number, number, number] = [0, 0, 0];
        const influences = skinTransforms ? prim.listSemantics().filter((name) => name.startsWith("JOINTS_")).map((name) => ({
          joints: prim.getAttribute(name)!, weights: prim.getAttribute("WEIGHTS_" + name.slice(7))!,
        })) : [];
        const joints = [0, 0, 0, 0];
        const weights4 = [0, 0, 0, 0];
        for (let i = 0; i < count; i++) {
          pos.getElement(i, elem);
          for (const { accessor, weight } of morphs) {
            accessor.getElement(i, delta);
            elem[0] += delta[0] * weight;
            elem[1] += delta[1] * weight;
            elem[2] += delta[2] * weight;
          }
          const x = elem[0];
          const y = elem[1];
          const z = elem[2];
          let wx = 0, wy = 0, wz = 0;
          if (skinTransforms) {
            let sum = 0;
            for (const jointSet of influences) {
              jointSet.joints.getElement(i, joints);
              jointSet.weights.getElement(i, weights4);
              for (let j = 0; j < 4; j++) {
                const weight = weights4[j]!;
                if (!weight) continue;
                const joint = skinTransforms[joints[j]!]!;
                wx += weight * transformGltfCoordinate(joint, x, y, z, 0);
                wy += weight * transformGltfCoordinate(joint, x, y, z, 1);
                wz += weight * transformGltfCoordinate(joint, x, y, z, 2);
                sum += weight;
              }
            }
            wx /= sum;
            wy /= sum;
            wz /= sum;
          } else {
            wx = transformGltfCoordinate(m, x, y, z, 0);
            wy = transformGltfCoordinate(m, x, y, z, 1);
            wz = transformGltfCoordinate(m, x, y, z, 2);
          }
          if (!Number.isFinite(wx) || !Number.isFinite(wy) || !Number.isFinite(wz)) {
            throw new Error("GLB has non-finite world positions");
          }
          if (wx < minX) minX = wx;
          if (wy < minY) minY = wy;
          if (wz < minZ) minZ = wz;
          if (wx > maxX) maxX = wx;
          if (wy > maxY) maxY = wy;
          if (wz > maxZ) maxZ = wz;
        }
      }
    }
    for (const child of node.listChildren()) {
      visitNode(child);
    }
  };

  for (const child of scene.listChildren()) {
    visitNode(child);
  }

  if (!Number.isFinite(minX) || !Number.isFinite(maxX)) return null;
  return {
    min: [minX, minY, minZ],
    max: [maxX, maxY, maxZ],
  };
}

interface NormalizationTransformApplied {
  readonly scale: number;
  readonly translation: readonly [number, number, number];
}

function computeSceneNormalization(
  doc: Document,
  opts: { targetHeightMeters?: number; groundAndCenter: boolean },
): NormalizationTransformApplied | null {
  const root = doc.getRoot();
  const scene = root.getDefaultScene() ?? root.listScenes()[0];
  if (!scene) throw new Error("GLB normalization requires a scene with geometry");

  const bounds = computeSceneWorldBounds(scene);
  if (!bounds) throw new Error("GLB normalization requires finite world bounds");
  const curHeight = bounds.max[1] - bounds.min[1];
  if (opts.targetHeightMeters !== undefined && (!Number.isFinite(curHeight) || curHeight <= 0)) {
    throw new Error("GLB normalization requires a positive model height");
  }

  const scale = opts.targetHeightMeters !== undefined ? opts.targetHeightMeters / curHeight : 1;
  const cx = bounds.min[0] * 0.5 + bounds.max[0] * 0.5;
  const cz = bounds.min[2] * 0.5 + bounds.max[2] * 0.5;
  const tx = opts.groundAndCenter ? -cx * scale : 0;
  const ty = opts.groundAndCenter ? -bounds.min[1] * scale : 0;
  const tz = opts.groundAndCenter ? -cz * scale : 0;
  if (Math.fround(scale) <= 0 || ![scale, tx, ty, tz].every((value) => Number.isFinite(Math.fround(value)))) {
    throw new Error("GLB normalization would produce an invalid transform");
  }

  if (
    Math.abs(scale - 1) <= 1e-5 &&
    Math.abs(tx) <= 1e-5 &&
    Math.abs(ty) <= 1e-5 &&
    Math.abs(tz) <= 1e-5
  ) {
    return null;
  }

  return { scale, translation: [tx, ty, tz] };
}

function applySceneNormalization(doc: Document, transform: NormalizationTransformApplied): void {
  const { scale, translation } = transform;
  const root = doc.getRoot();
  // A root can belong to several scenes. Capture those links before reparenting it.
  const sceneRoots = root.listScenes().map((item) => ({ scene: item, children: item.listChildren() }));
  const firstChildren = sceneRoots[0]?.children ?? [];
  const allScenesIdenticalRoots =
    firstChildren.length > 0 &&
    sceneRoots.every(
      ({ children }) =>
        children.length === firstChildren.length &&
        children.every((child, idx) => child === firstChildren[idx]),
    );

  if (allScenesIdenticalRoots) {
    // Wrap all top-level sibling roots (e.g. skinned mesh + skeleton root, or nested wrapper roots)
    // under ONE shared normalization root so mesh & skeleton transforms stay identically aligned.
    const sharedWrapper = doc
      .createNode("pm_normalized_root")
      .setScale([scale, scale, scale])
      .setTranslation([...translation]);
    for (const child of firstChildren) {
      sharedWrapper.addChild(child);
    }
    for (const { scene: item } of sceneRoots) {
      item.addChild(sharedWrapper);
    }
    return;
  }

  const wrappers = new Map<GltfNode, GltfNode>();
  for (const { scene: item, children } of sceneRoots) {
    for (const child of children) {
      let wrapper = wrappers.get(child);
      if (!wrapper) {
        wrapper = doc.createNode("pm_normalized_root").setScale([scale, scale, scale]).setTranslation([...translation]);
        wrapper.addChild(child);
        wrappers.set(child, wrapper);
      }
      item.addChild(wrapper);
    }
  }
}

function listDataTextures(doc: Document): Set<Texture> {
  const dataOrNormalTextures = new Set<Texture>();

  const markData = (tex: Texture | null | undefined) => {
    if (tex) dataOrNormalTextures.add(tex);
  };
  for (const mat of doc.getRoot().listMaterials() as Material[]) {
    markData(mat.getNormalTexture());
    markData(mat.getMetallicRoughnessTexture());
    markData(mat.getOcclusionTexture());

    // Preserve high precision for extension normal/roughness/transmission textures too.
    for (const ext of mat.listExtensions()) {
      const rec = ext as unknown as Record<string, unknown>;
      for (const methodName of [
        "getClearcoatNormalTexture",
        "getClearcoatRoughnessTexture",
        "getClearcoatTexture",
        "getTransmissionTexture",
        "getThicknessTexture",
        "getSpecularTexture",
        "getAnisotropyTexture",
        "getIridescenceTexture",
        "getIridescenceThicknessTexture",
        "getSheenRoughnessTexture",
        "getDiffuseTransmissionTexture",
      ]) {
        const fn = rec[methodName];
        if (typeof fn === "function") {
          markData((fn as () => Texture | null).call(ext));
        }
      }
    }
  }
  return dataOrNormalTextures;
}

function listNormalTextures(doc: Document): Set<Texture> {
  const normals = new Set<Texture>();
  const mark = (tex: Texture | null | undefined) => {
    if (tex) normals.add(tex);
  };
  for (const mat of doc.getRoot().listMaterials() as Material[]) {
    mark(mat.getNormalTexture());
    for (const ext of mat.listExtensions()) {
      const rec = ext as unknown as Record<string, unknown>;
      const fn = rec.getClearcoatNormalTexture;
      if (typeof fn === "function") mark((fn as () => Texture | null).call(ext));
    }
  }
  return normals;
}

export interface GlbDracoCoverageReport {
  readonly totalPrimitives: number;
  readonly compressedPrimitives: number;
  readonly ratio: number;
  readonly fullCoverage: boolean;
}

export interface GlbTextureAuditEntry {
  readonly imageIndex: number;
  readonly width: number;
  readonly height: number;
  readonly mimeType: string;
  readonly bytes: number;
  readonly sha256: string;
}

/** Computes SHA-256 of the raw GLB BIN chunk (returns null if the GLB has no BIN chunk). */
export function extractGlbBinSha256(bytes: Uint8Array): string | null {
  const buf = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const { binary } = readGlbDocument(buf);
  return binary ? sha256Hex(binary) : null;
}

/** Measures KHR_draco_mesh_compression coverage across all triangle primitives in a GLB. */
export function inspectGlbDracoCoverage(bytes: Uint8Array): GlbDracoCoverageReport {
  const buf = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const { doc } = readGlbDocument(buf);
  const meshes = Array.isArray(doc.meshes) ? doc.meshes : [];
  let totalPrimitives = 0;
  let compressedPrimitives = 0;
  for (const mesh of meshes) {
    const prims = Array.isArray((mesh as { primitives?: unknown[] })?.primitives)
      ? ((mesh as { primitives: Array<Record<string, unknown>> }).primitives)
      : [];
    for (const prim of prims) {
      const mode = typeof prim.mode === "number" ? prim.mode : 4;
      if (mode !== 4 && mode !== 5 && mode !== 6) continue;
      totalPrimitives += 1;
      const ext = prim.extensions as Record<string, unknown> | undefined;
      if (ext && Object.hasOwn(ext, DRACO_EXTENSION)) compressedPrimitives += 1;
    }
  }
  const ratio = totalPrimitives === 0 ? 1 : Number((compressedPrimitives / totalPrimitives).toFixed(4));
  return {
    totalPrimitives,
    compressedPrimitives,
    ratio,
    fullCoverage: totalPrimitives > 0 && compressedPrimitives === totalPrimitives,
  };
}

/** Audits every embedded image in a GLB with dimensions, MIME type, byte size, and SHA-256 hash. */
export function inspectGlbTextureAudit(bytes: Uint8Array): readonly GlbTextureAuditEntry[] {
  const buf = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const { doc, binary } = readGlbDocument(buf);
  const meta = inspectGlbTextures(buf);
  const views = Array.isArray(doc.bufferViews) ? (doc.bufferViews as Array<Record<string, unknown>>) : [];
  const rawImages = Array.isArray(doc.images) ? (doc.images as Array<Record<string, unknown>>) : [];
  return meta.images.map((img, imageIndex) => {
    const raw = rawImages[imageIndex];
    let imgBuf: Buffer | undefined;
    if (raw && typeof raw.uri === "string") {
      const comma = raw.uri.indexOf(",");
      if (comma >= 0) imgBuf = Buffer.from(raw.uri.slice(comma + 1), "base64");
    } else if (raw && typeof raw.bufferView === "number" && binary) {
      const view = views[raw.bufferView];
      if (view && typeof view.byteLength === "number") {
        const start = typeof view.byteOffset === "number" ? view.byteOffset : 0;
        imgBuf = binary.subarray(start, start + view.byteLength);
      }
    }
    return {
      imageIndex,
      width: img.width,
      height: img.height,
      mimeType: img.mimeType,
      bytes: imgBuf?.byteLength ?? img.bytes,
      sha256: imgBuf ? sha256Hex(imgBuf) : "",
    };
  });
}

export interface JsonRootTrsNormalizationResult {
  readonly applied: boolean;
  readonly bytes: Buffer;
  readonly reason?: string;
  readonly scale?: number;
  readonly translation?: readonly [number, number, number];
}

/**
 * Safely scales/grounds/centers a static Draco-compressed GLB by wrapping scene root nodes
 * under a single `pm_normalized_root` TRS node in the JSON chunk while keeping the BIN chunk
 * byte-for-byte identical (zero recompression, zero texture/PBR degradation).
 * Returns `{ applied: false, reason }` whenever the scene graph is unsafe for root TRS wrapping
 * so callers transparently fall back to the full WASM optimizer.
 */
export function normalizeDracoGlbViaJsonRootTrs(
  inputBytes: Uint8Array,
  opts: {
    targetHeightMeters?: number;
    groundAndCenter: boolean;
    centerXZ?: boolean;
    inspection?: GlbInspectionReport;
  },
): JsonRootTrsNormalizationResult {
  const buf = Buffer.isBuffer(inputBytes)
    ? inputBytes
    : Buffer.from(inputBytes.buffer, inputBytes.byteOffset, inputBytes.byteLength);
  const inspection = opts.inspection ?? inspectGlbBuffer(buf);
  if (!inspection.valid || !inspection.selfContained || inspection.geometryVerified !== true) {
    return { applied: false, bytes: buf, reason: "unverified-geometry" };
  }
  if (inspection.skinCount > 0 || inspection.hasSkinningAttributes || inspection.hasMorphTargets || inspection.animationCount > 0) {
    return { applied: false, bytes: buf, reason: "has-deformation-or-animation" };
  }
  if (!inspection.bounds) {
    return { applied: false, bytes: buf, reason: "missing-bounds" };
  }
  const { min, max } = inspection.bounds;
  const curHeight = max[1] - min[1];
  if (!Number.isFinite(curHeight) || curHeight <= 1e-6) {
    return { applied: false, bytes: buf, reason: "degenerate-height" };
  }

  const scale = opts.targetHeightMeters !== undefined ? opts.targetHeightMeters / curHeight : 1;
  const centerXZ = opts.centerXZ ?? opts.groundAndCenter;
  const cx = (min[0] + max[0]) * 0.5;
  const cz = (min[2] + max[2]) * 0.5;
  const tx = centerXZ ? -cx * scale : 0;
  const ty = opts.groundAndCenter ? -min[1] * scale : 0;
  const tz = centerXZ ? -cz * scale : 0;
  if (Math.fround(scale) <= 0 || ![scale, tx, ty, tz].every((v) => Number.isFinite(Math.fround(v)))) {
    return { applied: false, bytes: buf, reason: "invalid-transform" };
  }
  if (Math.abs(scale - 1) <= 1e-5 && Math.abs(tx) <= 1e-5 && Math.abs(ty) <= 1e-5 && Math.abs(tz) <= 1e-5) {
    return { applied: true, bytes: buf, scale: 1, translation: [0, 0, 0] };
  }

  const { doc, binary } = readGlbDocument(buf);
  if (!binary) {
    return { applied: false, bytes: buf, reason: "missing-binary-chunk" };
  }
  const scenes = Array.isArray(doc.scenes) ? (doc.scenes as Array<Record<string, unknown>>) : [];
  const nodes = Array.isArray(doc.nodes) ? (doc.nodes as Array<Record<string, unknown>>) : [];
  if (scenes.length === 0 || nodes.length === 0) {
    return { applied: false, bytes: buf, reason: "empty-scene-graph" };
  }
  if (Array.isArray(doc.cameras) && doc.cameras.length > 0) {
    return { applied: false, bytes: buf, reason: "has-cameras" };
  }
  const extObj = doc.extensions as Record<string, unknown> | undefined;
  if (extObj && Object.hasOwn(extObj, "KHR_lights_punctual")) {
    return { applied: false, bytes: buf, reason: "has-punctual-lights" };
  }
  // Ensure every scene uses valid, distinct root node indices that are not referenced as children elsewhere.
  const childRefs = new Set<number>();
  for (const node of nodes) {
    if (!Array.isArray(node.children)) continue;
    for (const c of node.children) {
      if (typeof c !== "number" || !Number.isSafeInteger(c) || c < 0 || c >= nodes.length || childRefs.has(c)) {
        return { applied: false, bytes: buf, reason: "invalid-child-hierarchy" };
      }
      childRefs.add(c);
    }
  }
  const sceneNodeLists: number[][] = [];
  for (const scene of scenes) {
    const roots = Array.isArray(scene.nodes) ? scene.nodes : [];
    if (roots.length === 0) return { applied: false, bytes: buf, reason: "empty-scene-roots" };
    const validated: number[] = [];
    for (const r of roots) {
      if (typeof r !== "number" || !Number.isSafeInteger(r) || r < 0 || r >= nodes.length || childRefs.has(r)) {
        return { applied: false, bytes: buf, reason: "invalid-scene-root" };
      }
      validated.push(r);
    }
    sceneNodeLists.push(validated);
  }
  const firstRoots = sceneNodeLists[0]!;
  const allIdentical = sceneNodeLists.every(
    (list) => list.length === firstRoots.length && list.every((idx, k) => idx === firstRoots[k]),
  );
  if (!allIdentical) {
    return { applied: false, bytes: buf, reason: "divergent-multi-scene-roots" };
  }

  // Append a single wrapper root node at the end of `doc.nodes` so existing node indices never shift.
  const nextDoc = structuredClone(doc) as Record<string, unknown>;
  const nextNodes = nextDoc.nodes as Array<Record<string, unknown>>;
  const nextScenes = nextDoc.scenes as Array<Record<string, unknown>>;
  const wrapperIndex = nextNodes.length;
  nextNodes.push({
    name: "pm_normalized_root",
    scale: [scale, scale, scale],
    translation: [tx, ty, tz],
    children: [...firstRoots],
  });
  for (const scene of nextScenes) {
    scene.nodes = [wrapperIndex];
  }

  const rawJson = Buffer.from(JSON.stringify(nextDoc), "utf8");
  const jsonPadLen = (4 - (rawJson.length % 4)) % 4;
  const jsonChunk = jsonPadLen ? Buffer.concat([rawJson, Buffer.alloc(jsonPadLen, 0x20)]) : rawJson;
  const binPadLen = (4 - (binary.length % 4)) % 4;
  const binChunk = binPadLen ? Buffer.concat([binary, Buffer.alloc(binPadLen)]) : binary;
  const totalLength = 12 + 8 + jsonChunk.length + 8 + binChunk.length;
  const header = Buffer.alloc(20);
  header.write("glTF", 0, "ascii");
  header.writeUInt32LE(2, 4);
  header.writeUInt32LE(totalLength, 8);
  header.writeUInt32LE(jsonChunk.length, 12);
  header.writeUInt32LE(0x4e4f534a, 16);
  const binHeader = Buffer.alloc(8);
  binHeader.writeUInt32LE(binChunk.length, 0);
  binHeader.writeUInt32LE(0x004e4942, 4);
  const packed = Buffer.concat([header, jsonChunk, binHeader, binChunk]);
  return {
    applied: true,
    bytes: packed,
    scale,
    translation: [tx, ty, tz],
  };
}

export interface OptimizeGlbZeroBlenderOptions {
  targetPolycount?: number | undefined;
  maxTextureDimension?: number | undefined;
  draco?: boolean | undefined;
  /** When true on non-deforming geometry, fail hard if Draco encoding is unavailable or incomplete. */
  requireDraco?: boolean | undefined;
  targetHeightMeters?: number | undefined;
  groundAndCenter?: boolean | undefined;
  forceSimplify?: boolean | undefined;
  /** Retains existing topology when only normalizing dimensions or processing textures. */
  skipSimplify?: boolean | undefined;
  textureEncoding?: "webp" | "preserve" | undefined;
  /** When `textureEncoding === "preserve"`, still convert textures that actually get resized to purpose-aware WebP. */
  convertResizedToWebp?: boolean | undefined;
  simplifyError?: number | undefined;
  preserveDeformationGeometry?: boolean | undefined;
  signal?: AbortSignal | undefined;
  /** Internal test hook to simulate sharp unavailability (`null`) or inject a custom sharp factory. */
  _sharpOverride?: SharpFactoryLike | null | undefined;
  /** Internal test hook to simulate Draco encoder unavailability (`null`) or inject a custom encoder. */
  _dracoEncoderOverride?: unknown | null | undefined;
}

export interface OptimizeGlbZeroBlenderResult {
  bytes: Uint8Array;
  originalTriangles: number;
  outputTriangles: number;
  originalBytes: number;
  outputBytes: number;
  dracoEncoded: boolean;
  dracoCoverage: GlbDracoCoverageReport;
  textures: readonly GlbTextureAuditEntry[];
  simplified: boolean;
  texturesResized: number;
  texturesEncodedWebp: number;
  maxTextureDimension: number;
  durationMs: number;
  warnings: string[];
  rigEquivalence?: RiggedGlbEquivalenceResult;
}

/**
 * Pure JS/WASM zero-Blender GLB optimization pipeline:
 *   NodeIO read -> weld + meshoptimizer seam-preserving simplify -> pure-JS scale/ground/center
 *   -> sharp 2K Lanczos3 + WebP (Color q85, Normal/ORM lossless) -> prune + Draco.
 */
export async function optimizeGlbZeroBlender(
  inputBytes: Uint8Array,
  options: OptimizeGlbZeroBlenderOptions = {},
): Promise<OptimizeGlbZeroBlenderResult> {
  const startedAt = Date.now();
  options.signal?.throwIfAborted();

  if (options.targetHeightMeters !== undefined &&
      (!Number.isFinite(options.targetHeightMeters) || options.targetHeightMeters <= 0)) {
    throw new Error("Invalid model target height");
  }
  if (options.maxTextureDimension !== undefined && !Number.isFinite(options.maxTextureDimension)) {
    throw new Error("Invalid model texture dimension");
  }

  const targetPolycount = resolveModel3dTargetPolycount({
    targetPolycount: options.targetPolycount ?? MODEL3D_STANDARD_POLYCOUNT,
  });
  const maxTextureDimension = Math.max(
    64,
    Math.min(4096, Math.round(options.maxTextureDimension ?? MODEL3D_TARGET_TEXTURE_SIZE)),
  );
  const wantDraco = options.draco ?? MODEL3D_DRACO_DEFAULT;
  const textureEncoding = options.textureEncoding ?? "webp";
  const simplifyError = options.simplifyError ?? 0.001;
  if (!Number.isFinite(simplifyError) || simplifyError < 0 || simplifyError > 1) throw new Error("Invalid mesh simplification error");
  const preserveDeformation = options.preserveDeformationGeometry !== false;
  const warnings: string[] = [];

  const inputUint8 = inputBytes instanceof Uint8Array
    ? new Uint8Array(inputBytes.buffer, inputBytes.byteOffset, inputBytes.byteLength)
    : new Uint8Array(inputBytes);

  const { io, dracoEncoder } = await createConfiguredNodeIO(wantDraco);
  options.signal?.throwIfAborted();
  const doc = await readOptimizationDocument(io, inputUint8);
  validateOptimizationGeometry(doc);
  doc.setLogger(new Logger(Logger.Verbosity.SILENT));
  options.signal?.throwIfAborted();

  const originalTriangles = countDocumentTriangles(doc);
  const hasSkin =
    doc.getRoot().listSkins().length > 0 ||
    doc.getRoot().listNodes().some((node) => node.getSkin() !== null);
  const hasSkinningAttributes = doc.getRoot().listMeshes().some((m) =>
    m.listPrimitives().some((p) =>
      p.listSemantics().some((s) => /^(?:JOINTS|WEIGHTS)_\d+$/.test(s)),
    ),
  );
  const hasMorphTargets = doc.getRoot().listMeshes().some((m) =>
    m.listPrimitives().some((p) => p.listTargets().length > 0),
  );
  const hasDeformation = hasSkin || hasSkinningAttributes || hasMorphTargets;
  const hasAnimations = doc.getRoot().listAnimations().length > 0;
  const requiresSemanticEquivalenceGate = hasDeformation || hasAnimations;

  if (hasDeformation && !preserveDeformation) {
    throw new Error(
      "Cannot disable deformation geometry protection (preserveDeformationGeometry: false) on a GLB containing skins, JOINTS/WEIGHTS attributes, or morph targets.",
    );
  }

  // Keep an immutable baseline Document for semantic equivalence verification before mutating `doc`.
  const sourceDocForEquivalence = requiresSemanticEquivalenceGate
    ? await readOptimizationDocument(io, inputUint8)
    : null;

  let simplified = false;
  const needsSimplify =
    !options.skipSimplify && originalTriangles > 0 &&
    (options.forceSimplify === true || originalTriangles > Math.ceil(targetPolycount * 1.02));
  if (needsSimplify) {
    if (preserveDeformation && hasDeformation) {
      warnings.push(
        `Preserved skinned/morph geometry (${originalTriangles.toLocaleString()} triangles); skipped automatic mesh decimation.`,
      );
    } else {
      await ensureMeshoptReady();
      options.signal?.throwIfAborted();
      await doc.transform(weld());
      const afterWeldTris = countDocumentTriangles(doc);
      if (afterWeldTris > 0) {
        const initialRatio = Math.min(1, Math.max(0.001, targetPolycount / afterWeldTris));
        await doc.transform(
          simplify({
            simplifier: safeSimplifier,
            ratio: initialRatio,
            error: simplifyError,
            lockBorder: false,
          }),
        );
        // If tight error threshold stopped far above targetPolycount on a coarse/aggressive mesh,
        // relax error progressively while still letting meshoptimizer lock seam positions together.
        const acceptanceLimit = options.forceSimplify ? targetPolycount : Math.ceil(targetPolycount * 1.15);
        for (const fallbackError of [0.01, 0.05]) {
          if (fallbackError <= simplifyError) continue;
          const currentTris = countDocumentTriangles(doc);
          if (currentTris <= acceptanceLimit) break;
          options.signal?.throwIfAborted();
          const nextRatio = Math.min(1, Math.max(0.001, targetPolycount / currentTris));
          await doc.transform(
            simplify({
              simplifier: safeSimplifier,
              ratio: nextRatio,
              error: fallbackError,
              lockBorder: false,
            }),
          );
        }
      }
      simplified = countDocumentTriangles(doc) < originalTriangles;
    }
  }

  options.signal?.throwIfAborted();
  const shouldNormalize =
    options.targetHeightMeters !== undefined || options.groundAndCenter === true;
  if (shouldNormalize) {
    const normalization = computeSceneNormalization(doc, {
      ...(options.targetHeightMeters !== undefined
        ? { targetHeightMeters: options.targetHeightMeters }
        : {}),
      groundAndCenter: options.groundAndCenter ?? options.targetHeightMeters !== undefined,
    });
    if (normalization) {
      applySceneNormalization(doc, normalization);
      if (sourceDocForEquivalence) applySceneNormalization(sourceDocForEquivalence, normalization);
    }
  }

  // Probe bytes before native decoding. The optimizer only transcodes still raster textures.
  const sharpFn = options._sharpOverride !== undefined ? options._sharpOverride : loadSharpModule();
  const textures = doc.getRoot().listTextures();
  const dataTextures = listDataTextures(doc);
  const normalTextures = listNormalTextures(doc);
  let texturesResized = 0;
  let texturesEncodedWebp = 0;
  let observedMaxTextureDim = 0;
  let warnedMissingSharp = false;
  for (const tex of textures) {
    options.signal?.throwIfAborted();
    const rawImage = tex.getImage();
    if (!rawImage?.byteLength) continue;
    let inputDimension = 0;
    try {
      const probe = probeImageBytes(rawImage, { stillOnly: true });
      inputDimension = Math.max(probe.width, probe.height);
      if (probe.mediaType !== tex.getMimeType().toLowerCase()) throw new Error("Embedded image MIME mismatch");
      const needsResize = inputDimension > maxTextureDimension;
      const wantsWebp =
        (textureEncoding === "webp" && (probe.mediaType !== "image/webp" || needsResize)) ||
        (options.convertResizedToWebp === true && needsResize);
      if (!needsResize && !wantsWebp) {
        observedMaxTextureDim = Math.max(observedMaxTextureDim, inputDimension);
        continue;
      }
      if (!sharpFn) {
        if (!warnedMissingSharp) {
          warnings.push("sharp native module unavailable; preserved original embedded textures.");
          warnedMissingSharp = true;
        }
        observedMaxTextureDim = Math.max(observedMaxTextureDim, inputDimension);
        continue;
      }

      const inputOpts = { limitInputPixels: MAX_IMAGE_PIXELS };
      let pipeline = sharpFn(rawImage, inputOpts);
      if (needsResize) {
        pipeline = pipeline.resize({
          width: maxTextureDimension,
          height: maxTextureDimension,
          fit: "inside",
          withoutEnlargement: true,
          ...(sharpFn.kernel?.lanczos3 ? { kernel: sharpFn.kernel.lanczos3 } : {}),
        });
      }
      const mime = wantsWebp ? "image/webp" : probe.mediaType;
      const isDataTexture = dataTextures.has(tex);
      const isNormalTexture = normalTextures.has(tex);
      // Renormalize resized normal-only maps so Lanczos filtering does not shrink tangent-space unit vectors.
      if (needsResize && isNormalTexture && typeof pipeline.ensureAlpha === "function" && typeof pipeline.raw === "function") {
        const rawDecoded = await pipeline.ensureAlpha().raw().toBuffer({ resolveWithObject: true });
        const px = new Uint8Array(rawDecoded.data.buffer, rawDecoded.data.byteOffset, rawDecoded.data.byteLength);
        for (let o = 0; o < px.length; o += 4) {
          const nx = (px[o]! / 255) * 2 - 1;
          const ny = (px[o + 1]! / 255) * 2 - 1;
          const nz = Math.max(1e-4, (px[o + 2]! / 255) * 2 - 1);
          const invLen = 1 / Math.hypot(nx, ny, nz);
          px[o] = Math.max(0, Math.min(255, Math.round((nx * invLen * 0.5 + 0.5) * 255)));
          px[o + 1] = Math.max(0, Math.min(255, Math.round((ny * invLen * 0.5 + 0.5) * 255)));
          px[o + 2] = Math.max(0, Math.min(255, Math.round((nz * invLen * 0.5 + 0.5) * 255)));
        }
        pipeline = sharpFn(px, {
          raw: { width: rawDecoded.info.width, height: rawDecoded.info.height, channels: rawDecoded.info.channels },
        });
      }
      let outBuf: Buffer;
      if (mime === "image/webp") {
        outBuf = await pipeline.webp({ quality: 85, effort: 4, lossless: isDataTexture, exact: isDataTexture }).toBuffer();
      } else if (mime === "image/jpeg") {
        outBuf = await pipeline.jpeg({ quality: 90 }).toBuffer();
      } else {
        outBuf = await pipeline.png({ compressionLevel: 6 }).toBuffer();
      }
      options.signal?.throwIfAborted();
      if (!needsResize && outBuf.byteLength >= rawImage.byteLength) {
        observedMaxTextureDim = Math.max(observedMaxTextureDim, inputDimension);
        continue;
      }

      const outMeta = await sharpFn(outBuf, inputOpts).metadata();
      const dimension = Math.max(outMeta.width ?? 0, outMeta.height ?? 0);
      if (dimension < 1 || dimension > maxTextureDimension) throw new Error("Texture output exceeds its dimension budget");
      tex.setImage(new Uint8Array(outBuf.buffer, outBuf.byteOffset, outBuf.byteLength)).setMimeType(mime);
      if (needsResize) texturesResized += 1;
      if (mime === "image/webp") texturesEncodedWebp += 1;
      observedMaxTextureDim = Math.max(observedMaxTextureDim, dimension);
    } catch (err) {
      options.signal?.throwIfAborted();
      observedMaxTextureDim = Math.max(observedMaxTextureDim, inputDimension);
      warnings.push(`Preserved original texture "${tex.getName() || "unnamed"}": ${
        err instanceof Error ? err.message : String(err)
      }`);
    }
  }

  if (doc.getRoot().listTextures().some((tex) => tex.getMimeType().toLowerCase() === "image/webp")) {
    doc.createExtension(EXTTextureWebP).setRequired(true);
  }

  options.signal?.throwIfAborted();
  for (const name of [...MESHOPT_EXTENSIONS, DRACO_EXTENSION]) doc.disposeExtension(name);
  await doc.transform(
    prune({ keepAttributes: true, keepSolidTextures: true, keepLeaves: true, propertyTypes: [PropertyType.ACCESSOR, PropertyType.BUFFER] }),
  );
  if (doc.getRoot().listBuffers().length > 1) await doc.transform(unpartition());

  const outputTriangles = countDocumentTriangles(doc);
  const effectiveDracoEncoder =
    options._dracoEncoderOverride !== undefined ? options._dracoEncoderOverride : dracoEncoder;
  let outBytes: Uint8Array | undefined;
  let rigEquivalence: RiggedGlbEquivalenceResult | undefined;
  let dracoFallbackReason: string | null = null;
  if (wantDraco && outputTriangles > 0) {
    if (typeof effectiveDracoEncoder === "object" && effectiveDracoEncoder) {
      const scope = scopeDracoEncoder(effectiveDracoEncoder);
      io.registerDependencies({ "draco3d.encoder": scope.binding });
      try {
        // The Draco transform welds/reindexes the working document before encoding.
        // Keep the validated uncompressed candidate untouched if the encoded version fails.
        const candidateDoc = sourceDocForEquivalence ? cloneDocument(doc) : doc;
        await candidateDoc.transform(draco({ quantizeGeneric: 16 }));
        options.signal?.throwIfAborted();
        const candidate = await io.writeBinary(candidateDoc);
        const report = inspectGlbBuffer(candidate);
        const coverage = inspectGlbDracoCoverage(candidate);
        if (report.geometryVerified && report.extensionsUsed?.includes(DRACO_EXTENSION) &&
            report.triangleCount === outputTriangles && (!options.requireDraco || coverage.fullCoverage)) {
          if (sourceDocForEquivalence) {
            const decodedCandidate = await readOptimizationDocument(io, candidate);
            validateOptimizationGeometry(decodedCandidate);
            const eq = verifyRiggedGlbEquivalence(sourceDocForEquivalence, decodedCandidate, {
              dracoCompressed: true,
            });
            if (eq.equivalent) {
              outBytes = candidate;
              rigEquivalence = eq;
            } else {
              dracoFallbackReason = eq.reasons.join("; ");
            }
          } else {
            outBytes = candidate;
          }
        }
      } catch (error) {
        options.signal?.throwIfAborted();
        if (error instanceof Error) dracoFallbackReason = error.message;
      } finally {
        scope.release();
      }
      if (!outBytes) {
        if (options.requireDraco && !sourceDocForEquivalence) {
          throw new Error(
            `Required Draco compression failed to produce verified full-coverage output${dracoFallbackReason ? `: ${dracoFallbackReason}` : ""}`,
          );
        }
        warnings.push(
          dracoFallbackReason
            ? `Kept uncompressed geometry because Draco failed rigged/animated equivalence gate: ${dracoFallbackReason}`
            : "Kept uncompressed geometry when Draco did not preserve the mesh.",
        );
      }
    } else {
      if (options.requireDraco && !sourceDocForEquivalence) {
        throw new Error("Draco WASM encoder is unavailable; cannot produce required Draco-compressed GLB");
      }
      warnings.push("Draco WASM encoder unavailable; wrote uncompressed GLB geometry.");
    }
  }
  const dracoEncoded = outBytes !== undefined;
  options.signal?.throwIfAborted();
  if (!outBytes) {
    doc.disposeExtension(DRACO_EXTENSION);
    outBytes = await io.writeBinary(doc);
    if (sourceDocForEquivalence) {
      const decodedUncompressed = await readOptimizationDocument(io, outBytes);
      validateOptimizationGeometry(decodedUncompressed);
      const eq = verifyRiggedGlbEquivalence(sourceDocForEquivalence, decodedUncompressed, {
        dracoCompressed: false,
      });
      if (!eq.equivalent) {
        throw new Error(`Rigged/animated GLB failed semantic equivalence gate: ${eq.reasons.join("; ")}`);
      }
      rigEquivalence = eq;
    }
  }
  options.signal?.throwIfAborted();
  const dracoCoverage = inspectGlbDracoCoverage(outBytes);
  const textureAudit = inspectGlbTextureAudit(outBytes);

  return {
    bytes: outBytes,
    originalTriangles,
    outputTriangles,
    originalBytes: inputUint8.byteLength,
    outputBytes: outBytes.byteLength,
    dracoEncoded,
    dracoCoverage,
    textures: textureAudit,
    simplified,
    texturesResized,
    texturesEncodedWebp,
    maxTextureDimension: observedMaxTextureDim,
    durationMs: Math.max(0, Date.now() - startedAt),
    warnings,
    ...(rigEquivalence ? { rigEquivalence } : {}),
  };
}

/**
 * Counts geometric open boundary edges (`geoOpenEdges`) across all triangle primitives in a GLB
 * (including Draco-compressed GLBs) by snapping 3D vertex positions to `eps`.
 * A watertight mesh with zero cracks returns `0`.
 */
export async function countGlbGeoOpenEdges(bytes: Uint8Array, eps = 1e-5): Promise<number> {
  if (!Number.isFinite(eps) || eps <= 0) throw new Error("Invalid edge snap tolerance");
  const { io } = await createConfiguredNodeIO(false);
  const input = bytes instanceof Uint8Array
    ? new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength)
    : new Uint8Array(bytes);
  const doc = await readOptimizationDocument(io, input);
  validateOptimizationGeometry(doc);
  const invEps = 1 / eps;
  let openEdges = 0;

  for (const mesh of doc.getRoot().listMeshes()) {
    for (const prim of mesh.listPrimitives()) {
      if (prim.getMode() !== 4) continue;
      const pos = prim.getAttribute("POSITION");
      if (!pos) continue;
      const vCount = pos.getCount();
      const posKeyByVertex = new Int32Array(vCount);
      const spatialIds = new Map<string, number>();
      let nextSpatialId = 0;
      const elem: [number, number, number] = [0, 0, 0];
      for (let i = 0; i < vCount; i++) {
        pos.getElement(i, elem);
        const key = `${Math.round(elem[0] * invEps)},${Math.round(elem[1] * invEps)},${Math.round(elem[2] * invEps)}`;
        let sid = spatialIds.get(key);
        if (sid === undefined) {
          sid = nextSpatialId++;
          spatialIds.set(key, sid);
        }
        posKeyByVertex[i] = sid;
      }

      const indices = prim.getIndices();
      const idxCount = indices ? indices.getCount() : vCount;
      const edgeCounts = new Map<string, number>();
      const addEdge = (a: number, b: number) => {
        if (a === b) return;
        const lo = a < b ? a : b;
        const hi = a < b ? b : a;
        const k = `${lo}:${hi}`;
        edgeCounts.set(k, (edgeCounts.get(k) ?? 0) + 1);
      };
      for (let i = 0; i + 2 < idxCount; i += 3) {
        const i0 = indices ? indices.getScalar(i) : i;
        const i1 = indices ? indices.getScalar(i + 1) : i + 1;
        const i2 = indices ? indices.getScalar(i + 2) : i + 2;
        const a = posKeyByVertex[i0]!;
        const b = posKeyByVertex[i1]!;
        const c = posKeyByVertex[i2]!;
        addEdge(a, b);
        addEdge(b, c);
        addEdge(c, a);
      }
      for (const count of edgeCounts.values()) {
        if (count === 1) openEdges += 1;
      }
    }
  }
  return openEdges;
}
