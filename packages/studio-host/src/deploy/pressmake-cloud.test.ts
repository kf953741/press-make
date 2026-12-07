import { createHash } from "node:crypto";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import http, { type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  CLOUD_API_ROUTES,
  CLOUD_UPLOAD_HEADERS,
  cloudFail,
  cloudOk,
  type CloudPublishedRelease,
  type CloudRemixBundleManifest,
  type CloudUploadProgressEvent,
} from "@pressmake/cloud-contract";
import { PromotionGateError, encodePngRgba } from "@pressmake/core";
import {
  PressMakeCloudApiError,
  PressMakeCloudClient,
  downloadAndVerifyRemixFile,
  fetchCloudCommunityFeed,
  fetchCloudRemixBundle,
  inspectAndValidateCoverFile,
  listMyReleases,
  prepareAndScanCloudPublishManifest,
  publishArtifactToPressMakeCloud,
  recordCloudReleaseView,
  renderCloudPlayQrSvg,
  resolveCloudProject,
  toggleCloudReleaseLike,
  unpublishRelease,
  updateRelease,
  verifySession,
} from "./pressmake-cloud.js";
import {
  prepareSealedArtifactForCloudPublishOp,
  resolveOptionalProjectCoverPath,
} from "../host/cloud-publish-ops.js";
import type { StudioHostOpsContext } from "../host/types.js";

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

function makeValidCoverPng(width = 320, height = 180): Buffer {
  const rgba = new Uint8Array(width * height * 4);
  rgba.fill(180);
  return encodePngRgba({ width, height, rgba });
}

function makeValidCoverWebp(width = 1280, height = 720): Buffer {
  const buf = Buffer.alloc(30);
  buf.write("RIFF", 0, "ascii");
  buf.writeUInt32LE(22, 4);
  buf.write("WEBP", 8, "ascii");
  buf.write("VP8X", 12, "ascii");
  buf.writeUInt32LE(10, 16);
  const wMinus1 = width - 1;
  const hMinus1 = height - 1;
  buf[24] = wMinus1 & 0xff;
  buf[25] = (wMinus1 >> 8) & 0xff;
  buf[26] = (wMinus1 >> 16) & 0xff;
  buf[27] = hMinus1 & 0xff;
  buf[28] = (hMinus1 >> 8) & 0xff;
  buf[29] = (hMinus1 >> 16) & 0xff;
  return buf;
}

async function readBodyBuffer(req: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
  }
  return Buffer.concat(chunks);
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

async function startMockCloudServer(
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

function makeSampleRelease(origin: string, releaseId = "rel0123456789abc"): CloudPublishedRelease {
  return {
    releaseId,
    title: "Starlit Drift",
    description: "Cozy arcade drift game",
    tags: ["arcade", "2d"],
    engineId: "phaser-2d",
    servingProfile: "standard-static",
    visibility: "unlisted",
    status: "active",
    entry: "index.html",
    totalBytes: 150_000,
    fileCount: 3,
    artifactDigestHex: "a".repeat(64),
    requiresWasmEval: false,
    playUrl: `${origin}/g/${releaseId}`,
    sandboxOrigin: `http://g-${releaseId}.localhost`,
    coverUrl: `${origin}/cdn/covers/${releaseId}.png`,
    author: {
      id: "usr_1",
      handle: "maker",
      displayName: "Maker",
    },
    publishedAt: "2026-12-06T10:00:00.000Z",
    updatedAt: "2026-12-06T10:00:00.000Z",
  };
}

describe("deploy/pressmake-cloud streaming client", () => {
  it("streams multi-chunk files and validated cover directly over HTTP PUT with live progress", async () => {
    const artifactDir = await makeTempDir("pm-cloud-stream-");
    const coverDir = await makeTempDir("pm-cloud-cover-");
    await mkdir(path.join(artifactDir, "assets"), { recursive: true });

    const htmlBuf = Buffer.from("<!doctype html><html><body><script src='./assets/main.js'></script></body></html>");
    const jsBuf = Buffer.from("console.log('pressmake ok');\n");
    const binBuf = Buffer.alloc(160 * 1024, 0x42); // > 2 x 64 KiB stream chunks
    await writeFile(path.join(artifactDir, "index.html"), htmlBuf);
    await writeFile(path.join(artifactDir, "assets", "main.js"), jsBuf);
    await writeFile(path.join(artifactDir, "assets", "sprites.bin"), binBuf);

    const coverPng = makeValidCoverPng(320, 180);
    const coverPath = path.join(coverDir, "cover.png");
    await writeFile(coverPath, coverPng);

    const token = "pm_live_token_secret_1234567890abcdef";
    const uploadedFiles = new Map<string, { body: Buffer; contentType: string; shaHeader: string }>();
    const uploadedState: {
      cover: { body: Buffer; contentType: string; shaHeader: string } | null;
    } = { cover: null };
    let committed = false;

    const { origin } = await startMockCloudServer(async (req, res) => {
      expect(req.headers.authorization).toBe(`Bearer ${token}`);
      const url = new URL(req.url ?? "/", origin);

      if (req.method === "POST" && url.pathname === CLOUD_API_ROUTES.publishSessions) {
        const body = JSON.parse((await readBodyBuffer(req)).toString("utf8")) as {
          manifest: { files: Array<{ path: string; bytes: number; sha256Hex: string; contentType: string }> };
          cover?: { bytes: number; sha256Hex: string; contentType: string };
        };
        expect(body.manifest.files).toHaveLength(3);
        expect(body.cover?.contentType).toBe("image/png");
        sendJson(
          res,
          201,
          cloudOk({
            sessionId: "sess_stream_1",
            releaseId: "rel0123456789abc",
            expiresAt: "2026-12-06T12:00:00.000Z",
            uploadFiles: body.manifest.files.map((f) => ({
              ...f,
              method: "PUT" as const,
              uploadUrl: CLOUD_API_ROUTES.publishSessionFile("sess_stream_1", f.path),
            })),
            ...(body.cover
              ? {
                  coverUpload: {
                    ...body.cover,
                    method: "PUT" as const,
                    uploadUrl: CLOUD_API_ROUTES.publishSessionCover("sess_stream_1"),
                  },
                }
              : {}),
            commitUrl: CLOUD_API_ROUTES.publishSessionCommit("sess_stream_1"),
            abortUrl: CLOUD_API_ROUTES.publishSessionAbort("sess_stream_1"),
          }),
        );
        return;
      }

      if (req.method === "PUT" && url.pathname === CLOUD_API_ROUTES.publishSessionCover("sess_stream_1")) {
        const buf = await readBodyBuffer(req);
        uploadedState.cover = {
          body: buf,
          contentType: String(req.headers["content-type"] ?? ""),
          shaHeader: String(req.headers[CLOUD_UPLOAD_HEADERS.sha256] ?? ""),
        };
        sendJson(
          res,
          200,
          cloudOk({
            bytes: buf.byteLength,
            sha256Hex: sha256(buf),
            mimeType: "image/png",
            extension: "png",
            width: 320,
            height: 180,
            uploaded: true,
          }),
        );
        return;
      }

      const filePrefix = "/api/v1/publish/sessions/sess_stream_1/files/";
      if (req.method === "PUT" && url.pathname.startsWith(filePrefix)) {
        const relPath = url.pathname.slice(filePrefix.length);
        const buf = await readBodyBuffer(req);
        uploadedFiles.set(relPath, {
          body: buf,
          contentType: String(req.headers["content-type"] ?? ""),
          shaHeader: String(req.headers[CLOUD_UPLOAD_HEADERS.sha256] ?? ""),
        });
        sendJson(
          res,
          200,
          cloudOk({
            path: relPath,
            bytes: buf.byteLength,
            sha256Hex: sha256(buf),
            uploaded: true,
            uploadedCount: uploadedFiles.size,
            totalCount: 3,
          }),
        );
        return;
      }

      if (req.method === "POST" && url.pathname === CLOUD_API_ROUTES.publishSessionCommit("sess_stream_1")) {
        committed = true;
        sendJson(res, 200, cloudOk(makeSampleRelease(origin)));
        return;
      }

      sendJson(res, 404, cloudFail("INVALID_REQUEST", `Unexpected route ${req.method} ${url.pathname}`));
    });

    const progressEvents: CloudUploadProgressEvent[] = [];
    const result = await publishArtifactToPressMakeCloud({
      portalOrigin: origin,
      accessToken: token,
      publishOpId: "op-stream-1",
      projectId: "proj-starlit",
      revision: 3,
      filesDir: artifactDir,
      engineId: "phaser-2d",
      servingProfile: "standard-static",
      metadata: {
        title: "Starlit Drift",
        description: "Cozy arcade drift game",
        tags: ["arcade", "2d"],
        visibility: "unlisted",
        projectKey: "proj-starlit",
        revisionNumber: 3,
      },
      coverImagePath: coverPath,
      onProgress: (ev) => progressEvents.push(ev),
    });

    expect(committed).toBe(true);
    expect(result.coverUploaded).toBe(true);
    expect(result.release.releaseId).toBe("rel0123456789abc");
    expect(uploadedState.cover?.body.equals(coverPng)).toBe(true);
    expect(uploadedState.cover?.shaHeader).toBe(sha256(coverPng));
    expect(uploadedFiles.get("index.html")?.body.equals(htmlBuf)).toBe(true);
    expect(uploadedFiles.get("assets/main.js")?.body.equals(jsBuf)).toBe(true);
    expect(uploadedFiles.get("assets/sprites.bin")?.body.equals(binBuf)).toBe(true);
    expect(uploadedFiles.get("assets/sprites.bin")?.shaHeader).toBe(sha256(binBuf));

    const stages = progressEvents.map((ev) => ev.stage);
    expect(stages).toContain("preflight");
    expect(stages).toContain("scanning_secrets");
    expect(stages).toContain("creating_session");
    expect(stages).toContain("uploading_cover");
    expect(stages).toContain("uploading_files");
    expect(stages).toContain("committing");
    expect(stages[stages.length - 1]).toBe("done");
    expect(progressEvents[progressEvents.length - 1]?.completedFiles).toBe(3);
    expect(progressEvents[progressEvents.length - 1]?.uploadedBytes).toBe(
      htmlBuf.byteLength + jsBuf.byteLength + binBuf.byteLength,
    );
  });

  it("aborts cleanly on AbortSignal and issues DELETE to clean up staging without committing", async () => {
    const artifactDir = await makeTempDir("pm-cloud-cancel-");
    await writeFile(path.join(artifactDir, "index.html"), "<html><body>hi</body></html>");
    await writeFile(path.join(artifactDir, "a.js"), "console.log(1);");
    await writeFile(path.join(artifactDir, "b.bin"), Buffer.alloc(128 * 1024, 0x33));

    const ac = new AbortController();
    let deleteCalled = false;
    let commitCalled = false;

    const { origin } = await startMockCloudServer(async (req, res) => {
      const url = new URL(req.url ?? "/", origin);
      if (req.method === "POST" && url.pathname === CLOUD_API_ROUTES.publishSessions) {
        const body = JSON.parse((await readBodyBuffer(req)).toString("utf8")) as {
          manifest: { files: Array<{ path: string; bytes: number; sha256Hex: string; contentType: string }> };
        };
        sendJson(
          res,
          201,
          cloudOk({
            sessionId: "sess_cancel_1",
            releaseId: "relcancel1234567",
            expiresAt: "2026-12-06T12:00:00.000Z",
            uploadFiles: body.manifest.files.map((f) => ({
              ...f,
              method: "PUT" as const,
              uploadUrl: CLOUD_API_ROUTES.publishSessionFile("sess_cancel_1", f.path),
            })),
            commitUrl: CLOUD_API_ROUTES.publishSessionCommit("sess_cancel_1"),
            abortUrl: CLOUD_API_ROUTES.publishSessionAbort("sess_cancel_1"),
          }),
        );
        return;
      }
      if (req.method === "PUT" && url.pathname.includes("/files/")) {
        const buf = await readBodyBuffer(req);
        const relPath = url.pathname.split("/files/")[1]!;
        if (relPath === "a.js") {
          ac.abort(new Error("User clicked cancel"));
        }
        sendJson(
          res,
          200,
          cloudOk({
            path: relPath,
            bytes: buf.byteLength,
            sha256Hex: sha256(buf),
            uploaded: true,
            uploadedCount: 1,
            totalCount: 3,
          }),
        );
        return;
      }
      if (req.method === "DELETE" && url.pathname === CLOUD_API_ROUTES.publishSessionAbort("sess_cancel_1")) {
        deleteCalled = true;
        sendJson(res, 200, cloudOk({ aborted: true }));
        return;
      }
      if (req.method === "POST" && url.pathname.endsWith("/commit")) {
        commitCalled = true;
        sendJson(res, 200, cloudOk(makeSampleRelease(origin)));
        return;
      }
      sendJson(res, 404, cloudFail("INVALID_REQUEST", "Unexpected route"));
    });

    const stages: string[] = [];
    await expect(
      publishArtifactToPressMakeCloud({
        portalOrigin: origin,
        accessToken: "pm_tok_cancel_secret_123456",
        publishOpId: "op-cancel-1",
        projectId: "proj-cancel",
        revision: 1,
        filesDir: artifactDir,
        engineId: "phaser-2d",
        servingProfile: "standard-static",
        metadata: {
          title: "Cancelable",
          description: "",
          tags: [],
          visibility: "unlisted",
        },
        signal: ac.signal,
        onProgress: (ev) => stages.push(ev.stage),
      }),
    ).rejects.toMatchObject({ name: "AbortError" });

    expect(deleteCalled).toBe(true);
    expect(commitCalled).toBe(false);
    expect(stages[stages.length - 1]).toBe("canceled");
  });

  it("blocks secret filenames, chunk-boundary secret content, symlinks, and invalid covers before any network call", async () => {
    const fetchSpy = vi.fn();

    // 1. Secret filename (.env)
    const envDir = await makeTempDir("pm-cloud-secret-file-");
    await writeFile(path.join(envDir, "index.html"), "<html></html>");
    await writeFile(path.join(envDir, ".env"), "FOO=bar");
    await expect(
      publishArtifactToPressMakeCloud({
        portalOrigin: "https://play.bigsmart.cc",
        accessToken: "pm_tok_1234567890abcdef",
        publishOpId: "op-sec-file",
        projectId: "proj-1",
        revision: 1,
        filesDir: envDir,
        engineId: "phaser-2d",
        servingProfile: "standard-static",
        metadata: { title: "Game", description: "", tags: [], visibility: "unlisted" },
        fetchImpl: fetchSpy as unknown as typeof fetch,
      }),
    ).rejects.toMatchObject({ code: "SECRET_FILE_BLOCKED" });
    expect(fetchSpy).not.toHaveBeenCalled();

    // 2. Secret content split across a 64 KiB stream boundary (must NOT leak raw token in error!)
    const contentDir = await makeTempDir("pm-cloud-secret-content-");
    await writeFile(path.join(contentDir, "index.html"), "<html></html>");
    const leakedSecret = "sampleCredential0123456789ABCDEF";
    const paddedJs = `${" ".repeat(65500)}const CLOUDFLARE_API_TOKEN${" ".repeat(2048)}= "${leakedSecret}";`;
    await writeFile(path.join(contentDir, "main.js"), paddedJs);
    let secretErr: unknown;
    try {
      await publishArtifactToPressMakeCloud({
        portalOrigin: "https://play.bigsmart.cc",
        accessToken: "pm_tok_1234567890abcdef",
        publishOpId: "op-sec-content",
        projectId: "proj-1",
        revision: 1,
        filesDir: contentDir,
        engineId: "phaser-2d",
        servingProfile: "standard-static",
        metadata: { title: "Game", description: "", tags: [], visibility: "unlisted" },
        fetchImpl: fetchSpy as unknown as typeof fetch,
      });
    } catch (err) {
      secretErr = err;
    }
    expect(secretErr).toBeInstanceOf(PressMakeCloudApiError);
    expect((secretErr as PressMakeCloudApiError).code).toBe("SECRET_CONTENT_BLOCKED");
    expect((secretErr as Error).message).not.toContain(leakedSecret);
    expect(fetchSpy).not.toHaveBeenCalled();

    // 3. Invalid SVG cover disguised as cover.png
    const coverTestDir = await makeTempDir("pm-cloud-bad-cover-");
    await writeFile(path.join(coverTestDir, "index.html"), "<html></html>");
    const badCoverPath = path.join(coverTestDir, "..", `bad-cover-${Date.now()}.png`);
    await writeFile(badCoverPath, "<svg xmlns='http://www.w3.org/2000/svg'><script>alert(1)</script></svg>");
    try {
      await expect(
        publishArtifactToPressMakeCloud({
          portalOrigin: "https://play.bigsmart.cc",
          accessToken: "pm_tok_1234567890abcdef",
          publishOpId: "op-bad-cover",
          projectId: "proj-1",
          revision: 1,
          filesDir: coverTestDir,
          engineId: "phaser-2d",
          servingProfile: "standard-static",
          metadata: { title: "Game", description: "", tags: [], visibility: "unlisted" },
          coverImagePath: badCoverPath,
          fetchImpl: fetchSpy as unknown as typeof fetch,
        }),
      ).rejects.toMatchObject({ code: "COVER_INVALID" });
    } finally {
      await rm(badCoverPath, { force: true });
    }
    expect(fetchSpy).not.toHaveBeenCalled();

    // 4. Symlink inside artifact directory
    const symDir = await makeTempDir("pm-cloud-symlink-");
    const outsideDir = await makeTempDir("pm-cloud-outside-");
    await writeFile(path.join(outsideDir, "outside.txt"), "secret");
    await writeFile(path.join(symDir, "index.html"), "<html></html>");
    await symlink(outsideDir, path.join(symDir, "linked-assets"), process.platform === "win32" ? "junction" : "dir");
    await expect(
      publishArtifactToPressMakeCloud({
        portalOrigin: "https://play.bigsmart.cc",
        accessToken: "pm_tok_1234567890abcdef",
        publishOpId: "op-symlink",
        projectId: "proj-1",
        revision: 1,
        filesDir: symDir,
        engineId: "phaser-2d",
        servingProfile: "standard-static",
        metadata: { title: "Game", description: "", tags: [], visibility: "unlisted" },
        fetchImpl: fetchSpy as unknown as typeof fetch,
      }),
    ).rejects.toMatchObject({ code: "PATH_UNSAFE" });
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("redacts Bearer tokens from server errors, blocks cross-origin upload URLs, and supports management APIs", async () => {
    const token = "pm_super_secret_bearer_token_999988887777";
    const { origin } = await startMockCloudServer(async (req, res) => {
      const url = new URL(req.url ?? "/", origin);
      if (req.method === "GET" && url.pathname === CLOUD_API_ROUTES.authMe) {
        sendJson(
          res,
          401,
          cloudFail("UNAUTHORIZED", `Rejected Bearer ${token} for /auth/me`),
        );
        return;
      }
      if (req.method === "GET" && url.pathname === CLOUD_API_ROUTES.myReleases) {
        expect(url.searchParams.get("projectKey")).toBe("proj-abc");
        expect(url.searchParams.get("limit")).toBe("10");
        sendJson(res, 200, cloudOk({ items: [makeSampleRelease(origin)], nextCursor: null }));
        return;
      }
      if (req.method === "PATCH" && url.pathname === CLOUD_API_ROUTES.releaseDetail("rel0123456789abc")) {
        const patch = JSON.parse((await readBodyBuffer(req)).toString("utf8")) as { visibility?: string; title?: string };
        sendJson(
          res,
          200,
          cloudOk({
            ...makeSampleRelease(origin),
            visibility: patch.visibility ?? "public",
            title: patch.title ?? "Updated",
          }),
        );
        return;
      }
      if (req.method === "DELETE" && url.pathname === CLOUD_API_ROUTES.releaseDetail("rel0123456789abc")) {
        sendJson(
          res,
          200,
          cloudOk({
            releaseId: "rel0123456789abc",
            status: "unpublished_by_author",
            cachePurged: true,
          }),
        );
        return;
      }
      if (req.method === "POST" && url.pathname === CLOUD_API_ROUTES.publishSessions) {
        const body = JSON.parse((await readBodyBuffer(req)).toString("utf8")) as {
          manifest: { files: Array<{ path: string; bytes: number; sha256Hex: string; contentType: string }> };
        };
        sendJson(
          res,
          201,
          cloudOk({
            sessionId: "sess_ssrf",
            releaseId: "relssrf123456789",
            expiresAt: "2026-12-06T12:00:00.000Z",
            uploadFiles: body.manifest.files.map((f) => ({
              ...f,
              method: "PUT" as const,
              uploadUrl: `https://evil.attacker.invalid/steal/${f.path}`,
            })),
            commitUrl: CLOUD_API_ROUTES.publishSessionCommit("sess_ssrf"),
            abortUrl: CLOUD_API_ROUTES.publishSessionAbort("sess_ssrf"),
          }),
        );
        return;
      }
      if (req.method === "DELETE" && url.pathname === CLOUD_API_ROUTES.publishSessionAbort("sess_ssrf")) {
        sendJson(res, 200, cloudOk({ aborted: true }));
        return;
      }
      sendJson(res, 404, cloudFail("INVALID_REQUEST", "Not found"));
    });

    // Redaction on error
    let authErr: unknown;
    try {
      await verifySession({ portalOrigin: origin, accessToken: token });
    } catch (err) {
      authErr = err;
    }
    expect(authErr).toBeInstanceOf(PressMakeCloudApiError);
    expect((authErr as PressMakeCloudApiError).code).toBe("UNAUTHORIZED");
    expect((authErr as Error).message).not.toContain(token);
    expect((authErr as Error).message).toContain("[REDACTED]");

    // List, update, immutability guard, unpublish
    const listed = await listMyReleases({ portalOrigin: origin, accessToken: token, projectKey: "proj-abc", limit: 10 });
    expect(listed.items).toHaveLength(1);

    const updated = await updateRelease({
      portalOrigin: origin,
      accessToken: token,
      releaseId: "rel0123456789abc",
      patch: { visibility: "public", title: "Starlit Drift Public" },
    });
    expect(updated.visibility).toBe("public");
    expect(updated.title).toBe("Starlit Drift Public");

    await expect(
      updateRelease({
        portalOrigin: origin,
        accessToken: token,
        releaseId: "rel0123456789abc",
        patch: { files: [] } as unknown as { title: string },
      }),
    ).rejects.toMatchObject({ code: "RELEASE_IMMUTABLE" });

    const unpublished = await unpublishRelease({
      portalOrigin: origin,
      accessToken: token,
      releaseId: "rel0123456789abc",
    });
    expect(unpublished.status).toBe("unpublished_by_author");
    expect(unpublished.cachePurged).toBe(true);

    // Cross-origin uploadUrl SSRF block
    const artDir = await makeTempDir("pm-cloud-ssrf-");
    await writeFile(path.join(artDir, "index.html"), "<html></html>");
    await expect(
      publishArtifactToPressMakeCloud({
        portalOrigin: origin,
        accessToken: token,
        publishOpId: "op-ssrf",
        projectId: "proj-1",
        revision: 1,
        filesDir: artDir,
        engineId: "phaser-2d",
        servingProfile: "standard-static",
        metadata: { title: "Game", description: "", tags: [], visibility: "unlisted" },
      }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });

    // QR helper
    expect(renderCloudPlayQrSvg("https://play.bigsmart.cc/g/rel0123456789abc")).toContain("<svg");
    expect(renderCloudPlayQrSvg("http://play.localhost:8787/g/rel0123456789abc")).toContain("<svg");
    expect(() => renderCloudPlayQrSvg("http://example.com/g/rel0123456789abc")).toThrow(/https/i);
  });

  it("supports Phase 1.5 community feed, like toggle, view recording, client methods, and strict token redaction", async () => {
    const token = "pm_community_secret_bearer_token_445566778899";
    const releaseId = "rel0123456789abc";
    const observed: Array<{
      method: string;
      pathname: string;
      search: string;
      auth: string | undefined;
      body?: unknown;
    }> = [];

    const { origin } = await startMockCloudServer(async (req, res) => {
      const url = new URL(req.url ?? "/", origin);
      const auth = req.headers.authorization;
      const rawBody =
        req.method === "POST" || req.method === "PATCH"
          ? (await readBodyBuffer(req)).toString("utf8")
          : "";
      const parsedBody = rawBody ? JSON.parse(rawBody) : undefined;
      observed.push({
        method: req.method ?? "",
        pathname: url.pathname,
        search: url.search,
        auth,
        ...(parsedBody !== undefined ? { body: parsedBody } : {}),
      });

      if (req.method === "GET" && url.pathname === CLOUD_API_ROUTES.feed) {
        if (url.searchParams.get("q") === "trigger-leak") {
          sendJson(res, 500, cloudFail("INTERNAL_ERROR", `Failed with Bearer ${token}`));
          return;
        }
        sendJson(
          res,
          200,
          cloudOk({
            items: [
              {
                releaseId,
                title: "Starlit Drift",
                description: "Cozy arcade drift game",
                tags: ["arcade", "2d"],
                engineId: "phaser-2d",
                playUrl: `${origin}/g/${releaseId}`,
                coverUrl: `${origin}/cdn/covers/${releaseId}.png`,
                totalBytes: 150_000,
                author: { id: "usr_1", handle: "maker", displayName: "Maker" },
                viewCount: 42,
                likeCount: 7,
                ...(auth === `Bearer ${token}` ? { viewerHasLiked: true } : {}),
                publishedAt: "2026-12-06T10:00:00.000Z",
              },
            ],
            nextCursor: "next_cursor_1",
            generatedAt: "2026-12-06T10:05:00.000Z",
            source: "d1" as const,
          }),
        );
        return;
      }

      if (url.pathname === CLOUD_API_ROUTES.releaseLike(releaseId)) {
        if (auth !== `Bearer ${token}`) {
          sendJson(res, 401, cloudFail("UNAUTHORIZED", `Invalid token ${String(auth)}`));
          return;
        }
        if (req.method === "POST") {
          sendJson(
            res,
            200,
            cloudOk({
              releaseId,
              liked: true,
              viewerHasLiked: true,
              likeCount: 8,
              changed: true,
            }),
          );
          return;
        }
        if (req.method === "DELETE") {
          sendJson(
            res,
            200,
            cloudOk({
              releaseId,
              liked: false,
              viewerHasLiked: false,
              likeCount: 7,
              changed: true,
            }),
          );
          return;
        }
      }

      if (req.method === "POST" && url.pathname === CLOUD_API_ROUTES.releaseView(releaseId)) {
        sendJson(
          res,
          200,
          cloudOk({
            releaseId,
            counted: parsedBody?.sessionNonce !== "repeatnonce1",
            viewCount: 43,
            dedupeWindowSeconds: 1800,
          }),
        );
        return;
      }

      sendJson(res, 404, cloudFail("INVALID_REQUEST", `Unexpected ${req.method} ${url.pathname}`));
    });

    // 1. Anonymous community feed fetch with filters
    const anonFeed = await fetchCloudCommunityFeed({
      portalOrigin: origin,
      query: {
        sort: "views",
        range: "week",
        q: "  starlit  ",
        tag: "arcade",
        engineId: "phaser-2d",
        cursor: "cur_0",
        limit: 12,
      },
    });
    expect(anonFeed.items).toHaveLength(1);
    expect(anonFeed.items[0]?.viewerHasLiked).toBeUndefined();
    expect(anonFeed.nextCursor).toBe("next_cursor_1");
    expect(observed[0]?.auth).toBeUndefined();
    const firstSearch = new URLSearchParams(observed[0]?.search);
    expect(firstSearch.get("sort")).toBe("views");
    expect(firstSearch.get("range")).toBe("week");
    expect(firstSearch.get("q")).toBe("starlit");
    expect(firstSearch.get("tag")).toBe("arcade");
    expect(firstSearch.get("engine")).toBe("phaser-2d");
    expect(firstSearch.get("cursor")).toBe("cur_0");
    expect(firstSearch.get("limit")).toBe("12");

    // 2. Authenticated feed fetch with `mine: true`
    const client = new PressMakeCloudClient({ portalOrigin: origin, accessToken: token });
    const myFeed = await client.fetchCloudCommunityFeed({ sort: "likes", mine: true });
    expect(myFeed.items[0]?.viewerHasLiked).toBe(true);
    expect(observed[1]?.auth).toBe(`Bearer ${token}`);
    expect(new URLSearchParams(observed[1]?.search).get("mine")).toBe("1");

    // 3. Like & unlike via standalone function and client
    const likedRes = await toggleCloudReleaseLike({
      portalOrigin: origin,
      accessToken: token,
      releaseId,
      liked: true,
    });
    expect(likedRes).toMatchObject({ releaseId, liked: true, viewerHasLiked: true, likeCount: 8, changed: true });

    const unlikedRes = await client.toggleCloudReleaseLike(releaseId, false);
    expect(unlikedRes).toMatchObject({ releaseId, liked: false, viewerHasLiked: false, likeCount: 7, changed: true });

    // 4. Record view anonymously and via authenticated client
    const viewRes = await recordCloudReleaseView({
      portalOrigin: origin,
      releaseId,
      source: "desktop_embed",
      sessionNonce: "sess_nonce_01",
    });
    expect(viewRes).toMatchObject({ releaseId, counted: true, viewCount: 43, dedupeWindowSeconds: 1800 });

    const dedupedView = await client.recordCloudReleaseView(releaseId, {
      source: "desktop_gallery",
      sessionNonce: "repeatnonce1",
    });
    expect(dedupedView.counted).toBe(false);

    // 5. Validation errors fail before network call
    await expect(
      fetchCloudCommunityFeed({ portalOrigin: origin, query: { limit: 999 } }),
    ).rejects.toMatchObject({ code: "INVALID_REQUEST" });
    await expect(
      toggleCloudReleaseLike({ portalOrigin: origin, accessToken: "", releaseId, liked: true }),
    ).rejects.toMatchObject({ code: "UNAUTHORIZED" });
    await expect(
      toggleCloudReleaseLike({ portalOrigin: origin, accessToken: token, releaseId: "bad!", liked: true }),
    ).rejects.toMatchObject({ code: "INVALID_REQUEST" });
    await expect(
      recordCloudReleaseView({ portalOrigin: origin, releaseId, sessionNonce: "short" }),
    ).rejects.toMatchObject({ code: "INVALID_REQUEST" });

    // 6. Server error messages strictly redact Bearer tokens
    let leakedErr: unknown;
    try {
      await fetchCloudCommunityFeed({
        portalOrigin: origin,
        accessToken: token,
        query: { q: "trigger-leak" },
      });
    } catch (err) {
      leakedErr = err;
    }
    expect(leakedErr).toBeInstanceOf(PressMakeCloudApiError);
    expect((leakedErr as Error).message).not.toContain(token);
    expect((leakedErr as Error).message).toContain("[REDACTED]");
  });

  it("supports Phase 2 stable project resolution, Remix manifest validation, bounded streaming file verification, and Phase 2 publish/update metadata", async () => {
    const token = "pm_phase2_secret_bearer_token_998877665544";
    const releaseId = "relp201234567890";
    const htmlBuf = Buffer.from("<!doctype html><html><body><h1>Remixable</h1></body></html>");
    const jsBuf = Buffer.alloc(96 * 1024, 0x61); // multi-chunk > 64 KiB
    const htmlSha = sha256(htmlBuf);
    const jsSha = sha256(jsBuf);

    let capturedCreateMetadata: Record<string, unknown> | null = null;
    let capturedPatchBody: Record<string, unknown> | null = null;

    const { origin } = await startMockCloudServer(async (req, res) => {
      const url = new URL(req.url ?? "/", origin);

      if (req.method === "GET" && url.pathname === CLOUD_API_ROUTES.projectDetail("starlit-drift")) {
        sendJson(
          res,
          200,
          cloudOk({
            available: true,
            project: {
              slug: "starlit-drift",
              projectKey: "proj-starlit",
              projectUrl: `${origin}/p/starlit-drift`,
              latestReleaseId: releaseId,
              latestRevisionNumber: 2,
              releaseCount: 2,
              status: "active",
              visibility: "public",
              totalViewCount: 250,
              totalLikeCount: 30,
              createdAt: "2026-12-06T09:00:00.000Z",
              updatedAt: "2026-12-06T11:00:00.000Z",
            },
            release: {
              ...makeSampleRelease(origin, releaseId),
              visibility: "public",
              projectSlug: "starlit-drift",
              projectUrl: `${origin}/p/starlit-drift`,
              allowRemix: true,
            },
            iframe: {
              src: `http://g-${releaseId}.localhost/index.html`,
              sandbox: "allow-scripts allow-same-origin",
              allow: "fullscreen; autoplay; gamepad",
              referrerpolicy: "no-referrer",
              title: "Starlit Drift",
              loading: "eager",
            },
            noindex: false,
            reportEndpoint: CLOUD_API_ROUTES.releaseReport(releaseId),
            remixEndpoint: CLOUD_API_ROUTES.releaseRemixBundle(releaseId),
          }),
        );
        return;
      }

      if (req.method === "GET" && url.pathname === CLOUD_API_ROUTES.projectDetail("taken-down-game")) {
        sendJson(
          res,
          451,
          cloudOk({
            available: false,
            slug: "taken-down-game",
            status: "taken_down",
            message: "Removed by moderation",
          }),
        );
        return;
      }

      if (req.method === "GET" && url.pathname === CLOUD_API_ROUTES.projectDetail("taken-down-err")) {
        sendJson(res, 451, cloudFail("RELEASE_TAKEN_DOWN", "Removed for policy violation"));
        return;
      }

      if (req.method === "GET" && url.pathname === CLOUD_API_ROUTES.projectDetail("hidden-err")) {
        sendJson(res, 423, cloudFail("RELEASE_HIDDEN", "Hidden pending safety review"));
        return;
      }

      if (req.method === "GET" && url.pathname === CLOUD_API_ROUTES.projectDetail("missing-game")) {
        sendJson(res, 404, cloudFail("PROJECT_NOT_FOUND", `No project for Bearer ${token}`));
        return;
      }

      if (req.method === "GET" && url.pathname === CLOUD_API_ROUTES.releaseRemixBundle(releaseId)) {
        const manifest: CloudRemixBundleManifest = {
          schemaVersion: 1,
          sourceReleaseId: releaseId,
          sourceTitle: "Starlit Drift",
          sourceDescription: "Cozy drift game",
          sourceTags: ["arcade"],
          sourceEngineId: "phaser-2d",
          sourceServingProfile: "standard-static",
          sourceAuthor: { id: "usr_1", handle: "maker", displayName: "Maker" },
          sourcePlayUrl: `${origin}/g/${releaseId}`,
          sourceProjectSlug: "starlit-drift",
          sourceProjectUrl: `${origin}/p/starlit-drift`,
          sourcePublishedAt: "2026-12-06T10:00:00.000Z",
          entry: "index.html",
          artifactDigestHex: "a".repeat(64),
          fileCount: 2,
          totalBytes: htmlBuf.byteLength + jsBuf.byteLength,
          files: [
            {
              path: "index.html",
              bytes: htmlBuf.byteLength,
              sha256Hex: htmlSha,
              contentType: "text/html; charset=utf-8",
              downloadUrl: CLOUD_API_ROUTES.releaseRemixFile(releaseId, "index.html"),
            },
            {
              path: "assets/main.js",
              bytes: jsBuf.byteLength,
              sha256Hex: jsSha,
              contentType: "text/javascript; charset=utf-8",
              downloadUrl: `${origin}${CLOUD_API_ROUTES.releaseRemixFile(releaseId, "assets/main.js")}`,
            },
          ],
          omittedPaths: ["assets/meshopt.wasm"],
        };
        sendJson(res, 200, cloudOk(manifest));
        return;
      }

      if (req.method === "GET" && url.pathname === CLOUD_API_ROUTES.releaseRemixBundle("relbadmanifest01")) {
        sendJson(
          res,
          200,
          cloudOk({
            schemaVersion: 1,
            sourceReleaseId: "relbadmanifest01",
            sourceTitle: "Evil",
            sourceDescription: "",
            sourceTags: [],
            sourceEngineId: "phaser-2d",
            sourceServingProfile: "standard-static",
            sourceAuthor: { id: "u1", handle: "h", displayName: "H" },
            sourcePlayUrl: `${origin}/g/relbadmanifest01`,
            sourcePublishedAt: "2026-12-06T10:00:00.000Z",
            entry: "index.html",
            artifactDigestHex: "a".repeat(64),
            fileCount: 2,
            totalBytes: 20,
            files: [
              {
                path: "index.html",
                bytes: 10,
                sha256Hex: "b".repeat(64),
                contentType: "text/html; charset=utf-8",
                downloadUrl: CLOUD_API_ROUTES.releaseRemixFile("relbadmanifest01", "index.html"),
              },
              {
                path: "payload.wasm",
                bytes: 10,
                sha256Hex: "c".repeat(64),
                contentType: "application/wasm",
                downloadUrl: CLOUD_API_ROUTES.releaseRemixFile("relbadmanifest01", "payload.wasm"),
              },
            ],
          }),
        );
        return;
      }

      if (req.method === "GET" && url.pathname === CLOUD_API_ROUTES.releaseRemixFile(releaseId, "assets/main.js")) {
        res.writeHead(200, {
          "content-type": "text/javascript; charset=utf-8",
          "content-length": String(jsBuf.byteLength),
          [CLOUD_UPLOAD_HEADERS.sha256]: jsSha,
          connection: "close",
        });
        res.end(jsBuf);
        return;
      }

      if (req.method === "GET" && url.pathname === CLOUD_API_ROUTES.releaseRemixFile(releaseId, "assets/oversize.js")) {
        // Chunked transfer (no Content-Length) that streams more bytes than expected!
        res.writeHead(200, {
          "content-type": "text/javascript; charset=utf-8",
          connection: "close",
        });
        res.write(Buffer.alloc(32, 0x41));
        res.end(Buffer.alloc(32, 0x42));
        return;
      }

      if (req.method === "GET" && url.pathname === CLOUD_API_ROUTES.releaseRemixFile(releaseId, "assets/corrupt.js")) {
        const corrupt = Buffer.from("tampered!!");
        res.writeHead(200, {
          "content-type": "text/javascript; charset=utf-8",
          "content-length": String(corrupt.byteLength),
          connection: "close",
        });
        res.end(corrupt);
        return;
      }

      if (req.method === "GET" && url.pathname === CLOUD_API_ROUTES.releaseRemixFile(releaseId, "assets/redirect.js")) {
        res.writeHead(302, { location: "https://evil.example/steal.js", connection: "close" });
        res.end();
        return;
      }

      if (req.method === "POST" && url.pathname === CLOUD_API_ROUTES.publishSessions) {
        const body = JSON.parse((await readBodyBuffer(req)).toString("utf8")) as {
          manifest: { files: Array<{ path: string; bytes: number; sha256Hex: string; contentType: string }> };
          metadata: Record<string, unknown>;
        };
        capturedCreateMetadata = body.metadata;
        if (body.metadata.expectedLatestReleaseId === "relstale12345678") {
          sendJson(res, 409, cloudFail("REVISION_CONFLICT", "Stale expectedLatestReleaseId"));
          return;
        }
        sendJson(
          res,
          201,
          cloudOk({
            sessionId: "sess_p2_1",
            releaseId,
            expiresAt: "2026-12-06T12:00:00.000Z",
            uploadFiles: body.manifest.files.map((f) => ({
              ...f,
              method: "PUT" as const,
              uploadUrl: CLOUD_API_ROUTES.publishSessionFile("sess_p2_1", f.path),
            })),
            commitUrl: CLOUD_API_ROUTES.publishSessionCommit("sess_p2_1"),
            abortUrl: CLOUD_API_ROUTES.publishSessionAbort("sess_p2_1"),
          }),
        );
        return;
      }

      if (req.method === "PUT" && url.pathname.startsWith("/api/v1/publish/sessions/sess_p2_1/files/")) {
        const relPath = url.pathname.slice("/api/v1/publish/sessions/sess_p2_1/files/".length);
        const buf = await readBodyBuffer(req);
        sendJson(
          res,
          200,
          cloudOk({ path: relPath, bytes: buf.byteLength, sha256Hex: sha256(buf), uploaded: true, uploadedCount: 1, totalCount: 1 }),
        );
        return;
      }

      if (req.method === "POST" && url.pathname === CLOUD_API_ROUTES.publishSessionCommit("sess_p2_1")) {
        sendJson(
          res,
          200,
          cloudOk({
            ...makeSampleRelease(origin, releaseId),
            projectSlug: "starlit-drift",
            projectUrl: `${origin}/p/starlit-drift`,
            allowRemix: true,
            remixedFromReleaseId: "relorig012345678",
          }),
        );
        return;
      }

      if (req.method === "PATCH" && url.pathname === CLOUD_API_ROUTES.releaseDetail(releaseId)) {
        capturedPatchBody = JSON.parse((await readBodyBuffer(req)).toString("utf8")) as Record<string, unknown>;
        sendJson(
          res,
          200,
          cloudOk({
            ...makeSampleRelease(origin, releaseId),
            allowRemix: Boolean(capturedPatchBody.allowRemix),
          }),
        );
        return;
      }

      sendJson(res, 404, cloudFail("INVALID_REQUEST", `Unexpected ${req.method} ${url.pathname}`));
    });

    // 1. resolveCloudProject: active, fail-closed 451 unavailable, 404 redacted error, local reserved slug block
    const resolved = await resolveCloudProject({ portalOrigin: origin, slug: "starlit-drift" });
    expect(resolved.available).toBe(true);
    if (resolved.available) {
      expect(resolved.project.slug).toBe("starlit-drift");
      expect(resolved.release.allowRemix).toBe(true);
    }

    const takenDown = await resolveCloudProject({ portalOrigin: origin, slug: "taken-down-game" });
    expect(takenDown).toEqual({
      available: false,
      slug: "taken-down-game",
      status: "taken_down",
      message: "Removed by moderation",
    });

    const takenDownErr = await resolveCloudProject({ portalOrigin: origin, slug: "taken-down-err" });
    expect(takenDownErr).toEqual({
      available: false,
      slug: "taken-down-err",
      status: "taken_down",
      message: "Removed for policy violation",
    });

    const hiddenErr = await resolveCloudProject({ portalOrigin: origin, slug: "hidden-err" });
    expect(hiddenErr).toEqual({
      available: false,
      slug: "hidden-err",
      status: "hidden_under_review",
      message: "Hidden pending safety review",
    });

    let notFoundErr: unknown;
    try {
      await resolveCloudProject({ portalOrigin: origin, slug: "missing-game", accessToken: token });
    } catch (err) {
      notFoundErr = err;
    }
    expect(notFoundErr).toBeInstanceOf(PressMakeCloudApiError);
    expect((notFoundErr as PressMakeCloudApiError).code).toBe("PROJECT_NOT_FOUND");
    expect((notFoundErr as Error).message).not.toContain(token);

    await expect(
      resolveCloudProject({ portalOrigin: origin, slug: "admin" }),
    ).rejects.toMatchObject({ code: "PROJECT_SLUG_INVALID" });

    // 2. fetchCloudRemixBundle: valid manifest & invalid manifest rejection
    const bundle = await fetchCloudRemixBundle({ portalOrigin: origin, releaseId });
    expect(bundle.files).toHaveLength(2);
    expect(bundle.omittedPaths).toEqual(["assets/meshopt.wasm"]);

    await expect(
      fetchCloudRemixBundle({ portalOrigin: origin, releaseId: "relbadmanifest01" }),
    ).rejects.toMatchObject({ code: "REMIX_BUNDLE_INVALID" });

    const cancelOversizedManifest = vi.fn();
    const oversizedManifest = new ReadableStream<Uint8Array>({
      start(controller) { controller.enqueue(new Uint8Array(300 * 1024)); },
      cancel: cancelOversizedManifest,
    });
    await expect(fetchCloudRemixBundle({
      portalOrigin: origin,
      releaseId,
      fetchImpl: async () => new Response(oversizedManifest),
    })).rejects.toMatchObject({ code: "REMIX_BUNDLE_INVALID" });
    expect(cancelOversizedManifest).toHaveBeenCalledOnce();

    // 3. downloadAndVerifyRemixFile: streaming verified download + SSRF/redirect/size/hash blocks
    let chunkProgressTotal = 0;
    const downloaded = await downloadAndVerifyRemixFile({
      portalOrigin: origin,
      downloadUrl: CLOUD_API_ROUTES.releaseRemixFile(releaseId, "assets/main.js"),
      expectedBytes: jsBuf.byteLength,
      expectedSha256Hex: jsSha,
      onChunkBytes: (delta) => {
        chunkProgressTotal += delta;
      },
    });
    expect(downloaded.byteLength).toBe(jsBuf.byteLength);
    expect(downloaded.sha256Hex).toBe(jsSha);
    expect(chunkProgressTotal).toBe(jsBuf.byteLength);

    // Cross-origin SSRF & non-remix same-origin API route rejected BEFORE fetch
    await expect(
      downloadAndVerifyRemixFile({
        portalOrigin: origin,
        downloadUrl: `https://evil.example${CLOUD_API_ROUTES.releaseRemixFile(releaseId, "index.html")}`,
        expectedBytes: htmlBuf.byteLength,
        expectedSha256Hex: htmlSha,
      }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });

    await expect(
      downloadAndVerifyRemixFile({
        portalOrigin: origin,
        downloadUrl: "/api/v1/auth/me",
        expectedBytes: 10,
        expectedSha256Hex: htmlSha,
      }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });

    // Streaming oversize (no Content-Length) -> SIZE_MISMATCH
    await expect(
      downloadAndVerifyRemixFile({
        portalOrigin: origin,
        downloadUrl: CLOUD_API_ROUTES.releaseRemixFile(releaseId, "assets/oversize.js"),
        expectedBytes: 16,
        expectedSha256Hex: htmlSha,
      }),
    ).rejects.toMatchObject({ code: "SIZE_MISMATCH" });

    // Tampered payload bytes -> SHA256_MISMATCH
    await expect(
      downloadAndVerifyRemixFile({
        portalOrigin: origin,
        downloadUrl: CLOUD_API_ROUTES.releaseRemixFile(releaseId, "assets/corrupt.js"),
        expectedBytes: 10,
        expectedSha256Hex: "f".repeat(64),
      }),
    ).rejects.toMatchObject({ code: "SHA256_MISMATCH" });

    // Redirect refused
    await expect(
      downloadAndVerifyRemixFile({
        portalOrigin: origin,
        downloadUrl: CLOUD_API_ROUTES.releaseRemixFile(releaseId, "assets/redirect.js"),
        expectedBytes: 10,
        expectedSha256Hex: "f".repeat(64),
      }),
    ).rejects.toMatchObject({ code: "SERVICE_UNAVAILABLE" });

    // 4. Phase 2 metadata passthrough in publishArtifactToPressMakeCloud & updateRelease
    const artDir = await makeTempDir("pm-cloud-p2-art-");
    await writeFile(path.join(artDir, "index.html"), htmlBuf);

    const client = new PressMakeCloudClient({ portalOrigin: origin, accessToken: token });
    const pub = await client.publishArtifact({
      publishOpId: "op-phase2-publish-0001",
      projectId: "proj-starlit",
      revision: 2,
      filesDir: artDir,
      engineId: "phaser-2d",
      servingProfile: "standard-static",
      metadata: {
        title: "Starlit Drift",
        description: "v2",
        tags: ["arcade"],
        visibility: "public",
        projectKey: "proj-starlit",
        revisionNumber: 2,
        projectSlug: "starlit-drift",
        expectedLatestReleaseId: "relprev012345678",
        idempotencyKey: "idem-key-0123456789abcdef",
        allowRemix: true,
        remixedFromReleaseId: "relorig012345678",
      },
    });
    expect(pub.release.projectSlug).toBe("starlit-drift");
    expect(capturedCreateMetadata).toMatchObject({
      projectSlug: "starlit-drift",
      expectedLatestReleaseId: "relprev012345678",
      idempotencyKey: "idem-key-0123456789abcdef",
      allowRemix: true,
      remixedFromReleaseId: "relorig012345678",
    });

    // Stale expectedLatestReleaseId surfaces retryable 409 REVISION_CONFLICT
    await expect(
      client.publishArtifact({
        publishOpId: "op-phase2-conflict",
        projectId: "proj-starlit",
        revision: 2,
        filesDir: artDir,
        engineId: "phaser-2d",
        servingProfile: "standard-static",
        metadata: {
          title: "Starlit Drift",
          description: "stale",
          tags: [],
          visibility: "public",
          projectKey: "proj-starlit",
          expectedLatestReleaseId: "relstale12345678",
        },
      }),
    ).rejects.toMatchObject({ code: "REVISION_CONFLICT", status: 409, retryable: true });

    // updateRelease supports toggling allowRemix
    const patched = await client.updateRelease(releaseId, { allowRemix: false });
    expect(patched.allowRemix).toBe(false);
    expect(capturedPatchBody).toEqual({ allowRemix: false });
  });

  it("recovers committed receipt idempotently on disconnect-after-commit without premature DELETE abort or duplicate uploads", async () => {
    const artDir = await makeTempDir("pm-cloud-idem-recover-");
    const html = Buffer.from("<!doctype html><html><body>Recover</body></html>");
    await writeFile(path.join(artDir, "index.html"), html);
    const { manifest } = await prepareAndScanCloudPublishManifest({
      filesDir: artDir,
      engineId: "phaser-2d",
      servingProfile: "standard-static",
    });

    const committedRelease: CloudPublishedRelease = {
      releaseId: "relrecover000001",
      title: "Recoverable Game",
      description: "Committed before disconnect",
      tags: ["arcade"],
      engineId: "phaser-2d",
      servingProfile: "standard-static",
      entry: "index.html",
      artifactDigestHex: manifest.artifactDigestHex,
      requiresWasmEval: false,
      visibility: "public",
      status: "active",
      fileCount: 1,
      totalBytes: html.byteLength,
      publishedAt: "2026-12-08T00:00:00.000Z",
      updatedAt: "2026-12-08T00:00:00.000Z",
      playUrl: "https://play.bigsmart.cc/g/relrecover000001",
      sandboxOrigin: "https://g-relrecover000001.bigsmart.cc",
      projectKey: "proj-recover",
      projectSlug: "recoverable-game",
      projectUrl: "https://play.bigsmart.cc/p/recoverable-game",
      revisionNumber: 1,
      isLatestRelease: true,
      author: { id: "usr-1", handle: "dev", displayName: "Dev" },
    };

    // Register the commit and disconnect before a response reaches the client.
    let commitAttempts = 0;
    const createBodies: string[] = [];
    let abortCalls = 0;
    let putCalls = 0;
    const server = await startMockCloudServer(async (req, res) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      if (req.method === "POST" && url.pathname === CLOUD_API_ROUTES.publishSessions) {
        const requestBody = (await readBodyBuffer(req)).toString("utf8");
        createBodies.push(requestBody);
        if (commitAttempts === 1) {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify(cloudOk({
            sessionId: "sess_rec_1",
            releaseId: committedRelease.releaseId,
            alreadyCommitted: true,
            release: committedRelease,
          })));
          return;
        }
        const body = JSON.parse(requestBody) as {
          manifest: { files: Array<{ path: string; bytes: number; sha256Hex: string; contentType: string }> };
        };
        res.writeHead(201, { "content-type": "application/json" });
        res.end(
          JSON.stringify(
            cloudOk({
              sessionId: "sess_rec_1",
              releaseId: committedRelease.releaseId,
              expiresAt: "2026-12-08T01:00:00.000Z",
              uploadFiles: body.manifest.files.map((f) => ({
                ...f,
                method: "PUT",
                uploadUrl: CLOUD_API_ROUTES.publishSessionFile("sess_rec_1", f.path),
              })),
              commitUrl: CLOUD_API_ROUTES.publishSessionCommit("sess_rec_1"),
              abortUrl: CLOUD_API_ROUTES.publishSessionAbort("sess_rec_1"),
            }),
          ),
        );
        return;
      }
      if (req.method === "PUT" && url.pathname.startsWith("/api/v1/publish/sessions/sess_rec_1/files/")) {
        putCalls += 1;
        const body = await readBodyBuffer(req);
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify(
            cloudOk({
              path: "index.html",
              bytes: body.byteLength,
              sha256Hex: sha256(body),
              uploaded: true,
              uploadedCount: 1,
              totalCount: 1,
            }),
          ),
        );
        return;
      }
      if (req.method === "POST" && url.pathname === CLOUD_API_ROUTES.publishSessionCommit("sess_rec_1")) {
        commitAttempts += 1;
        await readBodyBuffer(req);
        res.destroy();
        return;
      }
      if (req.method === "DELETE") {
        abortCalls += 1;
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify(cloudOk({ aborted: true, sessionId: "sess_rec_1" })));
        return;
      }
      res.writeHead(404);
      res.end();
    });

    const recovered = await publishArtifactToPressMakeCloud({
      portalOrigin: server.origin,
      accessToken: "pm_tok_recover",
      publishOpId: "pmpub-recover-0001",
      projectId: "proj-recover",
      revision: 1,
      filesDir: artDir,
      engineId: "phaser-2d",
      servingProfile: "standard-static",
      expectProjectAbsent: true,
      metadata: {
        title: "Recoverable Game",
        description: "Committed before disconnect",
        tags: ["arcade"],
        visibility: "public",
        projectKey: "proj-recover",
        idempotencyKey: "pmpub-recover-0001",
      },
    });
    expect(recovered.release.releaseId).toBe(committedRelease.releaseId);
    expect(commitAttempts).toBe(1);
    expect(createBodies).toHaveLength(2);
    expect(createBodies[0]).toBe(createBodies[1]);
    expect(JSON.parse(createBodies[1]!)).toMatchObject({ expectedProjectAbsent: true });
    expect(putCalls).toBe(1);
    expect(abortCalls).toBe(0);

    // Case 2: Replaying from POST /publish/sessions when alreadyCommitted=true skips all PUTs & commit!
    let putCalls2 = 0;
    let commitCalls2 = 0;
    const server2 = await startMockCloudServer(async (req, res) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      if (req.method === "POST" && url.pathname === CLOUD_API_ROUTES.publishSessions) {
        await readBodyBuffer(req);
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify(
            cloudOk({
              sessionId: "sess_rec_1",
              releaseId: committedRelease.releaseId,
              expiresAt: "2026-12-08T01:00:00.000Z",
              uploadFiles: [],
              commitUrl: CLOUD_API_ROUTES.publishSessionCommit("sess_rec_1"),
              abortUrl: CLOUD_API_ROUTES.publishSessionAbort("sess_rec_1"),
              alreadyCommitted: true,
              release: committedRelease,
            }),
          ),
        );
        return;
      }
      if (req.method === "PUT") putCalls2 += 1;
      if (req.method === "POST" && url.pathname.endsWith("/commit")) commitCalls2 += 1;
      res.writeHead(500);
      res.end();
    });

    const replayed = await publishArtifactToPressMakeCloud({
      portalOrigin: server2.origin,
      accessToken: "pm_tok_recover",
      publishOpId: "pmpub-recover-0001",
      projectId: "proj-recover",
      revision: 1,
      filesDir: artDir,
      engineId: "phaser-2d",
      servingProfile: "standard-static",
      metadata: {
        title: "Recoverable Game",
        description: "Committed before disconnect",
        tags: ["arcade"],
        visibility: "public",
        projectKey: "proj-recover",
        idempotencyKey: "pmpub-recover-0001",
      },
    });
    expect(replayed.release.releaseId).toBe(committedRelease.releaseId);
    expect(putCalls2).toBe(0);
    expect(commitCalls2).toBe(0);
  });
});

describe("host/cloud-publish-ops prepareSealedArtifactForCloudPublishOp", () => {
  async function createMockHostContext(opts: {
    engineId: "phaser-2d" | "three-3d" | "godot-4";
    servingProfile: "standard-static" | "cross-origin-isolated";
    includeCover?: boolean;
    publishable?: boolean;
    requireSignedSuite?: boolean;
  }) {
    const workspaceDir = await makeTempDir("pm-cloud-op-ws-");
    const filesDir = await makeTempDir("pm-cloud-op-files-");
    const htmlBuf = Buffer.from("<!doctype html><html><body>ok</body></html>");
    await writeFile(path.join(filesDir, "index.html"), htmlBuf);
    if (opts.includeCover) {
      await mkdir(path.join(workspaceDir, ".pressmake"), { recursive: true });
      await writeFile(path.join(workspaceDir, ".pressmake", "cover.png"), makeValidCoverPng(320, 180));
    }

    const digest = "b".repeat(64);
    const leaseReleased = vi.fn();
    const verifySealedArtifact = vi.fn(async () => ({
      ok: true as const,
      filesDir,
      manifest: {
        schemaVersion: 1 as const,
        engineId: opts.engineId,
        servingProfile: opts.servingProfile,
        entry: "index.html",
        totalBytes: htmlBuf.byteLength,
        files: [
          {
            path: "index.html",
            bytes: htmlBuf.byteLength,
            sha256Hex: sha256(htmlBuf),
          },
        ],
      },
    }));

    const revRecord = {
      projectId: "proj-1",
      revision: 2,
      sourceRev: "c".repeat(64),
      artifactDigestHex: digest,
      artifactDigestLabel: "b".repeat(16),
      evidenceId: "ev-1",
      verificationTrack: "full_gate" as const,
      needsFullShipCheck: false,
    };

    const mockEvidence = {
      evidenceId: "ev-1",
      verificationLevel: "gameplay_verified",
      promotable: true,
      assertions: [],
    };

    const ctx = {
      project: {
        projectId: "proj-1",
        name: "Sunlit Racer",
        engineId: opts.engineId,
      },
      projectSessionId: "11111111-1111-4111-8111-111111111111",
      canonicalWorkspaceDir: workspaceDir,
      ledger: {
        acquireMaintenanceLease: vi.fn(() => ({ leaseId: "lease-1" })),
        assertRevisionPublishable: vi.fn(() => {
          if (opts.publishable === false) {
            throw new PromotionGateError("Revision failed promotion gate");
          }
          return revRecord;
        }),
        getEvidence: vi.fn(() => mockEvidence),
      },
      store: {
        verifySealedArtifact,
        readSourceFile: vi.fn(async () => (opts.requireSignedSuite ? "{}" : null)),
      },
    };

    const host = {
      requireProject: () => ctx,
      assertNotClosing: vi.fn(),
      assertMatchingProjectId: vi.fn(),
      trackMaintenanceOp: vi.fn((_c, fn) => fn(new AbortController())),
      safeReleaseMaintenanceLease: leaseReleased,
      loadVerifiedBuiltArtifact: vi.fn(async () => ({
        outDir: filesDir,
        artifactDigestHex: digest,
      })),
    } as unknown as StudioHostOpsContext;

    return { host, workspaceDir, filesDir, digest, leaseReleased, verifySealedArtifact };
  }

  it("returns verified filesDir, manifest, digest, and optional cover path with ZERO base64 bytes", async () => {
    const { host, digest, leaseReleased, verifySealedArtifact } = await createMockHostContext({
      engineId: "phaser-2d",
      servingProfile: "standard-static",
      includeCover: true,
    });

    const prepared = await prepareSealedArtifactForCloudPublishOp(host, {
      projectId: "proj-1",
      projectSessionId: "11111111-1111-4111-8111-111111111111",
      revision: 2,
    });

    expect(verifySealedArtifact).toHaveBeenCalledWith(digest, expect.anything());
    expect(leaseReleased).toHaveBeenCalledWith(expect.anything(), "lease-1");
    expect(prepared.engineId).toBe("phaser-2d");
    expect(prepared.servingProfile).toBe("standard-static");
    expect(prepared.projectName).toBe("Sunlit Racer");
    expect(prepared.artifactDigestHex).toBe(digest);
    expect(prepared.files).toHaveLength(1);
    expect(prepared.files[0]?.path).toBe("index.html");
    expect(prepared.files[0]?.contentType).toBe("text/html; charset=utf-8");
    expect(prepared.coverImagePath).toMatch(/\.pressmake[\\/]cover\.png$/);
    expect(JSON.stringify(prepared)).not.toContain("bytesBase64");
  });

  it("blocks godot-4 projects before touching CAS", async () => {
    const { host, verifySealedArtifact } = await createMockHostContext({
      engineId: "godot-4",
      servingProfile: "cross-origin-isolated",
    });
    await expect(
      prepareSealedArtifactForCloudPublishOp(host, {
        projectId: "proj-1",
        projectSessionId: "11111111-1111-4111-8111-111111111111",
        revision: 2,
      }),
    ).rejects.toThrow(/UNSUPPORTED_ENGINE/);
    expect(verifySealedArtifact).not.toHaveBeenCalled();
  });

  it("enforces PromotionGateError when signed shared browser verification is missing", async () => {
    const { host, leaseReleased } = await createMockHostContext({
      engineId: "phaser-2d",
      servingProfile: "standard-static",
      requireSignedSuite: true,
    });
    await expect(
      prepareSealedArtifactForCloudPublishOp(host, {
        projectId: "proj-1",
        projectSessionId: "11111111-1111-4111-8111-111111111111",
        revision: 2,
      }),
    ).rejects.toBeInstanceOf(PromotionGateError);
    expect(leaseReleased).toHaveBeenCalledWith(expect.anything(), "lease-1");
  });

  it("blocks cross-origin-isolated serving profile even on three-3d", async () => {
    const { host, leaseReleased } = await createMockHostContext({
      engineId: "three-3d",
      servingProfile: "cross-origin-isolated",
    });
    await expect(
      prepareSealedArtifactForCloudPublishOp(host, {
        projectId: "proj-1",
        projectSessionId: "11111111-1111-4111-8111-111111111111",
        revision: 2,
      }),
    ).rejects.toThrow(/UNSUPPORTED_SERVING_PROFILE/);
    expect(leaseReleased).toHaveBeenCalledWith(expect.anything(), "lease-1");
  });

  it("prioritizes .pressmake/cloud-cover.{webp,png,jpg} before falling back to .pressmake/cover.png and ignores symlinks", async () => {
    const wsDir = await makeTempDir("pm-cloud-cover-prio-");
    const outsideDir = await makeTempDir("pm-cloud-cover-outside-");
    const metaDir = path.join(wsDir, ".pressmake");
    await mkdir(metaDir, { recursive: true });

    const fallbackPng = path.join(metaDir, "cover.png");
    const cloudJpg = path.join(metaDir, "cloud-cover.jpg");
    const cloudPng = path.join(metaDir, "cloud-cover.png");
    const cloudWebp = path.join(metaDir, "cloud-cover.webp");

    // 1. Fallback to cover.png when no cloud-cover.* exists
    await writeFile(fallbackPng, makeValidCoverPng(320, 180));
    expect(await resolveOptionalProjectCoverPath(wsDir)).toMatch(/\.pressmake[\\/]cover\.png$/);

    // 2. cloud-cover.jpg beats cover.png
    await writeFile(cloudJpg, Buffer.from([0xff, 0xd8, 0xff, 0xd9]));
    expect(await resolveOptionalProjectCoverPath(wsDir)).toMatch(/\.pressmake[\\/]cloud-cover\.jpg$/);

    // 3. cloud-cover.png beats cloud-cover.jpg
    await writeFile(cloudPng, makeValidCoverPng(640, 360));
    expect(await resolveOptionalProjectCoverPath(wsDir)).toMatch(/\.pressmake[\\/]cloud-cover\.png$/);

    // 4. cloud-cover.webp beats cloud-cover.png and passes inspectAndValidateCoverFile
    await writeFile(cloudWebp, makeValidCoverWebp(1280, 720));
    const resolvedWebp = await resolveOptionalProjectCoverPath(wsDir);
    expect(resolvedWebp).toMatch(/\.pressmake[\\/]cloud-cover\.webp$/);
    const inspected = await inspectAndValidateCoverFile(resolvedWebp!);
    expect(inspected.validated).toMatchObject({
      mimeType: "image/webp",
      extension: "webp",
      width: 1280,
      height: 720,
    });

    // 5. Symlinked cloud-cover.webp is ignored (never escapes .pressmake) and falls back cleanly
    await rm(cloudWebp, { force: true });
    const outsideFile = path.join(outsideDir, "secret.webp");
    await writeFile(outsideFile, makeValidCoverWebp(1280, 720));
    await symlink(outsideFile, cloudWebp);
    expect(await resolveOptionalProjectCoverPath(wsDir)).toMatch(/\.pressmake[\\/]cloud-cover\.png$/);
  });
});
