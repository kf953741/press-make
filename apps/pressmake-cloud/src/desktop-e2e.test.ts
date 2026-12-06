/**
 * Real cross-layer HTTP E2E integration test bridging:
 *   - Stage 1 `@pressmake/cloud-contract`
 *   - Stage 2A `apps/pressmake-cloud` real Worker `fetch` handler mounted on Node `http.createServer`
 *   - Stage 2B `packages/studio-host/src/deploy/pressmake-cloud.ts` real streaming HTTP client
 *
 * Exercises the full production wire protocol over loopback TCP HTTP:
 *   PKCE S256 OAuth -> Desktop code exchange -> streaming multi-chunk 2D/3D artifact + PNG cover
 *   upload -> immutable releaseId commit -> `g-{releaseId}.bigsmart.cc` sandbox serving & CSP/Cache
 *   headers -> portal `/g/{releaseId}` & `/` community plaza snapshot -> abuse report auto-hide
 *   -> admin one-click takedown & edge cache purge -> sandbox returns 451.
 */

import { createHash, randomBytes } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import http, { type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { deflateSync } from "node:zlib";
import { afterEach, describe, expect, it } from "vitest";
import {
  CLOUD_API_ROUTES,
  CLOUD_COOKIE_NAMES,
  type CloudAdminAuditLogsResponse,
  type CloudAdminTakedownResponse,
  type CloudApiResponse,
  type CloudCommunityFeedSnapshot,
  type CloudCreateReportResponse,
  type CloudUploadProgressEvent,
} from "@pressmake/cloud-contract";
import {
  PressMakeCloudApiError,
  exchangeDesktopAuthCode,
  listMyReleases,
  logoutCloudSession,
  publishArtifactToPressMakeCloud,
  renderCloudPlayQrSvg,
  unpublishRelease,
  updateRelease,
  verifySession,
} from "../../../packages/studio-host/src/deploy/pressmake-cloud.js";
import type { ExecutionContext } from "./cf-types.js";
import type { CloudGitHubProfile, CloudWorkerEnv } from "./env.js";
import { createCloudWorker } from "./index.js";
import {
  InMemoryCfCache,
  InMemoryR2Bucket,
  SqliteD1Database,
} from "./test-harness/in-memory-bindings.js";

const tempDirs: string[] = [];
const activeClosers: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (activeClosers.length > 0) {
    const close = activeClosers.pop()!;
    await close();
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

function crc32(buf: Uint8Array): number {
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    crc ^= buf[i]!;
    for (let j = 0; j < 8; j++) {
      crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, data: Uint8Array): Buffer {
  const typeBytes = Buffer.from(type, "ascii");
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.byteLength, 0);
  const body = Buffer.concat([typeBytes, data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body), 0);
  return Buffer.concat([len, body, crc]);
}

function makeValidPngBuffer(width = 320, height = 180): Buffer {
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const stride = width * 4 + 1;
  const raw = Buffer.alloc(stride * height);
  for (let y = 0; y < height; y++) {
    const rowStart = y * stride;
    raw[rowStart] = 0; // filter: none
    for (let x = 0; x < width; x++) {
      const px = rowStart + 1 + x * 4;
      raw[px] = 48;
      raw[px + 1] = 128;
      raw[px + 2] = 220;
      raw[px + 3] = 255;
    }
  }
  const idat = deflateSync(raw);
  return Buffer.concat([
    sig,
    pngChunk("IHDR", ihdr),
    pngChunk("IDAT", idat),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
}

function makeSampleGlbBuffer(payloadBytes = 140 * 1024): Buffer {
  // Minimal valid GLB v2 container header ("glTF", version 2, total length) + padded binary payload
  // Sized > 128 KiB to exercise multi-chunk 64 KiB streaming upload across real TCP HTTP.
  const totalLength = 12 + payloadBytes;
  const buf = Buffer.alloc(totalLength, 0x20);
  buf.write("glTF", 0, "ascii");
  buf.writeUInt32LE(2, 4);
  buf.writeUInt32LE(totalLength, 8);
  return buf;
}

function generatePkcePair(): { readonly codeVerifier: string; readonly codeChallenge: string } {
  const codeVerifier = randomBytes(32).toString("base64url");
  const codeChallenge = createHash("sha256").update(codeVerifier, "ascii").digest("base64url");
  return { codeVerifier, codeChallenge };
}

interface RawHttpResponse {
  readonly status: number;
  readonly headers: http.IncomingHttpHeaders;
  readonly setCookies: readonly string[];
  readonly body: Buffer;
  text(): string;
  json<T>(): T;
}

function rawHttpRequest(params: {
  readonly port: number;
  readonly hostHeader: string;
  readonly method: string;
  readonly path: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly body?: Buffer | string;
}): Promise<RawHttpResponse> {
  return new Promise((resolve, reject) => {
    const payload =
      params.body === undefined
        ? undefined
        : Buffer.isBuffer(params.body)
          ? params.body
          : Buffer.from(params.body, "utf8");
    const req = http.request(
      {
        host: "127.0.0.1",
        port: params.port,
        method: params.method,
        path: params.path,
        headers: {
          host: params.hostHeader,
          ...(payload !== undefined ? { "content-length": String(payload.byteLength) } : {}),
          ...params.headers,
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer | string) => {
          chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
        });
        res.on("end", () => {
          const body = Buffer.concat(chunks);
          const rawSetCookie = res.headers["set-cookie"];
          const setCookies = Array.isArray(rawSetCookie)
            ? rawSetCookie
            : rawSetCookie
              ? [rawSetCookie]
              : [];
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            setCookies,
            body,
            text: () => body.toString("utf8"),
            json: <T>() => JSON.parse(body.toString("utf8")) as T,
          });
        });
      },
    );
    req.on("error", reject);
    if (payload !== undefined) {
      req.write(payload);
    }
    req.end();
  });
}

function extractCookieValue(setCookies: readonly string[], name: string): string | null {
  for (const header of setCookies) {
    const firstPart = header.split(";")[0]?.trim() ?? "";
    const eq = firstPart.indexOf("=");
    if (eq > 0 && firstPart.slice(0, eq) === name) {
      return firstPart.slice(eq + 1);
    }
  }
  return null;
}

interface MountedCloudHttpServer {
  readonly port: number;
  readonly portalOrigin: string;
  readonly portalHost: string;
  readonly adminToken: string;
  readonly turnstileToken: string;
  readonly sentOtps: string[];
  readonly db: SqliteD1Database;
  readonly bucket: InMemoryR2Bucket;
  readonly cache: InMemoryCfCache;
}

async function mountRealCloudWorkerOverHttp(opts?: {
  readonly onRequest?: (method: string, pathname: string) => Promise<void> | void;
}): Promise<MountedCloudHttpServer> {
  const db = new SqliteD1Database();
  const bucket = new InMemoryR2Bucket();
  const cache = new InMemoryCfCache();
  const sentOtps: string[] = [];
  const adminToken = "e2e-admin-secret-token-2026";
  const turnstileToken = "e2e-valid-turnstile-token";
  const githubProfiles = new Map<string, CloudGitHubProfile>([
    [
      "gh-oauth-code-creator",
      {
        id: "77001",
        login: "studio-creator",
        name: "Studio Creator",
        avatarUrl: "https://avatars.githubusercontent.com/u/77001",
        email: "creator@example.com",
      },
    ],
  ]);

  const currentMs = Date.parse("2026-12-06T12:00:00.000Z");

  const worker = createCloudWorker({
    cache,
    now: () => new Date(currentMs),
    verifyTurnstile: async ({ token }) => ({ success: token === turnstileToken }),
    exchangeGitHubCode: async ({ code }) => {
      const profile = githubProfiles.get(code);
      if (!profile) throw new Error(`Unknown GitHub code: ${code}`);
      return profile;
    },
    sendEmail: async ({ text }) => {
      const match = /\b(\d{6})\b/.exec(text);
      if (match?.[1]) sentOtps.push(match[1]);
    },
  });

  let env!: CloudWorkerEnv;

  const server = http.createServer((req: IncomingMessage, res: ServerResponse) => {
    void (async () => {
      const host = req.headers.host || `127.0.0.1:${(server.address() as AddressInfo).port}`;
      const method = (req.method ?? "GET").toUpperCase();
      const scheme = host.endsWith(".bigsmart.cc") ? "https" : "http";
      const requestUrl = `${scheme}://${host}${req.url ?? "/"}`;
      if (opts?.onRequest) {
        await opts.onRequest(method, new URL(requestUrl).pathname);
      }

      const headers = new Headers();
      for (const [key, value] of Object.entries(req.headers)) {
        if (value === undefined) continue;
        if (Array.isArray(value)) {
          for (const item of value) headers.append(key, item);
        } else {
          headers.set(key, value);
        }
      }

      const hasBody =
        method !== "GET" &&
        method !== "HEAD" &&
        (req.headers["content-length"] !== undefined ||
          req.headers["transfer-encoding"] !== undefined);

      const webReq = new Request(requestUrl, {
        method,
        headers,
        ...(hasBody
          ? {
              body: Readable.toWeb(req) as ReadableStream<Uint8Array>,
              duplex: "half",
            }
          : {}),
      } as RequestInit);

      const pending: Promise<unknown>[] = [];
      const execCtx: ExecutionContext = {
        waitUntil(promise) {
          pending.push(promise);
        },
        passThroughOnException() {
          // noop
        },
      };

      const webRes = await worker.fetch(webReq, env, execCtx);
      if (pending.length > 0) {
        await Promise.all(pending);
      }

      const outHeaders: Record<string, string | string[]> = {};
      const setCookies =
        typeof webRes.headers.getSetCookie === "function" ? webRes.headers.getSetCookie() : [];
      webRes.headers.forEach((value, key) => {
        if (key.toLowerCase() === "set-cookie") return;
        outHeaders[key] = value;
      });
      if (setCookies.length > 0) {
        outHeaders["set-cookie"] = setCookies;
      }

      const outBuf =
        method === "HEAD" || !webRes.body
          ? Buffer.alloc(0)
          : Buffer.from(await webRes.arrayBuffer());
      if (!res.destroyed) {
        res.writeHead(webRes.status, outHeaders);
        res.end(outBuf);
      }
    })().catch((err) => {
      if (res.destroyed) return;
      const body = Buffer.from(
        JSON.stringify({ ok: false, error: { code: "INTERNAL_ERROR", message: String(err) } }),
        "utf8",
      );
      if (!res.headersSent) {
        res.writeHead(500, {
          "content-type": "application/json; charset=utf-8",
          "content-length": String(body.byteLength),
        });
      }
      res.end(body);
    });
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const port = (server.address() as AddressInfo).port;
  const portalHost = `127.0.0.1:${port}`;
  const portalOrigin = `http://${portalHost}`;

  env = {
    DB: db,
    GAMES_BUCKET: bucket,
    PORTAL_ORIGIN: portalOrigin,
    SANDBOX_HOST_PATTERN: "g-{releaseId}.bigsmart.cc",
    ALLOW_LOCALHOST_HTTP: "true",
    GITHUB_CLIENT_ID: "e2e-gh-client-id",
    GITHUB_CLIENT_SECRET: "e2e-gh-client-secret",
    RESEND_API_KEY: "e2e-resend-key",
    EMAIL_FROM: "PressMake Cloud <noreply@bigsmart.cc>",
    TURNSTILE_SITE_KEY: "e2e-turnstile-site-key",
    TURNSTILE_SECRET_KEY: "e2e-turnstile-secret-key",
    ADMIN_TOKEN: adminToken,
    SECRET_HASH_PEPPER: "e2e-pepper-2026",
  };

  activeClosers.push(async () => {
    await new Promise<void>((resolve) => {
      server.closeAllConnections?.();
      server.close(() => resolve());
    });
    db.close();
  });

  return {
    port,
    portalOrigin,
    portalHost,
    adminToken,
    turnstileToken,
    sentOtps,
    db,
    bucket,
    cache,
  };
}

describe("PressMake Cloud Phase 1 real HTTP cross-layer integration (2A <-> 2B)", () => {
  it("runs PKCE S256 -> streaming 2D/3D + PNG cover publish -> g-{releaseId}.bigsmart.cc sandbox & portal -> report auto-hide -> admin takedown 451", async () => {
    const cloud = await mountRealCloudWorkerOverHttp();

    // =========================================================================
    // 1. Real PKCE S256 desktop auth flow (2A Portal + GitHub OAuth -> 2B exchangeDesktopAuthCode)
    // =========================================================================
    const { codeVerifier, codeChallenge } = generatePkcePair();
    const desktopState = randomBytes(24).toString("base64url");
    const callbackPort = 45123;

    const landingRes = await rawHttpRequest({
      port: cloud.port,
      hostHeader: cloud.portalHost,
      method: "GET",
      path: `${CLOUD_API_ROUTES.portalDesktopAuth}?provider=github&state=${encodeURIComponent(desktopState)}&code_challenge=${encodeURIComponent(codeChallenge)}&code_challenge_method=S256&callback_port=${callbackPort}`,
    });
    expect(landingRes.status).toBe(200);
    expect(landingRes.headers["x-frame-options"]).toBe("DENY");
    expect(landingRes.headers["x-robots-tag"]).toContain("noindex");
    expect(landingRes.text()).toContain("Continue with GitHub");

    const oauthStartRes = await rawHttpRequest({
      port: cloud.port,
      hostHeader: cloud.portalHost,
      method: "GET",
      path: `${CLOUD_API_ROUTES.authGithubStart}?intent=desktop&state=${encodeURIComponent(desktopState)}&code_challenge=${encodeURIComponent(codeChallenge)}&code_challenge_method=S256&callback_port=${callbackPort}`,
    });
    expect(oauthStartRes.status).toBe(302);
    const githubLocation = new URL(String(oauthStartRes.headers.location));
    const oauthState = githubLocation.searchParams.get("state")!;
    expect(oauthState.length).toBeGreaterThanOrEqual(16);

    const oauthStateCookie = extractCookieValue(
      oauthStartRes.setCookies,
      CLOUD_COOKIE_NAMES.oauthState,
    );
    expect(oauthStateCookie).toBe(oauthState);
    expect(oauthStartRes.setCookies[0]).toContain("HttpOnly");
    expect(oauthStartRes.setCookies[0]).toContain("Secure");
    expect(oauthStartRes.setCookies[0]).not.toMatch(/Domain=/i);

    const oauthCbRes = await rawHttpRequest({
      port: cloud.port,
      hostHeader: cloud.portalHost,
      method: "GET",
      path: `${CLOUD_API_ROUTES.authGithubCallback}?code=gh-oauth-code-creator&state=${encodeURIComponent(oauthState)}`,
      headers: {
        cookie: `${CLOUD_COOKIE_NAMES.oauthState}=${oauthStateCookie}`,
      },
    });
    expect(oauthCbRes.status).toBe(302);
    const loopbackRedirect = new URL(String(oauthCbRes.headers.location));
    expect(loopbackRedirect.origin).toBe(`http://127.0.0.1:${callbackPort}`);
    expect(loopbackRedirect.pathname).toBe("/auth/callback");
    expect(loopbackRedirect.searchParams.get("state")).toBe(desktopState);
    const desktopAuthCode = loopbackRedirect.searchParams.get("code")!;
    expect(desktopAuthCode.length).toBeGreaterThanOrEqual(16);

    // 2B real HTTP PKCE S256 token exchange
    const exchanged = await exchangeDesktopAuthCode({
      portalOrigin: cloud.portalOrigin,
      code: desktopAuthCode,
      codeVerifier,
    });
    expect(exchanged.tokenType).toBe("Bearer");
    expect(exchanged.accessToken.length).toBeGreaterThanOrEqual(24);
    expect(exchanged.user.handle).toBe("studio-creator");
    expect(exchanged.quotas.dailyPublishesLimit).toBeGreaterThan(0);

    // Single-use code replay must fail with AUTH_CODE_CONSUMED
    let replayErr: unknown;
    try {
      await exchangeDesktopAuthCode({
        portalOrigin: cloud.portalOrigin,
        code: desktopAuthCode,
        codeVerifier,
      });
    } catch (err) {
      replayErr = err;
    }
    expect(replayErr).toBeInstanceOf(PressMakeCloudApiError);
    expect((replayErr as PressMakeCloudApiError).code).toBe("AUTH_CODE_CONSUMED");

    // 2B verifySession over real HTTP
    const me = await verifySession({
      portalOrigin: cloud.portalOrigin,
      accessToken: exchanged.accessToken,
    });
    expect(me.authenticated).toBe(true);
    if (me.authenticated) {
      expect(me.user.id).toBe(exchanged.user.id);
    }

    // =========================================================================
    // 2. 2B real streaming upload of 3D static dir (index.html + JS + GLB) + PNG cover
    // =========================================================================
    const dir3d = await makeTempDir("pm-e2e-3d-");
    const coverDir = await makeTempDir("pm-e2e-cover-");
    await mkdir(path.join(dir3d, "assets"), { recursive: true });

    const html3d = Buffer.from(
      '<!doctype html><html><head><meta charset="utf-8"><title>Voxel Drift 3D</title></head><body><script src="./assets/main.js"></script></body></html>',
      "utf8",
    );
    const js3d = Buffer.from('console.log("PressMake 3D boot ok");\n', "utf8");
    const glb3d = makeSampleGlbBuffer(140 * 1024);
    const coverPng = makeValidPngBuffer(320, 180);

    await writeFile(path.join(dir3d, "index.html"), html3d);
    await writeFile(path.join(dir3d, "assets", "main.js"), js3d);
    await writeFile(path.join(dir3d, "assets", "hero.glb"), glb3d);
    const coverPath = path.join(coverDir, "cover.png");
    await writeFile(coverPath, coverPng);

    const progress3d: CloudUploadProgressEvent[] = [];
    const pub3d = await publishArtifactToPressMakeCloud({
      portalOrigin: cloud.portalOrigin,
      accessToken: exchanged.accessToken,
      publishOpId: "e2e-op-3d-1",
      projectId: "proj-voxel-drift",
      revision: 3,
      filesDir: dir3d,
      engineId: "three-3d",
      servingProfile: "standard-static",
      entry: "index.html",
      coverImagePath: coverPath,
      metadata: {
        title: "Voxel Drift 3D",
        description: "Streaming 3D WebGL showcase built with PressMake",
        tags: ["3d", "arcade"],
        visibility: "public",
        projectKey: "proj-voxel-drift",
        revisionNumber: 3,
      },
      onProgress: (ev) => progress3d.push(ev),
    });

    const releaseId3d = pub3d.release.releaseId;
    expect(pub3d.coverUploaded).toBe(true);
    expect(pub3d.release.status).toBe("active");
    expect(pub3d.release.visibility).toBe("public");
    expect(pub3d.release.requiresWasmEval).toBe(true);
    expect(pub3d.release.fileCount).toBe(3);
    expect(pub3d.release.totalBytes).toBe(html3d.byteLength + js3d.byteLength + glb3d.byteLength);
    expect(pub3d.release.sandboxOrigin).toBe(`https://g-${releaseId3d}.bigsmart.cc`);
    expect(pub3d.release.playUrl).toBe(`${cloud.portalOrigin}/g/${releaseId3d}`);
    expect(pub3d.release.coverUrl).toBe(`${cloud.portalOrigin}/cdn/covers/${releaseId3d}.png`);
    expect(renderCloudPlayQrSvg(pub3d.release.playUrl)).toContain("<svg");

    const observedStages = new Set(progress3d.map((e) => e.stage));
    expect(observedStages.has("preflight")).toBe(true);
    expect(observedStages.has("scanning_secrets")).toBe(true);
    expect(observedStages.has("creating_session")).toBe(true);
    expect(observedStages.has("uploading_cover")).toBe(true);
    expect(observedStages.has("uploading_files")).toBe(true);
    expect(observedStages.has("committing")).toBe(true);
    expect(progress3d[progress3d.length - 1]?.stage).toBe("done");

    // Also publish a 2D (phaser-2d) unlisted release to verify no wasm-unsafe-eval and no feed leak
    const dir2d = await makeTempDir("pm-e2e-2d-");
    const html2d = Buffer.from(
      '<!doctype html><html><body><script src="./game.js"></script></body></html>',
      "utf8",
    );
    const js2d = Buffer.from('console.log("PressMake 2D ok");\n', "utf8");
    await writeFile(path.join(dir2d, "index.html"), html2d);
    await writeFile(path.join(dir2d, "game.js"), js2d);

    const pub2d = await publishArtifactToPressMakeCloud({
      portalOrigin: cloud.portalOrigin,
      accessToken: exchanged.accessToken,
      publishOpId: "e2e-op-2d-1",
      projectId: "proj-cozy-2d",
      revision: 1,
      filesDir: dir2d,
      engineId: "phaser-2d",
      servingProfile: "standard-static",
      metadata: {
        title: "Secret Unlisted 2D Prototype",
        description: "Only playable via direct link",
        tags: ["2d"],
        visibility: "unlisted",
        projectKey: "proj-cozy-2d",
        revisionNumber: 1,
      },
    });
    const releaseId2d = pub2d.release.releaseId;
    expect(pub2d.release.requiresWasmEval).toBe(false);

    // =========================================================================
    // 3. Sandbox `g-{releaseId}.bigsmart.cc` verification (HTML/JS/GLB + CSP/Cache headers)
    // =========================================================================
    const sandboxHost3d = `g-${releaseId3d}.bigsmart.cc`;

    const sbxHtml1 = await rawHttpRequest({
      port: cloud.port,
      hostHeader: sandboxHost3d,
      method: "GET",
      path: "/index.html",
    });
    expect(sbxHtml1.status).toBe(200);
    expect(sbxHtml1.body.equals(html3d)).toBe(true);
    expect(sbxHtml1.headers["content-type"]).toBe("text/html; charset=utf-8");
    expect(sbxHtml1.headers["cache-control"]).toBe("no-store");
    expect(sbxHtml1.headers["x-content-type-options"]).toBe("nosniff");
    expect(sbxHtml1.headers["referrer-policy"]).toBe("no-referrer");
    expect(sbxHtml1.headers["cross-origin-resource-policy"]).toBe("same-origin");
    expect(sbxHtml1.headers["x-robots-tag"]).toBe("noindex, nofollow, noarchive");
    expect(sbxHtml1.headers["x-pm-cache"]).toBe("MISS");
    const csp3d = String(sbxHtml1.headers["content-security-policy"] ?? "");
    expect(csp3d).toContain("default-src 'none'");
    expect(csp3d).toContain("script-src 'self' 'wasm-unsafe-eval'");
    expect(csp3d).toContain("worker-src 'none'");
    expect(csp3d).toContain(`frame-ancestors ${cloud.portalOrigin}`);

    // Second request hits Edge Cache (`HIT`) and supports conditional ETag 304
    const sbxHtml2 = await rawHttpRequest({
      port: cloud.port,
      hostHeader: sandboxHost3d,
      method: "GET",
      path: "/index.html",
    });
    expect(sbxHtml2.status).toBe(200);
    expect(sbxHtml2.headers["x-pm-cache"]).toBe("HIT");
    const sbxEtag = String(sbxHtml2.headers.etag ?? "");
    expect(sbxEtag).toMatch(/^"sha256-[0-9a-f]{64}"$/);

    const sbx304 = await rawHttpRequest({
      port: cloud.port,
      hostHeader: sandboxHost3d,
      method: "GET",
      path: "/index.html",
      headers: { "if-none-match": sbxEtag },
    });
    expect(sbx304.status).toBe(304);

    // JS & binary GLB streaming integrity check
    const sbxJs = await rawHttpRequest({
      port: cloud.port,
      hostHeader: sandboxHost3d,
      method: "GET",
      path: "/assets/main.js",
    });
    expect(sbxJs.status).toBe(200);
    expect(sbxJs.headers["content-type"]).toBe("text/javascript; charset=utf-8");
    expect(sbxJs.body.equals(js3d)).toBe(true);

    const sbxGlb = await rawHttpRequest({
      port: cloud.port,
      hostHeader: sandboxHost3d,
      method: "GET",
      path: "/assets/hero.glb",
    });
    expect(sbxGlb.status).toBe(200);
    expect(sbxGlb.headers["content-type"]).toBe("model/gltf-binary");
    expect(sbxGlb.headers["cache-control"]).toBe("no-store");
    expect(sbxGlb.body.equals(glb3d)).toBe(true);

    // Sandbox host must fail closed on API routes
    const sbxApiAttempt = await rawHttpRequest({
      port: cloud.port,
      hostHeader: sandboxHost3d,
      method: "GET",
      path: CLOUD_API_ROUTES.authMe,
    });
    expect(sbxApiAttempt.status).toBe(404);

    // 2D sandbox omits 'wasm-unsafe-eval' from CSP
    const sbx2d = await rawHttpRequest({
      port: cloud.port,
      hostHeader: `g-${releaseId2d}.bigsmart.cc`,
      method: "GET",
      path: "/index.html",
    });
    expect(sbx2d.status).toBe(200);
    expect(sbx2d.body.equals(html2d)).toBe(true);
    const csp2d = String(sbx2d.headers["content-security-policy"] ?? "");
    expect(csp2d).toContain("script-src 'self';");
    expect(csp2d).not.toContain("wasm-unsafe-eval");

    // =========================================================================
    // 4. Portal `/g/{releaseId}`, cover CDN, `/` Community Square, & feed snapshot
    // =========================================================================
    const playPage3d = await rawHttpRequest({
      port: cloud.port,
      hostHeader: cloud.portalHost,
      method: "GET",
      path: CLOUD_API_ROUTES.portalPlay(releaseId3d),
    });
    expect(playPage3d.status).toBe(200);
    expect(playPage3d.headers["x-frame-options"]).toBe("DENY");
    expect(String(playPage3d.headers["content-security-policy"])).toContain(
      `frame-src https://g-${releaseId3d}.bigsmart.cc`,
    );
    const playHtml3d = playPage3d.text();
    expect(playHtml3d).toContain(`src="https://g-${releaseId3d}.bigsmart.cc/index.html"`);
    expect(playHtml3d).toContain('sandbox="allow-scripts allow-same-origin"');
    expect(playHtml3d).toContain("Voxel Drift 3D");

    const playPage2d = await rawHttpRequest({
      port: cloud.port,
      hostHeader: cloud.portalHost,
      method: "GET",
      path: CLOUD_API_ROUTES.portalPlay(releaseId2d),
    });
    expect(playPage2d.status).toBe(200);
    expect(playPage2d.headers["x-robots-tag"]).toBe("noindex, nofollow");

    const coverRes = await rawHttpRequest({
      port: cloud.port,
      hostHeader: cloud.portalHost,
      method: "GET",
      path: CLOUD_API_ROUTES.portalCover(releaseId3d, "png"),
    });
    expect(coverRes.status).toBe(200);
    expect(coverRes.headers["content-type"]).toBe("image/png");
    expect(coverRes.body.equals(coverPng)).toBe(true);

    const homeRes = await rawHttpRequest({
      port: cloud.port,
      hostHeader: cloud.portalHost,
      method: "GET",
      path: CLOUD_API_ROUTES.portalHome,
    });
    expect(homeRes.status).toBe(200);
    const homeHtml = homeRes.text();
    expect(homeHtml).toContain("Voxel Drift 3D");
    expect(homeHtml).not.toContain("Secret Unlisted 2D Prototype");

    const snapRes = await rawHttpRequest({
      port: cloud.port,
      hostHeader: cloud.portalHost,
      method: "GET",
      path: CLOUD_API_ROUTES.feedSnapshot,
    });
    expect(snapRes.status).toBe(200);
    const snapJson = snapRes.json<CloudCommunityFeedSnapshot>();
    expect(snapJson.schemaVersion).toBe(1);
    expect(snapJson.items.map((item) => item.releaseId)).toEqual([releaseId3d]);

    // 2B creator management over real HTTP (`listMyReleases` + `updateRelease`)
    const mine = await listMyReleases({
      portalOrigin: cloud.portalOrigin,
      accessToken: exchanged.accessToken,
      projectKey: "proj-voxel-drift",
    });
    expect(mine.items.map((item) => item.releaseId)).toEqual([releaseId3d]);

    const patched = await updateRelease({
      portalOrigin: cloud.portalOrigin,
      accessToken: exchanged.accessToken,
      releaseId: releaseId3d,
      patch: { title: "Voxel Drift 3D Turbo" },
    });
    expect(patched.title).toBe("Voxel Drift 3D Turbo");

    // =========================================================================
    // 5. Abuse report auto-hide -> Admin one-click takedown + cache purge -> Sandbox 451
    // =========================================================================
    const reportRes = await rawHttpRequest({
      port: cloud.port,
      hostHeader: cloud.portalHost,
      method: "POST",
      path: CLOUD_API_ROUTES.releaseReport(releaseId3d),
      headers: {
        "content-type": "application/json",
        "cf-connecting-ip": "203.0.113.42",
      },
      body: JSON.stringify({
        reason: "malware_or_phishing",
        details: "Automated integration test safety trigger",
        turnstileToken: cloud.turnstileToken,
      }),
    });
    expect(reportRes.status).toBe(201);
    const reportEnvelope = reportRes.json<CloudApiResponse<CloudCreateReportResponse>>();
    expect(reportEnvelope.ok).toBe(true);
    if (reportEnvelope.ok) {
      expect(reportEnvelope.data.autoHidden).toBe(true);
    }

    // Previously edge-cached sandbox asset is immediately purged & returns 423 (hidden_under_review)
    const sbxAfterAutoHide = await rawHttpRequest({
      port: cloud.port,
      hostHeader: sandboxHost3d,
      method: "GET",
      path: "/index.html",
    });
    expect(sbxAfterAutoHide.status).toBe(423);
    expect(sbxAfterAutoHide.headers["cache-control"]).toBe("no-store");

    const playAfterAutoHide = await rawHttpRequest({
      port: cloud.port,
      hostHeader: cloud.portalHost,
      method: "GET",
      path: CLOUD_API_ROUTES.portalPlay(releaseId3d),
    });
    expect(playAfterAutoHide.status).toBe(423);

    const snapAfterAutoHide = await rawHttpRequest({
      port: cloud.port,
      hostHeader: cloud.portalHost,
      method: "GET",
      path: CLOUD_API_ROUTES.feedSnapshot,
    });
    expect(snapAfterAutoHide.json<CloudCommunityFeedSnapshot>().items).toHaveLength(0);

    // Admin one-click takedown with asset & edge cache purge
    const takedownRes = await rawHttpRequest({
      port: cloud.port,
      hostHeader: cloud.portalHost,
      method: "POST",
      path: CLOUD_API_ROUTES.adminTakedownRelease(releaseId3d),
      headers: {
        authorization: `Bearer ${cloud.adminToken}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        reason: "Confirmed safety violation during E2E test",
        purgeAssets: true,
        suspendAuthor: false,
      }),
    });
    expect(takedownRes.status).toBe(200);
    const takedownEnvelope = takedownRes.json<CloudApiResponse<CloudAdminTakedownResponse>>();
    expect(takedownEnvelope.ok).toBe(true);
    if (takedownEnvelope.ok) {
      expect(takedownEnvelope.data.status).toBe("taken_down");
      expect(takedownEnvelope.data.assetsPurged).toBe(true);
      expect(takedownEnvelope.data.cachePurged).toBe(true);
    }

    // Requesting sandbox assets (HTML, root, GLB) and portal/cover after takedown ALL return 451
    for (const sbxPath of ["/", "/index.html", "/assets/main.js", "/assets/hero.glb"]) {
      const res = await rawHttpRequest({
        port: cloud.port,
        hostHeader: sandboxHost3d,
        method: "GET",
        path: sbxPath,
      });
      expect(res.status).toBe(451);
      expect(res.headers["cache-control"]).toBe("no-store");
    }

    const playAfterTakedown = await rawHttpRequest({
      port: cloud.port,
      hostHeader: cloud.portalHost,
      method: "GET",
      path: CLOUD_API_ROUTES.portalPlay(releaseId3d),
    });
    expect(playAfterTakedown.status).toBe(451);

    const coverAfterTakedown = await rawHttpRequest({
      port: cloud.port,
      hostHeader: cloud.portalHost,
      method: "GET",
      path: CLOUD_API_ROUTES.portalCover(releaseId3d, "png"),
    });
    expect(coverAfterTakedown.status).toBe(451);

    // Admin audit trail captured auto_hide + admin_takedown
    const auditRes = await rawHttpRequest({
      port: cloud.port,
      hostHeader: cloud.portalHost,
      method: "GET",
      path: `${CLOUD_API_ROUTES.adminAuditLogs}?releaseId=${encodeURIComponent(releaseId3d)}`,
      headers: { authorization: `Bearer ${cloud.adminToken}` },
    });
    expect(auditRes.status).toBe(200);
    const auditEnvelope = auditRes.json<CloudApiResponse<CloudAdminAuditLogsResponse>>();
    expect(auditEnvelope.ok).toBe(true);
    if (auditEnvelope.ok) {
      const actions = auditEnvelope.data.items.map((a) => a.action);
      expect(actions).toContain("auto_hide");
      expect(actions).toContain("admin_takedown");
    }

    // Author unpublish on 2D release purges cache and returns 404 on sandbox
    const unpub2d = await unpublishRelease({
      portalOrigin: cloud.portalOrigin,
      accessToken: exchanged.accessToken,
      releaseId: releaseId2d,
    });
    expect(unpub2d.status).toBe("unpublished_by_author");
    expect(unpub2d.cachePurged).toBe(true);

    const sbx2dAfterUnpub = await rawHttpRequest({
      port: cloud.port,
      hostHeader: `g-${releaseId2d}.bigsmart.cc`,
      method: "GET",
      path: "/index.html",
    });
    expect(sbx2dAfterUnpub.status).toBe(404);

    // Logout revokes desktop Bearer token
    await logoutCloudSession({
      portalOrigin: cloud.portalOrigin,
      accessToken: exchanged.accessToken,
    });
    const afterLogout = await verifySession({
      portalOrigin: cloud.portalOrigin,
      accessToken: exchanged.accessToken,
    });
    expect(afterLogout).toEqual({ authenticated: false, user: null });
  });

  it("supports Email OTP PKCE exchange, blocks leaked secrets pre-upload, and cleans up staging on mid-upload abort", async () => {
    const abortController = new AbortController();
    let sawDeleteAbort = false;
    const cloud = await mountRealCloudWorkerOverHttp({
      onRequest: (method, pathname) => {
        if (method === "PUT" && pathname.endsWith("/files/index.html")) {
          abortController.abort(new Error("User canceled mid-upload"));
        }
        if (method === "DELETE" && /^\/api\/v1\/publish\/sessions\/[^/]+$/.test(pathname)) {
          sawDeleteAbort = true;
        }
      },
    });

    // 1. Email OTP desktop PKCE S256 login -> 2B exchangeDesktopAuthCode
    const { codeVerifier, codeChallenge } = generatePkcePair();
    const desktopState = randomBytes(24).toString("base64url");

    const reqOtp = await rawHttpRequest({
      port: cloud.port,
      hostHeader: cloud.portalHost,
      method: "POST",
      path: CLOUD_API_ROUTES.authEmailRequestOtp,
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        email: "indie@example.com",
        turnstileToken: cloud.turnstileToken,
        intent: "desktop",
        desktopState,
        codeChallenge,
      }),
    });
    expect(reqOtp.status).toBe(200);
    expect(cloud.sentOtps).toHaveLength(1);

    const verifyOtp = await rawHttpRequest({
      port: cloud.port,
      hostHeader: cloud.portalHost,
      method: "POST",
      path: CLOUD_API_ROUTES.authEmailVerifyOtp,
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        email: "indie@example.com",
        code: cloud.sentOtps[0]!,
        intent: "desktop",
        desktopState,
        codeChallenge,
      }),
    });
    expect(verifyOtp.status).toBe(200);
    const otpBody = verifyOtp.json<CloudApiResponse<{ desktopAuthCode?: string }>>();
    expect(otpBody.ok).toBe(true);
    const desktopCode = otpBody.ok ? otpBody.data.desktopAuthCode! : "";

    const exchanged = await exchangeDesktopAuthCode({
      portalOrigin: cloud.portalOrigin,
      code: desktopCode,
      codeVerifier,
    });
    expect(exchanged.user.providers).toContain("email");

    // 2. Artifact containing an OpenAI-style key is blocked locally before any staging session is created
    const badDir = await makeTempDir("pm-e2e-secret-");
    await writeFile(path.join(badDir, "index.html"), "<!doctype html><html><body></body></html>");
    await writeFile(
      path.join(badDir, "config.js"),
      'export const apiKey = "sk-proj-1234567890abcdefghijklmnopqrstuvwxyz123456";\n',
    );

    let secretErr: unknown;
    try {
      await publishArtifactToPressMakeCloud({
        portalOrigin: cloud.portalOrigin,
        accessToken: exchanged.accessToken,
        publishOpId: "e2e-op-secret-blocked",
        projectId: "proj-secret",
        revision: 1,
        filesDir: badDir,
        engineId: "phaser-2d",
        servingProfile: "standard-static",
        metadata: {
          title: "Leaked Key Game",
          description: "",
          tags: [],
          visibility: "unlisted",
        },
      });
    } catch (err) {
      secretErr = err;
    }
    expect(secretErr).toBeInstanceOf(PressMakeCloudApiError);
    expect((secretErr as PressMakeCloudApiError).code).toBe("SECRET_CONTENT_BLOCKED");
    expect(cloud.bucket.objects.size).toBe(0);

    // 3. Mid-upload abort triggers real HTTP DELETE cleanup of R2 staging objects & releases quota
    const cancelDir = await makeTempDir("pm-e2e-cancel-");
    await writeFile(path.join(cancelDir, "a-first.js"), 'console.log("uploaded before cancel");\n');
    await writeFile(path.join(cancelDir, "index.html"), "<!doctype html><html><body></body></html>");

    await expect(
      publishArtifactToPressMakeCloud({
        portalOrigin: cloud.portalOrigin,
        accessToken: exchanged.accessToken,
        publishOpId: "e2e-op-cancel-cleanup",
        projectId: "proj-cancel",
        revision: 2,
        filesDir: cancelDir,
        engineId: "phaser-2d",
        servingProfile: "standard-static",
        metadata: {
          title: "Canceled Upload Game",
          description: "",
          tags: [],
          visibility: "unlisted",
        },
        signal: abortController.signal,
      }),
    ).rejects.toThrow(/canceled|aborted/i);

    expect(sawDeleteAbort).toBe(true);
    expect(cloud.bucket.objects.size).toBe(0);

    // A canceled upload frees storage while keeping its admitted work in the daily budget.
    const afterAbortMe = await verifySession({
      portalOrigin: cloud.portalOrigin,
      accessToken: exchanged.accessToken,
    });
    expect(afterAbortMe.authenticated).toBe(true);
    if (afterAbortMe.authenticated) {
      expect(afterAbortMe.quotas.dailyPublishesUsed).toBe(1);
      expect(afterAbortMe.quotas.activeReleasesUsed).toBe(0);
      expect(afterAbortMe.quotas.totalStorageBytesUsed).toBe(0);
    }
  });
});
