import { renameSync, symlinkSync } from "node:fs";
import { cp, mkdir, mkdtemp, readdir, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { sha256Hex } from "@pressmake/protocol/node";
import { inspectGlbRigMetadata, processActorGlbInWorkspace, validateActorContractFile } from "./actor-pipeline.js";
import { discoverBlenderCli } from "./blender-tools.js";
import { inspectGlbBuffer } from "./glb.js";
import { generateProceduralGlbBuffer } from "./glb-generator.js";
import {
  generateParametricKitbash,
  inspectGlbSmoothNormals,
  loadOfflineArtKitManifest,
  materializeArtKitFiles,
  MAX_OFFLINE_ART_KIT_BYTES,
  resolveKitbashScriptPath,
  resolveOfflineArtKitDir,
} from "./kitbash-pipeline.js";

vi.mock(import("node:fs"), async importOriginal => {
  const fs = await importOriginal();
  return { ...fs, renameSync: vi.fn(fs.renameSync) };
});

const tempDirs: string[] = [];

afterEach(async () => {
  while (tempDirs.length > 0) {
    await rm(tempDirs.pop()!, { recursive: true, force: true }).catch(() => {});
  }
});

async function walkFilesRecursive(dir: string): Promise<string[]> {
  const out: string[] = [];
  const entries = await readdir(dir, { withFileTypes: true });
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...(await walkFilesRecursive(full)));
    } else if (entry.isFile()) {
      out.push(full);
    }
  }
  return out;
}

function readGlbJson(bytes: Buffer): Record<string, any> {
  const jsonLen = bytes.readUInt32LE(12);
  return JSON.parse(bytes.subarray(20, 20 + jsonLen).toString("utf8")) as Record<string, any>;
}

function makeWheelLayoutGlb(layout: "overlap" | "grouped"): Buffer {
  const bytes = generateProceduralGlbBuffer({ preset: "crate" }).glbBuffer;
  const doc = readGlbJson(bytes);
  const box = inspectGlbBuffer(bytes).bounds!;
  const cuboid = (name: string, mesh: number, center: number[], size: number[]) => {
    const scale = size.map((value, axis) => value / box.size[axis]!);
    const translation = center.map((value, axis) => value - (box.max[axis]! + box.min[axis]!) * 0.5 * scale[axis]!);
    return { name, mesh, scale, translation };
  };
  doc.meshes.push({ ...doc.meshes[0], name: "HubPart" });
  const body = cuboid("Chassis", 0, [0, 0.82, 0], [1.76, 0.86, 4]);
  if (layout === "overlap") {
    doc.nodes = [
      body,
      cuboid("Rim_FL", 1, [-0.9, 0.3, -1.2], [0.22, 0.6, 0.6]),
      cuboid("Rim_FR", 1, [-0.9, 0.3, -1.2], [0.22, 0.6, 0.6]),
    ];
    doc.scenes[0].nodes = [0, 1, 2];
    doc.asset.extras = { pressmake: { rigStatus: "articulated-wheels", wheelNodes: ["Rim_FL", "Rim_FR"] } };
  } else {
    doc.nodes = [
      body,
      { name: "Wheels", children: [2, 3, 4, 5], translation: [0.12, 0.06, -0.1] },
      ...[-1.2, 1.2].flatMap((z, axle) => [-0.88, 0.88].map((x, side) =>
        cuboid(`Part_${axle}_${side}`, 1, [x - 0.12, 0.24, z + 0.1], [0.24, 0.6, 0.6]))),
    ];
    doc.scenes[0].nodes = [0, 1];
  }
  const json = Buffer.from(JSON.stringify(doc));
  const paddedJson = Buffer.concat([json, Buffer.alloc((4 - json.length % 4) % 4, 0x20)]);
  const tail = bytes.subarray(20 + bytes.readUInt32LE(12));
  const header = Buffer.from(bytes.subarray(0, 20));
  header.writeUInt32LE(header.length + paddedJson.length + tail.length, 8);
  header.writeUInt32LE(paddedJson.length, 12);
  return Buffer.concat([header, paddedJson, tail]);
}

describe("Offline PressMake Art Kit & Parametric Blender Kitbash Pipeline", () => {
  it("classifies overlapping rims, four nested wheel nodes and a fused GLB from transformed mesh bounds", () => {
    const inspect = (bytes: Buffer) => inspectGlbRigMetadata(bytes, "vehicle_prop", inspectGlbBuffer(bytes));
    expect(inspect(makeWheelLayoutGlb("overlap"))).toMatchObject({ rigStatus: "static-prop", wheelNodeIndices: [] });
    expect(inspect(makeWheelLayoutGlb("grouped"))).toMatchObject({
      rigStatus: "articulated-wheels", wheelNodeIndices: [2, 3, 4, 5],
      wheelNodes: ["Part_0_0", "Part_0_1", "Part_1_0", "Part_1_1"],
    });
    expect(inspect(generateProceduralGlbBuffer({ preset: "crate" }).glbBuffer))
      .toMatchObject({ rigStatus: "fused-single-mesh", wheelNodeIndices: [] });
  });

  it("exports matching stable wheel identities from Blender for a grouped axle layout and overlapping rims", async (ctx) => {
    const blender = await discoverBlenderCli();
    if (!blender.compatible) return ctx.skip();
    const root = await mkdtemp(path.join(os.tmpdir(), "pm-wheel-layout-"));
    tempDirs.push(root);
    for (const layout of ["grouped", "overlap"] as const) {
      const inputRelPath = `${layout}.glb`;
      await writeFile(path.join(root, inputRelPath), makeWheelLayoutGlb(layout));
      const result = await processActorGlbInWorkspace({
        workspaceDir: root, inputRelPath, outputRelPath: `${layout}-normalized.glb`,
        role: "vehicle_prop", targetHeightMeters: 1.42,
      });
      expect(result.mode).toBe("blender-normalized");
      const doc = readGlbJson(await readFile(path.join(root, result.outputPath)));
      const embedded = doc.asset.extras.pressmake;
      const rigStatus = layout === "grouped" ? "articulated-wheels" : "static-prop";
      expect(embedded.rigStatus).toBe(rigStatus);
      expect(result.contract.rigStatus).toBe(rigStatus);
      expect(result.contract.wheelNodeIndices).toEqual(embedded.wheelNodeIndices);
      expect(embedded.wheelNodeIndices).toHaveLength(layout === "grouped" ? 4 : 0);
      expect(embedded.wheelNodeIndices.map((index: number) => doc.nodes[index].name)).toEqual(embedded.wheelNodes);
    }
  }, 90_000);

  it("validates offline art-kit manifest integrity, strict <= 8 MB total size, SHA-256 hashes, and starter GLB contracts", async () => {
    const artKitDir = resolveOfflineArtKitDir();
    const { manifest } = await loadOfflineArtKitManifest({ artKitDir });

    expect(manifest.schemaVersion).toBe(1);
    expect(manifest.totalBytes).toBeGreaterThan(0);
    expect(manifest.totalBytes).toBeLessThanOrEqual(MAX_OFFLINE_ART_KIT_BYTES);

    // Verify ACTUAL total bytes on disk (including manifest.json) is strictly <= 8 MB
    const allFiles = await walkFilesRecursive(artKitDir);
    let diskBytes = 0;
    for (const file of allFiles) {
      diskBytes += (await stat(file)).size;
    }
    expect(diskBytes).toBeLessThanOrEqual(MAX_OFFLINE_ART_KIT_BYTES);

    // Verify every manifest entry exists on disk with exact byte size & SHA-256
    const byId = new Map(manifest.entries.map((e) => [e.id, e]));
    let hdriBytes = 0;
    let pbrBytes = 0;
    let asphaltBytes = 0;
    let modelBytes = 0;

    for (const entry of manifest.entries) {
      const abs = path.join(artKitDir, entry.relativePath);
      const bytes = await readFile(abs);
      expect(bytes.length).toBe(entry.bytes);
      expect(sha256Hex(bytes)).toBe(entry.sha256);

      if (entry.kind === "hdri") {
        hdriBytes += bytes.length;
        const head = bytes.subarray(0, 512).toString("ascii");
        expect(head.startsWith("#?RADIANCE")).toBe(true);
        expect(head).toContain("-Y 256 +X 512");
      } else if (entry.kind === "pbr-texture") {
        pbrBytes += bytes.length;
        if (entry.materialGroup === "asphalt") asphaltBytes += bytes.length;
        // JPEG SOI marker
        expect(bytes[0]).toBe(0xff);
        expect(bytes[1]).toBe(0xd8);
      } else if (entry.kind === "model3d") {
        modelBytes += bytes.length;
        const report = inspectGlbBuffer(bytes);
        expect(report.valid).toBe(true);
        expect(report.selfContained).toBe(true);
        expect(inspectGlbSmoothNormals(bytes)).toBe(true);
        const doc = readGlbJson(bytes);
        expect(doc.extensionsUsed ?? []).not.toContain("KHR_draco_mesh_compression");
      }
    }

    // Strict per-category offline budgets
    expect(hdriBytes).toBeLessThanOrEqual(1.6 * 1024 * 1024);
    expect(asphaltBytes).toBeLessThanOrEqual(900 * 1024);
    expect(pbrBytes).toBeLessThanOrEqual(2.8 * 1024 * 1024);
    expect(modelBytes).toBeLessThanOrEqual(2.5 * 1024 * 1024);

    // Expected HDRIs & PBR groups
    for (const id of ["hdri/night-city", "hdri/golden-coast", "hdri/alpine-day"]) {
      expect(byId.has(id)).toBe(true);
    }
    for (const mat of ["asphalt", "limestone", "concrete", "terracotta", "dark_metal"]) {
      for (const ch of ["diff", "nor", "rough"]) {
        expect(byId.has(`pbr/${mat}/${ch}`)).toBe(true);
      }
    }

    // Starter GLB contracts
    const coupe = byId.get("models/hero_coupe")!;
    expect(coupe.bytes).toBeLessThan(700 * 1024);
    expect(coupe.triangles).toBeGreaterThanOrEqual(8000);
    expect(coupe.triangles).toBeLessThanOrEqual(16000);
    expect(coupe.bounds!.min[1]).toBeCloseTo(0, 2);
    expect(coupe.nodes).toEqual(expect.arrayContaining(["wheel_fl", "wheel_fr", "wheel_rl", "wheel_rr"]));
    expect(coupe.materials).toEqual(
      expect.arrayContaining([
        "body_paint",
        "glass_tinted",
        "carbon_trim",
        "taillight_led",
        "headlight_led",
        "wheel_rim",
        "tire_rubber",
        "brake_caliper",
        "exhaust_chrome",
      ]),
    );

    const city = byId.get("models/city_kit")!;
    expect(city.bytes).toBeLessThan(800 * 1024);
    expect(city.triangles).toBeGreaterThanOrEqual(10000);
    expect(city.triangles).toBeLessThanOrEqual(18000);
    expect(city.nodes).toEqual(
      expect.arrayContaining(["Tower_Glass_A", "Tower_Cyber_B", "Gantry_Truss", "Streetlamp_Arc", "Neon_Sign_Pylon"]),
    );

    const coastal = byId.get("models/coastal_kit")!;
    expect(coastal.bytes).toBeLessThan(700 * 1024);
    expect(coastal.triangles).toBeGreaterThanOrEqual(8000);
    expect(coastal.triangles).toBeLessThanOrEqual(14000);
    expect(coastal.nodes).toEqual(
      expect.arrayContaining([
        "Cliff_Voussoir_Arch",
        "Mediterranean_Villa",
        "Pine_Cluster_A",
        "Cypress_Tall_B",
        "Coastal_Gantry_Arch",
      ]),
    );
  });

  it("materializes ONLY requested art-kit assets with SHA-256 checks and blocks path traversal / tampering", async () => {
    const projectDir = await mkdtemp(path.join(os.tmpdir(), "pm-artkit-proj-"));
    tempDirs.push(projectDir);

    const res = await materializeArtKitFiles({
      projectDir,
      assetIds: ["hdri/golden-coast", "models/hero_coupe", "pbr/limestone/diff"],
    });

    expect(res.ok).toBe(true);
    expect(res.copied).toHaveLength(3);

    const copiedFiles = await walkFilesRecursive(projectDir);
    const relCopied = copiedFiles.map((f) => path.relative(projectDir, f).split(path.sep).join("/")).sort();
    expect(relCopied).toEqual([
      "assets/art-kit/hdri/golden-coast.hdr",
      "assets/art-kit/models/hero_coupe.glb",
      "assets/art-kit/pbr/limestone_diff.jpg",
    ]);

    for (const item of res.copied) {
      const diskBytes = await readFile(path.join(projectDir, item.destinationRelPath));
      expect(sha256Hex(diskBytes)).toBe(item.sha256);
    }

    // Reject path-traversal attempts, unknown IDs, and bad targetSubdir
    for (const badId of [
      "../package.json",
      "hdri/../../secret.hdr",
      "/etc/passwd",
      "hdri\\night-city.hdr",
      "models/does-not-exist",
      "",
    ]) {
      await expect(materializeArtKitFiles({ projectDir, assetIds: [badId] })).rejects.toThrow();
    }
    await expect(
      materializeArtKitFiles({ projectDir, assetIds: ["hdri/night-city"], targetSubdir: "../escape" }),
    ).rejects.toThrow();

    // Reject symlinked destination inside projectDir
    const outsideDir = await mkdtemp(path.join(os.tmpdir(), "pm-artkit-outside-"));
    tempDirs.push(outsideDir);
    await mkdir(path.join(projectDir, "escape-target"), { recursive: true });
    await symlink(outsideDir, path.join(projectDir, "escape-target", "hdri"));
    await expect(
      materializeArtKitFiles({
        projectDir,
        assetIds: ["hdri/night-city"],
        targetSubdir: "escape-target",
      }),
    ).rejects.toThrow();

    // Reject tampered source file via SHA-256 verification before writing
    const tamperedKit = await mkdtemp(path.join(os.tmpdir(), "pm-artkit-tampered-"));
    tempDirs.push(tamperedKit);
    await cp(resolveOfflineArtKitDir(), tamperedKit, { recursive: true });
    await writeFile(path.join(tamperedKit, "hdri", "night-city.hdr"), "corrupted-payload");
    const cleanProject = await mkdtemp(path.join(os.tmpdir(), "pm-artkit-clean-"));
    tempDirs.push(cleanProject);
    await expect(
      materializeArtKitFiles({
        projectDir: cleanProject,
        artKitDir: tamperedKit,
        assetIds: ["hdri/night-city"],
      }),
    ).rejects.toThrow(/integrity check failed/i);
    expect(await readdir(cleanProject)).toEqual([]);
  });

  it("restores overwritten targets and removes new files after a partial batch rename fails or is cancelled", async () => {
    const { renameSync: renameReal } = await vi.importActual<typeof import("node:fs")>("node:fs");
    for (const fail of ["rename", "abort"] as const) {
      const projectDir = await mkdtemp(path.join(os.tmpdir(), "pm-artkit-rollback-"));
      tempDirs.push(projectDir);
      const directory = path.join(projectDir, "assets", "art-kit", "hdri");
      await mkdir(directory, { recursive: true });
      const original = path.join(directory, "night-city.hdr");
      await writeFile(original, "original project pixels");
      const abort = new AbortController();
      vi.mocked(renameSync).mockImplementationOnce(renameReal).mockImplementationOnce((source, destination) => {
        if (fail === "rename") throw new Error("injected batch rename failure");
        renameReal(source, destination);
        abort.abort(new Error("injected batch cancellation"));
      });
      await expect(materializeArtKitFiles({
        projectDir, assetIds: ["hdri/night-city", "hdri/golden-coast", "pbr/asphalt/diff"], signal: abort.signal,
      })).rejects.toThrow(fail === "rename" ? /batch rename failure/ : /batch cancellation/);
      expect(await readFile(original, "utf8")).toBe("original project pixels");
      expect(await readdir(directory)).toEqual(["night-city.hdr"]);
      expect(await readdir(path.dirname(directory))).toEqual(["hdri"]);
      expect(await readdir(projectDir)).toEqual(["assets"]);
    }
  });

  it.skipIf(process.platform === "win32")("revalidates ancestry before every publish and rolls back after a symlink swap", async () => {
    const { renameSync: renameReal } = await vi.importActual<typeof import("node:fs")>("node:fs");
    const root = await mkdtemp(path.join(os.tmpdir(), "pm-artkit-symlink-swap-"));
    tempDirs.push(root);
    const projectDir = path.join(root, "project");
    const outside = path.join(root, "outside");
    const destinationDir = path.join(projectDir, "assets", "art-kit");
    const pbr = path.join(destinationDir, "pbr");
    await Promise.all([mkdir(pbr, { recursive: true }), mkdir(outside)]);
    vi.mocked(renameSync).mockImplementationOnce((source, destination) => {
      renameReal(source, destination);
      renameReal(pbr, pbr + "-old");
      symlinkSync(outside, pbr);
    });
    await expect(materializeArtKitFiles({
      projectDir, assetIds: ["hdri/night-city", "pbr/asphalt/diff"],
    })).rejects.toThrow(/symlink/i);
    expect(await readdir(outside)).toEqual([]);
    expect(await readdir(pbr + "-old")).toEqual([]);
    expect(await readdir(destinationDir)).toEqual(["pbr", "pbr-old"]);
    expect(await readdir(projectDir)).toEqual(["assets"]);
  });

  it("refuses to publish kitbash GLBs containing missing, non-finite, or non-unit smooth normals", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "pm-kitbash-normal-proof-"));
    tempDirs.push(root);
    const valid = await readFile(path.join(resolveOfflineArtKitDir(), "models", "hero_coupe.glb"));
    const json = readGlbJson(valid);
    const accessor = json.accessors[json.meshes[0].primitives[0].attributes._SMOOTH_NORMAL];
    const view = json.bufferViews[accessor.bufferView];
    const start = 28 + valid.readUInt32LE(12) + (view.byteOffset ?? 0) + (accessor.byteOffset ?? 0);
    const nonFinite = Buffer.from(valid);
    nonFinite.writeFloatLE(Number.NaN, start);
    const nonUnit = Buffer.from(valid);
    nonUnit.writeFloatLE(0, start);
    nonUnit.writeFloatLE(0, start + 4);
    nonUnit.writeFloatLE(0, start + 8);
    const missing = generateProceduralGlbBuffer({ preset: "crate" }).glbBuffer;
    const fixture = path.join(root, "fixture.glb");
    const outputPath = "assets/model.glb";
    const run = () => generateParametricKitbash({
      recipe: "hero-coupe", workspaceDir: root, outputPath,
      spawnSpec: { command: process.execPath, args: ["-e",
        `const fs = require('node:fs'); fs.copyFileSync(${JSON.stringify(fixture)}, process.argv[process.argv.indexOf('--output')+1]);`] },
    });
    await writeFile(fixture, valid);
    expect((await run()).hasSmoothNormals).toBe(true);
    for (const corrupted of [missing, nonFinite, nonUnit]) {
      expect(inspectGlbSmoothNormals(corrupted)).toBe(false);
      await writeFile(fixture, corrupted);
      await expect(run()).rejects.toThrow(/unit-length _SMOOTH_NORMAL/);
      expect(await readFile(path.join(root, outputPath))).toEqual(valid);
    }
  });

  it("uses one resolved actor style for the Blender transform and the emitted contract", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "pm-actor-style-"));
    tempDirs.push(root);
    const bytes = await readFile(path.join(resolveOfflineArtKitDir(), "models", "hero_coupe.glb"));
    const targetHeight = inspectGlbBuffer(bytes).heightMeters!;
    await writeFile(path.join(root, "input.glb"), bytes);
    const result = await processActorGlbInWorkspace({
      workspaceDir: root, inputRelPath: "input.glb", outputRelPath: "output.glb", role: "vehicle_prop",
      styleMode: "stylized-cel", stylePreset: "pbr", targetHeightMeters: targetHeight,
      spawnSpec: { command: process.execPath, args: ["-e", `
        const [input, output, role, height, rig, preset, styleFlag, mode] = process.argv.slice(1);
        if (preset !== 'cel-stylized' || styleFlag !== '--style-mode' || mode !== 'stylized-cel') process.exit(17);
        require('node:fs').copyFileSync(input, output);
      `] },
    });
    expect(result.contract).toMatchObject({ styleMode: "stylized-cel", stylePreset: "cel-stylized", hasSmoothNormals: true });
    expect(validateActorContractFile(JSON.parse(await readFile(path.join(root, result.contractPath), "utf8")))).toEqual(result.contract);
  });

  it("rejects app.asar paths when resolving unpacked art-kit dir or kitbash script", async () => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), "pm-asar-guard-"));
    tempDirs.push(tmp);
    const asarKit = path.join(tmp, "app.asar", "art-kit");
    const asarScript = path.join(tmp, "app.asar", "build_kitbash.py");
    await mkdir(asarKit, { recursive: true });
    await writeFile(path.join(asarKit, "manifest.json"), "{}");
    await writeFile(asarScript, "# packed");

    expect(resolveOfflineArtKitDir(asarKit)).not.toBe(asarKit);
    expect(resolveKitbashScriptPath(asarScript)).not.toBe(asarScript);
  });

  it(
    "runs Blender 5.2+ smoke test for parametric landmark-arch generation and stylized-cel _SMOOTH_NORMAL actor processing",
    async (ctx) => {
      const blender = await discoverBlenderCli();
      if (!blender.compatible) return ctx.skip();

      const ws = await mkdtemp(path.join(os.tmpdir(), "pm-kitbash-blender-"));
      tempDirs.push(ws);

      // 1. Real Blender parametric landmark-arch generation
      const archRes = await generateParametricKitbash({
        recipe: "landmark-arch",
        seed: 42,
        palette: "golden-coast",
        workspaceDir: ws,
        outputPath: "assets/models/landmark_arch.glb",
      });

      expect(archRes.ok).toBe(true);
      expect(archRes.recipe).toBe("landmark-arch");
      expect(archRes.seed).toBe(42);
      expect(archRes.palette).toBe("golden-coast");
      expect(archRes.hasSmoothNormals).toBe(true);
      expect(archRes.inspection.valid).toBe(true);
      expect(archRes.inspection.selfContained).toBe(true);
      expect(archRes.inspection.triangleCount).toBeGreaterThan(500);
      expect(archRes.inspection.bounds!.min[1]).toBeCloseTo(0, 2);

      const archBytes = await readFile(path.join(ws, "assets/models/landmark_arch.glb"));
      expect(sha256Hex(archBytes)).toBe(archRes.sha256);
      expect(inspectGlbSmoothNormals(archBytes)).toBe(true);

      // 2. Real Blender process_actor_glb.py with --style-mode stylized-cel bakes _SMOOTH_NORMAL
      const rawProp = generateProceduralGlbBuffer({ preset: "crate" }).glbBuffer;
      expect(inspectGlbSmoothNormals(rawProp)).toBe(false);
      await writeFile(path.join(ws, "raw-crate.glb"), rawProp);

      const celRes = await processActorGlbInWorkspace({
        workspaceDir: ws,
        inputRelPath: "raw-crate.glb",
        outputRelPath: "assets/models/cel-crate.glb",
        role: "environment_prop",
        styleMode: "stylized-cel",
        targetHeightMeters: 1.5,
      });

      expect(celRes.ok).toBe(true);
      expect(celRes.mode).toBe("blender-normalized");
      expect(celRes.contract.styleMode).toBe("stylized-cel");
      expect(celRes.contract.stylePreset).toBe("cel-stylized");
      expect(celRes.contract.hasSmoothNormals).toBe(true);
      expect(celRes.inspection.bounds!.min[1]).toBeCloseTo(0, 2);
      expect(celRes.inspection.bounds!.max[1]).toBeCloseTo(1.5, 2);

      const celBytes = await readFile(path.join(ws, celRes.outputPath));
      expect(inspectGlbSmoothNormals(celBytes)).toBe(true);

      const sidecar = validateActorContractFile(
        JSON.parse(await readFile(path.join(ws, celRes.contractPath), "utf8")),
      );
      expect(sidecar.styleMode).toBe("stylized-cel");
      expect(sidecar.hasSmoothNormals).toBe(true);

      // 3. Real Blender process_actor_glb.py with role=vehicle_prop & unbound-neon preserves vehicle material roles
      const coupeSrc = path.join(resolveOfflineArtKitDir(), "models", "hero_coupe.glb");
      await writeFile(path.join(ws, "raw-coupe.glb"), await readFile(coupeSrc));
      const vehRes = await processActorGlbInWorkspace({
        workspaceDir: ws,
        inputRelPath: "raw-coupe.glb",
        outputRelPath: "assets/models/neon-coupe.glb",
        role: "vehicle_prop",
        styleMode: "unbound-neon",
        bakeSmoothNormals: true,
        targetHeightMeters: 1.25,
      });

      expect(vehRes.ok).toBe(true);
      expect(vehRes.mode).toBe("blender-normalized");
      expect(vehRes.contract.styleMode).toBe("unbound-neon");
      expect(vehRes.contract.hasSmoothNormals).toBe(true);

      const vehBytes = await readFile(path.join(ws, vehRes.outputPath));
      expect(inspectGlbSmoothNormals(vehBytes)).toBe(true);
      const vehDoc = readGlbJson(vehBytes);
      const matByName = new Map<string, any>(
        (vehDoc.materials ?? []).map((m: any) => [String(m.name), m]),
      );
      expect(matByName.get("glass_tinted")?.pbrMetallicRoughness?.roughnessFactor).toBeLessThanOrEqual(0.12);
      expect(matByName.get("tire_rubber")?.pbrMetallicRoughness?.roughnessFactor).toBeGreaterThanOrEqual(0.75);
      expect(matByName.get("body_paint")?.extensions?.KHR_materials_clearcoat?.clearcoatFactor).toBeGreaterThanOrEqual(
        0.9,
      );
    },
    90_000,
  );
});
