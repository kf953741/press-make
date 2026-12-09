import { createHash } from "node:crypto";
import { linkSync } from "node:fs";
import { mkdir, mkdtemp, readFile, readdir, rm, stat, symlink, truncate, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { encodePngRgba } from "@pressmake/core";
import { CANONICAL_TEMPLATE_CATALOG, PlaytestEvidenceSchema } from "@pressmake/protocol";
import {
  KNOWN_TEMPLATE_COVER_FILES,
  RecentProjectsStore,
  listAllProjects,
  resolveProjectCoverDataUrl,
} from "./recent-projects.js";
import { RecentProjectsCache } from "./recent-projects-cache.js";
import { writeProjectCoverFile } from "./project-cover-files.js";

vi.mock("node:fs", async (importOriginal) => {
  const fs = await importOriginal<typeof import("node:fs")>();
  return { ...fs, linkSync: vi.fn(fs.linkSync) };
});

function makeSolidPng(width: number, height: number, r: number, g: number, b: number): Buffer {
  const rgba = new Uint8Array(width * height * 4);
  for (let i = 0; i < width * height; i++) {
    rgba[i * 4] = r;
    rgba[i * 4 + 1] = g;
    rgba[i * 4 + 2] = b;
    rgba[i * 4 + 3] = 255;
  }
  return encodePngRgba({ width, height, rgba });
}

const REAL_WEBP_COVER = new URL("../../../workbench/src/media/tpl-toy-warehouse-night-race.webp", import.meta.url);

function padWebpToBytes(source: Buffer, bytes: number): Buffer {
  const padding = Buffer.alloc(bytes - source.length);
  padding.write("JUNK");
  padding.writeUInt32LE(padding.length - 8, 4);
  const padded = Buffer.concat([source, padding]);
  padded.writeUInt32LE(padded.length - 8, 4);
  return padded;
}

function makeAnimatedVp8xWebp(width: number, height: number): Buffer {
  const vp8x = Buffer.alloc(10);
  vp8x[0] = 0x02; // animation bit set
  vp8x.writeUIntLE(width - 1, 4, 3);
  vp8x.writeUIntLE(height - 1, 7, 3);
  const riffSize = 4 + 8 + vp8x.length;
  const out = Buffer.alloc(8 + riffSize);
  out.write("RIFF", 0, "ascii");
  out.writeUInt32LE(riffSize, 4);
  out.write("WEBP", 8, "ascii");
  out.write("VP8X", 12, "ascii");
  out.writeUInt32LE(vp8x.length, 16);
  vp8x.copy(out, 20);
  return out;
}

describe("recent-projects cover resolution & thumbnail persistence", () => {
  let root: string;
  let mediaDir: string;

  beforeEach(async () => {
    root = await mkdtemp(path.join(os.tmpdir(), "pressmake-recent-covers-"));
    mediaDir = path.join(root, "media");
    await mkdir(mediaDir, { recursive: true });
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it("maps every canonical built-in template to a known cover filename", () => {
    for (const tpl of CANONICAL_TEMPLATE_CATALOG) {
      expect(KNOWN_TEMPLATE_COVER_FILES[tpl.skeletonId]).toMatch(/^tpl-[a-z0-9-]+\.(png|webp)$/);
    }
  });

  it("prioritizes .pressmake/cover.png over template covers and project assets without overwriting", async () => {
    const projectDir = path.join(root, "proj-priority");
    await mkdir(path.join(projectDir, ".pressmake"), { recursive: true });
    await mkdir(path.join(projectDir, "assets"), { recursive: true });

    const explicitCover = makeSolidPng(16, 16, 220, 40, 60);
    const templateCover = makeSolidPng(320, 180, 30, 120, 220);
    await writeFile(path.join(projectDir, ".pressmake", "cover.png"), explicitCover);
    await writeFile(path.join(mediaDir, "tpl-sunlit-cove.png"), templateCover);

    const url = await resolveProjectCoverDataUrl(projectDir, {
      skeletonId: "sunlit-cove",
      templateMediaDirs: [mediaDir],
    });
    expect(url).toBe(`data:image/png;base64,${explicitCover.toString("base64")}`);
  });

  it("matches known template cover over tiny built-in 128x72 placeholder backdrop and auto-persists thumbnail", async () => {
    const projectDir = path.join(root, "proj-template-fallback");
    await mkdir(path.join(projectDir, ".pressmake"), { recursive: true });
    await mkdir(path.join(projectDir, "assets"), { recursive: true });

    const tinyPlaceholder = makeSolidPng(128, 72, 10, 10, 10);
    const highResTemplate = makeSolidPng(360, 202, 24, 150, 195);
    await writeFile(path.join(projectDir, "assets", "title-backdrop.png"), tinyPlaceholder);
    await writeFile(path.join(mediaDir, "tpl-sunlit-cove.png"), highResTemplate);

    const url = await resolveProjectCoverDataUrl(projectDir, {
      skeletonId: "sunlit-cove",
      templateMediaDirs: [mediaDir],
      persistThumbnail: true,
    });
    expect(url).toBe(`data:image/png;base64,${highResTemplate.toString("base64")}`);

    const persisted = await readFile(path.join(projectDir, ".pressmake", "cover.png"));
    expect(persisted.equals(highResTemplate)).toBe(true);
  });

  it("prefers custom high-res project artwork (>=240px) over template fallback", async () => {
    const projectDir = path.join(root, "proj-custom-art");
    await mkdir(path.join(projectDir, ".pressmake"), { recursive: true });
    await mkdir(path.join(projectDir, "assets"), { recursive: true });

    const customArt = makeSolidPng(320, 180, 240, 175, 45);
    const templateCover = makeSolidPng(320, 180, 30, 120, 220);
    await writeFile(path.join(projectDir, "assets", "title-backdrop.png"), customArt);
    await writeFile(path.join(mediaDir, "tpl-sunlit-cove.png"), templateCover);

    const url = await resolveProjectCoverDataUrl(projectDir, {
      skeletonId: "sunlit-cove",
      templateMediaDirs: [mediaDir],
      persistThumbnail: true,
    });
    expect(url).toBe(`data:image/png;base64,${customArt.toString("base64")}`);
    expect((await stat(path.join(projectDir, ".pressmake", "cover.png"))).size).toBe(customArt.byteLength);
  });

  it("returns null for blank projects with no assets so the rail renders titanium monograms", async () => {
    const managedRoot = path.join(root, "managed");
    const blankDir = path.join(managedRoot, "my-blank");
    await mkdir(path.join(blankDir, ".pressmake"), { recursive: true });
    await writeFile(
      path.join(blankDir, ".pressmake", "project.json"),
      JSON.stringify({
        projectId: "proj-blank-1",
        name: "Midnight Watchmaker",
        engineId: "phaser-2d",
        skeletonId: "blank",
        updatedAt: new Date().toISOString(),
      }),
    );

    const listed = await listAllProjects({
      canonicalManagedRoot: managedRoot,
      recentStore: new RecentProjectsStore(path.join(root, "recent.json")),
      templateMediaDirs: [mediaDir],
    });
    expect(listed.projects).toHaveLength(1);
    expect(listed.projects[0]?.coverDataUrl).toBeNull();
  });

  it("falls back to generic project assets for blank projects that generated custom art and rejects symlinked covers", async () => {
    const projectDir = path.join(root, "proj-blank-art");
    await mkdir(path.join(projectDir, ".pressmake"), { recursive: true });
    await mkdir(path.join(projectDir, "assets"), { recursive: true });

    const outsideSecret = makeSolidPng(16, 16, 255, 0, 0);
    const secretFile = path.join(root, "outside.png");
    await writeFile(secretFile, outsideSecret);
    await symlink(secretFile, path.join(projectDir, ".pressmake", "cover.png"));

    const generatedScene = makeSolidPng(200, 120, 90, 180, 140);
    await writeFile(path.join(projectDir, "assets", "forest-scene.png"), generatedScene);

    const url = await resolveProjectCoverDataUrl(projectDir, {
      skeletonId: "blank",
      templateMediaDirs: [mediaDir],
      persistThumbnail: false,
    });
    // Symlinked .pressmake/cover.png must be rejected; safe asset fallback is returned instead.
    expect(url).toBe(`data:image/png;base64,${generatedScene.toString("base64")}`);
  });

  it("skips damaged and oversized explicit covers before returning safe project artwork", async () => {
    const projectDir = path.join(root, "fallback");
    const metaDir = path.join(projectDir, ".pressmake");
    const assetsDir = path.join(projectDir, "assets");
    await mkdir(metaDir, { recursive: true });
    await mkdir(assetsDir);
    const image = makeSolidPng(320, 180, 140, 190, 210);
    const cover = path.join(metaDir, "cover.png");
    const options = { skeletonId: "constructor", templateMediaDirs: [mediaDir] };

    await writeFile(cover, image.subarray(0, image.length - 12));
    expect(await resolveProjectCoverDataUrl(projectDir, options)).toBeNull();

    await writeFile(cover, image);
    await truncate(cover, 16 * 1024 * 1024 + 1);
    await writeFile(path.join(assetsDir, "poster.png"), image);
    expect(await resolveProjectCoverDataUrl(projectDir, options)).toBe(`data:image/png;base64,${image.toString("base64")}`);
    expect((await stat(cover)).size).toBe(16 * 1024 * 1024 + 1);
  });

  it("refuses linked project, asset and metadata directories for cover IO", async () => {
    const projectDir = path.join(root, "project");
    const linkedProject = path.join(root, "linked-project");
    const outside = path.join(root, "unrelated");
    const image = makeSolidPng(320, 180, 100, 185, 230);
    const directoryLink = process.platform === "win32" ? "junction" : "dir";
    await mkdir(projectDir);
    await mkdir(outside);
    await writeFile(path.join(outside, "cover.png"), image);
    await writeFile(path.join(mediaDir, "tpl-sunlit-cove.png"), image);
    await symlink(outside, path.join(projectDir, "assets"), directoryLink);
    await symlink(outside, path.join(projectDir, ".pressmake"), directoryLink);
    await symlink(projectDir, linkedProject, directoryLink);

    const options = { templateMediaDirs: [mediaDir] };
    expect(await resolveProjectCoverDataUrl(projectDir, options)).toBeNull();
    expect(await resolveProjectCoverDataUrl(linkedProject, { ...options, skeletonId: "sunlit-cove" })).toBeNull();
    expect(await resolveProjectCoverDataUrl(projectDir, { ...options, skeletonId: "sunlit-cove" })).toMatch(/^data:image\/png;base64,/);
    await expect(writeProjectCoverFile(projectDir, ".jpg", image)).rejects.toThrow(/symlink/i);
    expect(await readdir(outside)).toEqual(["cover.png"]);
    expect(await readFile(path.join(outside, "cover.png"))).toEqual(image);
  });

  it("keeps the manual capture when listing and removes temporary thumbnails on publication failure", async () => {
    const projectDir = path.join(root, "capture");
    const metaDir = path.join(projectDir, ".pressmake");
    const template = makeSolidPng(320, 180, 100, 185, 230);
    const capture = makeSolidPng(320, 180, 200, 30, 40);
    await mkdir(metaDir, { recursive: true });
    await writeFile(path.join(mediaDir, "tpl-sunlit-cove.png"), template);
    const options = { skeletonId: "sunlit-cove", templateMediaDirs: [mediaDir] };

    vi.mocked(linkSync).mockImplementationOnce(() => { throw new Error("simulated publication failure"); });
    expect(await resolveProjectCoverDataUrl(projectDir, options)).toBe(`data:image/png;base64,${template.toString("base64")}`);
    expect(await readdir(metaDir)).toEqual([]);

    await Promise.all([
      resolveProjectCoverDataUrl(projectDir, options),
      writeProjectCoverFile(projectDir, ".png", capture),
    ]);
    expect(await readFile(path.join(metaDir, "cover.png"))).toEqual(capture);
    expect(await readdir(metaDir)).toEqual(["cover.png"]);
  });

  it("decodes every bundled cover candidate, including WebP covers", async () => {
    const projectDir = path.join(root, "templates");
    await mkdir(projectDir);
    for (const tpl of CANONICAL_TEMPLATE_CATALOG) {
      const url = await resolveProjectCoverDataUrl(projectDir, { skeletonId: tpl.skeletonId, persistThumbnail: false });
      expect(url, tpl.skeletonId).toMatch(/^data:image\/(png|webp);base64,/);
    }
  });

  it("prioritizes .pressmake/cloud-cover.webp (inline <= 192 KiB without decoding) over cloud-cover.png and cover.png", async () => {
    const projectDir = path.join(root, "proj-cloud-webp");
    const metaDir = path.join(projectDir, ".pressmake");
    await mkdir(metaDir, { recursive: true });

    const cloudWebp = padWebpToBytes(await readFile(REAL_WEBP_COVER), 192 * 1024);
    const cloudPng = makeSolidPng(64, 36, 40, 140, 240);
    const fallbackCoverPng = makeSolidPng(64, 36, 220, 80, 50);

    await writeFile(path.join(metaDir, "cloud-cover.webp"), cloudWebp);
    await writeFile(path.join(metaDir, "cloud-cover.png"), cloudPng);
    await writeFile(path.join(metaDir, "cover.png"), fallbackCoverPng);

    // 1. Compact <= 192 KiB cloud-cover.webp wins directly without decoding cover.png.
    expect(cloudWebp.byteLength).toBe(192 * 1024);
    const webpUrl = await resolveProjectCoverDataUrl(projectDir, {
      skeletonId: "blank",
      templateMediaDirs: [mediaDir],
    });
    expect(webpUrl).toBe(`data:image/webp;base64,${cloudWebp.toString("base64")}`);

    // 2. When cloud-cover.webp is absent, cloud-cover.png takes priority over cover.png.
    await rm(path.join(metaDir, "cloud-cover.webp"));
    const cloudPngUrl = await resolveProjectCoverDataUrl(projectDir, {
      skeletonId: "blank",
      templateMediaDirs: [mediaDir],
    });
    expect(cloudPngUrl).toBe(`data:image/png;base64,${cloudPng.toString("base64")}`);
  });

  it("falls back safely from symlinked, malformed, animated, or oversized .pressmake/cloud-cover.webp to .pressmake/cover.png", async () => {
    const projectDir = path.join(root, "proj-cloud-webp-fallback");
    const metaDir = path.join(projectDir, ".pressmake");
    await mkdir(metaDir, { recursive: true });

    const safeCoverPng = makeSolidPng(64, 36, 55, 195, 120);
    const expectedFallbackUrl = `data:image/png;base64,${safeCoverPng.toString("base64")}`;
    await writeFile(path.join(metaDir, "cover.png"), safeCoverPng);

    const cloudWebpPath = path.join(metaDir, "cloud-cover.webp");
    const realWebp = await readFile(REAL_WEBP_COVER);
    const resolve = () =>
      resolveProjectCoverDataUrl(projectDir, { skeletonId: "blank", templateMediaDirs: [mediaDir] });

    // 1. Symlink escape pointing to an outside valid WebP -> rejected, falls back to cover.png.
    const outsideWebp = path.join(root, "outside-secret.webp");
    await writeFile(outsideWebp, realWebp);
    await symlink(outsideWebp, cloudWebpPath);
    expect(await resolve()).toBe(expectedFallbackUrl);
    await rm(cloudWebpPath);

    // 2. SVG/HTML masquerading as cloud-cover.webp -> rejected by magic MIME probe, falls back.
    await writeFile(cloudWebpPath, "<svg/>", "utf8");
    expect(await resolve()).toBe(expectedFallbackUrl);
    await writeFile(cloudWebpPath, makeSolidPng(100, 100, 88, 5, 4));
    expect(await resolve()).toBe(expectedFallbackUrl);

    // 3. Animated WebP -> rejected by stillOnly probe, falls back.
    await writeFile(cloudWebpPath, makeAnimatedVp8xWebp(640, 360));
    expect(await resolve()).toBe(expectedFallbackUrl);

    // 4. Oversized dimensions (> 4096px) -> rejected by dimension probe, falls back.
    const hugeDimensions = Buffer.from(realWebp);
    hugeDimensions.writeUInt16LE(4097, 26);
    await writeFile(cloudWebpPath, hugeDimensions);
    expect(await resolve()).toBe(expectedFallbackUrl);

    // A valid RIFF header and dimensions are insufficient if the VP8 partition is invalid.
    const badPartition = Buffer.from(realWebp);
    badPartition.writeUIntLE(16, 20, 3);
    await writeFile(cloudWebpPath, badPartition);
    expect(await resolve()).toBe(expectedFallbackUrl);

    await writeFile(cloudWebpPath, padWebpToBytes(realWebp, 192 * 1024 + 2));
    expect(await resolve()).toBe(expectedFallbackUrl);

    await truncate(cloudWebpPath, 16 * 1024 * 1024 + 1);
    expect(await resolve()).toBe(expectedFallbackUrl);
  });

  it("skips an externally linked .pressmake directory and uses the local asset cover", async () => {
    const projectDir = path.join(root, "proj-linked-meta");
    const outside = path.join(root, "outside-meta");
    await mkdir(path.join(projectDir, "assets"), { recursive: true });
    await mkdir(outside);
    await writeFile(path.join(outside, "cloud-cover.webp"), await readFile(REAL_WEBP_COVER));
    await symlink(outside, path.join(projectDir, ".pressmake"), "junction");
    const fallback = makeSolidPng(64, 36, 55, 195, 120);
    await writeFile(path.join(projectDir, "assets", "title-backdrop.png"), fallback);
    expect(await resolveProjectCoverDataUrl(projectDir, { persistThumbnail: false }))
      .toBe(`data:image/png;base64,${fallback.toString("base64")}`);
  });

  function createEvidenceLedger(
    ledgerPath: string,
    opts: {
      projectId: string;
      previewRev: number | null;
      revisions: Array<{
        revision: number;
        artifactDigestHex: string;
        evidenceId: string;
        evidenceProjectId?: string;
        evidenceArtifactDigestHex?: string;
        evidenceJson: string;
      }>;
    },
  ): void {
    const db = new DatabaseSync(ledgerPath);
    try {
      db.exec(`
        CREATE TABLE projects (
          project_id TEXT PRIMARY KEY,
          name TEXT NOT NULL,
          preview_rev INTEGER,
          updated_at TEXT NOT NULL
        );
        CREATE TABLE playtest_evidence (
          evidence_id TEXT PRIMARY KEY,
          project_id TEXT NOT NULL,
          attempt_id TEXT NOT NULL DEFAULT '',
          artifact_digest_hex TEXT NOT NULL,
          verification_level TEXT NOT NULL,
          promotable INTEGER NOT NULL,
          evidence_json TEXT NOT NULL,
          created_at TEXT NOT NULL
        );
        CREATE TABLE revisions (
          project_id TEXT NOT NULL,
          revision INTEGER NOT NULL,
          artifact_digest_hex TEXT NOT NULL,
          evidence_id TEXT NOT NULL,
          PRIMARY KEY (project_id, revision)
        );
      `);
      db.prepare("INSERT INTO projects (project_id, name, preview_rev, updated_at) VALUES (?, ?, ?, ?)").run(
        opts.projectId,
        "Evidence Game",
        opts.previewRev,
        "2026-12-09T00:00:00.000Z",
      );
      for (const rev of opts.revisions) {
        db.prepare(
          "INSERT INTO playtest_evidence (evidence_id, project_id, attempt_id, artifact_digest_hex, verification_level, promotable, evidence_json, created_at) VALUES (?, ?, '', ?, 'full', 1, ?, ?)",
        ).run(
          rev.evidenceId,
          rev.evidenceProjectId ?? opts.projectId,
          rev.evidenceArtifactDigestHex ?? rev.artifactDigestHex,
          rev.evidenceJson,
          "2026-12-09T00:00:00.000Z",
        );
        db.prepare(
          "INSERT INTO revisions (project_id, revision, artifact_digest_hex, evidence_id) VALUES (?, ?, ?, ?)",
        ).run(opts.projectId, rev.revision, rev.artifactDigestHex, rev.evidenceId);
      }
    } finally {
      db.close();
    }
  }

  function makeValidEvidenceJson(opts: {
    evidenceId: string;
    artifactDigestHex: string;
    desktopAction?: { path: string; sha256Hex: string };
    desktopPlaying?: { path: string; sha256Hex: string };
    desktopAssertion?: { path: string; sha256Hex: string; passed?: boolean };
  }): string {
    const ev = PlaytestEvidenceSchema.parse({
      evidenceId: opts.evidenceId,
      artifactDigestHex: opts.artifactDigestHex,
      testSuiteVersion: "1.0.0",
      seed: 42,
      startSceneId: "main",
      hookDetected: true,
      verificationLevel: "gameplay_verified",
      promotable: true,
      environments: [
        {
          browserName: "chromium",
          browserVersion: "130.0.0.0",
          gpuBackend: "angle-metal",
          renderMode: "hardware",
          webgl2Available: true,
          viewportId: "desktop",
          viewportWidth: 1280,
          viewportHeight: 720,
        },
      ],
      assertions: opts.desktopAssertion
        ? [
            {
              id: "gameplay_playing_frame",
              viewportId: "desktop",
              name: "Desktop gameplay",
              mandatory: true,
              passed: opts.desktopAssertion.passed ?? true,
              screenshotPath: opts.desktopAssertion.path,
              screenshotSha256Hex: opts.desktopAssertion.sha256Hex,
              tick: 12,
            },
          ]
        : [
            {
              id: "boot_ok",
              viewportId: "desktop",
              name: "Boot",
              mandatory: true,
              passed: true,
            },
          ],
      contactSheetPaths: [],
      consoleErrors: [],
      pageErrors: [],
      durationMs: 250,
      ...(opts.desktopAction || opts.desktopPlaying
        ? {
            visualAssessment: {
              schemaVersion: 1,
              artifactDigestHex: opts.artifactDigestHex,
              rubricVersion: "v1",
              score0to100: 88,
              threshold0to100: 70,
              verdict: "ship",
              subscores: {
                heroSilhouette: 88,
                worldComposition: 88,
                lightingMaterials: 88,
                artCohesion: 88,
                motionEffects: 88,
                gameplayReadability: 88,
              },
              blockingIssues: [],
              viewportEvidence: [
                {
                  viewportId: "desktop",
                  telemetry: {
                    lookPreset: "harbor-daylight",
                    postProcessActive: true,
                    iblLoaded: true,
                    renderCapabilityTier: "high",
                  },
                  ...(opts.desktopPlaying
                    ? { playing: { path: opts.desktopPlaying.path, sha256Hex: opts.desktopPlaying.sha256Hex, tick: 8 } }
                    : {}),
                  ...(opts.desktopAction
                    ? { action: { path: opts.desktopAction.path, sha256Hex: opts.desktopAction.sha256Hex, tick: 16 } }
                    : {}),
                },
              ],
              createdAt: "2026-12-09T00:00:00.000Z",
            },
          }
        : {}),
      createdAt: "2026-12-09T00:00:00.000Z",
    });
    return JSON.stringify(ev);
  }

  it("returns selectable cold-start metadata without reading SQLite or resolving covers", async () => {
    const projectDir = path.join(root, "startup-project");
    const metaDir = path.join(projectDir, ".pressmake");
    await mkdir(metaDir, { recursive: true });
    await writeFile(path.join(metaDir, "project.json"), JSON.stringify({ projectId: "startup", name: "Startup Project" }));
    await writeFile(path.join(metaDir, "cover.png"), makeSolidPng(64, 36, 30, 180, 220));
    const cache = new RecentProjectsCache();
    const readLedger = vi.spyOn(cache, "readLedgerStatsCached").mockReturnValue({ previewRev: 3, revisionCount: 3 });
    const options = { canonicalManagedRoot: root, recentStore: new RecentProjectsStore(path.join(root, "recents.json")),
      includeDiskBytes: false, coverLimit: 0, cache };
    const cold = await listAllProjects({ ...options, metadataOnly: true });
    expect(cold.projects).toHaveLength(1);
    expect(cold.projects[0]).toMatchObject({ projectId: "startup", name: "Startup Project", coverDataUrl: null });
    expect(cold.projects[0]?.previewRev).toBeUndefined();
    expect(readLedger).not.toHaveBeenCalled();
    const hydrated = await listAllProjects(options);
    expect(hydrated.projects[0]).toMatchObject({ projectId: "startup", previewRev: 3, revisionCount: 3, coverDataUrl: null });
    expect(readLedger).toHaveBeenCalledTimes(1);
  });

  it("resolves Home covers from verified current-revision desktop evidence without faking template/generic assets or writing project files", async () => {
    const projectDir = path.join(root, "proj-home-evidence");
    const metaDir = path.join(projectDir, ".pressmake");
    const evDir = path.join(metaDir, "cas", "evidence", "att-1");
    await mkdir(evDir, { recursive: true });
    await mkdir(path.join(projectDir, "assets"), { recursive: true });

    // Put a generic asset and a template cover — Home mode MUST ignore both!
    await writeFile(path.join(projectDir, "assets", "hero-boat.png"), makeSolidPng(120, 90, 200, 100, 50));
    await writeFile(path.join(mediaDir, "tpl-sunlit-cove.png"), makeSolidPng(320, 180, 10, 40, 200));

    const v1Action = makeSolidPng(64, 36, 30, 180, 220);
    const v1Playing = makeSolidPng(64, 36, 40, 140, 190);
    const v2Action = makeSolidPng(64, 36, 220, 50, 90);
    const v1ActionSha = createHash("sha256").update(v1Action).digest("hex");
    const v1PlayingSha = createHash("sha256").update(v1Playing).digest("hex");
    const v2ActionSha = createHash("sha256").update(v2Action).digest("hex");
    await writeFile(path.join(evDir, "quality-desktop-action.png"), v1Action);
    await writeFile(path.join(evDir, "quality-desktop-playing.png"), v1Playing);
    await writeFile(path.join(evDir, "v2-action.png"), v2Action);

    const digest1 = "a".repeat(64);
    const digest2 = "b".repeat(64);
    const ledgerPath = path.join(metaDir, "ledger.sqlite");
    // Simulate rolled-back project where previewRev is 1 while revision 2 also exists.
    createEvidenceLedger(ledgerPath, {
      projectId: "proj-ev-1",
      previewRev: 1,
      revisions: [
        {
          revision: 1,
          artifactDigestHex: digest1,
          evidenceId: "ev-1",
          evidenceJson: makeValidEvidenceJson({
            evidenceId: "ev-1",
            artifactDigestHex: digest1,
            desktopAction: { path: "evidence/att-1/quality-desktop-action.png", sha256Hex: v1ActionSha },
            desktopPlaying: { path: "evidence/att-1/quality-desktop-playing.png", sha256Hex: v1PlayingSha },
          }),
        },
        {
          revision: 2,
          artifactDigestHex: digest2,
          evidenceId: "ev-2",
          evidenceJson: makeValidEvidenceJson({
            evidenceId: "ev-2",
            artifactDigestHex: digest2,
            desktopAction: { path: "evidence/att-1/v2-action.png", sha256Hex: v2ActionSha },
          }),
        },
      ],
    });

    const localCache = new RecentProjectsCache();
    const url = await resolveProjectCoverDataUrl(projectDir, {
      skeletonId: "sunlit-cove",
      templateMediaDirs: [mediaDir],
      coverPurpose: "home",
      projectId: "proj-ev-1",
      previewRev: 1,
      persistThumbnail: true, // Home must force no-write even if caller passed true!
      cache: localCache,
    });
    expect(url).toBe(`data:image/png;base64,${v1Action.toString("base64")}`);
    // Must not persist cover.png into the project directory
    const metaFiles = await readdir(metaDir);
    expect(metaFiles).not.toContain("cover.png");

    // Rollback check: asking for rev 2 when DB preview_rev is 1 must return null (no borrowing higher revision!).
    expect(
      await resolveProjectCoverDataUrl(projectDir, {
        skeletonId: "sunlit-cove",
        templateMediaDirs: [mediaDir],
        coverPurpose: "home",
        projectId: "proj-ev-1",
        previewRev: 2,
        cache: localCache,
      }),
    ).toBeNull();

    // v0 draft with no explicit/named cover must return null in Home mode (never borrow template or generic assets!).
    expect(
      await resolveProjectCoverDataUrl(projectDir, {
        skeletonId: "sunlit-cove",
        templateMediaDirs: [mediaDir],
        coverPurpose: "home",
        projectId: "proj-ev-1",
        previewRev: null,
        cache: localCache,
      }),
    ).toBeNull();
  });

  it("supports passed desktop assertion fallback with legacy relocated path and rejects tampered, corrupt, or escaping evidence", async () => {
    const projectDir = path.join(root, "proj-home-reloc");
    const metaDir = path.join(projectDir, ".pressmake");
    const evDir = path.join(metaDir, "cas", "evidence", "att-reloc");
    await mkdir(evDir, { recursive: true });

    const frame = makeSolidPng(80, 45, 70, 210, 120);
    const frameSha = createHash("sha256").update(frame).digest("hex");
    const framePath = path.join(evDir, "desktop-gameplay.png");
    await writeFile(framePath, frame);

    const digest = "c".repeat(64);
    const ledgerPath = path.join(metaDir, "ledger.sqlite");
    // 1. Legacy absolute path from moved project directory -> re-rooted safely inside evidence dir.
    createEvidenceLedger(ledgerPath, {
      projectId: "proj-reloc",
      previewRev: 1,
      revisions: [
        {
          revision: 1,
          artifactDigestHex: digest,
          evidenceId: "ev-reloc",
          evidenceJson: makeValidEvidenceJson({
            evidenceId: "ev-reloc",
            artifactDigestHex: digest,
            desktopAssertion: {
              path: "/old/location/proj/.pressmake/cas/evidence/att-reloc/desktop-gameplay.png",
              sha256Hex: frameSha,
            },
          }),
        },
      ],
    });
    const cache = new RecentProjectsCache();
    expect(
      await resolveProjectCoverDataUrl(projectDir, {
        coverPurpose: "home",
        projectId: "proj-reloc",
        previewRev: 1,
        cache,
      }),
    ).toBe(`data:image/png;base64,${frame.toString("base64")}`);

    // 2. Wrong digest (tampered evidence PNG) -> must return null.
    await writeFile(framePath, makeSolidPng(80, 45, 255, 0, 0));
    expect(
      await resolveProjectCoverDataUrl(projectDir, {
        coverPurpose: "home",
        projectId: "proj-reloc",
        previewRev: 1,
        cache,
      }),
    ).toBeNull();

    // 3. Corrupt PNG bytes matching digest -> must fail PNG decode and return null.
    const corrupt = Buffer.from("not-a-valid-png-payload");
    const corruptSha = createHash("sha256").update(corrupt).digest("hex");
    await writeFile(framePath, corrupt);
    await rm(ledgerPath);
    createEvidenceLedger(ledgerPath, {
      projectId: "proj-reloc",
      previewRev: 1,
      revisions: [
        {
          revision: 1,
          artifactDigestHex: digest,
          evidenceId: "ev-corrupt",
          evidenceJson: makeValidEvidenceJson({
            evidenceId: "ev-corrupt",
            artifactDigestHex: digest,
            desktopAssertion: {
              path: "evidence/att-reloc/desktop-gameplay.png",
              sha256Hex: corruptSha,
            },
          }),
        },
      ],
    });
    expect(
      await resolveProjectCoverDataUrl(projectDir, {
        coverPurpose: "home",
        projectId: "proj-reloc",
        previewRev: 1,
        cache,
      }),
    ).toBeNull();

    // 4. Out-of-bounds path traversal -> must return null.
    const outsidePng = makeSolidPng(40, 22, 12, 34, 56);
    const outsideSha = createHash("sha256").update(outsidePng).digest("hex");
    await writeFile(path.join(root, "escape.png"), outsidePng);
    await rm(ledgerPath);
    createEvidenceLedger(ledgerPath, {
      projectId: "proj-reloc",
      previewRev: 1,
      revisions: [
        {
          revision: 1,
          artifactDigestHex: digest,
          evidenceId: "ev-escape",
          evidenceJson: makeValidEvidenceJson({
            evidenceId: "ev-escape",
            artifactDigestHex: digest,
            desktopAssertion: {
              path: path.join(root, "escape.png"),
              sha256Hex: outsideSha,
            },
          }),
        },
      ],
    });
    expect(
      await resolveProjectCoverDataUrl(projectDir, {
        coverPurpose: "home",
        projectId: "proj-reloc",
        previewRev: 1,
        cache,
      }),
    ).toBeNull();
  });
});
