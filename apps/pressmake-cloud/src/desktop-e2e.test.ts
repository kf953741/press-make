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

import { execFile } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import http, { type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { deflateSync } from "node:zlib";
import { afterEach, describe, expect, it } from "vitest";
import {
  CLOUD_API_ROUTES,
  CLOUD_COOKIE_NAMES,
  CLOUD_UPLOAD_HEADERS,
  buildPortalEmbedPlayUrl,
  isAllowedDesktopCloudCoverUrl,
  isAllowedDesktopCloudFrameUrl,
  isAllowedDesktopCloudSubresourceUrl,
  validateRemixBundleManifest,
  type CloudAdminAuditLogsResponse,
  type CloudAdminTakedownResponse,
  type CloudApiResponse,
  type CloudCommunityFeedSnapshot,
  type CloudCreateReportResponse,
  type CloudProjectResolveResponse,
  type CloudReleasePlayResponse,
  type CloudRemixBundleManifest,
  type CloudRemixImportProgressEvent,
  type CloudUploadProgressEvent,
} from "@pressmake/cloud-contract";
import {
  PressMakeCloudApiError,
  exchangeDesktopAuthCode,
  fetchCloudCommunityFeed,
  fetchCloudRemixBundle,
  listMyReleases,
  logoutCloudSession,
  publishArtifactToPressMakeCloud,
  recordCloudReleaseView,
  renderCloudPlayQrSvg,
  resolveCloudProject,
  toggleCloudReleaseLike,
  unpublishRelease,
  updateRelease,
  verifySession,
} from "../../../packages/studio-host/src/deploy/pressmake-cloud.js";
import {
  CLOUD_REMIX_ATTRIBUTION_FILENAME,
  importCloudRemixProject,
  readWorkspaceRemixAttribution,
} from "../../desktop/src/main/cloud-remix-import.js";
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

const execFileAsync = promisify(execFile);
const SEED_SCRIPT_PATH = fileURLToPath(
  new URL("../../../scripts/seed-cloud-community.mjs", import.meta.url),
);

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
  readonly clock: {
    now(): Date;
    set(isoOrMs: string | number): void;
    advanceMs(deltaMs: number): void;
  };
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
    [
      "gh-oauth-code-rival",
      {
        id: "77002",
        login: "pixel-artisan",
        name: "Pixel Artisan",
        avatarUrl: "https://avatars.githubusercontent.com/u/77002",
        email: "artisan@example.com",
      },
    ],
  ]);

  let currentMs = Date.parse("2026-12-06T12:00:00.000Z");
  const clock = {
    now: () => new Date(currentMs),
    set: (isoOrMs: string | number) => {
      currentMs = typeof isoOrMs === "string" ? Date.parse(isoOrMs) : isoOrMs;
    },
    advanceMs: (deltaMs: number) => {
      currentMs += deltaMs;
    },
  };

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
    clock,
  };
}

async function signInDesktopViaGitHub(
  cloud: MountedCloudHttpServer,
  githubCode: string,
  callbackPort = 45124,
) {
  const { codeVerifier, codeChallenge } = generatePkcePair();
  const desktopState = randomBytes(24).toString("base64url");

  const oauthStartRes = await rawHttpRequest({
    port: cloud.port,
    hostHeader: cloud.portalHost,
    method: "GET",
    path: `${CLOUD_API_ROUTES.authGithubStart}?intent=desktop&state=${encodeURIComponent(desktopState)}&code_challenge=${encodeURIComponent(codeChallenge)}&code_challenge_method=S256&callback_port=${callbackPort}`,
  });
  expect(oauthStartRes.status).toBe(302);
  const githubLocation = new URL(String(oauthStartRes.headers.location));
  const oauthState = githubLocation.searchParams.get("state")!;
  const oauthStateCookie = extractCookieValue(
    oauthStartRes.setCookies,
    CLOUD_COOKIE_NAMES.oauthState,
  );
  expect(oauthStateCookie).toBe(oauthState);

  const oauthCbRes = await rawHttpRequest({
    port: cloud.port,
    hostHeader: cloud.portalHost,
    method: "GET",
    path: `${CLOUD_API_ROUTES.authGithubCallback}?code=${encodeURIComponent(githubCode)}&state=${encodeURIComponent(oauthState)}`,
    headers: {
      cookie: `${CLOUD_COOKIE_NAMES.oauthState}=${oauthStateCookie}`,
    },
  });
  expect(oauthCbRes.status).toBe(302);
  const loopbackRedirect = new URL(String(oauthCbRes.headers.location));
  const desktopAuthCode = loopbackRedirect.searchParams.get("code")!;

  return exchangeDesktopAuthCode({
    portalOrigin: cloud.portalOrigin,
    code: desktopAuthCode,
    codeVerifier,
  });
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

describe("PressMake Cloud Phase 1.5 real HTTP cross-layer integration (2A <-> 2B <-> Seed CLI)", () => {
  it("exercises 2B fetchCloudCommunityFeed/toggleCloudReleaseLike/recordCloudReleaseView, /g/:id?embed=1 + sandbox header chain, and /cdn/covers/ CORP over real HTTP", async () => {
    const cloud = await mountRealCloudWorkerOverHttp();

    // Helper to write a minimal valid 2D/3D static artifact + 16:9 PNG cover
    const createSimpleBundle = async (label: string, engineId: "phaser-2d" | "three-3d") => {
      const dir = await makeTempDir(`pm-e2e-p15-${label}-`);
      await writeFile(
        path.join(dir, "index.html"),
        `<!doctype html><html><head><meta charset="utf-8"><title>${label}</title></head><body><script src="./game.js"></script></body></html>`,
      );
      await writeFile(path.join(dir, "game.js"), `console.log(${JSON.stringify(label)});\n`);
      if (engineId === "three-3d") {
        await writeFile(path.join(dir, "mesh.glb"), makeSampleGlbBuffer(4 * 1024));
      }
      const coverDir = await makeTempDir(`pm-e2e-p15-cover-${label}-`);
      const coverPath = path.join(coverDir, "cover.png");
      const coverPng = makeValidPngBuffer(320, 180);
      await writeFile(coverPath, coverPng);
      return { dir, coverPath, coverPng };
    };

    // 1. Publish releases across three time windows (47d ago, 14d ago, 1d ago) + two unlisted builds
    cloud.clock.set("2026-10-20T12:00:00.000Z");
    const creatorAOldSession = await signInDesktopViaGitHub(cloud, "gh-oauth-code-creator");
    const oldBundle = await createSimpleBundle("old-ruin", "phaser-2d");
    const oldGame = await publishArtifactToPressMakeCloud({
      portalOrigin: cloud.portalOrigin,
      accessToken: creatorAOldSession.accessToken,
      publishOpId: "p15-op-old",
      projectId: "proj-p15-old",
      revision: 1,
      filesDir: oldBundle.dir,
      engineId: "phaser-2d",
      servingProfile: "standard-static",
      coverImagePath: oldBundle.coverPath,
      metadata: {
        title: "Ancient Ruin Run",
        description: "Classic retro dungeon crawler",
        tags: ["2d", "retro"],
        visibility: "public",
        projectKey: "proj-p15-old",
        revisionNumber: 1,
      },
    });

    // Advance to 2026-11-22 (14 days before Dec 6 -> inside `month`, outside `week`)
    cloud.clock.set("2026-11-22T12:00:00.000Z");
    const creatorA = await signInDesktopViaGitHub(cloud, "gh-oauth-code-creator");
    const creatorB = await signInDesktopViaGitHub(cloud, "gh-oauth-code-rival");
    const midBundle = await createSimpleBundle("orbital-3d", "three-3d");
    const midGame = await publishArtifactToPressMakeCloud({
      portalOrigin: cloud.portalOrigin,
      accessToken: creatorB.accessToken,
      publishOpId: "p15-op-mid",
      projectId: "proj-p15-mid",
      revision: 2,
      filesDir: midBundle.dir,
      engineId: "three-3d",
      servingProfile: "standard-static",
      coverImagePath: midBundle.coverPath,
      metadata: {
        title: "Orbital Drift 3D",
        description: "Zero-gravity circuit racer",
        tags: ["3d", "racing"],
        visibility: "public",
        projectKey: "proj-p15-mid",
        revisionNumber: 2,
      },
    });

    // Advance to 2026-12-05 (1 day before Dec 6 -> inside `week` & `month`)
    cloud.clock.set("2026-12-05T12:00:00.000Z");
    const newBundle = await createSimpleBundle("neon-dash", "phaser-2d");
    const newGame = await publishArtifactToPressMakeCloud({
      portalOrigin: cloud.portalOrigin,
      accessToken: creatorA.accessToken,
      publishOpId: "p15-op-new",
      projectId: "proj-p15-new",
      revision: 1,
      filesDir: newBundle.dir,
      engineId: "phaser-2d",
      servingProfile: "standard-static",
      coverImagePath: newBundle.coverPath,
      metadata: {
        title: "Neon Sky Dash",
        description: "High-speed arcade sprint",
        tags: ["2d", "arcade"],
        visibility: "public",
        projectKey: "proj-p15-new",
        revisionNumber: 1,
      },
    });

    cloud.clock.set("2026-12-05T13:00:00.000Z");
    const unlistedABundle = await createSimpleBundle("secret-a", "phaser-2d");
    const unlistedA = await publishArtifactToPressMakeCloud({
      portalOrigin: cloud.portalOrigin,
      accessToken: creatorA.accessToken,
      publishOpId: "p15-op-unlisted-a",
      projectId: "proj-p15-unlisted-a",
      revision: 1,
      filesDir: unlistedABundle.dir,
      engineId: "phaser-2d",
      servingProfile: "standard-static",
      metadata: {
        title: "Creator A Secret Prototype",
        description: "Private WIP by Studio Creator",
        tags: ["wip"],
        visibility: "unlisted",
        projectKey: "proj-p15-unlisted-a",
        revisionNumber: 1,
      },
    });

    cloud.clock.set("2026-12-05T13:30:00.000Z");
    const unlistedBBundle = await createSimpleBundle("secret-b", "phaser-2d");
    const unlistedB = await publishArtifactToPressMakeCloud({
      portalOrigin: cloud.portalOrigin,
      accessToken: creatorB.accessToken,
      publishOpId: "p15-op-unlisted-b",
      projectId: "proj-p15-unlisted-b",
      revision: 1,
      filesDir: unlistedBBundle.dir,
      engineId: "phaser-2d",
      servingProfile: "standard-static",
      metadata: {
        title: "Creator B Secret Prototype",
        description: "Private WIP by Pixel Artisan",
        tags: ["wip"],
        visibility: "unlisted",
        projectKey: "proj-p15-unlisted-b",
        revisionNumber: 1,
      },
    });

    // Anchor "now" at 2026-12-06T12:00:00.000Z (clean boundary for 30-min view window bucket)
    cloud.clock.set("2026-12-06T12:00:00.000Z");

    const oldId = oldGame.release.releaseId;
    const midId = midGame.release.releaseId;
    const newId = newGame.release.releaseId;
    const unlistedAId = unlistedA.release.releaseId;
    const unlistedBId = unlistedB.release.releaseId;

    // 2. Real HTTP 2B `recordCloudReleaseView` with 30-min deduplication anti-spam
    const oldView1 = await recordCloudReleaseView({
      portalOrigin: cloud.portalOrigin,
      accessToken: creatorA.accessToken,
      releaseId: oldId,
      source: "desktop_embed",
      sessionNonce: "e2e-nonce-window1-a",
    });
    expect(oldView1).toEqual({
      releaseId: oldId,
      counted: true,
      viewCount: 1,
      dedupeWindowSeconds: 1800,
    });

    // Repeat inside same 30-min window (even with a different sessionNonce) MUST be deduplicated
    const oldView1Dup = await recordCloudReleaseView({
      portalOrigin: cloud.portalOrigin,
      accessToken: creatorA.accessToken,
      releaseId: oldId,
      source: "desktop_embed",
      sessionNonce: "e2e-nonce-window1-b",
    });
    expect(oldView1Dup).toEqual({
      releaseId: oldId,
      counted: false,
      viewCount: 1,
      dedupeWindowSeconds: 1800,
    });

    // Distinct viewer (Creator B) counts independently in the same window
    const oldView2 = await recordCloudReleaseView({
      portalOrigin: cloud.portalOrigin,
      accessToken: creatorB.accessToken,
      releaseId: oldId,
      source: "desktop_gallery",
    });
    expect(oldView2.counted).toBe(true);
    expect(oldView2.viewCount).toBe(2);

    // Advance 15 minutes (still inside 12:00..12:30 bucket) -> Creator A still deduped
    cloud.clock.advanceMs(15 * 60 * 1000);
    const oldViewStillDeduped = await recordCloudReleaseView({
      portalOrigin: cloud.portalOrigin,
      accessToken: creatorA.accessToken,
      releaseId: oldId,
      source: "desktop_embed",
    });
    expect(oldViewStillDeduped.counted).toBe(false);
    expect(oldViewStillDeduped.viewCount).toBe(2);

    // Advance 20 more minutes (now 12:35 UTC -> next 30-min bucket) -> Creator A counts again
    cloud.clock.advanceMs(20 * 60 * 1000);
    const oldViewNextBucket = await recordCloudReleaseView({
      portalOrigin: cloud.portalOrigin,
      accessToken: creatorA.accessToken,
      releaseId: oldId,
      source: "desktop_embed",
    });
    expect(oldViewNextBucket.counted).toBe(true);
    expect(oldViewNextBucket.viewCount).toBe(3);

    // Record 2 views on newGame and 1 anonymous deduplicated view on midGame
    expect(
      (
        await recordCloudReleaseView({
          portalOrigin: cloud.portalOrigin,
          accessToken: creatorA.accessToken,
          releaseId: newId,
          source: "desktop_embed",
        })
      ).viewCount,
    ).toBe(1);
    expect(
      (
        await recordCloudReleaseView({
          portalOrigin: cloud.portalOrigin,
          accessToken: creatorB.accessToken,
          releaseId: newId,
          source: "portal",
        })
      ).viewCount,
    ).toBe(2);

    const midAnonView1 = await recordCloudReleaseView({
      portalOrigin: cloud.portalOrigin,
      releaseId: midId,
      source: "desktop_embed",
    });
    expect(midAnonView1.counted).toBe(true);
    expect(midAnonView1.viewCount).toBe(1);
    const midAnonView2 = await recordCloudReleaseView({
      portalOrigin: cloud.portalOrigin,
      releaseId: midId,
      source: "desktop_embed",
    });
    expect(midAnonView2.counted).toBe(false);
    expect(midAnonView2.viewCount).toBe(1);

    // 3. Real HTTP 2B `toggleCloudReleaseLike` (auth guard + idempotency + viewerHasLiked sync)
    await expect(
      toggleCloudReleaseLike({
        portalOrigin: cloud.portalOrigin,
        accessToken: "",
        releaseId: midId,
        liked: true,
      }),
    ).rejects.toMatchObject({ code: "UNAUTHORIZED" });

    const likeMidA1 = await toggleCloudReleaseLike({
      portalOrigin: cloud.portalOrigin,
      accessToken: creatorA.accessToken,
      releaseId: midId,
      liked: true,
    });
    expect(likeMidA1).toEqual({
      releaseId: midId,
      liked: true,
      viewerHasLiked: true,
      likeCount: 1,
      changed: true,
    });

    // Idempotent repeat like does not double-count
    const likeMidA2 = await toggleCloudReleaseLike({
      portalOrigin: cloud.portalOrigin,
      accessToken: creatorA.accessToken,
      releaseId: midId,
      liked: true,
    });
    expect(likeMidA2).toEqual({
      releaseId: midId,
      liked: true,
      viewerHasLiked: true,
      likeCount: 1,
      changed: false,
    });

    const likeMidB = await toggleCloudReleaseLike({
      portalOrigin: cloud.portalOrigin,
      accessToken: creatorB.accessToken,
      releaseId: midId,
      liked: true,
    });
    expect(likeMidB).toEqual({
      releaseId: midId,
      liked: true,
      viewerHasLiked: true,
      likeCount: 2,
      changed: true,
    });

    const likeOldB = await toggleCloudReleaseLike({
      portalOrigin: cloud.portalOrigin,
      accessToken: creatorB.accessToken,
      releaseId: oldId,
      liked: true,
    });
    expect(likeOldB.likeCount).toBe(1);

    // Like -> unlike -> repeat unlike idempotency on newGame
    expect(
      (
        await toggleCloudReleaseLike({
          portalOrigin: cloud.portalOrigin,
          accessToken: creatorA.accessToken,
          releaseId: newId,
          liked: true,
        })
      ).likeCount,
    ).toBe(1);
    const unlikeNew1 = await toggleCloudReleaseLike({
      portalOrigin: cloud.portalOrigin,
      accessToken: creatorA.accessToken,
      releaseId: newId,
      liked: false,
    });
    expect(unlikeNew1).toEqual({
      releaseId: newId,
      liked: false,
      viewerHasLiked: false,
      likeCount: 0,
      changed: true,
    });
    const unlikeNew2 = await toggleCloudReleaseLike({
      portalOrigin: cloud.portalOrigin,
      accessToken: creatorA.accessToken,
      releaseId: newId,
      liked: false,
    });
    expect(unlikeNew2).toEqual({
      releaseId: newId,
      liked: false,
      viewerHasLiked: false,
      likeCount: 0,
      changed: false,
    });

    // 4. Real HTTP 2B `fetchCloudCommunityFeed` across sort/range/search/mine + viewerHasLiked sync
    const feedLatestAnon = await fetchCloudCommunityFeed({
      portalOrigin: cloud.portalOrigin,
      query: { sort: "latest" },
    });
    expect(feedLatestAnon.items.map((item) => item.releaseId)).toEqual([newId, midId, oldId]);
    expect(feedLatestAnon.items.map((item) => item.releaseId)).not.toContain(unlistedAId);
    expect(feedLatestAnon.items.map((item) => item.releaseId)).not.toContain(unlistedBId);
    expect(feedLatestAnon.items.map((item) => [item.releaseId, item.viewCount, item.likeCount])).toEqual([
      [newId, 2, 0],
      [midId, 1, 2],
      [oldId, 3, 1],
    ]);

    // Authenticated default feed hits R2/edge snapshot while syncing per-viewer `viewerHasLiked`
    const feedSnapshotA = await fetchCloudCommunityFeed({
      portalOrigin: cloud.portalOrigin,
      accessToken: creatorA.accessToken,
    });
    expect(feedSnapshotA.source).toBe("snapshot");
    expect(feedSnapshotA.items.map((i) => [i.releaseId, i.viewerHasLiked])).toEqual([
      [newId, false],
      [midId, true],
      [oldId, false],
    ]);

    const feedSnapshotB = await fetchCloudCommunityFeed({
      portalOrigin: cloud.portalOrigin,
      accessToken: creatorB.accessToken,
    });
    expect(feedSnapshotB.items.map((i) => [i.releaseId, i.viewerHasLiked])).toEqual([
      [newId, false],
      [midId, true],
      [oldId, true],
    ]);

    // `sort=views` with keyset cursor pagination (`oldGame:3`, `newGame:2`, `midGame:1`)
    const viewsP1 = await fetchCloudCommunityFeed({
      portalOrigin: cloud.portalOrigin,
      query: { sort: "views", limit: 2 },
    });
    expect(viewsP1.items.map((i) => i.releaseId)).toEqual([oldId, newId]);
    expect(viewsP1.nextCursor).toBeTruthy();
    const viewsP2 = await fetchCloudCommunityFeed({
      portalOrigin: cloud.portalOrigin,
      query: { sort: "views", limit: 2, cursor: viewsP1.nextCursor! },
    });
    expect(viewsP2.items.map((i) => i.releaseId)).toEqual([midId]);
    expect(viewsP2.nextCursor).toBeNull();

    // `sort=likes` (`midGame:2`, `oldGame:1`, `newGame:0`) with `viewerHasLiked`
    const likesFeedA = await fetchCloudCommunityFeed({
      portalOrigin: cloud.portalOrigin,
      accessToken: creatorA.accessToken,
      query: { sort: "likes" },
    });
    expect(likesFeedA.items.map((i) => [i.releaseId, i.likeCount, i.viewerHasLiked])).toEqual([
      [midId, 2, true],
      [oldId, 1, false],
      [newId, 0, false],
    ]);

    // `range=week` & `range=month`
    const weekFeed = await fetchCloudCommunityFeed({
      portalOrigin: cloud.portalOrigin,
      query: { sort: "latest", range: "week" },
    });
    expect(weekFeed.items.map((i) => i.releaseId)).toEqual([newId]);

    const monthFeed = await fetchCloudCommunityFeed({
      portalOrigin: cloud.portalOrigin,
      query: { sort: "latest", range: "month" },
    });
    expect(monthFeed.items.map((i) => i.releaseId)).toEqual([newId, midId]);

    // `q` searching by creator handle and display name (must never leak unlisted games)
    const searchByHandle = await fetchCloudCommunityFeed({
      portalOrigin: cloud.portalOrigin,
      query: { q: "pixel-artisan" },
    });
    expect(searchByHandle.items.map((i) => i.releaseId)).toEqual([midId]);

    const searchByDisplayName = await fetchCloudCommunityFeed({
      portalOrigin: cloud.portalOrigin,
      query: { q: "Studio Creator" },
    });
    expect(searchByDisplayName.items.map((i) => i.releaseId)).toEqual([newId, oldId]);

    // `mine=true` auth enforcement & strict unlisted isolation across accounts
    let mineAnonErr: unknown;
    try {
      await fetchCloudCommunityFeed({
        portalOrigin: cloud.portalOrigin,
        query: { mine: true },
      });
    } catch (err) {
      mineAnonErr = err;
    }
    expect(mineAnonErr).toBeInstanceOf(PressMakeCloudApiError);
    expect((mineAnonErr as PressMakeCloudApiError).code).toBe("UNAUTHORIZED");

    const mineA = await fetchCloudCommunityFeed({
      portalOrigin: cloud.portalOrigin,
      accessToken: creatorA.accessToken,
      query: { mine: true, sort: "latest" },
    });
    expect(mineA.items.map((i) => i.releaseId)).toEqual([unlistedAId, newId, oldId]);
    expect(mineA.items.map((i) => i.releaseId)).not.toContain(unlistedBId);
    expect(mineA.items.map((i) => i.releaseId)).not.toContain(midId);

    const mineB = await fetchCloudCommunityFeed({
      portalOrigin: cloud.portalOrigin,
      accessToken: creatorB.accessToken,
      query: { mine: true, sort: "latest" },
    });
    expect(mineB.items.map((i) => i.releaseId)).toEqual([unlistedBId, midId]);
    expect(mineB.items.map((i) => i.releaseId)).not.toContain(unlistedAId);

    // Release detail endpoint also reflects live viewCount, likeCount, and viewerHasLiked
    const detailMidA = await rawHttpRequest({
      port: cloud.port,
      hostHeader: cloud.portalHost,
      method: "GET",
      path: CLOUD_API_ROUTES.releaseDetail(midId),
      headers: { authorization: `Bearer ${creatorA.accessToken}` },
    });
    expect(detailMidA.status).toBe(200);
    const detailBody = detailMidA.json<CloudApiResponse<CloudReleasePlayResponse>>();
    expect(detailBody.ok).toBe(true);
    if (detailBody.ok && detailBody.data.available) {
      expect(detailBody.data.release.viewCount).toBe(1);
      expect(detailBody.data.release.likeCount).toBe(2);
      expect(detailBody.data.release.viewerHasLiked).toBe(true);
    }

    // 5. `/g/:id?embed=1` (`frame-ancestors pressmake:`, zero XFO) + `g-{id}` sandbox header chain
    const embedRes = await rawHttpRequest({
      port: cloud.port,
      hostHeader: cloud.portalHost,
      method: "GET",
      path: `${CLOUD_API_ROUTES.portalPlay(midId)}?embed=1`,
    });
    expect(embedRes.status).toBe(200);
    expect(embedRes.headers["x-frame-options"]).toBeUndefined();
    expect(embedRes.headers["x-robots-tag"]).toBe("noindex, nofollow");
    const embedCsp = String(embedRes.headers["content-security-policy"] ?? "");
    expect(embedCsp).toContain("frame-ancestors pressmake:");
    expect(embedCsp).toContain(`frame-src https://g-${midId}.bigsmart.cc`);
    const embedHtml = embedRes.text();
    expect(embedHtml).toContain(`src="https://g-${midId}.bigsmart.cc/index.html"`);
    expect(embedHtml).toContain('sandbox="allow-scripts allow-same-origin"');
    expect(embedHtml).toContain('referrerpolicy="no-referrer"');

    // Non-embed `/g/:id` keeps strict `X-Frame-Options: DENY` + `frame-ancestors 'none'`
    const standardPlayRes = await rawHttpRequest({
      port: cloud.port,
      hostHeader: cloud.portalHost,
      method: "GET",
      path: CLOUD_API_ROUTES.portalPlay(midId),
    });
    expect(standardPlayRes.status).toBe(200);
    expect(standardPlayRes.headers["x-frame-options"]).toBe("DENY");
    expect(String(standardPlayRes.headers["content-security-policy"] ?? "")).toContain(
      "frame-ancestors 'none'",
    );

    // Sandbox host `g-{id}.bigsmart.cc` permits nested framing by both PORTAL_ORIGIN and `pressmake:`
    const sandboxHostMid = `g-${midId}.bigsmart.cc`;
    const sandboxMidRes = await rawHttpRequest({
      port: cloud.port,
      hostHeader: sandboxHostMid,
      method: "GET",
      path: "/index.html",
    });
    expect(sandboxMidRes.status).toBe(200);
    const sandboxMidCsp = String(sandboxMidRes.headers["content-security-policy"] ?? "");
    expect(sandboxMidCsp).toContain(`frame-ancestors ${cloud.portalOrigin} pressmake:`);
    expect(sandboxMidCsp).toContain("default-src 'none'");
    expect(sandboxMidCsp).toContain("script-src 'self' 'wasm-unsafe-eval'");
    expect(sandboxMidCsp).toContain("worker-src 'none'");
    expect(sandboxMidCsp).toContain("sandbox allow-scripts allow-same-origin");
    expect(sandboxMidRes.headers["cross-origin-resource-policy"]).toBe("same-origin");
    expect(sandboxMidRes.headers["x-robots-tag"]).toBe("noindex, nofollow, noarchive");

    // Verify Desktop origin/frame/subresource allowlists match the real 2A URLs end-to-end
    const desktopOriginCfg = {
      portalOrigin: cloud.portalOrigin,
      sandboxHostPattern: "g-{releaseId}.bigsmart.cc",
      allowLocalhostHttp: true,
    };
    const embedUrl = buildPortalEmbedPlayUrl(midId, desktopOriginCfg);
    expect(isAllowedDesktopCloudFrameUrl(embedUrl, desktopOriginCfg)).toBe(true);
    expect(isAllowedDesktopCloudFrameUrl(midGame.release.playUrl, desktopOriginCfg)).toBe(false);
    expect(
      isAllowedDesktopCloudFrameUrl(`https://${sandboxHostMid}/index.html`, desktopOriginCfg),
    ).toBe(true);
    expect(
      isAllowedDesktopCloudSubresourceUrl(
        `https://${sandboxHostMid}/mesh.glb`,
        "other",
        desktopOriginCfg,
      ),
    ).toBe(true);
    expect(
      isAllowedDesktopCloudSubresourceUrl(
        `${cloud.portalOrigin}${CLOUD_API_ROUTES.feed}`,
        "xhr",
        desktopOriginCfg,
      ),
    ).toBe(false);

    // 6. `/cdn/covers/` returns `Cross-Origin-Resource-Policy: cross-origin` on both MISS and cache HIT
    const coverPath = CLOUD_API_ROUTES.portalCover(midId, "png");
    expect(isAllowedDesktopCloudCoverUrl(midGame.release.coverUrl!, desktopOriginCfg)).toBe(true);
    const coverMiss = await rawHttpRequest({
      port: cloud.port,
      hostHeader: cloud.portalHost,
      method: "GET",
      path: coverPath,
    });
    expect(coverMiss.status).toBe(200);
    expect(coverMiss.headers["content-type"]).toBe("image/png");
    expect(coverMiss.headers["cross-origin-resource-policy"]).toBe("cross-origin");
    expect(coverMiss.headers["x-content-type-options"]).toBe("nosniff");
    expect(coverMiss.body.equals(midBundle.coverPng)).toBe(true);

    const coverHit = await rawHttpRequest({
      port: cloud.port,
      hostHeader: cloud.portalHost,
      method: "GET",
      path: coverPath,
    });
    expect(coverHit.status).toBe(200);
    expect(coverHit.headers["cross-origin-resource-policy"]).toBe("cross-origin");
    expect(coverHit.body.equals(midBundle.coverPng)).toBe(true);
  });

  it("publishes all ten official seeds within default quotas and skips them on a rerun", async () => {
    const cloud = await mountRealCloudWorkerOverHttp();
    const officialAccount = await signInDesktopViaGitHub(cloud, "gh-oauth-code-creator");

    interface SeedCliResultItem {
      readonly skeletonId: string;
      readonly engineId: "phaser-2d" | "three-3d";
      readonly status: string;
      readonly releaseId?: string;
      readonly playUrl?: string;
      readonly coverUrl?: string;
      readonly coverUploaded?: boolean;
    }
    interface SeedCliSummary {
      readonly ok: boolean;
      readonly portalOrigin: string;
      readonly counts: {
        readonly total: number;
        readonly published: number;
        readonly skippedExisting: number;
        readonly failed: number;
      };
      readonly results: readonly SeedCliResultItem[];
    }

    const runSeedCli = async (extraArgs: readonly string[]) => {
      const { stdout, stderr } = await execFileAsync(
        process.execPath,
        [SEED_SCRIPT_PATH, "--portal", cloud.portalOrigin, ...extraArgs, "--json"],
        {
          env: {
            PATH: process.env.PATH ?? "",
            PRESSMAKE_CLOUD_TOKEN: officialAccount.accessToken,
          },
          maxBuffer: 10 * 1024 * 1024,
        },
      );
      expect(stdout).not.toContain(officialAccount.accessToken);
      expect(stderr).not.toContain(officialAccount.accessToken);
      return JSON.parse(stdout) as SeedCliSummary;
    };

    const first = await runSeedCli([]);
    expect(first.ok).toBe(true);
    expect(first.portalOrigin).toBe(cloud.portalOrigin);
    expect(first.counts).toMatchObject({ total: 10, published: 10, skippedExisting: 0, failed: 0 });
    expect(first.results.every((r) => r.status === "published" && r.coverUploaded === true)).toBe(true);
    expect(first.results.filter((r) => r.engineId === "phaser-2d")).toHaveLength(5);
    expect(first.results.filter((r) => r.engineId === "three-3d")).toHaveLength(5);

    // Seeded games are immediately discoverable in 2B `fetchCloudCommunityFeed`
    const feedAfterSeed = await fetchCloudCommunityFeed({
      portalOrigin: cloud.portalOrigin,
      query: { sort: "latest" },
    });
    expect(new Set(feedAfterSeed.items.map((item) => item.releaseId))).toEqual(
      new Set(first.results.map((item) => item.releaseId)),
    );

    // Seeded covers serve with `CORP: cross-origin` and sandboxes enforce 2D/3D WASM CSP + desktop embed frame-ancestors
    for (const seeded of first.results) {
      const coverUrl = new URL(seeded.coverUrl!);
      const coverRes = await rawHttpRequest({
        port: cloud.port,
        hostHeader: cloud.portalHost,
        method: "GET",
        path: coverUrl.pathname,
      });
      expect(coverRes.status).toBe(200);
      expect(coverRes.headers["cross-origin-resource-policy"]).toBe("cross-origin");

      const sbxRes = await rawHttpRequest({
        port: cloud.port,
        hostHeader: `g-${seeded.releaseId!}.bigsmart.cc`,
        method: "GET",
        path: "/index.html",
      });
      expect(sbxRes.status).toBe(200);
      const sbxCsp = String(sbxRes.headers["content-security-policy"] ?? "");
      expect(sbxCsp).toContain(`frame-ancestors ${cloud.portalOrigin} pressmake:`);
      if (seeded.engineId === "three-3d") {
        expect(sbxCsp).toContain("'wasm-unsafe-eval'");
      } else {
        expect(sbxCsp).not.toContain("wasm-unsafe-eval");
      }
    }

    const second = await runSeedCli(["--skip-existing"]);
    expect(second.ok).toBe(true);
    expect(second.counts).toMatchObject({ total: 10, published: 0, skippedExisting: 10, failed: 0 });
    expect(second.results.map((r) => [r.skeletonId, r.status, r.releaseId])).toEqual(
      first.results.map((r) => [r.skeletonId, "skipped_existing", r.releaseId]),
    );

    const meAfterSecond = await verifySession({
      portalOrigin: cloud.portalOrigin,
      accessToken: officialAccount.accessToken,
    });
    expect(meAfterSecond.authenticated).toBe(true);
    if (meAfterSecond.authenticated) {
      expect(meAfterSecond.quotas.activeReleasesUsed).toBe(10);
      expect(meAfterSecond.quotas.dailyPublishesUsed).toBe(10);
      expect(meAfterSecond.quotas.dailyUploadBytesUsed).toBeLessThanOrEqual(meAfterSecond.quotas.dailyUploadBytesLimit);
    }
  }, 60_000);

  it("verifies Phase 2 /p/:slug stable pointer, SSR OG 16:9, fail-closed takedown, and raw-HTTP %2e%2e Remix protection", async () => {
    const cloud = await mountRealCloudWorkerOverHttp();
    const creator = await signInDesktopViaGitHub(cloud, "gh-oauth-code-creator");

    const htmlBytes = Buffer.from("<!doctype html><html><body><h1>Phase2 Wire Game</h1></body></html>", "utf8");
    const htmlSha = createHash("sha256").update(htmlBytes).digest("hex");
    const coverPng = makeValidPngBuffer(1280, 720, [20, 40, 80, 255]);
    const coverSha = createHash("sha256").update(coverPng).digest("hex");

    const createAndCommit = async (opts: {
      title: string;
      projectSlug?: string;
      allowRemix?: boolean;
    }) => {
      const createRes = await rawHttpRequest({
        port: cloud.port,
        hostHeader: cloud.portalHost,
        method: "POST",
        path: CLOUD_API_ROUTES.publishSessions,
        headers: {
          authorization: `Bearer ${creator.accessToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          manifest: {
            schemaVersion: 1,
            engineId: "phaser-2d",
            servingProfile: "standard-static",
            entry: "index.html",
            artifactDigestHex: htmlSha,
            files: [
              {
                path: "index.html",
                bytes: htmlBytes.byteLength,
                sha256Hex: htmlSha,
                contentType: "text/html; charset=utf-8",
              },
            ],
            totalBytes: htmlBytes.byteLength,
          },
          metadata: {
            title: opts.title,
            description: "Real HTTP Phase 2 integration test",
            tags: ["arcade"],
            visibility: "public",
            projectKey: "proj_wire_p2",
            ...(opts.projectSlug ? { projectSlug: opts.projectSlug } : {}),
            ...(opts.allowRemix !== undefined ? { allowRemix: opts.allowRemix } : {}),
          },
          cover: {
            bytes: coverPng.byteLength,
            sha256Hex: coverSha,
            contentType: "image/png",
          },
        }),
      });
      expect(createRes.status).toBe(201);
      const sess = (createRes.json() as { ok: true; data: { sessionId: string; releaseId: string; uploadFiles: Array<{ uploadUrl: string }>; coverUpload: { uploadUrl: string }; commitUrl: string } }).data;

      const putFile = await rawHttpRequest({
        port: cloud.port,
        hostHeader: cloud.portalHost,
        method: "PUT",
        path: new URL(sess.uploadFiles[0]!.uploadUrl).pathname,
        headers: {
          authorization: `Bearer ${creator.accessToken}`,
          "content-type": "text/html; charset=utf-8",
          [CLOUD_UPLOAD_HEADERS.sha256]: htmlSha,
        },
        body: htmlBytes,
      });
      expect(putFile.status).toBe(200);

      const putCover = await rawHttpRequest({
        port: cloud.port,
        hostHeader: cloud.portalHost,
        method: "PUT",
        path: new URL(sess.coverUpload.uploadUrl).pathname,
        headers: {
          authorization: `Bearer ${creator.accessToken}`,
          "content-type": "image/png",
          [CLOUD_UPLOAD_HEADERS.sha256]: coverSha,
        },
        body: coverPng,
      });
      expect(putCover.status).toBe(200);

      const commitRes = await rawHttpRequest({
        port: cloud.port,
        hostHeader: cloud.portalHost,
        method: "POST",
        path: new URL(sess.commitUrl).pathname,
        headers: {
          authorization: `Bearer ${creator.accessToken}`,
          "content-type": "application/json",
        },
        body: "{}",
      });
      expect(commitRes.status).toBe(201);
      return (commitRes.json() as { ok: true; data: { releaseId: string; projectSlug?: string; projectUrl?: string } }).data;
    };

    const v1 = await createAndCommit({ title: "Wire Quest V1", projectSlug: "wire-quest", allowRemix: false });
    const v2 = await createAndCommit({ title: "Wire Quest V2", allowRemix: true });

    // /api/v1/projects/wire-quest & /p/wire-quest point to v2 with 1280x720 SSR OG
    const projApi = await rawHttpRequest({
      port: cloud.port,
      hostHeader: cloud.portalHost,
      method: "GET",
      path: CLOUD_API_ROUTES.projectDetail("wire-quest"),
    });
    expect(projApi.status).toBe(200);
    const projPayload = projApi.json() as CloudApiResponse<CloudProjectResolveResponse>;
    expect(projPayload.ok).toBe(true);
    if (projPayload.ok && projPayload.data.available) {
      expect(projPayload.data.project.latestReleaseId).toBe(v2.releaseId);
      expect(projPayload.data.remixEndpoint).toBe(CLOUD_API_ROUTES.releaseRemixBundle(v2.releaseId));
    }

    const projHtmlRes = await rawHttpRequest({
      port: cloud.port,
      hostHeader: cloud.portalHost,
      method: "GET",
      path: CLOUD_API_ROUTES.portalProject("wire-quest"),
    });
    expect(projHtmlRes.status).toBe(200);
    const projHtml = projHtmlRes.text();
    expect(projHtml).toContain('<meta property="og:image:width" content="1280" />');
    expect(projHtml).toContain('<meta property="og:image:height" content="720" />');
    expect(projHtml).toContain('<meta name="twitter:card" content="summary_large_image" />');

    // Remix bundle + streamed file + raw %2e%2e traversal rejection over raw HTTP
    const remixBundleRes = await rawHttpRequest({
      port: cloud.port,
      hostHeader: cloud.portalHost,
      method: "GET",
      path: CLOUD_API_ROUTES.releaseRemixBundle(v2.releaseId),
    });
    expect(remixBundleRes.status).toBe(200);
    const bundleEnvelope = remixBundleRes.json() as CloudApiResponse<CloudRemixBundleManifest>;
    expect(bundleEnvelope.ok).toBe(true);
    if (bundleEnvelope.ok) {
      expect(
        validateRemixBundleManifest(bundleEnvelope.data, {
          originConfig: { portalOrigin: cloud.portalOrigin, allowLocalhostHttp: true },
        }).ok,
      ).toBe(true);
    }

    const remixFileRes = await rawHttpRequest({
      port: cloud.port,
      hostHeader: cloud.portalHost,
      method: "GET",
      path: CLOUD_API_ROUTES.releaseRemixFile(v2.releaseId, "index.html"),
    });
    expect(remixFileRes.status).toBe(200);
    expect(remixFileRes.headers["content-disposition"]).toBe('attachment; filename="index.html"');
    expect(remixFileRes.headers["x-content-type-options"]).toBe("nosniff");
    expect(remixFileRes.headers["x-robots-tag"]).toBe("noindex, nofollow");
    expect(remixFileRes.headers["cache-control"]).toBe("no-store");
    expect(remixFileRes.headers[CLOUD_UPLOAD_HEADERS.sha256]).toBe(htmlSha);
    expect(remixFileRes.body.equals(htmlBytes)).toBe(true);

    const rawEncodedTraversalRes = await rawHttpRequest({
      port: cloud.port,
      hostHeader: cloud.portalHost,
      method: "GET",
      path: `/api/v1/releases/${v2.releaseId}/remix-bundle/files/%2e%2e%2findex.html`,
    });
    expect(rawEncodedTraversalRes.status).toBe(400);
    expect((rawEncodedTraversalRes.json() as { ok: false; error: { code: string } }).error.code).toBe(
      "PATH_UNSAFE",
    );

    const rawCollapsedTraversalRes = await rawHttpRequest({
      port: cloud.port,
      hostHeader: cloud.portalHost,
      method: "GET",
      path: `/api/v1/releases/${v2.releaseId}/remix-bundle/files/%2e%2e/index.html`,
    });
    expect([400, 404]).toContain(rawCollapsedTraversalRes.status);

    // Takedown v2 -> /p/wire-quest returns 451 and never rolls back to v1
    const tdRes = await rawHttpRequest({
      port: cloud.port,
      hostHeader: cloud.portalHost,
      method: "POST",
      path: CLOUD_API_ROUTES.adminTakedownRelease(v2.releaseId),
      headers: {
        authorization: `Bearer ${cloud.adminToken}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ reason: "Wire test takedown", purgeAssets: true, suspendAuthor: false }),
    });
    expect(tdRes.status).toBe(200);

    const blockedProj = await rawHttpRequest({
      port: cloud.port,
      hostHeader: cloud.portalHost,
      method: "GET",
      path: CLOUD_API_ROUTES.portalProject("wire-quest"),
    });
    expect(blockedProj.status).toBe(451);
    expect(blockedProj.headers["x-robots-tag"]).toBe("noindex, nofollow");
    expect(blockedProj.text()).not.toContain("Wire Quest");
    expect(blockedProj.text()).not.toContain(v1.releaseId);
  });

  it("runs full Wave 3 cross-layer loopback E2E: v1 HD OG -> v2 in-place update & 409 conflict -> Desktop zero-execution Remix import & authoritative attribution republish -> fail-closed 451 takedown", async () => {
    const cloud = await mountRealCloudWorkerOverHttp();
    const creator = await signInDesktopViaGitHub(cloud, "gh-oauth-code-creator", 45131);
    const remixer = await signInDesktopViaGitHub(cloud, "gh-oauth-code-rival", 45132);

    const coverDir = await makeTempDir("pm-w3-cover-");
    const v1CoverPng = makeValidPngBuffer(1280, 720, [24, 58, 96, 255]);
    const v2CoverPng = makeValidPngBuffer(1280, 720, [14, 92, 84, 255]);
    const remixCoverPng = makeValidPngBuffer(1280, 720, [96, 52, 28, 255]);
    const v1CoverPath = path.join(coverDir, "v1-hd.png");
    const v2CoverPath = path.join(coverDir, "v2-hd.png");
    const remixCoverPath = path.join(coverDir, "remix-hd.png");
    await writeFile(v1CoverPath, v1CoverPng);
    await writeFile(v2CoverPath, v2CoverPng);
    await writeFile(remixCoverPath, remixCoverPng);

    // =========================================================================
    // 1. Publish v1 via StudioHost (allowRemix: true + 1280x720 HD 16:9 cover)
    // =========================================================================
    const v1Dir = await makeTempDir("pm-w3-v1-");
    await mkdir(path.join(v1Dir, "src"), { recursive: true });
    await mkdir(path.join(v1Dir, "assets"), { recursive: true });
    const v1Html = Buffer.from(
      '<!doctype html><html><head><meta charset="utf-8"><title>Neon Harbor V1</title><link rel="stylesheet" href="./assets/theme.css"></head><body><h1>Neon Harbor V1</h1><script src="./src/main.js"></script></body></html>',
      "utf8",
    );
    const v1Js = Buffer.from('export const version = "v1";\nconsole.log("Neon Harbor V1");\n', "utf8");
    const v1Css = Buffer.from("body { margin: 0; background: #0d1117; color: #f5f5f7; }\n", "utf8");
    const v1Level = Buffer.from(JSON.stringify({ version: 1, gravity: 9.8 }), "utf8");
    await writeFile(path.join(v1Dir, "index.html"), v1Html);
    await writeFile(path.join(v1Dir, "src", "main.js"), v1Js);
    await writeFile(path.join(v1Dir, "assets", "theme.css"), v1Css);
    await writeFile(path.join(v1Dir, "assets", "level.json"), v1Level);

    const projectKey = "proj_wave3_neon_harbor";
    const projectSlug = "neon-harbor";

    const pubV1 = await publishArtifactToPressMakeCloud({
      portalOrigin: cloud.portalOrigin,
      accessToken: creator.accessToken,
      publishOpId: "w3-e2e-publish-v1-op-001",
      projectId: projectKey,
      revision: 1,
      filesDir: v1Dir,
      engineId: "phaser-2d",
      servingProfile: "standard-static",
      entry: "index.html",
      coverImagePath: v1CoverPath,
      metadata: {
        title: "Neon Harbor V1",
        description: "Cozy coastal arcade prototype with HD cover and opt-in Remix",
        tags: ["arcade", "coastal"],
        visibility: "public",
        projectKey,
        projectSlug,
        revisionNumber: 1,
        allowRemix: true,
      },
    });

    const v1 = pubV1.release;
    expect(pubV1.coverUploaded).toBe(true);
    expect(v1.projectSlug).toBe(projectSlug);
    expect(v1.projectUrl).toBe(`${cloud.portalOrigin}/p/${projectSlug}`);
    expect(v1.allowRemix).toBe(true);
    expect(v1.coverWidth).toBe(1280);
    expect(v1.coverHeight).toBe(720);

    // Verify SSR OG 16:9 tags on BOTH /p/:slug AND /g/:v1
    const v1ProjectPage = await rawHttpRequest({
      port: cloud.port,
      hostHeader: cloud.portalHost,
      method: "GET",
      path: CLOUD_API_ROUTES.portalProject(projectSlug),
    });
    expect(v1ProjectPage.status).toBe(200);
    expect(v1ProjectPage.headers["x-robots-tag"]).toBeUndefined();
    const v1ProjectHtml = v1ProjectPage.text();
    expect(v1ProjectHtml).toContain(`<meta property="og:image" content="${v1.coverUrl}" />`);
    expect(v1ProjectHtml).toContain('<meta property="og:image:width" content="1280" />');
    expect(v1ProjectHtml).toContain('<meta property="og:image:height" content="720" />');
    expect(v1ProjectHtml).toContain('<meta name="twitter:card" content="summary_large_image" />');
    expect(v1ProjectHtml).toContain("Neon Harbor V1");

    const v1ReleasePage = await rawHttpRequest({
      port: cloud.port,
      hostHeader: cloud.portalHost,
      method: "GET",
      path: CLOUD_API_ROUTES.portalPlay(v1.releaseId),
    });
    expect(v1ReleasePage.status).toBe(200);
    expect(v1ReleasePage.headers["x-robots-tag"]).toBeUndefined();
    const v1ReleaseHtml = v1ReleasePage.text();
    expect(v1ReleaseHtml).toContain(`<meta property="og:image" content="${v1.coverUrl}" />`);
    expect(v1ReleaseHtml).toContain('<meta property="og:image:width" content="1280" />');
    expect(v1ReleaseHtml).toContain('<meta property="og:image:height" content="720" />');
    expect(v1ReleaseHtml).toContain('<meta name="twitter:card" content="summary_large_image" />');

    // Sanity-check unlisted boundary: zero OG tags and strict noindex on /p/:slug & /g/:id
    const pubUnlisted = await publishArtifactToPressMakeCloud({
      portalOrigin: cloud.portalOrigin,
      accessToken: creator.accessToken,
      publishOpId: "w3-e2e-publish-unlisted-001",
      projectId: "proj_wave3_secret_vault",
      revision: 1,
      filesDir: v1Dir,
      engineId: "phaser-2d",
      servingProfile: "standard-static",
      entry: "index.html",
      coverImagePath: v1CoverPath,
      metadata: {
        title: "Secret Vault Prototype",
        description: "Unlisted link-only build",
        tags: ["private"],
        visibility: "unlisted",
        projectKey: "proj_wave3_secret_vault",
        projectSlug: "secret-vault-proto",
        revisionNumber: 1,
        allowRemix: false,
      },
    });
    const unlistedProjPage = await rawHttpRequest({
      port: cloud.port,
      hostHeader: cloud.portalHost,
      method: "GET",
      path: CLOUD_API_ROUTES.portalProject("secret-vault-proto"),
    });
    expect(unlistedProjPage.status).toBe(200);
    expect(unlistedProjPage.headers["x-robots-tag"]).toBe("noindex, nofollow");
    expect(unlistedProjPage.text()).toContain('<meta name="robots" content="noindex, nofollow" />');
    expect(unlistedProjPage.text()).not.toContain('property="og:image"');
    expect(unlistedProjPage.text()).not.toContain('property="og:title"');
    expect(pubUnlisted.release.visibility).toBe("unlisted");

    // =========================================================================
    // 2. Same projectKey in-place update to v2 + immutable /g/<v1> + feed dedupe + 409 conflict
    // =========================================================================
    cloud.clock.advanceMs(5_000);
    const v2Dir = await makeTempDir("pm-w3-v2-");
    await mkdir(path.join(v2Dir, "src"), { recursive: true });
    await mkdir(path.join(v2Dir, "assets"), { recursive: true });
    const v2Html = Buffer.from(
      '<!doctype html><html><head><meta charset="utf-8"><title>Neon Harbor V2</title><link rel="stylesheet" href="./assets/theme.css"></head><body><h1>Neon Harbor V2</h1><script src="./src/main.js"></script></body></html>',
      "utf8",
    );
    const v2Js = Buffer.from('export const version = "v2";\nconsole.log("Neon Harbor V2");\n', "utf8");
    const v2Css = Buffer.from("body { margin: 0; background: #101720; color: #f5f5f7; }\n", "utf8");
    const v2Level = Buffer.from(JSON.stringify({ version: 2, gravity: 10.2, waves: 5 }), "utf8");
    // Include a whitelisted .glb 3D model AND a non-whitelisted .wasm file in v2
    // so we verify both 3D asset transfer and 17-extension Remix allowlist omission.
    const v2Glb = makeSampleGlbBuffer(4096);
    const v2Wasm = Buffer.from([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]);
    await writeFile(path.join(v2Dir, "index.html"), v2Html);
    await writeFile(path.join(v2Dir, "src", "main.js"), v2Js);
    await writeFile(path.join(v2Dir, "assets", "theme.css"), v2Css);
    await writeFile(path.join(v2Dir, "assets", "level.json"), v2Level);
    await writeFile(path.join(v2Dir, "assets", "lighthouse.glb"), v2Glb);
    await writeFile(path.join(v2Dir, "assets", "meshopt.wasm"), v2Wasm);

    const pubV2 = await publishArtifactToPressMakeCloud({
      portalOrigin: cloud.portalOrigin,
      accessToken: creator.accessToken,
      publishOpId: "w3-e2e-publish-v2-op-002",
      projectId: projectKey,
      revision: 2,
      filesDir: v2Dir,
      engineId: "three-3d",
      servingProfile: "standard-static",
      entry: "index.html",
      coverImagePath: v2CoverPath,
      metadata: {
        title: "Neon Harbor V2",
        description: "Updated wave physics and twilight lighting",
        tags: ["arcade", "3d"],
        visibility: "public",
        projectKey,
        expectedLatestReleaseId: v1.releaseId,
        revisionNumber: 2,
        allowRemix: true,
      },
    });

    const v2 = pubV2.release;
    expect(v2.releaseId).not.toBe(v1.releaseId);
    expect(v2.projectSlug).toBe(projectSlug);
    expect(v2.projectUrl).toBe(v1.projectUrl);
    expect(v2.previousReleaseId).toBe(v1.releaseId);
    expect(v2.allowRemix).toBe(true);

    // /p/:slug atomically switches to v2 (API & SSR)
    const resolvedV2 = await resolveCloudProject({
      portalOrigin: cloud.portalOrigin,
      slug: projectSlug,
    });
    expect(resolvedV2.available).toBe(true);
    if (resolvedV2.available) {
      expect(resolvedV2.project.slug).toBe(projectSlug);
      expect(resolvedV2.project.latestReleaseId).toBe(v2.releaseId);
      expect(resolvedV2.project.latestRevisionNumber).toBe(2);
      expect(resolvedV2.project.releaseCount).toBe(2);
      expect(resolvedV2.release.releaseId).toBe(v2.releaseId);
      expect(resolvedV2.release.title).toBe("Neon Harbor V2");
      expect(resolvedV2.remixEndpoint).toBe(CLOUD_API_ROUTES.releaseRemixBundle(v2.releaseId));
    }

    const v2ProjectPage = await rawHttpRequest({
      port: cloud.port,
      hostHeader: cloud.portalHost,
      method: "GET",
      path: CLOUD_API_ROUTES.portalProject(projectSlug),
    });
    expect(v2ProjectPage.status).toBe(200);
    const v2ProjectHtml = v2ProjectPage.text();
    expect(v2ProjectHtml).toContain("Neon Harbor V2");
    expect(v2ProjectHtml).toContain(v2.releaseId);
    expect(v2ProjectHtml).toContain(`<meta property="og:image" content="${v2.coverUrl}" />`);
    expect(v2ProjectHtml).toContain('<meta property="og:image:width" content="1280" />');
    expect(v2ProjectHtml).toContain('<meta property="og:image:height" content="720" />');

    // /g/<v1> and g-<v1>.bigsmart.cc remain immutable & playable alongside v2
    const v1ImmutablePortal = await rawHttpRequest({
      port: cloud.port,
      hostHeader: cloud.portalHost,
      method: "GET",
      path: CLOUD_API_ROUTES.portalPlay(v1.releaseId),
    });
    expect(v1ImmutablePortal.status).toBe(200);
    expect(v1ImmutablePortal.text()).toContain("Neon Harbor V1");
    expect(v1ImmutablePortal.text()).toContain(`g-${v1.releaseId}.bigsmart.cc`);

    const v1SandboxHtml = await rawHttpRequest({
      port: cloud.port,
      hostHeader: `g-${v1.releaseId}.bigsmart.cc`,
      method: "GET",
      path: "/index.html",
    });
    expect(v1SandboxHtml.status).toBe(200);
    expect(v1SandboxHtml.body.equals(v1Html)).toBe(true);

    const v2SandboxHtml = await rawHttpRequest({
      port: cloud.port,
      hostHeader: `g-${v2.releaseId}.bigsmart.cc`,
      method: "GET",
      path: "/index.html",
    });
    expect(v2SandboxHtml.status).toBe(200);
    expect(v2SandboxHtml.body.equals(v2Html)).toBe(true);

    // Public plaza deduplicates by project: ONLY v2 card appears (never both v1 & v2)
    const feedAfterV2 = await fetchCloudCommunityFeed({
      portalOrigin: cloud.portalOrigin,
      limit: 20,
    });
    const neonHarborCards = feedAfterV2.items.filter(
      (item) => item.projectSlug === projectSlug || item.title.startsWith("Neon Harbor"),
    );
    expect(neonHarborCards).toHaveLength(1);
    expect(neonHarborCards[0]?.releaseId).toBe(v2.releaseId);
    expect(neonHarborCards[0]?.title).toBe("Neon Harbor V2");
    expect(neonHarborCards[0]?.allowRemix).toBe(true);
    expect(feedAfterV2.items.some((item) => item.releaseId === v1.releaseId)).toBe(false);
    expect(feedAfterV2.items.some((item) => item.releaseId === pubUnlisted.release.releaseId)).toBe(false);

    // Stale expectedLatestReleaseId (= v1) MUST fail with HTTP 409 REVISION_CONFLICT
    let conflictErr: unknown;
    try {
      await publishArtifactToPressMakeCloud({
        portalOrigin: cloud.portalOrigin,
        accessToken: creator.accessToken,
        publishOpId: "w3-e2e-publish-stale-conflict-003",
        projectId: projectKey,
        revision: 3,
        filesDir: v2Dir,
        engineId: "three-3d",
        servingProfile: "standard-static",
        entry: "index.html",
        metadata: {
          title: "Neon Harbor Stale Write",
          description: "Should be rejected by optimistic lock",
          tags: ["arcade"],
          visibility: "public",
          projectKey,
          expectedLatestReleaseId: v1.releaseId,
          revisionNumber: 3,
          allowRemix: true,
        },
      });
    } catch (err) {
      conflictErr = err;
    }
    expect(conflictErr).toBeInstanceOf(PressMakeCloudApiError);
    expect((conflictErr as PressMakeCloudApiError).status).toBe(409);
    expect((conflictErr as PressMakeCloudApiError).code).toBe("REVISION_CONFLICT");

    // =========================================================================
    // 3. Desktop zero-execution Remix importer -> .pressmake/remix-attribution.json
    //    -> Creator #2 republishes -> Cloud authoritatively writes original attribution
    // =========================================================================
    const fetchedBundle = await fetchCloudRemixBundle({
      portalOrigin: cloud.portalOrigin,
      releaseId: v2.releaseId,
      accessToken: remixer.accessToken,
    });
    expect(fetchedBundle.sourceReleaseId).toBe(v2.releaseId);
    expect(fetchedBundle.files.map((f) => f.path).sort()).toEqual([
      "assets/level.json",
      "assets/lighthouse.glb",
      "assets/theme.css",
      "index.html",
      "src/main.js",
    ]);
    // Verify 17-extension allowlist skipped non-whitelisted .wasm cleanly
    expect(fetchedBundle.omittedPaths).toEqual(["assets/meshopt.wasm"]);

    const managedProjectsRoot = await makeTempDir("pm-w3-managed-");
    const remixProgress: CloudRemixImportProgressEvent[] = [];
    const imported = await importCloudRemixProject({
      remixOpId: "w3-e2e-remix-import-001",
      releaseId: v2.releaseId,
      projectName: "Neon Harbor Twilight Remix",
      portalOrigin: cloud.portalOrigin,
      accessToken: remixer.accessToken,
      managedProjectsRoot,
      onProgress: (ev) => remixProgress.push(ev),
    });

    expect(imported.ok).toBe(true);
    expect(imported.projectName).toBe("Neon Harbor Twilight Remix");
    expect(imported.importedFiles).toBe(5);
    expect(imported.skippedPaths).toEqual(["assets/meshopt.wasm"]);
    expect(imported.attribution.remixedFromReleaseId).toBe(v2.releaseId);
    expect(imported.attribution.remixedFromAuthorHandle).toBe("studio-creator");
    expect(imported.attribution.remixedFromTitle).toBe("Neon Harbor V2");
    expect(imported.attribution.remixedFromProjectSlug).toBe(projectSlug);

    const remixStages = new Set(remixProgress.map((ev) => ev.stage));
    expect(remixStages.has("fetching_manifest")).toBe(true);
    expect(remixStages.has("validating_bundle")).toBe(true);
    expect(remixStages.has("downloading_files")).toBe(true);
    expect(remixStages.has("writing_project")).toBe(true);
    expect(remixProgress[remixProgress.length - 1]?.stage).toBe("done");

    // Verify static files on disk match v2 byte-for-byte, and omitted .wasm was NEVER written
    expect((await readFile(path.join(imported.workspaceDir, "index.html"))).equals(v2Html)).toBe(true);
    expect((await readFile(path.join(imported.workspaceDir, "src", "main.js"))).equals(v2Js)).toBe(true);
    expect((await readFile(path.join(imported.workspaceDir, "assets", "theme.css"))).equals(v2Css)).toBe(true);
    expect((await readFile(path.join(imported.workspaceDir, "assets", "level.json"))).equals(v2Level)).toBe(true);
    expect((await readFile(path.join(imported.workspaceDir, "assets", "lighthouse.glb"))).equals(v2Glb)).toBe(true);
    await expect(readFile(path.join(imported.workspaceDir, "assets", "meshopt.wasm"))).rejects.toMatchObject({
      code: "ENOENT",
    });

    // Verify `.pressmake/remix-attribution.json` both raw and through Desktop reader
    const rawAttrJson = JSON.parse(
      await readFile(
        path.join(imported.workspaceDir, ".pressmake", CLOUD_REMIX_ATTRIBUTION_FILENAME),
        "utf8",
      ),
    ) as Record<string, unknown>;
    expect(rawAttrJson.remixedFromReleaseId).toBe(v2.releaseId);
    expect(rawAttrJson.remixedFromAuthorHandle).toBe("studio-creator");
    expect(rawAttrJson.remixedFromTitle).toBe("Neon Harbor V2");

    const diskAttribution = await readWorkspaceRemixAttribution(imported.workspaceDir, {
      portalOrigin: cloud.portalOrigin,
      allowLocalhostHttp: true,
    });
    expect(diskAttribution).not.toBeNull();
    expect(diskAttribution?.remixedFromReleaseId).toBe(v2.releaseId);
    expect(diskAttribution?.remixedFromAuthorHandle).toBe("studio-creator");
    expect(diskAttribution?.remixedFromTitle).toBe("Neon Harbor V2");

    // Creator #2 edits the imported game and publishes it with disk-derived remixedFromReleaseId
    cloud.clock.advanceMs(5_000);
    const remixBuildDir = await makeTempDir("pm-w3-remix-build-");
    await mkdir(path.join(remixBuildDir, "src"), { recursive: true });
    await mkdir(path.join(remixBuildDir, "assets"), { recursive: true });
    await writeFile(
      path.join(remixBuildDir, "index.html"),
      Buffer.from(
        '<!doctype html><html><head><meta charset="utf-8"><title>Neon Harbor Twilight Remix</title></head><body><h1>Twilight Remix</h1><script src="./src/main.js"></script></body></html>',
        "utf8",
      ),
    );
    await writeFile(path.join(remixBuildDir, "src", "main.js"), v2Js);
    await writeFile(path.join(remixBuildDir, "assets", "theme.css"), v2Css);
    await writeFile(path.join(remixBuildDir, "assets", "level.json"), v2Level);

    const remixSlug = "neon-harbor-twilight";
    const pubRemix = await publishArtifactToPressMakeCloud({
      portalOrigin: cloud.portalOrigin,
      accessToken: remixer.accessToken,
      publishOpId: "w3-e2e-publish-remix-004",
      projectId: imported.projectId,
      revision: 1,
      filesDir: remixBuildDir,
      engineId: "three-3d",
      servingProfile: "standard-static",
      entry: "index.html",
      coverImagePath: remixCoverPath,
      metadata: {
        title: "Neon Harbor Twilight Remix",
        description: "Remixed with twilight palette and bonus stages",
        tags: ["remix", "arcade"],
        visibility: "public",
        projectKey: imported.projectId,
        projectSlug: remixSlug,
        revisionNumber: 1,
        allowRemix: true,
        remixedFromReleaseId: diskAttribution!.remixedFromReleaseId,
      },
    });

    const remixRelease = pubRemix.release;
    expect(remixRelease.author.handle).toBe("pixel-artisan");
    expect(remixRelease.projectSlug).toBe(remixSlug);
    // Cloud authoritatively writes original creator handle & title from DB
    expect(remixRelease.remixedFromReleaseId).toBe(v2.releaseId);
    expect(remixRelease.remixedFromAuthorHandle).toBe("studio-creator");
    expect(remixRelease.remixedFromTitle).toBe("Neon Harbor V2");

    // Verify attribution via API /api/v1/projects/:remixSlug, community feed, and SSR /p/:remixSlug
    const resolvedRemix = await resolveCloudProject({
      portalOrigin: cloud.portalOrigin,
      slug: remixSlug,
    });
    expect(resolvedRemix.available).toBe(true);
    if (resolvedRemix.available) {
      expect(resolvedRemix.release.remixedFromReleaseId).toBe(v2.releaseId);
      expect(resolvedRemix.release.remixedFromAuthorHandle).toBe("studio-creator");
      expect(resolvedRemix.release.remixedFromTitle).toBe("Neon Harbor V2");
    }

    const feedAfterRemix = await fetchCloudCommunityFeed({
      portalOrigin: cloud.portalOrigin,
      limit: 20,
    });
    const remixCard = feedAfterRemix.items.find((item) => item.releaseId === remixRelease.releaseId);
    expect(remixCard?.remixedFromReleaseId).toBe(v2.releaseId);
    expect(remixCard?.remixedFromAuthorHandle).toBe("studio-creator");
    expect(remixCard?.remixedFromTitle).toBe("Neon Harbor V2");
    const originCard = feedAfterRemix.items.find((item) => item.releaseId === v2.releaseId);
    expect(originCard?.remixCount).toBe(1);

    const remixProjectPage = await rawHttpRequest({
      port: cloud.port,
      hostHeader: cloud.portalHost,
      method: "GET",
      path: CLOUD_API_ROUTES.portalProject(remixSlug),
    });
    expect(remixProjectPage.status).toBe(200);
    expect(remixProjectPage.text()).toContain('data-remix-attribution="true"');
    expect(remixProjectPage.text()).toContain("@studio-creator");
    expect(remixProjectPage.text()).toContain("Neon Harbor V2");

    // =========================================================================
    // 4. Takedown v2 -> /p/:slug returns 451 fail-closed (no v1 rollback, no OG/cover leak)
    // =========================================================================
    const tdRes = await rawHttpRequest({
      port: cloud.port,
      hostHeader: cloud.portalHost,
      method: "POST",
      path: CLOUD_API_ROUTES.adminTakedownRelease(v2.releaseId),
      headers: {
        authorization: `Bearer ${cloud.adminToken}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        reason: "Wave 3 E2E fail-closed takedown verification",
        purgeAssets: true,
        suspendAuthor: false,
      }),
    });
    expect(tdRes.status).toBe(200);

    const takenDownPage = await rawHttpRequest({
      port: cloud.port,
      hostHeader: cloud.portalHost,
      method: "GET",
      path: CLOUD_API_ROUTES.portalProject(projectSlug),
    });
    expect(takenDownPage.status).toBe(451);
    expect(takenDownPage.headers["x-robots-tag"]).toBe("noindex, nofollow");
    const takenDownHtml = takenDownPage.text();
    expect(takenDownHtml).not.toContain("Neon Harbor");
    expect(takenDownHtml).not.toContain(v1.releaseId);
    expect(takenDownHtml).not.toContain(v2.releaseId);
    expect(takenDownHtml).not.toContain('property="og:image"');
    expect(takenDownHtml).not.toContain('property="og:title"');
    expect(takenDownHtml).not.toContain("/cdn/covers/");

    // StudioHost resolveCloudProject surfaces fail-closed taken_down state without leaking v1
    const resolvedAfterTakedown = await resolveCloudProject({
      portalOrigin: cloud.portalOrigin,
      slug: projectSlug,
    });
    expect(resolvedAfterTakedown.available).toBe(false);
    if (!resolvedAfterTakedown.available) {
      expect(resolvedAfterTakedown.slug).toBe(projectSlug);
      expect(resolvedAfterTakedown.status).toBe("taken_down");
    }

    // Cover & Remix bundle endpoints for taken-down v2 also fail closed with 451
    const takenDownCover = await rawHttpRequest({
      port: cloud.port,
      hostHeader: cloud.portalHost,
      method: "GET",
      path: CLOUD_API_ROUTES.portalCover(v2.releaseId, "png"),
    });
    expect(takenDownCover.status).toBe(451);

    await expect(
      fetchCloudRemixBundle({
        portalOrigin: cloud.portalOrigin,
        releaseId: v2.releaseId,
      }),
    ).rejects.toMatchObject({ status: 451, code: "RELEASE_TAKEN_DOWN" });
  }, 60_000);
});
