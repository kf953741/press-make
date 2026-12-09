import { Document, NodeIO, type GLTF } from "@gltf-transform/core";
import sharp from "sharp";
import { describe, expect, it } from "vitest";
import {
  MODEL3D_DRACO_DEFAULT,
  MODEL3D_HERO_POLYCOUNT,
  MODEL3D_STANDARD_POLYCOUNT,
  MODEL3D_TARGET_TEXTURE_SIZE,
} from "@pressmake/protocol";
import {
  buildMinimalValidGlb,
  ensureGlbDracoDecoderReady,
  inspectGlbBuffer,
  inspectGlbBufferAsync,
  inspectGlbTextureSlots,
  readGlbDocument,
} from "./glb.js";
import { assessGlbRuntimeIntake, assessGlbRuntimeIntakeAsync } from "./glb-runtime-intake.js";
import {
  classifyModel3dAssetTier,
  countGlbGeoOpenEdges,
  extractGlbBinSha256,
  inspectGlbDracoCoverage,
  inspectGlbTextureAudit,
  normalizeDracoGlbViaJsonRootTrs,
  optimizeGlbZeroBlender,
  resolveModel3dTargetPolycount,
  verifyRiggedGlbEquivalence,
} from "./glb-wasm-optimizer.js";
import { buildAnimatedSkinnedHumanoidGlb, buildSkinnedHumanoidGlb } from "./humanoid-glb.fixture.js";

function editGlbJson(bytes: Uint8Array, edit: (json: GLTF.IGLTF) => void): Buffer {
  const source = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const { doc } = readGlbDocument(source);
  const json = doc as unknown as GLTF.IGLTF;
  edit(json);
  const jsonBytes = Buffer.from(JSON.stringify(json));
  const padding = Buffer.alloc((4 - jsonBytes.length % 4) % 4, 0x20);
  const binChunk = source.subarray(20 + source.readUInt32LE(12));
  const header = Buffer.from(source.subarray(0, 20));
  header.writeUInt32LE(jsonBytes.length + padding.length, 12);
  header.writeUInt32LE(20 + jsonBytes.length + padding.length + binChunk.length, 8);
  return Buffer.concat([header, jsonBytes, padding, binChunk]);
}

/**
 * Builds a watertight 6-chart UV-mapped cube-sphere (6 separate UV islands meeting along 12 UV seams,
 * matching real Voxa3D multi-chart UV unwraps) plus optional high-res PBR PNG maps.
 */
async function buildWatertightHighPolyUvSeamGlb(opts: {
  subdiv?: number;
  textureSize?: number;
  offset?: [number, number, number];
  radius?: number;
} = {}): Promise<Uint8Array> {
  const subdiv = opts.subdiv ?? 70; // 6 * 70 * 70 * 2 = 58,800 triangles
  const radius = opts.radius ?? 0.075; // Voxa-like ~0.15m raw height
  const [ox, oy, oz] = opts.offset ?? [0, 0, 0];

  const positions: number[] = [];
  const normals: number[] = [];
  const uvs: number[] = [];
  const indices: number[] = [];

  const faces: ReadonlyArray<readonly [readonly [number, number, number], readonly [number, number, number], readonly [number, number, number]]> = [
    [[1, 0, 0], [0, 1, 0], [0, 0, 1]],
    [[-1, 0, 0], [0, 1, 0], [0, 0, -1]],
    [[0, 0, -1], [0, 1, 0], [1, 0, 0]],
    [[0, 0, 1], [0, 1, 0], [-1, 0, 0]],
    [[1, 0, 0], [0, 0, -1], [0, 1, 0]],
    [[1, 0, 0], [0, 0, 1], [0, -1, 0]],
  ];

  let base = 0;
  for (let f = 0; f < faces.length; f++) {
    const [uAxis, vAxis, nAxis] = faces[f]!;
    for (let j = 0; j <= subdiv; j++) {
      const vt = (j / subdiv) * 2 - 1;
      for (let i = 0; i <= subdiv; i++) {
        const ut = (i / subdiv) * 2 - 1;
        const x = nAxis[0] + uAxis[0] * ut + vAxis[0] * vt;
        const y = nAxis[1] + uAxis[1] * ut + vAxis[1] * vt;
        const z = nAxis[2] + uAxis[2] * ut + vAxis[2] * vt;
        const len = Math.hypot(x, y, z);
        const nx = x / len;
        const ny = y / len;
        const nz = z / len;
        positions.push(ox + nx * radius, oy + ny * radius, oz + nz * radius);
        normals.push(nx, ny, nz);
        uvs.push((i / subdiv) * 0.3 + (f % 3) * 0.33, (j / subdiv) * 0.45 + Math.floor(f / 3) * 0.5);
      }
    }
    const stride = subdiv + 1;
    for (let j = 0; j < subdiv; j++) {
      for (let i = 0; i < subdiv; i++) {
        const a = base + j * stride + i;
        const b = a + 1;
        const c = a + stride;
        const d = c + 1;
        indices.push(a, b, d, a, d, c);
      }
    }
    base += stride * stride;
  }

  const doc = new Document();
  const buf = doc.createBuffer();
  const posAcc = doc.createAccessor("pos").setType("VEC3").setArray(new Float32Array(positions)).setBuffer(buf);
  const nrmAcc = doc.createAccessor("nrm").setType("VEC3").setArray(new Float32Array(normals)).setBuffer(buf);
  const uvAcc = doc.createAccessor("uv").setType("VEC2").setArray(new Float32Array(uvs)).setBuffer(buf);
  const idxAcc = doc.createAccessor("idx").setType("SCALAR").setArray(new Uint32Array(indices)).setBuffer(buf);

  const mat = doc.createMaterial("pbr_hero");
  if (opts.textureSize && opts.textureSize > 0) {
    const sz = opts.textureSize;
    const colorRgba = new Uint8Array(sz * sz * 4);
    const normalRgba = new Uint8Array(sz * sz * 4);
    for (let y = 0; y < sz; y++) {
      for (let x = 0; x < sz; x++) {
        const o = (y * sz + x) * 4;
        colorRgba[o] = (x * 3 + y) & 255;
        colorRgba[o + 1] = (y * 5) & 255;
        colorRgba[o + 2] = ((x ^ y) * 7) & 255;
        colorRgba[o + 3] = 255;
        normalRgba[o] = 128;
        normalRgba[o + 1] = 128;
        normalRgba[o + 2] = 255;
        normalRgba[o + 3] = 255;
      }
    }
    const colorPng = await sharp(Buffer.from(colorRgba.buffer), {
      raw: { width: sz, height: sz, channels: 4 },
    })
      .png({ compressionLevel: 1 })
      .toBuffer();
    const normalPng = await sharp(Buffer.from(normalRgba.buffer), {
      raw: { width: sz, height: sz, channels: 4 },
    })
      .png({ compressionLevel: 1 })
      .toBuffer();
    const baseTex = doc
      .createTexture("albedo")
      .setImage(new Uint8Array(colorPng.buffer, colorPng.byteOffset, colorPng.byteLength))
      .setMimeType("image/png");
    const normTex = doc
      .createTexture("normal")
      .setImage(new Uint8Array(normalPng.buffer, normalPng.byteOffset, normalPng.byteLength))
      .setMimeType("image/png");
    mat.setBaseColorTexture(baseTex).setNormalTexture(normTex);
  }

  const prim = doc
    .createPrimitive()
    .setAttribute("POSITION", posAcc)
    .setAttribute("NORMAL", nrmAcc)
    .setAttribute("TEXCOORD_0", uvAcc)
    .setIndices(idxAcc)
    .setMaterial(mat);
  const mesh = doc.createMesh("sphere_hero").addPrimitive(prim);
  const node = doc.createNode("hero_mesh").setMesh(mesh);
  doc.createScene("main").addChild(node);

  return new NodeIO().writeBinary(doc);
}

describe("Zero-Blender 50k/100k model3d tiering & WASM optimizer", () => {
  it("exports standard 50k / hero 100k / 2048px / Draco defaults and resolves player hero vs standard tiers accurately", () => {
    expect(MODEL3D_STANDARD_POLYCOUNT).toBe(50_000);
    expect(MODEL3D_HERO_POLYCOUNT).toBe(100_000);
    expect(MODEL3D_TARGET_TEXTURE_SIZE).toBe(2048);
    expect(MODEL3D_DRACO_DEFAULT).toBe(true);

    // Explicit targetPolycount always wins (including high poly budgets up to 200k+)
    expect(resolveModel3dTargetPolycount({ targetPolycount: 150_000, prompt: "wooden crate" })).toBe(150_000);
    expect(resolveModel3dTargetPolycount({ targetPolycount: 200_000, assetTier: "standard" })).toBe(200_000);
    expect(resolveModel3dTargetPolycount({ targetPolycount: 25_000, assetTier: "hero" })).toBe(25_000);

    // Explicit assetTier / budgetTier overrides auto-detection
    expect(resolveModel3dTargetPolycount({ assetTier: "hero", prompt: "simple stone block" })).toBe(100_000);
    expect(resolveModel3dTargetPolycount({ budgetTier: "hero", prompt: "crate" })).toBe(100_000);
    expect(resolveModel3dTargetPolycount({ assetTier: "standard", prompt: "main protagonist hero" })).toBe(50_000);
    expect(resolveModel3dTargetPolycount({ assetTier: "standard", budgetTier: "hero" })).toBe(50_000);
    expect(resolveModel3dTargetPolycount({ slotId: "player-kart", prompt: "race against enemy minions" })).toBe(100_000);
    expect(resolveModel3dTargetPolycount({ prompt: "独立船桨" })).toBe(50_000);

    // Auto-detected player heroes, MOBA champions, and player-driven racing cars / ships / spacecraft -> 100k
    for (const heroCase of [
      { slotId: "hero-astral-blade" },
      { slotId: "enemy-crimson-valkyrie" }, // MOBA rival champion
      { slotLabel: "主角英雄模型" },
      { outputPath: "assets/models/player_avatar.glb" },
      { prompt: "cyberpunk protagonist swordsman" },
      { prompt: "玩家自己开的敞篷跑车赛车" },
      { prompt: "player-driven starfighter spaceship" },
      { prompt: "高精细度航海海盗船主载具" },
      { slotId: "player-kart", prompt: "neon street racer" },
      { prompt: "Formula 1 Grand Prix racing car" },
      { prompt: "F1 方程式赛车主角车" },
      { prompt: "宇宙星舰战舰" },
    ]) {
      expect(classifyModel3dAssetTier(heroCase)).toBe("hero");
      expect(resolveModel3dTargetPolycount(heroCase)).toBe(100_000);
    }

    // Standard props, environmental obstacles, and enemy mobs/fodder -> 50k
    for (const standardCase of [
      { slotId: "crate-collider", prompt: "wooden supply crate" },
      { slotId: "hero-prop", prompt: "decorative trophy prop" },
      { outputPath: "assets/models/env/road_barrier.glb", prompt: "concrete road barrier" },
      { prompt: "城市街道环境路障护栏" },
      { prompt: "普通敌兵小怪哥布林" },
      { slotId: "enemy-grunt-01", prompt: "hostile enemy soldier mob" },
      { prompt: "沉船残骸背景装饰" },
      { prompt: "enemy armored patrol car" },
      { prompt: "stylized medieval stone lantern" },
    ]) {
      expect(classifyModel3dAssetTier(standardCase)).toBe("standard");
      expect(resolveModel3dTargetPolycount(standardCase)).toBe(50_000);
    }
  });

  it("decimates a watertight UV-seamed high-poly GLB with 2K WebP + Draco, preserving geoOpenEdges === 0 and passing strictGeometry", async () => {
    const rawGlb = await buildWatertightHighPolyUvSeamGlb({
      subdiv: 70, // 58,800 tris across 6 separate UV islands
      textureSize: 2304, // > 2048px -> must Lanczos3 downscale to 2048px + WebP
      radius: 0.075,
    });
    expect(await countGlbGeoOpenEdges(rawGlb)).toBe(0);

    const opt = await optimizeGlbZeroBlender(rawGlb, {
      targetPolycount: 20_000,
      maxTextureDimension: 2048,
      draco: true,
    });

    expect(opt.simplified).toBe(true);
    expect(opt.dracoEncoded).toBe(true);
    expect(opt.originalTriangles).toBeGreaterThan(50_000);
    expect(opt.outputTriangles).toBeLessThanOrEqual(22_500);
    expect(opt.outputTriangles).toBeGreaterThan(10_000);
    expect(opt.texturesResized).toBe(2);
    expect(opt.texturesEncodedWebp).toBe(2);
    expect(opt.maxTextureDimension).toBeLessThanOrEqual(2048);
    expect(opt.outputBytes).toBeLessThan(opt.originalBytes * 0.5);

    // Zero physical cracks after UV-seam-preserving meshopt simplify + Draco compression!
    expect(await countGlbGeoOpenEdges(opt.bytes)).toBe(0);

    // Real binary Draco verification with strictGeometry MUST pass with geometryVerified === true!
    const reportAsync = await inspectGlbBufferAsync(opt.bytes, {
      strictGeometry: { maxTriangles: 300_000, maxVertices: 900_000 },
    });
    expect(reportAsync.valid).toBe(true);
    expect(reportAsync.selfContained).toBe(true);
    expect(reportAsync.geometryVerified).toBe(true);
    expect(reportAsync.extensionsUsed).toContain("KHR_draco_mesh_compression");
    expect(reportAsync.extensionsUsed).toContain("EXT_texture_webp");
    expect(reportAsync.triangleCount).toBe(opt.outputTriangles);
    expect(reportAsync.warnings.some((w) => /compressed geometry/i.test(w))).toBe(false);
    expect(reportAsync.warnings.some((w) => /High polygon count/i.test(w))).toBe(false);

    // Once Draco decoder is ready, synchronous inspectGlbBuffer also verifies Draco geometry!
    const reportSync = inspectGlbBuffer(opt.bytes, {
      strictGeometry: { maxTriangles: 300_000, maxVertices: 900_000 },
    });
    expect(reportSync.geometryVerified).toBe(true);
    expect(reportSync.triangleCount).toBe(opt.outputTriangles);

    // Runtime intake MUST admit the Draco + 2K WebP GLB as eligible-for-scene-review!
    const optBuf = Buffer.from(opt.bytes.buffer, opt.bytes.byteOffset, opt.bytes.byteLength);
    const intake = assessGlbRuntimeIntake(optBuf, { budgetTier: "hero" });
    expect(intake.status).toBe("eligible-for-scene-review");
    expect(intake.issues).toEqual([]);

    // Embedded textures are <= 2048px WebP
    const slots = inspectGlbTextureSlots(optBuf);
    expect(slots).toHaveLength(2);
    for (const slot of slots) {
      expect(slot.mimeType).toBe("image/webp");
      expect(Math.max(slot.width, slot.height)).toBeLessThanOrEqual(2048);
    }
  }, 30_000);

  it("scales, grounds (min.y = 0), and XZ-centers an ungrounded GLB purely in JS/WASM without Blender", async () => {
    const raw = await buildWatertightHighPolyUvSeamGlb({
      subdiv: 12,
      radius: 0.075,
      offset: [2.4, -0.35, -1.2],
    });
    const opt = await optimizeGlbZeroBlender(raw, {
      targetPolycount: 50_000,
      targetHeightMeters: 1.75,
      groundAndCenter: true,
      draco: true,
    });
    const report = await inspectGlbBufferAsync(opt.bytes, {
      strictGeometry: { maxTriangles: 300_000, maxVertices: 900_000 },
    });
    expect(report.geometryVerified).toBe(true);
    expect(report.pivotGrounded).toBe(true);
    expect(report.bounds).not.toBeNull();
    expect(report.bounds!.min[1]).toBeCloseTo(0, 2);
    expect(report.bounds!.max[1]).toBeCloseTo(1.75, 2);
    expect((report.bounds!.min[0] + report.bounds!.max[0]) / 2).toBeCloseTo(0, 2);
    expect((report.bounds!.min[2] + report.bounds!.max[2]) / 2).toBeCloseTo(0, 2);
  });

  it("verifies skinned Draco GLBs with exact joints, weights, bounds, and animated-humanoid intake", async () => {
    const skinned = buildSkinnedHumanoidGlb();
    const dracoSkinned = await optimizeGlbZeroBlender(skinned, {
      targetPolycount: 100_000,
      draco: true,
    });
    expect(dracoSkinned.dracoEncoded, dracoSkinned.warnings.join("\n")).toBe(true);

    const report = await inspectGlbBufferAsync(dracoSkinned.bytes, {
      strictGeometry: { maxTriangles: 300_000, maxVertices: 900_000 },
    });
    expect(report.geometryVerified).toBe(true);
    expect(report.hasSkinningAttributes).toBe(true);
    expect(report.skinCount).toBe(1);
    expect(report.jointCount).toBeGreaterThanOrEqual(12);
    expect(report.humanoidRigCoverage).toBeGreaterThanOrEqual(0.65);

    const intake = await assessGlbRuntimeIntakeAsync(
      Buffer.from(dracoSkinned.bytes.buffer, dracoSkinned.bytes.byteOffset, dracoSkinned.bytes.byteLength),
      { profile: "animated-humanoid", budgetTier: "hero" },
    );
    expect(intake.status).toBe("eligible-for-scene-review");
    expect(intake.issues).toEqual([]);
    expect(intake.actual.hasUsableHumanoidRig).toBe(true);
  });

  it("degrades gracefully without crashing when sharp native module is unavailable", async () => {
    const raw = await buildWatertightHighPolyUvSeamGlb({
      subdiv: 12,
      textureSize: 64,
    });
    const opt = await optimizeGlbZeroBlender(raw, {
      targetPolycount: 50_000,
      draco: true,
      _sharpOverride: null,
    });
    expect(opt.dracoEncoded).toBe(true);
    expect(opt.texturesEncodedWebp).toBe(0);
    expect(opt.warnings.some((w) => /sharp/i.test(w))).toBe(true);
    const report = await inspectGlbBufferAsync(opt.bytes);
    expect(report.valid).toBe(true);
    expect(report.geometryVerified).toBe(true);
    expect(report.textureCount).toBe(2);
  });

  it("rejects malformed compressed metadata throughout the GLB and safely optimizes a valid Draco input again", async () => {
    const source = await buildWatertightHighPolyUvSeamGlb({ subdiv: 3 });
    const compressed = await optimizeGlbZeroBlender(source);
    expect(compressed.dracoEncoded).toBe(true);
    const strictGeometry = { maxTriangles: 1000, maxVertices: 3000 };
    const uncompressed = await optimizeGlbZeroBlender(compressed.bytes, { draco: false });
    expect(uncompressed.outputTriangles).toBe(compressed.outputTriangles);
    expect((await inspectGlbBufferAsync(uncompressed.bytes, { strictGeometry })).geometryVerified).toBe(true);

    const invalid = editGlbJson(compressed.bytes, (doc) => {
      // Keep the valid mesh in the active scene and place a malformed copy in another scene.
      const copy = JSON.parse(JSON.stringify(doc.meshes![0])) as GLTF.IMesh;
      const ext = copy.primitives[0]!.extensions!.KHR_draco_mesh_compression as { attributes: Record<string, number> };
      ext.attributes.NORMAL = 1000;
      doc.meshes!.push(copy);
      doc.scenes!.push({ nodes: [doc.nodes!.length] });
      doc.nodes!.push({ mesh: 1 });
    });
    await expect(inspectGlbBufferAsync(invalid, { strictGeometry })).rejects.toThrow(/Draco vertex attribute/);
    await expect(optimizeGlbZeroBlender(invalid)).rejects.toThrow(/Draco vertex attribute/);
    expect((await inspectGlbBufferAsync(invalid)).geometryVerified).toBe(false);
    await expect(inspectGlbBufferAsync(compressed.bytes, {
      strictGeometry: { maxTriangles: 1, maxVertices: 3000 },
    })).rejects.toThrow(/budget/);

    const truncated = editGlbJson(compressed.bytes, (doc) => {
      const extension = doc.meshes![0]!.primitives[0]!.extensions!.KHR_draco_mesh_compression as { bufferView: number };
      doc.bufferViews![extension.bufferView]!.byteLength = 11;
    });
    await expect(inspectGlbBufferAsync(truncated, { strictGeometry })).rejects.toThrow(/compressed glTF geometry/);
    expect((await inspectGlbBufferAsync(compressed.bytes, { strictGeometry })).geometryVerified).toBe(true);
  });

  it("keeps one-triangle primitives during reduction and rejects undefined normalization heights", async () => {
    const io = new NodeIO();
    const doc = await io.readBinary(await buildWatertightHighPolyUvSeamGlb({ subdiv: 12 }));
    const buffer = doc.getRoot().listBuffers()[0]!;
    const positions = doc.createAccessor("tiny", buffer).setType("VEC3")
      .setArray(new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]));
    const tiny = doc.createMesh("tiny").addPrimitive(doc.createPrimitive().setAttribute("POSITION", positions));
    doc.getRoot().listScenes()[0]!.addChild(doc.createNode("tiny").setMesh(tiny));
    const result = await optimizeGlbZeroBlender(await io.writeBinary(doc), { targetPolycount: 100, draco: false });
    const output = await io.readBinary(result.bytes);
    expect(output.getRoot().listMeshes().find((mesh) => mesh.getName() === "tiny")?.listPrimitives()[0]?.getIndices()?.getCount()).toBe(3);

    const flat = editGlbJson(buildMinimalValidGlb(), (json) => { json.nodes![0]!.scale = [1, 0, 1]; });
    await expect(optimizeGlbZeroBlender(flat, { targetHeightMeters: 1 })).rejects.toThrow(/positive model height/);
    await expect(optimizeGlbZeroBlender(flat, { targetHeightMeters: NaN })).rejects.toThrow(/Invalid model target height/);
  });

  it("keeps shared root nodes linked to each scene during normalization", async () => {
    const glb = editGlbJson(buildMinimalValidGlb(), (doc) => { doc.scenes!.push({ nodes: [0] }); });
    const result = await optimizeGlbZeroBlender(glb, { targetHeightMeters: 2, draco: false });
    const doc = await new NodeIO().readBinary(result.bytes);
    const [first, alternate] = doc.getRoot().listScenes();
    expect(first!.listChildren()).toHaveLength(1);
    expect(alternate!.listChildren()[0]).toBe(first!.listChildren()[0]);
    expect(first!.listChildren()[0]?.listChildren()[0]?.getMesh()).toBeTruthy();
  });

  it("only emits the soft polygon warning above 120,000 triangles (never for 50k/100k budgets)", async () => {
    await ensureGlbDracoDecoderReady();
    const ok100k = buildMinimalValidGlb({ triangles: 100_000 });
    expect(inspectGlbBuffer(ok100k).warnings.some((w) => /High polygon count/i.test(w))).toBe(false);
    const warn125k = buildMinimalValidGlb({ triangles: 125_000 });
    expect(inspectGlbBuffer(warn125k).warnings.some((w) => /High polygon count/i.test(w))).toBe(true);
  });

  it("enforces semantic skin, multi-joint weight, morph target, and multi-clip TRS animation equivalence through WASM & Draco", async () => {
    // 1. Multi-joint (>=2 influences/vertex) + 2 real TRS AnimationClips (Idle + Attack) without morph: Draco succeeds & passes equivalence!
    const animatedNoMorph = buildAnimatedSkinnedHumanoidGlb({ includeMorphTarget: false });
    const dracoAnimated = await optimizeGlbZeroBlender(animatedNoMorph, {
      targetPolycount: 100, // deliberately below mesh tri count to verify deformation preservation skips decimation!
      draco: true,
    });
    expect(dracoAnimated.simplified).toBe(false);
    expect(dracoAnimated.dracoEncoded, dracoAnimated.warnings.join("\n")).toBe(true);
    expect(dracoAnimated.rigEquivalence?.equivalent).toBe(true);
    expect(dracoAnimated.rigEquivalence?.summary.skinCount).toBe(1);
    expect(dracoAnimated.rigEquivalence?.summary.totalJoints).toBe(36);
    expect(dracoAnimated.rigEquivalence?.summary.animationCount).toBe(2);
    expect(dracoAnimated.rigEquivalence?.summary.channelCount).toBe(7);
    expect(dracoAnimated.rigEquivalence?.summary.maxIbmError).toBeLessThanOrEqual(1e-4);
    expect(dracoAnimated.rigEquivalence?.summary.maxAnimationValueError).toBeLessThanOrEqual(1e-4);

    const reportDraco = await inspectGlbBufferAsync(dracoAnimated.bytes, {
      strictGeometry: { maxTriangles: 300_000, maxVertices: 900_000 },
    });
    expect(reportDraco.geometryVerified).toBe(true);
    expect(reportDraco.hasSkinningAttributes).toBe(true);
    expect(reportDraco.animationCount).toBe(2);

    // 2. Multi-joint + 2 real TRS clips + morph target + weights channel:
    // If Draco breaks morph correspondence it MUST fall back cleanly to verified uncompressed output (NEVER ship broken morph/rig!).
    const animatedWithMorph = buildAnimatedSkinnedHumanoidGlb({ includeMorphTarget: true });
    const morphResult = await optimizeGlbZeroBlender(animatedWithMorph, {
      targetPolycount: 100_000,
      draco: true,
    });
    expect(morphResult.rigEquivalence?.equivalent).toBe(true);
    expect(morphResult.rigEquivalence?.summary.morphTargetCount).toBe(1);
    expect(morphResult.rigEquivalence?.summary.animationCount).toBe(2);
    expect(morphResult.rigEquivalence?.summary.channelCount).toBe(8);
    const morphReport = await inspectGlbBufferAsync(morphResult.bytes, {
      strictGeometry: { maxTriangles: 300_000, maxVertices: 900_000 },
    });
    expect(morphReport.geometryVerified).toBe(true);
    expect(morphReport.hasMorphTargets).toBe(true);
    expect(morphReport.hasSkinningAttributes).toBe(true);
    expect(morphReport.animationCount).toBe(2);
  });

  it("disallows bypassing deformation protection and rejects unbound or unpaired JOINTS/WEIGHTS attributes", async () => {
    const animated = buildAnimatedSkinnedHumanoidGlb({ includeMorphTarget: true });

    // Bypassing preserveDeformationGeometry on skinned/morph GLB MUST fail hard!
    await expect(
      optimizeGlbZeroBlender(animated, { preserveDeformationGeometry: false, draco: false }),
    ).rejects.toThrow(/Cannot disable deformation geometry protection/);

    // Morph-only (unskinned) GLB also disallows preserveDeformationGeometry: false
    const morphOnly = editGlbJson(animated, (json) => {
      delete json.skins;
      delete json.animations;
      for (const n of json.nodes ?? []) delete n.skin;
      for (const p of json.meshes?.[0]?.primitives ?? []) {
        delete p.attributes.JOINTS_0;
        delete p.attributes.WEIGHTS_0;
      }
    });
    await expect(
      optimizeGlbZeroBlender(morphOnly, { preserveDeformationGeometry: false, draco: false }),
    ).rejects.toThrow(/Cannot disable deformation geometry protection/);

    // Unbound JOINTS_0/WEIGHTS_0 without any bound skin MUST be rejected!
    const unbound = editGlbJson(animated, (json) => {
      for (const n of json.nodes ?? []) delete n.skin;
    });
    await expect(optimizeGlbZeroBlender(unbound, { draco: false })).rejects.toThrow(/unbound to any skin/);

    // Unpaired JOINTS_0 without WEIGHTS_0 MUST be rejected!
    const unpaired = editGlbJson(animated, (json) => {
      delete json.meshes![0]!.primitives[0]!.attributes.WEIGHTS_0;
    });
    await expect(optimizeGlbZeroBlender(unpaired, { draco: false })).rejects.toThrow(/no paired WEIGHTS_0/);
  });

  it("detects corrupted IBMs, joint order, animation tracks, morph weights, and skin weights in verifyRiggedGlbEquivalence", async () => {
    const io = new NodeIO();
    const baseBytes = buildAnimatedSkinnedHumanoidGlb({ includeMorphTarget: true });
    const srcDoc = await io.readBinary(baseBytes);

    // Identical clone passes
    expect(verifyRiggedGlbEquivalence(srcDoc, await io.readBinary(baseBytes)).equivalent).toBe(true);

    // 1. Mutated inverse-bind matrix (> 1e-4) fails
    const badIbm = await io.readBinary(baseBytes);
    const ibmAcc = badIbm.getRoot().listSkins()[0]!.getInverseBindMatrices()!;
    const ibmArr = new Float32Array(ibmAcc.getArray() as Float32Array);
    ibmArr[13] = ibmArr[13]! + 0.02;
    ibmAcc.setArray(ibmArr);
    const ibmRes = verifyRiggedGlbEquivalence(srcDoc, badIbm);
    expect(ibmRes.equivalent).toBe(false);
    expect(ibmRes.reasons.some((r) => /inverseBindMatrices/.test(r))).toBe(true);

    // 2. Renamed/reordered joint fails
    const badJoint = await io.readBinary(baseBytes);
    badJoint.getRoot().listSkins()[0]!.listJoints()[4]!.setName("corrupted_spine");
    const jointRes = verifyRiggedGlbEquivalence(srcDoc, badJoint);
    expect(jointRes.equivalent).toBe(false);
    expect(jointRes.reasons.some((r) => /name\/order mismatch/.test(r))).toBe(true);

    // 3. Dropped animation channel or changed interpolation fails
    const badAnim = await io.readBinary(baseBytes);
    const atk = badAnim.getRoot().listAnimations().find((a) => a.getName() === "Attack")!;
    atk.listChannels()[0]!.getSampler()!.setInterpolation("STEP");
    const animRes = verifyRiggedGlbEquivalence(srcDoc, badAnim);
    expect(animRes.equivalent).toBe(false);
    expect(animRes.reasons.some((r) => /interpolation mismatch/.test(r))).toBe(true);

    // 4. Corrupted morph default weights fails
    const badMorph = await io.readBinary(baseBytes);
    badMorph.getRoot().listMeshes()[0]!.setWeights([0.9]);
    const morphRes = verifyRiggedGlbEquivalence(srcDoc, badMorph);
    expect(morphRes.equivalent).toBe(false);
    expect(morphRes.reasons.some((r) => /default morph weight/.test(r))).toBe(true);

    // 5. Corrupted vertex skinning weights fails (both uncompressed and Draco checks)
    const badWeights = await io.readBinary(baseBytes);
    const jAcc = badWeights.getRoot().listMeshes()[0]!.listPrimitives()[0]!.getAttribute("JOINTS_0")!;
    const jArr = new Uint16Array(jAcc.getArray() as Uint16Array);
    jArr.fill(1); // force all vertices to joint 1 (destroys multi-joint distribution!)
    jAcc.setArray(jArr);
    const weightRes = verifyRiggedGlbEquivalence(srcDoc, badWeights, { dracoCompressed: true });
    expect(weightRes.equivalent).toBe(false);
    expect(weightRes.reasons.some((r) => /joint weight|correspondence/.test(r))).toBe(true);
  });

  it("recognizes vertex and face permutations but rejects changed winding and unsampled deformation deltas", async () => {
    const io = new NodeIO();
    const src = await io.readBinary(buildAnimatedSkinnedHumanoidGlb({ radial: 112, rings: 100 }));
    const sourcePrim = src.getRoot().listMeshes()[0]!.listPrimitives()[0]!;
    const newNormal = src.createAccessor("morph normal", src.getRoot().listBuffers()[0]!).setType("VEC3")
      .setArray(new Float32Array(sourcePrim.getAttribute("POSITION")!.getCount() * 3));
    sourcePrim.listTargets()[0]!.setAttribute("NORMAL", newNormal);
    const derived = await io.readBinary(await io.writeBinary(src));
    const primitive = derived.getRoot().listMeshes()[0]!.listPrimitives()[0]!;
    const count = primitive.getAttribute("POSITION")!.getCount();
    const indices = primitive.getIndices()!;
    // Use a correspondence with no shared vertex numbers and reverse triangle order.
    for (const attribute of [...primitive.listAttributes(), ...primitive.listTargets()[0]!.listAttributes()]) {
      for (let i = 0; i < count / 2; i++) {
        const tail = count - 1 - i;
        const a = attribute.getElement(i, []);
        attribute.setElement(i, attribute.getElement(tail, []));
        attribute.setElement(tail, a);
      }
    }
    const oldIndices = Array.from({ length: indices.getCount() }, (_, i) => indices.getScalar(i));
    for (let i = 0; i < indices.getCount(); i += 3) {
      const face = oldIndices.length - 3 - i;
      for (let corner = 0; corner < 3; corner++) indices.setScalar(i + corner, count - 1 - oldIndices[face + corner]!);
    }
    const compare = () => verifyRiggedGlbEquivalence(src, derived, { dracoCompressed: true });
    expect(compare().reasons).toEqual([]);
    const normal = primitive.listTargets()[0]!.getAttribute("NORMAL")!;
    normal.setElement(1, [0.04, 0, 0]);
    expect(compare().reasons).toContainEqual(expect.stringContaining("correspondence"));
    normal.setElement(1, [0, 0, 0]);
    const first = indices.getScalar(0);
    indices.setScalar(0, indices.getScalar(1)).setScalar(1, first);
    expect(compare().reasons).toContainEqual(expect.stringContaining("topology or winding"));
  });

  it("compares stable joint and animation target identities through same-name nodes and wrappers", async () => {
    const io = new NodeIO();
    const src = await io.readBinary(buildAnimatedSkinnedHumanoidGlb({ layout: "nested-wrappers" }));
    const rig = src.getRoot().listSkins()[0]!;
    const children = rig.listJoints().slice(1, 3);
    for (const child of children) child.setName("joint");
    const wrapper = rig.getSkeleton()!.getParentNode()!.setName("pm_normalized_root");
    const derived = await io.readBinary(await io.writeBinary(src));
    const [a, b] = derived.getRoot().listSkins()[0]!.listJoints().slice(1, 3);
    const animation = derived.getRoot().listAnimations()[0]!;
    animation.listChannels()[0]!.setTargetNode(b!);
    derived.getRoot().listNodes().find((node) => node.getName() === wrapper.getName())!.setTranslation([0, 0.4, 0]);
    const result = verifyRiggedGlbEquivalence(src, derived);
    expect(result.reasons).toContainEqual(expect.stringContaining("channel target"));
    expect(result.reasons).toContainEqual(expect.stringContaining("rest transform"));
    animation.listChannels()[0]!.setTargetNode(a!);
    const times = animation.listChannels()[0]!.getSampler()!.getInput()!;
    times.setScalar(1, 0.25);
    expect(verifyRiggedGlbEquivalence(src, derived).reasons).toContainEqual(expect.stringContaining("keyframe times"));
  });

  it("retains the pre-Draco topology when welding or encoding changes a skinned morph mesh", async () => {
    const io = new NodeIO();
    const doc = await io.readBinary(buildAnimatedSkinnedHumanoidGlb());
    const prim = doc.getRoot().listMeshes()[0]!.listPrimitives()[0]!;
    for (const attribute of [...prim.listAttributes(), ...prim.listTargets()[0]!.listAttributes()]) {
      attribute.setElement(1, attribute.getElement(0, []));
    }
    const bytes = await io.writeBinary(doc);
    const result = await optimizeGlbZeroBlender(bytes, { draco: true });
    expect(result.dracoEncoded).toBe(false);
    expect(result.rigEquivalence?.equivalent).toBe(true);
    expect(verifyRiggedGlbEquivalence(doc, await io.readBinary(result.bytes)).reasons).toEqual([]);
  });

  it("keeps mesh and skeleton identically aligned under normalization wrapper for sibling scene roots and nested wrappers", async () => {
    for (const layout of ["sibling-roots", "nested-wrappers"] as const) {
      const shifted = buildAnimatedSkinnedHumanoidGlb({
        includeMorphTarget: false,
        layout,
        offset: [1.8, -0.45, -0.9],
        scale: 0.5,
      });
      const opt = await optimizeGlbZeroBlender(shifted, {
        targetHeightMeters: 1.9,
        groundAndCenter: true,
        draco: true,
      });
      expect(opt.rigEquivalence?.equivalent).toBe(true);

      const report = await inspectGlbBufferAsync(opt.bytes, {
        strictGeometry: { maxTriangles: 300_000, maxVertices: 900_000 },
      });
      expect(report.geometryVerified).toBe(true);
      expect(report.hasSkinningAttributes).toBe(true);
      expect(report.pivotGrounded).toBe(true);
      expect(report.bounds).not.toBeNull();
      expect(report.bounds!.min[1]).toBeCloseTo(0, 2);
      expect(report.bounds!.max[1]).toBeCloseTo(1.9, 2);
      expect((report.bounds!.min[0] + report.bounds!.max[0]) / 2).toBeCloseTo(0, 2);
      expect((report.bounds!.min[2] + report.bounds!.max[2]) / 2).toBeCloseTo(0, 2);
    }
  });

  it("normalizes sub-millimeter rigged geometry using full-precision skinned bounds", async () => {
    const tiny = buildAnimatedSkinnedHumanoidGlb({ layout: "nested-wrappers", scale: 1e-5, offset: [0, -3e-5, 0] });
    const optimized = await optimizeGlbZeroBlender(tiny, { targetHeightMeters: 1.8, draco: false });
    const report = inspectGlbBuffer(optimized.bytes);
    expect(report.hasSkinningAttributes).toBe(true);
    expect(report.bounds?.min[1]).toBeCloseTo(0, 3);
    expect(report.bounds?.max[1]).toBeCloseTo(1.8, 3);
    expect(optimized.rigEquivalence?.equivalent).toBe(true);
  });

  it("normalizes a Draco GLB via safe JSON root-node TRS while keeping BIN bytes and Draco stream bit-identical", async () => {
    const raw = await buildWatertightHighPolyUvSeamGlb({
      subdiv: 10,
      radius: 0.35,
      offset: [1.2, 0.5, -0.8],
      textureSize: 128,
    });
    const dracoSource = await optimizeGlbZeroBlender(raw, {
      targetPolycount: 50_000,
      draco: true,
      textureEncoding: "preserve",
    });
    const beforeBinSha = extractGlbBinSha256(dracoSource.bytes);
    expect(beforeBinSha).not.toBeNull();
    expect(inspectGlbDracoCoverage(dracoSource.bytes).fullCoverage).toBe(true);

    const normalized = await normalizeDracoGlbViaJsonRootTrs(dracoSource.bytes, {
      targetHeightMeters: 1.15,
      groundAndCenter: true,
    });
    expect(normalized.applied).toBe(true);
    expect(extractGlbBinSha256(normalized.bytes)).toBe(beforeBinSha);
    expect(inspectGlbDracoCoverage(normalized.bytes).fullCoverage).toBe(true);

    const report = await inspectGlbBufferAsync(normalized.bytes, {
      strictGeometry: { maxTriangles: 200_000, maxVertices: 600_000 },
    });
    expect(report.valid).toBe(true);
    expect(report.geometryVerified).toBe(true);
    expect(report.triangleCount).toBe(dracoSource.outputTriangles);
    expect(report.bounds!.min[1]).toBeCloseTo(0, 2);
    expect(report.bounds!.max[1]).toBeCloseTo(1.15, 2);
    expect((report.bounds!.min[0] + report.bounds!.max[0]) * 0.5).toBeCloseTo(0, 2);
    expect((report.bounds!.min[2] + report.bounds!.max[2]) * 0.5).toBeCloseTo(0, 2);
    expect(inspectGlbTextureAudit(normalized.bytes).map((t) => t.sha256)).toEqual(
      inspectGlbTextureAudit(dracoSource.bytes).map((t) => t.sha256),
    );
  });

  it("renormalizes resized tangent-space normal maps to unit length and fails closed when requireDraco encoder is unavailable", async () => {
    const raw = await buildWatertightHighPolyUvSeamGlb({
      subdiv: 6,
      textureSize: 512,
    });
    const io = new NodeIO();
    const doc = await io.readBinary(raw);
    const sz = 512;
    const steepRgba = new Uint8Array(sz * sz * 4);
    for (let y = 0; y < sz; y++) {
      for (let x = 0; x < sz; x++) {
        const o = (y * sz + x) * 4;
        const flip = (x + y) & 1;
        steepRgba[o] = flip ? 245 : 10;
        steepRgba[o + 1] = flip ? 245 : 10;
        steepRgba[o + 2] = 180;
        steepRgba[o + 3] = 255;
      }
    }
    const steepPng = await sharp(Buffer.from(steepRgba.buffer), {
      raw: { width: sz, height: sz, channels: 4 },
    }).png().toBuffer();
    const normalTex = doc.getRoot().listMaterials()[0]!.getNormalTexture()!;
    normalTex.setImage(new Uint8Array(steepPng.buffer, steepPng.byteOffset, steepPng.byteLength)).setMimeType("image/png");
    const withSteepNormal = await io.writeBinary(doc);

    const opt = await optimizeGlbZeroBlender(withSteepNormal, {
      targetPolycount: 50_000,
      maxTextureDimension: 256,
      draco: true,
      requireDraco: true,
      textureEncoding: "preserve",
      convertResizedToWebp: false,
    });
    expect(opt.texturesResized).toBe(2);
    expect(opt.dracoCoverage.fullCoverage).toBe(true);
    const { io: outIo } = await (await import("./glb-wasm-optimizer.js")).createConfiguredNodeIO(false);
    const outDoc = await outIo.readBinary(opt.bytes);
    const outNormBytes = outDoc.getRoot().listMaterials()[0]!.getNormalTexture()!.getImage()!;
    const { data, info } = await sharp(Buffer.from(outNormBytes.buffer, outNormBytes.byteOffset, outNormBytes.byteLength))
      .ensureAlpha()
      .raw()
      .toBuffer({ resolveWithObject: true });
    expect(info.width).toBe(256);
    expect(info.height).toBe(256);
    let lenSum = 0;
    let samples = 0;
    for (let i = 0; i < data.length; i += 4 * 17) {
      const nx = (data[i]! / 255) * 2 - 1;
      const ny = (data[i + 1]! / 255) * 2 - 1;
      const nz = (data[i + 2]! / 255) * 2 - 1;
      lenSum += Math.hypot(nx, ny, nz);
      samples += 1;
    }
    expect(lenSum / samples).toBeGreaterThan(0.95);
    expect(lenSum / samples).toBeLessThan(1.05);

    await expect(
      optimizeGlbZeroBlender(raw, {
        targetPolycount: 50_000,
        draco: true,
        requireDraco: true,
        _dracoEncoderOverride: null,
      }),
    ).rejects.toThrow(/required Draco/i);
  });
});
