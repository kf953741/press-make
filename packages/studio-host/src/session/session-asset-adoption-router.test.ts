import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { deflateSync } from "node:zlib";
import { afterEach, describe, expect, it } from "vitest";
import { AssetAdoptionError, LedgerConflictError, MAX_IMAGE_BYTES, type PlaytestExecutor } from "@pressmake/core";
import { PlaytestEvidenceSchema } from "@pressmake/protocol";
import { sha256Hex } from "@pressmake/protocol/node";
import { StudioHost } from "../host.js";
import {
  adoptAndPromoteViaCreatorSessionOp,
  validateRasterSlotCandidateBytes,
} from "./session-asset-adoption-router.js";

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
      const { mkdir } = await import("node:fs/promises");
      await mkdir(frameDir, { recursive: true });
      const frameFor = (id: string) => path.join(frameDir, `${id}.png`);
      await Promise.all(
        params.profile.viewports.map((vp) => writeFile(frameFor(vp.id), makeSolidPng(2, 2, [40, 180, 240]))),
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
        durationMs: 10,
        createdAt: new Date().toISOString(),
      });
    },
  };
}

describe("Wave 2A-1 Session Asset Adoption Router — Deterministic Preview / Save / Undo / Guard Loop", () => {
  it("rejects corrupted images, SVG/script disguises, polyglot trailing bytes, oversized files, aspect mismatches, and non-raster slots", () => {
    const spriteSlot = { kind: "sprite" as const };
    const manifestSlot = {
      kind: "sprite" as const,
      expectedWidth: 64,
      expectedHeight: 64,
      maxAspectDelta: 0.15,
    };

    // Valid 64x64 PNG succeeds
    const validPng = makeSolidPng(64, 64, [240, 80, 120]);
    const validRes = validateRasterSlotCandidateBytes({
      slotId: "hero-fox",
      declaredSlot: spriteSlot,
      manifestSlot,
      bytes: validPng,
    });
    expect(validRes.probed).toMatchObject({ mediaType: "image/png", width: 64, height: 64 });
    expect(validRes.contentHash).toBe(sha256Hex(validPng));

    // SVG / script disguise renamed as .png
    const svgPayload = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>', "utf8");
    expect(() =>
      validateRasterSlotCandidateBytes({ slotId: "hero-fox", declaredSlot: spriteSlot, manifestSlot, bytes: svgPayload }),
    ).toThrow(AssetAdoptionError);

    const htmlScriptPayload = Buffer.from("  <!DOCTYPE html><script>alert(1)</script>", "utf8");
    expect(() =>
      validateRasterSlotCandidateBytes({ slotId: "hero-fox", declaredSlot: spriteSlot, manifestSlot, bytes: htmlScriptPayload }),
    ).toThrow(/unsafe markup\/script/i);

    // Corrupted binary bytes
    expect(() =>
      validateRasterSlotCandidateBytes({
        slotId: "hero-fox",
        declaredSlot: spriteSlot,
        manifestSlot,
        bytes: Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00]),
      }),
    ).toThrow(AssetAdoptionError);

    // PNG with trailing script bytes after IEND (stillOnly rejects polyglots)
    const polyglotPng = Buffer.concat([validPng, Buffer.from("<script>alert(1)</script>", "utf8")]);
    expect(() =>
      validateRasterSlotCandidateBytes({ slotId: "hero-fox", declaredSlot: spriteSlot, manifestSlot, bytes: polyglotPng }),
    ).toThrow(AssetAdoptionError);

    // Oversized buffer (> 16 MiB)
    const oversized = Buffer.alloc(MAX_IMAGE_BYTES + 1, 0);
    expect(() =>
      validateRasterSlotCandidateBytes({ slotId: "hero-fox", declaredSlot: spriteSlot, manifestSlot, bytes: oversized }),
    ).toThrow(/limit/i);

    // Aspect ratio mismatch (128x32 = 4:1 vs 1:1 with maxAspectDelta 0.15)
    const wrongAspect = makeSolidPng(128, 32, [100, 200, 255]);
    expect(() =>
      validateRasterSlotCandidateBytes({ slotId: "hero-fox", declaredSlot: spriteSlot, manifestSlot, bytes: wrongAspect }),
    ).toThrow(/aspect ratio/i);

    // Non-raster slots (model3d / audio)
    expect(() =>
      validateRasterSlotCandidateBytes({ slotId: "hero-mech", declaredSlot: { kind: "model3d" }, bytes: validPng }),
    ).toThrow(/3D model slot/i);
    expect(() =>
      validateRasterSlotCandidateBytes({ slotId: "bgm-main", declaredSlot: { kind: "audio" }, bytes: validPng }),
    ).toThrow(/non-visual/i);
  });

  it(
    "completes neon-survivor hero-drone preview -> undo (exact bytes/hash) -> preview -> save v2 -> close/reopen -> undo/promote v3 (exact v1 bytes/hash) and blocks bad files & stale CAS",
    async () => {
      const root = await mkdtemp(path.join(os.tmpdir(), "pm-slot-adopt-neon-"));
      tempDirs.push(root);
      const projectDir = path.join(root, "neon-survivor-proj");
      const host = new StudioHost({ playtest: makePassingPlaytest() });

      try {
        const created = await host.createProject({
          targetDir: projectDir,
          name: "Neon Survivor Craft",
          engineId: "phaser-2d",
          skeletonId: "pixel-dash",
          autoBootstrapV1: false,
        });
        const projectId = created.project.projectId;
        const v1 = await host.ensureV1Bootstrapped({ projectId });
        expect(v1?.committed).toBe(true);

        const snapV1 = await host.getProjectState();
        const sessionV1 = await host.getCreatorSessionState({ projectId });
        const origSlot = snapV1.assetsManifest?.slots.find((s) => s.slotId === "hero-fox");
        expect(origSlot).toBeDefined();
        const origFilePath = path.join(projectDir, origSlot!.adoptedPath);
        const origBytes = await readFile(origFilePath);
        const origHash = sha256Hex(origBytes);
        expect(origHash).toBe(origSlot!.adoptedHash);

        // 1. Invalid inputs MUST fail without advancing revision or mutating disk bytes!
        const svgFakePath = path.join(root, "disguised-svg.png");
        await writeFile(svgFakePath, '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>');
        await expect(
          host.importAndAdoptLocalAsset({
            projectId,
            projectSessionId: snapV1.projectSessionId,
            slotId: "hero-fox",
            sourceFilePath: svgFakePath,
            expectedRevision: 1,
            expectedCasVersion: snapV1.pointers.casVersion,
            promoteToRevision: false,
          }),
        ).rejects.toThrow();

        const wrongAspectPath = path.join(root, "too-wide.png");
        await writeFile(wrongAspectPath, makeSolidPng(128, 32, [255, 60, 60]));
        await expect(
          host.importAndAdoptLocalAsset({
            projectId,
            projectSessionId: snapV1.projectSessionId,
            slotId: "hero-fox",
            sourceFilePath: wrongAspectPath,
            expectedRevision: 1,
            expectedCasVersion: snapV1.pointers.casVersion,
            promoteToRevision: false,
          }),
        ).rejects.toThrow(/aspect ratio/i);

        // Stale CAS version guard
        const goodDronePng = makeSolidPng(64, 64, [245, 70, 150]);
        const goodDroneHash = sha256Hex(goodDronePng);
        const goodDronePath = path.join(root, "hero-drone-crimson.png");
        await writeFile(goodDronePath, goodDronePng);
        await expect(
          host.importAndAdoptLocalAsset({
            projectId,
            projectSessionId: snapV1.projectSessionId,
            slotId: "hero-fox",
            sourceFilePath: goodDronePath,
            expectedRevision: 1,
            expectedCasVersion: snapV1.pointers.casVersion + 99,
            promoteToRevision: false,
          }),
        ).rejects.toThrow(LedgerConflictError);

        expect((await host.getProjectState()).pointers.previewRev).toBe(1);
        expect((await host.getCreatorSessionState({ projectId })).documentRevision).toBe(sessionV1.documentRevision);
        expect(Buffer.compare(await readFile(origFilePath), origBytes)).toBe(0);

        // 2. Local image preview (promoteToRevision: false) -> verified CreatorSession state + previewDataUrl, disk untouched!
        const previewRes = await host.importAndAdoptLocalAsset({
          projectId,
          projectSessionId: snapV1.projectSessionId,
          slotId: "hero-fox",
          sourceFilePath: goodDronePath,
          expectedRevision: 1,
          expectedCasVersion: snapV1.pointers.casVersion,
          promoteToRevision: false,
        });
        expect(previewRes.committed).toBe(false);
        expect(previewRes.keptRevision).toBe(1);
        expect(previewRes.sessionAdoption?.result.status).toBe("accepted");
        expect(previewRes.sessionAdoption?.contentHash).toBe(goodDroneHash);
        expect(previewRes.sessionAdoption?.mediaType).toBe("image/png");
        expect(previewRes.sessionAdoption?.width).toBe(64);
        expect(previewRes.sessionAdoption?.height).toBe(64);
        expect(previewRes.sessionAdoption?.previewDataUrl).toBe(
          `data:image/png;base64,${goodDronePng.toString("base64")}`,
        );
        expect(previewRes.sessionAdoption?.snapshot.canUndo).toBe(true);
        // Sealed v1 on disk is untouched while previewing!
        expect((await host.getProjectState()).pointers.previewRev).toBe(1);
        expect(Buffer.compare(await readFile(origFilePath), origBytes)).toBe(0);

        // 3. Undo during preview restores exact original slot binding & pixel bytes / SHA-256!
        const undonePreview = await host.undoEditCommand({
          projectId,
          projectSessionId: snapV1.projectSessionId,
          expectedOperationId: previewRes.sessionAdoption!.result.operationId,
        });
        expect(undonePreview.result.status).toBe("accepted");
        expect(
          undonePreview.snapshot.documentView.assetSlots.find((s) => s.slotId === "hero-fox"),
        ).toMatchObject({ adoptedPath: origSlot!.adoptedPath, adoptedHash: origHash });
        expect(sha256Hex(await readFile(origFilePath))).toBe(origHash);
        expect(Buffer.compare(await readFile(origFilePath), origBytes)).toBe(0);

        const reference = {
          projectId,
          projectSessionId: snapV1.projectSessionId,
          slotId: "hero-fox",
          expectedRevision: 1,
          expectedCasVersion: snapV1.pointers.casVersion,
          promoteToRevision: false,
        };
        await expect(host.importAndAdoptLocalAsset({
          ...reference,
          referenceImageDataUrl: `data:image/jpeg;base64,${goodDronePng.toString("base64")}`,
        })).rejects.toThrow(/does not match the data URL media type/);
        await expect(host.importAndAdoptLocalAsset({
          ...reference,
          slotId: "missing-slot",
          referenceImageDataUrl: `data:image/png;base64,${goodDronePng.toString("base64")}`,
        })).rejects.toThrow(/requires a declared slot/);
        const referencePreview = await host.importAndAdoptLocalAsset({
          ...reference,
          referenceImageDataUrl: `data:image/png;base64,${goodDronePng.toString("base64")}`,
        });
        expect(referencePreview.committed).toBe(false);
        expect(referencePreview.sessionAdoption?.result.status).toBe("accepted");
        expect(referencePreview.sessionAdoption?.contentHash).toBe(goodDroneHash);
        const staleUndo = await host.undoEditCommand({
          projectId,
          projectSessionId: snapV1.projectSessionId,
          expectedOperationId: previewRes.sessionAdoption!.result.operationId,
        });
        expect(staleUndo.result.rejectionCode).toBe("REVISION_CONFLICT");
        expect(staleUndo.snapshot.documentRevision).toBe(referencePreview.sessionAdoption?.snapshot.documentRevision);

        const expectedSlotPreview = {
          revision: reference.expectedRevision,
          casVersion: reference.expectedCasVersion,
          slotId: reference.slotId,
          adoptedHash: goodDroneHash,
          adoptedPath: referencePreview.sessionAdoption!.adoptedPath,
        };
        for (const stale of [
          { ...expectedSlotPreview, adoptedHash: origHash },
          { ...expectedSlotPreview, casVersion: reference.expectedCasVersion + 1 },
        ]) {
          const rejectedSave = await host.createCreatorCheckpoint({
            projectId, projectSessionId: snapV1.projectSessionId, promoteToRevision: true, expectedSlotPreview: stale,
          });
          expect(rejectedSave.ok).toBe(false);
          expect(rejectedSave.reason).toContain("changed before saving");
          expect((await host.getProjectState()).pointers.previewRev).toBe(1);
        }

        // 4. Save the user reference as a formal revision and reopen the same bytes.
        const promotedV2 = await host.createCreatorCheckpoint({
          projectId,
          projectSessionId: snapV1.projectSessionId,
          promoteToRevision: true,
          expectedSlotPreview,
          label: "Save hero-drone replacement",
        });
        expect(promotedV2.ok).toBe(true);
        expect(promotedV2.committedRevision).toBe(2);

        // Close and reopen: v2 persists with exact new pixels & SHA-256!
        await host.closeProject();
        const reopenedV2 = await host.openProject({ projectDir, autoBootstrapV1: false });
        expect(reopenedV2.pointers.previewRev).toBe(2);
        const v2Slot = reopenedV2.assetsManifest?.slots.find((s) => s.slotId === "hero-fox");
        expect(v2Slot?.adoptedHash).toBe(goodDroneHash);
        const v2DiskBytes = await readFile(path.join(projectDir, v2Slot!.adoptedPath));
        expect(sha256Hex(v2DiskBytes)).toBe(goodDroneHash);
        expect(Buffer.compare(v2DiskBytes, goodDronePng)).toBe(0);

        // 5. Undo after reopen & save v3 -> restores v1 pixel bytes & SHA-256 100%!
        const undoneAfterSave = await host.undoEditCommand({
          projectId,
          projectSessionId: reopenedV2.projectSessionId,
        });
        expect(undoneAfterSave.result.status).toBe("accepted");
        expect(
          undoneAfterSave.snapshot.documentView.assetSlots.find((s) => s.slotId === "hero-fox"),
        ).toMatchObject({ adoptedPath: origSlot!.adoptedPath, adoptedHash: origHash });

        const promotedV3 = await host.createCreatorCheckpoint({
          projectId,
          projectSessionId: reopenedV2.projectSessionId,
          promoteToRevision: true,
          label: "Undo hero-drone to original",
        });
        expect(promotedV3.ok).toBe(true);
        expect(promotedV3.committedRevision).toBe(3);

        const restoredDiskBytes = await readFile(origFilePath);
        expect(sha256Hex(restoredDiskBytes)).toBe(origHash);
        expect(Buffer.compare(restoredDiskBytes, origBytes)).toBe(0);
      } finally {
        await host.closeProject().catch(() => {});
      }
    },
    60_000,
  );

  it(
    "supports 3D template skyward-drift hero-glider slot preview/save/undo and blocks late cross-project callbacks",
    async () => {
      const root = await mkdtemp(path.join(os.tmpdir(), "pm-slot-adopt-3d-"));
      tempDirs.push(root);
      const projADir = path.join(root, "skyward-a");
      const projBDir = path.join(root, "skyward-b");
      const host = new StudioHost({ playtest: makePassingPlaytest() });

      try {
        const createdA = await host.createProject({
          targetDir: projADir,
          name: "Skyward A",
          engineId: "three-3d",
          skeletonId: "unbound-nightline",
          autoBootstrapV1: false,
        });
        const projectIdA = createdA.project.projectId;
        expect((await host.ensureV1Bootstrapped({ projectId: projectIdA }))?.committed).toBe(true);
        const snapA = await host.getProjectState();
        const gliderSlotA = snapA.assetsManifest?.slots.find((s) => s.slotId === "wet-road-albedo")!;
        const origGliderBytes = await readFile(path.join(projADir, gliderSlotA.adoptedPath));
        const origGliderHash = sha256Hex(origGliderBytes);

        // Preview a new 64x64 glider crest PNG on Project A
        const nextGliderPng = makeSolidPng(64, 64, [45, 220, 175]);
        const nextGliderHash = sha256Hex(nextGliderPng);
        const nextGliderPath = path.join(root, "glider-teal.png");
        await writeFile(nextGliderPath, nextGliderPng);

        const previewA = await host.importAndAdoptLocalAsset({
          projectId: projectIdA,
          projectSessionId: snapA.projectSessionId,
          slotId: "wet-road-albedo",
          sourceFilePath: nextGliderPath,
          expectedRevision: 1,
          expectedCasVersion: snapA.pointers.casVersion,
          promoteToRevision: false,
        });
        expect(previewA.committed).toBe(false);
        expect(previewA.sessionAdoption?.result.status).toBe("accepted");
        expect(previewA.sessionAdoption?.contentHash).toBe(nextGliderHash);
        expect(previewA.sessionAdoption?.previewDataUrl).toContain("data:image/png;base64,");

        // Switch to Project B -> any late call referencing Project A's session MUST be rejected and NEVER mutate Project B!
        await host.closeProject();
        const createdB = await host.createProject({
          targetDir: projBDir,
          name: "Skyward B",
          engineId: "three-3d",
          skeletonId: "unbound-nightline",
          autoBootstrapV1: false,
        });
        const projectIdB = createdB.project.projectId;
        expect((await host.ensureV1Bootstrapped({ projectId: projectIdB }))?.committed).toBe(true);
        const snapB = await host.getProjectState();
        const gliderSlotB = snapB.assetsManifest?.slots.find((s) => s.slotId === "wet-road-albedo")!;
        const origGliderBytesB = await readFile(path.join(projBDir, gliderSlotB.adoptedPath));

        await expect(
          host.importAndAdoptLocalAsset({
            projectId: projectIdA,
            projectSessionId: snapA.projectSessionId,
            slotId: "wet-road-albedo",
            sourceFilePath: nextGliderPath,
            expectedRevision: 1,
            expectedCasVersion: snapA.pointers.casVersion,
            promoteToRevision: false,
          }),
        ).rejects.toThrow();

        // Also directly verify adoptAndPromoteViaCreatorSessionOp rolls back & throws if active session switches mid-flight!
        const fakeUndone: string[] = [];
        const sessionSnapshot = {
          projectId: projectIdB,
          projectSessionId: snapB.projectSessionId,
          projectSessionEpoch: 1,
          documentRevision: 2,
          activeRuntimeRevision: 1,
          lastStageAckRevision: 1,
          dirty: true,
          canUndo: true,
          canRedo: false,
          undoCount: 1,
          redoCount: 0,
          lastCheckpointId: null,
          documentView: {
            schemaVersion: 1 as const,
            projectId: projectIdB,
            engineId: "three-3d" as const,
            skeletonId: "unbound-nightline",
            documentRevision: 2,
            specs: [],
            values: {},
            entities: [],
            assetSlots: [{ slotId: "wet-road-albedo", kind: "sprite" as const, label: "滑翔翼机翼纹章", adoptedPath: gliderSlotB.adoptedPath, adoptedHash: gliderSlotB.adoptedHash }],
          },
        };
        let activeSessionRef: unknown;
        const fakeSession = {
          isClosed: () => false,
          getSnapshot: () => sessionSnapshot,
          undoIfCurrent: async (opId: string) => {
            fakeUndone.push(opId);
          },
        };
        activeSessionRef = fakeSession;
        const fakeHost = {
          assertNotClosing: () => {},
          getCreatorSession: () => activeSessionRef,
        };
        const fakeCtx = {
          project: { projectId: projectIdB },
          projectSessionId: snapB.projectSessionId,
          ledger: {
            getProject: () => ({ pointers: { previewRev: 1, casVersion: 1, workerEpoch: 1 } }),
            getRevision: () => ({ sourceRev: "a".repeat(64) }),
          },
        };
        await expect(
          adoptAndPromoteViaCreatorSessionOp({
            host: fakeHost as never,
            ctx: fakeCtx as never,
            eligible: {
              session: fakeSession as never,
              mediaContext: { projectId: projectIdB } as never,
              declaredSlot: sessionSnapshot.documentView.assetSlots[0]!,
              documentRevision: sessionSnapshot.documentRevision,
              projectSessionEpoch: sessionSnapshot.projectSessionEpoch,
            },
            expectedRevision: 1,
            expectedCasVersion: 1,
            turnToken: undefined,
            abortController: new AbortController(),
            promoteToRevision: false,
            adoptRequest: {
              projectId: projectIdB,
              projectSessionId: snapB.projectSessionId,
              slotId: "wet-road-albedo",
              sourceFilePath: nextGliderPath,
            },
            adoptViaSession: async () => {
              // Simulate project switch happening while adoptViaSession was awaiting!
              activeSessionRef = null;
              return {
                assetId: "late-asset",
                adoptedPath: "assets/hero-glider-late.png",
                contentHash: nextGliderHash,
                result: {
                  status: "accepted" as const,
                  operationId: "late-op-1",
                  impactScope: "asset_slot" as const,
                  documentRevision: 2,
                  requiresBuild: false,
                  applyPolicy: "live" as const,
                },
                snapshot: sessionSnapshot,
              };
            },
          }),
        ).rejects.toThrow(LedgerConflictError);
        expect(fakeUndone).toEqual(["late-op-1"]);

        // Project B remains completely untouched!
        expect(Buffer.compare(await readFile(path.join(projBDir, gliderSlotB.adoptedPath)), origGliderBytesB)).toBe(0);
        expect(origGliderHash).toBe(gliderSlotA.adoptedHash);
      } finally {
        await host.closeProject().catch(() => {});
      }
    },
    60_000,
  );
});
