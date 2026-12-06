import { access, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { deflateSync } from "node:zlib";
import { afterEach, describe, expect, it } from "vitest";
import { LocalCasStore, MediaJobJournal, type PlaytestExecutor } from "@pressmake/core";
import { PersistedEditableDocumentSchema, PlaytestEvidenceSchema } from "@pressmake/protocol";
import { sha256Hex } from "@pressmake/protocol/node";
import { StudioHost } from "../host.js";
import { createDeterministicStudioSession } from "../project-lifecycle.js";
import { CreatorSession } from "./creator-session.js";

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

  it(
    "P1-4: preserves existing editable-document.json entities (including world-art-recipe) and artRecipeId when tune_apply or checkpoint runs with empty in-memory entities",
    async () => {
      const root = await mkdtemp(path.join(os.tmpdir(), "pm-host-p1-4-entities-"));
      tempDirs.push(root);
      const projectDir = path.join(root, "entity-preserve");
      const host = new StudioHost({
        playtest: makePassingPlaytest(),
        codingSessionFactory: ({ initialSnapshot }) => {
          const base = createDeterministicStudioSession(initialSnapshot);
          return {
            ...base,
            async run(req) {
              await writeFile(path.join(req.workspaceDir, "src", "editable-document.json"),
                JSON.stringify({ schemaVersion: 1, entities: [], entityPatchOverlay: {} }));
              return base.run(req);
            },
          };
        },
      });

      try {
        const created = await host.createProject({
          targetDir: projectDir,
          name: "Entity Preserve Arena",
          engineId: "phaser-2d",
          skeletonId: "sunlit-cove",
          autoBootstrapV1: false,
        });
        const projectId = created.project.projectId;
        const v1 = await host.ensureV1Bootstrapped({ projectId });
        expect(v1?.committed).toBe(true);

        // 1. Seed revision v2 with declared entities (including `world-art-recipe`) and `artRecipeId`
        const snap1 = await host.getCreatorSessionState({ projectId });
        const synced = await host.getCreatorSessionState({
          projectId,
          projectSessionEpoch: snap1.projectSessionEpoch,
          syncEntities: [
            {
              objectId: "world-art-recipe",
              sceneId: "cove-main",
              label: "World Art Recipe",
              kind: "world",
              props: { recipeId: "candy-party-arena", bloomStrength: 0.45 },
            },
            {
              objectId: "hero-brawler",
              sceneId: "cove-main",
              label: "Hero Brawler",
              kind: "player",
              props: { scale: 1.15 },
            },
          ],
        });
        expect(synced.documentView.entities.map((e) => e.entityId)).toEqual(["world-art-recipe", "hero-brawler"]);

        const setArtRecipe = await host.dispatchEditCommand({
          projectId,
          command: {
            operationId: "p1-4-set-art-recipe",
            projectSessionEpoch: synced.projectSessionEpoch,
            expectedDocumentRevision: synced.documentRevision,
            target: { kind: "param", key: "artRecipeId" },
            patch: { artRecipeId: "kinetic-arcade-coastal" },
            applyPolicy: "live",
            source: "inspector",
          },
        });
        expect(setArtRecipe.result.status).toBe("accepted");

        const v2 = await host.createCreatorCheckpoint({
          projectId,
          promoteToRevision: true,
          label: "Seed declared entities + artRecipeId",
        });
        expect(v2.ok).toBe(true);
        expect(v2.committedRevision).toBe(2);

        // Verify v2 editable-document.json persisted both entities and artRecipeId
        const v2DocRaw = await readFile(path.join(projectDir, "src", "editable-document.json"), "utf8");
        const v2Doc = PersistedEditableDocumentSchema.parse(JSON.parse(v2DocRaw));
        expect(v2Doc.artRecipeId).toBe("kinetic-arcade-coastal");
        expect(v2Doc.entities.map((e) => e.entityId)).toEqual(["world-art-recipe", "hero-brawler"]);

        // 2. Simulate a persisted session journal with empty `entities: []` (pre-handshake state) ->
        //    reopening CreatorSession MUST restore declared entities from editable-document.json!
        await host.closeProject();
        const journalPath = path.join(projectDir, ".pressmake", "creator-session", "journal.json");
        const journalJson = JSON.parse(await readFile(journalPath, "utf8")) as {
          documentView: { entities: unknown[]; artRecipeId?: string };
        };
        journalJson.documentView.entities = [];
        delete journalJson.documentView.artRecipeId;
        await writeFile(journalPath, `${JSON.stringify(journalJson, null, 2)}\n`, "utf8");

        await host.openProject({ projectDir, autoBootstrapV1: false });
        const reopenedState = await host.getCreatorSessionState({ projectId });
        expect(reopenedState.documentView.entities.map((e) => e.entityId)).toEqual([
          "world-art-recipe",
          "hero-brawler",
        ]);
        expect(reopenedState.documentView.artRecipeId).toBe("kinetic-arcade-coastal");

        // 3. Even if active in-memory session has `entities: []` (e.g. before stage syncRuntimeEntities)
        //    during a pure tuning save (draft checkpoint AND promoteToRevision / tune_apply),
        //    the saved editable-document.json MUST preserve existing entities and artRecipeId!
        const activeSession = (host as unknown as { activeCreatorSession: CreatorSession }).activeCreatorSession;
        const internalDocView = (activeSession as unknown as { documentView: { entities: unknown[]; artRecipeId?: string } }).documentView;
        internalDocView.entities = [];
        delete internalDocView.artRecipeId;

        const firstSpec = reopenedState.documentView.specs.find((s) => s.type === "number");
        expect(firstSpec).toBeDefined();
        const currentVal = Number(reopenedState.documentView.values[firstSpec!.key] ?? firstSpec!.defaultValue);
        const nextVal = firstSpec!.max !== undefined && currentVal + (firstSpec!.step ?? 1) > firstSpec!.max
          ? currentVal - (firstSpec!.step ?? 1)
          : currentVal + (firstSpec!.step ?? 1);

        const tweak = await host.dispatchEditCommand({
          projectId,
          command: {
            operationId: "p1-4-pure-tuning-tweak",
            projectSessionEpoch: reopenedState.projectSessionEpoch,
            expectedDocumentRevision: reopenedState.documentRevision,
            target: { kind: "param", key: firstSpec!.key },
            patch: { [firstSpec!.key]: nextVal },
            applyPolicy: "live",
            source: "inspector",
          },
        });
        expect(tweak.result.status).toBe("accepted");
        expect(tweak.snapshot.documentView.entities).toEqual([]);

        // Draft checkpoint preserves entities & artRecipeId in CAS source snapshot
        const draftChk = await host.createCreatorCheckpoint({
          projectId,
          promoteToRevision: false,
          label: "Draft pure tuning checkpoint",
        });
        expect(draftChk.ok).toBe(true);

        // Promote to revision (tune_apply) updates tuning AND keeps entities + world-art-recipe + artRecipeId!
        const v3 = await host.createCreatorCheckpoint({
          projectId,
          promoteToRevision: true,
          label: "Promote pure tuning save",
        });
        expect(v3.ok).toBe(true);
        expect(v3.committedRevision).toBe(3);

        const v3DocRaw = await readFile(path.join(projectDir, "src", "editable-document.json"), "utf8");
        const v3Doc = PersistedEditableDocumentSchema.parse(JSON.parse(v3DocRaw));
        expect(v3Doc.artRecipeId).toBe("kinetic-arcade-coastal");
        expect(v3Doc.entities.map((e) => e.entityId)).toEqual(["world-art-recipe", "hero-brawler"]);

        const v3Config = JSON.parse(await readFile(path.join(projectDir, "src", "config.json"), "utf8")) as {
          values: Record<string, number | boolean>;
        };
        expect(v3Config.values[firstSpec!.key]).toBe(nextVal);

        // A source edit can intentionally clear all entities. Subsequent saves must use that revision.
        const v3Project = await host.getProjectState();
        const v4 = await host.submitAgentTurn({
          projectId, projectSessionId: v3Project.projectSessionId, prompt: "Clear the editable entities",
          expectedRevision: 3, expectedCasVersion: v3Project.pointers.casVersion, maxAiRepairRounds: 0,
        });
        expect(v4.committed, v4.errorMessage).toBe(true);
        await host.closeProject();
        await host.openProject({ projectDir, autoBootstrapV1: false });
        const cleared = await host.getCreatorSessionState({ projectId });
        expect(cleared.documentView.entities).toEqual([]);
        const beforeProjection = await host.getCreatorSessionState({
          projectId, projectSessionEpoch: cleared.projectSessionEpoch, syncEntities: [],
        });
        expect(beforeProjection.documentView.entities).toEqual([]);
        const retuned = await host.dispatchEditCommand({
          projectId,
          command: {
            operationId: "tune-after-clearing-entities",
            projectSessionEpoch: cleared.projectSessionEpoch,
            expectedDocumentRevision: cleared.documentRevision,
            target: { kind: "param", key: firstSpec!.key },
            patch: { [firstSpec!.key]: currentVal },
            applyPolicy: "live",
            source: "inspector",
          },
        });
        expect(retuned.result.status).toBe("accepted");
        const clearedDraft = await host.createCreatorCheckpoint({ projectId, promoteToRevision: false });
        expect(clearedDraft).toMatchObject({ ok: true, checkpointId: expect.any(String) });
        const clearSession = (host as unknown as { activeCreatorSession: CreatorSession }).activeCreatorSession;
        const draftRecord = await clearSession.getCheckpointRecord(clearedDraft.checkpointId!);
        expect(draftRecord?.sourceRev).toBeDefined();
        const cas = new LocalCasStore(path.join(projectDir, ".pressmake", "cas"));
        const draftDoc = PersistedEditableDocumentSchema.parse(JSON.parse(
          (await cas.readSourceFile(draftRecord!.sourceRev!, "src/editable-document.json"))!,
        ));
        expect(draftDoc.entities).toEqual([]);
        expect(await host.createCreatorCheckpoint({ projectId, promoteToRevision: true })).toMatchObject({ ok: true });
        const clearedDoc = PersistedEditableDocumentSchema.parse(JSON.parse(
          await readFile(path.join(projectDir, "src", "editable-document.json"), "utf8"),
        ));
        expect(clearedDoc.entities).toEqual([]);
        expect(clearedDoc.entityPatchOverlay).toEqual({});
      } finally {
        await host.closeProject().catch(() => {});
      }
    },
    60_000,
  );

  it(
    "P2-1: uses injected global mediaJobsDbPath with strict projectId isolation without creating empty .pressmake/media-jobs.sqlite ghost files",
    async () => {
      const root = await mkdtemp(path.join(os.tmpdir(), "pm-host-p2-1-shared-db-"));
      tempDirs.push(root);
      const sharedDbPath = path.join(root, "user-data", "media-jobs.sqlite");
      const projectDir = path.join(root, "shared-db-project");
      const host = new StudioHost({ playtest: makePassingPlaytest(), mediaJobsDbPath: sharedDbPath });

      try {
        const created = await host.createProject({
          targetDir: projectDir,
          name: "Shared Media DB Project",
          engineId: "phaser-2d",
          skeletonId: "sunlit-cove",
          autoBootstrapV1: false,
        });
        const projectId = created.project.projectId;
        const v1 = await host.ensureV1Bootstrapped({ projectId });
        expect(v1?.committed).toBe(true);

        // 1. Project-local ghost `.pressmake/media-jobs.sqlite` MUST NOT exist!
        const localGhostDb = path.join(projectDir, ".pressmake", "media-jobs.sqlite");
        await expect(access(localGhostDb)).rejects.toMatchObject({ code: "ENOENT" });
        expect(host.getMediaJobJournal()?.dbPath).toBe(path.resolve(sharedDbPath));

        // 2. Desktop-side MediaJobJournal writes jobs into the shared DB for this project AND another project
        const stateV1 = await host.getCreatorSessionState({ projectId });
        const heroSlot = stateV1.documentView.assetSlots.find((s) => s.slotId === "hero-boat")!;
        const ownPng = makeSolidPng(32, 32, [35, 190, 95]);
        const ownPath = path.join(root, "desktop-own.png");
        await writeFile(ownPath, ownPng);
        const ownHash = sha256Hex(ownPng);

        const foreignPng = makeSolidPng(32, 32, [190, 35, 95]);
        const foreignPath = path.join(root, "desktop-foreign.png");
        await writeFile(foreignPath, foreignPng);
        const foreignHash = sha256Hex(foreignPng);

        const desktopJournal = new MediaJobJournal(sharedDbPath);
        let ownJobId = "";
        let foreignJobId = "";
        try {
          const ownClaim = desktopJournal.claimSubmission({
            projectId,
            kind: "image",
            providerId: "desktop-media",
            providerAccountId: "acct-global",
            model: "img-v1",
            idempotencyKey: "shared-own-job",
            requestFingerprint: sha256Hex("shared-own-fp"),
            collectionOptions: { outputPath: heroSlot.adoptedPath },
          });
          desktopJournal.recordCompleted(ownClaim.job.jobId, {
            contentHash: ownHash,
            mediaType: "image/png",
            localPath: ownPath,
            costUsd: 0.02,
          });
          ownJobId = ownClaim.job.jobId;

          const foreignClaim = desktopJournal.claimSubmission({
            projectId: "other-project-999",
            kind: "image",
            providerId: "desktop-media",
            providerAccountId: "acct-global",
            model: "img-v1",
            idempotencyKey: "shared-foreign-job",
            requestFingerprint: sha256Hex("shared-foreign-fp"),
            collectionOptions: { outputPath: heroSlot.adoptedPath },
          });
          desktopJournal.recordCompleted(foreignClaim.job.jobId, {
            contentHash: foreignHash,
            mediaType: "image/png",
            localPath: foreignPath,
            costUsd: 0.02,
          });
          foreignJobId = foreignClaim.job.jobId;
        } finally {
          desktopJournal.close();
        }

        // 3. Own project's job from shared global DB is verified & adoptable directly
        const adoptedOwn = await host.adoptVerifiedAssetToSession({
          projectId,
          slotId: "hero-boat",
          mediaJobId: ownJobId,
          label: "Adopt desktop media job from unified journal",
        });
        expect(adoptedOwn.result.status).toBe("accepted");
        expect(
          adoptedOwn.snapshot.documentView.assetSlots.find((s) => s.slotId === "hero-boat")?.adoptedHash,
        ).toBe(ownHash);

        // 4. Foreign project's job in the SAME shared DB MUST be rejected by projectId isolation!
        const rejectedForeign = await host.adoptVerifiedAssetToSession({
          projectId,
          slotId: "hero-boat",
          mediaJobId: foreignJobId,
        });
        expect(rejectedForeign.result.status).toBe("rejected");

        // Still zero ghost project-local DB
        await expect(access(localGhostDb)).rejects.toMatchObject({ code: "ENOENT" });
      } finally {
        await host.closeProject().catch(() => {});
      }
    },
    60_000,
  );
});
