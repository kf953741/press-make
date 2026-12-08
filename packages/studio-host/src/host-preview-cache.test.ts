import { mkdir, mkdtemp, readFile, readdir, rm, stat, unlink, utimes, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { LocalCasStore, encodePngRgba, type PlaytestExecutor } from "@pressmake/core";
import { PlaytestEvidenceSchema } from "@pressmake/protocol";
import { StudioHost } from "./host.js";

function makePassingPlaytest(): PlaytestExecutor {
  return {
    suiteVersion: "1.0.0",
    async run(params) {
      const frameDir = path.join(params.evidenceOutputDir, "frames");
      await mkdir(frameDir, { recursive: true });
      const frameFor = (id: string) => path.join(frameDir, `${id}.png`);
      const pixelPng = encodePngRgba({
        width: 1,
        height: 1,
        rgba: new Uint8Array([0, 120, 255, 255]),
      });
      await Promise.all(params.profile.viewports.map((vp) => writeFile(frameFor(vp.id), pixelPng)));
      return PlaytestEvidenceSchema.parse({
        evidenceId: `ev-cut3-${Math.random().toString(36).slice(2)}`,
        artifactDigestHex: params.artifact.artifactDigestHex,
        testSuiteVersion: "1.0.0",
        seed: params.seed,
        startSceneId: params.startSceneId,
        gameplayMode: params.profile.gameplayMode ?? "action",
        ...(params.profile.experienceProbe ? { experienceProbe: params.profile.experienceProbe } : {}),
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
          [
            ...params.profile.mandatoryAssertions,
            ...(params.profile.experienceProbe ? ["representative_action_replayed"] : []),
          ].map((id) => ({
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

describe("Cut #3 StudioHost verified sealed preview reuse & integrity preservation", () => {
  const tempDirs: string[] = [];

  afterEach(async () => {
    vi.restoreAllMocks();
    for (const dir of tempDirs.splice(0)) {
      await rm(dir, { recursive: true, force: true }).catch(() => {});
    }
  });

  it("reuses active verified server for identical (projectSessionId, artifactDigestHex), skips redundant CAS re-hash on restart, and still catches disk tampering", async () => {
    const tmpRoot = await mkdtemp(path.join(os.tmpdir(), "pm-host-cut3-"));
    tempDirs.push(tmpRoot);
    const projectDir = path.join(tmpRoot, "proj-cut3");
    const host = new StudioHost({ playtest: makePassingPlaytest() });

    try {
      const created = await host.createProject({
        targetDir: projectDir,
        name: "Cut3 Preview Reuse",
        engineId: "phaser-2d",
        skeletonId: "sunlit-cove",
        autoBootstrapV1: false,
      });
      const ids = {
        projectId: created.project.projectId,
        projectSessionId: created.projectSessionId,
      };
      const boot = await host.ensureV1Bootstrapped(ids);
      expect(boot?.committed, boot?.errorMessage).toBe(true);

      const verifySpy = vi.spyOn(LocalCasStore.prototype, "verifySealedArtifact");

      // 1. Cold startPreview verifies sealed artifact on disk once
      const preview1 = await host.startPreview({
        ...ids,
        frameAncestorsOrigin: "pressmake://workbench",
      });
      expect(verifySpy).toHaveBeenCalledTimes(1);
      expect((await fetch(preview1.baseUrl)).status).toBe(200);

      // 2. Repeated startPreview for the EXACT same verified (projectSessionId, revision, digest)
      // MUST reuse the running server with ZERO redundant verifySealedArtifact calls!
      const preview2 = await host.startPreview({
        ...ids,
        frameAncestorsOrigin: "pressmake://workbench",
        seed: 99,
      });
      expect(verifySpy).toHaveBeenCalledTimes(1);
      expect(preview2.baseUrl).toBe(preview1.baseUrl);
      expect(preview2.bridgeNonce).toBe(preview1.bridgeNonce);
      expect(preview2.seed).toBe(99);
      expect((await fetch(preview2.baseUrl)).status).toBe(200);

      // 3. After stopping preview and restarting the SAME digest, the verified artifact receipt
      // lets startSealedArtifactServer perform single-pass full SHA-256 verification without
      // duplicating verifySealedArtifact first!
      await host.stopPreview();
      const preview3 = await host.startPreview({
        ...ids,
        frameAncestorsOrigin: "pressmake://workbench",
      });
      expect(verifySpy).toHaveBeenCalledTimes(1);
      expect(preview3.artifactDigestHex).toBe(preview1.artifactDigestHex);
      expect((await fetch(preview3.baseUrl)).status).toBe(200);

      // 4. Integrity check invariant: tampering a sealed artifact file on disk after stopPreview
      // MUST STILL be detected by startSealedArtifactServer's SHA-256 verification and trigger
      // receipt invalidation + full CAS repair/re-verify!
      await host.stopPreview();
      const filesDir = path.join(
        projectDir,
        ".pressmake",
        "cas",
        "artifacts",
        preview1.artifactDigestHex,
        "files",
      );
      const entries = await readdir(filesDir);
      const indexFile = entries.find((e) => e === "index.html") ?? entries[0]!;
      // Unlink first so tampering replaces the artifact file without mutating the hard-linked CAS blob.
      await unlink(path.join(filesDir, indexFile));
      await writeFile(path.join(filesDir, indexFile), "TAMPERED CORRUPT CONTENT");

      const preview4 = await host.startPreview({
        ...ids,
        frameAncestorsOrigin: "pressmake://workbench",
      });
      // Receipt failed SHA-256 check -> invalidated -> fell back to full loadVerifiedBuiltArtifact & CAS repair!
      expect(verifySpy.mock.calls.length).toBeGreaterThan(1);
      const servedHtml = await (await fetch(preview4.baseUrl)).text();
      expect(servedHtml).not.toContain("TAMPERED CORRUPT CONTENT");

      // Replace the hardlink with identical bytes, then edit that inode in place while live.
      // Reuse must catch the edit even when the file size, mtime, and parent directory stay the same.
      await host.stopPreview();
      const indexPath = path.join(filesDir, indexFile);
      const original = await readFile(indexPath);
      await unlink(indexPath);
      await writeFile(indexPath, original);
      const active = await host.startPreview({ ...ids, frameAncestorsOrigin: "pressmake://workbench" });
      const before = await stat(indexPath);
      await writeFile(indexPath, Buffer.alloc(original.length, 88));
      await utimes(indexPath, before.atime, before.mtime);

      const repaired = await host.startPreview({ ...ids, frameAncestorsOrigin: "pressmake://workbench" });
      expect(repaired.bridgeNonce).not.toBe(active.bridgeNonce);
      expect(await readFile(indexPath)).toEqual(original);
      expect((await fetch(repaired.baseUrl)).status).toBe(200);

      // 5. Formal sealed preview preserves its deterministic stable project port/origin across
      // code-draft preview and rollback-to-formal recovery (preserving localStorage/IndexedDB!).
      const stableOrigin = repaired.origin;
      const stablePort = new URL(repaired.baseUrl).port;
      const mainContent = await readFile(path.join(projectDir, "src", "main.ts"), "utf8");
      const draft = await host.startDraftPreview({
        ...ids,
        frameAncestorsOrigin: "pressmake://workbench",
        edits: [{ path: "src/main.ts", content: mainContent }],
      });
      if (draft.superseded) throw new Error("Expected active code draft");
      expect(draft.origin).not.toBe(stableOrigin);
      expect((await fetch(draft.baseUrl)).status).toBe(200);

      await host.stopDraftPreview(ids);
      const restoredFormal = await host.startPreview({
        ...ids,
        frameAncestorsOrigin: "pressmake://workbench",
      });
      expect(restoredFormal.origin).toBe(stableOrigin);
      expect(new URL(restoredFormal.baseUrl).port).toBe(stablePort);
      expect(restoredFormal.artifactDigestHex).toBe(preview1.artifactDigestHex);
      expect((await fetch(restoredFormal.baseUrl)).status).toBe(200);

      // Repeating draft -> rollback-to-formal reuses the verified receipt with zero redundant CAS re-hash
      const verifyAfterWarmReceipt = verifySpy.mock.calls.length;
      const draft2 = await host.startDraftPreview({
        ...ids,
        frameAncestorsOrigin: "pressmake://workbench",
        edits: [{ path: "src/main.ts", content: mainContent }],
      });
      if (draft2.superseded) throw new Error("Expected second code draft");
      await host.stopDraftPreview(ids);
      const restoredFormal2 = await host.startPreview({
        ...ids,
        frameAncestorsOrigin: "pressmake://workbench",
      });
      expect(restoredFormal2.origin).toBe(stableOrigin);
      expect(new URL(restoredFormal2.baseUrl).port).toBe(stablePort);
      expect(verifySpy.mock.calls.length).toBe(verifyAfterWarmReceipt);
      expect((await fetch(restoredFormal2.baseUrl)).status).toBe(200);
    } finally {
      await host.closeProject();
    }
  });
});
