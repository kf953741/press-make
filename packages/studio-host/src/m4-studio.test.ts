import { mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { deflateSync } from "node:zlib";
import { MAX_AUTOMATIC_MODEL3D_PREVIEW_BYTES, type PlaytestEvidence } from "@pressmake/protocol";
import { buildMinimalValidGlb, LocalCasStore, LocalLedger, type PlaytestExecutor } from "@pressmake/core";
import { sha256Hex } from "@pressmake/protocol/node";
import { StudioHost, buildDeterministicZip, extractZipEntries, makeInitialEmptySessionSnapshot } from "./index.js";

const faults = vi.hoisted(() => ({
  zip: undefined as "write" | "sync" | "close" | "rename" | undefined,
  growPath: "",
  bytesRead: 0,
}));

vi.mock("node:fs/promises", async (importOriginal) => {
  const fs = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...fs,
    async open(file: string, flags?: string | number, mode?: number) {
      const fh = await fs.open(file, flags, mode);
      if (file === faults.growPath) {
        const read = fh.read.bind(fh);
        fh.read = (async (buffer: Buffer, offset: number, length: number, position: number | null) => {
          if (faults.bytesRead === 0) await fs.truncate(file, 2 * 1024 * 1024);
          const out = await read(buffer, offset, length, position);
          faults.bytesRead += out.bytesRead;
          return out;
        }) as typeof fh.read;
      }
      if (flags === "wx" && file.includes(".pm-srczip-")) {
        const phase = faults.zip;
        if (phase === "write") fh.writeFile = async () => { throw new Error("injected ZIP write error"); };
        if (phase === "sync") fh.sync = async () => { throw new Error("injected ZIP sync error"); };
        if (phase === "close") {
          const close = fh.close.bind(fh);
          fh.close = async () => {
            await close();
            throw new Error("injected ZIP close error");
          };
        }
      }
      return fh;
    },
    async rename(src: string, dest: string) {
      if (faults.zip === "rename" && src.includes(".pm-srczip-")) throw new Error("injected ZIP rename error");
      return fs.rename(src, dest);
    },
  };
});

function makeTinyPng(): Buffer {
  const crc32 = (buf: Buffer) => {
    let c = 0xffffffff;
    for (let i = 0; i < buf.length; i++) {
      c ^= buf[i]!;
      for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (c & 1 ? 0xedb88320 : 0);
    }
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type: string, data: Buffer) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length, 0);
    const t = Buffer.from(type, "ascii");
    const c = Buffer.alloc(4);
    c.writeUInt32BE(crc32(Buffer.concat([t, data])), 0);
    return Buffer.concat([len, t, data, c]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(8, 0);
  ihdr.writeUInt32BE(8, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  const rows = Buffer.alloc(8 * (1 + 8 * 3), 0x44);
  for (let y = 0; y < 8; y++) rows[y * (1 + 24)] = 0;
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk("IHDR", ihdr),
    chunk("IDAT", deflateSync(rows)),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

function makeMinimalWav(): Buffer {
  const buf = Buffer.alloc(44 + 8);
  buf.write("RIFF", 0, "ascii");
  buf.writeUInt32LE(36 + 8, 4);
  buf.write("WAVE", 8, "ascii");
  buf.write("fmt ", 12, "ascii");
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(44100, 24);
  buf.writeUInt32LE(88200, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write("data", 36, "ascii");
  buf.writeUInt32LE(8, 40);
  return buf;
}

function makePassingPlaytest(): PlaytestExecutor {
  const png = makeTinyPng();
  return {
    suiteVersion: "1.0.0",
    async run({ artifact, profile, seed, startSceneId, evidenceOutputDir }): Promise<PlaytestEvidence> {
      const framesDir = path.join(evidenceOutputDir, "frames");
      await mkdir(framesDir, { recursive: true });
      const dPath = path.join(framesDir, "01-desktop.png");
      const mPath = path.join(framesDir, "01-mobile.png");
      await writeFile(dPath, png);
      await writeFile(mPath, png);
      const assertions = profile.viewports.flatMap((vp) =>
        profile.mandatoryAssertions.map((id) => ({
          id,
          viewportId: vp.id,
          name: id,
          mandatory: true,
          passed: true,
          screenshotPath: vp.id === "desktop" ? dPath : mPath,
        })),
      );
      return {
        evidenceId: `ev-${Math.random().toString(36).slice(2, 10)}`,
        artifactDigestHex: artifact.artifactDigestHex,
        testSuiteVersion: "1.0.0",
        seed,
        startSceneId,
        gameplayMode: profile.gameplayMode ?? "action",
        hookDetected: true,
        smokePromotionAuthorized: false,
        verificationLevel: "gameplay_verified",
        promotable: true,
        environments: profile.viewports.map((vp) => ({
          browserName: "chromium",
          browserVersion: "136",
          gpuBackend: "test",
          renderMode: "software",
          webgl2Available: true,
          viewportId: vp.id,
          viewportWidth: vp.width,
          viewportHeight: vp.height,
        })),
        assertions,
        contactSheetPaths: [dPath, mPath],
        consoleErrors: [],
        waivedConsoleErrors: [],
        pageErrors: [],
        durationMs: 25,
        createdAt: new Date().toISOString(),
      };
    },
  };
}

describe("M4 — Code Explorer/Manual Edit Gate, Project Duplication, Clean Source ZIP & Media/GLB Preview", () => {
  let tmpRoot: string;

  beforeEach(async () => {
    tmpRoot = await mkdtemp(path.join(os.tmpdir(), "pressmake-m4-host-"));
  });

  afterEach(async () => {
    faults.zip = undefined;
    faults.growPath = "";
    faults.bytesRead = 0;
    vi.restoreAllMocks();
    await rm(tmpRoot, { recursive: true, force: true });
  });

  it("supports M4.1 verified manual code edits, M4.2 duplicateProject + clean source ZIP, and M4.3 audio/GLB preview", async () => {
    const projectDir = path.join(tmpRoot, "orig-proj");
    const cloneDir = path.join(tmpRoot, "cloned-proj");
    const host = new StudioHost({ playtest: makePassingPlaytest() });

    try {
      const created = await host.createProject({
        targetDir: projectDir,
        name: "Harbor Prototype",
        engineId: "phaser-2d",
        autoBootstrapV1: false,
      });
      const base = { projectId: created.project.projectId, projectSessionId: created.projectSessionId };
      const boot = await host.ensureV1Bootstrapped(base);
      expect(boot?.committed).toBe(true);

      // M4.1: listWorkspaceFiles excludes .pressmake and marks text files editable
      const files = await host.listWorkspaceFiles(base);
      expect(files.some((f) => f.path === "src/config.json" && f.editable)).toBe(true);
      expect(files.some((f) => f.path.startsWith(".pressmake"))).toBe(false);

      // M4.1: readWorkspaceFile blocks .pressmake and binary PNGs, returns UTF-8 + sha256 for config.json
      await expect(host.readWorkspaceFile({ ...base, relPath: ".pressmake/project.json" })).rejects.toThrow();
      await expect(host.readWorkspaceFile({ ...base, relPath: "assets/hero-boat.png" })).rejects.toThrow(/binary/i);
      const cfgFile = await host.readWorkspaceFile({ ...base, relPath: "src/config.json" });
      const parsedCfg = JSON.parse(cfgFile.content);
      parsedCfg.values.turnRate = 3.8;

      // M4.1: valid manual edit commits v2 cleanly through Playtest gate
      const snap1 = await host.getProjectState();
      const manualOk = await host.submitManualFileEdit({
        ...base,
        expectedRevision: 1,
        expectedCasVersion: snap1.pointers.casVersion,
        edits: [
          {
            path: "src/config.json",
            content: `${JSON.stringify(parsedCfg, null, 2)}\n`,
            expectedSha256Hex: cfgFile.sha256Hex,
          },
        ],
      });
      expect(manualOk.committed, manualOk.errorMessage).toBe(true);
      expect(manualOk.revision?.revision).toBe(2);

      // Stale SHA-256 optimistic lock rejects with MANUAL_EDIT_CONFLICT without mutating v2!
      const snap2 = await host.getProjectState();
      const staleRes = await host.submitManualFileEdit({
        ...base,
        expectedRevision: 2,
        expectedCasVersion: snap2.pointers.casVersion,
        edits: [
          {
            path: "src/config.json",
            content: `${JSON.stringify(parsedCfg, null, 2)}\n`,
            expectedSha256Hex: cfgFile.sha256Hex, // old v1 hash!
          },
        ],
      });
      expect(staleRes.committed).toBe(false);
      expect(staleRes.errorCode).toBe("MANUAL_EDIT_CONFLICT");
      expect(staleRes.errorMessage).toMatch(/MANUAL_EDIT_CONFLICT/);

      // Broken TypeScript manual edit is blocked by build gate, preserving playable v2!
      const snap2b = await host.getProjectState();
      const brokenRes = await host.submitManualFileEdit({
        ...base,
        expectedRevision: 2,
        expectedCasVersion: snap2b.pointers.casVersion,
        edits: [{ path: "src/main.ts", content: "export const broken = ((((( ;;;;" }],
      });
      expect(brokenRes.committed).toBe(false);
      expect((await host.getProjectState()).pointers.previewRev).toBe(2);

      // M4.2: Export clean standalone source ZIP (zero .pressmake/ files, has updated v2 config!)
      const srcZipPath = path.join(tmpRoot, "clean-source.zip");
      const zipInfo = await host.exportSourceZip({ ...base, revision: 2, outZipPath: srcZipPath });
      expect(zipInfo.fileCount).toBeGreaterThan(5);
      expect(zipInfo.revision).toBe(2);
      const extracted = extractZipEntries(await readFile(srcZipPath));
      expect(extracted.has("src/config.json")).toBe(true);
      expect([...extracted.keys()].some((k) => k.startsWith(".pressmake"))).toBe(false);
      expect(JSON.parse(extracted.get("src/config.json")!.toString("utf8")).values.turnRate).toBe(3.8);

      // M4.2: Duplicate project from verified v2 snapshot -> brand-new projectId, independent CAS/ledger, preserves v2 edits!
      await expect(
        host.duplicateProject({
          sourceWorkspaceDir: projectDir,
          targetDir: path.join(projectDir, "..clone"),
          newName: "Bad Nested",
        }),
      ).rejects.toThrow(/inside, or an ancestor of the source/i);

      const dup = await host.duplicateProject({
        sourceWorkspaceDir: projectDir,
        targetDir: cloneDir,
        newName: "Harbor Remix",
      });
      expect(dup.project.projectId).not.toBe(created.project.projectId);
      expect(dup.project.name).toBe("Harbor Remix");
      expect(dup.sourceRev).toBe(zipInfo.sourceRev);
      const clonedCfg = JSON.parse(await readFile(path.join(cloneDir, "src", "config.json"), "utf8"));
      expect(clonedCfg.values.turnRate).toBe(3.8);

      // M4.3: Audio & GLB workspace media previewer
      await mkdir(path.join(projectDir, "assets", "sfx"), { recursive: true });
      await writeFile(path.join(projectDir, "assets", "sfx", "boost.wav"), makeMinimalWav());
      await writeFile(path.join(projectDir, "assets", "sfx", "fake.wav"), "NOT_A_WAV", "utf8");
      await writeFile(path.join(projectDir, "assets", "boat.glb"), buildMinimalValidGlb({ name: "Boat3D", triangles: 8 }));

      const wavPreview = await host.readWorkspaceMediaAsset({ ...base, relPath: "assets/sfx/boost.wav" });
      expect(wavPreview.kind).toBe("audio");
      expect(wavPreview.mimeType).toBe("audio/wav");
      expect(wavPreview.dataUrl?.startsWith("data:audio/wav;base64,")).toBe(true);

      await expect(
        host.readWorkspaceMediaAsset({ ...base, relPath: "assets/sfx/fake.wav" }),
      ).rejects.toThrow(/Invalid WAV/i);

      const glbPreview = await host.readWorkspaceMediaAsset({ ...base, relPath: "assets/boat.glb" });
      expect(glbPreview.kind).toBe("model3d");
      expect(glbPreview.glb?.triangleCount).toBe(8);
      expect(glbPreview.glb?.selfContained).toBe(true);

      // A legal unknown GLB chunk makes the fixture exceed the automatic limit
      // without adding unrelated mesh or texture complexity.
      const smallModel = buildMinimalValidGlb();
      const largeModel = Buffer.alloc(MAX_AUTOMATIC_MODEL3D_PREVIEW_BYTES + 4);
      smallModel.copy(largeModel);
      largeModel.writeUInt32LE(largeModel.length, 8);
      largeModel.writeUInt32LE(largeModel.length - smallModel.length - 8, smallModel.length);
      largeModel.write("TEST", smallModel.length + 4, "ascii");
      const largeModelPath = "assets/large.glb";
      await writeFile(path.join(projectDir, largeModelPath), largeModel);
      const modelRequest = { ...base, relPath: largeModelPath };
      expect((await host.readWorkspaceMediaAsset(modelRequest)).dataUrl).toBeUndefined();
      const manualPreview = await host.readWorkspaceMediaAsset({ ...modelRequest, allowLargeGlb: true });
      expect(manualPreview.bytes).toBe(largeModel.length);
      expect(manualPreview.glb?.triangleCount).toBe(1);
      expect(manualPreview.dataUrl?.length).toBe("data:model/gltf-binary;base64,".length + Math.ceil(largeModel.length / 3) * 4);

      // Open cloned project cleanly to prove full lifecycle independence
      const openedClone = await host.openProject({ projectDir: cloneDir, autoBootstrapV1: false });
      expect(openedClone.project.projectId).toBe(dup.project.projectId);
      expect(openedClone.needsRepair).toBe(false);
    } finally {
      await host.closeProject();
    }
  }, 60_000);

  it("rejects live editor drift before build and an external save during Playtest without overwriting either file", async () => {
    const playtest = makePassingPlaytest();
    const pass = playtest.run.bind(playtest);
    const run = vi.spyOn(playtest, "run");
    const host = new StudioHost({ playtest });
    try {
      const workspace = path.join(tmpRoot, "manual");
      const created = await host.createProject({ targetDir: workspace, name: "Manual", autoBootstrapV1: false });
      const scope = { projectId: created.project.projectId, projectSessionId: created.projectSessionId };
      expect((await host.ensureV1Bootstrapped(scope))?.committed).toBe(true);
      run.mockClear();
      const snap = await host.getProjectState();
      const edited = "src/main.ts";
      const other = "src/config.json";
      const base = await host.readWorkspaceFile({ ...scope, relPath: edited });
      const otherOriginal = await readFile(path.join(workspace, other));
      const req = {
        ...scope, expectedRevision: 1, expectedCasVersion: snap.pointers.casVersion,
        edits: [{ path: edited, content: base.content + "\n// manual editor\n", expectedSha256Hex: base.sha256Hex }],
      };

      const externalCode = base.content + "\n// external editor\n";
      await writeFile(path.join(workspace, edited), externalCode);
      await expect(host.submitManualFileEdit(req)).resolves.toMatchObject({
        committed: false, keptRevision: 1, errorCode: "MANUAL_EDIT_CONFLICT",
        errorMessage: expect.stringContaining(edited),
      });
      expect(await readFile(path.join(workspace, edited), "utf8")).toBe(externalCode);

      await writeFile(path.join(workspace, edited), base.content);
      const externalConfig = Buffer.concat([otherOriginal, Buffer.from("\n  \n")]);
      await writeFile(path.join(workspace, other), externalConfig);
      await expect(host.submitManualFileEdit(req)).resolves.toMatchObject({
        committed: false, keptRevision: 1, errorCode: "MANUAL_EDIT_CONFLICT",
      });
      expect(await readFile(path.join(workspace, other))).toEqual(externalConfig);
      expect(run).not.toHaveBeenCalled();

      await writeFile(path.join(workspace, other), otherOriginal);
      run.mockImplementationOnce(async (params) => {
        const evidence = await pass(params);
        await writeFile(path.join(workspace, other), externalConfig);
        return evidence;
      });
      await expect(host.submitManualFileEdit(req)).resolves.toMatchObject({
        committed: false, keptRevision: 1, errorCode: "MANUAL_EDIT_CONFLICT",
      });
      expect(run).toHaveBeenCalledOnce();
      expect(await readFile(path.join(workspace, other))).toEqual(externalConfig);
      expect(await readFile(path.join(workspace, edited), "utf8")).toBe(base.content);
      expect((await host.getProjectState()).pointers).toMatchObject({
        previewRev: 1, casVersion: snap.pointers.casVersion,
      });

      await writeFile(path.join(workspace, other), otherOriginal);
      let reachedPlaytest!: () => void;
      const playing = new Promise<void>((resolve) => { reachedPlaytest = resolve; });
      run.mockImplementationOnce(({ signal }) => new Promise((_resolve, reject) => {
        signal!.addEventListener("abort", () => reject(signal!.reason), { once: true });
        reachedPlaytest();
      }));
      const turn = host.submitManualFileEdit({ ...req, turnToken: "manual-cancel" });
      await playing;
      await expect(host.cancelActiveTurn({ ...scope, turnToken: "other-turn" }))
        .resolves.toMatchObject({ outcome: "no_active_turn" });
      await expect(host.cancelActiveTurn({ ...scope, turnToken: "manual-cancel" }))
        .resolves.toMatchObject({ outcome: "cancelled" });
      await expect(turn).resolves.toMatchObject({ committed: false, errorCode: "TURN_CANCELLED" });
      expect((await host.getProjectState()).pointers.previewRev).toBe(1);
    } finally {
      await host.closeProject();
    }
  });

  it("preserves BOM bytes, rejects invalid UTF-8 and growth beyond the read limit, and lists past invalid entries", async () => {
    const host = new StudioHost({ playtest: makePassingPlaytest() });
    try {
      const workspace = path.join(tmpRoot, "encoding");
      const created = await host.createProject({ targetDir: workspace, name: "Encoding", autoBootstrapV1: false });
      const scope = { projectId: created.project.projectId, projectSessionId: created.projectSessionId };
      const bytes = Buffer.from("\ufeff白塔\r\n", "utf8");
      await writeFile(path.join(workspace, "bom.txt"), bytes);
      await writeFile(path.join(workspace, "invalid.txt"), Buffer.from([0xc0, 0xaf]));
      await expect(host.readWorkspaceFile({ ...scope, relPath: "invalid.txt" })).rejects.toThrow(/valid UTF-8/);
      const file = await host.readWorkspaceFile({ ...scope, relPath: "bom.txt" });
      expect(file.sha256Hex).toBe(sha256Hex(Buffer.from(file.content, "utf8")));
      expect(Buffer.from(file.content, "utf8")).toEqual(bytes);
      await expect(host.submitManualFileEdit({
        ...scope, expectedRevision: 1, expectedCasVersion: 1,
        edits: [{ path: "bom.txt", content: "白".repeat(350_000) }],
      })).rejects.toThrow(/UTF-8 byte limit/);

      await mkdir(path.join(workspace, "nested", "node_modules"), { recursive: true });
      await writeFile(path.join(workspace, "nested", "node_modules", "dependency.js"), "export {}");
      if (process.platform !== "win32") await symlink("missing-target", path.join(workspace, "broken.ts"));
      const listing = await host.listWorkspaceFiles(scope);
      expect(listing.map((f) => f.path)).toContain("bom.txt");
      expect(listing.some((entry) => /node_modules|broken\.ts/.test(entry.path))).toBe(false);

      await writeFile(path.join(workspace, "grows.txt"), "a");
      faults.growPath = await realpath(path.join(workspace, "grows.txt"));
      await expect(host.readWorkspaceFile({ ...scope, relPath: "grows.txt" })).rejects.toThrow(/read limit/);
      expect(faults.bytesRead).toBe(1024 * 1024 + 1);

      if (process.platform !== "win32") {
        const external = path.join(tmpRoot, "outside-workspace");
        const savedWorkspace = path.join(tmpRoot, "saved-workspace");
        await mkdir(external);
        await writeFile(path.join(external, "secret.txt"), "outside");
        await rename(workspace, savedWorkspace);
        await symlink(external, workspace);
        try {
          await expect(host.readWorkspaceFile({ ...scope, relPath: "secret.txt" })).rejects.toThrow(/symlink/i);
        } finally {
          await rm(workspace);
          await rename(savedWorkspace, workspace);
        }
      }
    } finally {
      await host.closeProject();
    }
  });

  it("rejects truncated and invalid audio headers", async () => {
    const host = new StudioHost({ playtest: makePassingPlaytest() });
    try {
      const workspace = path.join(tmpRoot, "audio");
      const created = await host.createProject({ targetDir: workspace, name: "Audio", autoBootstrapV1: false });
      const scope = { projectId: created.project.projectId, projectSessionId: created.projectSessionId };
      const wavWithoutData = makeMinimalWav().subarray(0, 36);
      wavWithoutData.writeUInt32LE(28, 4);
      const invalid = [
        ["short.ogg", Buffer.from("OggS")],
        ["version.ogg", Buffer.concat([Buffer.from("OggS"), Buffer.from([1]), Buffer.alloc(22)])],
        ["short.mp3", Buffer.from("ID3")],
        ["syncsafe.mp3", Buffer.from([73, 68, 51, 4, 0, 0, 0x80, 0, 0, 0, 1])],
        ["no-payload.mp3", Buffer.from([73, 68, 51, 4, 0, 0, 0, 0, 0, 1, 1])],
        ["missing-data.wav", wavWithoutData],
      ] as const;
      for (const [relPath, data] of invalid) {
        await writeFile(path.join(workspace, relPath), data);
        await expect(host.readWorkspaceMediaAsset({ ...scope, relPath })).rejects.toThrow(/Invalid .* audio header/);
      }
    } finally {
      await host.closeProject();
    }
  });

  it("validates ZIP bytes after staging and removes the temporary file on write, sync, close, and rename failures", async () => {
    const host = new StudioHost({ playtest: makePassingPlaytest() });
    try {
      const created = await host.createProject({
        targetDir: path.join(tmpRoot, "archive"), name: "Export", autoBootstrapV1: false,
      });
      const req = {
        projectId: created.project.projectId, projectSessionId: created.projectSessionId,
        outZipPath: path.join(tmpRoot, "export.zip"),
      };
      const originalStage = LocalCasStore.prototype.createIsolatedStagingFromSourceRev;
      vi.spyOn(LocalCasStore.prototype, "createIsolatedStagingFromSourceRev")
        .mockImplementationOnce(async function (this: LocalCasStore, ...args) {
          const staged = await originalStage.apply(this, args);
          const full = path.join(staged.stagingWorkspace, "src", "main.ts");
          const data = await readFile(full);
          data[0] = data[0]! ^ 1;
          await writeFile(full, data);
          return staged;
        });
      await expect(host.exportSourceZip(req)).rejects.toThrow(/changed during ZIP export/);
      for (const phase of ["write", "sync", "close", "rename"] as const) {
        faults.zip = phase;
        await expect(host.exportSourceZip(req)).rejects.toThrow(`injected ZIP ${phase} error`);
        expect(await readdir(tmpRoot)).toEqual(["archive"]);
      }
      faults.zip = undefined;
      expect(() => buildDeterministicZip(new Array(65_536))).toThrow(/65,535/);

      if (process.platform !== "win32") {
        const output = path.join(tmpRoot, "output");
        const outside = path.join(tmpRoot, "outside");
        await mkdir(output);
        await mkdir(outside);
        vi.spyOn(LocalCasStore.prototype, "createIsolatedStagingFromSourceRev")
          .mockImplementationOnce(async function (this: LocalCasStore, ...args) {
            const staged = await originalStage.apply(this, args);
            await rename(output, path.join(tmpRoot, "old-output"));
            await symlink(outside, output);
            return staged;
          });
        await expect(host.exportSourceZip({ ...req, outZipPath: path.join(output, "source.zip") }))
          .rejects.toThrow(/symlink/i);
        expect(await readdir(outside)).toEqual([]);
      }
    } finally {
      await host.closeProject();
    }
  });

  it("does not populate a damaged clone source or mix destination residual files into its baseline", async () => {
    const host = new StudioHost({ playtest: makePassingPlaytest() });
    const source = path.join(tmpRoot, "source");
    const meta = path.join(source, ".pressmake");
    const target = path.join(tmpRoot, "target");
    const req = { sourceWorkspaceDir: source, targetDir: target, newName: "Clone" };
    await mkdir(meta, { recursive: true });
    await writeFile(path.join(meta, "project.json"), JSON.stringify({ projectId: "source", engineId: "phaser-2d" }));
    await expect(host.duplicateProject(req)).rejects.toThrow();
    expect(await readdir(meta)).toEqual(["project.json"]);
    await writeFile(path.join(meta, "project.json"), JSON.stringify({
      projectId: "source", engineId: "phaser-2d", name: "Source", createdAt: new Date().toISOString(),
      servingProfile: "standard-static", skeletonId: "sunlit-cove",
    }));
    await mkdir(path.join(meta, "cas"));
    await expect(host.duplicateProject(req)).rejects.toThrow(/ledger.sqlite/);
    expect((await readdir(meta)).sort()).toEqual(["cas", "project.json"]);
    await writeFile(path.join(meta, "ledger.sqlite"), "");
    await expect(host.duplicateProject(req)).rejects.toThrow(/ledger.sqlite is empty/);
    expect((await readFile(path.join(meta, "ledger.sqlite"))).length).toBe(0);
    await rm(source, { recursive: true });
    try {
      await host.createProject({ targetDir: source, name: "Source", autoBootstrapV1: false });
      await mkdir(target);
      await writeFile(path.join(target, ".DS_Store"), "external");
      await expect(host.duplicateProject(req)).rejects.toThrow(/not empty/);
      expect(await readdir(target)).toEqual([".DS_Store"]);
      expect(await readFile(path.join(target, ".DS_Store"), "utf8")).toBe("external");

      await rm(path.join(target, ".DS_Store"));
      const both = await Promise.allSettled([host.duplicateProject(req), host.duplicateProject(req)]);
      expect(both.map((result) => result.status)).toEqual(["fulfilled", "rejected"]);
      const marker = JSON.parse(await readFile(path.join(target, ".pressmake", "project.json"), "utf8"));
      expect(marker.name).toBe("Clone");
    } finally {
      await host.closeProject();
    }
  });

  it.each(["replace", "insert", "missing-project"] as const)(
    "scopes Godot name changes to [application] and propagates I/O errors (%s)",
    async (variant) => {
      const source = path.join(tmpRoot, "godot-source");
      const meta = path.join(source, ".pressmake");
      const target = path.join(tmpRoot, "godot-clone");
      await mkdir(meta, { recursive: true });
      const other = "[other]\r\nconfig/name=\"leave this unchanged\"\r\n";
      const setting = 'config/name="original"\r\n';
      const config = other + "[application]\r\n" + (variant === "replace" ? setting : "") + "run/main_scene=\"res://main.tscn\"\r\n";
      if (variant !== "missing-project") await writeFile(path.join(source, "project.godot"), config);
      const project = {
        projectId: "godot-source", name: "Original", engineId: "godot-4", skeletonId: "lantern-hopper",
        servingProfile: "standard-static" as const, createdAt: new Date().toISOString(),
      };
      await writeFile(path.join(meta, "project.json"), JSON.stringify(project));
      const store = new LocalCasStore(path.join(meta, "cas"));
      await store.init();
      const sealed = await store.snapshotSource(source);
      const ledger = new LocalLedger(path.join(meta, "ledger.sqlite"));
      try {
        ledger.createProject(project);
        ledger.setProjectBaseline(project.projectId, sealed.sourceRev, makeInitialEmptySessionSnapshot());
      } finally {
        ledger.close();
      }
      const host = new StudioHost({ playtest: makePassingPlaytest() });
      const name = '$& "\\x"\n[injected]\t';
      const clone = host.duplicateProject({ sourceWorkspaceDir: source, targetDir: target, newName: name });
      if (variant === "missing-project") {
        await expect(clone).rejects.toThrow(/project.godot/);
        await expect(readdir(target)).rejects.toMatchObject({ code: "ENOENT" });
      } else {
        const result = await clone;
        const actual = await readFile(path.join(target, "project.godot"), "utf8");
        expect(actual).toBe(other + "[application]\r\nconfig/name=" + JSON.stringify(name.trim()) +
          "\r\nrun/main_scene=\"res://main.tscn\"\r\n");
        const cloneStore = new LocalCasStore(path.join(target, ".pressmake", "cas"));
        expect(await cloneStore.computeSourceDigest(target)).toBe(result.sourceRev);
        expect(result.sourceRev).not.toBe(sealed.sourceRev);
        expect(await readFile(path.join(source, "project.godot"), "utf8")).toBe(config);
      }
    },
  );

  it("supports blank projects across Phaser 2D, Three.js 3D, and Godot 4 with pre-v1 edits and zero preset gameplay", async () => {
    const host = new StudioHost({ playtest: makePassingPlaytest() });
    try {
      for (const engineId of ["phaser-2d", "three-3d", "godot-4"] as const) {
        const ws = path.join(tmpRoot, `blank-${engineId}`);
        const snap = await host.createProject({
          targetDir: ws,
          name: `Blank ${engineId}`,
          engineId,
          skeletonId: "blank",
          autoBootstrapV1: true,
        });
        expect(snap.project.engineId).toBe(engineId);
        expect(snap.project.skeletonId).toBe("blank");
        expect(snap.pointers.previewRev).toBeNull();
        if (engineId === "three-3d") {
          expect(snap.config?.specs).toEqual([expect.objectContaining({
            key: "reducedMotion", type: "boolean", defaultValue: false, category: "accessibility",
          })]);
          expect(snap.config?.values).toEqual({ reducedMotion: false });
        } else {
          expect(snap.config?.specs).toEqual([]);
          expect(snap.config?.values).toEqual({});
        }
        expect(snap.assetsManifest?.slots).toEqual([]);
        expect(snap.constraints?.lockedRules).toEqual([]);
        expect(snap.constraints?.gameTitle).toBe(`Blank ${engineId}`);

        const files = await host.listWorkspaceFiles({
          projectId: snap.project.projectId,
          projectSessionId: snap.projectSessionId,
        });
        expect(files.some((f) => f.path === "src/config.json")).toBe(true);
        expect(files.some((f) => f.path.includes("hero-boat") || f.path.includes("hero-glider") || f.path.includes("hero-lantern"))).toBe(false);

        if (engineId !== "godot-4") {
          const mainFile = await host.readWorkspaceFile({
            projectId: snap.project.projectId,
            projectSessionId: snap.projectSessionId,
            relPath: "src/main.ts",
          });
          const committed = await host.submitManualFileEdit({
            projectId: snap.project.projectId,
            projectSessionId: snap.projectSessionId,
            expectedRevision: 0,
            expectedCasVersion: snap.pointers.casVersion,
            edits: [
              {
                path: "src/main.ts",
                content: `${mainFile.content}\nexport const BLANK_CUSTOM_MARKER = "${engineId}";\n`,
                expectedSha256Hex: mainFile.sha256Hex,
              },
            ],
          });
          expect(committed.committed).toBe(true);
          expect(committed.revision?.revision).toBe(1);
        }

        const outZip = path.join(tmpRoot, `blank-${engineId}-source.zip`);
        const zipRes = await host.exportSourceZip({
          projectId: snap.project.projectId,
          projectSessionId: snap.projectSessionId,
          outZipPath: outZip,
        });
        expect(zipRes.fileCount).toBeGreaterThanOrEqual(6);
      }
    } finally {
      await host.closeProject();
    }
  }, 45_000);

  it("reports WAV durationSec on media preview and exposes pageErrors/gateReasons on candidate playtest", async () => {
    const basePlaytest = makePassingPlaytest();
    const failingPlaytest: PlaytestExecutor = {
      suiteVersion: basePlaytest.suiteVersion,
      async run(params) {
        const base = await basePlaytest.run(params);
        return {
          ...base,
          pageErrors: ['Invalid phase "ready"'],
          promotable: false,
        };
      },
    };
    const host = new StudioHost({ playtest: failingPlaytest });
    try {
      const ws = path.join(tmpRoot, "diag-wav");
      const snap = await host.createProject({ targetDir: ws, name: "DiagWav", autoBootstrapV1: false });
      const wav = Buffer.alloc(44 + 8820 * 2);
      wav.write("RIFF", 0);
      wav.writeUInt32LE(wav.length - 8, 4);
      wav.write("WAVEfmt ", 8);
      wav.writeUInt32LE(16, 16);
      wav.writeUInt16LE(1, 20);
      wav.writeUInt16LE(1, 22);
      wav.writeUInt32LE(44100, 24);
      wav.writeUInt32LE(88200, 28);
      wav.writeUInt16LE(2, 32);
      wav.writeUInt16LE(16, 34);
      wav.write("data", 36);
      wav.writeUInt32LE(8820 * 2, 40);
      await writeFile(path.join(ws, "assets", "short-hit.wav"), wav);

      const preview = await host.readWorkspaceMediaAsset({
        projectId: snap.project.projectId,
        projectSessionId: snap.projectSessionId,
        relPath: "assets/short-hit.wav",
      });
      expect(preview.kind).toBe("audio");
      expect(preview.durationSec).toBeCloseTo(0.2, 2);

      const pt = await host.playtestCandidateWorkspace({ candidateWorkspaceDir: ws });
      expect(pt.ok).toBe(true);
      expect(pt.promotable).toBe(false);
      expect(pt.pageErrors).toContain('Invalid phase "ready"');
      expect((pt.gateReasons ?? []).length).toBeGreaterThan(0);
      expect(pt.summary).toContain('Invalid phase "ready"');
    } finally {
      await host.closeProject();
    }
  }, 30_000);
});
