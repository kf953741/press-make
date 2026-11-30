import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { encodePngRgba, type PlaytestExecutor } from "@pressmake/core";
import { PlaytestEvidenceSchema } from "@pressmake/protocol";
import {
  ExportGodotDesktopRequestSchema,
  SetDeploySecretRequestSchema,
  SetProviderSecretRequestSchema,
  StudioHost,
  extractZipEntries,
} from "./index.js";

function makePassingPlaytest(): PlaytestExecutor {
  const png1x1 = encodePngRgba({ width: 1, height: 1, rgba: new Uint8Array([14, 165, 233, 255]) });
  return {
    suiteVersion: "1.0.0",
    async run(params) {
      const frameDir = path.join(params.evidenceOutputDir, "frames");
      await mkdir(frameDir, { recursive: true });
      const frameFor = (id: string) => path.join(frameDir, `${id}.png`);
      await Promise.all(params.profile.viewports.map((vp) => writeFile(frameFor(vp.id), png1x1)));
      return PlaytestEvidenceSchema.parse({
        evidenceId: `ev-w4-${Math.random().toString(36).slice(2)}`,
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

describe("Wave 4 StudioHost RPCs — exportTargetPackage, readSealedArtifactEntries, markRevisionPublished, listInstalledPlugins & Godot desktop", () => {
  const dirs: string[] = [];

  afterEach(async () => {
    for (const dir of dirs.splice(0)) {
      await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });

  it("exports multi-target packages, reads sealed artifact entries, marks published, discovers plugins, and validates Godot/deploy credentials", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "pm-w4-host-"));
    dirs.push(root);
    const projectDir = path.join(root, "sunlit-w4");
    const exportDir = path.join(root, "exports");
    const outsideDir = path.join(root, "outside");
    await mkdir(exportDir, { recursive: true });
    await mkdir(outsideDir, { recursive: true });

    const host = new StudioHost({ playtest: makePassingPlaytest() });
    try {
      for (const providerId of ["cloudflare-pages", "s3-r2", "github-pages", "deploy:s3-r2"]) {
        const request = { providerId, secret: "test-token" };
        expect(SetProviderSecretRequestSchema.safeParse(request).success).toBe(false);
        await expect(host.setProviderSecret(request)).rejects.toThrow();
      }
      for (const providerId of ["cloudflare-pages", "github-pages"]) {
        expect(SetDeploySecretRequestSchema.safeParse({ providerId, secret: "test-token" }).success).toBe(true);
      }
      expect(SetDeploySecretRequestSchema.safeParse({ providerId: "s3-r2", secret: "test-token" }).success).toBe(false);
      expect(SetDeploySecretRequestSchema.safeParse({
        providerId: "s3-r2", secret: "test-token", accessKeyId: "test-key", endpoint: "https://s3.example.test",
      }).success).toBe(true);

      // 2. Create & bootstrap v1 project
      const created = await host.createProject({
        targetDir: projectDir,
        name: "Wave 4 Cove",
        engineId: "phaser-2d",
        skeletonId: "sunlit-cove",
        autoBootstrapV1: false,
      });
      const projectId = created.project.projectId;
      const projectSessionId = created.projectSessionId;
      const v1 = await host.ensureV1Bootstrapped({ projectId, projectSessionId });
      expect(v1?.committed).toBe(true);
      const v1Digest = v1!.revision!.artifactDigestHex;
      const v1Label = v1!.revision!.artifactDigestLabel;

      // 3. exportTargetPackage: MRAID HTML, WeChat Mini Game ZIP, Desktop Launcher ZIP
      const mraidOut = path.join(exportDir, "ad-mraid.html");
      const mraidRes = await host.exportTargetPackage(
        {
          projectId,
          projectSessionId,
          revision: 1,
          targetId: "mraid",
          outPath: mraidOut,
          ctaUrl: "https://example.com/store",
          orientation: "portrait",
        },
        exportDir,
      );
      expect(mraidRes.targetId).toBe("mraid");
      expect(mraidRes.format).toBe("html");
      expect(mraidRes.compliant).toBe(true);
      expect(mraidRes.bytes).toBeGreaterThan(1000);
      expect(mraidRes.gzipBytes).toBeGreaterThan(200);
      expect(mraidRes.sha256Hex).toMatch(/^[0-9a-f]{64}$/);
      expect(mraidRes.files).toEqual(["index.html"]);
      const mraidHtml = await readFile(mraidRes.outPath, "utf8");
      expect(mraidHtml).toContain("mraid.js");

      const launcherOut = path.join(exportDir, "desktop-launcher.zip");
      const launcherRes = await host.exportTargetPackage(
        {
          projectId,
          projectSessionId,
          revision: 1,
          targetId: "desktop-launcher-zip",
          outPath: launcherOut,
          portHint: 4312,
        },
        exportDir,
      );
      expect(launcherRes.format).toBe("zip");
      expect(launcherRes.compliant).toBe(true);
      expect(launcherRes.files).toContain("index.html");
      expect(launcherRes.files).toContain("Launch-macOS.command");
      expect(launcherRes.files).toContain("Launch-Windows.bat");
      expect(launcherRes.files).toContain("Launch-Linux.sh");
      const launcherZip = extractZipEntries(await readFile(launcherRes.outPath));
      expect(launcherZip.has("README-PLAY.txt")).toBe(true);

      // Authorized export root escape MUST be rejected
      await expect(
        host.exportTargetPackage(
          {
            projectId,
            projectSessionId,
            revision: 1,
            targetId: "itch-zip",
            outPath: path.join(outsideDir, "escape.zip"),
          },
          exportDir,
        ),
      ).rejects.toThrow(/authorized export directory/i);

      // Spoofed authorizedExportRoot without matching 2nd arg MUST be rejected by strict schema
      await expect(
        host.exportTargetPackage({
          projectId,
          projectSessionId,
          revision: 1,
          targetId: "itch-zip",
          outPath: path.join(exportDir, "spoof.zip"),
          authorizedExportRoot: outsideDir,
        } as unknown as Parameters<StudioHost["exportTargetPackage"]>[0]),
      ).rejects.toThrow();

      // Matching authorizedExportRoot forwarded by studio-worker works cleanly
      const forwardedOut = path.join(exportDir, "wechat.zip");
      const wechatRes = await host.exportTargetPackage(
        {
          projectId,
          projectSessionId,
          revision: 1,
          targetId: "wechat-minigame",
          outPath: forwardedOut,
          appId: "wx_test_123",
          authorizedExportRoot: exportDir,
        } as unknown as Parameters<StudioHost["exportTargetPackage"]>[0],
        exportDir,
      );
      expect(wechatRes.compliant).toBe(true);
      expect(wechatRes.files).toContain("project.config.json");
      expect(wechatRes.checks).toContainEqual(expect.objectContaining({ id: "platform_scaffold", status: "warn" }));

      // 4. readSealedArtifactEntries returns verified base64 entries for Main-process cloud deploy
      const sealedEntries = await host.readSealedArtifactEntries({
        projectId,
        projectSessionId,
        revision: 1,
      });
      expect(sealedEntries.revision).toBe(1);
      expect(sealedEntries.engineId).toBe("phaser-2d");
      expect(sealedEntries.projectName).toBe("Wave 4 Cove");
      expect(sealedEntries.artifactDigestHex).toBe(v1Digest);
      expect(sealedEntries.artifactDigestLabel).toBe(v1Label);
      expect(sealedEntries.files.length).toBeGreaterThanOrEqual(1);
      const indexEntry = sealedEntries.files.find((f) => f.relPath === "index.html");
      expect(indexEntry).toBeDefined();
      expect(Buffer.from(indexEntry!.bytesBase64, "base64").toString("utf8")).toContain("<!doctype html>");

      // 5. markRevisionPublished rejects digest mismatch WITHOUT mutating publishedRev, then commits on match
      await expect(
        host.markRevisionPublished({
          projectId,
          projectSessionId,
          revision: 1,
          expectedDigestHex: "0".repeat(64),
        }),
      ).rejects.toThrow(/digest mismatch/i);
      const beforePublishSnap = await host.getProjectState();
      expect(beforePublishSnap.pointers.publishedRev).toBeNull();

      const publishedSnap = await host.markRevisionPublished({
        projectId,
        projectSessionId,
        revision: 1,
        expectedDigestHex: v1Digest,
      });
      expect(publishedSnap.pointers.publishedRev).toBe(1);
      expect(publishedSnap.pointers.publishedDigestLabel).toBe(v1Label);
      expect(publishedSnap.syncState.activeAttemptId).toBeNull();

      // 6. listInstalledPlugins scans active project `.pressmake/plugins` + optional `userPluginRoots`
      const projPluginDir = path.join(projectDir, ".pressmake", "plugins", "demo-skill-pack");
      await mkdir(path.join(projPluginDir, "skills"), { recursive: true });
      await writeFile(path.join(projPluginDir, "skills", "juice.md"), "# Juice Skill\n", "utf8");
      await writeFile(
        path.join(projPluginDir, "pressmake-plugin.json"),
        JSON.stringify({
          schemaVersion: 1,
          id: "demo-skill-pack",
          name: "Demo Skill Pack",
          version: "1.0.0",
          permissions: ["read:workspace"],
          contributes: {
            skills: [{ slug: "juice-pack", entryPath: "skills/juice.md" }],
          },
        }),
        "utf8",
      );

      const userPluginRoot = path.join(root, "user-plugins");
      const badPluginDir = path.join(userPluginRoot, "broken-plugin");
      await mkdir(badPluginDir, { recursive: true });
      await writeFile(path.join(badPluginDir, "pressmake-plugin.json"), "{ not valid json", "utf8");

      const pluginsRes = await host.listInstalledPlugins({
        projectId,
        projectSessionId,
        userPluginRoots: [userPluginRoot],
      });
      expect(pluginsRes.plugins.map((p) => p.manifest.id)).toEqual(["demo-skill-pack"]);
      expect(pluginsRes.issues.length).toBeGreaterThanOrEqual(1);
      expect(pluginsRes.issues[0]!.code).toBe("invalid_manifest");

      // 7. Godot desktop RPCs: template check gracefully reports missing binary; export rejects non-godot-4 project
      const tplCheck = await host.checkGodotDesktopTemplates({
        platform: "macOS",
        arch: "universal",
      });
      expect(tplCheck.ok).toBe(false);
      if (!tplCheck.ok) {
        expect(tplCheck.code).toBe("GODOT_EXECUTABLE_MISSING");
        expect(tplCheck.guidance.length).toBeGreaterThan(0);
      }

      expect(
        ExportGodotDesktopRequestSchema.safeParse({
          projectId,
          revision: 1,
          platform: "Windows Desktop",
          outPath: path.join(exportDir, "win.zip"),
        }).success,
      ).toBe(true);

      await expect(
        host.exportGodotDesktop(
          {
            projectId,
            projectSessionId,
            revision: 1,
            platform: "macOS",
            outPath: path.join(exportDir, "game-macos.zip"),
          },
          exportDir,
        ),
      ).rejects.toThrow(/only supported for godot-4/i);
    } finally {
      await host.closeProject();
    }
  }, 120_000);
});
