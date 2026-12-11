import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import http, { type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo, Socket } from "node:net";
import { shell } from "electron";
import {
  CLOUD_API_ROUTES,
  escapeHtmlText,
  isValidLoopbackCallbackPort,
  validateDesktopExchangeRequest,
  type CloudAccountQuotaSnapshot,
  type CloudBeginBrowserLoginRequest,
  type CloudBeginBrowserLoginResult,
  type CloudCompleteDesktopLoginRequest,
  type CloudDesktopAuthStatus,
  type CloudUserProfile,
} from "@pressmake/cloud-contract";
import {
  PressMakeCloudApiError,
  exchangeDesktopAuthCode,
  logoutCloudSession,
  redactSecrets,
  resolvePressMakeCloudPortalOrigin,
  verifySession,
  type SecretStore,
} from "@pressmake/studio-host/main";

export const CLOUD_SESSION_STORAGE_FILENAME = "cloud-session.enc.json" as const;
export const CLOUD_SESSION_SECRET_KEY = "pressmake-cloud-session" as const;

const DEFAULT_LOGIN_TTL_MS = 5 * 60_000;
const DEFAULT_AUTH_STATUS_CACHE_TTL_MS = 15_000;
const LOOPBACK_HOST = "127.0.0.1";
const LOOPBACK_CALLBACK_PATH = "/auth/callback";

interface StoredCloudSessionRecord {
  readonly schemaVersion: 1;
  readonly portalOrigin: string;
  readonly accessToken: string;
  readonly expiresAt: string;
  readonly user: CloudUserProfile;
  readonly quotas: CloudAccountQuotaSnapshot;
  readonly updatedAt: string;
}

interface PendingDesktopLogin {
  readonly state: string;
  readonly codeVerifier: string;
  readonly codeChallenge: string;
  readonly portalOrigin: string;
  readonly expiresAtMs: number;
  readonly server: http.Server | null;
  readonly sockets: Set<Socket>;
  readonly timer: NodeJS.Timeout | null;
  inFlightExchange: Promise<CloudDesktopAuthStatus> | null;
}

export interface ActiveCloudCredentials {
  readonly portalOrigin: string;
  readonly accessToken: string;
  readonly user: CloudUserProfile;
  readonly expiresAt: string;
}

export interface CloudAuthManagerOptions {
  readonly secretStore: SecretStore;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly openExternal?: (url: string) => Promise<void>;
  readonly fetchImpl?: typeof fetch;
  readonly loginTtlMs?: number;
  readonly authStatusCacheTtlMs?: number;
  readonly bindLoopback?: boolean;
  readonly onAuthStatusChanged?: (status: CloudDesktopAuthStatus) => void;
}

function constantTimeEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a, "utf8");
  const bufB = Buffer.from(b, "utf8");
  if (bufA.byteLength !== bufB.byteLength) return false;
  return timingSafeEqual(bufA, bufB);
}

function generatePkcePair(): { readonly codeVerifier: string; readonly codeChallenge: string } {
  const codeVerifier = randomBytes(32).toString("base64url");
  const codeChallenge = createHash("sha256").update(codeVerifier, "ascii").digest("base64url");
  return { codeVerifier, codeChallenge };
}

function generateDesktopState(): string {
  return randomBytes(24).toString("base64url");
}

function isIsoExpired(expiresAt: string, nowMs = Date.now()): boolean {
  const parsed = Date.parse(expiresAt);
  return !Number.isFinite(parsed) || parsed <= nowMs;
}

function parseStoredSessionRecord(raw: string): StoredCloudSessionRecord | null {
  try {
    const parsed = JSON.parse(raw) as Partial<StoredCloudSessionRecord> | null;
    if (
      !parsed ||
      typeof parsed !== "object" ||
      parsed.schemaVersion !== 1 ||
      typeof parsed.portalOrigin !== "string" ||
      !parsed.portalOrigin.trim() ||
      typeof parsed.accessToken !== "string" ||
      parsed.accessToken.trim().length < 8 ||
      typeof parsed.expiresAt !== "string" ||
      !parsed.user ||
      typeof parsed.user !== "object" ||
      typeof parsed.user.id !== "string" ||
      !parsed.quotas ||
      typeof parsed.quotas !== "object" ||
      JSON.stringify({ user: parsed.user, quotas: parsed.quotas, expiresAt: parsed.expiresAt }).includes(parsed.accessToken)
    ) {
      return null;
    }
    return {
      schemaVersion: 1,
      portalOrigin: parsed.portalOrigin,
      accessToken: parsed.accessToken,
      expiresAt: parsed.expiresAt,
      user: parsed.user,
      quotas: parsed.quotas,
      updatedAt: typeof parsed.updatedAt === "string" ? parsed.updatedAt : new Date().toISOString(),
    };
  } catch {
    return null;
  }
}

function renderCallbackHtmlPage(params: {
  readonly ok: boolean;
  readonly title: string;
  readonly detail: string;
}): string {
  const safeTitle = escapeHtmlText(params.title);
  const safeDetail = escapeHtmlText(params.detail);
  const accent = params.ok ? "#16a34a" : "#dc2626";
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <title>${safeTitle}</title>
  <style>
    body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; margin: 0; min-height: 100vh; display: grid; place-items: center; background: #0f172a; color: #f8fafc; }
    main { max-width: 440px; padding: 28px 32px; border-radius: 14px; background: #1e293b; border: 1px solid #334155; box-shadow: 0 18px 40px rgba(0,0,0,0.35); }
    h1 { margin: 0 0 10px; font-size: 20px; color: ${accent}; }
    p { margin: 0; font-size: 14px; line-height: 1.6; color: #cbd5e1; }
  </style>
</head>
<body>
  <main>
    <h1>${safeTitle}</h1>
    <p>${safeDetail}</p>
  </main>
</body>
</html>`;
}

function sendCallbackHtml(
  res: ServerResponse,
  status: number,
  html: string,
  onFinished?: () => void,
): void {
  const body = Buffer.from(html, "utf8");
  res.writeHead(status, {
    "content-type": "text/html; charset=utf-8",
    "content-length": String(body.byteLength),
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
    "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'",
    "referrer-policy": "no-referrer",
    connection: "close",
  });
  res.end(body, onFinished);
}

function sendCallbackPlain(res: ServerResponse, status: number, text: string): void {
  const body = Buffer.from(text, "utf8");
  res.writeHead(status, {
    "content-type": "text/plain; charset=utf-8",
    "content-length": String(body.byteLength),
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
    connection: "close",
  });
  res.end(body);
}

/**
 * Main-process-only PressMake Cloud PKCE S256 browser authentication manager.
 *
 * Security invariants:
 * - Zero embedded OAuth/email/Turnstile/Cloudflare secrets in the open-source desktop app.
 * - Stores Desktop Bearer session ONLY in an isolated OS-encrypted file (`cloud-session.enc.json`),
 *   strictly separated from `credentials.enc.json` (AI / BYOK keys).
 * - Never returns the raw Bearer token to Renderer IPC callers.
 * - Exposes `getActiveTokenForRedaction()` so diagnostics/logs always scrub the active token.
 */
export class CloudAuthManager {
  private readonly secretStore: SecretStore;
  private readonly env: Readonly<Record<string, string | undefined>>;
  private readonly openExternal: (url: string) => Promise<void>;
  private readonly fetchImpl?: typeof fetch;
  private readonly loginTtlMs: number;
  private readonly authStatusCacheTtlMs: number;
  private readonly bindLoopback: boolean;
  private readonly onAuthStatusChanged?: (status: CloudDesktopAuthStatus) => void;

  private pendingLogin: PendingDesktopLogin | null = null;
  private cachedAccessToken: string | null = null;
  private cachedSession: StoredCloudSessionRecord | null = null;
  private inFlightSessionRead: {
    readonly version: number;
    readonly promise: Promise<StoredCloudSessionRecord | null>;
  } | null = null;
  private verifiedStatusCache: {
    readonly status: CloudDesktopAuthStatus;
    readonly portalOrigin: string;
    readonly accessToken: string;
    readonly sessionVersion: number;
    readonly verifiedAtMs: number;
  } | null = null;
  private inFlightAuthStatus: {
    readonly sessionVersion: number;
    readonly portalOrigin: string;
    readonly promise: Promise<CloudDesktopAuthStatus>;
  } | null = null;
  private explicitPortalOrigin: string | null = null;

  constructor(options: CloudAuthManagerOptions) {
    this.secretStore = options.secretStore;
    this.env = options.env ?? process.env;
    this.openExternal = options.openExternal ?? ((url) => shell.openExternal(url));
    if (options.fetchImpl) {
      this.fetchImpl = options.fetchImpl;
    }
    this.loginTtlMs = Math.max(5_000, options.loginTtlMs ?? DEFAULT_LOGIN_TTL_MS);
    this.authStatusCacheTtlMs = Math.max(
      0,
      options.authStatusCacheTtlMs ?? DEFAULT_AUTH_STATUS_CACHE_TTL_MS,
    );
    this.bindLoopback = options.bindLoopback !== false;
    if (options.onAuthStatusChanged) {
      this.onAuthStatusChanged = options.onAuthStatusChanged;
    }
  }

  invalidateAuthStatusCache(): void {
    this.verifiedStatusCache = null;
    this.inFlightAuthStatus = null;
  }

  getConfiguredPortalOrigin(override?: string): string {
    const effectiveOverride = override ?? this.explicitPortalOrigin ?? undefined;
    return resolvePressMakeCloudPortalOrigin({
      ...(effectiveOverride ? { portalOrigin: effectiveOverride } : {}),
      env: this.env,
    }).portalOrigin;
  }

  private async readStoredSession(requireReadable = false): Promise<StoredCloudSessionRecord | null> {
    if (!requireReadable && this.cachedSession !== null) {
      return this.cachedSession;
    }
    if (
      !requireReadable &&
      this.inFlightSessionRead !== null &&
      this.inFlightSessionRead.version === this.sessionVersion
    ) {
      return this.inFlightSessionRead.promise;
    }

    const startVersion = this.sessionVersion;
    const runRead = async (): Promise<StoredCloudSessionRecord | null> => {
      try {
        const available = await this.secretStore.isEncryptionAvailable();
        if (!available) {
          if (requireReadable) throw new Error("Cloud secure storage unavailable");
          return null;
        }
        const raw = await this.secretStore.getSecret(CLOUD_SESSION_SECRET_KEY);
        if (!raw) return null;
        const parsed = parseStoredSessionRecord(raw);
        if (!parsed) {
          if (requireReadable) throw new Error("Stored cloud session is unreadable");
          return null;
        }
        this.cachedAccessToken = parsed.accessToken;
        if (this.sessionVersion === startVersion) {
          this.cachedSession = parsed;
        }
        return parsed;
      } catch (error) {
        if (requireReadable) throw error;
        return null;
      }
    };

    if (requireReadable) {
      return runRead();
    }

    const promise = runRead().finally(() => {
      if (this.inFlightSessionRead?.promise === promise) {
        this.inFlightSessionRead = null;
      }
    });
    this.inFlightSessionRead = { version: startVersion, promise };
    return promise;
  }

  private sessionWrite: Promise<unknown> = Promise.resolve();
  private loginGeneration = 0;
  private sessionVersion = 0;

  private queueSessionWrite<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.sessionWrite.then(operation);
    this.sessionWrite = result.catch(() => {});
    return result;
  }

  private async saveStoredSession(record: StoredCloudSessionRecord, isCurrent: () => boolean, replace = true): Promise<boolean> {
    return this.queueSessionWrite(async () => {
      if (!isCurrent()) return false;
      if (replace) {
        this.sessionVersion += 1;
        this.verifiedStatusCache = null;
        this.inFlightAuthStatus = null;
        this.inFlightSessionRead = null;
      }
      await this.secretStore.setSecret(CLOUD_SESSION_SECRET_KEY, JSON.stringify(record));
      this.cachedAccessToken = record.accessToken;
      this.cachedSession = record;
      return true;
    });
  }

  private async clearStoredSession(version: number): Promise<void> {
    await this.queueSessionWrite(async () => {
      if (this.sessionVersion !== version) return;
      this.sessionVersion += 1;
      this.cachedSession = null;
      this.verifiedStatusCache = null;
      this.inFlightAuthStatus = null;
      this.inFlightSessionRead = null;
      await this.secretStore.deleteSecret(CLOUD_SESSION_SECRET_KEY);
    });
  }

  private closeLoopbackServer(active: PendingDesktopLogin): void {
    if (active.server) {
      try {
        active.server.close();
        active.server.closeAllConnections?.();
      } catch {
        // ignore close errors
      }
      for (const socket of active.sockets) {
        try {
          socket.destroy();
        } catch {
          // ignore socket destroy errors
        }
      }
      active.sockets.clear();
    }
  }

  private teardownPendingLogin(
    target?: PendingDesktopLogin | null,
    opts?: { readonly deferServerClose?: boolean },
  ): void {
    const active = target ?? this.pendingLogin;
    if (!active) return;
    if (this.pendingLogin === active) {
      this.pendingLogin = null;
    }
    if (active.timer) {
      clearTimeout(active.timer);
    }
    if (!opts?.deferServerClose) {
      this.closeLoopbackServer(active);
    }
  }

  private async startEphemeralLoopbackServer(
    onRequest: (req: IncomingMessage, res: ServerResponse) => void,
  ): Promise<{ readonly server: http.Server; readonly port: number; readonly sockets: Set<Socket> } | null> {
    if (!this.bindLoopback) return null;
    const sockets = new Set<Socket>();
    const server = http.createServer(onRequest);
    server.on("connection", (socket) => {
      sockets.add(socket);
      socket.once("close", () => sockets.delete(socket));
    });

    try {
      await new Promise<void>((resolve, reject) => {
        const onError = (err: Error) => {
          server.removeListener("listening", onListening);
          reject(err);
        };
        const onListening = () => {
          server.removeListener("error", onError);
          resolve();
        };
        server.once("error", onError);
        server.once("listening", onListening);
        server.listen(0, LOOPBACK_HOST);
      });
      const address = server.address() as AddressInfo | null;
      if (!address || !isValidLoopbackCallbackPort(address.port)) {
        server.close();
        return null;
      }
      return { server, port: address.port, sockets };
    } catch {
      try {
        server.close();
      } catch {
        // ignore
      }
      return null;
    }
  }

  async beginBrowserLogin(
    req: CloudBeginBrowserLoginRequest,
  ): Promise<CloudBeginBrowserLoginResult> {
    if (req.provider !== "github" && req.provider !== "email") {
      throw new Error(`Unsupported cloud auth provider: ${String(req.provider)}`);
    }

    const portalOrigin = this.getConfiguredPortalOrigin(req.portalOrigin);
    if (req.portalOrigin?.trim()) {
      this.explicitPortalOrigin = portalOrigin;
    }
    // Replace any previous pending browser login attempt cleanly.
    this.teardownPendingLogin();
    const generation = ++this.loginGeneration;

    const { codeVerifier, codeChallenge } = generatePkcePair();
    const state = generateDesktopState();
    const expiresAtMs = Date.now() + this.loginTtlMs;
    const expiresAt = new Date(expiresAtMs).toISOString();

    let createdPending: PendingDesktopLogin | null = null;
    const loopback = await this.startEphemeralLoopbackServer((incomingReq, res) => {
      void this.handleLoopbackCallback(incomingReq, res, createdPending);
    });

    const timer = setTimeout(() => {
      this.teardownPendingLogin(createdPending);
    }, this.loginTtlMs);
    timer.unref();

    createdPending = {
      state,
      codeVerifier,
      codeChallenge,
      portalOrigin,
      expiresAtMs,
      server: loopback?.server ?? null,
      sockets: loopback?.sockets ?? new Set<Socket>(),
      timer,
      inFlightExchange: null,
    };
    if (generation !== this.loginGeneration) {
      this.teardownPendingLogin(createdPending);
      throw new Error("PressMake Cloud sign-in was superseded");
    }
    this.pendingLogin = createdPending;

    const authUrl = new URL(CLOUD_API_ROUTES.portalDesktopAuth, portalOrigin);
    authUrl.searchParams.set("provider", req.provider);
    authUrl.searchParams.set("state", state);
    authUrl.searchParams.set("code_challenge", codeChallenge);
    authUrl.searchParams.set("code_challenge_method", "S256");
    if (loopback) {
      authUrl.searchParams.set("callback_port", String(loopback.port));
    }

    try {
      await this.openExternal(authUrl.toString());
    } catch (err) {
      this.teardownPendingLogin(createdPending);
      const msg = err instanceof Error ? err.message : String(err);
      throw new Error(
        `Failed to open system browser for PressMake Cloud login: ${redactSecrets(msg, [codeVerifier])}`,
      );
    }

    return {
      state,
      authorizeUrl: authUrl.toString(),
      loopbackListening: loopback !== null,
      expiresAt,
    };
  }

  private async handleLoopbackCallback(
    req: IncomingMessage,
    res: ServerResponse,
    pending: PendingDesktopLogin | null,
  ): Promise<void> {
    if (!pending || this.pendingLogin !== pending) {
      sendCallbackPlain(res, 410, "Login session is no longer active");
      return;
    }
    if (req.method !== "GET") {
      sendCallbackPlain(res, 405, "Method Not Allowed");
      return;
    }

    let parsedUrl: URL;
    try {
      parsedUrl = new URL(req.url ?? "/", `http://${LOOPBACK_HOST}`);
    } catch {
      sendCallbackPlain(res, 400, "Invalid callback URL");
      return;
    }

    if (parsedUrl.pathname !== LOOPBACK_CALLBACK_PATH) {
      sendCallbackPlain(res, 404, "Not Found");
      return;
    }

    const address = pending.server?.address() as AddressInfo | null | undefined;
    if (req.headers.host !== `${LOOPBACK_HOST}:${address?.port}` || !req.url?.startsWith(`${LOOPBACK_CALLBACK_PATH}?`)) {
      sendCallbackPlain(res, 400, "Invalid callback authority");
      return;
    }

    const cbState = parsedUrl.searchParams.get("state")?.trim() || parsedUrl.searchParams.get("desktopState")?.trim() || "";
    if (!cbState || !constantTimeEqual(cbState, pending.state)) {
      sendCallbackPlain(res, 400, "Invalid sign-in callback state");
      return;
    }

    const cbError = parsedUrl.searchParams.get("error")?.trim();
    if (cbError) {
      const detail =
        parsedUrl.searchParams.get("error_description")?.trim() ||
        "Authentication was declined or failed in the browser.";
      sendCallbackHtml(
        res,
        400,
        renderCallbackHtmlPage({
          ok: false,
          title: "PressMake Cloud Sign-In Failed",
          detail,
        }),
        () => this.closeLoopbackServer(pending),
      );
      this.teardownPendingLogin(pending, { deferServerClose: true });
      return;
    }

    const code =
      parsedUrl.searchParams.get("code")?.trim() ||
      parsedUrl.searchParams.get("desktopAuthCode")?.trim() ||
      "";
    if (!code) {
      sendCallbackHtml(
        res,
        400,
        renderCallbackHtmlPage({
          ok: false,
          title: "Invalid Sign-In Callback",
          detail: "The callback state or authorization code did not match this desktop login session.",
        }),
      );
      return;
    }

    try {
      await this.completeDesktopLoginInternal({ code, state: cbState }, { deferServerClose: true });
      sendCallbackHtml(
        res,
        200,
        renderCallbackHtmlPage({
          ok: true,
          title: "Signed in to PressMake Cloud",
          detail: "登录成功，请返回 Press Make 桌面应用继续发布作品。You can safely close this tab.",
        }),
        () => this.closeLoopbackServer(pending),
      );
    } catch (err) {
      const safeMsg = redactSecrets(err instanceof Error ? err.message : String(err), [
        code,
        pending.codeVerifier,
        this.cachedAccessToken ?? undefined,
      ]);
      const shouldClose = this.pendingLogin !== pending;
      sendCallbackHtml(
        res,
        400,
        renderCallbackHtmlPage({
          ok: false,
          title: "Could Not Complete Desktop Sign-In",
          detail: safeMsg,
        }),
        shouldClose ? () => this.closeLoopbackServer(pending) : undefined,
      );
    }
  }

  async completeDesktopLogin(
    req: CloudCompleteDesktopLoginRequest,
  ): Promise<CloudDesktopAuthStatus> {
    return this.completeDesktopLoginInternal(req, { deferServerClose: false });
  }

  private async completeDesktopLoginInternal(
    req: CloudCompleteDesktopLoginRequest,
    opts: { readonly deferServerClose: boolean },
  ): Promise<CloudDesktopAuthStatus> {
    const pending = this.pendingLogin;
    if (!pending) {
      throw new Error("No active PressMake Cloud login session. Start browser sign-in again.");
    }
    if (Date.now() > pending.expiresAtMs) {
      this.teardownPendingLogin(pending);
      throw new Error("PressMake Cloud login session expired. Start browser sign-in again.");
    }
    if (!req.state || !constantTimeEqual(req.state.trim(), pending.state)) {
      throw new Error("PressMake Cloud login state mismatch. Please start sign-in again.");
    }

    const code = req.code.trim();
    const localValidation = validateDesktopExchangeRequest({
      code,
      codeVerifier: pending.codeVerifier,
    });
    if (!localValidation.ok) {
      throw new PressMakeCloudApiError(
        localValidation.error.code,
        localValidation.error.message,
        { secretsToRedact: [code, pending.codeVerifier] },
      );
    }

    if (pending.inFlightExchange) {
      return pending.inFlightExchange;
    }

    const runExchange = (async (): Promise<CloudDesktopAuthStatus> => {
      try {
        const exchanged = await exchangeDesktopAuthCode({
          portalOrigin: pending.portalOrigin,
          code: localValidation.value.code,
          codeVerifier: localValidation.value.codeVerifier,
          ...(this.fetchImpl ? { fetchImpl: this.fetchImpl } : {}),
        });

        const record: StoredCloudSessionRecord = {
          schemaVersion: 1,
          portalOrigin: pending.portalOrigin,
          accessToken: exchanged.accessToken,
          expiresAt: exchanged.expiresAt,
          user: exchanged.user,
          quotas: exchanged.quotas,
          updatedAt: new Date().toISOString(),
        };
        const saved = await this.saveStoredSession(record, () => this.pendingLogin === pending);
        if (!saved || this.pendingLogin !== pending) {
          await logoutCloudSession({
            portalOrigin: record.portalOrigin,
            accessToken: record.accessToken,
            ...(this.fetchImpl ? { fetchImpl: this.fetchImpl } : {}),
          }).catch(() => {});
          throw new Error("PressMake Cloud sign-in was superseded");
        }
        this.teardownPendingLogin(pending, { deferServerClose: opts.deferServerClose });

        const status: CloudDesktopAuthStatus = {
          signedIn: true,
          portalOrigin: record.portalOrigin,
          user: record.user,
          quotas: record.quotas,
          expiresAt: record.expiresAt,
        };
        if (this.authStatusCacheTtlMs > 0) {
          this.verifiedStatusCache = {
            status,
            portalOrigin: record.portalOrigin,
            accessToken: record.accessToken,
            sessionVersion: this.sessionVersion,
            verifiedAtMs: Date.now(),
          };
        }
        this.onAuthStatusChanged?.(status);
        return status;
      } catch (err) {
        if (
          err instanceof PressMakeCloudApiError &&
          (err.code === "AUTH_CODE_CONSUMED" || err.code === "AUTH_CODE_EXPIRED")
        ) {
          this.teardownPendingLogin(pending, { deferServerClose: opts.deferServerClose });
        }
        throw err;
      } finally {
        pending.inFlightExchange = null;
      }
    })();

    pending.inFlightExchange = runExchange;
    return runExchange;
  }

  async getAuthStatus(opts?: {
    readonly verifyRemote?: boolean;
    readonly forceRemote?: boolean;
  }): Promise<CloudDesktopAuthStatus> {
    await this.sessionWrite;
    const version = this.sessionVersion;
    const activePortalOrigin = this.getConfiguredPortalOrigin();
    const signedOut: CloudDesktopAuthStatus = {
      signedIn: false,
      portalOrigin: activePortalOrigin,
      user: null,
      quotas: null,
      expiresAt: null,
    };

    if (
      !opts?.forceRemote &&
      this.authStatusCacheTtlMs > 0 &&
      this.verifiedStatusCache !== null &&
      this.verifiedStatusCache.sessionVersion === version &&
      this.verifiedStatusCache.portalOrigin === activePortalOrigin &&
      this.cachedSession?.accessToken === this.verifiedStatusCache.accessToken &&
      Date.now() - this.verifiedStatusCache.verifiedAtMs < this.authStatusCacheTtlMs &&
      this.verifiedStatusCache.status.expiresAt !== null &&
      !isIsoExpired(this.verifiedStatusCache.status.expiresAt)
    ) {
      return this.verifiedStatusCache.status;
    }

    if (
      opts?.verifyRemote !== false &&
      !opts?.forceRemote &&
      this.inFlightAuthStatus !== null &&
      this.inFlightAuthStatus.sessionVersion === version &&
      this.inFlightAuthStatus.portalOrigin === activePortalOrigin
    ) {
      return this.inFlightAuthStatus.promise;
    }

    const resolveStatus = async (): Promise<CloudDesktopAuthStatus> => {
      const stored = await this.readStoredSession();
      if (!stored) {
        return signedOut;
      }
      if (stored.portalOrigin !== activePortalOrigin) {
        return signedOut;
      }
      if (isIsoExpired(stored.expiresAt)) {
        await this.clearStoredSession(version);
        return signedOut;
      }

      if (opts?.verifyRemote === false) {
        return {
          signedIn: true,
          portalOrigin: stored.portalOrigin,
          user: stored.user,
          quotas: stored.quotas,
          expiresAt: stored.expiresAt,
        };
      }

      try {
        const me = await verifySession({
          portalOrigin: stored.portalOrigin,
          accessToken: stored.accessToken,
          ...(this.fetchImpl ? { fetchImpl: this.fetchImpl } : {}),
        });
        if (version !== this.sessionVersion) return this.getAuthStatus({ verifyRemote: false });
        if (!me.authenticated) {
          await this.clearStoredSession(version);
          return signedOut;
        }
        const metadataUnchanged =
          stored.expiresAt === me.expiresAt &&
          JSON.stringify(stored.user) === JSON.stringify(me.user) &&
          JSON.stringify(stored.quotas) === JSON.stringify(me.quotas);
        const updatedRecord: StoredCloudSessionRecord = metadataUnchanged
          ? stored
          : {
              ...stored,
              user: me.user,
              quotas: me.quotas,
              expiresAt: me.expiresAt,
              updatedAt: new Date().toISOString(),
            };
        if (!metadataUnchanged) {
          const saved = await this.saveStoredSession(
            updatedRecord,
            () => version === this.sessionVersion,
            false,
          ).catch(() => true);
          if (!saved) return this.getAuthStatus({ verifyRemote: false });
        }
        const verifiedStatus: CloudDesktopAuthStatus = {
          signedIn: true,
          portalOrigin: updatedRecord.portalOrigin,
          user: updatedRecord.user,
          quotas: updatedRecord.quotas,
          expiresAt: updatedRecord.expiresAt,
        };
        if (version === this.sessionVersion && this.authStatusCacheTtlMs > 0) {
          this.verifiedStatusCache = {
            status: verifiedStatus,
            portalOrigin: updatedRecord.portalOrigin,
            accessToken: updatedRecord.accessToken,
            sessionVersion: version,
            verifiedAtMs: Date.now(),
          };
        }
        return verifiedStatus;
      } catch (err) {
        if (version !== this.sessionVersion) return this.getAuthStatus({ verifyRemote: false });
        if (
          err instanceof PressMakeCloudApiError &&
          (err.code === "UNAUTHORIZED" ||
            err.code === "SESSION_EXPIRED" ||
            err.code === "ACCOUNT_SUSPENDED")
        ) {
          await this.clearStoredSession(version);
          return signedOut;
        }
        // Preserve local session across transient offline/network blips.
        return {
          signedIn: true,
          portalOrigin: stored.portalOrigin,
          user: stored.user,
          quotas: stored.quotas,
          expiresAt: stored.expiresAt,
        };
      }
    };

    if (opts?.verifyRemote === false) {
      return resolveStatus();
    }

    const promise = resolveStatus().finally(() => {
      if (this.inFlightAuthStatus?.promise === promise) {
        this.inFlightAuthStatus = null;
      }
    });
    this.inFlightAuthStatus = { sessionVersion: version, portalOrigin: activePortalOrigin, promise };
    return promise;
  }

  /**
   * Main-process-only credential accessor. NEVER return its result over IPC!
   */
  async getActiveCredentials(): Promise<ActiveCloudCredentials | null> {
    await this.sessionWrite;
    const version = this.sessionVersion;
    const activePortalOrigin = this.getConfiguredPortalOrigin();
    const stored = await this.readStoredSession();
    if (!stored || version !== this.sessionVersion) return null;
    if (stored.portalOrigin !== activePortalOrigin) return null;
    if (isIsoExpired(stored.expiresAt)) {
      await this.clearStoredSession(version);
      return null;
    }
    return {
      portalOrigin: stored.portalOrigin,
      accessToken: stored.accessToken,
      user: stored.user,
      expiresAt: stored.expiresAt,
    };
  }

  /**
   * Exposes the currently active cloud Bearer token strictly for Main-process redaction
   * (e.g. `exportDiagnosticsZip` `knownSecrets` and sanitized error logs).
   */
  async getActiveTokenForRedaction(): Promise<string | null> {
    if (this.cachedAccessToken) return this.cachedAccessToken;
    const stored = await this.readStoredSession(true);
    return stored?.accessToken ?? null;
  }

  async logout(): Promise<{ readonly ok: true }> {
    const prevCached = this.cachedSession;
    this.loginGeneration += 1;
    this.sessionVersion += 1;
    this.cachedSession = null;
    this.verifiedStatusCache = null;
    this.inFlightAuthStatus = null;
    this.inFlightSessionRead = null;
    this.teardownPendingLogin();
    const stored = await this.queueSessionWrite(async () => {
      const current = prevCached ?? (await this.readStoredSession());
      await this.secretStore.deleteSecret(CLOUD_SESSION_SECRET_KEY);
      this.cachedSession = null;
      return current;
    });
    if (stored) {
      await logoutCloudSession({
        portalOrigin: stored.portalOrigin,
        accessToken: stored.accessToken,
        ...(this.fetchImpl ? { fetchImpl: this.fetchImpl } : {}),
      }).catch(() => {});
    }
    this.explicitPortalOrigin = null;
    this.onAuthStatusChanged?.({
      signedIn: false,
      portalOrigin: this.getConfiguredPortalOrigin(),
      user: null,
      quotas: null,
      expiresAt: null,
    });
    return { ok: true };
  }

  dispose(): void {
    this.loginGeneration += 1;
    this.teardownPendingLogin();
    this.cachedAccessToken = null;
    this.cachedSession = null;
    this.verifiedStatusCache = null;
    this.inFlightAuthStatus = null;
    this.inFlightSessionRead = null;
  }
}
