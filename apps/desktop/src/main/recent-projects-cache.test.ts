import { mkdir, mkdtemp, readdir, rm, stat, symlink, utimes, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LocalLedger, encodePngRgba } from "@pressmake/core";
import { computeCoverDiskHash, measureProjectDiskBytes, RecentProjectsCache } from "./recent-projects-cache.js";
import {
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

/** Deterministic high-entropy RGBA PNG whose compressed byte length exceeds 190 KiB. */
function makeOversizedPng(width: number, height: number, seed: number): Buffer {
  const rgba = new Uint8Array(width * height * 4);
  let x = seed >>> 0;
  for (let i = 0; i < width * height; i++) {
    x = (Math.imul(x, 1664525) + 1013904223) >>> 0;
    rgba[i * 4] = x & 0xff;
    rgba[i * 4 + 1] = (x >>> 8) & 0xff;
    rgba[i * 4 + 2] = (x >>> 16) & 0xff;
    rgba[i * 4 + 3] = 255;
  }
  return encodePngRgba({ width, height, rgba });
}

async function createManagedFixtureProject(
  parentDir: string,
  slug: string,
  opts: {
    projectId: string;
    name: string;
    updatedAt: string;
    skeletonId?: string;
    coverBuffer?: Buffer;
    extraAssetBytes?: number;
  },
): Promise<string> {
  const projectDir = path.join(parentDir, slug);
  const metaDir = path.join(projectDir, ".pressmake");
  await mkdir(metaDir, { recursive: true });
  await writeFile(
    path.join(metaDir, "project.json"),
    JSON.stringify({
      projectId: opts.projectId,
      name: opts.name,
      engineId: "phaser-2d",
      skeletonId: opts.skeletonId ?? "blank",
      updatedAt: opts.updatedAt,
    }),
  );
  if (opts.coverBuffer) {
    await writeFile(path.join(metaDir, "cover.png"), opts.coverBuffer);
  }
  if (opts.extraAssetBytes) {
    await mkdir(path.join(projectDir, "assets"), { recursive: true });
    await writeFile(path.join(projectDir, "assets", "blob.bin"), Buffer.alloc(opts.extraAssetBytes, 7));
  }
  return projectDir;
}

describe("recent-projects-cache — fast rail mode, thumbnail/ledger caches, & symlink safety", () => {
  let root: string;
  let managedRoot: string;
  let userDataDir: string;
  let thumbCacheDir: string;
  let mediaDir: string;

  beforeEach(async () => {
    root = await mkdtemp(path.join(os.tmpdir(), "pressmake-recent-cache-"));
    managedRoot = path.join(root, "managed");
    userDataDir = path.join(root, "userData");
    thumbCacheDir = path.join(userDataDir, "cover-thumb-cache");
    mediaDir = path.join(root, "media");
    await mkdir(managedRoot, { recursive: true });
    await mkdir(mediaDir, { recursive: true });
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it("supports fast rail mode (skips diskBytes, limits covers to top N after recency sort) and full mode (exact diskBytes + all covers) without writing into project dirs", async () => {
    const templateCover = makeSolidPng(320, 180, 40, 140, 220);
    await writeFile(path.join(mediaDir, "tpl-sunlit-cove.png"), templateCover);

    const projectDirs: string[] = [];
    for (let i = 0; i < 12; i++) {
      const day = String(10 + i).padStart(2, "0");
      const dir = await createManagedFixtureProject(managedRoot, `proj-${i}`, {
        projectId: `proj-${i}`,
        name: `Game ${i}`,
        updatedAt: `2026-11-${day}T12:00:00.000Z`,
        skeletonId: "sunlit-cove",
        coverBuffer: i % 2 === 0 ? makeSolidPng(32, 32, i * 20, 100, 180) : undefined,
        extraAssetBytes: 4096,
      });
      projectDirs.push(dir);
    }

    const cache = new RecentProjectsCache();
    const recentStore = new RecentProjectsStore(path.join(root, "recent.json"));

    // 1. Fast rail mode: omit diskBytes, resolve covers ONLY for top 4 most-recent projects.
    const rail = await listAllProjects({
      canonicalManagedRoot: managedRoot,
      recentStore,
      templateMediaDirs: [mediaDir],
      includeDiskBytes: false,
      coverLimit: 4,
      coverCacheUserDataDir: userDataDir,
      cache,
    });
    expect(rail.projects).toHaveLength(12);
    // Most recent first (proj-11 down to proj-0)
    expect(rail.projects[0]?.projectId).toBe("proj-11");
    expect(rail.projects[11]?.projectId).toBe("proj-0");
    for (let i = 0; i < 12; i++) {
      expect(rail.projects[i]?.diskBytes).toBeUndefined();
      if (i < 4) {
        expect(rail.projects[i]?.coverDataUrl).toMatch(/^data:image\/png;base64,/);
      } else {
        expect(rail.projects[i]?.coverDataUrl).toBeNull();
      }
    }

    // Listing MUST NEVER write .pressmake/cover.* into user project directories.
    const oddMetaFiles = await readdir(path.join(projectDirs[11]!, ".pressmake"));
    expect(oddMetaFiles).toEqual(["project.json"]);

    // 2. Full mode (default): computes diskBytes and resolves covers for all 12 projects.
    const full = await listAllProjects({
      canonicalManagedRoot: managedRoot,
      recentStore,
      templateMediaDirs: [mediaDir],
      coverCacheUserDataDir: userDataDir,
      cache,
    });
    expect(full.projects).toHaveLength(12);
    for (const proj of full.projects) {
      expect(proj.diskBytes).toBeGreaterThanOrEqual(4096);
      expect(proj.coverDataUrl).toMatch(/^data:image\/png;base64,/);
    }
  });

  it("counts eligible project files beyond the former scan limit only in full mode", async () => {
    const dir = await createManagedFixtureProject(managedRoot, "many-files", {
      projectId: "many-files", name: "Many files", updatedAt: "2026-12-08T00:00:00Z",
    });
    const assets = path.join(dir, "assets");
    await mkdir(assets);
    const fileCount = 2501;
    for (let offset = 0; offset < fileCount; offset += 32) {
      await Promise.all(Array.from({ length: Math.min(32, fileCount - offset) }, (_, index) =>
        writeFile(path.join(assets, `${offset + index}.bin`), "x"),
      ));
    }
    const projectJson = await stat(path.join(dir, ".pressmake", "project.json"));
    const params = { canonicalManagedRoot: managedRoot, recentStore: new RecentProjectsStore(path.join(root, "recent.json")) };
    const rail = await listAllProjects({ ...params, includeDiskBytes: false, coverLimit: 0 });
    expect(rail.projects[0]?.diskBytes).toBeUndefined();
    const full = await listAllProjects({ ...params, includeDiskBytes: true });
    expect(full.projects[0]?.diskBytes).toBe(projectJson.size + fileCount);
  });

  it("caches oversized resized thumbnails in memory & userData disk cache, invalidates on mtime change, prunes bounded disk cache, and degrades gracefully on unwritable cache dir", async () => {
    const projectDir = path.join(managedRoot, "oversized-cover");
    const metaDir = path.join(projectDir, ".pressmake");
    await mkdir(metaDir, { recursive: true });
    const bigPngA = makeOversizedPng(360, 320, 42);
    expect(bigPngA.byteLength).toBeGreaterThan(190 * 1024);
    const coverPath = path.join(metaDir, "cover.png");
    await writeFile(coverPath, bigPngA);

    const cache1 = new RecentProjectsCache({ maxDiskFiles: 2 });
    const writeSpy1 = vi.spyOn(cache1, "writeDiskThumbnail");
    const url1 = await resolveProjectCoverDataUrl(projectDir, {
      persistThumbnail: false,
      coverCacheUserDataDir: userDataDir,
      cache: cache1,
    });
    expect(url1).toMatch(/^data:image\/png;base64,/);
    expect(writeSpy1).toHaveBeenCalledTimes(1);
    expect(cache1.coverMemorySize).toBe(1);

    const cachedFilesAfter1 = (await readdir(thumbCacheDir)).filter((f) => f.endsWith(".png"));
    expect(cachedFilesAfter1).toHaveLength(1);

    // 2nd call on same cache instance hits memory cache without disk read/write.
    const readDiskSpy1 = vi.spyOn(cache1, "readDiskThumbnail");
    const url2 = await resolveProjectCoverDataUrl(projectDir, {
      persistThumbnail: false,
      coverCacheUserDataDir: userDataDir,
      cache: cache1,
    });
    expect(url2).toBe(url1);
    expect(readDiskSpy1).not.toHaveBeenCalled();

    // 3rd call with a FRESH cache instance (simulated app restart) hits disk thumbnail cache without re-encoding!
    const cache2 = new RecentProjectsCache({ maxDiskFiles: 2 });
    const readDiskSpy2 = vi.spyOn(cache2, "readDiskThumbnail");
    const writeSpy2 = vi.spyOn(cache2, "writeDiskThumbnail");
    const url3 = await resolveProjectCoverDataUrl(projectDir, {
      persistThumbnail: false,
      coverCacheUserDataDir: userDataDir,
      cache: cache2,
    });
    expect(url3).toBe(url1);
    expect(readDiskSpy2).toHaveBeenCalledTimes(1);
    expect(writeSpy2).not.toHaveBeenCalled();

    // Modify source cover & bump mtime -> invalidates both memory and disk caches.
    const bigPngB = makeOversizedPng(360, 320, 9999);
    await writeFile(coverPath, bigPngB);
    const future = new Date(Date.now() + 10_000);
    await utimes(coverPath, future, future);

    const url4 = await resolveProjectCoverDataUrl(projectDir, {
      persistThumbnail: false,
      coverCacheUserDataDir: userDataDir,
      cache: cache2,
    });
    expect(url4).toMatch(/^data:image\/png;base64,/);
    expect(url4).not.toBe(url1);
    expect(writeSpy2).toHaveBeenCalledTimes(1);

    // Write a 3rd oversized thumbnail with maxDiskFiles: 2 -> oldest cached .png is pruned!
    const bigPngC = makeOversizedPng(360, 320, 77777);
    await writeFile(coverPath, bigPngC);
    const future2 = new Date(Date.now() + 20_000);
    await utimes(coverPath, future2, future2);
    await resolveProjectCoverDataUrl(projectDir, {
      persistThumbnail: false,
      coverCacheUserDataDir: userDataDir,
      cache: cache2,
    });
    const cachedFilesAfterPrune = (await readdir(thumbCacheDir)).filter((f) => f.endsWith(".png"));
    expect(cachedFilesAfterPrune.length).toBeLessThanOrEqual(2);

    // Unwritable disk cache path (points to an existing file) degrades cleanly to memory-only.
    const blockedCachePath = path.join(root, "not-a-dir");
    await writeFile(blockedCachePath, "blocker", "utf8");
    const cache3 = new RecentProjectsCache();
    const urlDegraded = await resolveProjectCoverDataUrl(projectDir, {
      persistThumbnail: false,
      coverCacheUserDataDir: blockedCachePath,
      cache: cache3,
    });
    expect(urlDegraded).toMatch(/^data:image\/png;base64,/);
    expect((await stat(blockedCachePath)).isFile()).toBe(true);

    expect(await resolveProjectCoverDataUrl(projectDir, {
      persistThumbnail: false,
      coverCacheUserDataDir: projectDir,
      cache: new RecentProjectsCache(),
    })).toMatch(/^data:image\/png;base64,/);
    expect(await readdir(projectDir)).toEqual([".pressmake"]);
  });

  it("reserves the disk byte budget across overlapping writes and rejects invalid cache bytes and paths", async () => {
    const png = makeSolidPng(24, 24, 10, 20, 30);
    const cache = new RecentProjectsCache({ maxDiskFiles: 4, maxDiskBytes: png.length });
    const source = { canonicalPath: path.join(managedRoot, "cover.png"), mtimeKey: "10", size: 200_000 };
    const changedSize = { ...source, size: source.size + 1 };
    expect(computeCoverDiskHash(changedSize)).not.toBe(computeCoverDiskHash(source));
    await Promise.all([
      cache.writeDiskThumbnail(userDataDir, source, png),
      cache.writeDiskThumbnail(userDataDir, changedSize, png),
    ]);
    const filename = `${computeCoverDiskHash(changedSize)}.png`;
    expect(await readdir(thumbCacheDir)).toEqual([filename]);
    const probe = { stillOnly: true };
    await expect(cache.readDiskThumbnail(userDataDir, changedSize, png.length, probe))
      .resolves.toMatchObject({ extension: ".png", width: 24 });
    await expect(cache.readDiskThumbnail(userDataDir, changedSize, png.length - 1, probe)).resolves.toBeNull();
    await writeFile(path.join(thumbCacheDir, filename), Buffer.from("not a png"));
    await expect(cache.readDiskThumbnail(userDataDir, changedSize, png.length, probe)).resolves.toBeNull();

    const outside = path.join(root, "outside-cache");
    const linkedUserData = path.join(root, "linked-user-data");
    await mkdir(outside);
    await symlink(outside, linkedUserData, process.platform === "win32" ? "junction" : "dir");
    await expect(cache.writeDiskThumbnail(linkedUserData, source, png)).resolves.toBeUndefined();
    expect(await readdir(outside)).toEqual([]);

    await rm(thumbCacheDir, { recursive: true });
    await symlink(outside, thumbCacheDir, process.platform === "win32" ? "junction" : "dir");
    await writeFile(path.join(outside, filename), png);
    await expect(cache.readDiskThumbnail(userDataDir, changedSize, png.length, probe)).resolves.toBeNull();
    await expect(cache.writeDiskThumbnail(userDataDir, source, png)).resolves.toBeUndefined();
    expect(await readdir(outside)).toEqual([filename]);
  });

  it("caches SQLite ledger quick stats by ledger/WAL mtime+size and immediately invalidates on live writes", async () => {
    const projectDir = await createManagedFixtureProject(managedRoot, "ledger-proj", {
      projectId: "proj-ledger-cache",
      name: "Fallback Name",
      updatedAt: "2026-11-01T00:00:00.000Z",
    });
    const ledgerPath = path.join(projectDir, ".pressmake", "ledger.sqlite");
    const db = new LocalLedger(ledgerPath);
    db.createProject({
      projectId: "proj-ledger-cache",
      name: "Ledger Name V1",
      engineId: "phaser-2d",
      skeletonId: "blank",
      servingProfile: "standard-static",
      createdAt: "2026-11-02T00:00:00.000Z",
    });
    db.close();

    const cache = new RecentProjectsCache();
    const readFresh = vi.fn(() => ({ name: "Read1", previewRev: 1, revisionCount: 1 }));
    const first = await cache.readLedgerStatsCached(ledgerPath, "proj-ledger-cache", readFresh);
    const second = await cache.readLedgerStatsCached(ledgerPath, "proj-ledger-cache", readFresh);
    expect(first).toEqual({ name: "Read1", previewRev: 1, revisionCount: 1 });
    expect(second).toEqual({ name: "Read1", previewRev: 1, revisionCount: 1 });
    expect(readFresh).toHaveBeenCalledTimes(1);

    // Updating the WAL file invalidates cache immediately even if main ledger file didn't checkpoint yet!
    const walPath = `${ledgerPath}-wal`;
    await writeFile(walPath, Buffer.from("wal-frame-1"));
    readFresh.mockReturnValueOnce({ name: "Read2", previewRev: 2, revisionCount: 2 });
    const third = await cache.readLedgerStatsCached(ledgerPath, "proj-ledger-cache", readFresh);
    expect(third).toEqual({ name: "Read2", previewRev: 2, revisionCount: 2 });
    expect(readFresh).toHaveBeenCalledTimes(2);

    await writeFile(walPath, Buffer.from("longer-wal-frame"));
    cache.readLedgerStatsCached(ledgerPath, "proj-ledger-cache", readFresh);
    await rm(walPath);
    cache.readLedgerStatsCached(ledgerPath, "proj-ledger-cache", readFresh);
    expect(readFresh).toHaveBeenCalledTimes(4);
    await symlink(mediaDir, walPath, process.platform === "win32" ? "junction" : "dir");
    expect(() => cache.readLedgerStatsCached(ledgerPath, "proj-ledger-cache", readFresh)).toThrow(/regular files/);
    expect(readFresh).toHaveBeenCalledTimes(4);
    await rm(walPath);

    // Updating ledger.sqlite directly also invalidates cache!
    const db2 = new LocalLedger(ledgerPath);
    db2.renameProject("proj-ledger-cache", "Ledger Name V2", "2026-11-05T00:00:00.000Z");
    db2.close();
    const listed = await listAllProjects({
      canonicalManagedRoot: managedRoot,
      recentStore: new RecentProjectsStore(path.join(root, "recent.json")),
      includeDiskBytes: false,
      coverLimit: 0,
      cache: new RecentProjectsCache(),
    });
    expect(listed.projects[0]?.name).toBe("Ledger Name V2");
  });

  it("rejects symlinked covers with single-readdir discovery and scans external recents concurrently in deterministic order", async () => {
    const outsideSecret = path.join(root, "secret.png");
    await writeFile(outsideSecret, makeSolidPng(32, 32, 255, 0, 0));

    const symlinkProj = await createManagedFixtureProject(managedRoot, "symlink-proj", {
      projectId: "proj-sym",
      name: "Symlink Test",
      updatedAt: "2026-12-05T00:00:00.000Z",
    });
    await mkdir(path.join(symlinkProj, "assets"), { recursive: true });
    await symlink(outsideSecret, path.join(symlinkProj, ".pressmake", "cover.png"));
    await symlink(outsideSecret, path.join(symlinkProj, "assets", "cover.png"));

    const safeCover = makeSolidPng(32, 32, 20, 200, 90);
    await writeFile(path.join(symlinkProj, "assets", "poster.png"), safeCover);
    const resolved = await resolveProjectCoverDataUrl(symlinkProj, {
      persistThumbnail: false,
      templateMediaDirs: [mediaDir],
    });
    expect(resolved).toBe(`data:image/png;base64,${safeCover.toString("base64")}`);

    // External recent projects (valid + missing) scanned with bounded concurrency.
    const extRoot = path.join(root, "external");
    await mkdir(extRoot, { recursive: true });
    const recentStore = new RecentProjectsStore(path.join(root, "recent-ext.json"));
    const extDirs: string[] = [];
    for (let i = 0; i < 8; i++) {
      const dir = await createManagedFixtureProject(extRoot, `ext-${i}`, {
        projectId: `ext-${i}`,
        name: `External ${i}`,
        updatedAt: `2026-12-0${(i % 8) + 1}T01:00:00.000Z`,
        coverBuffer: makeSolidPng(24, 24, 50 + i * 20, 120, 210),
      });
      extDirs.push(dir);
      await recentStore.record({
        workspaceDir: dir,
        projectId: `ext-${i}`,
        name: `External ${i}`,
        engineId: "phaser-2d",
        skeletonId: "blank",
        updatedAt: `2026-12-0${(i % 8) + 1}T01:00:00.000Z`,
      });
    }
    await recentStore.record({
      workspaceDir: path.join(extRoot, "deleted-ext"),
      projectId: "ext-missing",
      name: "Deleted External",
      engineId: "three-3d",
      skeletonId: "blank",
      updatedAt: "2026-12-09T00:00:00.000Z",
    });

    const listed = await listAllProjects({
      canonicalManagedRoot: managedRoot,
      recentStore,
      includeDiskBytes: false,
      coverLimit: 3,
      cache: new RecentProjectsCache(),
    });
    expect(listed.validExternalDirs.map((dir) => path.basename(dir))).toEqual(
      extDirs.map((dir) => path.basename(dir)).reverse(),
    );
    expect(listed.projects.find((p) => p.projectId === "ext-missing")?.missing).toBe(true);
    // Missing project is #1 by updatedAt, so top 3 NON-missing projects should still receive covers!
    const nonMissingWithCover = listed.projects.filter((p) => !p.missing && p.coverDataUrl !== null);
    expect(nonMissingWithCover).toHaveLength(3);
  });

  it("Red-Team #4: caches diskBytes by fast metadata fingerprint + TTL, invalidates immediately on file/ledger modification, and honors explicit refresh bypass", async () => {
    let clockMs = 1_000_000;
    const cache = new RecentProjectsCache({
      diskBytesTtlMs: 30_000,
      now: () => clockMs,
    });
    const projDir = await createManagedFixtureProject(managedRoot, "disk-cache-proj", {
      projectId: "proj-disk-cache",
      name: "Disk Cache Project",
      updatedAt: "2026-12-08T01:00:00.000Z",
    });
    await mkdir(path.join(projDir, "src"), { recursive: true });
    await mkdir(path.join(projDir, "assets"), { recursive: true });
    const srcFile = path.join(projDir, "src", "main.ts");
    await writeFile(srcFile, "export const v = 1;\n");

    const ledgerPath = path.join(projDir, ".pressmake", "ledger.sqlite");
    const initDb = new DatabaseSync(ledgerPath);
    try {
      initDb.exec(`
        CREATE TABLE projects (project_id TEXT PRIMARY KEY, name TEXT, preview_rev INTEGER, updated_at TEXT);
        CREATE TABLE revisions (project_id TEXT, revision INTEGER);
      `);
      initDb.prepare("INSERT INTO projects VALUES (?, ?, ?, ?)").run(
        "proj-disk-cache",
        "Disk Cache Project",
        1,
        "2026-12-08T01:00:00.000Z",
      );
      initDb.prepare("INSERT INTO revisions VALUES (?, ?)").run("proj-disk-cache", 1);
    } finally {
      initDb.close();
    }

    const recentStore = new RecentProjectsStore(path.join(root, "recent-disk-cache.json"));

    // 1. Direct unit proof that second read hits cache (measureFresh invoked once) and TTL/bypass miss cleanly
    let measureCalls = 0;
    let fakeBytes = 10_000;
    const measureSpy = async () => {
      measureCalls += 1;
      const measured = await measureProjectDiskBytes(projDir);
      return { ...measured, bytes: fakeBytes };
    };
    expect(await cache.readDiskBytesCached(projDir, measureSpy)).toBe(10_000);
    expect(measureCalls).toBe(1);
    expect(cache.diskBytesMemorySize).toBe(1);

    // Within TTL & unchanged metadata -> cache hit (0 extra walks!)
    clockMs += 5_000;
    expect(await cache.readDiskBytesCached(projDir, measureSpy)).toBe(10_000);
    expect(measureCalls).toBe(1);

    // Explicit refresh bypasses cache immediately even within TTL
    fakeBytes = 12_345;
    expect(await cache.readDiskBytesCached(projDir, measureSpy, { bypassCache: true })).toBe(12_345);
    expect(measureCalls).toBe(2);

    // Advancing clock past TTL invalidates cache
    clockMs += 31_000;
    fakeBytes = 14_000;
    expect(await cache.readDiskBytesCached(projDir, measureSpy)).toBe(14_000);
    expect(measureCalls).toBe(3);

    // 2. End-to-end listAllProjects proof: real directory size cached, then invalidated on:
    //    (a) in-place file overwrite, (b) new file added in assets/, (c) ledger write, (d) explicit refresh
    cache.clear();
    const firstList = await listAllProjects({
      canonicalManagedRoot: managedRoot,
      recentStore,
      includeDiskBytes: true,
      cache,
    });
    const baseBytes = firstList.projects[0]?.diskBytes ?? 0;
    expect(baseBytes).toBeGreaterThan(0);

    // (a) Overwrite existing src/main.ts with +4096 bytes -> cache MUST invalidate and reflect real size
    const extraSrc = Buffer.alloc(4096, 65);
    await writeFile(srcFile, Buffer.concat([Buffer.from("export const v = 2;\n"), extraSrc]));
    const afterSrcEdit = await listAllProjects({
      canonicalManagedRoot: managedRoot,
      recentStore,
      includeDiskBytes: true,
      cache,
    });
    const bytesAfterSrc = afterSrcEdit.projects[0]?.diskBytes ?? 0;
    expect(bytesAfterSrc).toBeGreaterThanOrEqual(baseBytes + 4096);

    // (b) Add new file inside assets/ -> assets/ dir mtime invalidates cache immediately
    const assetPayload = Buffer.alloc(8192, 66);
    await writeFile(path.join(projDir, "assets", "hero-mesh.bin"), assetPayload);
    const afterAssetAdd = await listAllProjects({
      canonicalManagedRoot: managedRoot,
      recentStore,
      includeDiskBytes: true,
      cache,
    });
    const bytesAfterAsset = afterAssetAdd.projects[0]?.diskBytes ?? 0;
    expect(bytesAfterAsset).toBe(bytesAfterSrc + 8192);

    // (c) Modify ledger.sqlite -> ledger signature invalidates cache immediately
    const updateDb = new DatabaseSync(ledgerPath);
    try {
      updateDb.exec("CREATE TABLE extra_blob (data BLOB);");
      updateDb.prepare("INSERT INTO extra_blob VALUES (?)").run(Buffer.alloc(16384, 7));
    } finally {
      updateDb.close();
    }
    const afterLedgerWrite = await listAllProjects({
      canonicalManagedRoot: managedRoot,
      recentStore,
      includeDiskBytes: true,
      cache,
    });
    expect(afterLedgerWrite.projects[0]?.diskBytes ?? 0).toBeGreaterThan(bytesAfterAsset);

    // (d) A deeply nested write, including to old files, invalidates the cached measurement.
    const deepDir = path.join(projDir, "nested", "a", "b");
    await mkdir(deepDir, { recursive: true });
    const deepFile = path.join(deepDir, "deep.dat");
    await writeFile(deepFile, Buffer.alloc(6000, 9));
    const beforeDeepEdit = await listAllProjects({ canonicalManagedRoot: managedRoot, recentStore, cache });
    await writeFile(deepFile, Buffer.alloc(9000, 9));
    const afterDeepEdit = await listAllProjects({ canonicalManagedRoot: managedRoot, recentStore, cache });
    expect(afterDeepEdit.projects[0]?.diskBytes).toBe(beforeDeepEdit.projects[0]!.diskBytes! + 3000);

    // An external symlink contributes no bytes, including after an explicit refresh.
    const outside = path.join(root, "outside");
    await mkdir(outside);
    await writeFile(path.join(outside, "outside.dat"), Buffer.alloc(12000));
    await symlink(outside, path.join(deepDir, "linked"), process.platform === "win32" ? "junction" : "dir");
    const afterExplicitRefresh = await listAllProjects({
      canonicalManagedRoot: managedRoot,
      recentStore,
      includeDiskBytes: true,
      bypassDiskBytesCache: true,
      cache,
    });
    expect(afterExplicitRefresh.projects[0]?.diskBytes).toBe(afterDeepEdit.projects[0]?.diskBytes);
  });
});
