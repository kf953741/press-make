import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { deflateSync } from "node:zlib";
import { afterEach, describe, expect, it } from "vitest";
import { LocalCasStore, type PlaytestExecutor } from "@pressmake/core";
import { PlaytestEvidenceSchema } from "@pressmake/protocol";
import { sha256Hex } from "@pressmake/protocol/node";
import { StudioHost } from "../host.js";

const tempDirs: string[] = [];

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});

function makeSolidPng(width: number, height: number, rgb: [number, number, number]): Buffer {
  const crc32 = (buf: Buffer): number => {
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
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(Buffer.concat([t, data])), 0);
    return Buffer.concat([len, t, data, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  const raw = Buffer.alloc((width * 4 + 1) * height);
  for (let y = 0; y < height; y++) {
    const row = y * (width * 4 + 1);
    raw[row] = 0;
    for (let x = 0; x < width; x++) {
      raw[row + 1 + x * 4] = rgb[0];
      raw[row + 1 + x * 4 + 1] = rgb[1];
      raw[row + 1 + x * 4 + 2] = rgb[2];
      raw[row + 1 + x * 4 + 3] = 255;
    }
  }
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", ihdr),
    chunk("IDAT", deflateSync(raw)),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

function makePassingPlaytest(): PlaytestExecutor {
  return {
    suiteVersion: "1.0.0",
    async run(params) {
      const frameDir = path.join(params.evidenceOutputDir, "frames");
      await mkdir(frameDir, { recursive: true });
      const frameFor = (id: string) => path.join(frameDir, `${id}.png`);
      await Promise.all(
        params.profile.viewports.map((vp) => writeFile(frameFor(vp.id), makeSolidPng(2, 2, [30, 120, 220]))),
      );
      return PlaytestEvidenceSchema.parse({
        evidenceId: `ev-${Math.random().toString(36).slice(2)}`,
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

describe("StudioHost Production Verified Asset Adoption -> CreatorSession -> CAS Promotion", () => {
  it(
    "injects production MediaJobJournal + intake verifier into CreatorSession, supports undo/redo and promoteToRevision CAS sealing, and keeps raw hash patches rejected",
    async () => {
      const root = await mkdtemp(path.join(os.tmpdir(), "pm-host-asset-adopt-"));
      tempDirs.push(root);
      const projectDir = path.join(root, "sunlit-cove");
      const host = new StudioHost({ playtest: makePassingPlaytest() });

      try {
        const created = await host.createProject({
          targetDir: projectDir,
          name: "Asset Adoption Studio",
          engineId: "phaser-2d",
          skeletonId: "sunlit-cove",
          autoBootstrapV1: false,
        });
        const projectId = created.project.projectId;
        const v1 = await host.ensureV1Bootstrapped({ projectId });
        expect(v1?.committed).toBe(true);
        expect(host.getMediaJobJournal()).not.toBeNull();

        const stateV1 = await host.getCreatorSessionState({ projectId });
        const heroSlotV1 = stateV1.documentView.assetSlots.find((s) => s.slotId === "hero-boat");
        expect(heroSlotV1).toBeDefined();

        // 1. Raw unverified dispatchEditCommand({ target: { kind: "asset_slot" } }) MUST still be rejected!
        const forgedPatch = await host.dispatchEditCommand({
          projectId,
          command: {
            operationId: "forged-raw-hash",
            projectSessionEpoch: stateV1.projectSessionEpoch,
            expectedDocumentRevision: stateV1.documentRevision,
            target: { kind: "asset_slot", slotId: "hero-boat" },
            patch: { adoptedHash: sha256Hex("fake-bytes"), adoptedPath: heroSlotV1!.adoptedPath },
            applyPolicy: "live",
            source: "inspector",
          },
        });
        expect(forgedPatch.result.status).toBe("rejected");
        expect(forgedPatch.result.rejectionCode).toBe("UNDECLARED_TARGET");

        // 2. First establish a real on-disk baseline for hero-boat via importAndAdoptLocalAsset (v2)
        //    so v2's hero-boat has real file bytes in CAS & canonicalWorkspaceDir (testing undo back to real file!).
        const boatBasePng = makeSolidPng(32, 32, [40, 140, 220]);
        const boatBasePath = path.join(root, "boat-base.png");
        await writeFile(boatBasePath, boatBasePng);
        const snap1 = await host.getProjectState();
        const v2 = await host.importAndAdoptLocalAsset({
          projectId,
          slotId: "hero-boat",
          sourceFilePath: boatBasePath,
          expectedRevision: snap1.pointers.previewRev!,
          expectedCasVersion: snap1.pointers.casVersion,
        });
        expect(v2.committed).toBe(true);
        expect(v2.revision?.revision).toBe(2);
        expect(v2.sessionAdoption?.result.status).toBe("accepted");
        expect(v2.sessionAdoption?.snapshot.canUndo).toBe(true);
        await host.closeProject();
        await host.openProject({ projectDir, autoBootstrapV1: false });

        const undoImport = await host.undoEditCommand({ projectId });
        expect(undoImport.result.status).toBe("accepted");
        expect(undoImport.snapshot.documentView.assetSlots.find((s) => s.slotId === "hero-boat"))
          .toMatchObject({ adoptedHash: heroSlotV1!.adoptedHash, adoptedPath: heroSlotV1!.adoptedPath });
        expect((await host.redoEditCommand({ projectId })).result.status).toBe("accepted");

        const stateV2 = await host.getCreatorSessionState({ projectId });
        const heroSlotV2 = stateV2.documentView.assetSlots.find((s) => s.slotId === "hero-boat")!;
        expect(heroSlotV2.adoptedHash).toBe(sha256Hex(boatBasePng));
        await expect(host.adoptVerifiedAssetToSession({ projectId, slotId: "hero-boat", sourceFilePath: boatBasePath,
          adoptedPath: "src/main.ts" })).rejects.toThrow(/assets\//);
        const invalidPngPath = path.join(root, "invalid.png");
        await writeFile(invalidPngPath, "not an image");
        await expect(host.adoptVerifiedAssetToSession({ projectId, slotId: "hero-boat", sourceFilePath: invalidPngPath })).rejects.toThrow();
        expect((await host.getCreatorSessionState({ projectId })).documentRevision).toBe(stateV2.documentRevision);

        // 3. Adopt a verified local replacement through StudioHost -> CreatorSession.dispatchVerifiedAssetAdoption!
        const boatRedPng = makeSolidPng(32, 32, [220, 60, 40]);
        const boatRedPath = path.join(root, "boat-red.png");
        await writeFile(boatRedPath, boatRedPng);
        const boatRedHash = sha256Hex(boatRedPng);

        const adopted = await host.adoptVerifiedAssetToSession({
          projectId,
          slotId: "hero-boat",
          sourceFilePath: boatRedPath,
          label: "Swap hero boat to crimson hull",
        });
        expect(adopted.result.status).toBe("accepted");
        expect(adopted.contentHash).toBe(boatRedHash);
        expect(adopted.snapshot.undoCount).toBe(stateV2.undoCount + 1);
        expect(
          adopted.snapshot.documentView.assetSlots.find((s) => s.slotId === "hero-boat")?.adoptedHash,
        ).toBe(boatRedHash);

        // 4. Undo & Redo re-verify exact on-disk SHA-256 bytes for both v2 baseline and staged crimson asset!
        const undone = await host.undoEditCommand({ projectId });
        expect(undone.result.status).toBe("accepted");
        expect(
          undone.snapshot.documentView.assetSlots.find((s) => s.slotId === "hero-boat")?.adoptedHash,
        ).toBe(sha256Hex(boatBasePng));

        const redone = await host.redoEditCommand({ projectId });
        expect(redone.result.status).toBe("accepted");
        expect(
          redone.snapshot.documentView.assetSlots.find((s) => s.slotId === "hero-boat")?.adoptedHash,
        ).toBe(boatRedHash);

        // 5. Draft checkpoint seals staged asset bytes into CAS and passes verifyCheckpointAssetBindings
        const draftChk = await host.createCreatorCheckpoint({ projectId, label: "Crimson boat draft" });
        expect(draftChk.ok).toBe(true);

        // 6. Promote checkpoint to full CAS revision v3 (without dirtying canonicalWorkspaceDir!)
        const promoted = await host.createCreatorCheckpoint({
          projectId,
          promoteToRevision: true,
          label: "Promote crimson boat",
        });
        expect(promoted.ok).toBe(true);
        expect(promoted.committedRevision).toBe(3);
        expect(promoted.snapshot.canUndo).toBe(true);

        // 7. Also verify MediaJobJournal-backed verified adoption path (completed vs uncompleted job!)
        const journal = host.getMediaJobJournal()!;
        const boatGoldPng = makeSolidPng(32, 32, [240, 200, 30]);
        const boatGoldPath = path.join(root, "boat-gold.png");
        await writeFile(boatGoldPath, boatGoldPng);
        const boatGoldHash = sha256Hex(boatGoldPng);

        const unclaimedJob = journal.claimSubmission({
          projectId,
          kind: "image",
          providerId: "test-media",
          providerAccountId: "acct-1",
          model: "test-img-v1",
          idempotencyKey: "job-incomplete",
          requestFingerprint: sha256Hex("req-incomplete"),
          collectionOptions: { outputPath: heroSlotV2.adoptedPath },
        });
        const incompleteRes = await host.adoptVerifiedAssetToSession({
          projectId,
          slotId: "hero-boat",
          mediaJobId: unclaimedJob.job.jobId,
        });
        expect(incompleteRes.result.status).toBe("rejected");

        const completedClaim = journal.claimSubmission({
          projectId,
          kind: "image",
          providerId: "test-media",
          providerAccountId: "acct-1",
          model: "test-img-v1",
          idempotencyKey: "job-gold-hull",
          requestFingerprint: sha256Hex("req-gold-hull"),
          collectionOptions: { outputPath: heroSlotV2.adoptedPath },
        });
        journal.recordCompleted(completedClaim.job.jobId, {
          contentHash: boatGoldHash,
          mediaType: "image/png",
          localPath: boatGoldPath,
          costUsd: 0.04,
        });
        const adoptedFromJournal = await host.adoptVerifiedAssetToSession({
          projectId,
          slotId: "hero-boat",
          mediaJobId: completedClaim.job.jobId,
          label: "Adopt golden hull from MediaJobJournal",
        });
        expect(adoptedFromJournal.result.status).toBe("accepted");
        expect(
          adoptedFromJournal.snapshot.documentView.assetSlots.find((s) => s.slotId === "hero-boat")?.adoptedHash,
        ).toBe(boatGoldHash);

        const promotedV4 = await host.createCreatorCheckpoint({
          projectId,
          promoteToRevision: true,
          label: "Promote golden hull",
        });
        expect(promotedV4.ok).toBe(true);
        expect(promotedV4.committedRevision).toBe(4);

        // 8. Undeclared slot adoption fails cleanly without corrupting session or workspace
        const undeclared = await host.adoptVerifiedAssetToSession({
          projectId,
          slotId: "non-existent-slot",
          sourceFilePath: boatRedPath,
        });
        expect(undeclared.result.status).toBe("rejected");
        expect(undeclared.result.rejectionCode).toBe("UNDECLARED_TARGET");

        // 9. Close & reopen: verify CAS source snapshot, assets.manifest.json, editable-document.json, and workspace bytes match v4!
        await host.closeProject();
        const reopened = await host.openProject({ projectDir, autoBootstrapV1: false });
        expect(reopened.pointers.previewRev).toBe(4);
        const manifestSlot = reopened.assetsManifest?.slots.find((s) => s.slotId === "hero-boat");
        expect(manifestSlot?.adoptedHash).toBe(boatGoldHash);
        const diskBytes = await readFile(path.join(projectDir, manifestSlot!.adoptedPath));
        expect(sha256Hex(diskBytes)).toBe(boatGoldHash);

        const cas = new LocalCasStore(path.join(projectDir, ".pressmake", "cas"));
        await cas.init();
        const v4Rev = reopened.revisions.find((r) => r.revision === 4)!;
        const v4Source = await cas.openSourceSnapshot(v4Rev.sourceRev);
        const casAssetEntry = v4Source.files.find((f) => f.path === manifestSlot!.adoptedPath);
        expect(casAssetEntry?.sha256Hex).toBe(boatGoldHash);

        const reopenedSession = await host.getCreatorSessionState({ projectId: reopened.project.projectId });
        expect(
          reopenedSession.documentView.assetSlots.find((s) => s.slotId === "hero-boat")?.adoptedHash,
        ).toBe(boatGoldHash);
      } finally {
        await host.closeProject().catch(() => {});
      }
    },
    60_000,
  );
});
