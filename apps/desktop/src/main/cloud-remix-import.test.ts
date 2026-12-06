import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import http, { type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  CLOUD_API_ROUTES,
  CLOUD_UPLOAD_HEADERS,
  cloudFail,
  cloudOk,
  validateRemixAttributionRecord,
  type CloudRemixBundleManifest,
  type CloudRemixImportProgressEvent,
} from "@pressmake/cloud-contract";
import { LocalLedger, encodePngRgba } from "@pressmake/core";
import {
  CLOUD_REMIX_ATTRIBUTION_FILENAME,
  importCloudRemixProject,
  readWorkspaceRemixAttribution,
} from "./cloud-remix-import.js";
import type { RecentProjectRecord } from "./recent-projects.js";

const tempDirs: string[] = [];
const activeServers: http.Server[] = [];

afterEach(async () => {
  while (activeServers.length > 0) {
    const srv = activeServers.pop()!;
    srv.close();
    srv.closeAllConnections?.();
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true });
  }
});

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function sha256(buf: Buffer | string): string {
  return createHash("sha256").update(buf).digest("hex");
}

function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  const body = Buffer.from(JSON.stringify(payload), "utf8");
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": String(body.byteLength),
    connection: "close",
  });
  res.end(body);
}

async function startMockRemixServer(
  handler: (req: IncomingMessage, res: ServerResponse) => Promise<void> | void,
): Promise<{ origin: string; server: http.Server }> {
  const server = http.createServer((req, res) => {
    void Promise.resolve(handler(req, res)).catch((err) => {
      sendJson(res, 500, cloudFail("INTERNAL_ERROR", String(err)));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  activeServers.push(server);
  const port = (server.address() as AddressInfo).port;
  return { origin: `http://127.0.0.1:${port}`, server };
}

function makeTinyPng(): Buffer {
  const rgba = new Uint8Array(16 * 16 * 4);
  rgba.fill(200);
  return encodePngRgba({ width: 16, height: 16, rgba });
}

function makeValidRemixBundle(
  origin: string,
  releaseId: string,
  files: ReadonlyArray<{ readonly path: string; readonly buf: Buffer; readonly contentType: string }>,
  omittedPaths?: readonly string[],
): CloudRemixBundleManifest {
  const totalBytes = files.reduce((sum, f) => sum + f.buf.byteLength, 0);
  return {
    schemaVersion: 1,
    sourceReleaseId: releaseId,
    sourceTitle: "Neon Harbor",
    sourceDescription: "Cozy top-down harbor puzzle",
    sourceTags: ["puzzle", "cozy"],
    sourceEngineId: "phaser-2d",
    sourceServingProfile: "standard-static",
    sourceAuthor: {
      id: "usr_author_1",
      handle: "harbormaker",
      displayName: "Harbor Maker",
    },
    sourcePlayUrl: `${origin}/g/${releaseId}`,
    sourceProjectSlug: "neon-harbor",
    sourceProjectUrl: `${origin}/p/neon-harbor`,
    sourcePublishedAt: "2026-12-06T12:00:00.000Z",
    entry: "index.html",
    artifactDigestHex: "e".repeat(64),
    fileCount: files.length,
    totalBytes,
    files: files.map((f) => ({
      path: f.path,
      bytes: f.buf.byteLength,
      sha256Hex: sha256(f.buf),
      contentType: f.contentType,
      downloadUrl: CLOUD_API_ROUTES.releaseRemixFile(releaseId, f.path),
    })),
    ...(omittedPaths ? { omittedPaths } : {}),
  };
}

describe("cloud-remix-import zero-execution strict allowlist importer", () => {
  it("contains zero code execution primitives in cloud-remix-import.ts source", async () => {
    const thisDir = path.dirname(fileURLToPath(import.meta.url));
    const source = await readFile(path.join(thisDir, "cloud-remix-import.ts"), "utf8");
    const withoutComments = source
      .replace(/\/\*[\s\S]*?\*\//g, "")
      .replace(/\/\/.*$/gm, "");
    expect(withoutComments).not.toMatch(/\beval\s*\(/);
    expect(withoutComments).not.toMatch(/\bnew\s+Function\b/);
    expect(withoutComments).not.toMatch(/\bimport\s*\(/);
    expect(withoutComments).not.toMatch(/node:child_process|\bspawn\s*\(|\bexecFile\s*\(/);
    expect(withoutComments).not.toMatch(/\besbuild\b|\bBrowserWindow\b|\bwebContents\b/);
  });

  it("statically imports whitelisted files, initializes project.json + ledger.sqlite + remix-attribution.json, authorizes dir, and records recent project", async () => {
    const managedRoot = await makeTempDir("pm-remix-root-");
    const releaseId = "relremix01234567";
    const htmlBuf = Buffer.from(
      "<!doctype html><html><body><script>throw new Error('MUST NEVER EXECUTE');</script></body></html>",
    );
    const jsBuf = Buffer.from("export const boot = () => { process.exit(99); };\n");
    const cssBuf = Buffer.from("body { margin: 0; background: #101420; }\n");
    const pngBuf = makeTinyPng();

    const files = [
      { path: "index.html", buf: htmlBuf, contentType: "text/html; charset=utf-8" },
      { path: "src/game.js", buf: jsBuf, contentType: "text/javascript; charset=utf-8" },
      { path: "assets/style.css", buf: cssBuf, contentType: "text/css; charset=utf-8" },
      { path: "assets/sprites/boat.png", buf: pngBuf, contentType: "image/png" },
    ];
    const requestedFiles: string[] = [];

    const { origin } = await startMockRemixServer((req, res) => {
      const url = new URL(req.url ?? "/", origin);
      if (req.method === "GET" && url.pathname === CLOUD_API_ROUTES.releaseRemixBundle(releaseId)) {
        sendJson(
          res,
          200,
          cloudOk(makeValidRemixBundle(origin, releaseId, files, ["assets/decoder.wasm"])),
        );
        return;
      }
      const prefix = `/api/v1/releases/${releaseId}/remix-bundle/files/`;
      if (req.method === "GET" && url.pathname.startsWith(prefix)) {
        const relPath = url.pathname.slice(prefix.length);
        requestedFiles.push(relPath);
        const found = files.find((f) => f.path === relPath);
        if (!found) {
          sendJson(res, 404, cloudFail("RELEASE_NOT_FOUND", "File not found"));
          return;
        }
        res.writeHead(200, {
          "content-type": found.contentType,
          "content-length": String(found.buf.byteLength),
          [CLOUD_UPLOAD_HEADERS.sha256]: sha256(found.buf),
          "content-disposition": "attachment",
          "x-content-type-options": "nosniff",
          connection: "close",
        });
        res.end(found.buf);
        return;
      }
      sendJson(res, 404, cloudFail("INVALID_REQUEST", `Unexpected ${req.method} ${url.pathname}`));
    });

    const authorizedDirs: string[] = [];
    const recordedRecents: RecentProjectRecord[] = [];
    const progressEvents: CloudRemixImportProgressEvent[] = [];

    const result = await importCloudRemixProject({
      remixOpId: "remix-op-happy-1",
      releaseId,
      portalOrigin: origin,
      managedProjectsRoot: managedRoot,
      authorizeProjectDir: async (dir) => {
        authorizedDirs.push(dir);
      },
      recentProjects: {
        record: async (entry) => {
          recordedRecents.push(entry);
        },
      },
      onProgress: (ev) => progressEvents.push(ev),
    });

    expect(result.ok).toBe(true);
    expect(result.projectName).toBe("Neon Harbor (Remix)");
    expect(result.engineId).toBe("phaser-2d");
    expect(result.importedFiles).toBe(4);
    expect(result.importedBytes).toBe(
      htmlBuf.byteLength + jsBuf.byteLength + cssBuf.byteLength + pngBuf.byteLength,
    );
    expect(result.skippedPaths).toEqual(["assets/decoder.wasm"]);
    expect(requestedFiles).not.toContain("assets/decoder.wasm");

    // Verify all files written byte-identically on disk
    expect((await readFile(path.join(result.workspaceDir, "index.html"))).equals(htmlBuf)).toBe(true);
    expect((await readFile(path.join(result.workspaceDir, "src", "game.js"))).equals(jsBuf)).toBe(true);
    expect((await readFile(path.join(result.workspaceDir, "assets", "style.css"))).equals(cssBuf)).toBe(true);
    expect(
      (await readFile(path.join(result.workspaceDir, "assets", "sprites", "boat.png"))).equals(pngBuf),
    ).toBe(true);

    // Verify `.pressmake/project.json`, `ledger.sqlite`, and `remix-attribution.json`
    const projectJson = JSON.parse(
      await readFile(path.join(result.workspaceDir, ".pressmake", "project.json"), "utf8"),
    ) as Record<string, unknown>;
    expect(projectJson).toMatchObject({
      projectId: result.projectId,
      name: "Neon Harbor (Remix)",
      engineId: "phaser-2d",
      skeletonId: "blank",
      servingProfile: "standard-static",
    });

    const ledger = new LocalLedger(path.join(result.workspaceDir, ".pressmake", "ledger.sqlite"));
    try {
      const row = ledger.getProject(result.projectId);
      expect(row).not.toBeNull();
      expect(row?.name).toBe("Neon Harbor (Remix)");
      expect(row?.engineId).toBe("phaser-2d");
      const sync = ledger.getProjectSyncState(result.projectId);
      expect(sync?.baselineSourceRev).toMatch(/^[0-9a-f]{64}$/);
    } finally {
      ledger.close();
    }

    const attrRaw = JSON.parse(
      await readFile(
        path.join(result.workspaceDir, ".pressmake", CLOUD_REMIX_ATTRIBUTION_FILENAME),
        "utf8",
      ),
    ) as unknown;
    const attrCheck = validateRemixAttributionRecord(attrRaw, {
      portalOrigin: origin,
      allowLocalhostHttp: true,
    });
    expect(attrCheck.ok).toBe(true);
    if (attrCheck.ok) {
      expect(attrCheck.value.remixedFromReleaseId).toBe(releaseId);
      expect(attrCheck.value.remixedFromAuthorHandle).toBe("harbormaker");
      expect(attrCheck.value.remixedFromProjectSlug).toBe("neon-harbor");
    }

    const readBackAttr = await readWorkspaceRemixAttribution(result.workspaceDir, {
      portalOrigin: origin,
      allowLocalhostHttp: true,
    });
    expect(readBackAttr?.remixedFromReleaseId).toBe(releaseId);

    // Verify registration hooks and zero leftover temp directories
    expect(authorizedDirs).toEqual([result.workspaceDir]);
    expect(recordedRecents).toHaveLength(1);
    expect(recordedRecents[0]).toMatchObject({
      workspaceDir: result.workspaceDir,
      projectId: result.projectId,
      name: "Neon Harbor (Remix)",
      engineId: "phaser-2d",
      skeletonId: "blank",
    });

    const rootEntries = await readdir(managedRoot);
    expect(rootEntries).toHaveLength(1);
    expect(rootEntries[0]).not.toMatch(/^\.pm-remix-tmp-/);

    const stages = progressEvents.map((ev) => ev.stage);
    expect(stages[0]).toBe("fetching_manifest");
    expect(stages).toContain("validating_bundle");
    expect(stages).toContain("downloading_files");
    expect(stages).toContain("writing_project");
    expect(stages[stages.length - 1]).toBe("done");
  });

  it("blocks path traversal, disallowed extensions, build config files, SSRF downloadUrl, and path collisions with zero disk leftovers", async () => {
    const managedRoot = await makeTempDir("pm-remix-sec-root-");
    const releaseId = "relsec0123456789";
    const origin = "https://play.bigsmart.cc";
    const htmlBuf = Buffer.from("<html><body>ok</body></html>");
    const fetchSpy = vi.fn();

    const makeBaseManifest = (extraFile: Record<string, unknown>) => ({
      schemaVersion: 1,
      sourceReleaseId: releaseId,
      sourceTitle: "Unsafe Game",
      sourceDescription: "",
      sourceTags: [],
      sourceEngineId: "phaser-2d",
      sourceServingProfile: "standard-static",
      sourceAuthor: { id: "u1", handle: "eve", displayName: "Eve" },
      sourcePlayUrl: `${origin}/g/${releaseId}`,
      sourcePublishedAt: "2026-12-06T12:00:00.000Z",
      entry: "index.html",
      artifactDigestHex: "a".repeat(64),
      fileCount: 2,
      totalBytes: htmlBuf.byteLength + Number(extraFile.bytes ?? 10),
      files: [
        {
          path: "index.html",
          bytes: htmlBuf.byteLength,
          sha256Hex: sha256(htmlBuf),
          contentType: "text/html; charset=utf-8",
          downloadUrl: CLOUD_API_ROUTES.releaseRemixFile(releaseId, "index.html"),
        },
        extraFile,
      ],
    });

    const maliciousCases = [
      // 1. Path traversal
      makeBaseManifest({
        path: "../escape.js",
        bytes: 10,
        sha256Hex: "b".repeat(64),
        contentType: "text/javascript; charset=utf-8",
        downloadUrl: CLOUD_API_ROUTES.releaseRemixFile(releaseId, "../escape.js"),
      }),
      // 2. Disallowed .wasm extension
      makeBaseManifest({
        path: "engine.wasm",
        bytes: 10,
        sha256Hex: "b".repeat(64),
        contentType: "application/wasm",
        downloadUrl: CLOUD_API_ROUTES.releaseRemixFile(releaseId, "engine.wasm"),
      }),
      // 3. Blocked build-tool config file package.json
      makeBaseManifest({
        path: "package.json",
        bytes: 10,
        sha256Hex: "b".repeat(64),
        contentType: "application/json; charset=utf-8",
        downloadUrl: CLOUD_API_ROUTES.releaseRemixFile(releaseId, "package.json"),
      }),
      // 4. Hidden dotfile .env
      makeBaseManifest({
        path: ".env",
        bytes: 10,
        sha256Hex: "b".repeat(64),
        contentType: "text/plain; charset=utf-8",
        downloadUrl: CLOUD_API_ROUTES.releaseRemixFile(releaseId, ".env"),
      }),
      // 5. Cross-origin SSRF downloadUrl
      makeBaseManifest({
        path: "src/app.js",
        bytes: 10,
        sha256Hex: "b".repeat(64),
        contentType: "text/javascript; charset=utf-8",
        downloadUrl: `https://attacker.invalid${CLOUD_API_ROUTES.releaseRemixFile(releaseId, "src/app.js")}`,
      }),
      // 6. File vs parent directory collision
      {
        ...makeBaseManifest({
          path: "foo.js",
          bytes: 10,
          sha256Hex: "b".repeat(64),
          contentType: "text/javascript; charset=utf-8",
          downloadUrl: CLOUD_API_ROUTES.releaseRemixFile(releaseId, "foo.js"),
        }),
        fileCount: 3,
        totalBytes: htmlBuf.byteLength + 20,
        files: [
          {
            path: "index.html",
            bytes: htmlBuf.byteLength,
            sha256Hex: sha256(htmlBuf),
            contentType: "text/html; charset=utf-8",
            downloadUrl: CLOUD_API_ROUTES.releaseRemixFile(releaseId, "index.html"),
          },
          {
            path: "foo.js",
            bytes: 10,
            sha256Hex: "b".repeat(64),
            contentType: "text/javascript; charset=utf-8",
            downloadUrl: CLOUD_API_ROUTES.releaseRemixFile(releaseId, "foo.js"),
          },
          {
            path: "foo.js/bar.png",
            bytes: 10,
            sha256Hex: "c".repeat(64),
            contentType: "image/png",
            downloadUrl: CLOUD_API_ROUTES.releaseRemixFile(releaseId, "foo.js/bar.png"),
          },
        ],
      },
    ];

    for (let i = 0; i < maliciousCases.length; i++) {
      await expect(
        importCloudRemixProject({
          remixOpId: `remix-sec-${i}`,
          releaseId,
          portalOrigin: origin,
          managedProjectsRoot: managedRoot,
          prefetchedManifest: maliciousCases[i],
          fetchImpl: fetchSpy as unknown as typeof fetch,
        }),
      ).rejects.toMatchObject({ code: "REMIX_BUNDLE_INVALID" });
    }

    expect(fetchSpy).not.toHaveBeenCalled();
    expect(await readdir(managedRoot)).toEqual([]);
  });

  it("thoroughly cleans up temporary staging directory on SHA-256 mismatch, size overflow, and mid-download AbortSignal cancellation", async () => {
    const managedRoot = await makeTempDir("pm-remix-cleanup-root-");
    const releaseId = "relclean01234567";
    const htmlBuf = Buffer.from("<html><body>clean</body></html>");
    const jsBuf = Buffer.from("console.log('second file');");
    const files = [
      { path: "index.html", buf: htmlBuf, contentType: "text/html; charset=utf-8" },
      { path: "app.js", buf: jsBuf, contentType: "text/javascript; charset=utf-8" },
    ];

    let mode: "corrupt_sha" | "oversize_stream" | "abort_second" = "corrupt_sha";
    const ac = new AbortController();

    const { origin } = await startMockRemixServer((req, res) => {
      const url = new URL(req.url ?? "/", origin);
      if (req.method === "GET" && url.pathname === CLOUD_API_ROUTES.releaseRemixBundle(releaseId)) {
        sendJson(res, 200, cloudOk(makeValidRemixBundle(origin, releaseId, files)));
        return;
      }
      if (req.method === "GET" && url.pathname === CLOUD_API_ROUTES.releaseRemixFile(releaseId, "index.html")) {
        res.writeHead(200, {
          "content-type": "text/html; charset=utf-8",
          "content-length": String(htmlBuf.byteLength),
          connection: "close",
        });
        res.end(htmlBuf);
        return;
      }
      if (req.method === "GET" && url.pathname === CLOUD_API_ROUTES.releaseRemixFile(releaseId, "app.js")) {
        if (mode === "corrupt_sha") {
          const tampered = Buffer.alloc(jsBuf.byteLength, 0x78);
          res.writeHead(200, {
            "content-type": "text/javascript; charset=utf-8",
            "content-length": String(tampered.byteLength),
            connection: "close",
          });
          res.end(tampered);
          return;
        }
        if (mode === "oversize_stream") {
          res.writeHead(200, {
            "content-type": "text/javascript; charset=utf-8",
            connection: "close",
          });
          res.write(jsBuf);
          res.end(Buffer.from("EXTRA_UNDECLARED_BYTES"));
          return;
        }
        if (mode === "abort_second") {
          ac.abort(new Error("User canceled Remix import"));
          res.writeHead(200, {
            "content-type": "text/javascript; charset=utf-8",
            "content-length": String(jsBuf.byteLength),
            connection: "close",
          });
          res.end(jsBuf);
          return;
        }
      }
      sendJson(res, 404, cloudFail("INVALID_REQUEST", "Unexpected route"));
    });

    const authorizeSpy = vi.fn();
    const recordSpy = vi.fn();

    // 1. SHA-256 mismatch on second file -> fails and leaves managedRoot completely empty
    mode = "corrupt_sha";
    await expect(
      importCloudRemixProject({
        remixOpId: "remix-fail-sha",
        releaseId,
        portalOrigin: origin,
        managedProjectsRoot: managedRoot,
        authorizeProjectDir: authorizeSpy,
        recentProjects: { record: recordSpy },
      }),
    ).rejects.toMatchObject({ code: "SHA256_MISMATCH" });
    expect(await readdir(managedRoot)).toEqual([]);
    expect(authorizeSpy).not.toHaveBeenCalled();
    expect(recordSpy).not.toHaveBeenCalled();

    // 2. Oversized chunked stream on second file -> fails with SIZE_MISMATCH and cleans up staging
    mode = "oversize_stream";
    await expect(
      importCloudRemixProject({
        remixOpId: "remix-fail-size",
        releaseId,
        portalOrigin: origin,
        managedProjectsRoot: managedRoot,
        authorizeProjectDir: authorizeSpy,
        recentProjects: { record: recordSpy },
      }),
    ).rejects.toMatchObject({ code: "SIZE_MISMATCH" });
    expect(await readdir(managedRoot)).toEqual([]);

    // 3. Cancellation mid-download -> emits canceled and cleans up staging
    mode = "abort_second";
    const cancelStages: string[] = [];
    await expect(
      importCloudRemixProject({
        remixOpId: "remix-fail-cancel",
        releaseId,
        portalOrigin: origin,
        managedProjectsRoot: managedRoot,
        signal: ac.signal,
        onProgress: (ev) => cancelStages.push(ev.stage),
      }),
    ).rejects.toMatchObject({ name: "AbortError" });
    expect(cancelStages[cancelStages.length - 1]).toBe("canceled");
    expect(await readdir(managedRoot)).toEqual([]);
  });

  it("rejects symlinked managedProjectsRoot and ignores symlinked remix-attribution.json", async () => {
    const base = await makeTempDir("pm-remix-symlink-");
    const realRoot = path.join(base, "real-root");
    const linkRoot = path.join(base, "link-root");
    await mkdir(realRoot, { recursive: true });
    await symlink(realRoot, linkRoot, process.platform === "win32" ? "junction" : "dir");

    const releaseId = "relsym0123456789";
    const htmlBuf = Buffer.from("<html><body>hi</body></html>");
    const manifest = makeValidRemixBundle("https://play.bigsmart.cc", releaseId, [
      { path: "index.html", buf: htmlBuf, contentType: "text/html; charset=utf-8" },
    ]);

    await expect(
      importCloudRemixProject({
        remixOpId: "remix-sym-1",
        releaseId,
        portalOrigin: "https://play.bigsmart.cc",
        managedProjectsRoot: linkRoot,
        prefetchedManifest: manifest,
      }),
    ).rejects.toThrow(/symlink/i);

    // Symlinked remix-attribution.json in a workspace must return null
    const ws = path.join(base, "ws");
    await mkdir(path.join(ws, ".pressmake"), { recursive: true });
    const outsideAttr = path.join(base, "outside-attr.json");
    await writeFile(outsideAttr, JSON.stringify({ schemaVersion: 1 }));
    await symlink(outsideAttr, path.join(ws, ".pressmake", CLOUD_REMIX_ATTRIBUTION_FILENAME));
    expect(await readWorkspaceRemixAttribution(ws)).toBeNull();
  });
});
