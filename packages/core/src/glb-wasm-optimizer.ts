import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  Document,
  Logger,
  NodeIO,
  PropertyType,
  type Material,
  type Node as GltfNode,
  type Primitive,
  type Scene,
  type Texture,
} from "@gltf-transform/core";
import {
  ALL_EXTENSIONS,
  EXTTextureWebP,
  KHRDracoMeshCompression,
} from "@gltf-transform/extensions";
import { draco, prune, simplify, weld } from "@gltf-transform/functions";
import { MeshoptDecoder, MeshoptSimplifier } from "meshoptimizer";
import {
  MODEL3D_DRACO_DEFAULT,
  MODEL3D_HERO_POLYCOUNT,
  MODEL3D_STANDARD_POLYCOUNT,
  MODEL3D_TARGET_TEXTURE_SIZE,
  type ActorBudgetTier,
  type Model3dAssetTier,
} from "@pressmake/protocol";
import { getDracoDecoderModule, getDracoEncoderModule } from "./glb.js";
import { probeImageBytes } from "./image-probe.js";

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
  /驾驶|赛车|跑车|超跑|卡丁车|战车|飞船|星舰|战机|战舰|旗舰|帆船|快艇|海盗船|机甲|座驾|摩托艇|主舰|船/;

const STRUCTURAL_PROP_SUFFIX_RE = /(?:^|[/_-])(prop|props|obstacle|barrier|barricade|crate|barrel|debris|wreck|env|environment|bg|background)(?:$|[/_.-])/i;

/**
 * Classifies a 3D asset as `"hero"` (100k triangles: player-controlled hero/character/MOBA champion
 * or player-driven racing car / ship / spacecraft) vs `"standard"` (50k triangles: general assets,
 * enemy mobs, and environmental props/obstacles).
 */
export function classifyModel3dAssetTier(ctx: Model3dPolycountResolutionContext = {}): Model3dAssetTier {
  if (ctx.assetTier === "hero" || ctx.budgetTier === "hero") return "hero";
  if (ctx.assetTier === "standard") return "standard";

  const structural = [ctx.slotId ?? "", ctx.slotLabel ?? "", ctx.outputPath ?? ""].join(" ").trim();
  const prompt = (ctx.prompt ?? "").trim();
  const combined = `${structural} ${prompt}`.trim();
  if (!combined) return "standard";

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
  webp(opts: { quality: number; effort?: number }): SharpPipelineLike;
  png(opts?: { compressionLevel?: number }): SharpPipelineLike;
  jpeg(opts?: { quality?: number }): SharpPipelineLike;
  toBuffer(): Promise<Buffer>;
}

interface SharpFactoryLike {
  (input: Buffer | Uint8Array): SharpPipelineLike;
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

async function createConfiguredNodeIO(): Promise<{
  io: NodeIO;
  hasDracoEncoder: boolean;
}> {
  const [dracoDecoder, dracoEncoder] = await Promise.all([
    getDracoDecoderModule(),
    getDracoEncoderModule(),
    ensureMeshoptReady(),
  ]);
  const deps: Record<string, unknown> = {
    "meshopt.decoder": MeshoptDecoder,
  };
  if (dracoDecoder) deps["draco3d.decoder"] = dracoDecoder;
  if (dracoEncoder) deps["draco3d.encoder"] = dracoEncoder;
  const io = new NodeIO()
    .setLogger(new Logger(Logger.Verbosity.SILENT))
    .registerExtensions(ALL_EXTENSIONS)
    .registerDependencies(deps);
  return { io, hasDracoEncoder: dracoEncoder !== null };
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

  const visitNode = (node: GltfNode) => {
    const mesh = node.getMesh();
    if (mesh) {
      const m = node.getWorldMatrix();
      for (const prim of mesh.listPrimitives()) {
        const pos = prim.getAttribute("POSITION");
        if (!pos) continue;
        const count = pos.getCount();
        const elem: [number, number, number] = [0, 0, 0];
        for (let i = 0; i < count; i++) {
          pos.getElement(i, elem);
          const x = elem[0];
          const y = elem[1];
          const z = elem[2];
          const wx = m[0]! * x + m[4]! * y + m[8]! * z + m[12]!;
          const wy = m[1]! * x + m[5]! * y + m[9]! * z + m[13]!;
          const wz = m[2]! * x + m[6]! * y + m[10]! * z + m[14]!;
          if (!Number.isFinite(wx) || !Number.isFinite(wy) || !Number.isFinite(wz)) continue;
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

function normalizeSceneHeightAndOrigin(
  doc: Document,
  opts: { targetHeightMeters?: number; groundAndCenter: boolean },
): boolean {
  const root = doc.getRoot();
  const scene = root.getDefaultScene() ?? root.listScenes()[0];
  if (!scene) return false;
  const children = scene.listChildren();
  if (children.length === 0) return false;

  const bounds = computeSceneWorldBounds(scene);
  if (!bounds) return false;
  const curHeight = bounds.max[1] - bounds.min[1];
  if (!Number.isFinite(curHeight) || curHeight <= 1e-6) return false;

  const scale = opts.targetHeightMeters !== undefined ? opts.targetHeightMeters / curHeight : 1;
  const cx = (bounds.min[0] + bounds.max[0]) * 0.5;
  const cz = (bounds.min[2] + bounds.max[2]) * 0.5;
  const tx = opts.groundAndCenter ? -cx * scale : 0;
  const ty = opts.groundAndCenter ? -bounds.min[1] * scale : 0;
  const tz = opts.groundAndCenter ? -cz * scale : 0;

  if (
    Math.abs(scale - 1) <= 1e-5 &&
    Math.abs(tx) <= 1e-5 &&
    Math.abs(ty) <= 1e-5 &&
    Math.abs(tz) <= 1e-5
  ) {
    return false;
  }

  const wrapper = doc.createNode("pm_normalized_root");
  wrapper.setScale([scale, scale, scale]);
  wrapper.setTranslation([tx, ty, tz]);
  for (const child of children) {
    scene.removeChild(child);
    wrapper.addChild(child);
  }
  scene.addChild(wrapper);
  return true;
}

function classifyTextureSlots(doc: Document): {
  dataOrNormalTextures: Set<Texture>;
  colorTextures: Set<Texture>;
} {
  const dataOrNormalTextures = new Set<Texture>();
  const colorTextures = new Set<Texture>();

  const markData = (tex: Texture | null | undefined) => {
    if (tex) dataOrNormalTextures.add(tex);
  };
  const markColor = (tex: Texture | null | undefined) => {
    if (tex) colorTextures.add(tex);
  };

  for (const mat of doc.getRoot().listMaterials() as Material[]) {
    markColor(mat.getBaseColorTexture());
    markColor(mat.getEmissiveTexture());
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
      ]) {
        const fn = rec[methodName];
        if (typeof fn === "function") {
          markData((fn as () => Texture | null).call(ext));
        }
      }
      for (const methodName of ["getSheenColorTexture", "getSpecularColorTexture"]) {
        const fn = rec[methodName];
        if (typeof fn === "function") {
          markColor((fn as () => Texture | null).call(ext));
        }
      }
    }
  }
  return { dataOrNormalTextures, colorTextures };
}

export interface OptimizeGlbZeroBlenderOptions {
  targetPolycount?: number | undefined;
  maxTextureDimension?: number | undefined;
  draco?: boolean | undefined;
  targetHeightMeters?: number | undefined;
  groundAndCenter?: boolean | undefined;
  forceSimplify?: boolean | undefined;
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
}

/**
 * Pure JS/WASM zero-Blender GLB optimization pipeline:
 *   NodeIO read -> weld + meshoptimizer seam-preserving simplify -> pure-JS scale/ground/center
 *   -> sharp 2K Lanczos3 + purpose-aware WebP (Color q85, Normal/ORM q95) -> prune + Draco.
 */
export async function optimizeGlbZeroBlender(
  inputBytes: Uint8Array,
  options: OptimizeGlbZeroBlenderOptions = {},
): Promise<OptimizeGlbZeroBlenderResult> {
  const startedAt = Date.now();
  options.signal?.throwIfAborted();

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
  const preserveDeformation = options.preserveDeformationGeometry !== false;
  const warnings: string[] = [];

  const inputUint8 = inputBytes instanceof Uint8Array
    ? new Uint8Array(inputBytes.buffer, inputBytes.byteOffset, inputBytes.byteLength)
    : new Uint8Array(inputBytes);

  const { io, hasDracoEncoder } = await createConfiguredNodeIO();
  options.signal?.throwIfAborted();
  const doc = await io.readBinary(inputUint8);
  doc.setLogger(new Logger(Logger.Verbosity.SILENT));
  options.signal?.throwIfAborted();

  const originalTriangles = countDocumentTriangles(doc);
  const hasDeformation =
    doc.getRoot().listSkins().length > 0 ||
    doc.getRoot().listMeshes().some((m) => m.listPrimitives().some((p) => p.listTargets().length > 0));

  let simplified = false;
  const needsSimplify =
    originalTriangles > 0 &&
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
            simplifier: MeshoptSimplifier,
            ratio: initialRatio,
            error: simplifyError,
            lockBorder: false,
          }),
        );
        simplified = true;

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
              simplifier: MeshoptSimplifier,
              ratio: nextRatio,
              error: fallbackError,
              lockBorder: false,
            }),
          );
        }
      }
    }
  }

  options.signal?.throwIfAborted();
  const shouldNormalize =
    options.targetHeightMeters !== undefined || options.groundAndCenter === true;
  if (shouldNormalize) {
    normalizeSceneHeightAndOrigin(doc, {
      ...(options.targetHeightMeters !== undefined
        ? { targetHeightMeters: options.targetHeightMeters }
        : {}),
      groundAndCenter: options.groundAndCenter ?? options.targetHeightMeters !== undefined,
    });
  }

  // Texture optimization: Lanczos3 <= maxTextureDimension + purpose-aware WebP (q85 color, q95 normal/ORM).
  const sharpFn =
    options._sharpOverride !== undefined ? options._sharpOverride : loadSharpModule();
  const textures = doc.getRoot().listTextures();
  let texturesResized = 0;
  let texturesEncodedWebp = 0;
  let observedMaxTextureDim = 0;
  let warnedMissingSharp = false;

  if (textures.length > 0) {
    const { dataOrNormalTextures } = classifyTextureSlots(doc);
    for (const tex of textures) {
      options.signal?.throwIfAborted();
      const rawImage = tex.getImage();
      if (!rawImage || rawImage.byteLength === 0) continue;
      const mime = (tex.getMimeType() || "").toLowerCase();
      const isDataOrNormal = dataOrNormalTextures.has(tex);

      if (!sharpFn) {
        if (!warnedMissingSharp) {
          warnedMissingSharp = true;
          warnings.push("sharp native module unavailable; preserved original embedded textures.");
        }
        try {
          const probed = probeImageBytes(Buffer.from(rawImage.buffer, rawImage.byteOffset, rawImage.byteLength));
          observedMaxTextureDim = Math.max(observedMaxTextureDim, probed.width, probed.height);
        } catch {
          // ignore unknown image format
        }
        continue;
      }

      try {
        const meta = await sharpFn(rawImage).metadata();
        const width = meta.width ?? 0;
        const height = meta.height ?? 0;
        const maxDim = Math.max(width, height);
        const needsResize = maxDim > maxTextureDimension;
        const wantsWebp = textureEncoding === "webp" && (mime !== "image/webp" || needsResize);

        if (!needsResize && !wantsWebp) {
          observedMaxTextureDim = Math.max(observedMaxTextureDim, maxDim);
          continue;
        }

        let pipeline = sharpFn(rawImage);
        if (needsResize) {
          pipeline = pipeline.resize({
            width: maxTextureDimension,
            height: maxTextureDimension,
            fit: "inside",
            withoutEnlargement: true,
            ...(sharpFn.kernel?.lanczos3 ? { kernel: sharpFn.kernel.lanczos3 } : {}),
          });
        }

        let outBuf: Buffer;
        let outMime = mime || "image/png";
        if (textureEncoding === "webp") {
          const quality = isDataOrNormal ? 95 : 85;
          outBuf = await pipeline.webp({ quality, effort: 4 }).toBuffer();
          outMime = "image/webp";
          texturesEncodedWebp += 1;
        } else if (mime === "image/jpeg" || mime === "image/jpg") {
          outBuf = await pipeline.jpeg({ quality: 90 }).toBuffer();
          outMime = "image/jpeg";
        } else if (mime === "image/webp") {
          outBuf = await pipeline.webp({ quality: isDataOrNormal ? 95 : 85, effort: 4 }).toBuffer();
          outMime = "image/webp";
        } else {
          outBuf = await pipeline.png({ compressionLevel: 6 }).toBuffer();
          outMime = "image/png";
        }

        if (needsResize) texturesResized += 1;
        const outBytes = new Uint8Array(outBuf.buffer, outBuf.byteOffset, outBuf.byteLength);
        tex.setImage(outBytes).setMimeType(outMime);

        const outMeta = await sharpFn(outBytes).metadata();
        observedMaxTextureDim = Math.max(
          observedMaxTextureDim,
          outMeta.width ?? 0,
          outMeta.height ?? 0,
        );
      } catch (err) {
        warnings.push(
          `Skipped texture optimization for "${tex.getName() || "unnamed"}": ${
            err instanceof Error ? err.message : String(err)
          }`,
        );
        try {
          const probed = probeImageBytes(Buffer.from(rawImage.buffer, rawImage.byteOffset, rawImage.byteLength));
          observedMaxTextureDim = Math.max(observedMaxTextureDim, probed.width, probed.height);
        } catch {
          // ignore
        }
      }
    }
  }

  const hasWebpTexture = doc
    .getRoot()
    .listTextures()
    .some((t) => (t.getMimeType() || "").toLowerCase() === "image/webp");
  if (hasWebpTexture) {
    doc.createExtension(EXTTextureWebP).setRequired(true);
  }

  options.signal?.throwIfAborted();
  await doc.transform(
    prune({
      keepSolidTextures: true,
      keepLeaves: true,
      propertyTypes: [PropertyType.ACCESSOR, PropertyType.BUFFER],
    }),
  );

  const outputTriangles = countDocumentTriangles(doc);
  let dracoEncoded = false;
  if (wantDraco && outputTriangles > 0) {
    if (hasDracoEncoder) {
      await doc.transform(draco());
      dracoEncoded = true;
    } else {
      warnings.push("Draco WASM encoder unavailable; wrote uncompressed GLB geometry.");
    }
  } else {
    for (const ext of doc.getRoot().listExtensionsUsed()) {
      if (ext.extensionName === KHRDracoMeshCompression.EXTENSION_NAME) {
        ext.dispose();
      }
    }
  }

  options.signal?.throwIfAborted();
  const outBytes = await io.writeBinary(doc);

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
  };
}

/**
 * Counts geometric open boundary edges (`geoOpenEdges`) across all triangle primitives in a GLB
 * (including Draco-compressed GLBs) by snapping 3D vertex positions to `eps`.
 * A watertight mesh with zero cracks returns `0`.
 */
export async function countGlbGeoOpenEdges(bytes: Uint8Array, eps = 1e-5): Promise<number> {
  const { io } = await createConfiguredNodeIO();
  const input = bytes instanceof Uint8Array
    ? new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength)
    : new Uint8Array(bytes);
  const doc = await io.readBinary(input);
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
