/**
 * Dual-mode authentication (Web `__Host-pm_session` Cookie + Desktop `Authorization: Bearer`),
 * single-use Desktop PKCE S256 code exchange, `/me`, `/logout`, and admin authorization.
 */

import {
  CLOUD_COOKIE_NAMES,
  CLOUD_LIMITS,
  buildClearHostOnlyCookieHeader,
  buildHostOnlyCookieHeader,
  isValidLoopbackCallbackPort,
  validateDesktopExchangeRequest,
  type CloudAccountQuotaSnapshot,
  type CloudAuthMeResponse,
  type CloudDesktopExchangeResponse,
  type CloudErrorCode,
  type CloudLogoutResponse,
} from "@pressmake/cloud-contract";
import { utcDayKey, type CloudWorkerEnv, type ResolvedCloudConfig } from "../env.js";
import { jsonFail, jsonFailFromPayload, jsonOk, readJsonBody } from "../http-utils.js";
import type { CloudD1Repo, DbSessionWithUser } from "../storage/d1-repo.js";
import {
  generateRandomToken,
  parseCookieHeader,
  sha256Hex,
  timingSafeEqualText,
  verifyPkceS256,
} from "./pkce.js";

const MAX_PKCE_EXCHANGE_FAILURES = 5;

export type AuthLookupResult =
  | { readonly kind: "authenticated"; readonly session: DbSessionWithUser }
  | { readonly kind: "suspended"; readonly session: DbSessionWithUser }
  | { readonly kind: "unauthenticated"; readonly hadCookie: boolean; readonly hadBearer: boolean };

export type AdminAuthResult =
  | { readonly ok: true; readonly actorId: string }
  | { readonly ok: false; readonly code: CloudErrorCode; readonly message: string };

export function extractBearerToken(request: Request): string | null {
  const auth = request.headers.get("authorization");
  if (!auth) return null;
  const match = /^Bearer\s+([^\s]+)$/i.exec(auth.trim());
  return match?.[1] ?? null;
}

export async function authenticateRequest(
  request: Request,
  repo: CloudD1Repo,
  nowIso: string,
): Promise<AuthLookupResult> {
  const bearer = extractBearerToken(request);
  if (bearer) {
    const tokenHash = await sha256Hex(bearer);
    const session = await repo.findActiveSession(tokenHash, nowIso);
    if (!session || session.sessionType !== "desktop") {
      return { kind: "unauthenticated", hadCookie: false, hadBearer: true };
    }
    if (session.suspendedAt) {
      return { kind: "suspended", session };
    }
    return { kind: "authenticated", session };
  }

  const cookies = parseCookieHeader(request.headers.get("cookie"));
  const cookieToken = cookies.get(CLOUD_COOKIE_NAMES.session);
  if (!cookieToken) {
    return { kind: "unauthenticated", hadCookie: false, hadBearer: false };
  }

  const tokenHash = await sha256Hex(cookieToken);
  const session = await repo.findActiveSession(tokenHash, nowIso);
  if (!session || session.sessionType !== "web") {
    return { kind: "unauthenticated", hadCookie: true, hadBearer: false };
  }
  if (session.suspendedAt) {
    return { kind: "suspended", session };
  }
  return { kind: "authenticated", session };
}

export async function requireAuthenticatedUser(
  request: Request,
  repo: CloudD1Repo,
  nowIso: string,
): Promise<{ readonly ok: true; readonly session: DbSessionWithUser } | { readonly ok: false; readonly response: Response }> {
  const auth = await authenticateRequest(request, repo, nowIso);
  if (auth.kind === "suspended") {
    return {
      ok: false,
      response: jsonFail("ACCOUNT_SUSPENDED", "This account has been suspended"),
    };
  }
  if (auth.kind === "unauthenticated") {
    return {
      ok: false,
      response: jsonFail(
        auth.hadBearer || auth.hadCookie ? "SESSION_EXPIRED" : "UNAUTHORIZED",
        auth.hadBearer || auth.hadCookie
          ? "Session is invalid or expired; please sign in again"
          : "Authentication required",
      ),
    };
  }
  return { ok: true, session: auth.session };
}

export async function authenticateAdminRequest(
  request: Request,
  env: CloudWorkerEnv,
  repo: CloudD1Repo,
  nowIso: string,
): Promise<AdminAuthResult> {
  const bearer = extractBearerToken(request);
  const configuredAdminToken = env.ADMIN_TOKEN?.trim();
  if (bearer && configuredAdminToken && timingSafeEqualText(
    await sha256Hex(bearer), await sha256Hex(configuredAdminToken),
  )) {
    return { ok: true, actorId: "admin:token" };
  }

  const auth = await authenticateRequest(request, repo, nowIso);
  if (auth.kind === "suspended") {
    return { ok: false, code: "ACCOUNT_SUSPENDED", message: "Admin account is suspended" };
  }
  if (auth.kind === "unauthenticated") {
    return { ok: false, code: "UNAUTHORIZED", message: "Administrator authentication required" };
  }
  if (!auth.session.user.isAdmin) {
    return { ok: false, code: "ADMIN_REQUIRED", message: "Administrator privileges required" };
  }
  return { ok: true, actorId: auth.session.user.id };
}

export async function buildAccountQuotaSnapshot(
  repo: CloudD1Repo,
  config: ResolvedCloudConfig,
  userId: string,
  now: Date,
): Promise<CloudAccountQuotaSnapshot> {
  const day = utcDayKey(now);
  const nowIso = now.toISOString();
  const scopeKey = `user:${userId}`;
  const [dailyPublishesUsed, dailyUploadBytesUsed, storage] = await Promise.all([
    repo.getQuotaCounter(scopeKey, "publishes", day),
    repo.getQuotaCounter(scopeKey, "upload_bytes", day),
    repo.getAccountStorageUsage(userId, nowIso),
  ]);

  return {
    dailyPublishesUsed,
    dailyPublishesLimit: config.quotas.dailyPublishesPerAccount,
    activeReleasesUsed: storage.activeReleasesCount,
    activeReleasesLimit: config.quotas.activeReleasesPerAccount,
    dailyUploadBytesUsed,
    dailyUploadBytesLimit: config.quotas.dailyUploadBytesPerAccount,
    totalStorageBytesUsed: storage.totalStorageBytes,
    totalStorageBytesLimit: config.quotas.totalStorageBytesPerAccount,
  };
}

export async function issueWebSessionCookie(params: {
  readonly repo: CloudD1Repo;
  readonly userId: string;
  readonly now: Date;
}): Promise<{ readonly setCookie: string; readonly expiresAt: string }> {
  const rawToken = generateRandomToken(32);
  const tokenHash = await sha256Hex(rawToken);
  const expiresAt = new Date(
    params.now.getTime() + CLOUD_LIMITS.webSessionTtlSeconds * 1000,
  ).toISOString();

  await params.repo.createSession({
    tokenHash,
    userId: params.userId,
    sessionType: "web",
    expiresAt,
    nowIso: params.now.toISOString(),
  });

  const setCookie = buildHostOnlyCookieHeader({
    name: CLOUD_COOKIE_NAMES.session,
    value: rawToken,
    maxAgeSeconds: CLOUD_LIMITS.webSessionTtlSeconds,
    sameSite: "Lax",
  });
  return { setCookie, expiresAt };
}

export async function issueDesktopAuthCode(params: {
  readonly repo: CloudD1Repo;
  readonly userId: string;
  readonly desktopState: string;
  readonly codeChallenge: string;
  readonly desktopCallbackPort?: number;
  readonly now: Date;
}): Promise<{
  readonly code: string;
  readonly expiresAt: string;
  readonly redirectUrl?: string;
}> {
  if (params.desktopCallbackPort !== undefined && !isValidLoopbackCallbackPort(params.desktopCallbackPort)) {
    throw new Error("Invalid desktop loopback callback port");
  }
  const rawCode = generateRandomToken(32);
  const codeHash = await sha256Hex(rawCode);
  const expiresAt = new Date(
    params.now.getTime() + CLOUD_LIMITS.desktopAuthCodeTtlSeconds * 1000,
  ).toISOString();

  await params.repo.createDesktopAuthCode({
    codeHash,
    userId: params.userId,
    desktopState: params.desktopState,
    codeChallenge: params.codeChallenge,
    expiresAt,
    nowIso: params.now.toISOString(),
  });

  const redirectUrl =
    params.desktopCallbackPort !== undefined
      ? `http://127.0.0.1:${params.desktopCallbackPort}/auth/callback?code=${encodeURIComponent(rawCode)}&state=${encodeURIComponent(params.desktopState)}`
      : undefined;

  return {
    code: rawCode,
    expiresAt,
    ...(redirectUrl !== undefined ? { redirectUrl } : {}),
  };
}

export async function handleAuthMe(
  request: Request,
  config: ResolvedCloudConfig,
  repo: CloudD1Repo,
  now: Date,
): Promise<Response> {
  const auth = await authenticateRequest(request, repo, now.toISOString());
  if (auth.kind === "suspended") {
    return jsonFail("ACCOUNT_SUSPENDED", "This account has been suspended");
  }
  if (auth.kind === "unauthenticated") {
    const setCookies = auth.hadCookie
      ? [buildClearHostOnlyCookieHeader(CLOUD_COOKIE_NAMES.session)]
      : [];
    const payload: CloudAuthMeResponse = { authenticated: false, user: null };
    return jsonOk(payload, { setCookies });
  }

  const quotas = await buildAccountQuotaSnapshot(repo, config, auth.session.user.id, now);
  const payload: CloudAuthMeResponse = {
    authenticated: true,
    user: auth.session.user,
    quotas,
    expiresAt: auth.session.expiresAt,
  };
  return jsonOk(payload);
}

export async function handleAuthLogout(
  request: Request,
  repo: CloudD1Repo,
  now: Date,
): Promise<Response> {
  const nowIso = now.toISOString();
  const bearer = extractBearerToken(request);
  const cookies = parseCookieHeader(request.headers.get("cookie"));
  const cookieToken = bearer ? undefined : cookies.get(CLOUD_COOKIE_NAMES.session);

  if (bearer) {
    await repo.revokeSession(await sha256Hex(bearer), nowIso);
  }
  if (cookieToken) {
    await repo.revokeSession(await sha256Hex(cookieToken), nowIso);
  }

  const setCookies = cookieToken
    ? [buildClearHostOnlyCookieHeader(CLOUD_COOKIE_NAMES.session)]
    : [];
  const payload: CloudLogoutResponse = { loggedOut: true };
  return jsonOk(payload, { setCookies });
}

export async function handleDesktopExchange(
  request: Request,
  config: ResolvedCloudConfig,
  repo: CloudD1Repo,
  now: Date,
): Promise<Response> {
  const body = await readJsonBody(request);
  if (!body.ok) return body.response;

  const validated = validateDesktopExchangeRequest(body.value);
  if (!validated.ok) return jsonFailFromPayload(validated.error);

  const nowIso = now.toISOString();
  const codeHash = await sha256Hex(validated.value.code);
  const record = await repo.getDesktopAuthCode(codeHash);

  if (!record) {
    return jsonFail("AUTH_CODE_INVALID", "Desktop authorization code is invalid");
  }
  if (record.consumed_at !== null) {
    return jsonFail("AUTH_CODE_CONSUMED", "Desktop authorization code has already been used");
  }
  if (record.expires_at <= nowIso) {
    return jsonFail("AUTH_CODE_EXPIRED", "Desktop authorization code has expired");
  }
  if (record.failed_attempts >= MAX_PKCE_EXCHANGE_FAILURES) {
    return jsonFail("AUTH_CODE_INVALID", "Desktop authorization code has been locked due to failed attempts");
  }

  const pkceMatches = await verifyPkceS256(validated.value.codeVerifier, record.code_challenge);
  if (!pkceMatches) {
    await repo.incrementDesktopAuthCodeFailures(codeHash, nowIso, MAX_PKCE_EXCHANGE_FAILURES);
    return jsonFail("AUTH_CODE_INVALID", "PKCE codeVerifier does not match the registered codeChallenge");
  }

  const consumed = await repo.consumeDesktopAuthCode(codeHash, nowIso, MAX_PKCE_EXCHANGE_FAILURES);
  if (!consumed) {
    return jsonFail("AUTH_CODE_CONSUMED", "Desktop authorization code has already been used");
  }

  const foundUser = await repo.getUserById(record.user_id);
  if (!foundUser) {
    return jsonFail("UNAUTHORIZED", "Account associated with authorization code no longer exists");
  }
  if (foundUser.suspendedAt) {
    return jsonFail("ACCOUNT_SUSPENDED", "This account has been suspended");
  }

  const accessToken = generateRandomToken(32);
  const accessTokenHash = await sha256Hex(accessToken);
  const expiresAt = new Date(
    now.getTime() + CLOUD_LIMITS.desktopSessionTtlSeconds * 1000,
  ).toISOString();

  await repo.createSession({
    tokenHash: accessTokenHash,
    userId: foundUser.profile.id,
    sessionType: "desktop",
    expiresAt,
    nowIso,
  });

  const quotas = await buildAccountQuotaSnapshot(repo, config, foundUser.profile.id, now);
  const payload: CloudDesktopExchangeResponse = {
    accessToken,
    tokenType: "Bearer",
    expiresAt,
    user: foundUser.profile,
    quotas,
  };
  return jsonOk(payload);
}
