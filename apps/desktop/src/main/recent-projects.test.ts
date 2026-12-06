import { mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { encodePngRgba } from "@pressmake/core";
import { CANONICAL_TEMPLATE_CATALOG } from "@pressmake/protocol";
import {
  KNOWN_TEMPLATE_COVER_FILES,
  RecentProjectsStore,
  listAllProjects,
  resolveProjectCoverDataUrl,
} from "./recent-projects.js";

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
});
