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
  type Skin,
  type Texture,
  type GLTF,
  type ReaderContext,
} from "@gltf-transform/core";
import {
  ALL_EXTENSIONS,
  EXTTextureWebP,
  KHRDracoMeshCompression,
} from "@gltf-transform/extensions";
import { draco, prune, simplify, unpartition, weld } from "@gltf-transform/functions";
import { MeshoptDecoder, MeshoptSimplifier } from "meshoptimizer";
import {
  MODEL3D_DRACO_DEFAULT,
  MODEL3D_HERO_POLYCOUNT,
  MODEL3D_STANDARD_POLYCOUNT,
  MODEL3D_TARGET_TEXTURE_SIZE,
  type ActorBudgetTier,
  type Model3dAssetTier,
} from "@pressmake/protocol";
import { MAX_DRACO_OUTPUT_BYTES, MAX_DRACO_TRIANGLES, MAX_DRACO_VERTICES } from "@pressmake/three-runtime/draco-wasm";
import { decodeDracoPrimitive, DRACO_EXTENSION, getDracoDecoderModule, getDracoEncoderModule, inspectGlbBuffer, readGlbDocument, type GlbBounds } from "./glb.js";
import { MESHOPT_EXTENSIONS } from "./gltf-accessors.js";
import { MAX_IMAGE_PIXELS, probeImageBytes } from "./image-probe.js";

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
  /(?:^|[^a-z0-9])(race[-_\s]?car|racing[-_\s]?car|sports[-_\s]?car|supercar|kart|go[-_\s]?kart|racer|starfighter|spaceship|starship|battleship|warship|flagship|speedboat|sailboat|yacht|pirate[-_\s]?ship|mecha|mech|fighter[-_\s]?jet|chariot|hovercraft|player[-_\s]?(?:car|vehicle|ship|boat|craft|bike|tank)|hero[-_\s]?(?:car|vehicle|ship|boat|craft|bike|tank))(?:$|[^a-z0-9])/i;
const HERO_VEHICLE_CJK_RE =
  /赛车|跑车|超跑|卡丁车|战车|飞船|星舰|战机|战舰|旗舰|帆船|快艇|海盗船|机甲|座驾|摩托艇|主舰/;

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
  webp(opts: { quality: number; effort?: number; lossless?: boolean; exact?: boolean }): SharpPipelineLike;
  png(opts?: { compressionLevel?: number }): SharpPipelineLike;
  jpeg(opts?: { quality?: number }): SharpPipelineLike;
  toBuffer(): Promise<Buffer>;
}

interface SharpFactoryLike {
  (input: Buffer | Uint8Array, opts?: { limitInputPixels: number }): SharpPipelineLike;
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
function scopeDracoEncoder(module: object) {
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

async function createConfiguredNodeIO(wantEncoder: boolean): Promise<{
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

async function readOptimizationDocument(io: NodeIO, bytes: Uint8Array): Promise<Document> {
  const { doc, binary } = readGlbDocument(Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength));
  const json = doc as unknown as GLTF.IGLTF;
  checkOptimizationLayout(json, binary?.length ?? 0);
  const bin = binary && (binary.buffer instanceof ArrayBuffer
    ? new Uint8Array(binary.buffer, binary.byteOffset, binary.byteLength)
    : Uint8Array.from(binary));
  return io.readJSON({ json, resources: bin ? { [GLB_BUFFER]: bin } : {} });
}

function validateOptimizationGeometry(doc: Document): void {
  let vertices = 0;
  let elements = 0;
  const skinsByMesh = new Map<Mesh, Skin[]>();
  for (const node of doc.getRoot().listNodes()) {
    const mesh = node.getMesh();
    const skin = node.getSkin();
    if (mesh && skin) {
      const list = skinsByMesh.get(mesh);
      if (list) list.push(skin);
      else skinsByMesh.set(mesh, [skin]);
    }
  }
  for (const mesh of doc.getRoot().listMeshes()) {
    const boundSkins = skinsByMesh.get(mesh) ?? [];
    let meshHasSkinningPrims = false;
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
      const semantics = prim.listSemantics();
      const jointSets = new Set<string>();
      const weightSets = new Set<string>();
      for (const semantic of semantics) {
        if (/^JOINTS_\d+$/.test(semantic)) jointSets.add(semantic.slice(7));
        else if (/^WEIGHTS_\d+$/.test(semantic)) weightSets.add(semantic.slice(8));
      }
      for (const idx of jointSets) {
        if (!weightSets.has(idx)) {
          throw new Error(`Malformed GLB: JOINTS_${idx} has no paired WEIGHTS_${idx} attribute`);
        }
      }
      for (const idx of weightSets) {
        if (!jointSets.has(idx)) {
          throw new Error(`Malformed GLB: WEIGHTS_${idx} has no paired JOINTS_${idx} attribute`);
        }
      }
      if (jointSets.size > 0) {
        meshHasSkinningPrims = true;
        if (boundSkins.length === 0) {
          throw new Error("Malformed GLB: mesh primitive has JOINTS/WEIGHTS attributes unbound to any skin");
        }
        const sortedSets = [...jointSets].sort((a, b) => Number(a) - Number(b));
        const pairs = sortedSets.map((idx) => {
          const jAcc = prim.getAttribute(`JOINTS_${idx}`);
          const wAcc = prim.getAttribute(`WEIGHTS_${idx}`);
          if (!jAcc || !wAcc || jAcc.getType() !== "VEC4" || wAcc.getType() !== "VEC4") {
            throw new Error(`Malformed GLB: invalid JOINTS_${idx}/WEIGHTS_${idx} accessor type`);
          }
          return { jAcc, wAcc };
        });
        const minJointCount = Math.min(...boundSkins.map((s) => s.listJoints().length));
        if (minJointCount < 1) {
          throw new Error("Malformed GLB: bound skin has zero joints");
        }
        const jElem: [number, number, number, number] = [0, 0, 0, 0];
        const wElem: [number, number, number, number] = [0, 0, 0, 0];
        for (let v = 0; v < count; v++) {
          let sum = 0;
          for (const { jAcc, wAcc } of pairs) {
            jAcc.getElement(v, jElem);
            wAcc.getElement(v, wElem);
            for (let c = 0; c < 4; c++) {
              const w = wElem[c]!;
              const j = jElem[c]!;
              if (!Number.isFinite(w) || w < -1e-6) {
                throw new Error("Malformed GLB: negative or non-finite skinning weight");
              }
              if (w > 1e-6) {
                if (!Number.isInteger(j) || j < 0 || j >= minJointCount) {
                  throw new Error(`Malformed GLB: skin joint index ${j} out of bounds (joints=${minJointCount})`);
                }
                sum += w;
              }
            }
          }
          if (sum <= 1e-4) {
            throw new Error("Malformed GLB: skinned vertex has zero total bone weight");
          }
        }
      }
    }
    if (boundSkins.length > 0 && !meshHasSkinningPrims) {
      throw new Error("Malformed GLB: skinned mesh is missing JOINTS_0/WEIGHTS_0 attributes");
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

function countDocumentTriangles(doc: Document): number {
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

  const visitNode = (node: GltfNode) => {
    const mesh = node.getMesh();
    if (mesh) {
      const m = node.getWorldMatrix();
      for (const prim of mesh.listPrimitives()) {
        const pos = prim.getAttribute("POSITION");
        if (!pos) continue;
        const count = pos.getCount();
        checkedPositions += count;
        if (checkedPositions > MAX_DRACO_VERTICES) throw new Error("GLB scene exceeds its position budget");
        const elem: [number, number, number] = [0, 0, 0];
        for (let i = 0; i < count; i++) {
          pos.getElement(i, elem);
          const x = elem[0];
          const y = elem[1];
          const z = elem[2];
          const wx = m[0]! * x + m[4]! * y + m[8]! * z + m[12]!;
          const wy = m[1]! * x + m[5]! * y + m[9]! * z + m[13]!;
          const wz = m[2]! * x + m[6]! * y + m[10]! * z + m[14]!;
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

function normalizeSceneHeightAndOrigin(
  doc: Document,
  opts: { targetHeightMeters?: number; groundAndCenter: boolean; skinnedBounds?: GlbBounds },
): NormalizationTransformApplied | null {
  const root = doc.getRoot();
  const scene = root.getDefaultScene() ?? root.listScenes()[0];
  if (!scene) throw new Error("GLB normalization requires a scene with geometry");

  const bounds = opts.skinnedBounds ?? computeSceneWorldBounds(scene);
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
      .setTranslation([tx, ty, tz]);
    for (const child of firstChildren) {
      sharedWrapper.addChild(child);
    }
    for (const { scene: item } of sceneRoots) {
      item.addChild(sharedWrapper);
    }
    return { scale, translation: [tx, ty, tz] };
  }

  const wrappers = new Map<GltfNode, GltfNode>();
  for (const { scene: item, children } of sceneRoots) {
    for (const child of children) {
      let wrapper = wrappers.get(child);
      if (!wrapper) {
        wrapper = doc.createNode("pm_normalized_root").setScale([scale, scale, scale]).setTranslation([tx, ty, tz]);
        wrapper.addChild(child);
        wrappers.set(child, wrapper);
      }
      item.addChild(wrapper);
    }
  }
  return { scale, translation: [tx, ty, tz] };
}

export interface RiggedGlbEquivalenceOptions {
  /** Tolerance for inverse-bind matrices and joint rest transforms (default 1e-4). */
  readonly matrixTolerance?: number;
  /** Tolerance for per-vertex weight sums & attribute comparisons (default 1e-4 uncompressed, 1e-2 Draco). */
  readonly attributeTolerance?: number;
  /** Tolerance for animation keyframe times and values (default 1e-4). */
  readonly animationTolerance?: number;
  /** True when `derivedDoc` was decoded from Draco (vertex/index ordering may be permuted). */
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

function buildLogicalNodeIds(doc: Document): Map<GltfNode, string> {
  const ids = new Map<GltfNode, string>();
  const root = doc.getRoot();
  const visit = (node: GltfNode, parentPath: string, siblingOrdinal: number): void => {
    const isWrapper = node.getName() === "pm_normalized_root";
    const children = node.listChildren();
    if (isWrapper) {
      const nameCounts = new Map<string, number>();
      for (const child of children) {
        const key = child.getName() || "__unnamed__";
        const ord = nameCounts.get(key) ?? 0;
        nameCounts.set(key, ord + 1);
        visit(child, parentPath, ord);
      }
      return;
    }
    const label = `${node.getName() || "__unnamed__"}#${siblingOrdinal}`;
    const full = parentPath ? `${parentPath}/${label}` : label;
    if (!ids.has(node)) ids.set(node, full);
    const nameCounts = new Map<string, number>();
    for (const child of children) {
      const key = child.getName() || "__unnamed__";
      const ord = nameCounts.get(key) ?? 0;
      nameCounts.set(key, ord + 1);
      visit(child, full, ord);
    }
  };
  for (const scene of root.listScenes()) {
    const nameCounts = new Map<string, number>();
    for (const child of scene.listChildren()) {
      const key = child.getName() || "__unnamed__";
      const ord = nameCounts.get(key) ?? 0;
      nameCounts.set(key, ord + 1);
      visit(child, "", ord);
    }
  }
  for (const node of root.listNodes()) {
    if (!ids.has(node) && node.getName() !== "pm_normalized_root") {
      ids.set(node, `__orphan__/${node.getName() || "__unnamed__"}`);
    }
  }
  return ids;
}

function readPrimitiveSkinSets(prim: Primitive): Array<{
  readonly suffix: string;
  readonly joints: Accessor;
  readonly weights: Accessor;
}> {
  const suffixes = prim
    .listSemantics()
    .filter((s) => /^JOINTS_\d+$/.test(s))
    .map((s) => s.slice(7))
    .sort((a, b) => Number(a) - Number(b));
  const sets: Array<{ suffix: string; joints: Accessor; weights: Accessor }> = [];
  for (const suffix of suffixes) {
    const joints = prim.getAttribute(`JOINTS_${suffix}`);
    const weights = prim.getAttribute(`WEIGHTS_${suffix}`);
    if (joints && weights) sets.push({ suffix, joints, weights });
  }
  return sets;
}

function collectVertexJointWeightMap(
  sets: ReturnType<typeof readPrimitiveSkinSets>,
  vertexIndex: number,
): Map<number, number> {
  const map = new Map<number, number>();
  const jElem: [number, number, number, number] = [0, 0, 0, 0];
  const wElem: [number, number, number, number] = [0, 0, 0, 0];
  for (const { joints, weights } of sets) {
    joints.getElement(vertexIndex, jElem);
    weights.getElement(vertexIndex, wElem);
    for (let c = 0; c < 4; c++) {
      const w = wElem[c]!;
      if (w > 1e-6) {
        const j = Math.round(jElem[c]!);
        map.set(j, (map.get(j) ?? 0) + w);
      }
    }
  }
  return map;
}

function computeJointWeightL1Distance(a: Map<number, number>, b: Map<number, number>): number {
  let diff = 0;
  const seen = new Set<number>();
  for (const [j, wa] of a.entries()) {
    seen.add(j);
    diff += Math.abs(wa - (b.get(j) ?? 0));
  }
  for (const [j, wb] of b.entries()) {
    if (!seen.has(j)) diff += Math.abs(wb);
  }
  return diff;
}

function computePrimitiveSkinStats(
  prim: Primitive,
  jointCount: number,
): {
  readonly triangles: number;
  readonly surfaceArea: number;
  readonly jointMass: Float64Array;
  readonly min: [number, number, number];
  readonly max: [number, number, number];
  readonly maxWeightSumError: number;
  readonly outOfRangeJoint: boolean;
} {
  const pos = prim.getAttribute("POSITION")!;
  const vCount = pos.getCount();
  const sets = readPrimitiveSkinSets(prim);
  const jointMass = new Float64Array(Math.max(1, jointCount));
  const min: [number, number, number] = [Infinity, Infinity, Infinity];
  const max: [number, number, number] = [-Infinity, -Infinity, -Infinity];
  const p: [number, number, number] = [0, 0, 0];
  const jElem: [number, number, number, number] = [0, 0, 0, 0];
  const wElem: [number, number, number, number] = [0, 0, 0, 0];
  let maxWeightSumError = 0;
  let outOfRangeJoint = false;

  const perVertJointMaps: Array<Map<number, number>> = new Array(vCount);
  for (let v = 0; v < vCount; v++) {
    pos.getElement(v, p);
    if (p[0] < min[0]) min[0] = p[0];
    if (p[1] < min[1]) min[1] = p[1];
    if (p[2] < min[2]) min[2] = p[2];
    if (p[0] > max[0]) max[0] = p[0];
    if (p[1] > max[1]) max[1] = p[1];
    if (p[2] > max[2]) max[2] = p[2];

    const map = new Map<number, number>();
    let sum = 0;
    for (const { joints, weights } of sets) {
      joints.getElement(v, jElem);
      weights.getElement(v, wElem);
      for (let c = 0; c < 4; c++) {
        const w = wElem[c]!;
        const j = jElem[c]!;
        if (w > 1e-6) {
          if (!Number.isInteger(j) || j < 0 || j >= jointCount) {
            outOfRangeJoint = true;
          } else {
            map.set(j, (map.get(j) ?? 0) + w);
          }
          sum += w;
        }
      }
    }
    if (sets.length > 0) {
      maxWeightSumError = Math.max(maxWeightSumError, Math.abs(sum - 1));
    }
    perVertJointMaps[v] = map;
  }

  const indices = prim.getIndices();
  const idxCount = indices ? indices.getCount() : vCount;
  const triangles = countPrimitiveTriangles(prim);
  let surfaceArea = 0;
  let totalMass = 0;
  const a: [number, number, number] = [0, 0, 0];
  const b: [number, number, number] = [0, 0, 0];
  const c: [number, number, number] = [0, 0, 0];

  if (prim.getMode() === 4) {
    for (let i = 0; i + 2 < idxCount; i += 3) {
      const i0 = indices ? indices.getScalar(i) : i;
      const i1 = indices ? indices.getScalar(i + 1) : i + 1;
      const i2 = indices ? indices.getScalar(i + 2) : i + 2;
      pos.getElement(i0, a);
      pos.getElement(i1, b);
      pos.getElement(i2, c);
      const abx = b[0] - a[0], aby = b[1] - a[1], abz = b[2] - a[2];
      const acx = c[0] - a[0], acy = c[1] - a[1], acz = c[2] - a[2];
      const cx = aby * acz - abz * acy;
      const cy = abz * acx - abx * acz;
      const cz = abx * acy - aby * acx;
      const area = Math.max(1e-8, 0.5 * Math.hypot(cx, cy, cz));
      surfaceArea += area;
      const share = area / 3;
      for (const vi of [i0, i1, i2]) {
        const vm = perVertJointMaps[vi]!;
        for (const [j, w] of vm.entries()) {
          const m = share * w;
          jointMass[j] = (jointMass[j] ?? 0) + m;
          totalMass += m;
        }
      }
    }
  }
  if (totalMass > 0) {
    for (let j = 0; j < jointMass.length; j++) jointMass[j] = jointMass[j]! / totalMass;
  }

  return { triangles, surfaceArea, jointMass, min, max, maxWeightSumError, outOfRangeJoint };
}

/**
 * Deterministic semantic equivalence gate for rigged, morph-targeted, and animated GLBs.
 * Compares skin attachments, joint count/order/hierarchy/bind-pose/inverse-bind matrices,
 * paired `JOINTS_n`/`WEIGHTS_n` validity & triangle-weighted joint distributions (vertex-order
 * invariant for Draco round-trips), morph targets & default weights, and every `.animations`
 * clip's channels, target identities, paths, interpolation, keyframe times, and value bounds.
 */
export function verifyRiggedGlbEquivalence(
  sourceDoc: Document,
  derivedDoc: Document,
  options: RiggedGlbEquivalenceOptions = {},
): RiggedGlbEquivalenceResult {
  const matTol = options.matrixTolerance ?? 1e-4;
  const animTol = options.animationTolerance ?? 1e-4;
  const isDraco = options.dracoCompressed === true;
  const attrTol = options.attributeTolerance ?? (isDraco ? 1.5e-2 : 1e-4);
  const reasons: string[] = [];

  const srcNodeIds = buildLogicalNodeIds(sourceDoc);
  const dstNodeIds = buildLogicalNodeIds(derivedDoc);

  const srcSkins = sourceDoc.getRoot().listSkins();
  const dstSkins = derivedDoc.getRoot().listSkins();
  let totalJoints = 0;
  let maxIbmError = 0;
  let maxWeightSumError = 0;
  let maxVertexPositionError = 0;
  let maxAnimationValueError = 0;
  let totalMorphTargets = 0;
  let totalChannels = 0;

  if (srcSkins.length !== dstSkins.length) {
    reasons.push(`Skin count mismatch: source=${srcSkins.length}, derived=${dstSkins.length}`);
  } else {
    for (let si = 0; si < srcSkins.length; si++) {
      const srcSkin = srcSkins[si]!;
      const dstSkin = dstSkins[si]!;
      const srcJoints = srcSkin.listJoints();
      const dstJoints = dstSkin.listJoints();
      totalJoints += srcJoints.length;

      if (srcJoints.length !== dstJoints.length) {
        reasons.push(`Skin[${si}] joint count mismatch: source=${srcJoints.length}, derived=${dstJoints.length}`);
        continue;
      }

      const srcSkelName = srcSkin.getSkeleton()?.getName() ?? null;
      const dstSkelName = dstSkin.getSkeleton()?.getName() ?? null;
      if (srcSkelName !== dstSkelName) {
        reasons.push(`Skin[${si}] skeleton root mismatch: source=${String(srcSkelName)}, derived=${String(dstSkelName)}`);
      }

      const srcJointIndex = new Map<GltfNode, number>();
      const dstJointIndex = new Map<GltfNode, number>();
      srcJoints.forEach((n, idx) => srcJointIndex.set(n, idx));
      dstJoints.forEach((n, idx) => dstJointIndex.set(n, idx));

      for (let ji = 0; ji < srcJoints.length; ji++) {
        const sj = srcJoints[ji]!;
        const dj = dstJoints[ji]!;
        if (sj.getName() !== dj.getName()) {
          reasons.push(`Skin[${si}].joints[${ji}] name/order mismatch: source="${sj.getName()}", derived="${dj.getName()}"`);
          break;
        }
        const sParent = sj.getParentNode();
        const dParent = dj.getParentNode();
        const sParentJointIdx = sParent ? (srcJointIndex.get(sParent) ?? -1) : -1;
        const dParentJointIdx = dParent ? (dstJointIndex.get(dParent) ?? -1) : -1;
        if (sParentJointIdx !== dParentJointIdx) {
          reasons.push(`Skin[${si}].joints[${ji}] ("${sj.getName()}") parent hierarchy changed`);
          break;
        }
        // Compare local bind pose TRS within tolerance
        const sT = sj.getTranslation(), dT = dj.getTranslation();
        const sR = sj.getRotation(), dR = dj.getRotation();
        const sS = sj.getScale(), dS = dj.getScale();
        for (let k = 0; k < 3; k++) {
          if (Math.abs(sT[k]! - dT[k]!) > matTol || Math.abs(sS[k]! - dS[k]!) > matTol) {
            reasons.push(`Skin[${si}].joints[${ji}] ("${sj.getName()}") local bind TRS drifted`);
            break;
          }
        }
        // Quaternions q and -q represent the same rotation
        let dot = 0;
        for (let k = 0; k < 4; k++) dot += sR[k]! * dR[k]!;
        const sign = dot < 0 ? -1 : 1;
        for (let k = 0; k < 4; k++) {
          if (Math.abs(sR[k]! - sign * dR[k]!) > matTol) {
            reasons.push(`Skin[${si}].joints[${ji}] ("${sj.getName()}") local bind rotation drifted`);
            break;
          }
        }
      }

      const srcIbm = srcSkin.getInverseBindMatrices();
      const dstIbm = dstSkin.getInverseBindMatrices();
      if (Boolean(srcIbm) !== Boolean(dstIbm)) {
        reasons.push(`Skin[${si}] inverseBindMatrices presence mismatch`);
      } else if (srcIbm && dstIbm) {
        if (srcIbm.getCount() !== dstIbm.getCount() || srcIbm.getCount() < srcJoints.length) {
          reasons.push(`Skin[${si}] inverseBindMatrices count mismatch: source=${srcIbm.getCount()}, derived=${dstIbm.getCount()}`);
        } else {
          const sMat = new Array<number>(16).fill(0);
          const dMat = new Array<number>(16).fill(0);
          for (let ji = 0; ji < srcJoints.length; ji++) {
            srcIbm.getElement(ji, sMat);
            dstIbm.getElement(ji, dMat);
            for (let k = 0; k < 16; k++) {
              const err = Math.abs(sMat[k]! - dMat[k]!);
              if (err > maxIbmError) maxIbmError = err;
            }
          }
          if (maxIbmError > matTol) {
            reasons.push(`Skin[${si}] inverseBindMatrices error ${maxIbmError.toExponential(2)} exceeds tolerance ${matTol}`);
          }
        }
      }
    }
  }

  // Verify mesh-to-skin attachments
  const srcSkinIdxMap = new Map<Skin, number>(srcSkins.map((s, i) => [s, i]));
  const dstSkinIdxMap = new Map<Skin, number>(dstSkins.map((s, i) => [s, i]));
  const srcSkinnedNodes = sourceDoc.getRoot().listNodes().filter((n) => n.getSkin() && n.getMesh());
  const dstSkinnedNodes = derivedDoc.getRoot().listNodes().filter((n) => n.getSkin() && n.getMesh());
  if (srcSkinnedNodes.length !== dstSkinnedNodes.length) {
    reasons.push(`Skinned mesh attachment count mismatch: source=${srcSkinnedNodes.length}, derived=${dstSkinnedNodes.length}`);
  } else {
    const dstByLogicalId = new Map<string, GltfNode>();
    for (const dn of dstSkinnedNodes) {
      const id = dstNodeIds.get(dn) ?? dn.getName();
      dstByLogicalId.set(id, dn);
    }
    for (let i = 0; i < srcSkinnedNodes.length; i++) {
      const sn = srcSkinnedNodes[i]!;
      const sid = srcNodeIds.get(sn) ?? sn.getName();
      const dn = dstByLogicalId.get(sid) ?? dstSkinnedNodes[i]!;
      if (srcSkinIdxMap.get(sn.getSkin()!) !== dstSkinIdxMap.get(dn.getSkin()!)) {
        reasons.push(`Node "${sn.getName()}" skin attachment index changed`);
      }
      if (sn.getMesh()!.listPrimitives().length !== dn.getMesh()!.listPrimitives().length) {
        reasons.push(`Skinned mesh "${sn.getMesh()!.getName()}" primitive count changed`);
      }
    }
  }

  // Verify skinned and morph-target meshes & primitives
  const srcMeshes = sourceDoc.getRoot().listMeshes();
  const dstMeshes = derivedDoc.getRoot().listMeshes();
  const meshToJointCount = new Map<Mesh, number>();
  for (const n of srcSkinnedNodes) {
    meshToJointCount.set(n.getMesh()!, n.getSkin()!.listJoints().length);
  }

  for (let mi = 0; mi < srcMeshes.length; mi++) {
    const srcMesh = srcMeshes[mi]!;
    const srcPrims = srcMesh.listPrimitives();
    const isDeformMesh =
      meshToJointCount.has(srcMesh) ||
      srcPrims.some(
        (p) =>
          p.listTargets().length > 0 ||
          p.listSemantics().some((s) => /^(?:JOINTS|WEIGHTS)_\d+$/.test(s)),
      );
    if (!isDeformMesh) continue;

    const dstMesh = dstMeshes[mi];
    if (!dstMesh) {
      reasons.push(`Missing derived deformed mesh[${mi}] ("${srcMesh.getName()}")`);
      continue;
    }

    // Default morph weights
    const srcDefaultWeights = srcMesh.getWeights();
    const dstDefaultWeights = dstMesh.getWeights();
    if (srcDefaultWeights.length !== dstDefaultWeights.length) {
      reasons.push(`Mesh[${mi}] default morph weights count mismatch: source=${srcDefaultWeights.length}, derived=${dstDefaultWeights.length}`);
    } else {
      for (let wi = 0; wi < srcDefaultWeights.length; wi++) {
        if (Math.abs(srcDefaultWeights[wi]! - dstDefaultWeights[wi]!) > matTol) {
          reasons.push(`Mesh[${mi}] default morph weight[${wi}] changed`);
          break;
        }
      }
    }

    const dstPrims = dstMesh.listPrimitives();
    if (srcPrims.length !== dstPrims.length) {
      reasons.push(`Mesh[${mi}] primitive count mismatch: source=${srcPrims.length}, derived=${dstPrims.length}`);
      continue;
    }

    const jointCount = meshToJointCount.get(srcMesh) ?? 0;

    for (let pi = 0; pi < srcPrims.length; pi++) {
      const sp = srcPrims[pi]!;
      const dp = dstPrims[pi]!;
      if (sp.getMode() !== dp.getMode()) {
        reasons.push(`Mesh[${mi}].prim[${pi}] mode mismatch`);
        continue;
      }

      const sPos = sp.getAttribute("POSITION");
      const dPos = dp.getAttribute("POSITION");
      if (!sPos || !dPos) {
        reasons.push(`Mesh[${mi}].prim[${pi}] missing POSITION attribute`);
        continue;
      }

      const srcSets = readPrimitiveSkinSets(sp);
      const dstSets = readPrimitiveSkinSets(dp);
      if (
        srcSets.length !== dstSets.length ||
        srcSets.some((s, idx) => s.suffix !== dstSets[idx]?.suffix)
      ) {
        reasons.push(`Mesh[${mi}].prim[${pi}] JOINTS/WEIGHTS attribute sets mismatch`);
        continue;
      }
      for (const ds of dstSets) {
        if (ds.joints.getCount() !== dPos.getCount() || ds.weights.getCount() !== dPos.getCount()) {
          reasons.push(`Mesh[${mi}].prim[${pi}] JOINTS_${ds.suffix}/WEIGHTS_${ds.suffix} count misaligned with POSITION`);
        }
      }

      const srcTargets = sp.listTargets();
      const dstTargets = dp.listTargets();
      totalMorphTargets += srcTargets.length;
      if (srcTargets.length !== dstTargets.length) {
        reasons.push(`Mesh[${mi}].prim[${pi}] morph target count mismatch: source=${srcTargets.length}, derived=${dstTargets.length}`);
      } else {
        for (let ti = 0; ti < srcTargets.length; ti++) {
          const sKeys = srcTargets[ti]!.listSemantics().slice().sort();
          const dKeys = dstTargets[ti]!.listSemantics().slice().sort();
          if (sKeys.join(",") !== dKeys.join(",")) {
            reasons.push(`Mesh[${mi}].prim[${pi}] morph target[${ti}] semantics changed`);
          }
          for (const key of dKeys) {
            if (dstTargets[ti]!.getAttribute(key)?.getCount() !== dPos.getCount()) {
              reasons.push(`Mesh[${mi}].prim[${pi}] morph target[${ti}].${key} count misaligned with POSITION`);
            }
          }
        }
      }

      const sStats = computePrimitiveSkinStats(sp, Math.max(1, jointCount));
      const dStats = computePrimitiveSkinStats(dp, Math.max(1, jointCount));
      if (dStats.outOfRangeJoint) {
        reasons.push(`Mesh[${mi}].prim[${pi}] derived joint index out of bounds`);
      }
      maxWeightSumError = Math.max(maxWeightSumError, dStats.maxWeightSumError);
      const weightSumLimit = isDraco ? Math.max(0.02, attrTol) : Math.max(1e-3, attrTol);
      if (srcSets.length > 0 && dStats.maxWeightSumError > weightSumLimit) {
        reasons.push(`Mesh[${mi}].prim[${pi}] derived weight sum error ${dStats.maxWeightSumError.toFixed(4)} exceeds ${weightSumLimit}`);
      }
      if (sStats.triangles !== dStats.triangles) {
        reasons.push(`Mesh[${mi}].prim[${pi}] triangle count mismatch: source=${sStats.triangles}, derived=${dStats.triangles}`);
      }

      const diag = Math.max(
        1e-3,
        Math.hypot(
          sStats.max[0] - sStats.min[0],
          sStats.max[1] - sStats.min[1],
          sStats.max[2] - sStats.min[2],
        ),
      );
      const posTol = isDraco ? Math.max(5e-3, diag * 5e-3) : matTol;
      const areaTol = isDraco ? 1e-2 : 1e-4;
      if (sStats.surfaceArea > 1e-6) {
        const relAreaErr = Math.abs(sStats.surfaceArea - dStats.surfaceArea) / sStats.surfaceArea;
        if (relAreaErr > areaTol) {
          reasons.push(`Mesh[${mi}].prim[${pi}] triangle surface area drifted by ${(relAreaErr * 100).toFixed(2)}%`);
        }
      }
      for (let axis = 0; axis < 3; axis++) {
        if (
          Math.abs(sStats.min[axis]! - dStats.min[axis]!) > posTol ||
          Math.abs(sStats.max[axis]! - dStats.max[axis]!) > posTol
        ) {
          reasons.push(`Mesh[${mi}].prim[${pi}] local bounds drifted beyond ${posTol.toFixed(4)}`);
          break;
        }
      }
      if (srcSets.length > 0) {
        let maxMassErr = 0;
        for (let j = 0; j < sStats.jointMass.length; j++) {
          const err = Math.abs(sStats.jointMass[j]! - dStats.jointMass[j]!);
          if (err > maxMassErr) maxMassErr = err;
        }
        if (maxMassErr > attrTol) {
          reasons.push(`Mesh[${mi}].prim[${pi}] joint-weight distribution drifted (maxDiff=${maxMassErr.toFixed(4)} > ${attrTol})`);
        }
      }

      // Per-vertex correspondence (exact order for uncompressed; spatial+attribute+morph match for Draco)
      if (!isDraco) {
        if (sPos.getCount() !== dPos.getCount()) {
          reasons.push(`Mesh[${mi}].prim[${pi}] uncompressed vertex count changed: source=${sPos.getCount()}, derived=${dPos.getCount()}`);
        } else {
          const spv: [number, number, number] = [0, 0, 0];
          const dpv: [number, number, number] = [0, 0, 0];
          for (let v = 0; v < sPos.getCount(); v++) {
            sPos.getElement(v, spv);
            dPos.getElement(v, dpv);
            const dist = Math.hypot(spv[0] - dpv[0], spv[1] - dpv[1], spv[2] - dpv[2]);
            if (dist > maxVertexPositionError) maxVertexPositionError = dist;
            if (dist > posTol) {
              reasons.push(`Mesh[${mi}].prim[${pi}] vertex[${v}] position drifted (${dist.toFixed(5)})`);
              break;
            }
            if (srcSets.length > 0) {
              const sMap = collectVertexJointWeightMap(srcSets, v);
              const dMap = collectVertexJointWeightMap(dstSets, v);
              if (computeJointWeightL1Distance(sMap, dMap) > attrTol * 4) {
                reasons.push(`Mesh[${mi}].prim[${pi}] vertex[${v}] skin weights drifted`);
                break;
              }
            }
          }
          // Check morph target deltas 1:1
          for (let ti = 0; ti < Math.min(srcTargets.length, dstTargets.length); ti++) {
            const sMorphPos = srcTargets[ti]!.getAttribute("POSITION");
            const dMorphPos = dstTargets[ti]!.getAttribute("POSITION");
            if (sMorphPos && dMorphPos && sMorphPos.getCount() === dMorphPos.getCount()) {
              for (let v = 0; v < sMorphPos.getCount(); v++) {
                sMorphPos.getElement(v, spv);
                dMorphPos.getElement(v, dpv);
                if (Math.hypot(spv[0] - dpv[0], spv[1] - dpv[1], spv[2] - dpv[2]) > posTol) {
                  reasons.push(`Mesh[${mi}].prim[${pi}] morph target[${ti}] delta[${v}] drifted`);
                  break;
                }
              }
            }
          }
        }
      } else {
        // Draco may permute vertex order. Build spatial buckets of source vertices and verify every derived
        // vertex matches a source vertex in position, joint-weight vector, AND morph target deltas!
        const bucketSize = Math.max(2e-3, posTol * 1.5);
        const invBucket = 1 / bucketSize;
        const buckets = new Map<string, number[]>();
        const sCount = sPos.getCount();
        const sPositions = new Float32Array(sCount * 3);
        const spv: [number, number, number] = [0, 0, 0];
        for (let v = 0; v < sCount; v++) {
          sPos.getElement(v, spv);
          sPositions[v * 3] = spv[0];
          sPositions[v * 3 + 1] = spv[1];
          sPositions[v * 3 + 2] = spv[2];
          const key = `${Math.floor(spv[0] * invBucket)},${Math.floor(spv[1] * invBucket)},${Math.floor(spv[2] * invBucket)}`;
          const arr = buckets.get(key);
          if (arr) arr.push(v);
          else buckets.set(key, [v]);
        }
        const dpv: [number, number, number] = [0, 0, 0];
        const smv: [number, number, number] = [0, 0, 0];
        const dmv: [number, number, number] = [0, 0, 0];
        const weightL1Limit = Math.max(0.03, attrTol * 4);
        const dCount = dPos.getCount();
        const sampleStep = dCount > 10_000 ? Math.ceil(dCount / 5_000) : 1;
        let vertexMismatchReason: string | null = null;

        for (let dv = 0; dv < dCount && !vertexMismatchReason; dv += sampleStep) {
          dPos.getElement(dv, dpv);
          const bx = Math.floor(dpv[0] * invBucket);
          const by = Math.floor(dpv[1] * invBucket);
          const bz = Math.floor(dpv[2] * invBucket);
          const dWeightMap = srcSets.length > 0 ? collectVertexJointWeightMap(dstSets, dv) : null;
          let matched = false;
          let bestDist = Infinity;

          for (let dx = -1; dx <= 1 && !matched; dx++) {
            for (let dy = -1; dy <= 1 && !matched; dy++) {
              for (let dz = -1; dz <= 1 && !matched; dz++) {
                const candidates = buckets.get(`${bx + dx},${by + dy},${bz + dz}`);
                if (!candidates) continue;
                for (const sv of candidates) {
                  const dist = Math.hypot(
                    sPositions[sv * 3]! - dpv[0],
                    sPositions[sv * 3 + 1]! - dpv[1],
                    sPositions[sv * 3 + 2]! - dpv[2],
                  );
                  if (dist < bestDist) bestDist = dist;
                  if (dist > posTol) continue;

                  if (dWeightMap) {
                    const sWeightMap = collectVertexJointWeightMap(srcSets, sv);
                    if (computeJointWeightL1Distance(sWeightMap, dWeightMap) > weightL1Limit) {
                      continue;
                    }
                  }
                  let morphOk = true;
                  for (let ti = 0; ti < Math.min(srcTargets.length, dstTargets.length); ti++) {
                    const sMorphPos = srcTargets[ti]!.getAttribute("POSITION");
                    const dMorphPos = dstTargets[ti]!.getAttribute("POSITION");
                    if (sMorphPos && dMorphPos) {
                      sMorphPos.getElement(sv, smv);
                      dMorphPos.getElement(dv, dmv);
                      if (Math.hypot(smv[0] - dmv[0], smv[1] - dmv[1], smv[2] - dmv[2]) > posTol) {
                        morphOk = false;
                        break;
                      }
                    }
                  }
                  if (morphOk) {
                    matched = true;
                    break;
                  }
                }
              }
            }
          }
          if (Number.isFinite(bestDist) && bestDist > maxVertexPositionError) {
            maxVertexPositionError = bestDist;
          }
          if (!matched) {
            vertexMismatchReason =
              srcTargets.length > 0
                ? `Mesh[${mi}].prim[${pi}] Draco vertex[${dv}] lost skin/morph target correspondence`
                : `Mesh[${mi}].prim[${pi}] Draco vertex[${dv}] lost skinning weight/position correspondence`;
          }
        }
        if (vertexMismatchReason) reasons.push(vertexMismatchReason);
      }
    }
  }

  // Verify animations (.animations)
  const srcAnims = sourceDoc.getRoot().listAnimations();
  const dstAnims = derivedDoc.getRoot().listAnimations();
  if (srcAnims.length !== dstAnims.length) {
    reasons.push(`Animation clip count mismatch: source=${srcAnims.length}, derived=${dstAnims.length}`);
  } else {
    for (let ai = 0; ai < srcAnims.length; ai++) {
      const sa = srcAnims[ai]!;
      const da = dstAnims[ai]!;
      if (sa.getName() !== da.getName()) {
        reasons.push(`Animation[${ai}] name mismatch: source="${sa.getName()}", derived="${da.getName()}"`);
      }
      const sChans = sa.listChannels();
      const dChans = da.listChannels();
      totalChannels += sChans.length;
      if (sChans.length !== dChans.length) {
        reasons.push(`Animation[${ai}] ("${sa.getName()}") channel count mismatch: source=${sChans.length}, derived=${dChans.length}`);
        continue;
      }

      const dChanByKey = new Map<string, typeof dChans[number]>();
      for (const dc of dChans) {
        const target = dc.getTargetNode();
        const key = `${target ? (dstNodeIds.get(target) ?? target.getName()) : "__null__"}::${dc.getTargetPath() ?? ""}`;
        dChanByKey.set(key, dc);
      }

      for (let ci = 0; ci < sChans.length; ci++) {
        const sc = sChans[ci]!;
        const sTarget = sc.getTargetNode();
        const sPath = sc.getTargetPath();
        const key = `${sTarget ? (srcNodeIds.get(sTarget) ?? sTarget.getName()) : "__null__"}::${sPath ?? ""}`;
        const dc = dChanByKey.get(key);
        if (!dc) {
          reasons.push(`Animation[${ai}] ("${sa.getName()}") lost channel target "${key}"`);
          continue;
        }
        const ss = sc.getSampler();
        const ds = dc.getSampler();
        if (!ss || !ds) {
          reasons.push(`Animation[${ai}] ("${sa.getName()}") channel "${key}" missing sampler`);
          continue;
        }
        if (ss.getInterpolation() !== ds.getInterpolation()) {
          reasons.push(`Animation[${ai}] channel "${key}" interpolation mismatch: source=${ss.getInterpolation()}, derived=${ds.getInterpolation()}`);
        }
        const sIn = ss.getInput();
        const dIn = ds.getInput();
        const sOut = ss.getOutput();
        const dOut = ds.getOutput();
        if (!sIn || !dIn || !sOut || !dOut) {
          reasons.push(`Animation[${ai}] channel "${key}" missing input/output keyframe accessor`);
          continue;
        }
        if (sIn.getCount() !== dIn.getCount() || sOut.getCount() !== dOut.getCount() || sOut.getElementSize() !== dOut.getElementSize()) {
          reasons.push(`Animation[${ai}] channel "${key}" keyframe count/type mismatch`);
          continue;
        }
        for (let k = 0; k < sIn.getCount(); k++) {
          const dt = Math.abs(sIn.getScalar(k) - dIn.getScalar(k));
          if (dt > animTol) {
            reasons.push(`Animation[${ai}] channel "${key}" keyframe time[${k}] drifted (${dt.toExponential(2)})`);
            break;
          }
        }
        const elemSize = sOut.getElementSize();
        const sElem = new Array<number>(elemSize).fill(0);
        const dElem = new Array<number>(elemSize).fill(0);
        for (let k = 0; k < sOut.getCount(); k++) {
          sOut.getElement(k, sElem);
          dOut.getElement(k, dElem);
          // For rotation quaternions, allow antipodal equivalence (q == -q)
          let sign = 1;
          if (sPath === "rotation" && elemSize === 4) {
            const dot = sElem[0]! * dElem[0]! + sElem[1]! * dElem[1]! + sElem[2]! * dElem[2]! + sElem[3]! * dElem[3]!;
            if (dot < 0) sign = -1;
          }
          for (let e = 0; e < elemSize; e++) {
            const err = Math.abs(sElem[e]! - sign * dElem[e]!);
            if (err > maxAnimationValueError) maxAnimationValueError = err;
          }
        }
        if (maxAnimationValueError > animTol) {
          reasons.push(`Animation[${ai}] channel "${key}" keyframe value error ${maxAnimationValueError.toExponential(2)} exceeds ${animTol}`);
        }
      }
    }
  }

  return {
    equivalent: reasons.length === 0,
    reasons,
    summary: {
      skinCount: srcSkins.length,
      totalJoints,
      animationCount: srcAnims.length,
      channelCount: totalChannels,
      morphTargetCount: totalMorphTargets,
      maxIbmError,
      maxWeightSumError,
      maxVertexPositionError,
      maxAnimationValueError,
    },
  };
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

export interface OptimizeGlbZeroBlenderOptions {
  targetPolycount?: number | undefined;
  maxTextureDimension?: number | undefined;
  draco?: boolean | undefined;
  targetHeightMeters?: number | undefined;
  groundAndCenter?: boolean | undefined;
  forceSimplify?: boolean | undefined;
  /** Retains existing topology when only normalizing dimensions or processing textures. */
  skipSimplify?: boolean | undefined;
  textureEncoding?: "webp" | "preserve" | undefined;
  simplifyError?: number | undefined;
  preserveDeformationGeometry?: boolean | undefined;
  signal?: AbortSignal | undefined;
  /** Internal test hook to simulate sharp unavailability (`null`) or inject a custom sharp factory. */
  _sharpOverride?: SharpFactoryLike | null | undefined;
}

export interface OptimizeGlbZeroBlenderResult {
  bytes: Uint8Array;
  originalTriangles: number;
  outputTriangles: number;
  originalBytes: number;
  outputBytes: number;
  dracoEncoded: boolean;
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
        for (const fallbackError of [0.01, 0.05]) {
          if (fallbackError <= simplifyError) continue;
          const currentTris = countDocumentTriangles(doc);
          if (currentTris <= Math.ceil(targetPolycount * 1.15)) break;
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
    const skinnedInspection = hasSkin ? inspectGlbBuffer(inputUint8) : null;
    if (skinnedInspection && (!skinnedInspection.hasSkinningAttributes || !skinnedInspection.bounds)) {
      throw new Error("GLB normalization requires valid skinning bounds");
    }
    normalizeSceneHeightAndOrigin(doc, {
      ...(options.targetHeightMeters !== undefined
        ? { targetHeightMeters: options.targetHeightMeters }
        : {}),
      groundAndCenter: options.groundAndCenter ?? options.targetHeightMeters !== undefined,
      ...(skinnedInspection?.bounds ? { skinnedBounds: skinnedInspection.bounds } : {}),
    });
  }

  // Probe bytes before native decoding. The optimizer only transcodes still raster textures.
  const sharpFn = options._sharpOverride !== undefined ? options._sharpOverride : loadSharpModule();
  const textures = doc.getRoot().listTextures();
  const dataTextures = listDataTextures(doc);
  let texturesResized = 0;
  let texturesEncodedWebp = 0;
  let observedMaxTextureDim = 0;
  if (!sharpFn && textures.length > 0) {
    warnings.push("sharp native module unavailable; preserved original embedded textures.");
  }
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
      const wantsWebp = textureEncoding === "webp" && (probe.mediaType !== "image/webp" || needsResize);
      if (!sharpFn || (!needsResize && !wantsWebp)) {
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
      let outBuf: Buffer;
      if (mime === "image/webp") {
        const dataTexture = dataTextures.has(tex);
        outBuf = await pipeline.webp({ quality: 85, effort: 4, lossless: dataTexture, exact: dataTexture }).toBuffer();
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
    prune({ keepSolidTextures: true, keepLeaves: true, propertyTypes: [PropertyType.ACCESSOR, PropertyType.BUFFER] }),
  );
  if (doc.getRoot().listBuffers().length > 1) await doc.transform(unpartition());

  const outputTriangles = countDocumentTriangles(doc);
  let outBytes: Uint8Array | undefined;
  let rigEquivalence: RiggedGlbEquivalenceResult | undefined;
  let dracoFallbackReason: string | null = null;
  if (wantDraco && outputTriangles > 0) {
    if (typeof dracoEncoder === "object" && dracoEncoder) {
      const scope = scopeDracoEncoder(dracoEncoder);
      io.registerDependencies({ "draco3d.encoder": scope.binding });
      try {
        await doc.transform(draco({ quantizeGeneric: 16 }));
        options.signal?.throwIfAborted();
        const candidate = await io.writeBinary(doc);
        const report = inspectGlbBuffer(candidate);
        if (report.geometryVerified && report.extensionsUsed?.includes(DRACO_EXTENSION) &&
            report.triangleCount === outputTriangles) {
          if (sourceDocForEquivalence) {
            const decodedCandidate = await readOptimizationDocument(io, candidate);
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
      } catch {
        options.signal?.throwIfAborted();
      } finally {
        scope.release();
      }
      if (!outBytes) {
        warnings.push(
          dracoFallbackReason
            ? `Kept uncompressed geometry because Draco failed rigged/animated equivalence gate: ${dracoFallbackReason}`
            : "Kept uncompressed geometry when Draco did not preserve the mesh.",
        );
      }
    } else {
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

  return {
    bytes: outBytes,
    originalTriangles,
    outputTriangles,
    originalBytes: inputUint8.byteLength,
    outputBytes: outBytes.byteLength,
    dracoEncoded,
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
