/**
 * GitHub OAuth 2.0 flow (`/api/v1/auth/github/start` & `/callback`).
 * Enforces strict `__Host-pm_oauth_state` host-only cookie CSRF validation and supports
 * both `intent=web` and `intent=desktop` (PKCE S256 + single-use auth code).
 */

import {
  CLOUD_API_ROUTES,
  CLOUD_COOKIE_NAMES,
  buildClearHostOnlyCookieHeader,
  buildHostOnlyCookieHeader,
  buildPortalResponseHeaders,
  escapeHtmlText,
  isValidLoopbackCallbackPort,
  isValidPkceChallenge,
} from "@pressmake/cloud-contract";
import type {
  CloudGitHubProfile,
  CloudRuntimeDeps,
  CloudWorkerEnv,
  ResolvedCloudConfig,
} from "../env.js";
import { jsonFail, jsonOk } from "../http-utils.js";
import type { CloudD1Repo } from "../storage/d1-repo.js";
import {
  generateOpaqueId,
  generateRandomToken,
  parseCookieHeader,
  sha256Hex,
  timingSafeEqualText,
} from "./pkce.js";
import { issueDesktopAuthCode, issueWebSessionCookie } from "./session.js";

const DEFAULT_GITHUB_AUTHORIZE_URL = "https://github.com/login/oauth/authorize";
const DEFAULT_GITHUB_TOKEN_URL = "https://github.com/login/oauth/access_token";
const DEFAULT_GITHUB_API_BASE_URL = "https://api.github.com";
const OAUTH_STATE_TTL_SECONDS = 600;
const OPAQUE_STATE_RE = /^[A-Za-z0-9._~-]{16,256}$/;

function isSafeRelativeReturnTo(value: string): boolean {
  if (!value.startsWith("/") || value.startsWith("//") || value.startsWith("/\\")) {
    return false;
  }
  return !/[\r\n\t\0]/.test(value);
}

async function defaultExchangeGitHubCode(
  deps: CloudRuntimeDeps,
  params: {
    readonly code: string;
    readonly redirectUri: string;
    readonly clientId: string;
    readonly clientSecret: string;
    readonly tokenUrl: string;
    readonly apiBaseUrl: string;
  },
): Promise<CloudGitHubProfile> {
  const tokenResp = await deps.fetchImpl(params.tokenUrl, {
    method: "POST",
    headers: {
      accept: "application/json",
      "content-type": "application/json",
      "user-agent": "PressMake-Cloud/1.0",
    },
    body: JSON.stringify({
      client_id: params.clientId,
      client_secret: params.clientSecret,
      code: params.code,
      redirect_uri: params.redirectUri,
    }),
  });
  if (!tokenResp.ok) {
    throw new Error(`GitHub token exchange failed with HTTP ${tokenResp.status}`);
  }
  const tokenData = (await tokenResp.json()) as { access_token?: string; error?: string };
  if (!tokenData.access_token) {
    throw new Error(tokenData.error || "GitHub did not return an access_token");
  }

  const userResp = await deps.fetchImpl(`${params.apiBaseUrl}/user`, {
    headers: {
      accept: "application/vnd.github+json",
      authorization: `Bearer ${tokenData.access_token}`,
      "user-agent": "PressMake-Cloud/1.0",
    },
  });
  if (!userResp.ok) {
    throw new Error(`GitHub user profile fetch failed with HTTP ${userResp.status}`);
  }
  const userJson = (await userResp.json()) as {
    id?: number | string;
    login?: string;
    name?: string | null;
    avatar_url?: string | null;
    email?: string | null;
  };
  if (!userJson.id || !userJson.login) {
    throw new Error("GitHub user profile missing required id or login");
  }

  let primaryEmail = userJson.email ?? undefined;
  if (!primaryEmail) {
    try {
      const emailsResp = await deps.fetchImpl(`${params.apiBaseUrl}/user/emails`, {
        headers: {
          accept: "application/vnd.github+json",
          authorization: `Bearer ${tokenData.access_token}`,
          "user-agent": "PressMake-Cloud/1.0",
        },
      });
      if (emailsResp.ok) {
        const emails = (await emailsResp.json()) as Array<{
          email?: string;
          primary?: boolean;
          verified?: boolean;
        }>;
        const primary = emails.find((e) => e.primary && e.verified && e.email);
        const verified = primary ?? emails.find((e) => e.verified && e.email);
        if (verified?.email) {
          primaryEmail = verified.email.toLowerCase();
        }
      }
    } catch {
      // email scope is optional
    }
  }

  return {
    id: String(userJson.id),
    login: userJson.login,
    ...(userJson.name ? { name: userJson.name } : {}),
    ...(userJson.avatar_url ? { avatarUrl: userJson.avatar_url } : {}),
    ...(primaryEmail ? { email: primaryEmail } : {}),
  };
}

export async function handleGitHubOAuthStart(
  request: Request,
  env: CloudWorkerEnv,
  config: ResolvedCloudConfig,
  deps: CloudRuntimeDeps,
  repo: CloudD1Repo,
): Promise<Response> {
  if (!config.githubConfigured && !deps.exchangeGitHubCode) {
    return jsonFail("SERVICE_UNAVAILABLE", "GitHub OAuth is not configured on this deployment");
  }
  const clientId = env.GITHUB_CLIENT_ID?.trim() || "test-github-client-id";

  const url = new URL(request.url);
  const sp = url.searchParams;
  const intentRaw = (sp.get("intent") ?? "web").trim();
  if (intentRaw !== "web" && intentRaw !== "desktop") {
    return jsonFail("INVALID_REQUEST", 'intent must be "web" or "desktop"');
  }

  let desktopState: string | undefined;
  let codeChallenge: string | undefined;
  let desktopCallbackPort: number | undefined;
  let returnTo: string | undefined;

  if (intentRaw === "desktop") {
    const rawDesktopState = (sp.get("state") ?? sp.get("desktopState") ?? "").trim();
    if (!OPAQUE_STATE_RE.test(rawDesktopState)) {
      return jsonFail(
        "INVALID_REQUEST",
        "state must be a 16-256 char URL-safe opaque token for desktop login",
      );
    }
    const method = sp.get("code_challenge_method");
    if (method && method !== "S256") {
      return jsonFail("INVALID_REQUEST", "Only PKCE code_challenge_method=S256 is supported");
    }
    const rawChallenge = (sp.get("code_challenge") ?? sp.get("codeChallenge") ?? "").trim();
    if (!isValidPkceChallenge(rawChallenge)) {
      return jsonFail("INVALID_REQUEST", "A valid PKCE S256 code_challenge is required");
    }
    const rawPort = sp.get("callback_port") ?? sp.get("desktopCallbackPort");
    if (rawPort !== null && rawPort.trim() !== "") {
      const parsedPort = Number(rawPort.trim());
      if (!isValidLoopbackCallbackPort(parsedPort)) {
        return jsonFail("INVALID_REQUEST", "callback_port must be an integer in 1024..65535");
      }
      desktopCallbackPort = parsedPort;
    }
    desktopState = rawDesktopState;
    codeChallenge = rawChallenge;
  } else {
    const rawReturn = sp.get("return_to");
    if (rawReturn && isSafeRelativeReturnTo(rawReturn)) {
      returnTo = rawReturn;
    } else {
      returnTo = "/";
    }
  }

  const now = deps.now();
  const rawOAuthState = generateRandomToken(24);
  const stateHash = await sha256Hex(rawOAuthState);
  const expiresAt = new Date(now.getTime() + OAUTH_STATE_TTL_SECONDS * 1000).toISOString();

  await repo.createOAuthState({
    stateHash,
    provider: "github",
    intent: intentRaw,
    ...(desktopState !== undefined ? { desktopState } : {}),
    ...(codeChallenge !== undefined ? { codeChallenge } : {}),
    ...(desktopCallbackPort !== undefined ? { desktopCallbackPort } : {}),
    ...(returnTo !== undefined ? { returnTo } : {}),
    expiresAt,
    nowIso: now.toISOString(),
  });

  const redirectUri = `${config.origins.portalOrigin}${CLOUD_API_ROUTES.authGithubCallback}`;
  const authorizeBase = env.GITHUB_AUTHORIZE_URL?.trim() || DEFAULT_GITHUB_AUTHORIZE_URL;
  const authorizeUrl = new URL(authorizeBase);
  authorizeUrl.searchParams.set("client_id", clientId);
  authorizeUrl.searchParams.set("redirect_uri", redirectUri);
  authorizeUrl.searchParams.set("scope", "read:user user:email");
  authorizeUrl.searchParams.set("state", rawOAuthState);

  const stateCookie = buildHostOnlyCookieHeader({
    name: CLOUD_COOKIE_NAMES.oauthState,
    value: rawOAuthState,
    maxAgeSeconds: OAUTH_STATE_TTL_SECONDS,
    sameSite: "Lax",
  });

  const headers = new Headers({
    location: authorizeUrl.toString(),
    "cache-control": "no-store",
    "referrer-policy": "no-referrer",
  });
  headers.append("set-cookie", stateCookie);
  return new Response(null, { status: 302, headers });
}

export async function handleGitHubOAuthCallback(
  request: Request,
  env: CloudWorkerEnv,
  config: ResolvedCloudConfig,
  deps: CloudRuntimeDeps,
  repo: CloudD1Repo,
): Promise<Response> {
  const clearStateCookie = buildClearHostOnlyCookieHeader(CLOUD_COOKIE_NAMES.oauthState);

  const url = new URL(request.url);
  const providerError = url.searchParams.get("error");
  if (providerError) {
    return jsonFail("OAUTH_PROVIDER_ERROR", `GitHub OAuth error: ${providerError}`, {
      setCookies: [clearStateCookie],
    });
  }

  const code = url.searchParams.get("code")?.trim() ?? "";
  const state = url.searchParams.get("state")?.trim() ?? "";
  if (!code || !state) {
    return jsonFail("OAUTH_STATE_INVALID", "Missing OAuth code or state parameter", {
      setCookies: [clearStateCookie],
    });
  }

  const cookies = parseCookieHeader(request.headers.get("cookie"));
  const cookieState = cookies.get(CLOUD_COOKIE_NAMES.oauthState);
  if (!cookieState || !timingSafeEqualText(cookieState, state)) {
    return jsonFail("OAUTH_STATE_INVALID", "OAuth CSRF state cookie is missing or does not match", {
      setCookies: [clearStateCookie],
    });
  }

  const now = deps.now();
  const nowIso = now.toISOString();
  const stateRecord = await repo.consumeOAuthState(await sha256Hex(state), nowIso);
  if (!stateRecord) {
    return jsonFail("OAUTH_STATE_INVALID", "OAuth state is invalid, expired, or already consumed", {
      setCookies: [clearStateCookie],
    });
  }

  if (!config.githubConfigured && !deps.exchangeGitHubCode) {
    return jsonFail("SERVICE_UNAVAILABLE", "GitHub OAuth is not configured", {
      setCookies: [clearStateCookie],
    });
  }

  const redirectUri = `${config.origins.portalOrigin}${CLOUD_API_ROUTES.authGithubCallback}`;
  const exchangeInput = {
    code,
    redirectUri,
    clientId: env.GITHUB_CLIENT_ID?.trim() || "test-github-client-id",
    clientSecret: env.GITHUB_CLIENT_SECRET?.trim() || "test-github-client-secret",
    tokenUrl: env.GITHUB_TOKEN_URL?.trim() || DEFAULT_GITHUB_TOKEN_URL,
    apiBaseUrl: env.GITHUB_API_BASE_URL?.trim() || DEFAULT_GITHUB_API_BASE_URL,
  };

  let profile: CloudGitHubProfile;
  try {
    profile = deps.exchangeGitHubCode
      ? await deps.exchangeGitHubCode(exchangeInput)
      : await defaultExchangeGitHubCode(deps, exchangeInput);
  } catch {
    return jsonFail("OAUTH_PROVIDER_ERROR", "Failed to verify GitHub OAuth credentials", {
      setCookies: [clearStateCookie],
    });
  }

  const userRes = await repo.findOrCreateUserByIdentity({
    provider: "github",
    providerSubject: profile.id,
    ...(profile.email ? { email: profile.email } : {}),
    preferredHandle: profile.login,
    displayName: (profile.name?.trim() || profile.login).slice(0, 48),
    ...(profile.avatarUrl ? { avatarUrl: profile.avatarUrl } : {}),
    newUserId: generateOpaqueId("usr"),
    newIdentityId: generateOpaqueId("idn"),
    uniqueHandleSuffix: generateRandomToken(4).toLowerCase().replace(/[^a-z0-9]/g, "").slice(0, 5) || "1",
    nowIso,
  });

  if (userRes.suspendedAt) {
    return jsonFail("ACCOUNT_SUSPENDED", "This account has been suspended", {
      setCookies: [clearStateCookie],
    });
  }

  const webSession = await issueWebSessionCookie({
    repo,
    userId: userRes.profile.id,
    now,
  });
  const setCookies = [clearStateCookie, webSession.setCookie];

  if (stateRecord.intent === "desktop" && stateRecord.desktop_state && stateRecord.code_challenge) {
    const issued = await issueDesktopAuthCode({
      repo,
      userId: userRes.profile.id,
      desktopState: stateRecord.desktop_state,
      codeChallenge: stateRecord.code_challenge,
      ...(stateRecord.desktop_callback_port !== null
        ? { desktopCallbackPort: stateRecord.desktop_callback_port }
        : {}),
      now,
    });

    if (request.headers.get("accept")?.includes("application/json")) {
      return jsonOk(
        {
          user: userRes.profile,
          expiresAt: issued.expiresAt,
          desktopAuthCode: issued.code,
          desktopState: stateRecord.desktop_state,
          ...(issued.redirectUrl ? { desktopRedirectUrl: issued.redirectUrl } : {}),
        },
        { setCookies },
      );
    }

    if (issued.redirectUrl) {
      const headers = new Headers({
        location: issued.redirectUrl,
        "cache-control": "no-store",
        "referrer-policy": "no-referrer",
      });
      for (const c of setCookies) headers.append("set-cookie", c);
      return new Response(null, { status: 302, headers });
    }

    const portalHeaders = new Headers(
      buildPortalResponseHeaders({ noindex: true, cacheControl: "no-store" }),
    );
    for (const c of setCookies) portalHeaders.append("set-cookie", c);
    const html = renderManualDesktopCodeHtml({
      displayName: userRes.profile.displayName,
      code: issued.code,
      state: stateRecord.desktop_state,
    });
    return new Response(html, { status: 200, headers: portalHeaders });
  }

  const destination =
    stateRecord.return_to && isSafeRelativeReturnTo(stateRecord.return_to)
      ? stateRecord.return_to
      : "/";
  const headers = new Headers({
    location: destination,
    "cache-control": "no-store",
  });
  for (const c of setCookies) headers.append("set-cookie", c);
  return new Response(null, { status: 302, headers });
}

function renderManualDesktopCodeHtml(params: {
  readonly displayName: string;
  readonly code: string;
  readonly state: string;
}): string {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <meta name="robots" content="noindex, nofollow" />
  <title>PressMake Desktop Sign-In Complete</title>
  <style>
    body{margin:0;font-family:system-ui,-apple-system,sans-serif;background:#0b1020;color:#eef2ff;display:grid;place-items:center;min-height:100vh;padding:24px}
    .card{max-width:520px;width:100%;background:#131a30;border:1px solid #293456;border-radius:16px;padding:28px;box-sizing:border-box}
    h1{margin:0 0 8px;font-size:20px}
    p{color:#a8b3d1;line-height:1.5;font-size:14px}
    .code-box{background:#090d1a;border:1px solid #30406b;border-radius:10px;padding:12px;font-family:ui-monospace,SFMono-Regular,monospace;word-break:break-all;font-size:13px;color:#8ef0c0;margin:14px 0}
    button{background:#5b7cfa;color:#fff;border:0;border-radius:10px;padding:10px 16px;font-weight:600;cursor:pointer}
  </style>
</head>
<body>
  <main class="card">
    <h1>Signed in as ${escapeHtmlText(params.displayName)}</h1>
    <p>Copy this one-time authorization code and paste it into PressMake Desktop. It expires in 2 minutes and can only be used once.</p>
    <div class="code-box" id="pm-desktop-code" data-state="${escapeHtmlText(params.state)}">${escapeHtmlText(params.code)}</div>
    <button type="button" data-copy-target="pm-desktop-code">Copy one-time code</button>
  </main>
  <script src="/assets/portal-client.js" defer></script>
</body>
</html>`;
}
