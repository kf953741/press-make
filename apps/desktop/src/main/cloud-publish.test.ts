import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import { lstat, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import http, { type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import type { BrowserWindow } from "electron";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  CLOUD_API_ROUTES,
  CLOUD_IPC_CHANNELS,
  CLOUD_UPLOAD_HEADERS,
  buildDesktopWorkbenchCloudCspSources,
  cloudFail,
  cloudOk,
  isAllowedDesktopCloudFrameUrl,
  isAllowedDesktopCloudRequest,
  isAllowedDesktopCloudSubresourceUrl,
  resolveDesktopCloudOriginConfigFromEnv,
  type CloudAccountQuotaSnapshot,
  type CloudDesktopImportRemixProjectResult,
  type CloudDesktopPortalOriginInfo,
  type CloudDesktopPublishResult,
  type CloudDesktopSaveCoverResult,
  type CloudFeedResponse,
  type CloudLocalReleaseReceipt,
  type CloudProjectResolveResponse,
  type CloudPublishedRelease,
  type CloudRecordViewResponse,
  type CloudRemixBundleManifest,
  type CloudRemixImportProgressEvent,
  type CloudToggleLikeResponse,
  type CloudUploadProgressEvent,
  type CloudUserProfile,
} from "@pressmake/cloud-contract";
import { encodePngRgba } from "@pressmake/core";
import {
  EncryptedFileSecretStore,
  InMemorySecretStore,
  extractZipEntries,
  type PrepareSealedArtifactForCloudPublishResult,
  type SecretCipherBackend,
} from "@pressmake/studio-host/main";
import { IPC_CHANNELS, WORKBENCH_ORIGIN } from "../shared/ipc-contract.js";
import { CLOUD_SESSION_STORAGE_FILENAME, CloudAuthManager } from "./cloud-auth-manager.js";
import { CLOUD_RELEASES_RECEIPTS_FILENAME, buildValidatedCloudQrFields } from "./cloud-publish-ipc.js";
import { registerDesktopIpc } from "./ipc.js";
import type { StudioWorkerBridge } from "./worker-bridge.js";

type Handler = (event: unknown, ...args: unknown[]) => Promise<unknown>;
const handlers = vi.hoisted(() => new Map<string, Handler>());
const openExternalMock = vi.hoisted(() => vi.fn(async (_url: string) => {}));
const getAppPathMock = vi.hoisted(() => vi.fn());

vi.mock("electron", () => ({
  app: {
    getPath: (name: string) => getAppPathMock(name) ?? os.tmpdir(),
    getVersion: () => "0.1.0",
  },
  dialog: {
    showSaveDialog: vi.fn(),
    showOpenDialog: vi.fn(),
  },
  clipboard: { writeText: vi.fn() },
  shell: {
    openExternal: openExternalMock,
    trashItem: vi.fn(),
    showItemInFolder: vi.fn(),
  },
  Notification: { isSupported: () => false },
  ipcMain: {
    handle: (channel: string, handler: Handler) => handlers.set(channel, handler),
    removeHandler: (channel: string) => handlers.delete(channel),
  },
}));

const tempDirs: string[] = [];
const activeServers: http.Server[] = [];

afterEach(async () => {
  handlers.clear();
  openExternalMock.mockReset();
  getAppPathMock.mockReset();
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

function makeFakeOsCipher(): SecretCipherBackend {
  // Deterministic reversible mock cipher that obscures plaintext on disk
  return {
    isAvailable: () => true,
    encryptString: async (plaintext: string) => {
      const raw = Buffer.from(plaintext, "utf8");
      const out = Buffer.alloc(raw.byteLength);
      for (let i = 0; i < raw.byteLength; i++) out[i] = raw[i]! ^ 0x5a;
      return out;
    },
    decryptString: async (ciphertext: Buffer) => {
      const out = Buffer.alloc(ciphertext.byteLength);
      for (let i = 0; i < ciphertext.byteLength; i++) out[i] = ciphertext[i]! ^ 0x5a;
      return out.toString("utf8");
    },
  };
}

function makeValidCoverPng(width = 320, height = 180): Buffer {
  const rgba = new Uint8Array(width * height * 4);
  rgba.fill(160);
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

const SAMPLE_USER: CloudUserProfile = {
  id: "usr_desktop_1",
  handle: "creator",
  displayName: "Creator",
  providers: ["github", "email"],
  isAdmin: false,
  createdAt: "2026-12-01T00:00:00.000Z",
};

const SAMPLE_QUOTAS: CloudAccountQuotaSnapshot = {
  dailyPublishesUsed: 1,
  dailyPublishesLimit: 10,
  activeReleasesUsed: 2,
  activeReleasesLimit: 50,
  dailyUploadBytesUsed: 1024,
  dailyUploadBytesLimit: 150 * 1024 * 1024,
  totalStorageBytesUsed: 2048,
  totalStorageBytesLimit: 500 * 1024 * 1024,
};

async function startMockCloudPortal(opts: {
  readonly accessToken: string;
  readonly onPublishSessionCreate?: () => void;
  readonly onStagingFilePut?: (relPath: string, signalHold?: boolean) => Promise<void> | void;
}) {
  const issuedCodes = new Map<string, { codeChallenge: string; used: boolean }>();
  const releases = new Map<string, CloudPublishedRelease>();
  const abortedSessions: string[] = [];
  const uploadedFilesBySession = new Map<string, Map<string, Buffer>>();
  let coverUploaded = false;

  const server = http.createServer((req, res) => {
    void (async () => {
      const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      const url = new URL(req.url ?? "/", origin);

      if (req.method === "POST" && url.pathname === CLOUD_API_ROUTES.authDesktopExchange) {
        const body = JSON.parse((await readBodyBuffer(req)).toString("utf8")) as {
          code: string;
          codeVerifier: string;
        };
        const issued = issuedCodes.get(body.code);
        if (!issued) {
          sendJson(res, 400, cloudFail("AUTH_CODE_INVALID", "Unknown code"));
          return;
        }
        if (issued.used) {
          sendJson(res, 409, cloudFail("AUTH_CODE_CONSUMED", "Code already used"));
          return;
        }
        const computedChallenge = createHash("sha256").update(body.codeVerifier, "ascii").digest("base64url");
        if (computedChallenge !== issued.codeChallenge) {
          sendJson(res, 400, cloudFail("AUTH_CODE_INVALID", "PKCE verifier mismatch"));
          return;
        }
        issued.used = true;
        sendJson(
          res,
          200,
          cloudOk({
            accessToken: opts.accessToken,
            tokenType: "Bearer" as const,
            expiresAt: "2027-12-06T00:00:00.000Z",
            user: SAMPLE_USER,
            quotas: SAMPLE_QUOTAS,
          }),
        );
        return;
      }

      const authHeader = req.headers.authorization;
      if (authHeader !== `Bearer ${opts.accessToken}`) {
        sendJson(res, 401, cloudFail("UNAUTHORIZED", "Unauthorized"));
        return;
      }

      if (req.method === "GET" && url.pathname === CLOUD_API_ROUTES.authMe) {
        sendJson(
          res,
          200,
          cloudOk({
            authenticated: true as const,
            user: SAMPLE_USER,
            quotas: SAMPLE_QUOTAS,
            expiresAt: "2027-12-06T00:00:00.000Z",
          }),
        );
        return;
      }

      if (req.method === "POST" && url.pathname === CLOUD_API_ROUTES.authLogout) {
        sendJson(res, 200, cloudOk({ loggedOut: true as const }));
        return;
      }

      if (req.method === "POST" && url.pathname === CLOUD_API_ROUTES.publishSessions) {
        opts.onPublishSessionCreate?.();
        const body = JSON.parse((await readBodyBuffer(req)).toString("utf8")) as {
          manifest: {
            engineId: "phaser-2d" | "three-3d";
            servingProfile: "standard-static";
            entry: string;
            artifactDigestHex: string;
            totalBytes: number;
            files: Array<{ path: string; bytes: number; sha256Hex: string; contentType: string }>;
          };
          metadata: {
            title: string;
            description: string;
            tags: string[];
            visibility: "unlisted" | "public";
            projectKey?: string;
            revisionNumber?: number;
          };
          cover?: { bytes: number; sha256Hex: string; contentType: string };
        };
        const sessionId = `sess_${uploadedFilesBySession.size + 1}`;
        const releaseId = `rel01234567890${uploadedFilesBySession.size + 1}`;
        uploadedFilesBySession.set(sessionId, new Map());

        const pendingRelease: CloudPublishedRelease = {
          releaseId,
          title: body.metadata.title,
          description: body.metadata.description,
          tags: body.metadata.tags,
          engineId: body.manifest.engineId,
          servingProfile: body.manifest.servingProfile,
          visibility: body.metadata.visibility,
          status: "active",
          entry: body.manifest.entry,
          totalBytes: body.manifest.totalBytes,
          fileCount: body.manifest.files.length,
          artifactDigestHex: body.manifest.artifactDigestHex,
          requiresWasmEval: body.manifest.engineId === "three-3d",
          playUrl: `https://play.bigsmart.cc/g/${releaseId}`,
          sandboxOrigin: `https://g-${releaseId}.bigsmart.cc`,
          ...(body.cover ? { coverUrl: `https://play.bigsmart.cc/cdn/covers/${releaseId}.png` } : {}),
          ...(body.metadata.projectKey ? { projectKey: body.metadata.projectKey } : {}),
          ...(body.metadata.revisionNumber ? { revisionNumber: body.metadata.revisionNumber } : {}),
          author: {
            id: SAMPLE_USER.id,
            handle: SAMPLE_USER.handle,
            displayName: SAMPLE_USER.displayName,
          },
          publishedAt: "2026-12-06T11:00:00.000Z",
          updatedAt: "2026-12-06T11:00:00.000Z",
        };
        releases.set(sessionId, pendingRelease);

        sendJson(
          res,
          201,
          cloudOk({
            sessionId,
            releaseId,
            expiresAt: "2026-12-06T12:00:00.000Z",
            uploadFiles: body.manifest.files.map((f) => ({
              ...f,
              method: "PUT" as const,
              uploadUrl: CLOUD_API_ROUTES.publishSessionFile(sessionId, f.path),
            })),
            ...(body.cover
              ? {
                  coverUpload: {
                    ...body.cover,
                    method: "PUT" as const,
                    uploadUrl: CLOUD_API_ROUTES.publishSessionCover(sessionId),
                  },
                }
              : {}),
            commitUrl: CLOUD_API_ROUTES.publishSessionCommit(sessionId),
            abortUrl: CLOUD_API_ROUTES.publishSessionAbort(sessionId),
          }),
        );
        return;
      }

      const coverMatch = /^\/api\/v1\/publish\/sessions\/([^/]+)\/cover$/.exec(url.pathname);
      if (req.method === "PUT" && coverMatch) {
        const buf = await readBodyBuffer(req);
        coverUploaded = true;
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

      const fileMatch = /^\/api\/v1\/publish\/sessions\/([^/]+)\/files\/(.+)$/.exec(url.pathname);
      if (req.method === "PUT" && fileMatch) {
        const [, sessionId, relPath] = fileMatch;
        await opts.onStagingFilePut?.(relPath!);
        const buf = await readBodyBuffer(req);
        expect(req.headers[CLOUD_UPLOAD_HEADERS.sha256]).toBe(sha256(buf));
        const map = uploadedFilesBySession.get(sessionId!)!;
        map.set(relPath!, buf);
        sendJson(
          res,
          200,
          cloudOk({
            path: relPath,
            bytes: buf.byteLength,
            sha256Hex: sha256(buf),
            uploaded: true,
            uploadedCount: map.size,
            totalCount: map.size,
          }),
        );
        return;
      }

      const commitMatch = /^\/api\/v1\/publish\/sessions\/([^/]+)\/commit$/.exec(url.pathname);
      if (req.method === "POST" && commitMatch) {
        const sessionId = commitMatch[1]!;
        const rel = releases.get(sessionId)!;
        releases.set(rel.releaseId, rel);
        sendJson(res, 200, cloudOk(rel));
        return;
      }

      const abortMatch = /^\/api\/v1\/publish\/sessions\/([^/]+)$/.exec(url.pathname);
      if (req.method === "DELETE" && abortMatch) {
        abortedSessions.push(abortMatch[1]!);
        sendJson(res, 200, cloudOk({ aborted: true }));
        return;
      }

      if (req.method === "GET" && url.pathname === CLOUD_API_ROUTES.myReleases) {
        const items = [...releases.values()].filter((r) => releases.has(r.releaseId) && r === releases.get(r.releaseId));
        sendJson(res, 200, cloudOk({ items, nextCursor: null }));
        return;
      }

      const relMatch = /^\/api\/v1\/releases\/([^/]+)$/.exec(url.pathname);
      if (req.method === "PATCH" && relMatch) {
        const releaseId = relMatch[1]!;
        const prev = releases.get(releaseId);
        if (!prev) {
          sendJson(res, 404, cloudFail("RELEASE_NOT_FOUND", "Not found"));
          return;
        }
        const patch = JSON.parse((await readBodyBuffer(req)).toString("utf8")) as {
          visibility?: "unlisted" | "public";
          title?: string;
          description?: string;
          tags?: string[];
        };
        const updated: CloudPublishedRelease = {
          ...prev,
          ...(patch.visibility ? { visibility: patch.visibility } : {}),
          ...(patch.title ? { title: patch.title } : {}),
          ...(patch.description !== undefined ? { description: patch.description } : {}),
          ...(patch.tags ? { tags: patch.tags } : {}),
          updatedAt: "2026-12-06T11:30:00.000Z",
        };
        releases.set(releaseId, updated);
        sendJson(res, 200, cloudOk(updated));
        return;
      }

      if (req.method === "DELETE" && relMatch) {
        const releaseId = relMatch[1]!;
        const prev = releases.get(releaseId);
        if (!prev) {
          sendJson(res, 404, cloudFail("RELEASE_NOT_FOUND", "Not found"));
          return;
        }
        releases.set(releaseId, { ...prev, status: "unpublished_by_author" });
        sendJson(
          res,
          200,
          cloudOk({
            releaseId,
            status: "unpublished_by_author" as const,
            cachePurged: true,
          }),
        );
        return;
      }

      sendJson(res, 404, cloudFail("INVALID_REQUEST", `Unknown route ${req.method} ${url.pathname}`));
    })();
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  activeServers.push(server);
  const port = (server.address() as AddressInfo).port;
  const origin = `http://127.0.0.1:${port}`;

  return {
    origin,
    issueDesktopCode: (codeChallenge: string, code = `pmcode_${Math.random().toString(36).slice(2)}_${"x".repeat(16)}`) => {
      issuedCodes.set(code, { codeChallenge, used: false });
      return code;
    },
    abortedSessions,
    getCoverUploaded: () => coverUploaded,
  };
}

describe("Desktop CloudAuthManager & CloudPublish IPC", () => {
  it("runs PKCE S256 loopback + manual fallback login in isolated cloud-session.enc.json without polluting AI credentials", async () => {
    const userDataDir = await makeTempDir("pm-cloud-userdata-");
    getAppPathMock.mockReturnValue(userDataDir);

    const aiCredsPath = path.join(userDataDir, "credentials.enc.json");
    const cloudSessionPath = path.join(userDataDir, CLOUD_SESSION_STORAGE_FILENAME);
    const cipher = makeFakeOsCipher();
    const aiSecretStore = new EncryptedFileSecretStore(aiCredsPath, cipher);
    const cloudSecretStore = new EncryptedFileSecretStore(cloudSessionPath, cipher);
    await aiSecretStore.setSecret("openai", "sk-proj-fake-openai-key-1234567890");

    const accessToken = "pm_desktop_bearer_token_9876543210abcdef";
    const portal = await startMockCloudPortal({ accessToken });

    const frame = { url: `${WORKBENCH_ORIGIN}/index.html` };
    const sender = Object.assign(new EventEmitter(), {
      mainFrame: frame,
      isDestroyed: () => false,
      send: vi.fn(),
    });
    const invoke = (channel: string, args?: unknown) =>
      handlers.get(channel)!({ sender, senderFrame: frame }, args);

    const controller = registerDesktopIpc({
      mainWindow: { isDestroyed: () => false, webContents: sender } as unknown as BrowserWindow,
      worker: { call: vi.fn(), onEvent: () => () => {} } as unknown as StudioWorkerBridge,
      secretStore: aiSecretStore,
      cloudSecretStore,
      cloudEnv: { PRESSMAKE_CLOUD_PORTAL_ORIGIN: portal.origin },
      cloudOpenExternal: openExternalMock,
      isPackaged: false,
      managedProjectsRoot: userDataDir,
    });

    try {
      // 1. Sender & Zod boundary enforcement
      await expect(
        handlers.get(CLOUD_IPC_CHANNELS.getAuthStatus)!({ sender, senderFrame: { url: frame.url } }),
      ).rejects.toThrow(/non-main subframe/i);
      await expect(
        handlers.get(CLOUD_IPC_CHANNELS.beginBrowserLogin)!(
          { sender, senderFrame: { url: "https://evil.example/app" } },
          { provider: "github" },
        ),
      ).rejects.toThrow(/non-main subframe|untrusted/i);
      await expect(
        invoke(CLOUD_IPC_CHANNELS.beginBrowserLogin, { provider: "invalid-provider" }),
      ).rejects.toThrow();
      await expect(invoke(CLOUD_IPC_CHANNELS.beginBrowserLogin, {
        provider: "github", portalOrigin: "https://unconfigured.example",
      })).rejects.toThrow(/configured portal/);

      // 2. Initial signed-out status
      const initial = (await invoke(CLOUD_IPC_CHANNELS.getAuthStatus)) as Record<string, unknown>;
      expect(initial.signedIn).toBe(false);
      expect(initial.portalOrigin).toBe(portal.origin);
      expect("accessToken" in initial).toBe(false);

      // 3. GitHub browser login via ephemeral loopback callback
      const begun = (await invoke(CLOUD_IPC_CHANNELS.beginBrowserLogin, {
        provider: "github",
      })) as { state: string; authorizeUrl: string; loopbackListening: boolean; expiresAt: string };
      expect(begun.loopbackListening).toBe(true);
      expect(openExternalMock).toHaveBeenCalledWith(begun.authorizeUrl);

      const authUrl = new URL(begun.authorizeUrl);
      expect(authUrl.origin).toBe(portal.origin);
      expect(authUrl.pathname).toBe(CLOUD_API_ROUTES.portalDesktopAuth);
      expect(authUrl.searchParams.get("provider")).toBe("github");
      expect(authUrl.searchParams.get("code_challenge_method")).toBe("S256");
      expect(authUrl.searchParams.get("code_verifier")).toBeNull();
      const challenge = authUrl.searchParams.get("code_challenge")!;
      const cbPort = Number(authUrl.searchParams.get("callback_port"));
      expect(cbPort).toBeGreaterThanOrEqual(1024);

      // Stray bad state returns 400 without killing the real login
      const badStateRes = await fetch(
        `http://127.0.0.1:${cbPort}/auth/callback?code=some_code_1234567890&state=wrong_state_1234567890`,
      );
      expect(badStateRes.status).toBe(400);

      // Real loopback callback completes PKCE exchange
      const githubCode = portal.issueDesktopCode(challenge);
      const cbRes = await fetch(
        `http://127.0.0.1:${cbPort}/auth/callback?code=${encodeURIComponent(githubCode)}&state=${encodeURIComponent(begun.state)}`,
      );
      expect(cbRes.status).toBe(200);
      expect(await cbRes.text()).toContain("Signed in to PressMake Cloud");

      const signedIn = (await invoke(CLOUD_IPC_CHANNELS.getAuthStatus)) as Record<string, unknown>;
      expect(signedIn.signedIn).toBe(true);
      expect((signedIn.user as CloudUserProfile).handle).toBe("creator");
      expect("accessToken" in signedIn).toBe(false);

      // Verify encrypted storage isolation
      const rawCloudFile = await readFile(cloudSessionPath, "utf8");
      expect(rawCloudFile).not.toContain(accessToken);
      const aiProviders = (await invoke(IPC_CHANNELS.listConfiguredProviders)) as string[];
      expect(aiProviders).toEqual(["openai"]);

      // 4. Logout clears cloud session cleanly
      await invoke(CLOUD_IPC_CHANNELS.logout);
      const afterLogout = (await invoke(CLOUD_IPC_CHANNELS.getAuthStatus)) as { signedIn: boolean };
      expect(afterLogout.signedIn).toBe(false);

      // 5. Email OTP manual one-time code fallback (`completeDesktopLogin`)
      const emailBegun = (await invoke(CLOUD_IPC_CHANNELS.beginBrowserLogin, {
        provider: "email",
      })) as { state: string; authorizeUrl: string };
      const emailChallenge = new URL(emailBegun.authorizeUrl).searchParams.get("code_challenge")!;
      const emailCode = portal.issueDesktopCode(emailChallenge);
      const completed = (await invoke(CLOUD_IPC_CHANNELS.completeDesktopLogin, {
        code: emailCode,
        state: emailBegun.state,
      })) as Record<string, unknown>;
      expect(completed.signedIn).toBe(true);
      expect("accessToken" in completed).toBe(false);

      // 6. Diagnostics ZIP export must redact active cloud Bearer token
      const diagOutPath = path.join(userDataDir, "diag.zip");
      await controller.authorizeExportPath(diagOutPath);
      // Note: exportDiagnosticsZip uses authorizedDiagnosticsExportPaths; test redaction directly through authManager + IPC
      const standaloneAuth = new CloudAuthManager({
        secretStore: cloudSecretStore,
        env: { PRESSMAKE_CLOUD_PORTAL_ORIGIN: portal.origin },
      });
      // Fresh instance (simulating app restart) still reads token for diagnostics redaction!
      expect(await standaloneAuth.getActiveTokenForRedaction()).toBe(accessToken);
      standaloneAuth.dispose();
    } finally {
      controller.dispose();
    }
  });

  it("keeps logout authoritative over an in-flight PKCE exchange", async () => {
    const started = Promise.withResolvers<void>();
    const exchange = Promise.withResolvers<Response>();
    const fetchImpl = vi.fn(async (input: Parameters<typeof fetch>[0]) => {
      if (String(input).endsWith(CLOUD_API_ROUTES.authDesktopExchange)) {
        started.resolve();
        return exchange.promise;
      }
      return Response.json(cloudOk({ loggedOut: true }));
    });
    const manager = new CloudAuthManager({
      secretStore: new InMemorySecretStore(), bindLoopback: false, openExternal: async () => {}, fetchImpl,
    });
    try {
      const pending = await manager.beginBrowserLogin({ provider: "email" });
      const result = manager.completeDesktopLogin({ code: "test-authorization-code-012345", state: pending.state });
      const rejected = expect(result).rejects.toThrow(/superseded/);
      await started.promise;
      await manager.logout();
      exchange.resolve(Response.json(cloudOk({
        accessToken: "pm_desktop_session_0123456789",
        tokenType: "Bearer",
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
        user: SAMPLE_USER,
        quotas: SAMPLE_QUOTAS,
      })));
      await rejected;
      expect(await manager.getActiveCredentials()).toBeNull();
      expect((await manager.getAuthStatus()).signedIn).toBe(false);
      expect(fetchImpl).toHaveBeenCalledTimes(2);
    } finally {
      manager.dispose();
    }
  });

  it("streams publish, pushes progress, generates QR, persists .pressmake/cloud-releases.json, updates & unpublishes, and supports cancel", async () => {
    const root = await makeTempDir("pm-cloud-ipc-proj-");
    const filesDir = await makeTempDir("pm-cloud-ipc-files-");
    getAppPathMock.mockReturnValue(root);

    const htmlBuf = Buffer.from("<!doctype html><html><body><script src='./app.js'></script></body></html>");
    const jsBuf = Buffer.from("console.log('ready');");
    await writeFile(path.join(filesDir, "index.html"), htmlBuf);
    await writeFile(path.join(filesDir, "app.js"), jsBuf);
    await mkdir(path.join(root, ".pressmake"), { recursive: true });
    const coverPath = path.join(root, ".pressmake", "cover.png");
    await writeFile(coverPath, makeValidCoverPng(320, 180));

    const artifactDigestHex = "d".repeat(64);
    const projectSessionId = "22222222-2222-4222-8222-222222222222";
    const accessToken = "pm_publish_bearer_token_abcdef1234567890";

    let holdNextUpload: { promise: Promise<void>; release: () => void } | null = null;
    const portal = await startMockCloudPortal({
      accessToken,
      onStagingFilePut: async (relPath) => {
        if (relPath === "index.html" && holdNextUpload) {
          await holdNextUpload.promise;
        }
      },
    });

    const pushedProgress: CloudUploadProgressEvent[] = [];
    const frame = { url: `${WORKBENCH_ORIGIN}/index.html` };
    const sender = Object.assign(new EventEmitter(), {
      mainFrame: frame,
      isDestroyed: () => false,
      send: vi.fn((channel: string, payload: unknown) => {
        if (channel === CLOUD_IPC_CHANNELS.publishProgressPush) {
          pushedProgress.push(payload as CloudUploadProgressEvent);
        }
      }),
    });

    const markPublishedMock = vi.fn(async () => ({
      project: { projectId: "proj-cloud", name: "Cloud Quest", engineId: "phaser-2d", skeletonId: "cozy-garden", createdAt: "2026-12-01" },
      projectSessionId,
      workspaceDir: root,
      pointers: { previewRev: 4, publishedRev: 4 },
      revisions: [],
      bootstrapState: "ready",
    }));

    const workerCall = vi.fn(async (method: string, params: unknown) => {
      if (method === "openProject") {
        return {
          project: { projectId: "proj-cloud", name: "Cloud Quest", engineId: "phaser-2d", skeletonId: "cozy-garden", createdAt: "2026-12-01" },
          projectSessionId,
          workspaceDir: root,
          pointers: { previewRev: 4, publishedRev: null },
          revisions: [],
          bootstrapState: "ready",
        };
      }
      if (method === "prepareSealedArtifactForCloudPublish") {
        const prepared: PrepareSealedArtifactForCloudPublishResult = {
          revision: 4,
          projectId: "proj-cloud",
          projectName: "Cloud Quest",
          workspaceDir: root,
          engineId: "phaser-2d",
          servingProfile: "standard-static",
          sourceRev: "e".repeat(64),
          entry: "index.html",
          artifactDigestHex,
          artifactDigestLabel: "d".repeat(16),
          filesDir,
          totalBytes: htmlBuf.byteLength + jsBuf.byteLength,
          files: [
            { path: "app.js", bytes: jsBuf.byteLength, sha256Hex: sha256(jsBuf), contentType: "text/javascript; charset=utf-8" },
            { path: "index.html", bytes: htmlBuf.byteLength, sha256Hex: sha256(htmlBuf), contentType: "text/html; charset=utf-8" },
          ],
          coverImagePath: coverPath,
        };
        return prepared;
      }
      if (method === "markRevisionPublished") {
        expect(params).toMatchObject({
          projectId: "proj-cloud",
          projectSessionId,
          revision: 4,
          expectedDigestHex: artifactDigestHex,
        });
        return markPublishedMock();
      }
      throw new Error(`Unexpected worker RPC method: ${method}`);
    });

    const cloudSecretStore = new InMemorySecretStore();
    const controller = registerDesktopIpc({
      mainWindow: { isDestroyed: () => false, webContents: sender } as unknown as BrowserWindow,
      worker: { call: workerCall, onEvent: () => () => {} } as unknown as StudioWorkerBridge,
      secretStore: new InMemorySecretStore(),
      cloudSecretStore,
      cloudEnv: { PRESSMAKE_CLOUD_PORTAL_ORIGIN: portal.origin },
      cloudOpenExternal: openExternalMock,
      isPackaged: false,
      managedProjectsRoot: root,
    });

    const invoke = (channel: string, args?: unknown) =>
      handlers.get(channel)!({ sender, senderFrame: frame }, args);

    try {
      await controller.authorizeProjectDir(root);
      await invoke(IPC_CHANNELS.openProject, { projectDir: root });

      // Authenticate via PKCE manual flow
      const begun = (await invoke(CLOUD_IPC_CHANNELS.beginBrowserLogin, {
        provider: "github",
      })) as { state: string; authorizeUrl: string };
      const challenge = new URL(begun.authorizeUrl).searchParams.get("code_challenge")!;
      await invoke(CLOUD_IPC_CHANNELS.completeDesktopLogin, {
        code: portal.issueDesktopCode(challenge),
        state: begun.state,
      });

      // Publish revision 4
      const pubRes = (await invoke(CLOUD_IPC_CHANNELS.publishRevision, {
        publishOpId: "op-pub-1",
        projectId: "proj-cloud",
        projectSessionId,
        revision: 4,
        title: "Cloud Quest",
        description: "A cozy 2D quest",
        tags: ["cozy", "2d"],
        visibility: "unlisted",
        includeCover: true,
      })) as {
        ok: true;
        release: CloudPublishedRelease;
        receipt: CloudLocalReleaseReceipt;
        qrSvg?: string;
        warnings: string[];
      };

      expect(pubRes.ok).toBe(true);
      expect(pubRes.qrSvg).toContain("<svg");
      expect(portal.getCoverUploaded()).toBe(true);
      expect(markPublishedMock).toHaveBeenCalledOnce();
      expect(pushedProgress.some((e) => e.stage === "uploading_cover")).toBe(true);
      expect(pushedProgress.some((e) => e.stage === "uploading_files")).toBe(true);
      expect(pushedProgress[pushedProgress.length - 1]?.stage).toBe("done");

      // Receipt written atomically to .pressmake/cloud-releases.json
      const receiptsJsonPath = path.join(root, ".pressmake", CLOUD_RELEASES_RECEIPTS_FILENAME);
      const rawDisk = JSON.parse(await readFile(receiptsJsonPath, "utf8")) as {
        schemaVersion: number;
        receipts: CloudLocalReleaseReceipt[];
      };
      expect(rawDisk.schemaVersion).toBe(1);
      expect(rawDisk.receipts).toHaveLength(1);
      expect(rawDisk.receipts[0]?.releaseId).toBe(pubRes.release.releaseId);
      expect(rawDisk.receipts[0]?.visibility).toBe("unlisted");

      const localReceipts = (await invoke(CLOUD_IPC_CHANNELS.listLocalReceipts, {
        projectId: "proj-cloud",
        projectSessionId,
      })) as CloudLocalReleaseReceipt[];
      expect(localReceipts).toHaveLength(1);

      // List my releases via IPC
      const myReleases = (await invoke(CLOUD_IPC_CHANNELS.listMyReleases, {
        projectId: "proj-cloud",
        limit: 10,
      })) as { items: CloudPublishedRelease[]; nextCursor: string | null };
      expect(myReleases.items.some((item) => item.releaseId === pubRes.release.releaseId)).toBe(true);

      // Zod rejects empty patch & immutable artifact field; session mismatch rejected
      await expect(
        invoke(CLOUD_IPC_CHANNELS.updateRelease, {
          releaseId: pubRes.release.releaseId,
          patch: {},
        }),
      ).rejects.toThrow();
      await expect(
        invoke(CLOUD_IPC_CHANNELS.updateRelease, {
          releaseId: pubRes.release.releaseId,
          patch: { title: "Ok", files: [] },
        }),
      ).rejects.toThrow();
      await expect(
        invoke(CLOUD_IPC_CHANNELS.publishRevision, {
          publishOpId: "op-wrong-session",
          projectId: "proj-cloud",
          projectSessionId: "99999999-9999-4999-8999-999999999999",
          revision: 4,
          title: "Wrong Session",
          visibility: "unlisted",
        }),
      ).rejects.toThrow(/session has changed/i);

      // Update release -> syncs local receipt
      const updated = (await invoke(CLOUD_IPC_CHANNELS.updateRelease, {
        releaseId: pubRes.release.releaseId,
        projectId: "proj-cloud",
        projectSessionId,
        patch: { visibility: "public", title: "Cloud Quest Deluxe" },
      })) as CloudPublishedRelease;
      expect(updated.visibility).toBe("public");
      const afterUpdate = (await invoke(CLOUD_IPC_CHANNELS.listLocalReceipts, {
        projectId: "proj-cloud",
        projectSessionId,
      })) as CloudLocalReleaseReceipt[];
      expect(afterUpdate[0]?.visibility).toBe("public");
      expect(afterUpdate[0]?.title).toBe("Cloud Quest Deluxe");

      // Unpublish release -> syncs local receipt status to unpublished_by_author
      const unpub = (await invoke(CLOUD_IPC_CHANNELS.unpublishRelease, {
        releaseId: pubRes.release.releaseId,
        projectId: "proj-cloud",
        projectSessionId,
      })) as { ok: true; releaseId: string; cachePurged: boolean };
      expect(unpub.ok).toBe(true);
      expect(unpub.cachePurged).toBe(true);
      const afterUnpub = (await invoke(CLOUD_IPC_CHANNELS.listLocalReceipts, {
        projectId: "proj-cloud",
        projectSessionId,
      })) as CloudLocalReleaseReceipt[];
      expect(afterUnpub[0]?.status).toBe("unpublished_by_author");

      // Cancel in-flight publish cleans up staging
      let releaseHold!: () => void;
      holdNextUpload = {
        promise: new Promise<void>((r) => {
          releaseHold = r;
        }),
        release: () => releaseHold(),
      };
      const pendingPublish = invoke(CLOUD_IPC_CHANNELS.publishRevision, {
        publishOpId: "op-cancel-ipc",
        projectId: "proj-cloud",
        projectSessionId,
        revision: 4,
        title: "Canceled Run",
        visibility: "unlisted",
        includeCover: false,
      });
      // Wait briefly until upload starts and hits our hold gate
      await new Promise((r) => setTimeout(r, 40));
      const cancelRes = (await invoke(CLOUD_IPC_CHANNELS.cancelPublish, {
        publishOpId: "op-cancel-ipc",
      })) as { canceled: boolean };
      expect(cancelRes.canceled).toBe(true);
      releaseHold();
      await expect(pendingPublish).rejects.toThrow(/cancel|abort/i);
      expect(portal.abortedSessions.length).toBeGreaterThanOrEqual(1);

      // Diagnostics ZIP never leaks active cloud Bearer token and reads cloudSecretStore for redaction
      const diagZipPath = path.join(root, "diagnostics-cloud.zip");
      const showSaveMock = vi.mocked((await import("electron")).dialog.showSaveDialog);
      showSaveMock.mockResolvedValueOnce({ canceled: false, filePath: diagZipPath });
      const picked = (await invoke(IPC_CHANNELS.pickExportDiagnosticsPath, "diag.zip")) as {
        canceled: boolean;
        path: string;
      };
      expect(picked.canceled).toBe(false);
      const exported = (await invoke(IPC_CHANNELS.exportDiagnosticsZip, {
        outZipPath: picked.path,
      })) as { ok: true; outZipPath: string };
      expect(exported.ok).toBe(true);
      const zipEntries = extractZipEntries(await readFile(exported.outZipPath));
      const allText = [...zipEntries.values()].map((b) => b.toString("utf8")).join("\n");
      expect(allText).not.toContain(accessToken);

      // Disposing closes any active loopback listener cleanly
      const pendingLogin = (await invoke(CLOUD_IPC_CHANNELS.beginBrowserLogin, {
        provider: "email",
      })) as { authorizeUrl: string; loopbackListening: boolean };
      expect(pendingLogin.loopbackListening).toBe(true);
      const pendingPort = Number(new URL(pendingLogin.authorizeUrl).searchParams.get("callback_port"));
      controller.dispose();
      await expect(fetch(`http://127.0.0.1:${pendingPort}/auth/callback`)).rejects.toThrow();
    } finally {
      controller.dispose();
    }
  });

  it("handles Phase 1.5 community IPC channels (fetchFeed, toggleLike, recordView, getPortalOrigin) with strict auth, Zod, and redaction boundaries", async () => {
    const root = await makeTempDir("pm-cloud-community-ipc-");
    getAppPathMock.mockReturnValue(root);

    const accessToken = "pm_community_ipc_bearer_secret_112233445566";
    const releaseId = "relcomm012345678";
    const requests: Array<{
      method: string;
      pathname: string;
      search: string;
      auth: string | undefined;
      body?: unknown;
    }> = [];

    const server = http.createServer((req, res) => {
      void (async () => {
        const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
        const url = new URL(req.url ?? "/", origin);
        const rawBody = req.method === "POST" ? (await readBodyBuffer(req)).toString("utf8") : "";
        const body = rawBody ? JSON.parse(rawBody) : undefined;
        requests.push({
          method: req.method ?? "",
          pathname: url.pathname,
          search: url.search,
          auth: req.headers.authorization,
          ...(body !== undefined ? { body } : {}),
        });

        if (req.method === "GET" && url.pathname === CLOUD_API_ROUTES.feed) {
          const isAuthed = req.headers.authorization === `Bearer ${accessToken}`;
          if (url.searchParams.get("mine") === "1" && !isAuthed) {
            sendJson(res, 401, cloudFail("UNAUTHORIZED", "Unauthorized"));
            return;
          }
          sendJson(
            res,
            200,
            cloudOk({
              items: [
                {
                  releaseId,
                  title: "Sunlit Cove",
                  description: "Sailing arcade game",
                  tags: ["2d", "arcade"],
                  engineId: "phaser-2d",
                  playUrl: `${origin}/g/${releaseId}`,
                  coverUrl: `${origin}/cdn/covers/${releaseId}.png`,
                  totalBytes: 220_000,
                  author: { id: SAMPLE_USER.id, handle: SAMPLE_USER.handle, displayName: SAMPLE_USER.displayName },
                  viewCount: 120,
                  likeCount: 15,
                  ...(isAuthed ? { viewerHasLiked: true } : {}),
                  publishedAt: "2026-12-06T12:00:00.000Z",
                },
              ],
              nextCursor: null,
              generatedAt: "2026-12-06T12:01:00.000Z",
              source: "d1" as const,
            }),
          );
          return;
        }

        if (url.pathname === CLOUD_API_ROUTES.releaseLike(releaseId)) {
          if (req.headers.authorization !== `Bearer ${accessToken}`) {
            sendJson(res, 401, cloudFail("UNAUTHORIZED", `Rejected ${String(req.headers.authorization)}`));
            return;
          }
          if (req.method === "POST") {
            sendJson(
              res,
              200,
              cloudOk({ releaseId, liked: true, viewerHasLiked: true, likeCount: 16, changed: true }),
            );
            return;
          }
          if (req.method === "DELETE") {
            sendJson(
              res,
              200,
              cloudOk({ releaseId, liked: false, viewerHasLiked: false, likeCount: 15, changed: true }),
            );
            return;
          }
        }

        if (url.pathname === CLOUD_API_ROUTES.releaseLike("relleak012345678")) {
          sendJson(res, 500, cloudFail("INTERNAL_ERROR", `Server crashed for Bearer ${accessToken}`));
          return;
        }

        if (req.method === "POST" && url.pathname === CLOUD_API_ROUTES.releaseView(releaseId)) {
          sendJson(
            res,
            200,
            cloudOk({ releaseId, counted: true, viewCount: 121, dedupeWindowSeconds: 1800 }),
          );
          return;
        }

        sendJson(res, 404, cloudFail("INVALID_REQUEST", `Unexpected ${req.method} ${url.pathname}`));
      })();
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    activeServers.push(server);
    const portalOrigin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

    const cloudSecretStore = new InMemorySecretStore();
    const frame = { url: `${WORKBENCH_ORIGIN}/index.html` };
    const sender = Object.assign(new EventEmitter(), {
      mainFrame: frame,
      isDestroyed: () => false,
      send: vi.fn(),
    });
    const invoke = (channel: string, args?: unknown) =>
      handlers.get(channel)!({ sender, senderFrame: frame }, args);

    const controller = registerDesktopIpc({
      mainWindow: { isDestroyed: () => false, webContents: sender } as unknown as BrowserWindow,
      worker: { call: vi.fn(), onEvent: () => () => {} } as unknown as StudioWorkerBridge,
      secretStore: new InMemorySecretStore(),
      cloudSecretStore,
      cloudEnv: { PRESSMAKE_CLOUD_PORTAL_ORIGIN: portalOrigin },
      cloudOpenExternal: openExternalMock,
      isPackaged: false,
      managedProjectsRoot: root,
    });

    try {
      // 1. Subframe callers are rejected on all 4 new channels
      for (const ch of [
        CLOUD_IPC_CHANNELS.fetchFeed,
        CLOUD_IPC_CHANNELS.toggleLike,
        CLOUD_IPC_CHANNELS.recordView,
        CLOUD_IPC_CHANNELS.getPortalOrigin,
      ]) {
        await expect(
          handlers.get(ch)!({ sender, senderFrame: { url: frame.url } }, {}),
        ).rejects.toThrow(/non-main subframe/i);
      }

      // 2. getPortalOrigin returns resolved origin config
      const originInfo = (await invoke(CLOUD_IPC_CHANNELS.getPortalOrigin)) as CloudDesktopPortalOriginInfo;
      expect(originInfo).toEqual({
        portalOrigin,
        sandboxHostPattern: "g-{releaseId}.bigsmart.cc",
        allowLocalhostHttp: true,
      });

      // 3. Anonymous fetchFeed works; mine=true and toggleLike are rejected when signed out
      const anonFeed = (await invoke(CLOUD_IPC_CHANNELS.fetchFeed, {
        sort: "views",
        range: "month",
        q: "cove",
        limit: 10,
      })) as CloudFeedResponse;
      expect(anonFeed.items).toHaveLength(1);
      expect(anonFeed.items[0]?.viewerHasLiked).toBeUndefined();
      expect(requests[0]?.auth).toBeUndefined();

      await expect(
        invoke(CLOUD_IPC_CHANNELS.fetchFeed, { mine: true }),
      ).rejects.toThrow(/登录|Sign in/i);

      await expect(
        invoke(CLOUD_IPC_CHANNELS.toggleLike, { releaseId, liked: true }),
      ).rejects.toThrow(/登录|Sign in/i);

      // 4. Anonymous recordView defaults source to "desktop_embed"
      const anonView = (await invoke(CLOUD_IPC_CHANNELS.recordView, {
        releaseId,
        sessionNonce: "desktop_sess_01",
      })) as CloudRecordViewResponse;
      expect(anonView).toEqual({ releaseId, counted: true, viewCount: 121, dedupeWindowSeconds: 1800 });
      expect(requests[1]?.body).toEqual({ source: "desktop_embed", sessionNonce: "desktop_sess_01" });

      // 5. Strict Zod validation rejects extra keys and malformed params
      await expect(invoke(CLOUD_IPC_CHANNELS.getPortalOrigin, {})).rejects.toThrow();
      await expect(
        invoke(CLOUD_IPC_CHANNELS.fetchFeed, { sort: "views", extraKey: 1 }),
      ).rejects.toThrow();
      await expect(
        invoke(CLOUD_IPC_CHANNELS.toggleLike, { releaseId: "INVALID_ID", liked: true }),
      ).rejects.toThrow();
      await expect(
        invoke(CLOUD_IPC_CHANNELS.toggleLike, { releaseId, liked: "yes" }),
      ).rejects.toThrow();
      await expect(
        invoke(CLOUD_IPC_CHANNELS.recordView, { releaseId, source: "unknown_source" }),
      ).rejects.toThrow();
      await expect(
        invoke(CLOUD_IPC_CHANNELS.recordView, { releaseId, sessionNonce: "bad" }),
      ).rejects.toThrow();

      // 6. Sign in via stored encrypted session -> mine=true & toggleLike work & errors redact token
      await cloudSecretStore.setSecret(
        "pressmake-cloud-session",
        JSON.stringify({
          schemaVersion: 1,
          portalOrigin,
          accessToken,
          expiresAt: "2027-12-06T00:00:00.000Z",
          user: SAMPLE_USER,
          quotas: SAMPLE_QUOTAS,
          updatedAt: "2026-12-06T12:00:00.000Z",
        }),
      );

      const myFeed = (await invoke(CLOUD_IPC_CHANNELS.fetchFeed, { mine: true, sort: "likes" })) as CloudFeedResponse;
      expect(myFeed.items[0]?.viewerHasLiked).toBe(true);
      expect(requests[2]?.auth).toBe(`Bearer ${accessToken}`);

      const liked = (await invoke(CLOUD_IPC_CHANNELS.toggleLike, {
        releaseId,
        liked: true,
      })) as CloudToggleLikeResponse;
      expect(liked).toEqual({ releaseId, liked: true, viewerHasLiked: true, likeCount: 16, changed: true });

      const unliked = (await invoke(CLOUD_IPC_CHANNELS.toggleLike, {
        releaseId,
        liked: false,
      })) as CloudToggleLikeResponse;
      expect(unliked).toEqual({ releaseId, liked: false, viewerHasLiked: false, likeCount: 15, changed: true });

      // Token redaction on IPC error
      let likeErr: unknown;
      try {
        await invoke(CLOUD_IPC_CHANNELS.toggleLike, {
          releaseId: "relleak012345678",
          liked: true,
        });
      } catch (err) {
        likeErr = err;
      }
      expect(likeErr).toBeInstanceOf(Error);
      expect((likeErr as Error).message).not.toContain(accessToken);
      expect((likeErr as Error).message).toContain("[REDACTED]");
    } finally {
      controller.dispose();
    }
  });

  it("enforces Desktop 4-layer cloud CSP, subresource, and frame navigation security boundaries", () => {
    const prodOrigins = resolveDesktopCloudOriginConfigFromEnv({});
    const cspSources = buildDesktopWorkbenchCloudCspSources(prodOrigins);
    expect(cspSources.imgSrc).toEqual(["https://play.bigsmart.cc/cdn/covers/"]);
    expect(cspSources.frameSrc).toEqual(["https://play.bigsmart.cc/g/", "https://*.bigsmart.cc"]);

    const id = "rel0123456789abc";
    // Gate B: onBeforeRequest subresource allowlist
    expect(isAllowedDesktopCloudSubresourceUrl(`https://play.bigsmart.cc/cdn/covers/${id}.png`, "image", prodOrigins)).toBe(true);
    expect(isAllowedDesktopCloudSubresourceUrl(`https://play.bigsmart.cc/cdn/covers/${id}.webp`, "image", prodOrigins)).toBe(true);
    expect(isAllowedDesktopCloudSubresourceUrl(`https://play.bigsmart.cc/g/${id}?embed=1`, "subFrame", prodOrigins)).toBe(true);
    expect(isAllowedDesktopCloudSubresourceUrl("https://play.bigsmart.cc/assets/portal-client.js", "script", prodOrigins)).toBe(false);
    expect(isAllowedDesktopCloudSubresourceUrl(`https://g-${id}.bigsmart.cc/index.html`, "subFrame", prodOrigins)).toBe(true);
    expect(isAllowedDesktopCloudSubresourceUrl(`https://g-${id}.bigsmart.cc/assets/main.js`, "script", prodOrigins)).toBe(true);

    // Gate B strict denials: trapOrigin, direct /api/v1/*, non-sandbox subdomains, mainFrame, external domains
    expect(isAllowedDesktopCloudSubresourceUrl("http://127.0.0.1:54321/workbench-session", "xhr", prodOrigins)).toBe(false);
    expect(isAllowedDesktopCloudSubresourceUrl("https://play.bigsmart.cc/api/v1/feed", "xhr", prodOrigins)).toBe(false);
    expect(isAllowedDesktopCloudSubresourceUrl(`https://g-${id}.bigsmart.cc/api/v1/feed`, "xhr", prodOrigins)).toBe(false);
    expect(isAllowedDesktopCloudSubresourceUrl("https://admin.bigsmart.cc/secret.png", "image", prodOrigins)).toBe(false);
    expect(isAllowedDesktopCloudSubresourceUrl("https://evil.example/tracker.png", "image", prodOrigins)).toBe(false);
    expect(isAllowedDesktopCloudSubresourceUrl(`https://play.bigsmart.cc/g/${id}`, "subFrame", prodOrigins)).toBe(false);
    expect(isAllowedDesktopCloudSubresourceUrl(`https://play.bigsmart.cc/g/${id}?embed=1`, "mainFrame", prodOrigins)).toBe(false);

    // Gate C: will-frame-navigate allowlist
    expect(isAllowedDesktopCloudFrameUrl(`https://play.bigsmart.cc/g/${id}?embed=1`, prodOrigins)).toBe(true);
    expect(isAllowedDesktopCloudFrameUrl(`https://g-${id}.bigsmart.cc/index.html`, prodOrigins)).toBe(true);
    expect(isAllowedDesktopCloudFrameUrl(`https://play.bigsmart.cc/g/${id}`, prodOrigins)).toBe(false);
    expect(isAllowedDesktopCloudFrameUrl("https://play.bigsmart.cc/", prodOrigins)).toBe(false);
    expect(isAllowedDesktopCloudFrameUrl("https://play.bigsmart.cc/auth/desktop", prodOrigins)).toBe(false);
    expect(isAllowedDesktopCloudFrameUrl(`https://g-${id}.bigsmart.cc/api/v1/health`, prodOrigins)).toBe(false);
    expect(isAllowedDesktopCloudFrameUrl("https://evil.example/embed?embed=1", prodOrigins)).toBe(false);

    const portal = prodOrigins.portalOrigin;
    const sandbox = `https://g-${id}.bigsmart.cc`;
    const embed = `${portal}/g/${id}?embed=1`;
    const requestAllowed = (url: string, initiatorOrigin: string, resourceType = "subFrame", method = "GET") =>
      isAllowedDesktopCloudRequest({ url, initiatorOrigin, resourceType, method, workbenchOrigin: WORKBENCH_ORIGIN, config: prodOrigins });
    expect(requestAllowed(embed, WORKBENCH_ORIGIN)).toBe(true);
    expect(requestAllowed(`${sandbox}/index.html`, portal)).toBe(true);
    expect(requestAllowed(`${sandbox}/data.json`, sandbox, "xhr")).toBe(true);
    expect(requestAllowed(`${sandbox}/data.json`, sandbox, "xhr", "POST")).toBe(false);
    expect(requestAllowed(embed, sandbox)).toBe(false);
    expect(requestAllowed(`${sandbox}/index.html`, "https://g-aaaaaaaaaaaa.bigsmart.cc")).toBe(false);
    expect(requestAllowed(`${sandbox}/index.html`, "null")).toBe(false);
    expect(requestAllowed("https://assets.snapto.bigsmart.cc/index.html", WORKBENCH_ORIGIN)).toBe(false);
    expect(requestAllowed(`${sandbox}/%61pi/v1/health`, sandbox, "xhr")).toBe(false);
    expect(requestAllowed(`${portal}/api/v1/feed`, WORKBENCH_ORIGIN)).toBe(false);
    expect(requestAllowed(`${embed}&embed=0`, WORKBENCH_ORIGIN)).toBe(false);
  });

  it("handles Phase 2 IPC channels (saveCloudCover, resolveProject, fetchRemixBundle, importRemixProject), attribution auto-carry, and allowRemix updates", async () => {
    const userDataDir = await makeTempDir("pm-cloud-p2-userdata-");
    const managedRoot = path.join(userDataDir, "managed-projects");
    const activeWsDir = path.join(managedRoot, "active-project");
    const filesDir = await makeTempDir("pm-cloud-p2-files-");
    await mkdir(path.join(activeWsDir, ".pressmake"), { recursive: true });
    getAppPathMock.mockReturnValue(userDataDir);

    const accessToken = "pm_phase2_ipc_bearer_secret_776655443322";
    const sourceReleaseId = "relsrc0123456789";
    const newReleaseId = "relnew0123456789";
    const htmlBuf = Buffer.from("<!doctype html><html><body><p>Remixable</p></body></html>");
    const jsBuf = Buffer.from("console.log('remix');\n");
    await writeFile(path.join(filesDir, "index.html"), htmlBuf);
    await writeFile(path.join(filesDir, "game.js"), jsBuf);

    let capturedPublishMetadata: Record<string, unknown> | null = null;
    let capturedPatch: Record<string, unknown> | null = null;

    const server = http.createServer((req, res) => {
      void (async () => {
        const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
        const url = new URL(req.url ?? "/", origin);

        if (req.method === "GET" && url.pathname === CLOUD_API_ROUTES.projectDetail("neon-harbor")) {
          sendJson(
            res,
            200,
            cloudOk({
              available: true,
              project: {
                slug: "neon-harbor",
                projectKey: "proj-harbor",
                projectUrl: `${origin}/p/neon-harbor`,
                latestReleaseId: sourceReleaseId,
                latestRevisionNumber: 3,
                releaseCount: 3,
                status: "active",
                visibility: "public",
                totalViewCount: 420,
                totalLikeCount: 55,
                createdAt: "2026-12-01T00:00:00.000Z",
                updatedAt: "2026-12-06T12:00:00.000Z",
              },
              release: {
                releaseId: sourceReleaseId,
                title: "Neon Harbor",
                description: "Harbor puzzle",
                tags: ["puzzle"],
                engineId: "phaser-2d",
                servingProfile: "standard-static",
                visibility: "public",
                status: "active",
                entry: "index.html",
                totalBytes: htmlBuf.byteLength + jsBuf.byteLength,
                fileCount: 2,
                artifactDigestHex: "a".repeat(64),
                requiresWasmEval: false,
                playUrl: `${origin}/g/${sourceReleaseId}`,
                sandboxOrigin: `http://g-${sourceReleaseId}.localhost`,
                projectSlug: "neon-harbor",
                projectUrl: `${origin}/p/neon-harbor`,
                allowRemix: true,
                author: { id: SAMPLE_USER.id, handle: "harbormaker", displayName: "Harbor Maker" },
                publishedAt: "2026-12-06T12:00:00.000Z",
                updatedAt: "2026-12-06T12:00:00.000Z",
              },
              iframe: {
                src: `http://g-${sourceReleaseId}.localhost/index.html`,
                sandbox: "allow-scripts allow-same-origin",
                allow: "fullscreen; autoplay; gamepad",
                referrerpolicy: "no-referrer",
                title: "Neon Harbor",
                loading: "eager",
              },
              noindex: false,
              reportEndpoint: CLOUD_API_ROUTES.releaseReport(sourceReleaseId),
              remixEndpoint: CLOUD_API_ROUTES.releaseRemixBundle(sourceReleaseId),
            }),
          );
          return;
        }

        if (req.method === "GET" && url.pathname === CLOUD_API_ROUTES.projectDetail("removed-game")) {
          sendJson(
            res,
            451,
            cloudOk({
              available: false,
              slug: "removed-game",
              status: "taken_down",
              message: "Taken down by moderation",
            }),
          );
          return;
        }

        if (req.method === "GET" && url.pathname === CLOUD_API_ROUTES.releaseRemixBundle(sourceReleaseId)) {
          const manifest: CloudRemixBundleManifest = {
            schemaVersion: 1,
            sourceReleaseId,
            sourceTitle: "Neon Harbor",
            sourceDescription: "Harbor puzzle",
            sourceTags: ["puzzle"],
            sourceEngineId: "phaser-2d",
            sourceServingProfile: "standard-static",
            sourceAuthor: { id: "usr_orig", handle: "harbormaker", displayName: "Harbor Maker" },
            sourcePlayUrl: `${origin}/g/${sourceReleaseId}`,
            sourceProjectSlug: "neon-harbor",
            sourceProjectUrl: `${origin}/p/neon-harbor`,
            sourcePublishedAt: "2026-12-06T12:00:00.000Z",
            entry: "index.html",
            artifactDigestHex: "a".repeat(64),
            fileCount: 2,
            totalBytes: htmlBuf.byteLength + jsBuf.byteLength,
            files: [
              {
                path: "index.html",
                bytes: htmlBuf.byteLength,
                sha256Hex: sha256(htmlBuf),
                contentType: "text/html; charset=utf-8",
                downloadUrl: CLOUD_API_ROUTES.releaseRemixFile(sourceReleaseId, "index.html"),
              },
              {
                path: "game.js",
                bytes: jsBuf.byteLength,
                sha256Hex: sha256(jsBuf),
                contentType: "text/javascript; charset=utf-8",
                downloadUrl: CLOUD_API_ROUTES.releaseRemixFile(sourceReleaseId, "game.js"),
              },
            ],
            omittedPaths: ["native.wasm"],
          };
          sendJson(res, 200, cloudOk(manifest));
          return;
        }

        if (req.method === "GET" && url.pathname === CLOUD_API_ROUTES.releaseRemixFile(sourceReleaseId, "index.html")) {
          res.writeHead(200, {
            "content-type": "text/html; charset=utf-8",
            "content-length": String(htmlBuf.byteLength),
            [CLOUD_UPLOAD_HEADERS.sha256]: sha256(htmlBuf),
            connection: "close",
          });
          res.end(htmlBuf);
          return;
        }

        if (req.method === "GET" && url.pathname === CLOUD_API_ROUTES.releaseRemixFile(sourceReleaseId, "game.js")) {
          res.writeHead(200, {
            "content-type": "text/javascript; charset=utf-8",
            "content-length": String(jsBuf.byteLength),
            [CLOUD_UPLOAD_HEADERS.sha256]: sha256(jsBuf),
            connection: "close",
          });
          res.end(jsBuf);
          return;
        }

        if (req.method === "POST" && url.pathname === CLOUD_API_ROUTES.publishSessions) {
          if (req.headers.authorization !== `Bearer ${accessToken}`) {
            sendJson(res, 401, cloudFail("UNAUTHORIZED", "Auth required"));
            return;
          }
          const body = JSON.parse((await readBodyBuffer(req)).toString("utf8")) as {
            manifest: { files: Array<{ path: string; bytes: number; sha256Hex: string; contentType: string }> };
            metadata: Record<string, unknown>;
          };
          capturedPublishMetadata = body.metadata;
          sendJson(
            res,
            201,
            cloudOk({
              sessionId: "sess_p2_ipc",
              releaseId: newReleaseId,
              expiresAt: "2026-12-06T14:00:00.000Z",
              uploadFiles: body.manifest.files.map((f) => ({
                ...f,
                method: "PUT" as const,
                uploadUrl: CLOUD_API_ROUTES.publishSessionFile("sess_p2_ipc", f.path),
              })),
              commitUrl: CLOUD_API_ROUTES.publishSessionCommit("sess_p2_ipc"),
              abortUrl: CLOUD_API_ROUTES.publishSessionAbort("sess_p2_ipc"),
            }),
          );
          return;
        }

        if (req.method === "PUT" && url.pathname.startsWith("/api/v1/publish/sessions/sess_p2_ipc/files/")) {
          const relPath = url.pathname.slice("/api/v1/publish/sessions/sess_p2_ipc/files/".length);
          const buf = await readBodyBuffer(req);
          sendJson(
            res,
            200,
            cloudOk({ path: relPath, bytes: buf.byteLength, sha256Hex: sha256(buf), uploaded: true, uploadedCount: 1, totalCount: 2 }),
          );
          return;
        }

        if (req.method === "POST" && url.pathname === CLOUD_API_ROUTES.publishSessionCommit("sess_p2_ipc")) {
          sendJson(
            res,
            200,
            cloudOk({
              releaseId: newReleaseId,
              title: "Neon Harbor Remix",
              description: "My remix",
              tags: ["remix"],
              engineId: "phaser-2d",
              servingProfile: "standard-static",
              visibility: "public",
              status: "active",
              entry: "index.html",
              totalBytes: htmlBuf.byteLength + jsBuf.byteLength,
              fileCount: 2,
              artifactDigestHex: "f".repeat(64),
              requiresWasmEval: false,
              playUrl: `${origin}/g/${newReleaseId}`,
              sandboxOrigin: `http://g-${newReleaseId}.localhost`,
              projectSlug: "neon-harbor-remix",
              projectUrl: `${origin}/p/neon-harbor-remix`,
              previousReleaseId: "relprev012345678",
              allowRemix: true,
              remixedFromReleaseId: String(capturedPublishMetadata?.remixedFromReleaseId ?? ""),
              remixedFromTitle: "Neon Harbor",
              remixedFromAuthorHandle: "harbormaker",
              author: { id: SAMPLE_USER.id, handle: SAMPLE_USER.handle, displayName: SAMPLE_USER.displayName },
              publishedAt: "2026-12-06T13:00:00.000Z",
              updatedAt: "2026-12-06T13:00:00.000Z",
            }),
          );
          return;
        }

        if (req.method === "PATCH" && url.pathname === CLOUD_API_ROUTES.releaseDetail(newReleaseId)) {
          capturedPatch = JSON.parse((await readBodyBuffer(req)).toString("utf8")) as Record<string, unknown>;
          sendJson(
            res,
            200,
            cloudOk({
              releaseId: newReleaseId,
              title: "Neon Harbor Remix",
              description: "My remix",
              tags: ["remix"],
              engineId: "phaser-2d",
              servingProfile: "standard-static",
              visibility: "public",
              status: "active",
              entry: "index.html",
              totalBytes: htmlBuf.byteLength + jsBuf.byteLength,
              fileCount: 2,
              artifactDigestHex: "f".repeat(64),
              requiresWasmEval: false,
              playUrl: `${origin}/g/${newReleaseId}`,
              sandboxOrigin: `http://g-${newReleaseId}.localhost`,
              projectSlug: "neon-harbor-remix",
              projectUrl: `${origin}/p/neon-harbor-remix`,
              allowRemix: Boolean(capturedPatch.allowRemix),
              author: { id: SAMPLE_USER.id, handle: SAMPLE_USER.handle, displayName: SAMPLE_USER.displayName },
              publishedAt: "2026-12-06T13:00:00.000Z",
              updatedAt: "2026-12-06T13:10:00.000Z",
            }),
          );
          return;
        }

        sendJson(res, 404, cloudFail("INVALID_REQUEST", `Unexpected ${req.method} ${url.pathname}`));
      })();
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    activeServers.push(server);
    const portalOrigin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

    const projectSessionId = "33333333-3333-4333-8333-333333333333";
    let openedWorkspaceDir = activeWsDir;
    let openedProjectId = "proj-p2-active";

    const remixProgressEvents: CloudRemixImportProgressEvent[] = [];
    const frame = { url: `${WORKBENCH_ORIGIN}/index.html` };
    const sender = Object.assign(new EventEmitter(), {
      mainFrame: frame,
      isDestroyed: () => false,
      send: vi.fn((channel: string, payload: unknown) => {
        if (channel === CLOUD_IPC_CHANNELS.remixProgressPush) {
          remixProgressEvents.push(payload as CloudRemixImportProgressEvent);
        }
      }),
    });

    const workerCall = vi.fn(async (method: string, params: unknown) => {
      if (method === "openProject") {
        const p = params as { projectDir: string };
        openedWorkspaceDir = p.projectDir;
        try {
          const pj = JSON.parse(
            await readFile(path.join(p.projectDir, ".pressmake", "project.json"), "utf8"),
          ) as { projectId: string; name: string };
          openedProjectId = pj.projectId;
        } catch {
          // keep default for mock activeWsDir
        }
        return {
          project: {
            projectId: openedProjectId,
            name: "Neon Harbor Remix",
            engineId: "phaser-2d",
            skeletonId: "blank",
            createdAt: "2026-12-06T12:00:00.000Z",
          },
          projectSessionId,
          workspaceDir: openedWorkspaceDir,
          pointers: { previewRev: 1, publishedRev: null },
          revisions: [],
          bootstrapState: "ready",
        };
      }
      if (method === "prepareSealedArtifactForCloudPublish") {
        const prepared: PrepareSealedArtifactForCloudPublishResult = {
          revision: 1,
          projectId: openedProjectId,
          projectName: "Neon Harbor Remix",
          workspaceDir: openedWorkspaceDir,
          engineId: "phaser-2d",
          servingProfile: "standard-static",
          sourceRev: "c".repeat(64),
          entry: "index.html",
          artifactDigestHex: "f".repeat(64),
          artifactDigestLabel: "f".repeat(16),
          filesDir,
          totalBytes: htmlBuf.byteLength + jsBuf.byteLength,
          files: [
            { path: "game.js", bytes: jsBuf.byteLength, sha256Hex: sha256(jsBuf), contentType: "text/javascript; charset=utf-8" },
            { path: "index.html", bytes: htmlBuf.byteLength, sha256Hex: sha256(htmlBuf), contentType: "text/html; charset=utf-8" },
          ],
        };
        return prepared;
      }
      if (method === "markRevisionPublished") {
        return {
          project: {
            projectId: openedProjectId,
            name: "Neon Harbor Remix",
            engineId: "phaser-2d",
            skeletonId: "blank",
            createdAt: "2026-12-06T12:00:00.000Z",
          },
          projectSessionId,
          workspaceDir: openedWorkspaceDir,
          pointers: { previewRev: 1, publishedRev: 1 },
          revisions: [],
          bootstrapState: "ready",
        };
      }
      throw new Error(`Unexpected worker RPC: ${method}`);
    });

    const cloudSecretStore = new InMemorySecretStore();
    await cloudSecretStore.setSecret(
      "pressmake-cloud-session",
      JSON.stringify({
        schemaVersion: 1,
        portalOrigin,
        accessToken,
        expiresAt: "2027-12-06T00:00:00.000Z",
        user: SAMPLE_USER,
        quotas: SAMPLE_QUOTAS,
        updatedAt: "2026-12-06T12:00:00.000Z",
      }),
    );

    const recentProjectsFile = path.join(userDataDir, "recent-projects.json");
    const controller = registerDesktopIpc({
      mainWindow: { isDestroyed: () => false, webContents: sender } as unknown as BrowserWindow,
      worker: { call: workerCall, onEvent: () => () => {} } as unknown as StudioWorkerBridge,
      secretStore: new InMemorySecretStore(),
      cloudSecretStore,
      cloudEnv: { PRESSMAKE_CLOUD_PORTAL_ORIGIN: portalOrigin },
      cloudOpenExternal: openExternalMock,
      isPackaged: false,
      managedProjectsRoot: managedRoot,
      recentProjectsFilePath: recentProjectsFile,
    });

    const invoke = (channel: string, args?: unknown) =>
      handlers.get(channel)!({ sender, senderFrame: frame }, args);

    try {
      // 1. Subframe callers are rejected on every Phase 2 request channel.
      for (const ch of [
        CLOUD_IPC_CHANNELS.resolveProject,
        CLOUD_IPC_CHANNELS.saveCloudCover,
        CLOUD_IPC_CHANNELS.fetchRemixBundle,
        CLOUD_IPC_CHANNELS.importRemixProject,
        CLOUD_IPC_CHANNELS.cancelRemixImport,
      ]) {
        await expect(
          handlers.get(ch)!({ sender, senderFrame: { url: frame.url } }, {}),
        ).rejects.toThrow(/non-main subframe/i);
      }

      // 2. Strict Zod rejections (reserved slugs, extra keys, bad releaseId)
      await expect(invoke(CLOUD_IPC_CHANNELS.resolveProject, { slug: "admin" })).rejects.toThrow();
      await expect(
        invoke(CLOUD_IPC_CHANNELS.resolveProject, { slug: "neon-harbor", extra: true }),
      ).rejects.toThrow();
      await expect(
        invoke(CLOUD_IPC_CHANNELS.fetchRemixBundle, { releaseId: "INVALID!" }),
      ).rejects.toThrow();
      await expect(
        invoke(CLOUD_IPC_CHANNELS.importRemixProject, {
          remixOpId: "op1",
          releaseId: sourceReleaseId,
          extra: 1,
        }),
      ).rejects.toThrow();

      // 3. resolveProject: active and fail-closed 451 unavailable
      const resolved = (await invoke(CLOUD_IPC_CHANNELS.resolveProject, {
        slug: "neon-harbor",
      })) as CloudProjectResolveResponse;
      expect(resolved.available).toBe(true);
      if (resolved.available) {
        expect(resolved.project.slug).toBe("neon-harbor");
      }
      const removed = (await invoke(CLOUD_IPC_CHANNELS.resolveProject, {
        slug: "removed-game",
      })) as CloudProjectResolveResponse;
      expect(removed).toEqual({
        available: false,
        slug: "removed-game",
        status: "taken_down",
        message: "Taken down by moderation",
      });

      // 4. saveCloudCover: WebP atomic write -> PNG overwrite cleans stale .webp + updates cover.png; rejects SVG/HTML/oversized
      await controller.authorizeProjectDir(activeWsDir);
      await invoke(IPC_CHANNELS.openProject, { projectDir: activeWsDir });

      const webpDataUrl = `data:image/webp;base64,${makeValidCoverWebp(1280, 720).toString("base64")}`;
      const savedWebp = (await invoke(CLOUD_IPC_CHANNELS.saveCloudCover, {
        projectId: openedProjectId,
        projectSessionId,
        imageDataUrl: webpDataUrl,
        captureMode: "clean_hudless",
      })) as CloudDesktopSaveCoverResult;
      expect(savedWebp).toMatchObject({
        ok: true,
        mimeType: "image/webp",
        extension: "webp",
        width: 1280,
        height: 720,
        captureMode: "clean_hudless",
      });
      await expect(lstat(path.join(activeWsDir, ".pressmake", "cloud-cover.webp"))).resolves.toBeTruthy();

      // Reject SVG, HTML, MIME-spoofed PNG, and > 2 MiB payloads without corrupting existing cloud-cover.webp
      const svgDataUrl = `data:image/svg+xml;base64,${Buffer.from("<svg><script>alert(1)</script></svg>").toString("base64")}`;
      await expect(
        invoke(CLOUD_IPC_CHANNELS.saveCloudCover, {
          projectId: openedProjectId,
          projectSessionId,
          imageDataUrl: svgDataUrl,
        }),
      ).rejects.toThrow(/COVER_INVALID/);

      const htmlDataUrl = `data:text/html;base64,${Buffer.from("<html><body>bad</body></html>").toString("base64")}`;
      await expect(
        invoke(CLOUD_IPC_CHANNELS.saveCloudCover, {
          projectId: openedProjectId,
          projectSessionId,
          imageDataUrl: htmlDataUrl,
        }),
      ).rejects.toThrow(/COVER_INVALID/);

      const spoofedPngDataUrl = `data:image/png;base64,${makeValidCoverWebp(1280, 720).toString("base64")}`;
      await expect(
        invoke(CLOUD_IPC_CHANNELS.saveCloudCover, {
          projectId: openedProjectId,
          projectSessionId,
          imageDataUrl: spoofedPngDataUrl,
        }),
      ).rejects.toThrow(/COVER_INVALID/);

      const oversizedBuf = Buffer.concat([makeValidCoverWebp(1280, 720), Buffer.alloc(2 * 1024 * 1024 + 16)]);
      await expect(
        invoke(CLOUD_IPC_CHANNELS.saveCloudCover, {
          projectId: openedProjectId,
          projectSessionId,
          imageDataUrl: `data:image/webp;base64,${oversizedBuf.toString("base64")}`,
        }),
      ).rejects.toThrow(/COVER_INVALID/);
      await expect(invoke(CLOUD_IPC_CHANNELS.saveCloudCover, {
        projectId: openedProjectId,
        projectSessionId,
        imageDataUrl: `data:image/webp;base64,${makeValidCoverWebp(640, 640).toString("base64")}`,
        captureMode: "clean_hudless",
      })).rejects.toThrow(/COVER_INVALID/);

      // Existing cloud-cover.webp still intact after failed attempts
      await expect(lstat(path.join(activeWsDir, ".pressmake", "cloud-cover.webp"))).resolves.toBeTruthy();

      // Saving a valid PNG replaces .webp cleanly and best-effort updates .pressmake/cover.png
      const pngDataUrl = `data:image/png;base64,${makeValidCoverPng(640, 360).toString("base64")}`;
      const savedPng = (await invoke(CLOUD_IPC_CHANNELS.saveCloudCover, {
        projectId: openedProjectId,
        projectSessionId,
        imageDataUrl: pngDataUrl,
        captureMode: "stage_fallback",
      })) as CloudDesktopSaveCoverResult;
      expect(savedPng).toMatchObject({
        ok: true,
        mimeType: "image/png",
        extension: "png",
        width: 640,
        height: 360,
        captureMode: "stage_fallback",
      });
      await expect(lstat(path.join(activeWsDir, ".pressmake", "cloud-cover.png"))).resolves.toBeTruthy();
      await expect(lstat(path.join(activeWsDir, ".pressmake", "cloud-cover.webp"))).rejects.toThrow();
      await expect(lstat(path.join(activeWsDir, ".pressmake", "cover.png"))).resolves.toBeTruthy();

      // 5. fetchRemixBundle + importRemixProject -> pushes progress, authorizes dir, records recent project
      const bundle = (await invoke(CLOUD_IPC_CHANNELS.fetchRemixBundle, {
        releaseId: sourceReleaseId,
      })) as CloudRemixBundleManifest;
      expect(bundle.sourceReleaseId).toBe(sourceReleaseId);
      expect(bundle.omittedPaths).toEqual(["native.wasm"]);

      const importRequest = { remixOpId: "remix-ipc-canceled", releaseId: sourceReleaseId };
      const canceledImport = expect(invoke(CLOUD_IPC_CHANNELS.importRemixProject, importRequest)).rejects.toThrow(/abort|cancel/i);
      const duplicate = expect(invoke(CLOUD_IPC_CHANNELS.importRemixProject, importRequest)).rejects.toThrow(/already in progress/i);
      await expect(invoke(CLOUD_IPC_CHANNELS.cancelRemixImport, { remixOpId: importRequest.remixOpId }))
        .resolves.toEqual({ canceled: true });
      await Promise.all([canceledImport, duplicate]);

      const imported = (await invoke(CLOUD_IPC_CHANNELS.importRemixProject, {
        remixOpId: "remix-ipc-op-1",
        releaseId: sourceReleaseId,
        projectName: "Neon Harbor Remix",
      })) as CloudDesktopImportRemixProjectResult;
      expect(imported.ok).toBe(true);
      expect(imported.projectName).toBe("Neon Harbor Remix");
      expect(imported.importedFiles).toBe(2);
      expect(imported.skippedPaths).toEqual(["native.wasm"]);
      expect(imported.attribution.remixedFromReleaseId).toBe(sourceReleaseId);
      expect(remixProgressEvents.some((e) => e.stage === "downloading_files")).toBe(true);
      expect(remixProgressEvents[remixProgressEvents.length - 1]?.stage).toBe("done");

      // Recent projects store recorded the newly imported project
      const recentRaw = JSON.parse(await readFile(recentProjectsFile, "utf8")) as {
        entries: Array<{ workspaceDir: string; projectId: string }>;
      };
      expect(recentRaw.entries.some((e) => e.projectId === imported.projectId)).toBe(true);

      // 6. Open imported project (already authorized!) and publish WITHOUT specifying remixedFromReleaseId -> auto-carried from .pressmake/remix-attribution.json!
      await invoke(IPC_CHANNELS.openProject, { projectDir: imported.workspaceDir });

      const pubRes = (await invoke(CLOUD_IPC_CHANNELS.publishRevision, {
        publishOpId: "op-phase2-publish-uuid-00001",
        projectId: imported.projectId,
        projectSessionId,
        revision: 1,
        title: "Neon Harbor Remix",
        description: "My remix",
        tags: ["remix"],
        visibility: "public",
        includeCover: false,
        projectSlug: "neon-harbor-remix",
        expectedLatestReleaseId: "relprev012345678",
        allowRemix: true,
      })) as CloudDesktopPublishResult;

      expect(pubRes.ok).toBe(true);
      expect(pubRes.projectUrl).toBe(`${portalOrigin}/p/neon-harbor-remix`);
      expect(pubRes.projectQrSvg).toContain("<svg");
      expect(capturedPublishMetadata).toMatchObject({
        projectSlug: "neon-harbor-remix",
        expectedLatestReleaseId: "relprev012345678",
        idempotencyKey: "op-phase2-publish-uuid-00001",
        allowRemix: true,
        remixedFromReleaseId: sourceReleaseId,
      });

      const receipts = (await invoke(CLOUD_IPC_CHANNELS.listLocalReceipts, {
        projectId: imported.projectId,
        projectSessionId,
      })) as CloudLocalReleaseReceipt[];
      expect(receipts[0]).toMatchObject({
        releaseId: newReleaseId,
        projectSlug: "neon-harbor-remix",
        projectUrl: `${portalOrigin}/p/neon-harbor-remix`,
        previousReleaseId: "relprev012345678",
        allowRemix: true,
        remixedFromReleaseId: sourceReleaseId,
        remixedFromTitle: "Neon Harbor",
        remixedFromAuthorHandle: "harbormaker",
      });

      // 7. updateRelease supports toggling allowRemix alone and syncs local receipt
      const updatedRel = (await invoke(CLOUD_IPC_CHANNELS.updateRelease, {
        releaseId: newReleaseId,
        projectId: imported.projectId,
        projectSessionId,
        patch: { allowRemix: false },
      })) as CloudPublishedRelease;
      expect(updatedRel.allowRemix).toBe(false);
      expect(capturedPatch).toEqual({ allowRemix: false });

      const receiptsAfterToggle = (await invoke(CLOUD_IPC_CHANNELS.listLocalReceipts, {
        projectId: imported.projectId,
        projectSessionId,
      })) as CloudLocalReleaseReceipt[];
      expect(receiptsAfterToggle[0]?.allowRemix).toBe(false);
    } finally {
      controller.dispose();
    }
  });

  it("binds Desktop IPC QR SVGs strictly as validated (canonicalUrl, qrSvg) pairs and never falls back /p/ to /g/", () => {
    const playUrl = "https://play.bigsmart.cc/g/rel0123456789ab";
    const projectUrl = "https://play.bigsmart.cc/p/my-slug";

    const okRes = buildValidatedCloudQrFields({ playUrl, projectUrl });
    expect(okRes.warnings).toEqual([]);
    expect(okRes.playQr?.canonicalUrl).toBe(playUrl);
    expect(okRes.projectQr?.canonicalUrl).toBe(projectUrl);
    expect(okRes.playQr?.qrSvg).toContain("<svg");
    expect(okRes.projectQr?.qrSvg).toContain("<svg");
    expect(okRes.projectQr?.qrSvg).not.toBe(okRes.playQr?.qrSvg);

    // If stable project QR generation fails, projectQr MUST stay undefined (NEVER reuse playQr!)
    const failedStable = buildValidatedCloudQrFields({
      playUrl,
      projectUrl,
      renderQrSvg: (url) => {
        if (url.includes("/p/")) throw new Error("stable QR failed");
        return '<svg xmlns="http://www.w3.org/2000/svg"><rect width="1" height="1"/></svg>';
      },
    });
    expect(failedStable.playQr?.canonicalUrl).toBe(playUrl);
    expect(failedStable.projectQr).toBeUndefined();
    expect(failedStable.warnings.some((w) => w.includes("stable project QR"))).toBe(true);

    // If a buggy renderer returns the exact same SVG for distinct /p/ and /g/ URLs, reject projectQr!
    const sameSvg = '<svg xmlns="http://www.w3.org/2000/svg"><rect width="4" height="4"/></svg>';
    const collided = buildValidatedCloudQrFields({
      playUrl,
      projectUrl,
      renderQrSvg: () => sameSvg,
    });
    expect(collided.playQr?.qrSvg).toBe(sameSvg);
    expect(collided.projectQr).toBeUndefined();
    expect(collided.warnings.some((w) => w.includes("validation failed"))).toBe(true);
  });

  it("enforces expectedArtifactDigestHex fail-closed before Cloud upload while remaining backward-compatible when omitted", async () => {
    const root = await makeTempDir("pm-cloud-digest-lock-proj-");
    const filesDir = await makeTempDir("pm-cloud-digest-lock-files-");
    getAppPathMock.mockReturnValue(root);

    const htmlBuf = Buffer.from("<!doctype html><html><body>digest-lock</body></html>");
    await writeFile(path.join(filesDir, "index.html"), htmlBuf);

    const verifiedDigestHex = "a".repeat(64);
    const mismatchedDigestHex = "a".repeat(63) + "b";
    const projectSessionId = "33333333-3333-4333-8333-333333333333";
    const accessToken = "pm_digest_lock_token_abcdef1234567890";

    let stagingUploads = 0;
    let sessionCreates = 0;
    const portal = await startMockCloudPortal({
      accessToken,
      onPublishSessionCreate: () => { sessionCreates += 1; },
      onStagingFilePut: async () => {
        stagingUploads += 1;
      },
    });

    const pushedProgress: CloudUploadProgressEvent[] = [];
    const frame = { url: `${WORKBENCH_ORIGIN}/index.html` };
    const sender = Object.assign(new EventEmitter(), {
      mainFrame: frame,
      isDestroyed: () => false,
      send: vi.fn((channel: string, payload: unknown) => {
        if (channel === CLOUD_IPC_CHANNELS.publishProgressPush) {
          pushedProgress.push(payload as CloudUploadProgressEvent);
        }
      }),
    });

    let prepareCalls = 0;
    let preparedRevision = 2;
    let pausePreparation: () => Promise<void> = async () => {};
    const workerCall = vi.fn(async (method: string) => {
      if (method === "openProject") {
        return {
          project: { projectId: "proj-digest", name: "Digest Quest", engineId: "phaser-2d", skeletonId: "cozy-garden", createdAt: "2026-12-01" },
          projectSessionId,
          workspaceDir: root,
          pointers: { previewRev: 2, publishedRev: null },
          revisions: [],
          bootstrapState: "ready",
        };
      }
      if (method === "prepareSealedArtifactForCloudPublish") {
        prepareCalls += 1;
        await pausePreparation();
        const prepared: PrepareSealedArtifactForCloudPublishResult = {
          revision: preparedRevision,
          projectId: "proj-digest",
          projectName: "Digest Quest",
          workspaceDir: root,
          engineId: "phaser-2d",
          servingProfile: "standard-static",
          sourceRev: "c".repeat(64),
          entry: "index.html",
          artifactDigestHex: verifiedDigestHex,
          artifactDigestLabel: "a".repeat(16),
          filesDir,
          totalBytes: htmlBuf.byteLength,
          files: [
            { path: "index.html", bytes: htmlBuf.byteLength, sha256Hex: sha256(htmlBuf), contentType: "text/html; charset=utf-8" },
          ],
        };
        return prepared;
      }
      if (method === "markRevisionPublished") {
        return {
          project: { projectId: "proj-digest", name: "Digest Quest", engineId: "phaser-2d", skeletonId: "cozy-garden", createdAt: "2026-12-01" },
          projectSessionId,
          workspaceDir: root,
          pointers: { previewRev: 2, publishedRev: 2 },
          revisions: [],
          bootstrapState: "ready",
        };
      }
      throw new Error(`Unexpected worker RPC method: ${method}`);
    });

    const controller = registerDesktopIpc({
      mainWindow: { isDestroyed: () => false, webContents: sender } as unknown as BrowserWindow,
      worker: { call: workerCall, onEvent: () => () => {} } as unknown as StudioWorkerBridge,
      secretStore: new InMemorySecretStore(),
      cloudSecretStore: new InMemorySecretStore(),
      cloudEnv: { PRESSMAKE_CLOUD_PORTAL_ORIGIN: portal.origin },
      cloudOpenExternal: openExternalMock,
      isPackaged: false,
      managedProjectsRoot: root,
    });

    const invoke = (channel: string, args?: unknown) =>
      handlers.get(channel)!({ sender, senderFrame: frame }, args);

    try {
      await controller.authorizeProjectDir(root);
      await invoke(IPC_CHANNELS.openProject, { projectDir: root });
      const begun = (await invoke(CLOUD_IPC_CHANNELS.beginBrowserLogin, {
        provider: "github",
      })) as { state: string; authorizeUrl: string };
      const challenge = new URL(begun.authorizeUrl).searchParams.get("code_challenge")!;
      await invoke(CLOUD_IPC_CHANNELS.completeDesktopLogin, {
        code: portal.issueDesktopCode(challenge),
        state: begun.state,
      });

      // 1) Malformed expectedArtifactDigestHex rejected at Zod boundary (0 worker, 0 upload)
      await expect(
        invoke(CLOUD_IPC_CHANNELS.publishRevision, {
          publishOpId: "op-digest-invalid",
          projectId: "proj-digest",
          projectSessionId,
          revision: 2,
          expectedArtifactDigestHex: "not-a-sha256",
          title: "Digest Quest",
          visibility: "unlisted",
        }),
      ).rejects.toThrow(/64-character SHA-256/i);
      expect(prepareCalls).toBe(0);
      expect(stagingUploads).toBe(0);

      // 2) Mismatched expectedArtifactDigestHex fails closed BEFORE any Cloud upload (0 uploads)
      await expect(
        invoke(CLOUD_IPC_CHANNELS.publishRevision, {
          publishOpId: "op-digest-mismatch",
          projectId: "proj-digest",
          projectSessionId,
          revision: 2,
          expectedArtifactDigestHex: mismatchedDigestHex,
          title: "Digest Quest",
          visibility: "unlisted",
          includeCover: false,
        }),
      ).rejects.toThrow(/ARTIFACT_DIGEST_MISMATCH/i);
      expect(prepareCalls).toBe(1);
      expect(stagingUploads).toBe(0);
      expect(sessionCreates).toBe(0);
      expect(pushedProgress.at(-1)?.stage).toBe("error");

      preparedRevision = 3;
      await expect(invoke(CLOUD_IPC_CHANNELS.publishRevision, {
        publishOpId: "op-digest-wrong-revision",
        projectId: "proj-digest",
        projectSessionId,
        revision: 2,
        expectedArtifactDigestHex: verifiedDigestHex,
        title: "Digest Quest",
        visibility: "unlisted",
      })).rejects.toThrow(/ARTIFACT_DIGEST_MISMATCH/i);
      expect(sessionCreates).toBe(0);
      preparedRevision = 2;

      // 3) Matching expectedArtifactDigestHex (even uppercase) passes and writes normalized receipt
      const matchedRes = (await invoke(CLOUD_IPC_CHANNELS.publishRevision, {
        publishOpId: "op-digest-matched-01",
        projectId: "proj-digest",
        projectSessionId,
        revision: 2,
        expectedArtifactDigestHex: verifiedDigestHex.toUpperCase(),
        title: "Digest Quest",
        visibility: "unlisted",
        includeCover: false,
      })) as { ok: true; receipt: CloudLocalReleaseReceipt; release: CloudPublishedRelease };
      expect(matchedRes.ok).toBe(true);
      expect(matchedRes.receipt.artifactDigestHex).toBe(verifiedDigestHex);
      expect(stagingUploads).toBe(1);

      // 4) Omitting expectedArtifactDigestHex stays backward-compatible for legacy callers
      const legacyRes = (await invoke(CLOUD_IPC_CHANNELS.publishRevision, {
        publishOpId: "op-digest-legacy-02",
        projectId: "proj-digest",
        projectSessionId,
        revision: 2,
        expectedLatestReleaseId: matchedRes.release.releaseId,
        title: "Digest Quest Legacy",
        visibility: "unlisted",
        includeCover: false,
      })) as { ok: true; receipt: CloudLocalReleaseReceipt };
      expect(legacyRes.ok).toBe(true);
      expect(legacyRes.receipt.artifactDigestHex).toBe(verifiedDigestHex);
      expect(stagingUploads).toBe(2);

      // A cached author token cannot start a Cloud session after logout during Host preflight.
      let enterPreparation!: () => void;
      let finishPreparation!: () => void;
      const preparing = new Promise<void>((resolve) => { enterPreparation = resolve; });
      const resume = new Promise<void>((resolve) => { finishPreparation = resolve; });
      pausePreparation = () => {
        enterPreparation();
        return resume;
      };
      const signedOutPublish = invoke(CLOUD_IPC_CHANNELS.publishRevision, {
        publishOpId: "op-digest-signed-out",
        projectId: "proj-digest",
        projectSessionId,
        expectedCloudAuthorId: SAMPLE_USER.id,
        revision: 2,
        expectedArtifactDigestHex: verifiedDigestHex,
        title: "Digest Quest",
        visibility: "unlisted",
      });
      const rejected = expect(signedOutPublish).rejects.toThrow(/UNAUTHORIZED/);
      await preparing;
      try {
        await invoke(CLOUD_IPC_CHANNELS.logout);
      } finally {
        finishPreparation();
      }
      await rejected;
      expect(sessionCreates).toBe(2);
      expect(stagingUploads).toBe(2);
    } finally {
      controller.dispose();
    }
  });

  it("coalesces parallel secret reads, caches verified auth status within TTL, skips unchanged writes, and invalidates on logout/publish", async () => {
    const accessToken = "pm_cache_perf_bearer_token_1234567890ab";
    let authMeCount = 0;
    const authMeGate = Promise.withResolvers<void>();
    let holdAuthMe = true;

    const fetchImpl = vi.fn(async (input: Parameters<typeof fetch>[0]) => {
      const urlStr = String(input);
      if (urlStr.endsWith(CLOUD_API_ROUTES.authMe)) {
        authMeCount += 1;
        if (holdAuthMe) {
          await authMeGate.promise;
        }
        return Response.json(
          cloudOk({
            authenticated: true as const,
            user: SAMPLE_USER,
            quotas: SAMPLE_QUOTAS,
            expiresAt: "2027-12-06T00:00:00.000Z",
          }),
        );
      }
      if (urlStr.endsWith(CLOUD_API_ROUTES.authLogout)) {
        return Response.json(cloudOk({ loggedOut: true as const }));
      }
      return Response.json(cloudFail("INVALID_REQUEST", "Unexpected route"), { status: 404 });
    });

    const baseStore = new InMemorySecretStore();
    await baseStore.setSecret(
      "pressmake-cloud-session",
      JSON.stringify({
        schemaVersion: 1,
        portalOrigin: "https://play.bigsmart.cc",
        accessToken,
        expiresAt: "2027-12-06T00:00:00.000Z",
        user: SAMPLE_USER,
        quotas: SAMPLE_QUOTAS,
        updatedAt: "2026-12-06T12:00:00.000Z",
      }),
    );

    const getSecretSpy = vi.spyOn(baseStore, "getSecret");
    const setSecretSpy = vi.spyOn(baseStore, "setSecret");

    const manager = new CloudAuthManager({
      secretStore: baseStore,
      env: { PRESSMAKE_CLOUD_PORTAL_ORIGIN: "https://play.bigsmart.cc" },
      fetchImpl,
      bindLoopback: false,
      authStatusCacheTtlMs: 30_000,
    });

    try {
      // 1. Concurrent getAuthStatus + getAuthStatus + getActiveCredentials coalesce into 1 secret read + 1 /auth/me call
      const pAuth1 = manager.getAuthStatus();
      const pAuth2 = manager.getAuthStatus();
      const pCreds = manager.getActiveCredentials();
      const creds = await pCreds;
      expect(creds?.accessToken).toBe(accessToken);
      expect(getSecretSpy).toHaveBeenCalledTimes(1);

      holdAuthMe = false;
      authMeGate.resolve();
      const [status1, status2] = await Promise.all([pAuth1, pAuth2]);
      expect(status1.signedIn).toBe(true);
      expect(status2.signedIn).toBe(true);
      expect(authMeCount).toBe(1);
      // Unchanged user/quotas/expiresAt MUST NOT trigger redundant Keychain re-encryption + fsync
      expect(setSecretSpy).toHaveBeenCalledTimes(0);

      // 2. Subsequent getAuthStatus & getActiveCredentials within TTL use memory caches (0 extra secret reads, 0 extra /auth/me)
      const cachedStatus = await manager.getAuthStatus();
      const cachedCreds = await manager.getActiveCredentials();
      expect(cachedStatus.signedIn).toBe(true);
      expect(cachedCreds?.accessToken).toBe(accessToken);
      expect(getSecretSpy).toHaveBeenCalledTimes(1);
      expect(authMeCount).toBe(1);

      // 3. Explicit cache invalidation (e.g. after publish/unpublish) triggers a fresh remote check
      manager.invalidateAuthStatusCache();
      await manager.getAuthStatus();
      expect(authMeCount).toBe(2);
      expect(getSecretSpy).toHaveBeenCalledTimes(1);

      // 4. Logout clears both decrypted session cache and verified status cache immediately
      await manager.logout();
      const afterLogout = await manager.getAuthStatus();
      expect(afterLogout.signedIn).toBe(false);
      expect(await manager.getActiveCredentials()).toBeNull();
    } finally {
      manager.dispose();
    }
  });
});
