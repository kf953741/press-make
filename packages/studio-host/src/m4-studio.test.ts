import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { deflateSync } from "node:zlib";
import type { PlaytestEvidence } from "@pressmake/protocol";
import { buildMinimalValidGlb, type PlaytestExecutor } from "@pressmake/core";
import { StudioHost, extractZipEntries } from "./index.js";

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
          targetDir: path.join(projectDir, "nested-clone"),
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

      // Open cloned project cleanly to prove full lifecycle independence
      const openedClone = await host.openProject({ projectDir: cloneDir, autoBootstrapV1: false });
      expect(openedClone.project.projectId).toBe(dup.project.projectId);
      expect(openedClone.needsRepair).toBe(false);
    } finally {
      await host.closeProject();
    }
  }, 60_000);
});
