import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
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
  cloudFail,
  cloudOk,
  type CloudAccountQuotaSnapshot,
  type CloudLocalReleaseReceipt,
  type CloudPublishedRelease,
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
import { CLOUD_RELEASES_RECEIPTS_FILENAME } from "./cloud-publish-ipc.js";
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
});
