import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  DEFAULT_UI_SKIN_DESCRIPTOR_PATH,
  DEFAULT_UI_SKIN_EMBLEM_PATH,
  DEFAULT_UI_SKIN_EMBLEM_SLOT_ID,
  DEFAULT_UI_SKIN_FRAME_PATH,
  DEFAULT_UI_SKIN_FRAME_SLOT_ID,
  encodePngRgba,
  processTwoAssetUiSkin,
  type DecodedRgbaImage,
  type PlaytestExecutor,
  type UiSkinBundleDescriptor,
} from "@pressmake/core";
import { AssetsManifestSchema, PlaytestEvidenceSchema, type MediaProvider } from "@pressmake/protocol";
import { sha256Hex } from "@pressmake/protocol/node";
import { StudioHost } from "../host.js";
import { produceUiSkinOp } from "./asset-ops.js";

const tempDirs: string[] = [];

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});

function makeRgba(
  width: number,
  height: number,
  paint: (x: number, y: number) => [number, number, number, number],
): DecodedRgbaImage {
  const rgba = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const [r, g, b, a] = paint(x, y);
      const idx = (y * width + x) * 4;
      rgba[idx] = r;
      rgba[idx + 1] = g;
      rgba[idx + 2] = b;
      rgba[idx + 3] = a;
    }
  }
  return { width, height, rgba };
}

function makeChromaEmblemPng(size = 56, tint: [number, number, number] = [214, 86, 48]): Buffer {
  return encodePngRgba(
    makeRgba(size, size, (x, y) => {
      if (x < 10 || x >= size - 10 || y < 10 || y >= size - 10) return [0, 255, 0, 255];
      return [tint[0], tint[1], tint[2], 255];
    }),
  );
}

function makeChromaValidFramePng(size = 72, borderRgb: [number, number, number] = [184, 146, 78]): Buffer {
  const pad = 6;
  const corner = 12;
  const border = 6;
  return encodePngRgba(
    makeRgba(size, size, (x, y) => {
      if (x < pad || y < pad || x >= size - pad || y >= size - pad) return [0, 255, 0, 255];
      const lx = x - pad;
      const ly = y - pad;
      const lw = size - pad * 2;
      const lh = size - pad * 2;
      const inCorner =
        (lx < corner && ly < corner) ||
        (lx >= lw - corner && ly < corner) ||
        (lx < corner && ly >= lh - corner) ||
        (lx >= lw - corner && ly >= lh - corner);
      if (inCorner) return [Math.min(255, borderRgb[0] + 28), Math.min(255, borderRgb[1] + 24), Math.min(255, borderRgb[2] + 16), 255];
      if (lx < border || ly < border || lx >= lw - border || ly >= lh - border) {
        return [borderRgb[0], borderRgb[1], borderRgb[2], 255];
      }
      return [22, 26, 34, 236];
    }),
  );
}

function makeOrnamentOnlyCrestFramePng(size = 64): Buffer {
  return encodePngRgba(
    makeRgba(size, size, (x, y) => {
      if (x < 2 || y < 2 || x >= size - 2 || y >= size - 2) return [0, 0, 0, 0];
      if (x < 8 || y < 8 || x >= size - 8 || y >= size - 8) return [192, 148, 74, 255];
      if (x >= 20 && x < 44 && y >= 20 && y < 44) return [245, 210, 62, 255];
      return [24, 28, 36, 232];
    }),
  );
}

function makePassingPlaytest(): PlaytestExecutor {
  const tinyPng = makeChromaEmblemPng(16);
  return {
    suiteVersion: "1.0.0",
    async run(params) {
      const frameDir = path.join(params.evidenceOutputDir, "frames");
      await mkdir(frameDir, { recursive: true });
      const frameFor = (id: string) => path.join(frameDir, `${id}.png`);
      await Promise.all(params.profile.viewports.map((vp) => writeFile(frameFor(vp.id), tinyPng)));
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

function makeMockSkinProvider(pairs: Array<{ emblem: Buffer; frame: Buffer }>): {
  provider: MediaProvider;
  calls: Array<{ slotId: string; refCount: number }>;
} {
  let pairIndex = 0;
  let stepInPair = 0;
  const calls: Array<{ slotId: string; refCount: number }> = [];
  const provider: MediaProvider = {
    id: "google",
    displayName: "Mock Google",
    kind: "byok-http",
    guaranteesIdempotencyKeyDedup: true,
    async isAvailable() {
      return true;
    },
    async generateImage(req) {
      calls.push({ slotId: req.slotId, refCount: req.references.length });
      const activePair = pairs[Math.min(pairIndex, pairs.length - 1)]!;
      const bytes = stepInPair === 0 ? activePair.emblem : activePair.frame;
      stepInPair += 1;
      if (stepInPair >= 2) {
        stepInPair = 0;
        pairIndex += 1;
      }
      return {
        outcome: "completed",
        bytes,
        mediaType: "image/png",
        provider: "google",
        model: "nano-banana-2.1",
        costUsd: 0.015,
      };
    },
  };
  return { provider, calls };
}

describe("StudioHost 2-Asset 9-Slice UI Skin Lifecycle — Preview, Adopt (Compat & CreatorSession), Rollback & Agent Parity", () => {
  it("supports atomic preview -> adopt -> rollback on compatibility projects, verifies final-PNG SHA-256 parity, and transitions cleanly to CreatorSession adoption", async () => {
    expect(typeof produceUiSkinOp).toBe("function");
    const root = await mkdtemp(path.join(os.tmpdir(), "pm-host-uiskin-"));
    tempDirs.push(root);
    const projectDir = path.join(root, "sunlit-skin");

    const pair1 = {
      emblem: makeChromaEmblemPng(56, [216, 86, 48]),
      frame: makeChromaValidFramePng(72, [184, 146, 78]),
    };
    const pair2 = {
      emblem: makeChromaEmblemPng(56, [44, 168, 210]),
      frame: makeChromaValidFramePng(72, [62, 152, 198]),
    };
    const pair3 = {
      emblem: makeChromaEmblemPng(56, [144, 92, 212]),
      frame: makeOrnamentOnlyCrestFramePng(64),
    };
    const { provider, calls } = makeMockSkinProvider([pair1, pair2, pair3]);

    const host = new StudioHost({
      playtest: makePassingPlaytest(),
      mediaProviderFactory: () => ({
        provider,
        modelName: "nano-banana-2.1",
        providerAccountId: "google-test",
      }),
    });

    try {
      const created = await host.createProject({
        targetDir: projectDir,
        name: "UI Skin Test Game",
        engineId: "phaser-2d",
        skeletonId: "sunlit-cove",
        autoBootstrapV1: false,
      });
      const projectId = created.project.projectId;
      const v1 = await host.ensureV1Bootstrapped({ projectId });
      expect(v1?.committed).toBe(true);

      const snapV1 = await host.getProjectState();
      const projectSessionId = snapV1.projectSessionId;

      // 1. Preview generates 2 assets as ONE atomic candidate without mutating workspace or revision
      const preview1 = await host.produceUiSkin({
        projectId,
        projectSessionId,
        action: "preview",
        themePrompt: "Gilded bronze & obsidian UI skin",
        motif: "ink-seal",
        expectedRevision: snapV1.pointers.previewRev!,
        expectedCasVersion: snapV1.pointers.casVersion,
      });

      expect(preview1.committed).toBe(false);
      expect(preview1.candidateId).toBeTruthy();
      expect(preview1.emblemPreviewDataUrl?.startsWith("data:image/png;base64,")).toBe(true);
      expect(preview1.framePreviewDataUrl?.startsWith("data:image/png;base64,")).toBe(true);
      expect(preview1.emblemBackgroundRemoved).toBe(true);
      expect(preview1.frameBackgroundRemoved).toBe(true);
      expect(preview1.descriptor?.frameRenderMode).toBe("nine-slice");
      expect(preview1.descriptor?.frame.confidence).toBe("validated");
      // Call 2 passed cleaned emblem as style reference
      expect(calls).toHaveLength(2);
      expect(calls[1]!.refCount).toBe(1);

      // Final kept PNG hashes MUST differ from pre-cleanup raw green-screen bytes!
      const rawEmblemHash = sha256Hex(pair1.emblem);
      const rawFrameHash = sha256Hex(pair1.frame);
      expect(preview1.descriptor!.emblem.sha256).not.toBe(rawEmblemHash);
      expect(preview1.descriptor!.frame.sha256).not.toBe(rawFrameHash);
      // Preview PNG bytes match descriptor SHA-256 byte-for-byte
      const previewEmblemBytes = Buffer.from(preview1.emblemPreviewDataUrl!.split(",")[1]!, "base64");
      const previewFrameBytes = Buffer.from(preview1.framePreviewDataUrl!.split(",")[1]!, "base64");
      expect(sha256Hex(previewEmblemBytes)).toBe(preview1.descriptor!.emblem.sha256);
      expect(sha256Hex(previewFrameBytes)).toBe(preview1.descriptor!.frame.sha256);
      // Workspace must still be untouched before adopt
      await expect(readFile(path.join(projectDir, DEFAULT_UI_SKIN_DESCRIPTOR_PATH))).rejects.toMatchObject({ code: "ENOENT" });

      // 2. Adopt candidate on project without pre-declared UI skin slots (compatibility path -> seals v2)
      const adopt1 = await host.produceUiSkin({
        projectId,
        projectSessionId,
        action: "adopt",
        previewCandidateId: preview1.candidateId!,
        expectedRevision: snapV1.pointers.previewRev!,
        expectedCasVersion: snapV1.pointers.casVersion,
      });
      expect(adopt1.committed).toBe(true);
      expect(adopt1.adopted).toBe(true);
      expect(adopt1.adoptedVia).toBe("workspace-turn");
      expect(adopt1.revision?.revision).toBe(2);
      expect(adopt1.rollbackTargetRevision).toBe(1);

      const emblemV2Disk = await readFile(path.join(projectDir, DEFAULT_UI_SKIN_EMBLEM_PATH));
      const frameV2Disk = await readFile(path.join(projectDir, DEFAULT_UI_SKIN_FRAME_PATH));
      const descV2Disk = JSON.parse(
        await readFile(path.join(projectDir, DEFAULT_UI_SKIN_DESCRIPTOR_PATH), "utf8"),
      ) as UiSkinBundleDescriptor;
      const manifestV2 = AssetsManifestSchema.parse(
        JSON.parse(await readFile(path.join(projectDir, "src/assets.manifest.json"), "utf8")),
      );
      expect(sha256Hex(emblemV2Disk)).toBe(preview1.descriptor!.emblem.sha256);
      expect(sha256Hex(frameV2Disk)).toBe(preview1.descriptor!.frame.sha256);
      expect(descV2Disk.emblem.sha256).toBe(sha256Hex(emblemV2Disk));
      expect(descV2Disk.frame.sha256).toBe(sha256Hex(frameV2Disk));
      expect(manifestV2.slots.find((s) => s.slotId === DEFAULT_UI_SKIN_EMBLEM_SLOT_ID)?.adoptedHash).toBe(
        sha256Hex(emblemV2Disk),
      );
      expect(manifestV2.slots.find((s) => s.slotId === DEFAULT_UI_SKIN_FRAME_SLOT_ID)?.adoptedHash).toBe(
        sha256Hex(frameV2Disk),
      );

      // 3. Reopen project at v2 so CreatorSession hydrates both declared ui-skin slots!
      await host.closeProject();
      const reopened = await host.openProject({ projectDir, autoBootstrapV1: false });
      const snapV2 = await host.getProjectState();
      expect(reopened.pointers.previewRev).toBe(2);
      const sessionBefore = await host.getCreatorSessionState({ projectId });
      expect(sessionBefore.documentView.assetSlots.some((s) => s.slotId === DEFAULT_UI_SKIN_EMBLEM_SLOT_ID)).toBe(true);
      expect(sessionBefore.documentView.assetSlots.some((s) => s.slotId === DEFAULT_UI_SKIN_FRAME_SLOT_ID)).toBe(true);

      // 4. Preview pair2 -> Adopt in CreatorSession draft mode (promoteToRevision=false) -> Rollback via CreatorSession undo!
      const preview2 = await host.produceUiSkin({
        projectId,
        projectSessionId: snapV2.projectSessionId,
        action: "preview",
        themePrompt: "Glacier sapphire UI skin",
        expectedRevision: snapV2.pointers.previewRev!,
        expectedCasVersion: snapV2.pointers.casVersion,
      });
      expect(preview2.descriptor?.frameRenderMode).toBe("nine-slice");

      const draftAdopt = await host.produceUiSkin({
        projectId,
        projectSessionId: snapV2.projectSessionId,
        action: "adopt",
        previewCandidateId: preview2.candidateId!,
        expectedRevision: snapV2.pointers.previewRev!,
        expectedCasVersion: snapV2.pointers.casVersion,
        promoteToRevision: false,
      });
      expect(draftAdopt.committed).toBe(false);
      expect(draftAdopt.adopted).toBe(true);
      expect(draftAdopt.adoptedVia).toBe("creator-session");
      expect(draftAdopt.sessionSnapshot?.documentView.assetSlots.find((s) => s.slotId === DEFAULT_UI_SKIN_EMBLEM_SLOT_ID)?.adoptedHash)
        .toBe(preview2.descriptor!.emblem.sha256);
      expect(draftAdopt.sessionSnapshot?.documentView.assetSlots.find((s) => s.slotId === DEFAULT_UI_SKIN_FRAME_SLOT_ID)?.adoptedHash)
        .toBe(preview2.descriptor!.frame.sha256);

      // Rollback unpromoted CreatorSession draft restores BOTH slots atomically to v2 hashes!
      const undoDraft = await host.produceUiSkin({
        projectId,
        projectSessionId: snapV2.projectSessionId,
        action: "rollback",
        candidateId: preview2.candidateId!,
        expectedRevision: snapV2.pointers.previewRev!,
        expectedCasVersion: snapV2.pointers.casVersion,
      });
      expect(undoDraft.rolledBack).toBe(true);
      expect(undoDraft.restoredVia).toBe("creator-session-undo");
      expect(undoDraft.sessionSnapshot?.documentView.assetSlots.find((s) => s.slotId === DEFAULT_UI_SKIN_EMBLEM_SLOT_ID)?.adoptedHash)
        .toBe(sha256Hex(emblemV2Disk));
      expect(undoDraft.sessionSnapshot?.documentView.assetSlots.find((s) => s.slotId === DEFAULT_UI_SKIN_FRAME_SLOT_ID)?.adoptedHash)
        .toBe(sha256Hex(frameV2Disk));

      // 5. Promote pair2 via CreatorSession (promoteToRevision=true -> seals v3), then rollback v3 -> v2!
      const promotedAdopt = await host.produceUiSkin({
        projectId,
        projectSessionId: snapV2.projectSessionId,
        action: "adopt",
        previewCandidateId: preview2.candidateId!,
        expectedRevision: snapV2.pointers.previewRev!,
        expectedCasVersion: snapV2.pointers.casVersion,
        promoteToRevision: true,
      });
      expect(promotedAdopt.committed).toBe(true);
      expect(promotedAdopt.adoptedVia).toBe("creator-session");
      expect(promotedAdopt.revision?.revision).toBe(3);

      const descV3Disk = JSON.parse(
        await readFile(path.join(projectDir, DEFAULT_UI_SKIN_DESCRIPTOR_PATH), "utf8"),
      ) as UiSkinBundleDescriptor;
      expect(descV3Disk.emblem.sha256).toBe(preview2.descriptor!.emblem.sha256);
      expect(descV3Disk.frame.sha256).toBe(preview2.descriptor!.frame.sha256);
      const emblemV3File = await readFile(path.join(projectDir, descV3Disk.emblem.path));
      const frameV3File = await readFile(path.join(projectDir, descV3Disk.frame.path));
      expect(sha256Hex(emblemV3File)).toBe(descV3Disk.emblem.sha256);
      expect(sha256Hex(frameV3File)).toBe(descV3Disk.frame.sha256);

      const snapV3 = await host.getProjectState();
      const rbToV2 = await host.produceUiSkin({
        projectId,
        projectSessionId: snapV3.projectSessionId,
        action: "rollback",
        candidateId: preview2.candidateId!,
        expectedRevision: snapV3.pointers.previewRev!,
        expectedCasVersion: snapV3.pointers.casVersion,
      });
      expect(rbToV2.committed).toBe(true);
      expect(rbToV2.rolledBack).toBe(true);
      expect(rbToV2.restoredVia).toBe("revision-rollback");
      expect(rbToV2.restoredRevision).toBe(2);
      const descAfterRb = JSON.parse(
        await readFile(path.join(projectDir, DEFAULT_UI_SKIN_DESCRIPTOR_PATH), "utf8"),
      ) as UiSkinBundleDescriptor;
      expect(descAfterRb.emblem.sha256).toBe(sha256Hex(emblemV2Disk));
      expect(descAfterRb.frame.sha256).toBe(sha256Hex(frameV2Disk));

      // 6. Ornament-only preview classification + clean discard
      const snapAfterRb = await host.getProjectState();
      const preview3 = await host.produceUiSkin({
        projectId,
        projectSessionId: snapAfterRb.projectSessionId,
        action: "preview",
        themePrompt: "Royal crest panel",
        insets: { top: 12, right: 12, bottom: 12, left: 12 },
        expectedRevision: snapAfterRb.pointers.previewRev!,
        expectedCasVersion: snapAfterRb.pointers.casVersion,
      });
      expect(preview3.descriptor?.frame.confidence).toBe("ornament-only");
      expect(preview3.descriptor?.frameRenderMode).toBe("ornament-only");
      expect(preview3.descriptor?.fallbackContract.preserveOfflineBaseFrame).toBe(true);
      expect(preview3.descriptor?.fallbackContract.minTouchHitboxPx).toBe(44);

      const discarded = await host.produceUiSkin({
        projectId,
        projectSessionId: snapAfterRb.projectSessionId,
        action: "discard",
        previewCandidateId: preview3.candidateId!,
      });
      expect(discarded.discarded).toBe(true);

      // 7. Exact shared-processor contract parity with @pressmake/core processTwoAssetUiSkin!
      const directCore = processTwoAssetUiSkin({
        rawEmblemBytes: pair1.emblem,
        rawFrameBytes: pair1.frame,
        dpr: 2,
      });
      expect(directCore.ok).toBe(true);
      if (!directCore.ok) return;
      expect(preview1.descriptor!.emblem.sha256).toBe(directCore.emblemSha256);
      expect(preview1.descriptor!.frame.sha256).toBe(directCore.frameSha256);
      expect(preview1.descriptor!.frame.insets).toEqual(directCore.descriptor.frame.insets);
      expect(preview1.descriptor!.frame.contentPadding).toEqual(directCore.descriptor.frame.contentPadding);
      expect(preview1.descriptor!.frame.edgeMode).toBe(directCore.descriptor.frame.edgeMode);
      expect(preview1.descriptor!.frameRenderMode).toBe(directCore.descriptor.frameRenderMode);
      expect(preview1.descriptor!.fallbackContract).toEqual(directCore.descriptor.fallbackContract);
    } finally {
      await host.closeProject().catch(() => {});
    }
  }, 60_000);
});
