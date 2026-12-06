import { randomBytes } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import { copyFile, mkdir, mkdtemp, readdir, readFile, rm, stat, symlink, utimes, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { afterEach, describe, expect, it, vi } from "vitest";
import { canonicalJson } from "@pressmake/protocol";
import { sha256FileStreaming, sha256Hex } from "@pressmake/protocol/node";
import { SandboxViolationError } from "./sandbox.js";
import {
  LocalCasStore,
  SOURCE_STAT_HASH_CACHE_MIN_BYTES,
  assertNoCaseEquivalentPaths,
  clearSourceStatHashCache,
  copyFileCowOrStream,
  copyTrackedWorkspace,
  getSourceStatHashCacheStats,
  runBoundedParallel,
} from "./store.js";

describe("CAS store hot-path performance, bounded parallelism & safety", () => {
  const dirs: string[] = [];

  async function makeTempDir(prefix = "pressmake-store-perf-"): Promise<string> {
    const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
    dirs.push(dir);
    return dir;
  }

  afterEach(async () => {
    while (dirs.length > 0) {
      await rm(dirs.pop()!, { recursive: true, force: true });
    }
  });

  it("readSourceFile is O(1) on a 32 MiB sealed snapshot without full-tree verifySealedSource, while preserving cryptographic & symlink checks", async () => {
    const root = await makeTempDir();
    const ws = path.join(root, "workspace");
    const casDir = path.join(root, "cas");
    await mkdir(path.join(ws, "assets", "models"), { recursive: true });
    await mkdir(path.join(ws, "src", "game"), { recursive: true });

    // 8 x 4 MiB = 32 MiB of binary GLB payloads + 40 small TS modules + 1 tiny index.html
    const chunk4m = randomBytes(4 * 1024 * 1024);
    for (let i = 0; i < 8; i++) {
      const buf = Buffer.from(chunk4m);
      buf[0] = i;
      await writeFile(path.join(ws, "assets", "models", `mesh-${i}.glb`), buf);
    }
    for (let i = 0; i < 40; i++) {
      await writeFile(path.join(ws, "src", "game", `mod-${i}.ts`), `export const mod${i} = ${i};\n`);
    }
    const indexContent = "<!doctype html><html><body><canvas id='game'></canvas></body></html>\n";
    await writeFile(path.join(ws, "index.html"), indexContent, "utf8");

    const store = new LocalCasStore(casDir);
    await store.init();
    const { sourceRev } = await store.snapshotSource(ws);

    const verifySpy = vi.spyOn(store, "verifySealedSource");

    const tReadStart = performance.now();
    const loaded = await store.readSourceFile(sourceRev, "index.html");
    const readMs = performance.now() - tReadStart;

    expect(loaded).toBe(indexContent);
    expect(await store.readSourceFile(sourceRev, "does-not-exist.ts")).toBeNull();
    expect(verifySpy).not.toHaveBeenCalled();

    verifySpy.mockRestore();

    const tVerifyStart = performance.now();
    await store.verifySealedSource(sourceRev);
    const verifyMs = performance.now() - tVerifyStart;

    // Repeated O(1) reads should remain well below a full 32 MiB tree verification
    const tReadBatchStart = performance.now();
    for (let i = 0; i < 5; i++) {
      expect(await store.readSourceFile(sourceRev, "index.html")).toBe(indexContent);
    }
    const avgReadMs = (performance.now() - tReadBatchStart) / 5;
    console.info(
      `[store-perf] 32 MiB snapshot: readSourceFile=${readMs.toFixed(2)}ms (5-run avg=${avgReadMs.toFixed(2)}ms) vs verifySealedSource=${verifyMs.toFixed(2)}ms`,
    );
    expect(avgReadMs).toBeLessThan(verifyMs);

    // Target blob tampering MUST still be caught cryptographically by readSourceFile!
    const indexHash = sha256Hex(Buffer.from(indexContent, "utf8"));
    const indexBlobPath = path.join(store.blobsDir, indexHash.slice(0, 2), indexHash);
    const origBlob = await readFile(indexBlobPath);
    const tampered = Buffer.from(origBlob);
    tampered[0] = tampered[0]! ^ 0xff;
    await writeFile(indexBlobPath, tampered);
    await expect(store.readSourceFile(sourceRev, "index.html")).rejects.toThrow(/integrity mismatch/i);
    await writeFile(indexBlobPath, origBlob);
    expect(await store.readSourceFile(sourceRev, "index.html")).toBe(indexContent);

    // Manifest tampering MUST still be caught cryptographically!
    const manifestPath = path.join(store.sourcesDir, sourceRev, "source-manifest.json");
    const origManifest = await readFile(manifestPath, "utf8");
    await writeFile(manifestPath, origManifest.replace("index.html", "index.htm2"), "utf8");
    await expect(store.readSourceFile(sourceRev, "index.html")).rejects.toThrow(/manifest digest mismatch/i);
    await writeFile(manifestPath, origManifest, "utf8");

    // Symlink replacement of sourceRev directory MUST still be rejected!
    const outside = path.join(root, "outside-src");
    const srcDir = path.join(store.sourcesDir, sourceRev);
    await mkdir(outside);
    await rm(srcDir, { recursive: true, force: true });
    await symlink(outside, srcDir, process.platform === "win32" ? "junction" : "dir");
    await expect(store.readSourceFile(sourceRev, "index.html")).rejects.toThrow(/symlink\/junction/i);
  });

  it("benchmarks bounded-parallel verifySealedSource, materializeSource (with macOS APFS CoW), copyTrackedWorkspace & verifySealedArtifact", async () => {
    const root = await makeTempDir();
    const ws = path.join(root, "ws-parallel");
    const casDir = path.join(root, "cas");
    const extStaging = path.join(root, "ext-staging");
    const copyDest = path.join(root, "ws-copy");
    await mkdir(path.join(ws, "assets", "models"), { recursive: true });
    await mkdir(path.join(ws, "assets", "textures", "env"), { recursive: true });
    await mkdir(path.join(ws, "src", "game", "systems"), { recursive: true });

    // Mix of >= 1 MiB binary blobs (exercising macOS /bin/cp -c CoW clones) and small files
    const chunk2m = randomBytes(2 * 1024 * 1024);
    for (let i = 0; i < 8; i++) {
      const buf = Buffer.from(chunk2m);
      buf[0] = i;
      await writeFile(path.join(ws, "assets", "models", `car-${i}.glb`), buf);
    }
    for (let i = 0; i < 60; i++) {
      const sub = i % 2 === 0 ? ["src", "game", "systems"] : ["assets", "textures", "env"];
      await writeFile(path.join(ws, ...sub, `item-${i}.dat`), `payload-${i}-${"a".repeat(2048)}\n`);
    }
    await writeFile(path.join(ws, "index.html"), "<!doctype html><html><body>ok</body></html>\n");

    const store = new LocalCasStore(casDir);
    await store.init();

    const tSnap = performance.now();
    const { sourceRev, fileCount } = await store.snapshotSource(ws);
    const snapMs = performance.now() - tSnap;
    expect(fileCount).toBe(69);

    const tVerify = performance.now();
    await store.verifySealedSource(sourceRev);
    const verifyMs = performance.now() - tVerify;

    const tStage = performance.now();
    const staging = await store.createIsolatedStagingFromSourceRev(sourceRev, {
      externalBaseDir: extStaging,
    });
    const stageMs = performance.now() - tStage;
    try {
      if (process.platform === "darwin") {
        expect(staging.materializationMode).toBe("cow");
      }
      await expect(store.verifyWorkspaceMatchesSourceRev(staging.stagingWorkspace, sourceRev)).resolves.toBeUndefined();

      // Mutating a CoW-materialized file MUST NEVER corrupt the underlying CAS blob!
      await writeFile(path.join(staging.stagingWorkspace, "assets", "models", "car-0.glb"), "mutated");
      await expect(store.verifySealedSource(sourceRev)).resolves.toBeDefined();
    } finally {
      await staging.cleanup();
    }

    const tCopy = performance.now();
    await copyTrackedWorkspace(ws, copyDest);
    const copyMs = performance.now() - tCopy;
    await expect(store.verifyWorkspaceMatchesSourceRev(copyDest, sourceRev)).resolves.toBeUndefined();

    const tSeal = performance.now();
    const sealed = await store.sealBuiltOutput({
      rawOutDir: ws,
      engineId: "three-3d",
      entry: "index.html",
      servingProfile: "standard-static",
      durationMs: 1,
    });
    const sealMs = performance.now() - tSeal;

    const tVerifyArt = performance.now();
    await store.verifySealedArtifact(sealed.artifactDigestHex);
    const verifyArtMs = performance.now() - tVerifyArt;

    console.info(
      `[store-perf] 16 MiB / 69 files: snapshot=${snapMs.toFixed(1)}ms verifySource=${verifyMs.toFixed(1)}ms stage=${stageMs.toFixed(1)}ms copyWs=${copyMs.toFixed(1)}ms seal=${sealMs.toFixed(1)}ms verifyArt=${verifyArtMs.toFixed(1)}ms`,
    );

    // Parallel verifySealedArtifact MUST still catch single-byte corruption on disk!
    const targetArtFile = path.join(sealed.outDir, "assets", "models", "car-3.glb");
    const goodHash = (await sha256FileStreaming(targetArtFile)).sha256Hex;
    const goodBytes = await readFile(targetArtFile);
    const badBytes = Buffer.from(goodBytes);
    badBytes[12] = badBytes[12]! ^ 0xff;
    await writeFile(targetArtFile, badBytes);
    await expect(store.verifySealedArtifact(sealed.artifactDigestHex)).rejects.toThrow(/SHA-256 mismatch/i);
    await writeFile(targetArtFile, goodBytes);
    expect((await sha256FileStreaming(targetArtFile)).sha256Hex).toBe(goodHash);
    await expect(store.verifySealedArtifact(sealed.artifactDigestHex)).resolves.toMatchObject({ ok: true });
  });

  it("runBoundedParallel preserves order, enforces concurrency cap, and drains ALL started workers before throwing on abort or error", async () => {
    // 1. Order preservation + strict concurrency cap
    let active = 0;
    let maxActive = 0;
    const inputs = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9];
    const out = await runBoundedParallel(inputs, 3, async (item) => {
      active++;
      maxActive = Math.max(maxActive, active);
      await new Promise((r) => setTimeout(r, (10 - item) * 2));
      active--;
      return item * 10;
    });
    expect(maxActive).toBe(3);
    expect(active).toBe(0);
    expect(out).toEqual([0, 10, 20, 30, 40, 50, 60, 70, 80, 90]);

    // 2. Abort-drain safety: ALL started workers MUST finish before runBoundedParallel rejects
    const abortController = new AbortController();
    let inFlightOnAbort = 0;
    let startedOnAbort = 0;
    let finishedOnAbort = 0;
    const abortPromise = runBoundedParallel(
      Array.from({ length: 12 }, (_, i) => i),
      4,
      async () => {
        startedOnAbort++;
        inFlightOnAbort++;
        try {
          await new Promise((r) => setTimeout(r, 35));
        } finally {
          inFlightOnAbort--;
          finishedOnAbort++;
        }
      },
      abortController.signal,
    );
    await new Promise((r) => setTimeout(r, 8));
    expect(startedOnAbort).toBe(4);
    expect(inFlightOnAbort).toBe(4);
    abortController.abort(new Error("user cancelled"));
    await expect(abortPromise).rejects.toThrow(/user cancelled/);
    // Critical invariant: ZERO workers remain in flight at the moment caller cleanup would run!
    expect(inFlightOnAbort).toBe(0);
    expect(finishedOnAbort).toBe(4);
    expect(startedOnAbort).toBe(4);

    // 3. Error-drain safety: sibling workers MUST finish before the first error is thrown
    let inFlightOnError = 0;
    let startedOnError = 0;
    let finishedOnError = 0;
    const errPromise = runBoundedParallel(
      Array.from({ length: 12 }, (_, i) => i),
      4,
      async (item) => {
        startedOnError++;
        inFlightOnError++;
        try {
          if (item === 1) {
            await new Promise((r) => setTimeout(r, 5));
            throw new Error("boom-worker-1");
          }
          await new Promise((r) => setTimeout(r, 35));
        } finally {
          inFlightOnError--;
          finishedOnError++;
        }
      },
    );
    await expect(errPromise).rejects.toThrow("boom-worker-1");
    expect(inFlightOnError).toBe(0);
    expect(finishedOnError).toBe(4);
    expect(startedOnError).toBe(4);
  });

  it("rejects case-equivalent destination paths before copying and drains/cleans staging on AbortSignal", async () => {
    // 1. Unit tests for assertNoCaseEquivalentPaths
    expect(() => assertNoCaseEquivalentPaths(["assets/hero.png", "assets/hero2.png", "src/main.ts"])).not.toThrow();
    expect(() => assertNoCaseEquivalentPaths(["assets/Hero.png", "assets/hero.png"])).toThrow(SandboxViolationError);
    expect(() => assertNoCaseEquivalentPaths(["src/App", "src/app/main.ts"])).toThrow(SandboxViolationError);
    expect(() => assertNoCaseEquivalentPaths(["src/app/main.ts", "src/App"])).toThrow(SandboxViolationError);

    // 2. Crafted sealed source manifest with case-equivalent paths MUST be rejected BEFORE materializing files!
    const root = await makeTempDir();
    const casDir = path.join(root, "cas");
    const extStaging = path.join(root, "ext-case");
    const store = new LocalCasStore(casDir);
    await store.init();

    const contentA = Buffer.from("file-a", "utf8");
    const contentB = Buffer.from("file-b", "utf8");
    const hashA = sha256Hex(contentA);
    const hashB = sha256Hex(contentB);
    await mkdir(path.join(store.blobsDir, hashA.slice(0, 2)), { recursive: true });
    await mkdir(path.join(store.blobsDir, hashB.slice(0, 2)), { recursive: true });
    await writeFile(path.join(store.blobsDir, hashA.slice(0, 2), hashA), contentA);
    await writeFile(path.join(store.blobsDir, hashB.slice(0, 2), hashB), contentB);

    const manifest = {
      schemaVersion: 1 as const,
      files: [
        { path: "assets/Hero.png", sha256Hex: hashA, bytes: contentA.byteLength },
        { path: "assets/hero.png", sha256Hex: hashB, bytes: contentB.byteLength },
      ],
    };
    const manifestBytes = Buffer.from(canonicalJson(manifest), "utf8");
    const sourceRev = sha256Hex(manifestBytes);
    const srcDir = path.join(store.sourcesDir, sourceRev);
    await mkdir(srcDir, { recursive: true });
    await writeFile(path.join(srcDir, "source-manifest.json"), manifestBytes);
    await writeFile(
      path.join(srcDir, "sealed.json"),
      canonicalJson({ schemaVersion: 2, storageMode: "blobs", sourceRev }),
    );

    await expect(
      store.createIsolatedStagingFromSourceRev(sourceRev, { externalBaseDir: extStaging }),
    ).rejects.toThrow(SandboxViolationError);
    expect(await readdir(extStaging)).toEqual([]);

    // 3. Aborting createIsolatedStagingFromSourceRev cleanly cleans up external staging with zero leftover dirs
    const ws = path.join(root, "ws-abort");
    await mkdir(path.join(ws, "src"), { recursive: true });
    for (let i = 0; i < 30; i++) {
      await writeFile(path.join(ws, "src", `f-${i}.ts`), `export const f${i} = ${i};\n`);
    }
    const { sourceRev: cleanRev } = await store.snapshotSource(ws);
    const ac = new AbortController();
    const realVerify = store.verifySealedSource.bind(store);
    const spy = vi.spyOn(store, "verifySealedSource").mockImplementationOnce(async (rev, sig) => {
      const m = await realVerify(rev, sig);
      ac.abort(new Error("cancelled-after-verify"));
      return m;
    });
    const abortExt = path.join(root, "ext-abort");
    try {
      await expect(
        store.createIsolatedStagingFromSourceRev(cleanRev, { externalBaseDir: abortExt, signal: ac.signal }),
      ).rejects.toThrow(/cancelled-after-verify/);
    } finally {
      spy.mockRestore();
    }
    expect(await readdir(abortExt)).toEqual([]);
  });

  it("P1-3: copyFileCowOrStream safely falls back from COPYFILE_FICLONE on unsupported filesystems while preserving EEXIST protection", async () => {
    const root = await makeTempDir();
    const src = path.join(root, "source.glb");
    const payload = randomBytes(128 * 1024);
    await writeFile(src, payload);

    for (const errCode of ["EXDEV", "ENOTSUP", "EOPNOTSUPP", "ENOSYS", "EPERM", "EACCES", "EINVAL", "ENOTTY"] as const) {
      const dst = path.join(root, `fallback-${errCode}.glb`);
      const seenModes: Array<number | undefined> = [];
      const fallbackCopyImpl: typeof copyFile = async (from, to, mode) => {
        seenModes.push(mode);
        if (mode && (mode & (fsConstants.COPYFILE_FICLONE_FORCE | fsConstants.COPYFILE_FICLONE)) !== 0) {
          const err = new Error(`Simulated ${errCode}`) as NodeJS.ErrnoException;
          err.code = errCode;
          throw err;
        }
        return copyFile(from, to, mode);
      };

      const usedMode = await copyFileCowOrStream(src, dst, payload.byteLength, {
        copyFileImpl: fallbackCopyImpl,
      });
      expect(usedMode).toBe("copy");
      expect(seenModes).toContain(fsConstants.COPYFILE_EXCL | fsConstants.COPYFILE_FICLONE);
      expect(seenModes[seenModes.length - 1]).toBe(fsConstants.COPYFILE_EXCL);
      expect((await readFile(dst)).equals(payload)).toBe(true);
    }

    // Existing destination must still fail closed with EEXIST (never silently overwritten)
    const existingDst = path.join(root, "already-exists.glb");
    await writeFile(existingDst, "keep-me");
    await expect(copyFileCowOrStream(src, existingDst, payload.byteLength)).rejects.toMatchObject({
      code: "EEXIST",
    });
    expect(await readFile(existingDst, "utf8")).toBe("keep-me");

    const racedDst = path.join(root, "concurrent.glb");
    const outcomes = await Promise.allSettled([
      copyFileCowOrStream(src, racedDst, 2 * 1024 * 1024),
      copyFileCowOrStream(src, racedDst, 2 * 1024 * 1024),
    ]);
    expect(outcomes.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    expect(outcomes.find((result) => result.status === "rejected")).toMatchObject({ reason: { code: "EEXIST" } });
    expect(await readFile(racedDst)).toEqual(payload);
  });

  it("P1-3: reuses eligible file hashes and catches equal-size tampering with restored mtime", async () => {
    clearSourceStatHashCache();
    const root = await makeTempDir();
    const ws = path.join(root, "ws-cache");
    const copiedWs = path.join(root, "ws-copied");
    const casDir = path.join(root, "cas-cache");
    await mkdir(path.join(ws, "art-source"), { recursive: true });
    await mkdir(path.join(ws, "src"), { recursive: true });

    const bigAssetPath = path.join(ws, "art-source", "hero-raw.glb");
    const bigPayload = randomBytes(Math.max(256 * 1024, SOURCE_STAT_HASH_CACHE_MIN_BYTES * 2));
    await writeFile(bigAssetPath, bigPayload);
    await writeFile(path.join(ws, "src", "config.json"), '{"schemaVersion":1,"specs":[],"values":{"speed":1}}\n', "utf8");

    const store = new LocalCasStore(casDir);
    await store.init();

    const fileStats = await stat(bigAssetPath, { bigint: true });
    const eligible = process.platform !== "win32" && fileStats.dev !== 0n && fileStats.ino !== 0n &&
      fileStats.ctimeNs % 1_000_000n !== 0n;
    const currentMs = Number(fileStats.ctimeNs / 1_000_000n);
    const clock = vi.spyOn(Date, "now").mockReturnValue(currentMs);
    let snap1;
    let digest1;
    try {
      snap1 = await store.snapshotSource(ws);
      expect(getSourceStatHashCacheStats()).toMatchObject({ entries: 0, hits: 0, misses: 1 });
      clock.mockReturnValue(currentMs + 1_500);
      expect(await store.computeSourceDigest(ws)).toBe(snap1.sourceRev);
      const beforeRepeat = getSourceStatHashCacheStats();
      digest1 = await store.computeSourceDigest(ws);
      expect(getSourceStatHashCacheStats().hits).toBe(beforeRepeat.hits + (eligible ? 1 : 0));
      expect(getSourceStatHashCacheStats().misses).toBe(beforeRepeat.misses + (eligible ? 0 : 1));
    } finally {
      clock.mockRestore();
    }
    expect(digest1).toBe(snap1.sourceRev);
    const statsAfterDigest = getSourceStatHashCacheStats();

    await copyTrackedWorkspace(ws, copiedWs);
    const copiedSnap = await store.snapshotSource(copiedWs);
    expect(copiedSnap.sourceRev).toBe(snap1.sourceRev);
    const statsAfterCopySnap = getSourceStatHashCacheStats();
    expect(statsAfterCopySnap.misses).toBe(statsAfterDigest.misses + 1);

    // 3. Flip 1 SINGLE BYTE in-place (identical size) AND forge original mtime via utimes -> ctimeNs change MUST force rehash!
    const origStat = await stat(bigAssetPath);
    const tampered = Buffer.from(bigPayload);
    const midIdx = Math.floor(tampered.length / 2);
    tampered[midIdx] = (tampered[midIdx] ?? 0) ^ 0xff;
    await writeFile(bigAssetPath, tampered);
    await utimes(bigAssetPath, origStat.atime, origStat.mtime);

    const snap2 = await store.snapshotSource(ws);
    expect(snap2.sourceRev).not.toBe(snap1.sourceRev);
    const statsAfterTamper = getSourceStatHashCacheStats();
    expect(statsAfterTamper.misses).toBe(statsAfterCopySnap.misses + 1);
  });
});
