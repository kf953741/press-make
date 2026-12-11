import {
  buildFourWheelGlb,
  buildFusedWeldedVehicleGlb,
  buildRealisticF1ArticulatedGlb,
  buildSingleMeshDiscreteWheelVehicleGlb,
  buildWheellessChassisGlb,
} from "./vehicle-glb.fixture.js";
import { createConfiguredNodeIO, extractGlbBinSha256, inspectGlbDracoCoverage, inspectGlbTextureAudit, optimizeGlbZeroBlender, scopeDracoEncoder } from "./glb-wasm-optimizer.js";
import { buildSkinnedHumanoidGlb } from "./humanoid-glb.fixture.js";
import { withGlbFixtureDocument as withDocument } from "./test-fixtures.js";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { promisify } from "node:util";
import os from "node:os";
import path from "node:path";
import sharp from "sharp";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as blenderTools from "./blender-tools.js";
import { discoverBlenderCli } from "./blender-tools.js";
import { sha256Hex } from "@pressmake/protocol/node";
import { generateProceduralGlbBuffer } from "./glb-generator.js";
import { buildMinimalValidGlb, inspectGlbBuffer } from "./glb.js";
import { assessGlbRuntimeIntakeAsync } from "./glb-runtime-intake.js";
import {
  ACTOR_ROLE_BUDGETS,
  buildActorContractFromInspection,
  inspectGlbRigMetadata,
  processActorGlbInWorkspace,
  resolveActorRuntimeBudget,
  validateActorContractFile,
  resolveActorScriptPath,
} from "./actor-pipeline.js";

const tempDirs: string[] = [];

afterEach(async () => {
  while (tempDirs.length > 0) {
    await rm(tempDirs.pop()!, { recursive: true, force: true }).catch(() => {});
  }
});

it("uses 50K/2K/Draco for new static derivatives, honors 22K/1K, and handles WebP styling without Blender discovery", async () => {
  const workspaceDir = await mkdtemp(path.join(os.tmpdir(), "pm-actor-default-budget-"));
  tempDirs.push(workspaceDir);
  const discover = vi.spyOn(blenderTools, "discoverBlenderCli");
  try {
    const inputRelPath = "raw.glb";
    const input = await buildRealisticF1ArticulatedGlb({
      targetTriangles: 23_600,
      textureSize: 2048,
      textureFormat: "webp",
      includeTextures: true,
    });
    await writeFile(path.join(workspaceDir, inputRelPath), input);
    const request = { workspaceDir, inputRelPath, role: "environment_prop" as const, styleMode: "stylized-cel" as const };
    const standard = await processActorGlbInWorkspace({ ...request, outputRelPath: "assets/models/static.glb", textureEncoding: "webp" });
    expect(standard.metrics).toMatchObject({
      requestedMaxTriangles: 50_000, requestedMaxTextureDimension: 2048, outputTriangles: 23_600,
      dracoCoverage: { fullCoverage: true },
    });
    expect(standard.metrics.textures.map(texture => texture.sha256)).toEqual(inspectGlbTextureAudit(input).map(texture => texture.sha256));
    const explicit = await processActorGlbInWorkspace({
      ...request, outputRelPath: "assets/models/custom.glb", maxTriangles: 22_000, maxTextureDimension: 1024,
    });
    expect(explicit.metrics).toMatchObject({
      requestedMaxTriangles: 22_000, requestedMaxTextureDimension: 1024, dracoCoverage: { fullCoverage: true },
    });
    expect(explicit.metrics.outputTriangles).toBeLessThanOrEqual(22_000);
    expect(explicit.metrics.textures).toHaveLength(3);
    expect(explicit.metrics.textures.every(texture => Math.max(texture.width, texture.height) === 1024)).toBe(true);
    expect(discover).not.toHaveBeenCalled();
    expect(await readFile(path.join(workspaceDir, inputRelPath))).toEqual(input);
  } finally {
    discover.mockRestore();
  }
}, 30_000);

describe("Layer 2 — 3D Actor Inspection & Normalization Pipeline", () => {
  it("reports skeletal readiness metrics on procedural unrigged GLBs and skinned 36-bone humanoid GLBs", async () => {
    const rawCrate = generateProceduralGlbBuffer({ preset: "crate" }).glbBuffer;
    const crateReport = inspectGlbBuffer(rawCrate);
    expect(crateReport.valid).toBe(true);
    expect(crateReport.skinCount).toBe(0);
    expect(crateReport.jointCount).toBe(0);
    expect(crateReport.hasSkinningAttributes).toBe(false);
    expect(crateReport.humanoidRigCoverage).toBe(0);

    const contract = buildActorContractFromInspection({
      actorId: "crate-actor",
      role: "humanoid_actor",
      stylePreset: "pbr",
      sourceGlbPath: "assets/models/crate.glb",
      sourceGlbSha256: "a".repeat(64),
      inspection: crateReport,
    });
    expect(contract.readyForAnimation).toBe(false);
    expect(contract.warnings.some((w: string) => w.includes("animation-ready skinning"))).toBe(true);

    // Inspect a deterministic 36-bone skinned humanoid GLB fixture
    const heroBytes = buildSkinnedHumanoidGlb();
    const heroReport = inspectGlbBuffer(heroBytes);
    expect(heroReport.valid).toBe(true);
    expect(heroReport.skinCount).toBeGreaterThanOrEqual(1);
    expect(heroReport.jointCount).toBe(36);
    expect(heroReport.hasSkinningAttributes).toBe(true);
    expect(heroReport.humanoidRigCoverage).toBeGreaterThan(0.5);
  });

  it("emits a validated .actor.json contract sidecar in workspace sandbox without requiring Blender", async () => {
    const ws = await mkdtemp(path.join(os.tmpdir(), "pm-actor-test-"));
    tempDirs.push(ws);
    await writeFile(path.join(ws, "raw-hero.glb"), generateProceduralGlbBuffer({ preset: "tree" }).glbBuffer);

    const res = await processActorGlbInWorkspace({
      workspaceDir: ws,
      inputRelPath: "raw-hero.glb",
      outputRelPath: "assets/models/hero.glb",
      role: "environment_prop",
      targetHeightMeters: 2.4,
      autoRig: false,
    });

    expect(res.ok).toBe(true);
    expect(res.outputPath).toBe("assets/models/hero.glb");
    expect(res.contractPath).toBe("assets/models/hero.actor.json");
    expect(res.readyForAnimation).toBe(true);

    const parsedSidecar = validateActorContractFile(
      JSON.parse(await readFile(path.join(ws, res.contractPath), "utf8")),
    );
    expect(parsedSidecar.sourceGlbSha256).toBe(res.outputSha256);
    expect(parsedSidecar.heightMeters).toBe(2.4);
  });
});

async function fixture(bytes = buildMinimalValidGlb()) {
  const ws = await mkdtemp(path.join(os.tmpdir(), "pm-actor-fixture-"));
  tempDirs.push(ws);
  await writeFile(path.join(ws, "actor.glb"), bytes);
  return { workspaceDir: ws, inputRelPath: "actor.glb", targetHeightMeters: 1, role: "vehicle_prop" as const };
}

it("requires embedded input and output resources before publishing", async () => {
  const external = withDocument(buildMinimalValidGlb(), doc => { doc.images = [{ uri: "palette.png" }]; });
  const f = await fixture(external);
  await expect(processActorGlbInWorkspace(f)).rejects.toThrow(/self-contained/);
  await writeFile(path.join(f.workspaceDir, "actor.glb"), buildMinimalValidGlb());
  const js = "const fs=require('node:fs'); const i=process.argv.indexOf('--'); fs.writeFileSync(process.argv[i+2], Buffer.from(process.argv[1], 'base64'));";
  await expect(processActorGlbInWorkspace({ ...f, autoRig: true, spawnSpec: { command: process.execPath,
    args: ["-e", js, external.toString("base64")] } })).rejects.toThrow(/self-contained/);
  expect(await readdir(f.workspaceDir)).toEqual(["actor.glb"]);
});

it("validates every destination first, reconciles adopted hashes, and serializes publication", async () => {
  const f = await fixture();
  for (const sidecar of ["actor.glb", "new/../bad.json", ".git/contract.json", "src/assets.manifest.json"]) {
    await expect(processActorGlbInWorkspace({ ...f, outputRelPath: "new/model.glb", contractRelPath: sidecar })).rejects.toThrow();
    expect(await readdir(f.workspaceDir)).toEqual(["actor.glb"]);
  }
  await mkdir(path.join(f.workspaceDir, "src"));
  const manifest = path.join(f.workspaceDir, "src/assets.manifest.json");
  await writeFile(manifest, JSON.stringify({ schemaVersion: 1, slots: [{ slotId: "model", kind: "model3d",
    label: "Actor", adoptedPath: "actor.glb", adoptedHash: "a".repeat(64), provenance: { source: "user-upload", license: "original" } }] }));
  await Promise.all(["first", "second"].map(actorId => processActorGlbInWorkspace({ ...f, actorId })));
  const contract = JSON.parse(await readFile(path.join(f.workspaceDir, "actor.actor.json"), "utf8"));
  expect(contract.sourceGlbSha256).toBe(sha256Hex(await readFile(path.join(f.workspaceDir, "actor.glb"))));
  expect(JSON.parse(await readFile(manifest, "utf8")).slots[0].adoptedHash).toBe(contract.sourceGlbSha256);
  for (const corrupt of [{ sourceGlbSha256: "x".repeat(64) }, { sockets: {} }, { collider: { kind: "box" } }, { pivotOffsetY: NaN }, { recommendedScale: Infinity }]) {
    expect(() => validateActorContractFile({ ...contract, ...corrupt })).toThrow();
  }
});

it("honors explicit unpacked processor paths and cancels running conversions", async () => {
  const f = await fixture();
  const script = path.join(f.workspaceDir, "processor.py");
  await writeFile(script, "# test");
  expect(resolveActorScriptPath(script)).toBe(script);
  await mkdir(path.join(f.workspaceDir, "app.asar"));
  const packed = path.join(f.workspaceDir, "app.asar/processor.py");
  await writeFile(packed, "# test");
  expect(resolveActorScriptPath(packed)).not.toBe(packed);
  const ac = new AbortController();
  const pending = processActorGlbInWorkspace({ ...f, autoRig: true, signal: ac.signal,
    spawnSpec: { command: process.execPath, args: ["-e", "setInterval(() => {}, 1000)", "helper"] } });
  const timeout = setTimeout(() => ac.abort(), 120);
  try { await expect(pending).rejects.toMatchObject({ name: "AbortError" }); } finally { clearTimeout(timeout); }
  expect(await readdir(f.workspaceDir)).not.toContain("actor.actor.json");
});

it("rejects detached and unweighted skins and scores joints beyond the display range", async () => {
  const hero = buildSkinnedHumanoidGlb();
  const detached = withDocument(hero, d => { for (const n of d.nodes) delete n.skin; });
  expect(inspectGlbBuffer(detached).hasSkinningAttributes).toBe(false);
  const zero = withDocument(hero, (d, bin) => {
    const acc = d.accessors[d.meshes[0].primitives[0].attributes.WEIGHTS_0];
    const v = d.bufferViews[acc.bufferView];
    const offset = (v.byteOffset ?? 0) + (acc.byteOffset ?? 0);
    bin.fill(0, offset, offset + 4 * (acc.componentType === 5126 ? 4 : acc.componentType === 5123 ? 2 : 1));
  });
  expect(inspectGlbBuffer(zero).hasSkinningAttributes).toBe(false);
  const extended = withDocument(hero, d => {
    const extra = Array.from({ length: 70 }, (_, n) => d.nodes.push({ name: "aux" + n }) - 1);
    d.scenes[0].nodes.push(...extra);
    d.skins[0].joints = [...extra, ...d.skins[0].joints];
    delete d.skins[0].inverseBindMatrices;
  });
  expect(inspectGlbBuffer(extended).humanoidRigCoverage).toBe(inspectGlbBuffer(hero).humanoidRigCoverage);
});

it("supplies the converter with an exclusive input snapshot and publishes those same verified bytes", async () => {
  const f = await fixture();
  const helper = [
    "const fs=require('node:fs'), path=require('node:path');",
    "const [source, output] = process.argv.slice(process.argv.indexOf('--')+1);",
    "if (path.dirname(source)!==process.cwd() || path.resolve(source)===path.resolve(process.argv[1])) process.exit(2);",
    "if (process.platform !== 'win32' && ((fs.statSync(source).mode | fs.statSync(process.cwd()).mode) & 0o077)) process.exit(3);",
    "fs.copyFileSync(source, output, fs.constants.COPYFILE_EXCL);",
  ].join("\n");
  const res = await processActorGlbInWorkspace({ ...f, autoRig:true, outputRelPath:"published/actor.glb",
    spawnSpec:{ command:process.execPath, args:["-e",helper,path.join(f.workspaceDir,"actor.glb")] } });
  expect(res.mode).toBe("blender-normalized");
  expect(await readFile(path.join(f.workspaceDir,res.outputPath))).toEqual(await readFile(path.join(f.workspaceDir,f.inputRelPath)));
});

it("requires a separate output before reducing an oversized source or touching a skinned actor", async () => {
  const car = buildFourWheelGlb(84);
  const f = await fixture(car);
  await expect(processActorGlbInWorkspace({ ...f, role:"vehicle_prop", maxTriangles:12000 }))
    .rejects.toThrow(/separate output path/);
  expect(sha256Hex(await readFile(path.join(f.workspaceDir,"actor.glb")))).toBe(sha256Hex(car));
  const rider = buildSkinnedHumanoidGlb();
  const r = await fixture(rider);
  await expect(processActorGlbInWorkspace({ ...r, outputRelPath:"assets/reduced.glb", maxTriangles:100 }))
    .rejects.toThrow(/skinned actor/);
});

it("reduces shared static mesh instances under the explicit cap and preserves independent wheels", async ({ skip }) => {
  const blender = await discoverBlenderCli();
  if (!blender.compatible || !blender.binaryPath) { skip(); return; }
  const car = withDocument(buildFourWheelGlb(84), doc => {
    doc.scenes[0].nodes.push(doc.nodes.length);
    doc.nodes.push({ name: "SecondDeck", mesh: 0, translation: [0, -0.02, 0] });
  });
  const f = await fixture(car);
  const result = await processActorGlbInWorkspace({ ...f, role:"vehicle_prop",
    outputRelPath:"assets/reduced.glb", targetHeightMeters:1.25, maxTriangles:12000,
    configuredBlenderPath:blender.binaryPath });
  expect(result.mode).toBe("blender-normalized");
  expect(result.inspection.triangleCount).toBeLessThanOrEqual(12000);
  expect(result.inspection.triangleCount).toBeGreaterThan(0);
  expect((result.contract.wheelNodes ?? []).map(s=>s.toLowerCase()).sort()).toEqual(["wheel_fl","wheel_fr","wheel_rl","wheel_rr"]);
  expect(result.contract.rigStatus).toBe("articulated-wheels");
  const optimized = await readFile(path.join(f.workspaceDir, result.outputPath));
  const json = JSON.parse(optimized.toString("utf8", 20, 20 + optimized.readUInt32LE(12)));
  expect(json.nodes).toEqual(expect.arrayContaining([
    expect.objectContaining({ name: "Platform", mesh: expect.any(Number) }),
    expect.objectContaining({ name: "SecondDeck", mesh: expect.any(Number) }),
  ]));
  expect(sha256Hex(await readFile(path.join(f.workspaceDir,"actor.glb")))).toBe(sha256Hex(car));
}, 45_000);

function buildFighterWithGearGlb(): Buffer {
  const makeBox = (min: [number, number, number], max: [number, number, number]) => {
    const [x0, y0, z0] = min;
    const [x1, y1, z1] = max;
    const pos = new Float32Array([
      x0, y0, z0, x1, y0, z0, x1, y1, z0, x0, y1, z0,
      x0, y0, z1, x1, y0, z1, x1, y1, z1, x0, y1, z1,
    ]);
    const idx = new Uint16Array([
      0, 2, 1, 0, 3, 2, 4, 5, 6, 4, 6, 7,
      0, 1, 5, 0, 5, 4, 2, 3, 7, 2, 7, 6,
      0, 4, 7, 0, 7, 3, 1, 2, 6, 1, 6, 5,
    ]);
    return { pos, idx, min, max };
  };
  const parts = [
    { name: "HeroBody", ...makeBox([-0.2, 0, -0.12], [0.2, 1.75, 0.12]) },
    { name: "IronSword", ...makeBox([-0.76, 0.92, -0.03], [-0.60, 1.55, 0.03]) },
    { name: "OakShield", ...makeBox([0.58, 0.85, -0.04], [0.74, 1.28, 0.04]) },
  ];
  const chunks: Buffer[] = [];
  const bufferViews: any[] = [];
  const accessors: any[] = [];
  const meshes: any[] = [];
  const nodes: any[] = [];
  let offset = 0;
  const pushBuf = (arr: Float32Array | Uint16Array, target: number) => {
    const pad = (-offset) % 4;
    if (pad) { chunks.push(Buffer.alloc(pad)); offset += pad; }
    const raw = Buffer.from(arr.buffer, arr.byteOffset, arr.byteLength);
    const bvIndex = bufferViews.length;
    bufferViews.push({ buffer: 0, byteOffset: offset, byteLength: raw.length, target });
    chunks.push(raw);
    offset += raw.length;
    return bvIndex;
  };
  for (const part of parts) {
    const posBv = pushBuf(part.pos, 34962);
    const posAcc = accessors.length;
    accessors.push({ bufferView: posBv, componentType: 5126, count: 8, type: "VEC3", min: part.min, max: part.max });
    const idxBv = pushBuf(part.idx, 34963);
    const idxAcc = accessors.length;
    accessors.push({ bufferView: idxBv, componentType: 5123, count: 36, type: "SCALAR" });
    const meshIdx = meshes.length;
    meshes.push({ name: part.name, primitives: [{ attributes: { POSITION: posAcc }, indices: idxAcc }] });
    nodes.push({ name: part.name, mesh: meshIdx });
  }
  const binPad = (-offset) % 4;
  if (binPad) { chunks.push(Buffer.alloc(binPad)); offset += binPad; }
  const bin = Buffer.concat(chunks);
  const doc = {
    asset: { version: "2.0" },
    scene: 0,
    scenes: [{ nodes: parts.map((_, i) => i) }],
    nodes,
    meshes,
    accessors,
    bufferViews,
    buffers: [{ byteLength: bin.length }],
  };
  const json = Buffer.from(JSON.stringify(doc));
  const jsonPad = Buffer.alloc((-json.length) % 4, 32);
  const jsonLen = json.length + jsonPad.length;
  const total = 12 + 8 + jsonLen + 8 + bin.length;
  const header = Buffer.alloc(20);
  header.write("glTF", 0, "ascii");
  header.writeUInt32LE(2, 4);
  header.writeUInt32LE(total, 8);
  header.writeUInt32LE(jsonLen, 12);
  header.writeUInt32LE(0x4e4f534a, 16);
  const binHeader = Buffer.alloc(8);
  binHeader.writeUInt32LE(bin.length, 0);
  binHeader.writeUInt32LE(0x004e4942, 4);
  return Buffer.concat([header, json, jsonPad, binHeader, bin]);
}

it("validates optional rigidAttachments in actor contracts and propagates GLB extras & CLI flags", async () => {
  const rawCrate = generateProceduralGlbBuffer({ preset: "crate" }).glbBuffer;
  const report = inspectGlbBuffer(rawCrate);
  const baseContract = buildActorContractFromInspection({
    actorId: "fighter",
    role: "humanoid_actor",
    stylePreset: "pbr",
    sourceGlbPath: "assets/models/fighter.glb",
    sourceGlbSha256: "b".repeat(64),
    inspection: report,
  });
  // Backwards compatibility: contracts without rigidAttachments validate cleanly.
  expect(baseContract.rigidAttachments).toBeUndefined();
  expect(validateActorContractFile(baseContract).rigidAttachments).toBeUndefined();

  // Valid rigidAttachments arrays (empty or populated) validate cleanly.
  expect(validateActorContractFile({ ...baseContract, rigidAttachments: [] }).rigidAttachments).toEqual([]);
  const validBindings = [
    { meshName: "IronSword", bone: "hand_item_r" },
    { meshName: "OakShield", bone: "hand_item_l" },
  ];
  expect(validateActorContractFile({ ...baseContract, rigidAttachments: validBindings }).rigidAttachments)
    .toEqual(validBindings);

  // Reject malformed rigidAttachments entries.
  for (const bad of [
    "IronSword",
    [null],
    [{}],
    [{ meshName: "", bone: "hand_item_r" }],
    [{ meshName: "IronSword", bone: "   " }],
    [{ meshName: 123, bone: "hand_item_r" }],
    [
      { meshName: "IronSword", bone: "hand_item_r" },
      { meshName: "IronSword", bone: "hand_r" },
    ],
  ]) {
    expect(() => validateActorContractFile({ ...baseContract, rigidAttachments: bad })).toThrow(/rigidAttachments/);
  }

  // GLB asset.extras.pressmake.rigidAttachments is extracted and written to .actor.json.
  const withExtras = withDocument(buildMinimalValidGlb(), doc => {
    doc.asset = {
      version: "2.0",
      extras: { pressmake: { rigidAttachments: validBindings } },
    };
  });
  const rigMeta = inspectGlbRigMetadata(withExtras, "humanoid_actor", inspectGlbBuffer(withExtras));
  expect(rigMeta.rigidAttachments).toEqual(validBindings);

  // Verify processActorGlbInWorkspace passes --rigid-attachments by default on humanoid autoRig
  // and --no-rigid-attachments when rigidAttachments=false.
  const f = await fixture(withExtras);
  const flagProbe = [
    "const fs=require('node:fs');",
    "const args=process.argv.slice(process.argv.indexOf('--')+1);",
    "fs.writeFileSync(process.argv[1], JSON.stringify(args));",
    "fs.copyFileSync(args[0], args[1]);",
  ].join("\n");
  const flagsFile1 = path.join(f.workspaceDir, "flags1.json");
  const resDefault = await processActorGlbInWorkspace({
    workspaceDir: f.workspaceDir,
    inputRelPath: "actor.glb",
    outputRelPath: "assets/default.glb",
    role: "humanoid_actor",
    targetHeightMeters: 1,
    autoRig: true,
    spawnSpec: { command: process.execPath, args: ["-e", flagProbe, flagsFile1] },
  });
  expect(JSON.parse(await readFile(flagsFile1, "utf8"))).toContain("--rigid-attachments");
  expect(resDefault.contract.rigidAttachments).toEqual(validBindings);

  const flagsFile2 = path.join(f.workspaceDir, "flags2.json");
  await processActorGlbInWorkspace({
    workspaceDir: f.workspaceDir,
    inputRelPath: "actor.glb",
    outputRelPath: "assets/disabled.glb",
    role: "humanoid_actor",
    targetHeightMeters: 1,
    autoRig: true,
    rigidAttachments: false,
    spawnSpec: { command: process.execPath, args: ["-e", flagProbe, flagsFile2] },
  });
  expect(JSON.parse(await readFile(flagsFile2, "utf8"))).toContain("--no-rigid-attachments");
});

it("auto-rigs handheld weapon and shield meshes rigidly to hand_item_r and hand_item_l in Blender", async ctx => {
  const blender = await discoverBlenderCli();
  if (!blender.compatible || !blender.binaryPath) return ctx.skip();
  const fighter = buildFighterWithGearGlb();
  const f = await fixture(fighter);
  const res = await processActorGlbInWorkspace({
    workspaceDir: f.workspaceDir,
    inputRelPath: "actor.glb",
    outputRelPath: "assets/fighter-rigged.glb",
    role: "humanoid_actor",
    targetHeightMeters: 1.75,
    autoRig: true,
    rigidAttachments: true,
    configuredBlenderPath: blender.binaryPath,
  });
  expect(res.mode).toBe("blender-normalized");
  expect(res.contract.readyForAnimation).toBe(true);
  expect(res.contract.rigidAttachments).toEqual(
    expect.arrayContaining([
      { meshName: "IronSword", bone: "hand_item_r" },
      { meshName: "OakShield", bone: "hand_item_l" },
    ]),
  );
  const parsedSidecar = validateActorContractFile(
    JSON.parse(await readFile(path.join(f.workspaceDir, res.contractPath), "utf8")),
  );
  expect(parsedSidecar.rigidAttachments).toEqual(res.contract.rigidAttachments);

  // Verify exported GLB weights for IronSword and OakShield are 100% rigid on a single bone.
  const glb = await readFile(path.join(f.workspaceDir, res.outputPath));
  const jsonLen = glb.readUInt32LE(12);
  const doc = JSON.parse(glb.toString("utf8", 20, 20 + jsonLen));
  const bin = glb.subarray(20 + jsonLen + 8);
  const joints: number[] = doc.skins[0].joints;
  for (const [meshName, expectedBone] of [["IronSword", "hand_item_r"], ["OakShield", "hand_item_l"]] as const) {
    const node = doc.nodes.find((n: any) => n.name === meshName);
    expect(node).toBeDefined();
    const prim = doc.meshes[node.mesh].primitives[0];
    const wAcc = doc.accessors[prim.attributes.WEIGHTS_0];
    const jAcc = doc.accessors[prim.attributes.JOINTS_0];
    const wBv = doc.bufferViews[wAcc.bufferView];
    const jBv = doc.bufferViews[jAcc.bufferView];
    const wOff = (wBv.byteOffset ?? 0) + (wAcc.byteOffset ?? 0);
    const jOff = (jBv.byteOffset ?? 0) + (jAcc.byteOffset ?? 0);
    const expectedJointSlot = joints.findIndex(jIdx => doc.nodes[jIdx]?.name === expectedBone);
    expect(expectedJointSlot).toBeGreaterThanOrEqual(0);
    for (let v = 0; v < wAcc.count; v++) {
      const w0 = bin.readFloatLE(wOff + v * 16);
      const w1 = bin.readFloatLE(wOff + v * 16 + 4);
      const w2 = bin.readFloatLE(wOff + v * 16 + 8);
      const w3 = bin.readFloatLE(wOff + v * 16 + 12);
      const j0 = jAcc.componentType === 5121 ? bin.readUInt8(jOff + v * 4) : bin.readUInt16LE(jOff + v * 8);
      expect(j0).toBe(expectedJointSlot);
      expect(w0).toBeCloseTo(1, 5);
      expect(w1 + w2 + w3).toBeCloseTo(0, 5);
    }
  }
}, 60_000);

it("supports creature_actor role with capsule collider, default height 1.4m, and character runtime budget", async () => {
  const creatureGlb = generateProceduralGlbBuffer({ preset: "crate" }).glbBuffer;
  const report = inspectGlbBuffer(creatureGlb);
  const contract = buildActorContractFromInspection({
    actorId: "frost-wolf",
    role: "creature_actor",
    stylePreset: "pbr",
    sourceGlbPath: "assets/models/wolf.glb",
    sourceGlbSha256: "c".repeat(64),
    inspection: report,
  });
  expect(contract.role).toBe("creature_actor");
  expect(contract.heightMeters).toBe(1.4);
  expect(contract.collider.kind).toBe("capsule");
  expect(contract.readyForAnimation).toBe(true);
  expect(validateActorContractFile(contract).role).toBe("creature_actor");
  expect(resolveActorRuntimeBudget("creature_actor")).toEqual({
    maxTriangles: 50_000,
    maxTextureDimension: 2048,
    maxBytes: 10 * 1024 * 1024,
  });

  const ws = await mkdtemp(path.join(os.tmpdir(), "pm-creature-test-"));
  tempDirs.push(ws);
  await writeFile(path.join(ws, "wolf.glb"), creatureGlb);
  const processed = await processActorGlbInWorkspace({
    workspaceDir: ws,
    inputRelPath: "wolf.glb",
    outputRelPath: "assets/models/wolf-out.glb",
    role: "creature_actor",
    autoRig: false,
  });
  expect(processed.contract.role).toBe("creature_actor");
  expect(processed.contract.collider.kind).toBe("capsule");
  expect(processed.readyForAnimation).toBe(true);
});

it("estimates adaptive humanoid proportions via Python 40-slice cross-sections for 1:2 chibi vs 1:7.5 adult", async () => {
  const scriptDir = path.dirname(resolveActorScriptPath());
  const pyCode = [
    "import json, math, sys",
    "sys.path.insert(0, sys.argv[1])",
    "import process_actor_glb as pag",
    "def cyl(cx, cy, z0, z1, rx, ry, nz=14, nt=16):",
    "    return [(cx + rx*math.cos(2*math.pi*t/nt), cy + ry*math.sin(2*math.pi*t/nt), z0 + (z1-z0)*(z+0.5)/nz) for z in range(nz) for t in range(nt)]",
    "def ell(cx, cy, cz, rx, ry, rz, nz=16, nt=20):",
    "    pts=[]",
    "    for z in range(nz):",
    "        u = -0.95 + 1.90*z/max(1, nz-1)",
    "        r = math.sqrt(max(0.0, 1.0 - u*u))",
    "        pts.extend([(cx + rx*r*math.cos(2*math.pi*t/nt), cy + ry*r*math.sin(2*math.pi*t/nt), cz + rz*u) for t in range(nt)])",
    "    return pts",
    "def arm(x0, z0, x1, z1, r, n=10):",
    "    pts=[]",
    "    for i in range(n):",
    "        t=i/max(1,n-1)",
    "        pts.extend(cyl(x0+(x1-x0)*t, 0.0, z0+(z1-z0)*t-r*0.5, z0+(z1-z0)*t+r*0.5, r, r, nz=2, nt=10))",
    "    return pts",
    "h = 1.75",
    "chibi = cyl(-0.085*h,0,0,0.28*h,0.055*h,0.055*h) + cyl(0.085*h,0,0,0.28*h,0.055*h,0.055*h) + cyl(0,0,0.28*h,0.50*h,0.14*h,0.10*h,12,18) + cyl(0,0,0.50*h,0.56*h,0.07*h,0.065*h,4,14) + ell(0,0,0.78*h,0.23*h,0.21*h,0.22*h,18,22) + arm(-0.15*h,0.46*h,-0.34*h,0.46*h,0.04*h) + arm(0.15*h,0.46*h,0.34*h,0.46*h,0.04*h)",
    "adult = cyl(-0.07*h,0,0,0.49*h,0.045*h,0.045*h,20,14) + cyl(0.07*h,0,0,0.49*h,0.045*h,0.045*h,20,14) + cyl(0,0,0.49*h,0.84*h,0.11*h,0.075*h,16,18) + cyl(0,0,0.84*h,0.885*h,0.042*h,0.042*h,4,14) + ell(0,0,0.9425*h,0.065*h,0.075*h,0.0575*h,10,18) + arm(-0.12*h,0.81*h,-0.35*h,0.56*h,0.032*h) + arm(0.12*h,0.81*h,0.35*h,0.56*h,0.032*h)",
    "degen = [(-0.2,-0.12,z) for z in (0.0,0.6,1.2,1.75)]*4 + [(0.2,0.12,z) for z in (0.0,0.6,1.2,1.75)]*4",
    "print(json.dumps({",
    "    'chibi': pag.estimate_humanoid_proportions_from_points(chibi, h),",
    "    'adult': pag.estimate_humanoid_proportions_from_points(adult, h),",
    "    'degen': pag.estimate_humanoid_proportions_from_points(degen, h),",
    "}))",
  ].join("\n");
  const { stdout } = await promisify(execFile)("python3", ["-B", "-c", pyCode, scriptDir]);
  const parsed = JSON.parse(stdout) as Record<string, Record<string, number>>;
  const chibi = parsed.chibi!;
  const adult = parsed.adult!;
  const degen = parsed.degen!;

  // Chibi 1:2 should detect dramatically lower crotch, shoulder, and neck ratios and a larger head share than 1:7.5 adult
  expect(chibi.crotch_ratio).toBeLessThan(0.38);
  expect(chibi.neck_ratio).toBeLessThan(0.66);
  expect(chibi.head_height_ratio).toBeGreaterThan(0.30);

  expect(adult.crotch_ratio).toBeGreaterThan(0.42);
  expect(adult.neck_ratio).toBeGreaterThan(0.80);
  expect(adult.head_height_ratio).toBeLessThan(0.16);

  expect(chibi.neck_ratio!).toBeLessThan(adult.neck_ratio! - 0.20);
  expect(chibi.shoulder_ratio!).toBeLessThan(adult.shoulder_ratio! - 0.20);
  expect(chibi.crotch_ratio!).toBeLessThan(adult.crotch_ratio! - 0.12);
  // T-pose chibi vs A-pose adult arm angles adapt cleanly
  expect(chibi.arm_angle_rad!).toBeGreaterThan(-0.35);
  expect(adult.arm_angle_rad!).toBeLessThan(-0.55);

  // Strict monotonic positive bone lengths across all three outputs
  for (const p of [chibi, adult, degen]) {
    expect(p.foot_ratio).toBeGreaterThan(0);
    expect(p.ankle_ratio).toBeGreaterThan(p.foot_ratio!);
    expect(p.knee_ratio).toBeGreaterThan(p.ankle_ratio!);
    expect(p.thigh_ratio).toBeGreaterThan(p.knee_ratio!);
    expect(p.hips_ratio).toBeGreaterThan(p.thigh_ratio!);
    expect(p.spine_ratio).toBeGreaterThan(p.hips_ratio!);
    expect(p.spine1_ratio).toBeGreaterThan(p.spine_ratio!);
    expect(p.spine2_ratio).toBeGreaterThan(p.spine1_ratio!);
    expect(p.neck_ratio).toBeGreaterThan(p.spine2_ratio!);
    expect(p.head_ratio).toBeGreaterThan(p.neck_ratio!);
    expect(p.head_ratio).toBeLessThan(1.0);
    expect(p.shoulder_ratio).toBeGreaterThan(p.spine1_ratio!);
    expect(p.shoulder_ratio).toBeLessThan(p.neck_ratio!);
  }
  expect(degen.confidence).toBe(0);
});

function buildChibiMeshGlb(targetScale = 1.0): Buffer {
  const pts: number[] = [];
  const indices: number[] = [];
  const pushRingGrid = (
    cx: number, cz: number, y0: number, y1: number, rx: number, rz: number,
    ny = 10, ntheta = 16,
  ) => {
    const base = pts.length / 3;
    for (let iy = 0; iy < ny; iy++) {
      const y = y0 + (y1 - y0) * (iy / Math.max(1, ny - 1));
      for (let it = 0; it < ntheta; it++) {
        const a = (2 * Math.PI * it) / ntheta;
        pts.push((cx + rx * Math.cos(a)) * targetScale, y * targetScale, (cz + rz * Math.sin(a)) * targetScale);
      }
    }
    for (let iy = 0; iy < ny - 1; iy++) {
      for (let it = 0; it < ntheta; it++) {
        const nextT = (it + 1) % ntheta;
        const a = base + iy * ntheta + it;
        const b = base + iy * ntheta + nextT;
        const c = base + (iy + 1) * ntheta + it;
        const d = base + (iy + 1) * ntheta + nextT;
        indices.push(a, c, b, b, c, d);
      }
    }
  };
  const pushEllipsoid = (cx: number, cy: number, cz: number, rx: number, ry: number, rz: number, ny = 14, ntheta = 20) => {
    const base = pts.length / 3;
    for (let iy = 0; iy < ny; iy++) {
      const u = -0.95 + (1.9 * iy) / Math.max(1, ny - 1);
      const r = Math.sqrt(Math.max(0.01, 1 - u * u));
      const y = cy + ry * u;
      for (let it = 0; it < ntheta; it++) {
        const a = (2 * Math.PI * it) / ntheta;
        pts.push((cx + rx * r * Math.cos(a)) * targetScale, y * targetScale, (cz + rz * r * Math.sin(a)) * targetScale);
      }
    }
    for (let iy = 0; iy < ny - 1; iy++) {
      for (let it = 0; it < ntheta; it++) {
        const nextT = (it + 1) % ntheta;
        const a = base + iy * ntheta + it;
        const b = base + iy * ntheta + nextT;
        const c = base + (iy + 1) * ntheta + it;
        const d = base + (iy + 1) * ntheta + nextT;
        indices.push(a, c, b, b, c, d);
      }
    }
  };
  // Note: glTF Y is up (maps to Blender Z). 1:2 Chibi proportions:
  pushRingGrid(-0.085, 0, 0.0, 0.28, 0.055, 0.055, 14, 14);
  pushRingGrid(0.085, 0, 0.0, 0.28, 0.055, 0.055, 14, 14);
  pushRingGrid(0, 0, 0.28, 0.50, 0.14, 0.10, 12, 18);
  pushRingGrid(0, 0, 0.50, 0.56, 0.07, 0.065, 4, 14);
  pushEllipsoid(0, 0.78, 0, 0.23, 0.22, 0.21, 18, 22);
  // T-pose arms along X at Y=0.46
  for (const side of [-1, 1]) {
    pushEllipsoid(side * 0.24, 0.46, 0, 0.10, 0.04, 0.04, 6, 12);
  }

  let minX = Infinity, minY = Infinity, minZ = Infinity;
  let maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;
  for (let i = 0; i < pts.length; i += 3) {
    minX = Math.min(minX, pts[i]!); maxX = Math.max(maxX, pts[i]!);
    minY = Math.min(minY, pts[i + 1]!); maxY = Math.max(maxY, pts[i + 1]!);
    minZ = Math.min(minZ, pts[i + 2]!); maxZ = Math.max(maxZ, pts[i + 2]!);
  }
  const posBuf = Buffer.from(new Float32Array(pts).buffer);
  const idxBuf = Buffer.from(new Uint16Array(indices).buffer);
  const idxPad = (4 - (idxBuf.length % 4)) % 4;
  const bin = Buffer.concat([posBuf, idxBuf, Buffer.alloc(idxPad)]);
  const doc = {
    asset: { version: "2.0" },
    scene: 0,
    scenes: [{ nodes: [0] }],
    nodes: [{ name: "ChibiHero", mesh: 0 }],
    meshes: [{ name: "ChibiHero", primitives: [{ attributes: { POSITION: 0 }, indices: 1 }] }],
    bufferViews: [
      { buffer: 0, byteOffset: 0, byteLength: posBuf.length, target: 34962 },
      { buffer: 0, byteOffset: posBuf.length, byteLength: idxBuf.length, target: 34963 },
    ],
    accessors: [
      { bufferView: 0, componentType: 5126, count: pts.length / 3, type: "VEC3", min: [minX, minY, minZ], max: [maxX, maxY, maxZ] },
      { bufferView: 1, componentType: 5123, count: indices.length, type: "SCALAR" },
    ],
    buffers: [{ byteLength: bin.length }],
  };
  const json = Buffer.from(JSON.stringify(doc));
  const jsonPad = Buffer.alloc((4 - (json.length % 4)) % 4, 32);
  const jsonChunk = Buffer.concat([json, jsonPad]);
  const header = Buffer.alloc(20);
  header.write("glTF", 0, "ascii");
  header.writeUInt32LE(2, 4);
  header.writeUInt32LE(20 + jsonChunk.length + 8 + bin.length, 8);
  header.writeUInt32LE(jsonChunk.length, 12);
  header.writeUInt32LE(0x4e4f534a, 16);
  const binHeader = Buffer.alloc(8);
  binHeader.writeUInt32LE(bin.length, 0);
  binHeader.writeUInt32LE(0x004e4942, 4);
  return Buffer.concat([header, jsonChunk, binHeader, bin]);
}

it("auto-rigs a 1:2 chibi mesh in Blender with adaptive bone heights instead of adult 1.75m proportions", async (ctx) => {
  const blender = await discoverBlenderCli();
  if (!blender.compatible || !blender.binaryPath) return ctx.skip();
  const chibiGlb = buildChibiMeshGlb(1.0);
  const f = await fixture(chibiGlb);
  const targetH = 1.2;
  const res = await processActorGlbInWorkspace({
    workspaceDir: f.workspaceDir,
    inputRelPath: "actor.glb",
    outputRelPath: "assets/chibi-rigged.glb",
    role: "humanoid_actor",
    targetHeightMeters: targetH,
    autoRig: true,
    configuredBlenderPath: blender.binaryPath,
  });
  expect(res.mode).toBe("blender-normalized");
  expect(res.contract.readyForAnimation).toBe(true);
  expect(Object.keys(res.contract.boneMap)).toHaveLength(36);

  const outBytes = await readFile(path.join(f.workspaceDir, res.outputPath));
  const jsonLen = outBytes.readUInt32LE(12);
  const doc = JSON.parse(outBytes.subarray(20, 20 + jsonLen).toString("utf8")) as {
    nodes: Array<{ name?: string; children?: number[]; translation?: [number, number, number]; matrix?: number[] }>;
  };
  const parentOf = new Map<number, number>();
  for (let i = 0; i < doc.nodes.length; i++) {
    for (const c of doc.nodes[i]?.children ?? []) parentOf.set(c, i);
  }
  const worldY = (nodeName: string): number => {
    const idx = doc.nodes.findIndex((n) => n.name === nodeName);
    expect(idx).toBeGreaterThanOrEqual(0);
    // Walk parent chain summing Y translations / matrix[13] (no rotated parents between root..head)
    let cur: number | undefined = idx;
    let y = 0;
    while (cur !== undefined) {
      const n = doc.nodes[cur]!;
      if (Array.isArray(n.translation)) y += n.translation[1]!;
      else if (Array.isArray(n.matrix)) y += n.matrix[13]!;
      cur = parentOf.get(cur);
    }
    return y;
  };
  const hipsRatio = worldY("hips") / targetH;
  const neckRatio = worldY("neck") / targetH;
  const headRatio = worldY("head") / targetH;
  expect(hipsRatio).toBeGreaterThan(0.24);
  expect(hipsRatio).toBeLessThan(0.40);
  expect(neckRatio).toBeGreaterThan(0.44);
  expect(neckRatio).toBeLessThan(0.68);
  expect(headRatio).toBeGreaterThan(neckRatio);
  expect(headRatio).toBeLessThan(0.75);
}, 60_000);

it("passes --bake-smooth-normals by default for stylized-cel, allows explicit bakeSmoothNormals=false override, and includes recovery hints on in-place/skinned errors", async () => {
  const f = await fixture();
  const flagRecorder = [
    "const fs = require('node:fs');",
    "const sep = process.argv.indexOf('--');",
    "const rest = process.argv.slice(sep + 1);",
    "const [source, output] = rest;",
    "fs.writeFileSync(process.argv[1], JSON.stringify(rest.slice(6)));",
    "fs.copyFileSync(source, output);",
  ].join("\n");

  const runWithFlags = async (name: string, extra: Partial<Parameters<typeof processActorGlbInWorkspace>[0]>) => {
    const flagsFile = path.join(f.workspaceDir, `${name}.flags.json`);
    await processActorGlbInWorkspace({
      ...f,
      outputRelPath: `assets/${name}.glb`,
      spawnSpec: { command: process.execPath, args: ["-e", flagRecorder, flagsFile] },
      ...extra,
    });
    return JSON.parse(await readFile(flagsFile, "utf8")) as string[];
  };

  // 1. styleMode: "stylized-cel" automatically passes --bake-smooth-normals
  const celDefaultFlags = await runWithFlags("cel-default", { styleMode: "stylized-cel" });
  expect(celDefaultFlags).toContain("--style-mode");
  expect(celDefaultFlags).toContain("stylized-cel");
  expect(celDefaultFlags).toContain("--bake-smooth-normals");

  // 2. Explicit bakeSmoothNormals: false disables --bake-smooth-normals even under stylized-cel
  const celOptOutFlags = await runWithFlags("cel-no-smooth", {
    styleMode: "stylized-cel",
    bakeSmoothNormals: false,
  });
  expect(celOptOutFlags).toContain("stylized-cel");
  expect(celOptOutFlags).not.toContain("--bake-smooth-normals");
  expect(celOptOutFlags).toContain("--no-bake-smooth-normals");

  // 3. Explicit bakeSmoothNormals: true enables --bake-smooth-normals under pbr
  const pbrSmoothFlags = await runWithFlags("pbr-smooth", {
    styleMode: "pbr",
    bakeSmoothNormals: true,
  });
  expect(pbrSmoothFlags).toContain("pbr");
  expect(pbrSmoothFlags).toContain("--bake-smooth-normals");

  const parseFlags = [
    "import json, runpy, sys",
    "script, *cases = sys.argv[1:]",
    "parse_args = runpy.run_path(script)['parse_args']",
    "result = []",
    "for flags in cases:",
    "    sys.argv = [script, '--', 'input.glb', 'output.glb', 'environment_prop', '1', '0', 'pbr', *json.loads(flags)]",
    "    result.append(parse_args()[7])",
    "print(json.dumps(result))",
  ].join("\n");
  const { stdout } = await promisify(execFile)("python3", [
    "-B", "-c", parseFlags, resolveActorScriptPath(),
    ...[celDefaultFlags, celOptOutFlags, pbrSmoothFlags, ["--style-mode", "stylized-cel"]].map(flags => JSON.stringify(flags)),
  ]);
  expect(JSON.parse(stdout)).toEqual([true, false, true, true]);

  // 4. Error messages for skinned simplification & in-place reduction include art-source/ -> assets/models/ guidance
  const car = buildFourWheelGlb(84);
  const fCar = await fixture(car);
  await expect(
    processActorGlbInWorkspace({ ...fCar, role: "vehicle_prop", maxTriangles: 12000 }),
  ).rejects.toThrow(/separate output path.*art-source\/.*assets\/models\//s);

  const rider = buildSkinnedHumanoidGlb();
  const fRider = await fixture(rider);
  await expect(
    processActorGlbInWorkspace({ ...fRider, outputRelPath: "assets/reduced.glb", maxTriangles: 100 }),
  ).rejects.toThrow(/skinned actor.*art-source\/.*assets\/models\//s);
});

it("maps +X to left ('l') and -X to right ('r') in Blender -Y-forward space and protects fused long weapons from leg/foot weights (P0-2)", async () => {
  const scriptDir = path.dirname(resolveActorScriptPath());
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "pm-p02-py-"));
  tempDirs.push(tmpDir);
  const sidecarPath = path.join(tmpDir, "hero.actor.json");

  const pyCode = [
    "import json, math, sys",
    "sys.path.insert(0, sys.argv[1])",
    "sidecar_path = sys.argv[2]",
    "import process_actor_glb as pag",
    "h = 2.35",
    "p = pag.default_humanoid_proportions(h)",
    "bones = {}",
    "bones['hips'] = ((0.0, 0.0, p['hips_ratio']*h), (0.0, 0.0, p['spine_ratio']*h))",
    "bones['spine2'] = ((0.0, 0.0, p['spine2_ratio']*h), (0.0, 0.0, p['neck_ratio']*h))",
    "bones['head'] = ((0.0, 0.0, p['head_ratio']*h), (0.0, 0.0, h))",
    "sh_x = p['shoulder_half_width_ratio']*h",
    "sh_z = p['shoulder_ratio']*h",
    "hip_x = p['hip_half_width_ratio']*h",
    "foot_x = p['foot_half_width_ratio']*h",
    "arm_len = p['arm_length_ratio']*h",
    "ux, uz = math.cos(p['arm_angle_rad']), math.sin(p['arm_angle_rad'])",
    "for side, sfx in pag.HUMANOID_SIDE_SIGNS:",
    "    sh = (side * sh_x, 0.0, sh_z)",
    "    el = (sh[0] + side * 0.425 * arm_len * ux, 0.0, sh[2] + 0.425 * arm_len * uz)",
    "    wr = (el[0] + side * 0.395 * arm_len * ux, 0.0, el[2] + 0.395 * arm_len * uz)",
    "    ht = (wr[0] + side * 0.180 * arm_len * ux, 0.0, wr[2] + 0.180 * arm_len * uz)",
    "    palm = (0.5*(wr[0]+ht[0]), 0.0, 0.5*(wr[2]+ht[2]))",
    "    bones[f'upperarm_{sfx}'] = (sh, el)",
    "    bones[f'lowerarm_{sfx}'] = (el, wr)",
    "    bones[f'hand_{sfx}'] = (wr, ht)",
    "    bones[f'hand_item_{sfx}'] = (palm, (palm[0], palm[1] - 0.12, palm[2]))",
    "    bones[f'thigh_{sfx}'] = ((side*hip_x, 0.0, p['thigh_ratio']*h), (side*foot_x, 0.0, p['knee_ratio']*h))",
    "    bones[f'calf_{sfx}'] = ((side*foot_x, 0.0, p['knee_ratio']*h), (side*foot_x, 0.0, p['ankle_ratio']*h))",
    "    bones[f'foot_{sfx}'] = ((side*foot_x, 0.0, p['ankle_ratio']*h), (side*foot_x, -0.2, p['foot_ratio']*h))",
    "# Unnamed detached right-hand greatsword on -X reaching down near the ankle",
    "rx = bones['hand_item_r'][0][0]",
    "rz = bones['hand_item_r'][0][2]",
    "right_sword_pts = [(rx - 0.04, -0.05, rz - i * 0.08) for i in range(14)]",
    "# Unnamed detached left-hand shield on +X",
    "lx = bones['hand_item_l'][0][0]",
    "lz = bones['hand_item_l'][0][2]",
    "left_shield_pts = [(lx + 0.03, -0.05, lz + (i - 3) * 0.05) for i in range(8)]",
    "det_right = pag._detect_hand_attachment_bone_from_bones(right_sword_pts, bones, h)",
    "det_left = pag._detect_hand_attachment_bone_from_bones(left_shield_pts, bones, h)",
    "# Fused single-mesh body + hanging right-hand greatsword reaching knee/ankle zone",
    "clean_pts = [(0.0, 0.0, z * h / 20.0) for z in range(21)] * 20",
    "fused_pts = list(clean_pts) + [(rx - 0.10, -0.04, 0.08 + i * 0.05) for i in range(24)]",
    "clean_res = pag.classify_fused_hand_protrusions(clean_pts, bones, h, proportions=p)",
    "fused_res = pag.classify_fused_hand_protrusions(fused_pts, bones, h, proportions=p)",
    "no_bind_res = pag.classify_fused_hand_protrusions(fused_pts, bones, h, proportions=p, bind_rigid=False)",
    "wide_bones = dict(bones, foot_l=((0.35, 0.0, 0.1), (0.35, -0.2, 0.05)))",
    "leg_res = pag.classify_fused_hand_protrusions([(0.468, -0.1, 0.075)] * 24, wide_bones, h, proportions=p)",
    "from types import SimpleNamespace as Obj",
    "mesh = Obj(data=Obj(vertices=[None, None], edges=[Obj(vertices=(0, 1))]))",
    "smoothed = pag.smooth_vertex_weights(mesh, {0: {'hand_l': 1}, 1: {'calf_l': 1}}, set(), lambda i, name: i != 0 or name != 'calf_l')",
    "sword_indices = list(range(len(clean_pts), len(fused_pts)))",
    "pag.update_actor_sidecar(sidecar_path, {",
    "    'wheelNodes': [], 'wheelNodeIndices': [], 'meshCount': 1, 'materialCount': 1,",
    "    'rigStatus': 'skinned-rig', 'autoRigWarning': fused_res['auto_rig_warning'],",
    "    'autoRigRecommendation': 'use-rigid-body-secondary-motion',",
    "})",
    "print(json.dumps({",
    "    'side_signs': list(pag.HUMANOID_SIDE_SIGNS),",
    "    'side_pos_x': pag.side_for_armature_x(0.4),",
    "    'side_neg_x': pag.side_for_armature_x(-0.4),",
    "    'disallow_pos_x': pag.disallowed_side_for_armature_x(0.4),",
    "    'disallow_neg_x': pag.disallowed_side_for_armature_x(-0.4),",
    "    'upperarm_l_x': bones['upperarm_l'][0][0],",
    "    'upperarm_r_x': bones['upperarm_r'][0][0],",
    "    'hand_item_l_x': bones['hand_item_l'][0][0],",
    "    'hand_item_r_x': bones['hand_item_r'][0][0],",
    "    'det_right': det_right,",
    "    'det_left': det_left,",
    "    'clean_warning': clean_res['auto_rig_warning'],",
    "    'wide_foot_excluded': len(leg_res['leg_excluded_indices']),",
    "    'smoothed_protrusion': smoothed[0],",
    "    'named_left_sword': pag.classify_rigid_attachment_bone('LeftSword', bones),",
    "    'fused_warning': fused_res['auto_rig_warning'],",
    "    'rigid_opt_out_preserved': not no_bind_res['rigid_protrusion_bone'] and no_bind_res['leg_excluded_indices'] == fused_res['leg_excluded_indices'],",
    "    'all_sword_excluded_from_legs': all(i in fused_res['leg_excluded_indices'] for i in sword_indices),",
    "    'low_sword_bound_to_hand_r': all(fused_res['rigid_protrusion_bone'].get(i) == 'hand_item_r' for i in sword_indices[:10]),",
    "}))",
  ].join("\n");

  const { stdout } = await promisify(execFile)("python3", ["-B", "-c", pyCode, scriptDir, sidecarPath]);
  const res = JSON.parse(stdout);

  expect(res.side_signs).toEqual([[1.0, "l"], [-1.0, "r"]]);
  expect(res.side_pos_x).toBe("l");
  expect(res.side_neg_x).toBe("r");
  expect(res.disallow_pos_x).toBe("r");
  expect(res.disallow_neg_x).toBe("l");
  expect(res.upperarm_l_x).toBeGreaterThan(0);
  expect(res.upperarm_r_x).toBeLessThan(0);
  expect(res.hand_item_l_x).toBeGreaterThan(0);
  expect(res.hand_item_r_x).toBeLessThan(0);
  expect(res.det_right).toBe("hand_item_r");
  expect(res.det_left).toBe("hand_item_l");
  expect(res.clean_warning).toBeNull();
  expect(res.wide_foot_excluded).toBe(0);
  expect(res.smoothed_protrusion).toEqual({ hand_l: 1 });
  expect(res.named_left_sword).toBe("hand_item_l");
  expect(typeof res.fused_warning).toBe("string");
  expect(res.fused_warning).toMatch(/knee\/ankle/i);
  expect(res.fused_warning).toMatch(/autoRig=false/i);
  expect(res.rigid_opt_out_preserved).toBe(true);
  expect(res.all_sword_excluded_from_legs).toBe(true);
  expect(res.low_sword_bound_to_hand_r).toBe(true);

  const sidecar = JSON.parse(await readFile(sidecarPath, "utf8"));
  expect(sidecar.autoRigWarning).toBe(res.fused_warning);
  expect(sidecar.autoRigRecommendation).toBe("use-rigid-body-secondary-motion");
  expect(sidecar.warnings).toContain(res.fused_warning);
});

it("places left bones at +X and right bones at -X in Blender and excludes leg/foot weights on fused downward swords (P0-2)", async (ctx) => {
  const blender = await discoverBlenderCli();
  if (!blender.compatible || !blender.binaryPath) return ctx.skip();

  // Build a fused single-mesh humanoid with a long downward right-hand sword at -X reaching y=0.05m.
  const pts: number[] = [];
  const indices: number[] = [];
  const pushBox = (x0: number, y0: number, z0: number, x1: number, y1: number, z1: number) => {
    const b = pts.length / 3;
    pts.push(
      x0, y0, z0, x1, y0, z0, x1, y1, z0, x0, y1, z0,
      x0, y0, z1, x1, y0, z1, x1, y1, z1, x0, y1, z1,
    );
    indices.push(
      b, b + 2, b + 1, b, b + 3, b + 2, b + 4, b + 5, b + 6, b + 4, b + 6, b + 7,
      b, b + 1, b + 5, b, b + 5, b + 4, b + 2, b + 3, b + 7, b + 2, b + 7, b + 6,
      b, b + 4, b + 7, b, b + 7, b + 3, b + 1, b + 2, b + 6, b + 1, b + 6, b + 5,
    );
  };
  // Body torso/legs/head + arms (glTF Y-up)
  pushBox(-0.18, 0.0, -0.10, -0.04, 0.85, 0.10);
  pushBox(0.04, 0.0, -0.10, 0.18, 0.85, 0.10);
  pushBox(-0.20, 0.85, -0.12, 0.20, 1.50, 0.12);
  pushBox(-0.12, 1.50, -0.12, 0.12, 1.75, 0.12);
  pushBox(-0.56, 0.95, -0.06, -0.20, 1.38, 0.06);
  pushBox(0.20, 0.95, -0.06, 0.56, 1.38, 0.06);
  // Fused long right-hand sword extending laterally at x=[-0.72, -0.58] down to ankle y=0.05..1.10
  for (let i = 0; i < 6; i++) {
    const y0 = 0.05 + i * 0.17;
    pushBox(-0.72, y0, -0.03, -0.58, y0 + 0.16, 0.03);
  }
  // Connect sword to right hand so entire geometry is a single connected component
  pushBox(-0.60, 0.96, -0.03, -0.52, 1.06, 0.03);

  let minX = Infinity, minY = Infinity, minZ = Infinity;
  let maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;
  for (let i = 0; i < pts.length; i += 3) {
    minX = Math.min(minX, pts[i]!); maxX = Math.max(maxX, pts[i]!);
    minY = Math.min(minY, pts[i + 1]!); maxY = Math.max(maxY, pts[i + 1]!);
    minZ = Math.min(minZ, pts[i + 2]!); maxZ = Math.max(maxZ, pts[i + 2]!);
  }
  const posBuf = Buffer.from(new Float32Array(pts).buffer);
  const idxBuf = Buffer.from(new Uint16Array(indices).buffer);
  const idxPad = (4 - (idxBuf.length % 4)) % 4;
  const bin = Buffer.concat([posBuf, idxBuf, Buffer.alloc(idxPad)]);
  const doc = {
    asset: { version: "2.0" },
    scene: 0,
    scenes: [{ nodes: [0] }],
    nodes: [{ name: "FusedSwordHero", mesh: 0 }],
    meshes: [{ name: "FusedSwordHero", primitives: [{ attributes: { POSITION: 0 }, indices: 1 }] }],
    bufferViews: [
      { buffer: 0, byteOffset: 0, byteLength: posBuf.length, target: 34962 },
      { buffer: 0, byteOffset: posBuf.length, byteLength: idxBuf.length, target: 34963 },
    ],
    accessors: [
      { bufferView: 0, componentType: 5126, count: pts.length / 3, type: "VEC3", min: [minX, minY, minZ], max: [maxX, maxY, maxZ] },
      { bufferView: 1, componentType: 5123, count: indices.length, type: "SCALAR" },
    ],
    buffers: [{ byteLength: bin.length }],
  };
  const json = Buffer.from(JSON.stringify(doc));
  const jsonPad = Buffer.alloc((4 - (json.length % 4)) % 4, 32);
  const header = Buffer.alloc(20);
  header.write("glTF", 0, "ascii");
  header.writeUInt32LE(2, 4);
  header.writeUInt32LE(20 + json.length + jsonPad.length + 8 + bin.length, 8);
  header.writeUInt32LE(json.length + jsonPad.length, 12);
  header.writeUInt32LE(0x4e4f534a, 16);
  const binHeader = Buffer.alloc(8);
  binHeader.writeUInt32LE(bin.length, 0);
  binHeader.writeUInt32LE(0x004e4942, 4);
  const glb = Buffer.concat([header, json, jsonPad, binHeader, bin]);

  const f = await fixture(glb);
  const res = await processActorGlbInWorkspace({
    workspaceDir: f.workspaceDir,
    inputRelPath: "actor.glb",
    outputRelPath: "assets/fused-sword-hero.glb",
    role: "humanoid_actor",
    targetHeightMeters: 1.75,
    autoRig: true,
    rigidAttachments: true,
    configuredBlenderPath: blender.binaryPath,
  });

  expect(res.mode).toBe("blender-normalized");
  expect(res.inspection.autoRigWarning).toMatch(/knee\/ankle/i);
  expect(res.warnings.some((w) => /knee\/ankle/i.test(w))).toBe(true);

  const outBytes = await readFile(path.join(f.workspaceDir, res.outputPath));
  const jsonLen = outBytes.readUInt32LE(12);
  const outDoc = JSON.parse(outBytes.subarray(20, 20 + jsonLen).toString("utf8")) as {
    nodes: Array<{ name?: string; children?: number[]; translation?: [number, number, number]; mesh?: number }>;
    skins: Array<{ joints: number[] }>;
    meshes: Array<{ primitives: Array<{ attributes: Record<string, number> }> }>;
    accessors: Array<{ bufferView: number; byteOffset?: number; componentType: number; count: number }>;
    bufferViews: Array<{ byteOffset?: number }>;
  };
  const outBin = outBytes.subarray(28 + jsonLen);
  const parentOf = new Map<number, number>();
  for (let i = 0; i < outDoc.nodes.length; i++) {
    for (const c of outDoc.nodes[i]?.children ?? []) parentOf.set(c, i);
  }
  const worldX = (name: string): number => {
    const idx = outDoc.nodes.findIndex((n) => n.name === name);
    expect(idx).toBeGreaterThanOrEqual(0);
    let cur: number | undefined = idx;
    let x = 0;
    while (cur !== undefined) {
      const t = outDoc.nodes[cur]?.translation;
      if (Array.isArray(t)) x += t[0]!;
      cur = parentOf.get(cur);
    }
    return x;
  };
  // Verify glTF +X = character left ("l"), -X = character right ("r")
  expect(worldX("upperarm_l")).toBeGreaterThan(0);
  expect(worldX("upperarm_r")).toBeLessThan(0);
  expect(worldX("foot_l")).toBeGreaterThan(0);
  expect(worldX("foot_r")).toBeLessThan(0);

  // Verify sword tip vertices (x < -0.55, y < 0.35) receive ZERO thigh/calf/foot/toe weights!
  const joints = outDoc.skins[0]!.joints;
  const jointNameBySlot = joints.map((jIdx) => outDoc.nodes[jIdx]?.name ?? "");
  const legSlots = new Set(
    jointNameBySlot
      .map((name, slot) => (/^(?:thigh|calf|foot|toe)_[lr]$/.test(name) ? slot : -1))
      .filter((slot) => slot >= 0),
  );
  const meshNode = outDoc.nodes.find((n) => typeof n.mesh === "number")!;
  const prim = outDoc.meshes[meshNode.mesh!]!.primitives[0]!;
  const posAcc = outDoc.accessors[prim.attributes.POSITION!]!;
  const jAcc = outDoc.accessors[prim.attributes.JOINTS_0!]!;
  const wAcc = outDoc.accessors[prim.attributes.WEIGHTS_0!]!;
  const posOff = (outDoc.bufferViews[posAcc.bufferView]!.byteOffset ?? 0) + (posAcc.byteOffset ?? 0);
  const jOff = (outDoc.bufferViews[jAcc.bufferView]!.byteOffset ?? 0) + (jAcc.byteOffset ?? 0);
  const wOff = (outDoc.bufferViews[wAcc.bufferView]!.byteOffset ?? 0) + (wAcc.byteOffset ?? 0);
  let checkedSwordTipVerts = 0;
  for (let v = 0; v < posAcc.count; v++) {
    const vx = outBin.readFloatLE(posOff + v * 12);
    const vy = outBin.readFloatLE(posOff + v * 12 + 4);
    if (vx < -0.55 && vy < 0.35) {
      checkedSwordTipVerts += 1;
      for (let k = 0; k < 4; k++) {
        const w = outBin.readFloatLE(wOff + v * 16 + k * 4);
        const j = jAcc.componentType === 5121 ? outBin.readUInt8(jOff + v * 4 + k) : outBin.readUInt16LE(jOff + v * 8 + k * 2);
        if (w > 1e-4) {
          expect(legSlots.has(j), `sword tip vert ${v} should not bind to leg bone ${jointNameBySlot[j]}`).toBe(false);
        }
      }
    }
  }
  expect(checkedSwordTipVerts).toBeGreaterThan(0);
}, 60_000);

it("normalizes unrigged actors purely via zero-Blender wasm-normalized mode without invoking Blender", async () => {
  const ws = await mkdtemp(path.join(os.tmpdir(), "pm-actor-wasm-norm-"));
  tempDirs.push(ws);
  const rawSmall = withDocument(generateProceduralGlbBuffer({ preset: "crate", scale: 0.15 }).glbBuffer, (doc) => {
    doc.nodes[0].translation = [1.5, -0.4, -0.8];
  });
  await mkdir(path.join(ws, "art-source"), { recursive: true });
  await writeFile(path.join(ws, "art-source", "voxa-raw.glb"), rawSmall);

  // Use a nonexistent Blender path AND preferWasm=true to guarantee zero Blender subprocesses.
  const res = await processActorGlbInWorkspace({
    workspaceDir: ws,
    inputRelPath: "art-source/voxa-raw.glb",
    outputRelPath: "assets/models/hero.glb",
    actorId: "hero-wasm",
    role: "humanoid_actor",
    targetHeightMeters: 1.75,
    autoRig: false,
    preferWasm: true,
    draco: true,
    configuredBlenderPath: path.join(ws, "missing-blender-binary"),
  });

  expect(res.ok).toBe(true);
  expect(res.mode).toBe("wasm-normalized");
  expect(res.blenderVersion).toBeNull();
  expect(res.inspection.geometryVerified).toBe(true);
  expect(res.inspection.extensionsUsed).toContain("KHR_draco_mesh_compression");
  expect(res.inspection.bounds).not.toBeNull();
  expect(res.inspection.bounds!.min[1]).toBeCloseTo(0, 2);
  expect(res.inspection.bounds!.max[1]).toBeCloseTo(1.75, 2);
  expect(res.contract.sourceGlbPath).toBe("assets/models/hero.glb");
  expect(res.contract.heightMeters).toBe(1.75);
  expect(res.contract.pivotGrounded).toBe(true);

  const sidecar = validateActorContractFile(
    JSON.parse(await readFile(path.join(ws, res.contractPath), "utf8")),
  );
  expect(sidecar.actorId).toBe("hero-wasm");
  expect(sidecar.sourceGlbSha256).toBe(res.outputSha256);
});

it("centers a grounded slot model that already matches the target height", async () => {
  const input = withDocument(buildMinimalValidGlb(), (doc) => { doc.nodes[0].translation = [3, 0, -2]; });
  const source = await fixture(input);
  const output = await processActorGlbInWorkspace({ ...source,
    outputRelPath: "assets/centered.glb", preferWasm: true, centerOnOrigin: true,
  });
  expect(output.mode).toBe("wasm-normalized");
  expect(output.inspection.bounds).toMatchObject({ min: [-0.5, 0, 0], max: [0.5, 1, 0] });
  expect(await readFile(path.join(source.workspaceDir, source.inputRelPath))).toEqual(input);
  expect(output.contract.sourceGlbSha256).toBe(sha256Hex(await readFile(path.join(source.workspaceDir, output.outputPath))));
});

function padStillWebpWithJunkChunk(baseWebp: Buffer, targetWebpBytes: number): Buffer {
  const evenBase = baseWebp.length % 2 === 1 ? Buffer.concat([baseWebp, Buffer.alloc(1)]) : baseWebp;
  const junkPayloadLen = Math.max(0, targetWebpBytes - evenBase.length - 8);
  const evenPayloadLen = junkPayloadLen + (junkPayloadLen & 1);
  const junkHeader = Buffer.alloc(8);
  junkHeader.write("JUNK", 0, "ascii");
  junkHeader.writeUInt32LE(evenPayloadLen, 4);
  const padded = Buffer.concat([evenBase, junkHeader, Buffer.alloc(evenPayloadLen)]);
  padded.writeUInt32LE(padded.length - 8, 4);
  return padded;
}

function embedWebpTextureInGlb(baseGlb: Buffer, webpBytes: Buffer): Buffer {
  const jsonEnd = 20 + baseGlb.readUInt32LE(12);
  const doc = JSON.parse(baseGlb.toString("utf8", 20, jsonEnd));
  const origBin = baseGlb.subarray(jsonEnd + 8);
  const alignPad = (4 - (origBin.length % 4)) % 4;
  const webpOffset = origBin.length + alignPad;
  const tailPad = (4 - ((webpOffset + webpBytes.length) % 4)) % 4;
  const newBin = Buffer.concat([origBin, Buffer.alloc(alignPad), webpBytes, Buffer.alloc(tailPad)]);

  doc.extensionsUsed = ["EXT_texture_webp"];
  doc.extensionsRequired = ["EXT_texture_webp"];
  doc.buffers = [{ byteLength: newBin.length }];
  doc.bufferViews.push({ buffer: 0, byteOffset: webpOffset, byteLength: webpBytes.length });
  const webpViewIdx = doc.bufferViews.length - 1;
  doc.images = [{ mimeType: "image/webp", bufferView: webpViewIdx }];
  doc.textures = [{ extensions: { EXT_texture_webp: { source: 0 } } }];
  doc.materials = [{ name: "CreaturePbr", pbrMetallicRoughness: { baseColorTexture: { index: 0 } } }];
  doc.meshes[0].primitives[0].material = 0;

  const json = Buffer.from(JSON.stringify(doc));
  const jsonPad = Buffer.alloc((4 - (json.length % 4)) % 4, 32);
  const jsonLen = json.length + jsonPad.length;
  const header = Buffer.alloc(20);
  header.write("glTF", 0, "ascii");
  header.writeUInt32LE(2, 4);
  header.writeUInt32LE(20 + jsonLen + 8 + newBin.length, 8);
  header.writeUInt32LE(jsonLen, 12);
  header.writeUInt32LE(0x4e4f534a, 16);
  const binHeader = Buffer.alloc(8);
  binHeader.writeUInt32LE(newBin.length, 0);
  binHeader.writeUInt32LE(0x004e4942, 4);
  return Buffer.concat([header, json, jsonPad, binHeader, newBin]);
}

it("accepts a 7.24 MiB 50k Draco + 2K WebP creature_actor and still rejects files exceeding the raised byte budget", async () => {
  // All actor tier byte budgets remain strictly below the 15 MiB Cloud single-file cap.
  const CLOUD_SINGLE_FILE_CAP = 15 * 1024 * 1024;
  expect(ACTOR_ROLE_BUDGETS.hero.maxBytes).toBe(12 * 1024 * 1024);
  expect(ACTOR_ROLE_BUDGETS.humanoid_actor.maxBytes).toBe(10 * 1024 * 1024);
  expect(ACTOR_ROLE_BUDGETS.creature_actor.maxBytes).toBe(10 * 1024 * 1024);
  expect(ACTOR_ROLE_BUDGETS.vehicle_prop.maxBytes).toBe(10 * 1024 * 1024);
  expect(ACTOR_ROLE_BUDGETS.environment_prop.maxBytes).toBe(8 * 1024 * 1024);
  for (const budget of Object.values(ACTOR_ROLE_BUDGETS)) {
    expect(budget.maxBytes).toBeLessThan(CLOUD_SINGLE_FILE_CAP);
  }

  const base2kWebp = await sharp({
    create: { width: 2048, height: 2048, channels: 4, background: { r: 96, g: 136, b: 184, alpha: 1 } },
  })
    .webp({ quality: 85 })
    .toBuffer();
  const base50kGlb = buildMinimalValidGlb({ name: "RiverBoss", triangles: 50_000 });

  const ws = await mkdtemp(path.join(os.tmpdir(), "pm-creature-budget-"));
  tempDirs.push(ws);
  await mkdir(path.join(ws, "art-source"), { recursive: true });

  // 1. Valid 7.24 MiB (~7,587,628 B) 50k creature_actor with 2048x2048 WebP + Draco passes wasm-normalized budget gate.
  const validWebp = padStillWebpWithJunkChunk(base2kWebp, 7_560_000);
  await writeFile(path.join(ws, "art-source", "boss-7m24_raw.glb"), embedWebpTextureInGlb(base50kGlb, validWebp));

  const res = await processActorGlbInWorkspace({
    workspaceDir: ws,
    inputRelPath: "art-source/boss-7m24_raw.glb",
    outputRelPath: "assets/models/boss-guardian.glb",
    actorId: "boss-guardian",
    role: "creature_actor",
    budgetTier: "creature_actor",
    targetHeightMeters: 3.15,
    autoRig: false,
    preferWasm: true,
    draco: true,
    configuredBlenderPath: path.join(ws, "missing-blender-binary"),
  });

  expect(res.ok).toBe(true);
  expect(res.mode).toBe("wasm-normalized");
  expect(res.inspection.triangleCount).toBe(50_000);
  expect(res.inspection.geometryVerified).toBe(true);
  expect(res.inspection.extensionsUsed).toEqual(
    expect.arrayContaining(["KHR_draco_mesh_compression", "EXT_texture_webp"]),
  );
  expect(res.inspection.fileBytes).toBeGreaterThan(7.2 * 1024 * 1024);
  expect(res.inspection.fileBytes).toBeLessThanOrEqual(ACTOR_ROLE_BUDGETS.creature_actor.maxBytes);

  const publishedBytes = await readFile(path.join(ws, res.outputPath));
  const intake = await assessGlbRuntimeIntakeAsync(publishedBytes, { budgetTier: "creature_actor" });
  expect(intake.status).toBe("eligible-for-scene-review");
  expect(intake.issues).toEqual([]);

  // 2. Oversized (> 10 MiB) creature_actor is still rejected by the byte budget before publication.
  const oversizedWebp = padStillWebpWithJunkChunk(base2kWebp, ACTOR_ROLE_BUDGETS.creature_actor.maxBytes + 64 * 1024);
  await writeFile(path.join(ws, "art-source", "boss-oversized_raw.glb"), embedWebpTextureInGlb(base50kGlb, oversizedWebp));

  await expect(
    processActorGlbInWorkspace({
      workspaceDir: ws,
      inputRelPath: "art-source/boss-oversized_raw.glb",
      outputRelPath: "assets/models/boss-oversized.glb",
      actorId: "boss-oversized",
      role: "creature_actor",
      budgetTier: "creature_actor",
      targetHeightMeters: 3.15,
      autoRig: false,
      preferWasm: true,
      draco: true,
      configuredBlenderPath: path.join(ws, "missing-blender-binary"),
    }),
  ).rejects.toThrow(/file byte budget/);
  expect(await readdir(path.join(ws, "assets", "models"))).not.toContain("boss-oversized.glb");
}, 30_000);

it("never shows install-Blender errors on standard zero-Blender actor intake when Blender is unavailable", async () => {
  const discovery = vi.spyOn(blenderTools, "discoverBlenderCli").mockResolvedValue({
    found: false,
    compatible: false,
    version: null,
    binaryPath: null,
    realPath: null,
    source: "none",
    diagnostic: null,
  });
  try {
    const ws = await mkdtemp(path.join(os.tmpdir(), "pm-actor-zero-blender-"));
    tempDirs.push(ws);
    await mkdir(path.join(ws, "art-source"), { recursive: true });
    await writeFile(
      path.join(ws, "art-source", "hero_raw.glb"),
      generateProceduralGlbBuffer({ preset: "crate", scale: 0.5 }).glbBuffer,
    );

    // Even with autoRig=true and styleMode="stylized-cel", zero-Blender WASM normalization succeeds cleanly!
    const res = await processActorGlbInWorkspace({
      workspaceDir: ws,
      inputRelPath: "art-source/hero_raw.glb",
      outputRelPath: "assets/models/hero.glb",
      role: "humanoid_actor",
      targetHeightMeters: 1.75,
      autoRig: true,
      styleMode: "stylized-cel",
    });
    expect(res.ok).toBe(true);
    expect(res.mode).toBe("wasm-normalized");
    expect(res.blenderVersion).toBeNull();
    expect(res.inspection.bounds!.max[1]).toBeCloseTo(1.75, 2);
    expect(res.warnings.every((w) => !/install blender|Blender 4\.\d\+ is required/i.test(w))).toBe(true);

    // Legacy KHR_materials_pbrSpecularGlossiness yields actionable Chinese glTF 2.0 guidance (never "Blender 4.1+ is required")
    const legacySpecGloss = withDocument(buildMinimalValidGlb(), (doc) => {
      doc.extensionsUsed = ["KHR_materials_pbrSpecularGlossiness"];
      doc.materials = [{ name: "legacy", extensions: { KHR_materials_pbrSpecularGlossiness: {} } }];
    });
    await writeFile(path.join(ws, "art-source", "legacy_raw.glb"), legacySpecGloss);
    await expect(
      processActorGlbInWorkspace({
        workspaceDir: ws,
        inputRelPath: "art-source/legacy_raw.glb",
        outputRelPath: "assets/models/legacy.glb",
        role: "environment_prop",
      }),
    ).rejects.toThrow(/PBR Metallic-Roughness/);
  } finally {
    discovery.mockRestore();
  }
});

it("enforces zero-Blender WASM normalization when preferWasm=true is combined with styleMode=stylized-cel", async () => {
  const discovery = vi.spyOn(blenderTools, "discoverBlenderCli").mockResolvedValue({
    found: true,
    compatible: true,
    version: "4.3.0",
    binaryPath: "/fake/blender-should-not-run",
    realPath: "/fake/blender-should-not-run",
    source: "configured",
    diagnostic: null,
  });
  try {
    const ws = await mkdtemp(path.join(os.tmpdir(), "pm-actor-prefer-wasm-cel-"));
    tempDirs.push(ws);
    await mkdir(path.join(ws, "art-source"), { recursive: true });
    await writeFile(
      path.join(ws, "art-source", "fighter_raw.glb"),
      generateProceduralGlbBuffer({ preset: "crate", scale: 0.6 }).glbBuffer,
    );

    const res = await processActorGlbInWorkspace({
      workspaceDir: ws,
      inputRelPath: "art-source/fighter_raw.glb",
      outputRelPath: "assets/models/fighter.glb",
      role: "humanoid_actor",
      targetHeightMeters: 1.8,
      preferWasm: true,
      styleMode: "stylized-cel",
    });

    expect(discovery).not.toHaveBeenCalled();
    expect(res.ok).toBe(true);
    expect(res.mode).toBe("wasm-normalized");
    expect(res.blenderVersion).toBeNull();
    expect(res.inspection.bounds!.max[1]).toBeCloseTo(1.8, 2);
    expect(res.warnings.some((w) => w.includes("零 Blender WASM") && w.includes("运行时材质"))).toBe(true);

    const styleOnly = await processActorGlbInWorkspace({
      workspaceDir: ws,
      inputRelPath: res.outputPath,
      role: "humanoid_actor",
      targetHeightMeters: 1.8,
      preferWasm: true,
      styleMode: "stylized-cel",
    });
    expect(discovery).not.toHaveBeenCalled();
    expect(styleOnly.mode).toBe("contract-sidecar");
    expect(styleOnly.contract.styleMode).toBe("stylized-cel");
    expect(styleOnly.outputSha256).toBe(res.outputSha256);
  } finally {
    discovery.mockRestore();
  }
});

it("preserves F1-scale 99,994-tri + 3x2K WebP + Draco via byte-exact passthrough and BIN-preserving JSON root-TRS without ever probing Blender", async () => {
  const discovery = vi.spyOn(blenderTools, "discoverBlenderCli").mockResolvedValue({
    found: true,
    compatible: true,
    version: "4.3.0",
    binaryPath: "/fake/blender-must-never-be-called",
    realPath: "/fake/blender-must-never-be-called",
    source: "path",
    diagnostic: null,
  });
  try {
    const ws = await mkdtemp(path.join(os.tmpdir(), "pm-actor-f1-fidelity-"));
    tempDirs.push(ws);
    await mkdir(path.join(ws, "art-source"), { recursive: true });

    // Path A: Already grounded at exact natural height, 99,994 tris, 3x2K WebP, Draco -> byte-identical passthrough
    const exactF1 = await buildRealisticF1ArticulatedGlb({
      targetTriangles: 99_994,
      textureSize: 2048,
      textureFormat: "webp",
      includeTextures: true,
      draco: true,
      scale: 1.0,
      offset: [0, 0, 0],
    });
    const exactInspect = inspectGlbBuffer(exactF1);
    const naturalHeight = exactInspect.heightMeters!;
    const exactSha = sha256Hex(exactF1);
    const exactBinSha = extractGlbBinSha256(exactF1);
    const exactTexShas = inspectGlbTextureAudit(exactF1).map((t) => t.sha256);
    await writeFile(path.join(ws, "art-source/f1_exact_raw.glb"), exactF1);

    const resA = await processActorGlbInWorkspace({
      workspaceDir: ws,
      inputRelPath: "art-source/f1_exact_raw.glb",
      outputRelPath: "assets/models/f1_exact.glb",
      role: "vehicle_prop",
      budgetTier: "hero",
      targetHeightMeters: naturalHeight,
    });
    expect(discovery).not.toHaveBeenCalled();
    expect(resA.processingRoute).toBe("passthrough-copy");
    expect(resA.outputSha256).toBe(exactSha);
    expect(resA.blenderVersion).toBeNull();
    expect(resA.readyForAnimation).toBe(true);
    expect(resA.metrics.outputTriangles).toBe(99_994);
    expect(resA.metrics.binPreserved).toBe(true);
    expect(resA.metrics.outputBinSha256).toBe(exactBinSha);
    expect(resA.metrics.dracoCoverage.fullCoverage).toBe(true);
    expect(resA.metrics.textures).toHaveLength(3);
    expect(resA.metrics.textures.map((t) => t.sha256)).toEqual(exactTexShas);

    // Path B: Same 99,994-tri + 3x2K WebP + Draco F1 shifted & off-height -> safe JSON root-node TRS keeping BIN bit-identical
    const shiftedF1 = await buildRealisticF1ArticulatedGlb({
      targetTriangles: 99_994,
      textureSize: 2048,
      textureFormat: "webp",
      includeTextures: true,
      draco: true,
      scale: 1.65,
      offset: [0.6, -0.32, 0.4],
    });
    const shiftedBinSha = extractGlbBinSha256(shiftedF1);
    const shiftedTexShas = inspectGlbTextureAudit(shiftedF1).map((t) => t.sha256);
    await writeFile(path.join(ws, "art-source/f1_shifted_raw.glb"), shiftedF1);

    const resB = await processActorGlbInWorkspace({
      workspaceDir: ws,
      inputRelPath: "art-source/f1_shifted_raw.glb",
      outputRelPath: "assets/models/f1_shifted.glb",
      role: "vehicle_prop",
      budgetTier: "hero",
      targetHeightMeters: 1.15,
    });
    expect(discovery).not.toHaveBeenCalled();
    expect(resB.processingRoute).toBe("json-root-trs");
    expect(resB.mode).toBe("wasm-normalized");
    expect(resB.blenderVersion).toBeNull();
    expect(resB.metrics.binPreserved).toBe(true);
    expect(resB.metrics.inputBinSha256).toBe(shiftedBinSha);
    expect(resB.metrics.outputBinSha256).toBe(shiftedBinSha);
    expect(resB.metrics.outputTriangles).toBe(99_994);
    expect(resB.metrics.dracoCoverage.fullCoverage).toBe(true);
    expect(resB.metrics.textures.map((t) => t.sha256)).toEqual(shiftedTexShas);
    expect(resB.inspection.bounds!.min[1]).toBeCloseTo(0, 2);
    expect(resB.inspection.bounds!.max[1]).toBeCloseTo(1.15, 2);
    expect(resB.readyForAnimation).toBe(true);
    expect(resB.contract.wheelNodes).toHaveLength(4);
    expect(resB.contract.wheelFit?.articulated).toBe(true);

    // Repeated processing on the already-normalized F1 is idempotent (passthrough-copy)
    const resRepeat = await processActorGlbInWorkspace({
      workspaceDir: ws,
      inputRelPath: "assets/models/f1_shifted.glb",
      outputRelPath: "assets/models/f1_shifted_copy.glb",
      role: "vehicle_prop",
      budgetTier: "hero",
      targetHeightMeters: 1.15,
    });
    expect(discovery).not.toHaveBeenCalled();
    expect(resRepeat.processingRoute).toBe("passthrough-copy");
    expect(resRepeat.outputSha256).toBe(resB.outputSha256);
  } finally {
    discovery.mockRestore();
  }
}, 45_000);

it("honors explicit user caps, fails closed when Draco is required but unavailable, and runs post-Blender Draco finalization", async () => {
  const discovery = vi.spyOn(blenderTools, "discoverBlenderCli").mockResolvedValue({
    found: true,
    compatible: true,
    version: "4.3.0",
    binaryPath: "/fake/blender",
    realPath: "/fake/blender",
    source: "path",
    diagnostic: null,
  });
  try {
    const ws = await mkdtemp(path.join(os.tmpdir(), "pm-actor-caps-draco-"));
    tempDirs.push(ws);
    await mkdir(path.join(ws, "art-source"), { recursive: true });

    const hiPolyCar = buildFourWheelGlb(60); // > 25,000 tris
    await writeFile(path.join(ws, "art-source/car_hi.glb"), hiPolyCar);

    // 1. Explicit maxTriangles=8000 is honored even with budgetTier="hero"
    const capped = await processActorGlbInWorkspace({
      workspaceDir: ws,
      inputRelPath: "art-source/car_hi.glb",
      outputRelPath: "assets/models/car_8k.glb",
      role: "vehicle_prop",
      budgetTier: "hero",
      maxTriangles: 8_000,
      maxTextureDimension: 1024,
      targetHeightMeters: 1.15,
    });
    expect(discovery).not.toHaveBeenCalled();
    expect(capped.processingRoute).toBe("wasm-optimize");
    expect(capped.metrics.requestedMaxTriangles).toBe(8_000);
    expect(capped.metrics.requestedMaxTextureDimension).toBe(1024);
    expect(capped.metrics.outputTriangles).toBeLessThanOrEqual(8_000);
    expect(capped.metrics.dracoCoverage.fullCoverage).toBe(true);

    // 2. Forced Draco fails closed without publishing uncompressed artifact when encoder is unavailable
    await expect(
      processActorGlbInWorkspace({
        workspaceDir: ws,
        inputRelPath: "art-source/car_hi.glb",
        outputRelPath: "assets/models/car_draco_fail.glb",
        role: "vehicle_prop",
        budgetTier: "hero",
        draco: true,
        _dracoEncoderOverride: null,
      }),
    ).rejects.toThrow(/Draco/i);
    await expect(readFile(path.join(ws, "assets/models/car_draco_fail.glb"))).rejects.toMatchObject({ code: "ENOENT" });
    await expect(readFile(path.join(ws, "assets/models/car_draco_fail.actor.json"))).rejects.toMatchObject({ code: "ENOENT" });

    // 3. Explicit Blender fallback (spawnSpec) that outputs uncompressed GLB gets Node-side Draco finalized
    const copyUncompressed = [
      "const fs = require('node:fs');",
      "const args = process.argv.slice(process.argv.indexOf('--') + 1);",
      "fs.copyFileSync(args[0], args[1]);",
    ].join("\n");
    const groundedCar = await optimizeGlbZeroBlender(buildFourWheelGlb(6), {
      targetHeightMeters: 1.15,
      groundAndCenter: true,
      draco: false,
      skipSimplify: true,
    });
    await writeFile(path.join(ws, "art-source/car_blender.glb"), groundedCar.bytes);
    const blenderOut = await processActorGlbInWorkspace({
      workspaceDir: ws,
      inputRelPath: "art-source/car_blender.glb",
      outputRelPath: "assets/models/car_blender_out.glb",
      role: "vehicle_prop",
      budgetTier: "hero",
      draco: true,
      targetHeightMeters: 1.15,
      spawnSpec: { command: process.execPath, args: ["-e", copyUncompressed, "copy-helper"] },
    });
    expect(blenderOut.processingRoute).toBe("blender-normalize");
    const finalBytes = await readFile(path.join(ws, blenderOut.outputPath));
    expect(inspectGlbDracoCoverage(finalBytes).fullCoverage).toBe(true);
    expect(blenderOut.metrics.dracoCoverage.fullCoverage).toBe(true);
  } finally {
    discovery.mockRestore();
  }
}, 45_000);

it("enforces honest readyForAnimation=false on fused/wheel-less vehicles and auto-separates discrete 4-wheel meshes zero-Blender", async () => {
  const discovery = vi.spyOn(blenderTools, "discoverBlenderCli").mockResolvedValue({
    found: true,
    compatible: true,
    version: "4.3.0",
    binaryPath: "/fake/blender",
    realPath: "/fake/blender",
    source: "path",
    diagnostic: null,
  });
  try {
    const ws = await mkdtemp(path.join(os.tmpdir(), "pm-actor-p1-wheels-"));
    tempDirs.push(ws);
    await mkdir(path.join(ws, "art-source"), { recursive: true });

    // 1. Welded single-mesh vehicle -> readyForAnimation: false + wheelFit bound to outputSha256
    const welded = await buildFusedWeldedVehicleGlb();
    await writeFile(path.join(ws, "art-source/welded_car.glb"), welded);
    const weldedRes = await processActorGlbInWorkspace({
      workspaceDir: ws,
      inputRelPath: "art-source/welded_car.glb",
      outputRelPath: "assets/models/welded_car.glb",
      role: "vehicle_prop",
      budgetTier: "hero",
      targetHeightMeters: 1.15,
    });
    expect(discovery).not.toHaveBeenCalled();
    expect(weldedRes.readyForAnimation).toBe(false);
    expect(weldedRes.contract.readyForAnimation).toBe(false);
    expect(weldedRes.contract.rigStatus).toBe("fused-single-mesh");
    expect(weldedRes.contract.wheelNodes).toEqual([]);
    expect(weldedRes.contract.wheelFit?.articulated).toBe(false);
    expect(weldedRes.contract.wheelFit?.glbSha256).toBe(weldedRes.outputSha256);
    expect(weldedRes.contract.wheelFit?.wheels).toHaveLength(4);

    // 2. Multi-mesh chassis without wheels -> ALSO readyForAnimation: false (never falsely true!)
    const wheelless = await buildWheellessChassisGlb();
    await writeFile(path.join(ws, "art-source/chassis_only.glb"), wheelless);
    const chassisRes = await processActorGlbInWorkspace({
      workspaceDir: ws,
      inputRelPath: "art-source/chassis_only.glb",
      outputRelPath: "assets/models/chassis_only.glb",
      role: "vehicle_prop",
      budgetTier: "hero",
      targetHeightMeters: 1.15,
    });
    expect(discovery).not.toHaveBeenCalled();
    expect(chassisRes.readyForAnimation).toBe(false);
    expect(chassisRes.contract.readyForAnimation).toBe(false);
    expect(chassisRes.contract.rigStatus).toBe("static-prop");
    expect(chassisRes.contract.wheelNodes).toEqual([]);
    expect(chassisRes.contract.wheelFit?.articulated).toBe(false);
    expect(chassisRes.contract.wheelFit?.glbSha256).toBe(chassisRes.outputSha256);

    // 3. Single-mesh vehicle with 4 discrete wheel components -> auto-separates zero-Blender to Wheel_FL/FR/RL/RR!
    const discrete = await buildSingleMeshDiscreteWheelVehicleGlb({ draco: true, includeTextures: true, includeTangent: true, includeVertexColor: true });
    await writeFile(path.join(ws, "art-source/discrete_f1.glb"), discrete);
    const separatedRes = await processActorGlbInWorkspace({
      workspaceDir: ws,
      inputRelPath: "art-source/discrete_f1.glb",
      outputRelPath: "assets/models/discrete_f1.glb",
      role: "vehicle_prop",
      budgetTier: "hero",
      targetHeightMeters: 1.15,
    });
    expect(discovery).not.toHaveBeenCalled();
    expect(separatedRes.readyForAnimation).toBe(true);
    expect(separatedRes.contract.readyForAnimation).toBe(true);
    expect(separatedRes.contract.rigStatus).toBe("articulated-wheels");
    expect(separatedRes.contract.wheelNodes).toEqual(["Wheel_FL", "Wheel_FR", "Wheel_RL", "Wheel_RR"]);
    expect(separatedRes.contract.wheelFit?.articulated).toBe(true);
    expect(separatedRes.contract.wheelFit?.source).toBe("separated-wheel-nodes");
    expect(separatedRes.contract.wheelFit?.glbSha256).toBe(separatedRes.outputSha256);
    expect(separatedRes.metrics.dracoCoverage.fullCoverage).toBe(true);

    const savedSidecar = validateActorContractFile(
      JSON.parse(await readFile(path.join(ws, separatedRes.contractPath), "utf8")),
    );
    expect(savedSidecar.wheelFit).toEqual(separatedRes.contract.wheelFit);
  } finally {
    discovery.mockRestore();
  }
}, 45_000);

it("preserves articulated 4-wheel detection on Draco GLBs whose parent or wheel nodes carry a 180-degree Y rotation", async () => {
  const ws = await mkdtemp(path.join(os.tmpdir(), "pm-actor-draco-rot180-"));
  tempDirs.push(ws);
  await mkdir(path.join(ws, "art-source"), { recursive: true });
  const baseDraco = await buildRealisticF1ArticulatedGlb({ draco: true, includeTextures: false });
  const { io, dracoEncoder } = await createConfiguredNodeIO(true);
  const encScope = scopeDracoEncoder(dracoEncoder as object);
  io.registerDependencies({ "draco3d.encoder": encScope.binding });
  let rotatedDracoBytes: Buffer;
  try {
    const doc = await io.readBinary(baseDraco);
    const scene = doc.getRoot().getDefaultScene() ?? doc.getRoot().listScenes()[0]!;
    const rotY180: [number, number, number, number] = [0, Math.sin(Math.PI / 2), 0, Math.cos(Math.PI / 2)];
    const rotParent = doc.createNode("Turn180Root").setRotation(rotY180);
    for (const child of [...scene.listChildren()]) {
      scene.removeChild(child);
      rotParent.addChild(child);
    }
    scene.addChild(rotParent);
    for (const wheelName of ["Wheel_FL", "Wheel_RL"]) {
      const wheelNode = doc.getRoot().listNodes().find((n) => n.getName() === wheelName)!;
      wheelNode.setRotation(rotY180);
    }
    rotatedDracoBytes = Buffer.from(await io.writeBinary(doc));
  } finally {
    encScope.release();
  }
  await writeFile(path.join(ws, "art-source/draco_rot180.glb"), rotatedDracoBytes);

  const res = await processActorGlbInWorkspace({
    workspaceDir: ws,
    inputRelPath: "art-source/draco_rot180.glb",
    outputRelPath: "assets/models/draco_rot180.glb",
    role: "vehicle_prop",
    budgetTier: "hero",
    targetHeightMeters: 1.15,
  });
  expect(res.readyForAnimation).toBe(true);
  expect(res.contract.readyForAnimation).toBe(true);
  expect(res.contract.rigStatus).toBe("articulated-wheels");
  expect(res.contract.wheelNodes).toHaveLength(4);
  expect(new Set(res.contract.wheelNodes)).toEqual(new Set(["Wheel_FL", "Wheel_FR", "Wheel_RL", "Wheel_RR"]));
  expect(res.contract.wheelFit?.articulated).toBe(true);
  expect(res.contract.wheelFit?.source).toBe("glb-wheel-nodes");
  expect(res.metrics.dracoCoverage.fullCoverage).toBe(true);
}, 30_000);
