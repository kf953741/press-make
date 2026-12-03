import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { discoverBlenderCli } from "./blender-tools.js";
import { sha256Hex } from "@pressmake/protocol/node";
import { generateProceduralGlbBuffer } from "./glb-generator.js";
import { buildMinimalValidGlb, inspectGlbBuffer, inspectGlbFile } from "./glb.js";
import {
  buildActorContractFromInspection,
  processActorGlbInWorkspace,
  validateActorContractFile, resolveActorScriptPath,
} from "./actor-pipeline.js";

const tempDirs: string[] = [];

afterEach(async () => {
  while (tempDirs.length > 0) {
    await rm(tempDirs.pop()!, { recursive: true, force: true }).catch(() => {});
  }
});

describe("Layer 2 — 3D Actor Inspection & Normalization Pipeline", () => {
  it("reports skeletal readiness metrics on procedural unrigged GLBs and real 36-bone Alpine hero GLBs", async () => {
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

    // Inspect a real 36-bone hero GLB shipped inside PressMake's alpine-drift template
    const heroPath = path.resolve(
      process.cwd(),
      "packages/engines/three-3d/templates/alpine-drift/assets/fb/riders/corvus-x/drifter.glb",
    );
    const heroBytes = await readFile(heroPath);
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

function withDocument(glb: Buffer, transform: (doc: any, bin: Buffer) => void): Buffer {
  const jsonEnd = 20 + glb.readUInt32LE(12);
  const doc = JSON.parse(glb.toString("utf8", 20, jsonEnd));
  const chunks = Buffer.from(glb.subarray(jsonEnd));
  transform(doc, chunks.subarray(8));
  const json = Buffer.from(JSON.stringify(doc));
  const padding = Buffer.alloc((4 - json.length % 4) % 4, 32);
  const header = Buffer.from(glb.subarray(0, 20));
  header.writeUInt32LE(json.length + padding.length, 12);
  header.writeUInt32LE(20 + json.length + padding.length + chunks.length, 8);
  return Buffer.concat([header, json, padding, chunks]);
}

async function fixture(bytes = buildMinimalValidGlb()) {
  const ws = await mkdtemp(path.join(os.tmpdir(), "pm-actor-fixture-"));
  tempDirs.push(ws);
  await writeFile(path.join(ws, "actor.glb"), bytes);
  return { workspaceDir: ws, inputRelPath: "actor.glb", targetHeightMeters: 1, role: "vehicle_prop" as const };
}

it("inspects nested transforms in scene space and normalizes a parented actor with Blender", async ctx => {
  const bytes = withDocument(buildMinimalValidGlb(), doc => {
    doc.nodes = [{ translation: [0, 10, 0], children: [1] }, { mesh: 0, matrix: [1,0,0,0,0,3,0,0,0,0,1,0,0,0,0,1] },
      { mesh: 0, translation: [0, 100, 0] }];
  });
  const f = await fixture(bytes);
  const bounds = await inspectGlbFile(path.join(f.workspaceDir, f.inputRelPath));
  expect(bounds).toMatchObject({ heightMeters: 3, pivotGrounded: false, bounds: { min: [0,10,0], max: [1,13,0] } });
  if (!(await discoverBlenderCli()).compatible) return ctx.skip();
  const normalized = await processActorGlbInWorkspace({ ...f, autoRig: true, role: "humanoid_actor", targetHeightMeters: 1.75 });
  expect(normalized.mode).toBe("blender-normalized");
  expect(normalized.inspection.bounds!.min[1]).toBeCloseTo(0, 3);
  expect(normalized.inspection.bounds!.max[1]).toBeCloseTo(1.75, 3);
  expect(normalized.contract.readyForAnimation).toBe(true);
  const runtime = await import(path.resolve("packages/three-runtime/dist/index.js"));
  expect(Object.keys(normalized.contract.boneMap).sort()).toEqual([...runtime.PRESSMAKE_HUMANOID_BONES].sort());
  expect(new Set(Object.values(normalized.contract.boneMap)).size).toBe(36);
  // Reimport and normalize the already-skinned actor without replacing its joints or skin.
  const skinned = await processActorGlbInWorkspace({ ...f, role: "humanoid_actor", targetHeightMeters: 2.25 });
  expect(skinned.inspection.bounds!.max[1]).toBeCloseTo(2.25, 3);
  expect(skinned.contract.boneMap).toEqual(normalized.contract.boneMap);
}, 60_000);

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
  const hero = await readFile("packages/engines/three-3d/templates/alpine-drift/assets/fb/riders/corvus-x/drifter.glb");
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
  const car = await readFile("packages/core/assets/art-kit/models/kart-fleet/kart_dart.glb");
  const f = await fixture(car);
  await expect(processActorGlbInWorkspace({ ...f, role:"vehicle_prop", maxTriangles:12000 }))
    .rejects.toThrow(/separate output path/);
  expect(sha256Hex(await readFile(path.join(f.workspaceDir,"actor.glb")))).toBe(sha256Hex(car));
  const rider = await readFile("packages/engines/three-3d/templates/alpine-drift/assets/fb/riders/corvus-x/drifter.glb");
  const r = await fixture(rider);
  await expect(processActorGlbInWorkspace({ ...r, outputRelPath:"assets/reduced.glb", maxTriangles:100 }))
    .rejects.toThrow(/skinned actor/);
});

it("locally optimizes an oversized static kart under the explicit cap while preserving its four wheel identities", async ({ skip }) => {
  const blender = await discoverBlenderCli();
  if (!blender.compatible || !blender.binaryPath) { skip(); return; }
  const car = await readFile("packages/core/assets/art-kit/models/kart-fleet/kart_dart.glb");
  const f = await fixture(car);
  const result = await processActorGlbInWorkspace({ ...f, role:"vehicle_prop",
    outputRelPath:"assets/reduced.glb", targetHeightMeters:1.25, maxTriangles:12000,
    configuredBlenderPath:blender.binaryPath });
  expect(result.mode).toBe("blender-normalized");
  expect(result.inspection.triangleCount).toBeLessThanOrEqual(12000);
  expect(result.inspection.triangleCount).toBeGreaterThan(0);
  expect((result.contract.wheelNodes ?? []).map(s=>s.toLowerCase()).sort()).toEqual(["wheel_fl","wheel_fr","wheel_rl","wheel_rr"]);
  expect(result.contract.rigStatus).toBe("articulated-wheels");
  expect(sha256Hex(await readFile(path.join(f.workspaceDir,"actor.glb")))).toBe(sha256Hex(car));
}, 45_000);
