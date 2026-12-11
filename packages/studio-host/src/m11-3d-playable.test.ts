import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  buildMinimalValidGlb,
  encodePngRgba,
  generateProceduralGlbBuffer,
  inspectGlbBuffer,
  optimizeGlbZeroBlender,
  type PlaytestExecutor,
} from "@pressmake/core";
import { Three3DEngineAdapter } from "@pressmake/engine-three-3d";
import { AssetsManifestSchema, INFLATE_3D_PROVIDER, PROP_3D_PRESETS, PlaytestEvidenceSchema } from "@pressmake/protocol";
import { normalizeAndHashManifest, sha256Hex } from "@pressmake/protocol/node";
import {
  PLAYABLE_AD_STANDARD_GZIP_BYTES,
  PLAYABLE_AD_STRICT_GZIP_BYTES,
  StudioHost,
  classifyPlayableAdBudget,
} from "./index.js";

type Vec3 = [number, number, number];

function readGeneratedGeometry(glb: Buffer) {
  const jsonEnd = 20 + glb.readUInt32LE(12);
  const { meshes, accessors, bufferViews } = JSON.parse(glb.toString("utf8", 20, jsonEnd)) as {
    meshes: { primitives: { attributes: { POSITION: number; NORMAL: number }; indices: number }[] }[];
    accessors: { bufferView: number; count: number; min?: Vec3; max?: Vec3 }[];
    bufferViews: { byteOffset: number }[];
  };
  const binOffset = (i: number) => jsonEnd + 8 + bufferViews[accessors[i]!.bufferView]!.byteOffset;
  const readVec3 = (i: number): Vec3[] => {
    const base = binOffset(i);
    return Array.from({ length: accessors[i]!.count }, (_, n) => {
      const offset = base + n * 12;
      return [glb.readFloatLE(offset), glb.readFloatLE(offset + 4), glb.readFloatLE(offset + 8)];
    });
  };
  return meshes[0]!.primitives.map(({ attributes, indices }) => ({
    bounds: accessors[attributes.POSITION]!,
    positions: readVec3(attributes.POSITION),
    normals: readVec3(attributes.NORMAL),
    indices: Array.from({ length: accessors[indices]!.count }, (_, i) => glb.readUInt16LE(binOffset(indices) + i * 2)),
  }));
}

function dot(a: Vec3, b: Vec3): number {
  return a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
}

function makePassingPlaytest(): PlaytestExecutor {
  const png1x1 = encodePngRgba({ width: 1, height: 1, rgba: new Uint8Array([32, 160, 240, 255]) });
  return {
    suiteVersion: "1.0.0",
    async run(params) {
      const frameDir = path.join(params.evidenceOutputDir, "frames");
      await mkdir(frameDir, { recursive: true });
      const frameFor = (id: string) => path.join(frameDir, `${id}.png`);
      await Promise.all(params.profile.viewports.map((vp) => writeFile(frameFor(vp.id), png1x1)));
      return PlaytestEvidenceSchema.parse({
        evidenceId: `ev-m11-${Math.random().toString(36).slice(2)}`,
        artifactDigestHex: params.artifact.artifactDigestHex,
        testSuiteVersion: "1.0.0",
        seed: params.seed,
        startSceneId: params.startSceneId,
        gameplayMode: params.profile.gameplayMode ?? "action",
        hookDetected: true,
        smokePromotionAuthorized: false,
        verificationLevel: "gameplay_verified",
        promotable: true,
        environments: params.profile.viewports.map((vp) => ({
          browserName: "chromium",
          browserVersion: "136.0.0.0",
          gpuBackend: "angle-metal",
          renderMode: "hardware",
          webgl2Available: true,
          viewportId: vp.id,
          viewportWidth: vp.width,
          viewportHeight: vp.height,
        })),
        assertions: params.profile.viewports.flatMap((vp) =>
          params.profile.mandatoryAssertions.map((id) => ({
            id,
            viewportId: vp.id,
            name: id,
            mandatory: true,
            passed: true,
            screenshotPath: frameFor(vp.id),
          })),
        ),
        contactSheetPaths: params.profile.viewports.map((vp) => frameFor(vp.id)),
        consoleErrors: [],
        waivedConsoleErrors: [],
        pageErrors: [],
        durationMs: 12,
        createdAt: new Date().toISOString(),
      });
    },
  };
}

describe("M11: Procedural 3D (.glb) Prop Workshop & MRAID Playable Ad Single-File Export", () => {
  const dirs: string[] = [];
  afterEach(async () => {
    for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true });
  });

  it("generates valid, self-contained glTF 2.0 .glb buffers for all 6 presets with scale & seed determinism", () => {
    for (const preset of PROP_3D_PRESETS) {
      const a = generateProceduralGlbBuffer({
        preset,
        primaryHex: "#38bdf8",
        accentHex: "#f59e0b",
        scale: 1.5,
        seed: 77,
      });
      const b = generateProceduralGlbBuffer({
        preset,
        primaryHex: "#38BDF8",
        accentHex: "#F59E0B",
        scale: 1.5,
        seed: 77,
      });
      expect(a.glbBuffer.equals(b.glbBuffer)).toBe(true);
      const inspected = inspectGlbBuffer(a.glbBuffer);
      expect(inspected.valid).toBe(true);
      expect(inspected.version).toBe(2);
      expect(inspected.selfContained).toBe(true);
      expect(inspected.externalUris).toEqual([]);
      expect(inspected.meshCount).toBe(1);
      expect(inspected.materialCount).toBeGreaterThanOrEqual(2);
      expect(inspected.triangleCount).toBeGreaterThanOrEqual(12);
      expect(inspected.bounds).not.toBeNull();
      expect(inspected.bounds!.size.every((n) => n > 0.1)).toBe(true);
    }

    const s1 = generateProceduralGlbBuffer({ preset: "crate", scale: 1 });
    const s2 = generateProceduralGlbBuffer({ preset: "crate", scale: 2 });
    expect(s2.report.bounds!.size[0]).toBeCloseTo(s1.report.bounds!.size[0] * 2, 2);
  });

  it.each(PROP_3D_PRESETS)("matches the exact Float32 BIN extrema for the %s accessors", (preset) => {
    const { glbBuffer } = generateProceduralGlbBuffer({ preset, scale: 1.234567, seed: 77 });
    for (const { bounds, positions } of readGeneratedGeometry(glbBuffer)) {
      const axes = [0, 1, 2] as const;
      expect(bounds.min).toEqual(axes.map((axis) => Math.min(...positions.map((v) => v[axis]))));
      expect(bounds.max).toEqual(axes.map((axis) => Math.max(...positions.map((v) => v[axis]))));
    }
  });

  it.each(PROP_3D_PRESETS)("winds every %s face outward and writes the corresponding front normal", (preset) => {
    // Triangle spans per convex shape, in material order. Each shape has its
    // own interior reference, since the props are assembled from several parts.
    const shapes = {
      crate: [[12], [12, 12, 12, 12, 12, 12, 12]],
      crystal: [[12, 10], [10, 10]],
      tree: [[28, 28, 14], [24]],
      spaceship: [[12, 4, 6, 6], [12, 12, 12, 12]],
      tower: [[32, 32, 32, 12, 12, 12, 12], [12]],
      coin: [[56], [2, 2]],
    }[preset];
    const { glbBuffer } = generateProceduralGlbBuffer({ preset, scale: 1.234567, seed: 77 });
    const geometry = readGeneratedGeometry(glbBuffer);
    expect(geometry).toHaveLength(shapes.length);
    for (const [group, { positions, normals, indices }] of geometry.entries()) {
      let start = 0;
      for (const faceCount of shapes[group]!) {
        const vertices = indices.slice(start, start + 3 * faceCount);
        expect(vertices).toHaveLength(3 * faceCount);
        const partPoints = vertices.map((i) => positions[i]!);
        const center: Vec3 = [0, 0, 0];
        for (const axis of [0, 1, 2] as const) {
          center[axis] = partPoints.reduce((sum, p) => sum + p[axis], 0) / partPoints.length;
        }
        // The coin's two planar emblems face away from the coin's midplane.
        if (preset === "coin" && group === 1) center[2] = 0;
        for (let i = 0; i < vertices.length; i += 3) {
          const a = partPoints[i]!;
          const b = partPoints[i + 1]!;
          const c = partPoints[i + 2]!;
          const u: Vec3 = [b[0] - a[0], b[1] - a[1], b[2] - a[2]];
          const v: Vec3 = [c[0] - a[0], c[1] - a[1], c[2] - a[2]];
          const faceNormal: Vec3 = [
            u[1] * v[2] - u[2] * v[1],
            u[2] * v[0] - u[0] * v[2],
            u[0] * v[1] - u[1] * v[0],
          ];
          expect(dot(faceNormal, [a[0] - center[0], a[1] - center[1], a[2] - center[2]])).toBeGreaterThan(0);
          for (const index of vertices.slice(i, i + 3)) {
            expect(dot(faceNormal, normals[index]!) / Math.hypot(...faceNormal)).toBeCloseTo(1, 6);
          }
        }
        start += vertices.length;
      }
      expect(start).toBe(indices.length);
    }
  });

  it("supports zero-write 3D preview, verified adoption with GLB dataUrl readback, and rejects dirty workspace or invalid paths", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "pm-m11-3d-"));
    dirs.push(root);
    const projectDir = path.join(root, "game3d");
    const host = new StudioHost({ playtest: makePassingPlaytest() });

    try {
      const created = await host.createProject({
        targetDir: projectDir,
        name: "M11 3D Test",
        engineId: "three-3d",
        skeletonId: "reedlight-post",
        autoBootstrapV1: false,
      });
      const v1 = await host.ensureV1Bootstrapped({ projectId: created.project.projectId });
      expect(v1?.committed).toBe(true);
      const snap1 = await host.getProjectState();
      expect(snap1.pointers.previewRev).toBe(1);

      // 1. Preview-only MUST NOT write any file or advance revision/CAS
      const previewRes = await host.generateProcedural3DProp({
        projectId: created.project.projectId,
        projectSessionId: created.projectSessionId,
        preset: "crystal",
        primaryHex: "#38BDF8",
        accentHex: "#A855F7",
        scale: 1.2,
        seed: 9,
        adoptIntoProject: false,
      });
      expect(previewRes.glbDataUrl.startsWith("data:model/gltf-binary;base64,")).toBe(true);
      expect(previewRes.report.valid).toBe(true);
      expect(previewRes.committed).toBeUndefined();
      await expect(stat(path.join(projectDir, "assets/models/prop-crystal.glb"))).rejects.toMatchObject({ code: "ENOENT" });
      expect((await host.getProjectState()).pointers.casVersion).toBe(snap1.pointers.casVersion);

      // 2. Adoption rejects non-.glb extension and untracked paths
      await expect(
        host.generateProcedural3DProp({
          projectId: created.project.projectId,
          projectSessionId: created.projectSessionId,
          preset: "crystal",
          outputPath: "assets/models/bad.png",
          adoptIntoProject: true,
          expectedRevision: 1,
          expectedCasVersion: snap1!.pointers.casVersion,
        }),
      ).rejects.toThrow(/\.glb/i);

      await expect(
        host.generateProcedural3DProp({
          projectId: created.project.projectId,
          projectSessionId: created.projectSessionId,
          preset: "crystal",
          outputPath: "dist/untracked.glb",
          adoptIntoProject: true,
          expectedRevision: 1,
          expectedCasVersion: snap1!.pointers.casVersion,
        }),
      ).rejects.toThrow(/tracked/i);

      // 3. Verified adoption commits v2 and readWorkspaceMediaAsset returns base64 GLB dataUrl
      const adopted = await host.generateProcedural3DProp({
        projectId: created.project.projectId,
        projectSessionId: created.projectSessionId,
        preset: "spaceship",
        primaryHex: "#E2E8F0",
        accentHex: "#38BDF8",
        scale: 1.1,
        seed: 123,
        outputPath: "assets/models/hero-ship.glb",
        adoptIntoProject: true,
        expectedRevision: 1,
        expectedCasVersion: snap1!.pointers.casVersion,
      });
      expect(adopted.committed).toBe(true);
      expect(adopted.revision?.revision).toBe(2);
      expect(adopted.outputPath).toBe("assets/models/hero-ship.glb");

      const readBack = await host.readWorkspaceMediaAsset({
        projectId: created.project.projectId,
        projectSessionId: created.projectSessionId,
        relPath: "assets/models/hero-ship.glb",
      });
      expect(readBack.kind).toBe("model3d");
      expect(readBack.mimeType).toBe("model/gltf-binary");
      expect(readBack.dataUrl?.startsWith("data:model/gltf-binary;base64,")).toBe(true);
      expect(readBack.glb?.valid).toBe(true);
      expect(readBack.glb?.triangleCount).toBe(adopted.report.triangleCount);
      const collected = await host.listWorkspaceFiles({
        projectId: created.project.projectId,
        projectSessionId: created.projectSessionId,
        mediaOperations: [{ kind: "model3d", operationId: "hero-ship" }],
      });
      expect(collected.find((file) => file.path === adopted.outputPath)?.sourceContentHash).toMatch(/^[a-f0-9]{64}$/);

      // 4. Dirty workspace check protects external unpublished edits during adoption
      const snap2 = await host.getProjectState();
      const unpublishedDraftPath = path.join(projectDir, "src", "unpublished-draft.ts");
      await writeFile(unpublishedDraftPath, "// keep me safe\n", "utf8");
      const dirtyRes = await host.generateProcedural3DProp({
        projectId: created.project.projectId,
        projectSessionId: created.projectSessionId,
        preset: "coin",
        outputPath: "assets/models/coin.glb",
        adoptIntoProject: true,
        expectedRevision: 2,
        expectedCasVersion: snap2.pointers.casVersion,
      });
      expect(dirtyRes.committed).toBe(false);
      expect(dirtyRes.turnResult?.errorCode).toBe("MANUAL_EDIT_CONFLICT");
      expect(await readFile(unpublishedDraftPath, "utf8")).toBe("// keep me safe\n");
    } finally {
      await host.closeProject();
    }
  });

  it("updates a model slot through its case alias and rejects unserved or missing candidate slot assets", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "pm-m11-slot-"));
    dirs.push(root);
    const projectDir = path.join(root, "game");
    const host = new StudioHost({ playtest: makePassingPlaytest() });
    const originalPath = "assets/models/hero.glb";
    const alias = "assets/models/HERO.glb";
    const original = generateProceduralGlbBuffer({ preset: "crate" }).glbBuffer;
    const originalHash = sha256Hex(original);
    const scaffold = Three3DEngineAdapter.prototype.scaffold;
    const seedModelSlot = vi.spyOn(Three3DEngineAdapter.prototype, "scaffold").mockImplementationOnce(async function (
      this: Three3DEngineAdapter, dir, skeleton, name, options,
    ) {
      await scaffold.call(this, dir, skeleton, name, options);
      const manifestPath = path.join(dir, "src/assets.manifest.json");
      await mkdir(path.dirname(path.join(dir, originalPath)), { recursive: true });
      await writeFile(path.join(dir, originalPath), original);
      const manifest = AssetsManifestSchema.parse(JSON.parse(await readFile(manifestPath, "utf8")));
      manifest.slots.push({
        slotId: "hero-model", kind: "model3d", label: "Hero model", maxAspectDelta: 0.15,
        adoptedPath: originalPath, adoptedHash: originalHash,
        provenance: { source: "procedural", license: "cc0-procedural" },
      });
      await writeFile(manifestPath, JSON.stringify(manifest), "utf8");
    });
    try {
      const created = await host.createProject({
        targetDir: projectDir,
        name: "Slot adoption",
        engineId: "three-3d",
        skeletonId: "reedlight-post",
        autoBootstrapV1: false,
      });
      expect((await host.ensureV1Bootstrapped({ projectId: created.project.projectId }))?.committed).toBe(true);
      const v1 = await host.getProjectState();
      const request = {
        projectId: created.project.projectId,
        projectSessionId: created.projectSessionId,
        preset: "coin" as const,
        adoptIntoProject: true,
        expectedRevision: 1,
        expectedCasVersion: v1.pointers.casVersion,
      };
      const unservedPath = "src/unserved-hero.glb";
      const unserved = await host.generateProcedural3DProp({ ...request, slotId: "hero-model", outputPath: unservedPath });
      expect(unserved).toMatchObject({ committed: false, errorMessage: expect.stringMatching(/served assets\//) });
      await expect(stat(path.join(projectDir, unservedPath))).rejects.toMatchObject({ code: "ENOENT" });

      const omittedPath = "assets/models/omitted.glb";
      const build = Three3DEngineAdapter.prototype.build;
      const omitFile = vi.spyOn(Three3DEngineAdapter.prototype, "build").mockImplementationOnce(async function (
        this: Three3DEngineAdapter, staging, out, limits,
      ) {
        const built = await build.call(this, staging, out, limits);
        const omitted = built.manifest.files.find((file) => file.path === omittedPath)!;
        await rm(path.join(out, omitted.path));
        const { canonicalManifest, artifactDigestHex, artifactDigestLabel } = normalizeAndHashManifest({
          ...built.manifest,
          files: built.manifest.files.filter((file) => file.path !== omittedPath),
          totalBytes: built.manifest.totalBytes - omitted.bytes,
        });
        return { ...built, manifest: canonicalManifest, artifactDigestHex, artifactDigestLabel };
      });
      try {
        const omitted = await host.generateProcedural3DProp({ ...request, slotId: "hero-model", outputPath: omittedPath });
        expect(omitted).toMatchObject({ committed: false, errorMessage: expect.stringMatching(/built candidate artifact/) });
      } finally {
        omitFile.mockRestore();
      }
      expect((await host.getProjectState()).pointers).toMatchObject({ previewRev: 1, casVersion: v1.pointers.casVersion });
      expect(await readFile(path.join(projectDir, originalPath))).toEqual(original);
      await expect(stat(path.join(projectDir, omittedPath))).rejects.toMatchObject({ code: "ENOENT" });

      const caseInsensitive = await stat(path.join(projectDir, alias)).then(
        () => true,
        (err: NodeJS.ErrnoException) => { if (err.code === "ENOENT") return false; throw err; },
      );
      const adopted = await host.generateProcedural3DProp({ ...request, outputPath: caseInsensitive ? alias : originalPath });
      expect(adopted).toMatchObject({ committed: true, revision: { revision: 2 } });
      const snapshot = await host.getProjectState();
      const slot = snapshot.assetsManifest?.slots.find((entry) => entry.slotId === "hero-model");
      const bytes = await readFile(path.join(projectDir, adopted.outputPath!));
      expect(slot).toMatchObject({
        adoptedPath: adopted.outputPath,
        adoptedHash: sha256Hex(bytes),
        provenance: { provider: "pressmake-3d-workshop", prompt: expect.stringContaining("preset:coin") },
      });
      expect(slot?.adoptedHash).not.toBe(originalHash);
    } finally {
      seedModelSlot.mockRestore();
      await host.closeProject();
    }
  });

  it("adapts a Draco character in CreatorSession and commits and undoes its GLB and sidecar together", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "pm-m11-adapt-slot-"));
    dirs.push(root);
    const projectDir = path.join(root, "game");
    const modelPath = "assets/models/hero.glb";
    const contractPath = "assets/models/hero.actor.json";
    const original = generateProceduralGlbBuffer({ preset: "crate" }).glbBuffer;
    const originalHash = sha256Hex(original);
    const scaffold = Three3DEngineAdapter.prototype.scaffold;
    const seedSlot = vi.spyOn(Three3DEngineAdapter.prototype, "scaffold").mockImplementationOnce(async function (
      this: Three3DEngineAdapter, dir, skeleton, name, options,
    ) {
      await scaffold.call(this, dir, skeleton, name, options);
      const manifestPath = path.join(dir, "src/assets.manifest.json");
      const manifest = AssetsManifestSchema.parse(JSON.parse(await readFile(manifestPath, "utf8")));
      manifest.slots.push({ slotId: "hero-model", kind: "model3d", label: "Hero model", maxAspectDelta: 0.15,
        adoptedPath: modelPath, adoptedHash: originalHash, provenance: { source: "procedural", license: "CC0" } });
      await mkdir(path.join(dir, "assets/models"), { recursive: true });
      await writeFile(path.join(dir, modelPath), original);
      await writeFile(manifestPath, JSON.stringify(manifest));
    });
    const host = new StudioHost({ playtest: makePassingPlaytest() });
    try {
      const created = await host.createProject({
        targetDir: projectDir, name: "Character slot", engineId: "three-3d", skeletonId: "reedlight-post", autoBootstrapV1: false,
      });
      const ids = { projectId: created.project.projectId, projectSessionId: created.projectSessionId };
      expect((await host.ensureV1Bootstrapped(ids))?.committed).toBe(true);
      const baseline = await host.getProjectState();
      const sourceFilePath = path.join(root, "replacement.glb");
      const local = { ...ids, sourceFilePath, slotId: "hero-model", expectedRevision: 1,
        expectedCasVersion: baseline.pointers.casVersion, promoteToRevision: false };

      const malformed = buildMinimalValidGlb();
      malformed.writeFloatLE(NaN, 28 + malformed.readUInt32LE(12));
      await writeFile(sourceFilePath, malformed);
      await expect(host.importAndAdoptLocalAsset(local)).rejects.toThrow(/无法读取新模型/);
      expect((await host.getCreatorSessionState(ids)).documentView.assetSlots.find(s => s.slotId === "hero-model")?.adoptedHash)
        .toBe(originalHash);

      const optimized = await optimizeGlbZeroBlender(generateProceduralGlbBuffer({ preset: "crate", scale: 0.4, primaryHex: "#F99A2C" }).glbBuffer);
      expect(optimized.dracoEncoded).toBe(true);
      const replacement = optimized.bytes;
      await writeFile(sourceFilePath, replacement);
      const preview = await host.importAndAdoptLocalAsset(local);
      expect(preview.sessionAdoption?.result.status).toBe("accepted");
      const previewHash = preview.sessionAdoption!.contentHash;
      expect(previewHash).not.toBe(sha256Hex(replacement));
      expect(await readFile(path.join(projectDir, modelPath))).toEqual(original);
      await expect(stat(path.join(projectDir, contractPath))).rejects.toMatchObject({ code: "ENOENT" });

      const save = { ...ids, promoteToRevision: true, expectedSlotPreview: {
        revision: 1, casVersion: baseline.pointers.casVersion, slotId: "hero-model", adoptedHash: previewHash, adoptedPath: modelPath,
      } };
      const failBuild = vi.spyOn(Three3DEngineAdapter.prototype, "build").mockRejectedValueOnce(new Error("fixture build rejection"));
      try {
        expect(await host.createCreatorCheckpoint(save)).toMatchObject({ ok: false, committedRevision: null });
      } finally {
        failBuild.mockRestore();
      }
      expect(await readFile(path.join(projectDir, modelPath))).toEqual(original);
      await expect(stat(path.join(projectDir, contractPath))).rejects.toMatchObject({ code: "ENOENT" });

      expect(await host.createCreatorCheckpoint(save)).toMatchObject({ ok: true, committedRevision: 2 });
      const finalBytes = await readFile(path.join(projectDir, modelPath));
      expect(sha256Hex(finalBytes)).toBe(previewHash);
      expect(inspectGlbBuffer(finalBytes).heightMeters).toBeCloseTo(inspectGlbBuffer(original).heightMeters!, 3);
      expect(JSON.parse(await readFile(path.join(projectDir, contractPath), "utf8"))).toMatchObject({
        sourceGlbPath: modelPath, sourceGlbSha256: previewHash,
      });
      expect((await host.getProjectState()).assetsManifest?.slots.find(s => s.slotId === "hero-model")).toMatchObject({
        adoptedHash: previewHash, provenance: { source: "user-upload" },
      });
      expect(await host.readWorkspaceMediaAsset({ ...ids, relPath: modelPath, metadataOnly: true })).not.toHaveProperty("dataUrl");
      const undone = await host.undoEditCommand(ids);
      expect(undone.result.status).toBe("accepted");
      expect(await host.createCreatorCheckpoint({ ...ids, promoteToRevision: true })).toMatchObject({ ok: true, committedRevision: 3 });
      expect(await readFile(path.join(projectDir, modelPath))).toEqual(original);
      await expect(stat(path.join(projectDir, contractPath))).rejects.toMatchObject({ code: "ENOENT" });
    } finally {
      seedSlot.mockRestore();
      await host.closeProject();
    }
  }, 60_000);

  it("exports standard and MRAID playable ad single-file HTML with gzip budget classification and strict CTA URL validation", async () => {
    expect(classifyPlayableAdBudget(PLAYABLE_AD_STRICT_GZIP_BYTES)).toBe("ad_ready_2mb");
    expect(classifyPlayableAdBudget(PLAYABLE_AD_STRICT_GZIP_BYTES + 1)).toBe("ad_ready_5mb");
    expect(classifyPlayableAdBudget(PLAYABLE_AD_STANDARD_GZIP_BYTES)).toBe("ad_ready_5mb");
    expect(classifyPlayableAdBudget(PLAYABLE_AD_STANDARD_GZIP_BYTES + 1)).toBe("web_only");

    const root = await mkdtemp(path.join(os.tmpdir(), "pm-m11-mraid-"));
    dirs.push(root);
    const projectDir = path.join(root, "adgame");
    const outDir = path.join(root, "exports");
    await mkdir(outDir, { recursive: true });
    const host = new StudioHost({ playtest: makePassingPlaytest() });

    try {
      const created = await host.createProject({
        targetDir: projectDir,
        name: "Gate Rush Ad",
        engineId: "phaser-2d",
        skeletonId: "gate-rush",
        autoBootstrapV1: false,
      });
      const v1 = await host.ensureV1Bootstrapped({ projectId: created.project.projectId });
      expect(v1?.committed).toBe(true);

      const stdOut = path.join(outDir, "standard.html");
      const stdRes = await host.exportSingleFileHtml({
        projectId: created.project.projectId,
        projectSessionId: created.projectSessionId,
        revision: 1,
        outHtmlPath: stdOut,
      });
      expect(stdRes.playableAdMode).toBe("standard");
      expect(stdRes.gzipBytes).toBeGreaterThan(1000);
      expect(stdRes.gzipBytes).toBeLessThan(stdRes.htmlBytes);
      expect(["ad_ready_2mb", "ad_ready_5mb"]).toContain(stdRes.budgetTier);
      const stdHtml = await readFile(stdOut, "utf8");
      expect(stdHtml).not.toContain("PRESSMAKE_PLAYABLE_CTA");

      const mraidOut = path.join(outDir, "playable-mraid.html");
      const mraidRes = await host.exportSingleFileHtml({
        projectId: created.project.projectId,
        projectSessionId: created.projectSessionId,
        revision: 1,
        outHtmlPath: mraidOut,
        playableAdMode: "mraid",
        ctaUrl: "https://apps.apple.com/app/id123456789",
      });
      expect(mraidRes.playableAdMode).toBe("mraid");
      expect(mraidRes.gzipBytes).toBeGreaterThan(1000);
      const mraidHtml = await readFile(mraidOut, "utf8");
      expect(mraidHtml).toContain("PRESSMAKE_PLAYABLE_CTA");
      expect(mraidHtml).toContain("mraid.open");
      expect(mraidHtml).toContain("FbPlayableAd");
      expect(mraidHtml).toContain("ExitApi");
      expect(mraidHtml).toContain("https://apps.apple.com/app/id123456789");

      // Unsafe CTA URLs MUST be rejected
      await expect(
        host.exportSingleFileHtml({
          projectId: created.project.projectId,
          projectSessionId: created.projectSessionId,
          revision: 1,
          outHtmlPath: path.join(outDir, "bad-cta.html"),
          playableAdMode: "mraid",
          ctaUrl: "javascript:alert(1)",
        }),
      ).rejects.toThrow(/protocol/i);
    } finally {
      await host.closeProject();
    }
  });

  it("inflates a workspace 2D PNG into a grounded 3D GLB prop (preview + adopted manifest registration)", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "pm-m11-inflate-3d-"));
    dirs.push(root);
    const projectDir = path.join(root, "game");
    const size = 64;
    const rgba = new Uint8Array(size * size * 4);
    for (let y = 0; y < size; y++) {
      for (let x = 0; x < size; x++) {
        if (Math.hypot(x - 32, y - 32) <= 22) {
          const i = (y * size + x) * 4;
          rgba[i] = 56;
          rgba[i + 1] = 189;
          rgba[i + 2] = 248;
          rgba[i + 3] = 255;
        }
      }
    }
    const pngBytes = encodePngRgba({ width: size, height: size, rgba });
    const scaffold = Three3DEngineAdapter.prototype.scaffold;
    const seedPng = vi.spyOn(Three3DEngineAdapter.prototype, "scaffold").mockImplementationOnce(async function (
      this: Three3DEngineAdapter, dir, skeleton, name, options,
    ) {
      await scaffold.call(this, dir, skeleton, name, options);
      await mkdir(path.join(dir, "assets/props"), { recursive: true });
      await writeFile(path.join(dir, "assets/props/logo-sign.png"), pngBytes);
    });

    const host = new StudioHost({ playtest: makePassingPlaytest() });
    try {
      const created = await host.createProject({
        targetDir: projectDir,
        name: "Inflate 3D Demo",
        engineId: "three-3d",
        skeletonId: "reedlight-post",
        autoBootstrapV1: false,
      });
      expect((await host.ensureV1Bootstrapped({ projectId: created.project.projectId }))?.committed).toBe(true);
      const v1 = await host.getProjectState();

      // 1. Preview mode (no project mutation)
      const preview = await host.inflateImageTo3D({
        projectId: created.project.projectId,
        projectSessionId: created.projectSessionId,
        inputPath: "assets/props/logo-sign.png",
        preset: "plush",
        heightMeters: 0.8,
        adoptIntoProject: false,
      });
      expect(preview.glbDataUrl.startsWith("data:model/gltf-binary;base64,")).toBe(true);
      expect(preview.preset).toBe("plush");
      expect(preview.intake.status).toBe("eligible-for-scene-review");
      expect(preview.intake.issues).toEqual([]);
      expect(preview.dimensionsMeters.y).toBeCloseTo(0.8, 1);

      // 2. Adoption mode writes GLB strictly under assets/models/ and registers src/assets.manifest.json
      const adopted = await host.inflateImageTo3D({
        projectId: created.project.projectId,
        projectSessionId: created.projectSessionId,
        inputPath: "assets/props/logo-sign.png",
        outputPath: "assets/models/logo-sign.glb",
        preset: "sign",
        widthMeters: 1.5,
        orient: "upright",
        adoptIntoProject: true,
        expectedRevision: 1,
        expectedCasVersion: v1.pointers.casVersion,
      });
      expect(adopted.committed).toBe(true);
      expect(adopted.outputPath).toBe("assets/models/logo-sign.glb");
      expect(adopted.manifestUpdated).toBe(true);
      expect(adopted.intake.status).toBe("eligible-for-scene-review");

      const glbOnDisk = await readFile(path.join(projectDir, "assets/models/logo-sign.glb"));
      expect(sha256Hex(glbOnDisk)).toBe(adopted.adoptedHash);
      expect(inspectGlbBuffer(glbOnDisk).valid).toBe(true);

      const stateAfter = await host.getProjectState();
      const slot = stateAfter.assetsManifest?.slots.find((s) => s.slotId === "logo-sign");
      expect(slot).toMatchObject({
        slotId: "logo-sign",
        kind: "model3d",
        adoptedPath: "assets/models/logo-sign.glb",
        adoptedHash: adopted.adoptedHash,
        provenance: {
          source: "procedural",
          provider: INFLATE_3D_PROVIDER,
          referenceHash: sha256Hex(pngBytes),
        },
      });
    } finally {
      seedPng.mockRestore();
      await host.closeProject();
    }
  });
});
