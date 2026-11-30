import { lstat, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  LocalCasStore,
  decodePngRgba,
  encodePngRgba,
  type PlaytestExecutor,
} from "@pressmake/core";
import {
  AssetsManifestSchema,
  MAX_PIXEL_ART_TARGET_DIMENSION,
  PlaytestEvidenceSchema,
} from "@pressmake/protocol";
import { sha256Hex } from "@pressmake/protocol/node";
import { StudioHost } from "./host.js";
import { ProcessWorkspaceImageRequestSchema } from "./rpc.js";

function makePassingPlaytest(): PlaytestExecutor {
  const png1x1 = encodePngRgba({ width: 1, height: 1, rgba: new Uint8Array([0, 120, 255, 255]) });
  return {
    suiteVersion: "1.0.0",
    async run(params) {
      const frameDir = path.join(params.evidenceOutputDir, "frames");
      await mkdir(frameDir, { recursive: true });
      const frameFor = (id: string) => path.join(frameDir, `${id}.png`);
      await Promise.all(params.profile.viewports.map((vp) => writeFile(frameFor(vp.id), png1x1)));
      return PlaytestEvidenceSchema.parse({
        evidenceId: `ev-m7-${Math.random().toString(36).slice(2)}`,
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
        durationMs: 15,
        createdAt: new Date().toISOString(),
      });
    },
  };
}

describe("@pressmake/studio-host M7 Asset Workshop", () => {
  const dirs: string[] = [];
  afterEach(async () => {
    for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true });
  });

  async function setup(host: StudioHost) {
    const root = await mkdtemp(path.join(os.tmpdir(), "pm-m7-host-"));
    dirs.push(root);
    const initial = await host.createProject({
      targetDir: path.join(root, "proj"),
      name: "M7 Workshop Studio",
      engineId: "phaser-2d",
      skeletonId: "sunlit-cove",
      autoBootstrapV1: false,
    });
    const scope = { projectId: initial.project.projectId, projectSessionId: initial.projectSessionId };
    expect(await host.ensureV1Bootstrapped(scope)).toMatchObject({ committed: true });
    const snap = await host.getProjectState();
    expect(snap.pointers.previewRev).toBe(1);
    return { snap, scope, base: { ...scope, expectedRevision: 1, expectedCasVersion: snap.pointers.casVersion } };
  }

  it("inspects pixel art read-only, commits processed sprites with synced assets.manifest.json, and previews/adopts procedural WAV SFX", async () => {
    const host = new StudioHost({ playtest: makePassingPlaytest() });

    try {
      const { snap, scope } = await setup(host);
      const slot = snap.assetsManifest?.slots.find((s) => s.adoptedPath.endsWith(".png"));
      expect(slot).toBeDefined();

      // 1. Read-only pixel-art inspection does NOT increment revision
      const checkBefore = await host.checkWorkspacePixelArt({
        ...scope,
        relPath: slot!.adoptedPath,
        expectedWidth: 300,
        expectedHeight: 301,
      });
      expect(checkBefore.width).toBeGreaterThan(0);
      expect(checkBefore.passed).toBe(false);
      expect(checkBefore.items).toContainEqual(expect.objectContaining({ id: "size", status: "fail", expected: "300×301" }));
      const afterCheck = await host.getProjectState();
      expect(afterCheck.pointers.previewRev).toBe(1);

      // 2. Verified image processing updates slot file AND syncs assets.manifest.json hash + dimensions
      const proc = await host.processWorkspaceImage({
        ...scope,
        op: "resize",
        inputPath: slot!.adoptedPath,
        width: 96,
        height: 96,
        interpolation: "nearest",
        expectedRevision: afterCheck.pointers.previewRev!,
        expectedCasVersion: afterCheck.pointers.casVersion,
      });
      expect(proc.committed).toBe(true);
      expect(proc.revision?.revision).toBe(2);

      const diskPng = await readFile(path.join(snap.workspaceDir, slot!.adoptedPath));
      const decoded = decodePngRgba(diskPng);
      expect(decoded.width).toBe(96);
      expect(decoded.height).toBe(96);
      const manifestRaw = JSON.parse(await readFile(path.join(snap.workspaceDir, "src/assets.manifest.json"), "utf8"));
      const manifest = AssetsManifestSchema.parse(manifestRaw);
      const updatedSlot = manifest.slots.find((s) => s.slotId === slot!.slotId)!;
      expect(updatedSlot.adoptedHash).toBe(sha256Hex(diskPng));
      expect(updatedSlot.expectedWidth).toBe(96);
      expect(updatedSlot.expectedHeight).toBe(96);

      // 3. Procedural audio preview (adoptIntoProject=false) -> ZERO disk writes or revision bump
      const previewAudio = await host.synthesizeProceduralAudio({
        ...scope,
        preset: "coin",
        durationSec: 0.2,
        frequencyHz: 520,
        seed: 7,
        adoptIntoProject: false,
      });
      expect(previewAudio.wavDataUrl.startsWith("data:audio/wav;base64,")).toBe(true);
      expect(previewAudio.committed).toBeUndefined();
      const afterPreview = await host.getProjectState();
      expect(afterPreview.pointers.previewRev).toBe(2);

      // 4. Procedural audio adopt (adoptIntoProject=true) -> writes .wav & commits v3
      const adoptedAudio = await host.synthesizeProceduralAudio({
        ...scope,
        preset: "jump",
        durationSec: 0.22,
        frequencyHz: 440,
        seed: 9,
        outputPath: "assets/audio/sfx_jump.wav",
        adoptIntoProject: true,
        expectedRevision: afterPreview.pointers.previewRev!,
        expectedCasVersion: afterPreview.pointers.casVersion,
      });
      expect(adoptedAudio.committed).toBe(true);
      expect(adoptedAudio.revision?.revision).toBe(3);
      const wavDisk = await readFile(path.join(snap.workspaceDir, "assets/audio/sfx_jump.wav"));
      expect(wavDisk.subarray(0, 4).toString("ascii")).toBe("RIFF");
      expect(wavDisk.subarray(8, 12).toString("ascii")).toBe("WAVE");
      expect(encodePngRgba(decoded).byteLength).toBeGreaterThan(32);

      const audioSlot = {
        slotId: "workshop-sfx", kind: "audio", label: "Workshop sound",
        adoptedHash: sha256Hex(wavDisk), adoptedPath: adoptedAudio.outputPath,
        provenance: { source: "procedural", license: "cc0-procedural" },
      };
      const beforeRegister = await host.getProjectState();
      const register = await host.submitManualFileEdit({
        ...scope,
        expectedRevision: 3,
        expectedCasVersion: beforeRegister.pointers.casVersion,
        edits: [{
          path: "src/assets.manifest.json",
          content: JSON.stringify({ ...manifest, slots: [...manifest.slots, audioSlot] }),
        }],
      });
      expect(register).toMatchObject({ committed: true, revision: { revision: 4 } });
      const beforeReplace = await host.getProjectState();
      const updatedAudio = await host.synthesizeProceduralAudio({
        ...scope, adoptIntoProject: true, preset: "coin", slotId: audioSlot.slotId,
        outputPath: "assets/audio/sfx_coin.wav", expectedRevision: 4,
        expectedCasVersion: beforeReplace.pointers.casVersion,
      });
      expect(updatedAudio).toMatchObject({ committed: true, revision: { revision: 5 } });
      const final = await host.getProjectState();
      const wav = await readFile(path.join(snap.workspaceDir, updatedAudio.outputPath!));
      expect(final.assetsManifest?.slots.find((s) => s.slotId === audioSlot.slotId)).toMatchObject({
        adoptedPath: updatedAudio.outputPath, adoptedHash: sha256Hex(wav),
        provenance: { source: "procedural", prompt: "preset:coin" },
      });
    } finally {
      await host.closeProject();
    }
  });

  it.each(["image", "audio"] as const)("preserves external edits and added files before and during %s turns", async (kind) => {
    const playtest = makePassingPlaytest();
    const pass = playtest.run.bind(playtest);
    const run = vi.spyOn(playtest, "run");
    const host = new StudioHost({ playtest });
    try {
      const { snap, base } = await setup(host);
      run.mockClear();
      const source = path.join(snap.workspaceDir, "src/main.ts");
      const original = await readFile(source, "utf8");
      const edited = `${original}\n// external editor output\n`;
      const added = path.join(snap.workspaceDir, "src/external-note.txt");
      const outputPath = kind === "image" ? "assets/workshop-output.png" : "assets/audio/workshop-output.wav";
      const output = path.join(snap.workspaceDir, outputPath);
      const execute = async () => kind === "image"
        ? host.processWorkspaceImage({ ...base, op: "trim", inputPath: "assets/hero-boat.png", outputPath })
        : (await host.synthesizeProceduralAudio({ ...base, preset: "coin", adoptIntoProject: true, outputPath })).turnResult;

      await writeFile(source, edited);
      await writeFile(added, "external file");
      const conflict = { committed: false, keptRevision: 1, errorCode: "MANUAL_EDIT_CONFLICT" };
      await expect(execute()).resolves.toMatchObject(conflict);
      expect(run).not.toHaveBeenCalled();
      expect(await readFile(source, "utf8")).toBe(edited);
      expect(await readFile(added, "utf8")).toBe("external file");
      await expect(lstat(output)).rejects.toMatchObject({ code: "ENOENT" });

      await writeFile(source, original);
      await rm(added);
      run.mockImplementationOnce(async (params) => {
        const evidence = await pass(params);
        await writeFile(added, "added during playtest");
        return evidence;
      });
      await expect(execute()).resolves.toMatchObject(conflict);
      expect(run).toHaveBeenCalledOnce();
      expect(await readFile(source, "utf8")).toBe(original);
      expect(await readFile(added, "utf8")).toBe("added during playtest");
      await expect(lstat(output)).rejects.toMatchObject({ code: "ENOENT" });
      expect((await host.getProjectState()).pointers).toMatchObject({ previewRev: 1, casVersion: base.expectedCasVersion });
    } finally {
      await host.closeProject();
    }
  });

  it("reports an audio commit awaiting disk sync and refuses to reconcile it on the next workshop write", async () => {
    const host = new StudioHost({ playtest: makePassingPlaytest() });
    try {
      const { snap, base, scope } = await setup(host);
      const restore = vi.spyOn(LocalCasStore.prototype, "restoreSource");
      let pending;
      try {
        restore.mockImplementationOnce(async (_rev, _target, opts) => {
          await opts?.beforeApply();
          throw new Error("injected failure during live workspace restore");
        });
        pending = await host.synthesizeProceduralAudio({ ...base, preset: "coin", adoptIntoProject: true });
      } finally {
        restore.mockRestore();
      }
      expect(pending).toMatchObject({ committed: true, workspaceSyncPending: true, revision: { revision: 2 } });
      const current = await host.getProjectState();
      expect(current.syncState.pendingSyncSourceRev).toBe(pending.revision?.sourceRev);
      expect(current.syncState.syncedCasVersion).toBe(base.expectedCasVersion);
      const pendingOutput = path.join(snap.workspaceDir, pending.outputPath!);
      await expect(lstat(pendingOutput)).rejects.toMatchObject({ code: "ENOENT" });
      const external = path.join(snap.workspaceDir, "assets/external.txt");
      await writeFile(external, "preserve while sync is pending");
      const next = { ...scope, expectedRevision: 2, expectedCasVersion: current.pointers.casVersion };
      const rejected = { committed: false, errorCode: "MANUAL_EDIT_CONFLICT", errorMessage: expect.stringMatching(/synchronization is pending/) };
      await expect(host.processWorkspaceImage({ ...next, op: "trim", inputPath: "assets/hero-boat.png" }))
        .resolves.toMatchObject(rejected);
      const audio = await host.synthesizeProceduralAudio({ ...next, preset: "jump", adoptIntoProject: true });
      expect(audio.turnResult).toMatchObject(rejected);
      expect(await readFile(external, "utf8")).toBe("preserve while sync is pending");
      await expect(lstat(pendingOutput)).rejects.toMatchObject({ code: "ENOENT" });
      expect((await host.getProjectState()).pointers.casVersion).toBe(next.expectedCasVersion);

      const recovered = await host.openProject({ projectDir: snap.workspaceDir, autoBootstrapV1: false });
      expect(recovered.syncState).toMatchObject({ pendingSyncSourceRev: null, syncedCasVersion: next.expectedCasVersion });
      expect(recovered.workspaceBackupDir).toMatch(/^\.pressmake\/restore-[^/]+\/backup$/);
      expect(await readFile(path.join(snap.workspaceDir, recovered.workspaceBackupDir!, "assets/external.txt"), "utf8"))
        .toBe("preserve while sync is pending");
      expect((await lstat(pendingOutput)).isFile()).toBe(true);
    } finally {
      await host.closeProject();
    }
  });

  it("reconciles every grid frame that overwrites a registered slot by file identity", async () => {
    const host = new StudioHost({ playtest: makePassingPlaytest() });
    try {
      const { snap, scope, base } = await setup(host);
      const grid = { op: "grid_split" as const, outputDir: "assets/frames", prefix: "boat", cols: 2, rows: 1 };
      const split = await host.processWorkspaceImage({ ...base, ...grid, inputPath: "assets/hero-boat.png" });
      const framePaths = ["assets/frames/boat_00.png", "assets/frames/boat_01.png"];
      expect(split).toMatchObject({ committed: true, processResult: { frames: framePaths } });
      const slots = await Promise.all(framePaths.map(async (adoptedPath, n) => ({
        slotId: `boat-frame-${n}`, kind: "sprite", label: `Frame ${n}`, adoptedPath,
        adoptedHash: sha256Hex(await readFile(path.join(snap.workspaceDir, adoptedPath))),
        expectedWidth: 32, expectedHeight: 64, provenance: { source: "procedural", license: "MIT" },
      })));
      const splitSnap = await host.getProjectState();
      const register = await host.submitManualFileEdit({
        ...scope, expectedRevision: 2, expectedCasVersion: splitSnap.pointers.casVersion,
        edits: [{
          path: "src/assets.manifest.json",
          content: JSON.stringify({ schemaVersion: 1, slots: [...snap.assetsManifest!.slots, ...slots] }),
        }],
      });
      expect(register).toMatchObject({ committed: true });
      const registered = await host.getProjectState();
      const caseInsensitive = await lstat(path.join(snap.workspaceDir, framePaths[0]!.toUpperCase())).then(
        () => true,
        (err: NodeJS.ErrnoException) => { if (err.code === "ENOENT") return false; throw err; },
      );
      const target = caseInsensitive ? { outputDir: grid.outputDir.toUpperCase(), prefix: grid.prefix.toUpperCase() } : {};
      const overwritten = await host.processWorkspaceImage({
        ...scope, expectedRevision: 3, expectedCasVersion: registered.pointers.casVersion,
        ...grid, ...target, inputPath: "assets/title-backdrop.png",
      });
      const outputPaths = framePaths.map((rel) => caseInsensitive ? rel.replace(/\.png$/, "").toUpperCase() + ".png" : rel);
      expect(overwritten).toMatchObject({ committed: true, processResult: { frames: outputPaths, frameWidth: 64, frameHeight: 72 } });
      const final = await host.getProjectState();
      for (const old of slots) {
        const bytes = await readFile(path.join(final.workspaceDir, old.adoptedPath));
        expect(sha256Hex(bytes)).not.toBe(old.adoptedHash);
        expect(final.assetsManifest?.slots.find((s) => s.slotId === old.slotId)).toMatchObject({
          adoptedHash: sha256Hex(bytes), adoptedPath: old.adoptedPath, expectedWidth: 64, expectedHeight: 72,
        });
      }
    } finally {
      await host.closeProject();
    }
  });

  it("rejects untracked paths, out-of-range dimensions, and invalid audio concurrency or slot references", async () => {
    const host = new StudioHost({ playtest: makePassingPlaytest() });
    try {
      const { snap, base, scope } = await setup(host);
      const image = { ...base, inputPath: "assets/hero-boat.png" };
      await expect(host.processWorkspaceImage({ ...image, op: "trim", outputPath: "dist/workshop.png" }))
        .rejects.toThrow(/Ignored path.*tracked source/);
      await expect(host.processWorkspaceImage({ ...image, op: "grid_split", outputDir: "OUT", cols: 2 }))
        .rejects.toThrow(/Ignored path.*tracked source/);
      const max = MAX_PIXEL_ART_TARGET_DIMENSION;
      expect(ProcessWorkspaceImageRequestSchema.safeParse({ ...image, op: "fix_pixel_art", targetWidth: max }).success).toBe(true);
      await expect(host.processWorkspaceImage({ ...image, op: "fix_pixel_art", targetWidth: max + 1 }))
        .rejects.toThrow(/512/);

      const request = { ...base, preset: "coin" as const, adoptIntoProject: true };
      await expect(host.synthesizeProceduralAudio({ ...request, outputPath: "build/no.wav" }))
        .rejects.toThrow(/Ignored path.*tracked source/);
      await expect(host.synthesizeProceduralAudio({ ...scope, preset: "coin", adoptIntoProject: true }))
        .rejects.toThrow(/expectedRevision[\s\S]*expectedCasVersion/);
      await expect(host.synthesizeProceduralAudio({ ...request, expectedRevision: 0 }))
        .rejects.toThrow(/Stale revision/);
      await expect(host.synthesizeProceduralAudio({ ...request, expectedCasVersion: base.expectedCasVersion + 1 }))
        .rejects.toThrow(/Stale CAS version/);
      for (const slotId of ["missing-slot", "hero-boat"]) {
        await expect(host.synthesizeProceduralAudio({ ...request, slotId })).resolves.toMatchObject({
          committed: false, errorMessage: expect.stringMatching(/existing audio slot/),
        });
      }
      await expect(lstat(path.join(snap.workspaceDir, "assets/audio/sfx-coin.wav"))).rejects.toMatchObject({ code: "ENOENT" });
      expect((await host.getProjectState()).pointers).toMatchObject({ previewRev: 1, casVersion: base.expectedCasVersion });
    } finally {
      await host.closeProject();
    }
  });
});
