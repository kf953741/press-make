import { lstat, mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { sha256Hex } from "@pressmake/protocol/node";
import { afterEach, describe, expect, it } from "vitest";
import {
  AssetAttributionSchema,
  AssetLibraryKindSchema,
  LibraryAssetMetadataSchema,
  LibraryManifestSchema,
  classifyLibraryAssetKind,
  importAssetToUserLibrary,
  loadLibraryManifest,
  searchAssetLibrary,
  upsertCreditsMarkdown,
  useAssetFromLibrary,
} from "./asset-library.js";
import { encodePngRgba } from "./media-workshop.js";
import { SandboxViolationError, createRestrictedWorkspaceOps } from "./sandbox.js";

function makeTinyPng(r: number, g: number, b: number): Buffer {
  return encodePngRgba({
    width: 2,
    height: 2,
    rgba: new Uint8Array([
      r, g, b, 255, r, g, b, 255,
      r, g, b, 255, r, g, b, 255,
    ]),
  });
}

describe("@pressmake/core asset-library", () => {
  const dirs: string[] = [];
  afterEach(async () => {
    for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true });
  });

  it("validates schemas and classifies supported image, audio, and 3D asset extensions", () => {
    expect(classifyLibraryAssetKind("sprites/hero.PNG")).toBe("image");
    expect(classifyLibraryAssetKind("sprites/hero.webp")).toBe("image");
    expect(classifyLibraryAssetKind("sfx/jump.wav")).toBe("audio");
    expect(classifyLibraryAssetKind("bgm/loop.ogg")).toBe("audio");
    expect(classifyLibraryAssetKind("models/crate.glb")).toBe("model3d");
    expect(classifyLibraryAssetKind("scripts/main.ts")).toBeNull();

    expect(AssetLibraryKindSchema.parse("image")).toBe("image");
    expect(AssetLibraryKindSchema.safeParse("video").success).toBe(false);

    expect(AssetAttributionSchema.parse({
      license: "CC-BY-4.0",
      author: "Kenney",
      sourceUrl: "https://kenney.nl/assets",
      title: "Pixel Platformer",
    })).toEqual({
      license: "CC-BY-4.0",
      author: "Kenney",
      sourceUrl: "https://kenney.nl/assets",
      title: "Pixel Platformer",
    });
    expect(() => AssetAttributionSchema.parse({ license: "CC0", sourceUrl: "javascript:alert(1)" })).toThrow(/http/i);
    expect(() => AssetAttributionSchema.parse({ license: "" })).toThrow();

    const sha = sha256Hex(Buffer.from("abc"));
    const entry = LibraryAssetMetadataSchema.parse({
      id: "sprites/hero.png",
      sha256: sha,
      relPath: "sprites/hero.png",
      blobRelPath: `blobs/${sha}.png`,
      kind: "image",
      bytes: 3,
      tags: ["Pixel", "HERO", "pixel"],
      createdAt: "2026-12-01T00:00:00.000Z",
    });
    expect(entry.tags).toEqual(["pixel", "hero"]);
    expect(LibraryManifestSchema.parse({
      schemaVersion: 1,
      updatedAt: "2026-12-01T00:00:00.000Z",
      entries: [entry],
    }).entries).toHaveLength(1);
  });

  it("stores content-addressed SHA-256 blobs with deduplication and persists library.manifest.json", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "pm-asset-lib-"));
    dirs.push(root);
    const libraryDir = path.join(root, "userData", "library");
    const srcFile = path.join(root, "source-hero.png");
    const pngBytes = makeTinyPng(220, 80, 40);
    const expectedSha = sha256Hex(pngBytes);
    await writeFile(srcFile, pngBytes);

    expect(await loadLibraryManifest(libraryDir)).toBeNull();

    const imported1 = await importAssetToUserLibrary({
      libraryDir,
      sourcePath: srcFile,
      targetRelPath: "sprites/hero.png",
      tags: ["Pixel", "Character", "pixel"],
      attribution: {
        license: "CC-BY-4.0",
        author: "Studio Pixel",
        sourceUrl: "https://example.com/hero",
        title: "Red Hero",
      },
    });
    expect(imported1).toMatchObject({
      id: "sprites/hero.png",
      path: "sprites/hero.png",
      source: "library",
      kind: "image",
      bytes: pngBytes.byteLength,
      sha256: expectedSha,
      blobRelPath: `blobs/${expectedSha}.png`,
      tags: ["pixel", "character"],
    });

    const blobPath = path.join(libraryDir, "blobs", `${expectedSha}.png`);
    const firstStat = await lstat(blobPath, { bigint: true });

    // Importing identical bytes under another logical relPath deduplicates the immutable blob file on disk!
    const imported2 = await importAssetToUserLibrary({
      libraryDir,
      bytes: pngBytes,
      targetRelPath: "sprites/hero-alt.png",
      tags: ["alt", "character"],
    });
    expect(imported2.sha256).toBe(expectedSha);
    expect(imported2.blobRelPath).toBe(`blobs/${expectedSha}.png`);
    const secondStat = await lstat(blobPath, { bigint: true });
    expect(secondStat.ino).toBe(firstStat.ino);

    const blobs = await readdir(path.join(libraryDir, "blobs"));
    expect(blobs).toEqual([`${expectedSha}.png`]);

    const manifest = await loadLibraryManifest(libraryDir);
    expect(manifest).not.toBeNull();
    expect(manifest!.schemaVersion).toBe(1);
    expect(manifest!.entries.map((e) => e.relPath)).toEqual(["sprites/hero-alt.png", "sprites/hero.png"]);
  });

  it("rejects symlinks on library root, source files, blobs, and unsafe relative paths", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "pm-asset-lib-sym-"));
    dirs.push(root);
    const realLib = path.join(root, "real-lib");
    const symLib = path.join(root, "sym-lib");
    const realFile = path.join(root, "real.png");
    const symFile = path.join(root, "sym.png");
    const pngBytes = makeTinyPng(10, 200, 90);
    await mkdir(realLib, { recursive: true });
    await writeFile(realFile, pngBytes);
    await symlink(realLib, symLib);
    await symlink(realFile, symFile);

    await expect(importAssetToUserLibrary({
      libraryDir: symLib,
      bytes: pngBytes,
      targetRelPath: "sprites/a.png",
    })).rejects.toThrow(SandboxViolationError);

    await expect(importAssetToUserLibrary({
      libraryDir: realLib,
      sourcePath: symFile,
      targetRelPath: "sprites/a.png",
    })).rejects.toThrow(SandboxViolationError);

    await expect(loadLibraryManifest(symLib)).rejects.toThrow(SandboxViolationError);

    await expect(importAssetToUserLibrary({
      libraryDir: realLib,
      bytes: pngBytes,
      targetRelPath: "../escape.png",
    })).rejects.toThrow(/Unsafe|Invalid/i);

    // Symlinked blobs directory inside libraryDir is rejected
    const evilTarget = path.join(root, "evil-blobs");
    await mkdir(evilTarget, { recursive: true });
    await symlink(evilTarget, path.join(realLib, "blobs"));
    await expect(importAssetToUserLibrary({
      libraryDir: realLib,
      bytes: pngBytes,
      targetRelPath: "sprites/b.png",
    })).rejects.toThrow(SandboxViolationError);
  });

  it("searches workspace + indexed user library + legacy library dirs with tag/kind/query filtering", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "pm-asset-search-"));
    dirs.push(root);
    const wsDir = path.join(root, "ws");
    const userLib = path.join(root, "user-lib");
    const legacyLib = path.join(root, "legacy-lib");
    await mkdir(wsDir, { recursive: true });
    await mkdir(path.join(legacyLib, "tiles"), { recursive: true });
    const ops = createRestrictedWorkspaceOps(wsDir);

    const heroPng = makeTinyPng(255, 0, 0);
    const coinWav = Buffer.from("RIFF$" + "\0\0\0WAVEfmt ");
    await ops.writeBytes("assets/local-bg.png", heroPng);
    await writeFile(path.join(legacyLib, "tiles", "grass.png"), makeTinyPng(0, 200, 0));

    await importAssetToUserLibrary({
      libraryDir: userLib,
      bytes: heroPng,
      targetRelPath: "sprites/knight.png",
      tags: ["rpg", "hero"],
      attribution: { license: "CC0-1.0", author: "Kenney", title: "Knight Sprite" },
    });
    await importAssetToUserLibrary({
      libraryDir: userLib,
      bytes: coinWav,
      targetRelPath: "sfx/coin.wav",
      tags: ["arcade", "pickup"],
      attribution: { license: "CC-BY-4.0", author: "Freesound Author", title: "Coin Ding" },
    });

    const all = await searchAssetLibrary(ops, { libraryRoots: [userLib, legacyLib] });
    expect(all.map((e) => e.id)).toEqual([
      "ws:assets/local-bg.png",
      "lib0:sfx/coin.wav",
      "lib0:sprites/knight.png",
      "lib1:tiles/grass.png",
    ]);

    const byTag = await searchAssetLibrary(ops, { tag: "RPG", libraryRoots: [userLib, legacyLib] });
    expect(byTag.map((e) => e.id)).toEqual(["lib0:sprites/knight.png"]);

    const byKind = await searchAssetLibrary(ops, { kind: "audio", libraryRoots: [userLib, legacyLib] });
    expect(byKind.map((e) => e.id)).toEqual(["lib0:sfx/coin.wav"]);

    const byAuthorQuery = await searchAssetLibrary(ops, { query: "kenney", libraryRoots: [userLib, legacyLib] });
    expect(byAuthorQuery.map((e) => e.id)).toEqual(["lib0:sprites/knight.png"]);

    const limited = await searchAssetLibrary(ops, { libraryRoots: [userLib, legacyLib], limit: 2 });
    expect(limited).toHaveLength(2);
  });

  it("copies assets via useAssetFromLibrary, upserts and deduplicates CREDITS.md, and checks SHA-256 integrity", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "pm-asset-use-"));
    dirs.push(root);
    const wsDir = path.join(root, "ws");
    const userLib = path.join(root, "user-lib");
    const legacyLib = path.join(root, "legacy-lib");
    await mkdir(wsDir, { recursive: true });
    await mkdir(legacyLib, { recursive: true });
    const ops = createRestrictedWorkspaceOps(wsDir);

    const heroPng = makeTinyPng(40, 120, 240);
    const legacyPng = makeTinyPng(10, 180, 10);
    await writeFile(path.join(legacyLib, "tile.png"), legacyPng);
    const imported = await importAssetToUserLibrary({
      libraryDir: userLib,
      bytes: heroPng,
      targetRelPath: "sprites/hero.png",
      tags: ["hero"],
      attribution: {
        license: "CC-BY-4.0",
        author: "Ada | Dev",
        sourceUrl: "https://example.org/hero",
        title: "Blue Hero",
        notes: "Adapted for 2D",
      },
    });

    // Preserve custom user header/notes in CREDITS.md
    await ops.writeText("CREDITS.md", "# Game Credits\n\nSpecial thanks to playtesters.\n");

    const use1 = await useAssetFromLibrary(ops, {
      assetId: "lib0:sprites/hero.png",
      targetPath: "assets/hero.png",
      libraryRoots: [userLib, legacyLib],
    });
    expect(use1).toMatchObject({
      assetId: "lib0:sprites/hero.png",
      targetPath: "assets/hero.png",
      bytes: heroPng.byteLength,
      creditsUpdated: true,
      attribution: {
        license: "CC-BY-4.0",
        author: "Ada | Dev",
        sourceUrl: "https://example.org/hero",
        title: "Blue Hero",
        notes: "Adapted for 2D",
      },
    });
    expect((await ops.readBytes("assets/hero.png")).equals(heroPng)).toBe(true);

    const credits1 = await ops.readText("CREDITS.md");
    expect(credits1).toContain("Special thanks to playtesters.");
    expect(credits1).toContain("`assets/hero.png`");
    expect(credits1).toContain("CC-BY-4.0");
    expect(credits1).toContain("Ada \\| Dev");

    // Re-applying identical asset deduplicates CREDITS.md without adding a second row
    const use2 = await useAssetFromLibrary(ops, {
      assetId: "lib0:sprites/hero.png",
      targetPath: "assets/hero.png",
      libraryRoots: [userLib, legacyLib],
    });
    expect(use2.creditsUpdated).toBe(false);
    const credits2 = await ops.readText("CREDITS.md");
    expect(credits2).toBe(credits1);
    expect(credits2.match(/`assets\/hero\.png`/g)).toHaveLength(1);

    // Direct upsertCreditsMarkdown determinism + replacement by targetPath
    const updatedMd = upsertCreditsMarkdown(credits2, {
      targetPath: "assets/hero.png",
      sourceId: "lib0:sprites/hero.png",
      attribution: { license: "CC0-1.0", author: "Updated Author" },
    });
    expect(updatedMd.match(/`assets\/hero\.png`/g)).toHaveLength(1);
    expect(updatedMd).toContain("CC0-1.0");
    expect(updatedMd).toContain("Updated Author");
    expect(updatedMd).not.toContain("CC-BY-4.0");

    // writeCredits: false skips updating CREDITS.md
    const useNoCredits = await useAssetFromLibrary(ops, {
      assetId: "lib0:sprites/hero.png",
      targetPath: "assets/hero-copy.png",
      libraryRoots: [userLib, legacyLib],
      writeCredits: false,
    });
    expect(useNoCredits.creditsUpdated).toBe(false);
    expect(await ops.readText("CREDITS.md")).toBe(credits2);

    // Legacy library root asset without manifest copies cleanly with creditsUpdated=false
    const useLegacy = await useAssetFromLibrary(ops, {
      assetId: "lib1:tile.png",
      targetPath: "assets/tile.png",
      libraryRoots: [userLib, legacyLib],
    });
    expect(useLegacy).toEqual({
      assetId: "lib1:tile.png",
      targetPath: "assets/tile.png",
      bytes: legacyPng.byteLength,
      creditsUpdated: false,
    });
    expect((await ops.readBytes("assets/tile.png")).equals(legacyPng)).toBe(true);

    // Tampered immutable blob fails SHA-256 integrity verification
    const blobAbs = path.join(userLib, imported.blobRelPath!);
    const tampered = Buffer.from(await readFile(blobAbs));
    tampered[tampered.length - 1] = tampered[tampered.length - 1]! ^ 0xff;
    await writeFile(blobAbs, tampered);
    await expect(useAssetFromLibrary(ops, {
      assetId: "lib0:sprites/hero.png",
      targetPath: "assets/hero-bad.png",
      libraryRoots: [userLib],
    })).rejects.toThrow(/integrity mismatch|SHA-256/i);
  });
});

it("serializes attribution as literal Markdown and updates only standalone managed markers", () => {
  const start = "<!-- pressmake:credits:start -->";
  const end = "<!-- pressmake:credits:end -->";
  const untouched = `# Credits\n\nExample: ${start}\nAuthor's own notes\n${end} is also inline.\n`;
  const entry = {
    targetPath: "assets/safe.png",
    sourceId: "lib0:safe.png",
    attribution: {
      license: "CC-BY-4.0",
      title: "**literal**",
      author: "Ada | Dev",
      sourceUrl: "https://example.test/asset",
      notes: `${start}\r${end}\n[link](https://example.test) <b>raw</b> &#42;`,
    },
  };
  const first = upsertCreditsMarkdown(untouched, entry);
  expect(first.startsWith(untouched)).toBe(true);
  expect(first.split("\n").filter((line) => line === start || line === end)).toEqual([start, end]);
  const managed = first.slice(first.lastIndexOf(`\n${start}\n`));
  expect(managed).toContain("&#42;&#42;literal&#42;&#42;");
  expect(managed).toContain("Ada \\| Dev");
  expect(managed).toContain("https&#58;//example.test/asset");
  expect(managed).not.toMatch(/\r|<b>|\[link\]|\n<!-- pressmake:credits:start -->[^\n]/);
  expect(upsertCreditsMarkdown(first, entry)).toBe(first);
  const second = upsertCreditsMarkdown(first, { ...entry, targetPath: "assets/other.png" });
  expect(second.startsWith(untouched)).toBe(true);
  expect(second.match(/`assets\/safe\.png`/g)).toHaveLength(1);
  expect(second.match(/`assets\/other\.png`/g)).toHaveLength(1);
});
