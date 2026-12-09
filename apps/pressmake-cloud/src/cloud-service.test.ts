/**
 * Comprehensive end-to-end integration tests for `@pressmake/cloud` (Worker 2A).
 * Runs cross-platform (macOS/Windows/Linux) with zero external services using `node:sqlite` +
 * in-memory R2/Cache bindings.
 */

import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import {
  CLOUD_COOKIE_NAMES,
  CLOUD_UPLOAD_HEADERS,
  validateRemixBundleManifest,
  type CloudApiFailure,
  type CloudApiSuccess,
  type CloudCommunityFeedSnapshot,
  type CloudCreatePublishSessionResponse,
  type CloudDesktopExchangeResponse,
  type CloudEmailOtpVerifyResponse,
  type CloudFeedResponse,
  type CloudHealthResponse,
  type CloudProjectResolveResponse,
  type CloudPublishedRelease,
  type CloudRecordViewResponse,
  type CloudReleasePlayResponse,
  type CloudRemixBundleManifest,
  type CloudToggleLikeResponse,
} from "@pressmake/cloud-contract";
import { afterEach, describe, expect, it, vi } from "vitest";
import { computePkceS256Challenge, sha256Hex } from "./auth/pkce.js";
import { verifyTurnstileServerSide } from "./auth/turnstile.js";
import { resolveDefaultRuntimeDeps } from "./env.js";
import {
  createTestCloudHarness,
  type TestCloudHarness,
} from "./test-harness/in-memory-bindings.js";
import { PORTAL_CLIENT_JS } from "./web/portal-client.js";

const PORTAL = "https://play.bigsmart.cc";

/** Builds a valid minimal PNG binary with exact header dimensions (passes `validateCoverImageBytes`). */
function makeValidPngBytes(width = 320, height = 180): Uint8Array {
  const bytes = new Uint8Array(33);
  bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0); // PNG signature
  bytes.set([0x00, 0x00, 0x00, 0x0d], 8); // IHDR length = 13
  bytes.set([0x49, 0x48, 0x44, 0x52], 12); // "IHDR"
  const view = new DataView(bytes.buffer);
  view.setUint32(16, width, false);
  view.setUint32(20, height, false);
  bytes[24] = 8; // bit depth
  bytes[25] = 6; // RGBA
  return bytes;
}

function extractSetCookies(response: Response): string[] {
  const headers = response.headers as Headers & { getSetCookie?: () => string[] };
  if (typeof headers.getSetCookie === "function") {
    return headers.getSetCookie();
  }
  const single = response.headers.get("set-cookie");
  return single ? [single] : [];
}

function cookiePairFromSetCookie(setCookie: string): string {
  return setCookie.split(";")[0]!.trim();
}

function startPortalClient(params: {
  readonly fetch: typeof fetch;
  readonly window?: object;
  readonly document?: object;
  readonly ids?: Readonly<Record<string, object>>;
  readonly selectors?: Readonly<Record<string, object>>;
  readonly groups?: Readonly<Record<string, readonly object[]>>;
}) {
  const document = Object.assign(new EventTarget(), {
    getElementById: (id: string) => params.ids?.[id] ?? null,
    querySelector: (selector: string) => params.selectors?.[selector] ?? null,
    querySelectorAll: (selector: string) => params.groups?.[selector] ?? [],
  }, params.document);
  runInNewContext(PORTAL_CLIENT_JS, {
    document,
    window: params.window ?? {},
    fetch: params.fetch,
    setTimeout: () => 1,
    clearTimeout: () => {},
  });
  return (selector: string, node: object) => {
    const event = new Event("click", { cancelable: true });
    Object.defineProperty(event, "target", { value: { closest: (sel: string) => sel === selector ? node : null } });
    document.dispatchEvent(event);
  };
}

async function signInDesktopViaEmailOtp(
  harness: TestCloudHarness,
  email: string,
  ip = "198.51.100.10",
): Promise<{
  readonly accessToken: string;
  readonly sessionCookie: string;
  readonly userId: string;
}> {
  const verifier = "verifier_abcdefghijklmnopqrstuvwxyz_0123456789_ABCDEF";
  const challenge = await computePkceS256Challenge(verifier);
  const desktopState = "desktop_state_token_1234567890";

  const reqResp = await harness.fetch(`${PORTAL}/api/v1/auth/email/request-otp`, {
    method: "POST",
    headers: { "content-type": "application/json", "cf-connecting-ip": ip },
    body: JSON.stringify({
      email,
      turnstileToken: "valid-turnstile-token",
      intent: "desktop",
      desktopState,
      codeChallenge: challenge,
      desktopCallbackPort: 41234,
    }),
  });
  expect(reqResp.status).toBe(200);
  const otp = harness.sentEmails[harness.sentEmails.length - 1]!.extractedOtp!;
  expect(otp).toMatch(/^\d{6}$/);

  const verifyResp = await harness.fetch(`${PORTAL}/api/v1/auth/email/verify-otp`, {
    method: "POST",
    headers: { "content-type": "application/json", "cf-connecting-ip": ip },
    body: JSON.stringify({
      email,
      code: otp,
      intent: "desktop",
      desktopState,
      codeChallenge: challenge,
      desktopCallbackPort: 41234,
    }),
  });
  expect(verifyResp.status).toBe(200);
  const verifyJson = (await verifyResp.json()) as CloudApiSuccess<CloudEmailOtpVerifyResponse>;
  expect(verifyJson.data.desktopAuthCode).toBeTruthy();
  expect(verifyJson.data.desktopRedirectUrl).toContain("http://127.0.0.1:41234/auth/callback?");
  const sessionCookie = cookiePairFromSetCookie(extractSetCookies(verifyResp)[0]!);

  const exchangeResp = await harness.fetch(`${PORTAL}/api/v1/auth/desktop/exchange`, {
    method: "POST",
    headers: { "content-type": "application/json", "cf-connecting-ip": ip },
    body: JSON.stringify({
      code: verifyJson.data.desktopAuthCode,
      codeVerifier: verifier,
    }),
  });
  expect(exchangeResp.status).toBe(200);
  const exchangeJson = (await exchangeResp.json()) as CloudApiSuccess<CloudDesktopExchangeResponse>;
  return {
    accessToken: exchangeJson.data.accessToken,
    sessionCookie,
    userId: exchangeJson.data.user.id,
  };
}

async function stageSimpleGame(
  harness: TestCloudHarness,
  params: {
    readonly accessToken: string;
    readonly engineId?: "phaser-2d" | "three-3d";
    readonly visibility?: "public" | "unlisted";
    readonly title?: string;
    readonly description?: string;
    readonly tags?: readonly string[];
    readonly withCover?: boolean;
    readonly coverSize?: { readonly width: number; readonly height: number };
    readonly projectKey?: string;
    readonly projectSlug?: string;
    readonly expectedLatestReleaseId?: string;
    readonly idempotencyKey?: string;
    readonly revisionNumber?: number;
    readonly allowRemix?: boolean;
    readonly remixedFromReleaseId?: string;
    readonly extraMetadata?: Readonly<Record<string, unknown>>;
    readonly extraFiles?: Readonly<Record<string, { content: string | Uint8Array; contentType: string }>>;
    readonly ip?: string;
    readonly beforeCommit?: (session: CloudCreatePublishSessionResponse) => void;
  },
): Promise<CloudCreatePublishSessionResponse> {
  const ip = params.ip ?? "198.51.100.10";
  const engineId = params.engineId ?? "phaser-2d";
  const htmlBytes = new TextEncoder().encode(
    `<!doctype html><html><body><h1>${params.title ?? "Test Game"}</h1><script src="./main.js"></script></body></html>`,
  );
  const jsBytes = new TextEncoder().encode(`console.log("PressMake game booted");`);

  const fileMap = new Map<string, { bytes: Uint8Array; contentType: string }>([
    ["index.html", { bytes: htmlBytes, contentType: "text/html; charset=utf-8" }],
    ["main.js", { bytes: jsBytes, contentType: "text/javascript; charset=utf-8" }],
  ]);

  for (const [relPath, entry] of Object.entries(params.extraFiles ?? {})) {
    const bytes =
      typeof entry.content === "string"
        ? new TextEncoder().encode(entry.content)
        : entry.content;
    fileMap.set(relPath, { bytes, contentType: entry.contentType });
  }

  const manifestFiles = [];
  let totalBytes = 0;
  for (const [path, entry] of fileMap.entries()) {
    const sha = await sha256Hex(entry.bytes);
    totalBytes += entry.bytes.byteLength;
    manifestFiles.push({
      path,
      bytes: entry.bytes.byteLength,
      sha256Hex: sha,
      contentType: entry.contentType,
    });
  }
  const artifactDigestHex = await sha256Hex(JSON.stringify(manifestFiles));

  const coverBytes = params.withCover
    ? makeValidPngBytes(params.coverSize?.width ?? 640, params.coverSize?.height ?? 360)
    : undefined;
  const coverSha = coverBytes ? await sha256Hex(coverBytes) : undefined;

  const createResp = await harness.fetch(`${PORTAL}/api/v1/publish/sessions`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${params.accessToken}`,
      "content-type": "application/json",
      "cf-connecting-ip": ip,
    },
    body: JSON.stringify({
      manifest: {
        schemaVersion: 1,
        engineId,
        servingProfile: "standard-static",
        entry: "index.html",
        artifactDigestHex,
        files: manifestFiles,
        totalBytes,
      },
      metadata: {
        title: params.title ?? "Star Hopper",
        description: params.description ?? "A crisp arcade test game.",
        tags: params.tags ?? ["arcade", "indie"],
        visibility: params.visibility ?? "public",
        ...(params.projectKey !== undefined ? { projectKey: params.projectKey } : {}),
        ...(params.projectSlug !== undefined ? { projectSlug: params.projectSlug } : {}),
        ...(params.expectedLatestReleaseId !== undefined
          ? { expectedLatestReleaseId: params.expectedLatestReleaseId }
          : {}),
        ...(params.idempotencyKey !== undefined ? { idempotencyKey: params.idempotencyKey } : {}),
        ...(params.revisionNumber !== undefined ? { revisionNumber: params.revisionNumber } : {}),
        ...(params.allowRemix !== undefined ? { allowRemix: params.allowRemix } : {}),
        ...(params.remixedFromReleaseId !== undefined
          ? { remixedFromReleaseId: params.remixedFromReleaseId }
          : {}),
        ...(params.extraMetadata ?? {}),
      },
      ...(coverBytes && coverSha
        ? {
            cover: {
              bytes: coverBytes.byteLength,
              sha256Hex: coverSha,
              contentType: "image/png",
            },
          }
        : {}),
    }),
  });
  expect(createResp.status).toBe(201);
  const created = (await createResp.json()) as CloudApiSuccess<CloudCreatePublishSessionResponse>;

  for (const upload of created.data.uploadFiles) {
    const entry = fileMap.get(upload.path)!;
    const putResp = await harness.fetch(upload.uploadUrl, {
      method: "PUT",
      headers: {
        authorization: `Bearer ${params.accessToken}`,
        "content-type": upload.contentType,
        [CLOUD_UPLOAD_HEADERS.sha256]: upload.sha256Hex,
        [CLOUD_UPLOAD_HEADERS.contentLength]: String(upload.bytes),
        "cf-connecting-ip": ip,
      },
      body: entry.bytes,
    });
    expect(putResp.status).toBe(200);
  }

  if (created.data.coverUpload && coverBytes) {
    const coverResp = await harness.fetch(created.data.coverUpload.uploadUrl, {
      method: "PUT",
      headers: {
        authorization: `Bearer ${params.accessToken}`,
        "content-type": "image/png",
        [CLOUD_UPLOAD_HEADERS.sha256]: created.data.coverUpload.sha256Hex,
        "cf-connecting-ip": ip,
      },
      body: coverBytes,
    });
    expect(coverResp.status).toBe(200);
  }

  return created.data;
}

async function publishSimpleGame(
  harness: TestCloudHarness,
  params: Parameters<typeof stageSimpleGame>[1],
): Promise<CloudPublishedRelease> {
  const staged = await stageSimpleGame(harness, params);
  params.beforeCommit?.(staged);
  const commitResp = await harness.fetch(staged.commitUrl, {
    method: "POST",
    headers: {
      authorization: `Bearer ${params.accessToken}`,
      "content-type": "application/json",
      "cf-connecting-ip": params.ip ?? "198.51.100.10",
    },
    body: JSON.stringify({}),
  });
  expect(commitResp.status).toBe(201);
  const committed = (await commitResp.json()) as CloudApiSuccess<CloudPublishedRelease>;
  return committed.data;
}

describe("PressMake Cloud Service (Worker 2A) end-to-end integration", () => {
  const harnesses: TestCloudHarness[] = [];

  function makeHarness(
    opts?: Parameters<typeof createTestCloudHarness>[0],
  ): TestCloudHarness {
    const h = createTestCloudHarness(opts);
    harnesses.push(h);
    return h;
  }

  afterEach(() => {
    while (harnesses.length > 0) {
      harnesses.pop()!.close();
    }
  });

  it("enforces strict 3-way Host routing isolation between portal, sandbox, and unknown hosts", async () => {
    const h = makeHarness();

    const health = await h.fetch(`${PORTAL}/api/v1/health`);
    expect(health.status).toBe(200);
    const healthJson = (await health.json()) as CloudApiSuccess<{ portalOrigin: string }>;
    expect(healthJson.ok).toBe(true);
    expect(healthJson.data.portalOrigin).toBe(PORTAL);

    // Unknown hosts fail closed with 404
    const evilHost = await h.fetch("https://evil.bigsmart.cc/api/v1/health");
    expect(evilHost.status).toBe(404);
    expect(evilHost.headers.get("cache-control")).toBe("no-store");

    const nestedHost = await h.fetch("https://g-abcdefgh12345678.play.bigsmart.cc/");
    expect(nestedHost.status).toBe(404);
    expect((await h.fetch(`${PORTAL}/api/v1/health`, {
      headers: { host: "g-abcdefgh12345678.bigsmart.cc" },
    })).status).toBe(404);
    expect((await h.fetch(`${PORTAL}/api/v1/health`, {
      headers: { host: "PLAY.BIGSMART.CC:443", "x-forwarded-host": "irrelevant.example" },
    })).status).toBe(200);

    // Sandbox host NEVER serves API endpoints or mutating methods
    const sandboxApi = await h.fetch("https://g-abcdefgh12345678.bigsmart.cc/api/v1/health");
    expect(sandboxApi.status).toBe(404);
    expect(sandboxApi.headers.get("x-robots-tag")).toBe("noindex, nofollow, noarchive");

    const sandboxPost = await h.fetch("https://g-abcdefgh12345678.bigsmart.cc/index.html", {
      method: "POST",
    });
    expect(sandboxPost.status).toBe(405);
  });

  it("enforces __Host- OAuth CSRF cookies, GitHub OAuth web/desktop flows, and PKCE S256 single-use exchange", async () => {
    const h = makeHarness();

    // 1. Web GitHub OAuth start sets strict __Host- cookie without Domain=
    const startResp = await h.fetch(`${PORTAL}/api/v1/auth/github/start?intent=web&return_to=/`);
    expect(startResp.status).toBe(302);
    const location = new URL(startResp.headers.get("location")!);
    const oauthState = location.searchParams.get("state")!;
    expect(oauthState.length).toBeGreaterThanOrEqual(16);

    const startCookies = extractSetCookies(startResp);
    expect(startCookies.length).toBe(1);
    const stateSetCookie = startCookies[0]!;
    expect(stateSetCookie).toContain(`${CLOUD_COOKIE_NAMES.oauthState}=`);
    expect(stateSetCookie).toContain("Path=/");
    expect(stateSetCookie).toContain("HttpOnly");
    expect(stateSetCookie).toContain("Secure");
    expect(stateSetCookie).toContain("SameSite=Lax");
    expect(stateSetCookie.toLowerCase()).not.toContain("domain=");

    // 2. Callback with missing or mismatched CSRF cookie is rejected
    const csrfFail = await h.fetch(
      `${PORTAL}/api/v1/auth/github/callback?code=gh-code-alice&state=${encodeURIComponent(oauthState)}`,
    );
    expect(csrfFail.status).toBe(400);
    const csrfFailJson = (await csrfFail.json()) as CloudApiFailure;
    expect(csrfFailJson.error.code).toBe("OAUTH_STATE_INVALID");

    // 3. Valid callback succeeds, sets __Host-pm_session (no Domain=), and clears oauth state cookie
    const cbResp = await h.fetch(
      `${PORTAL}/api/v1/auth/github/callback?code=gh-code-alice&state=${encodeURIComponent(oauthState)}`,
      { headers: { cookie: cookiePairFromSetCookie(stateSetCookie) } },
    );
    expect(cbResp.status).toBe(302);
    expect(cbResp.headers.get("location")).toBe("/");
    const cbCookies = extractSetCookies(cbResp);
    const sessionSetCookie = cbCookies.find((c) => c.startsWith(`${CLOUD_COOKIE_NAMES.session}=`));
    expect(sessionSetCookie).toBeTruthy();
    expect(sessionSetCookie!.toLowerCase()).not.toContain("domain=");
    expect(sessionSetCookie!).toContain("HttpOnly");
    expect(sessionSetCookie!).toContain("Secure");
    expect(sessionSetCookie!).toContain("Path=/");

    // Replay of consumed OAuth state fails
    const replayCb = await h.fetch(
      `${PORTAL}/api/v1/auth/github/callback?code=gh-code-alice&state=${encodeURIComponent(oauthState)}`,
      { headers: { cookie: cookiePairFromSetCookie(stateSetCookie) } },
    );
    expect(replayCb.status).toBe(400);

    // /me works with __Host-pm_session cookie, logout revokes it
    const meResp = await h.fetch(`${PORTAL}/api/v1/auth/me`, {
      headers: { cookie: cookiePairFromSetCookie(sessionSetCookie!) },
    });
    expect(meResp.status).toBe(200);
    const meJson = (await meResp.json()) as CloudApiSuccess<{ authenticated: boolean; user: { handle: string } }>;
    expect(meJson.data.authenticated).toBe(true);
    expect(meJson.data.user.handle).toBe("alice-dev");

    const cookie = cookiePairFromSetCookie(sessionSetCookie!);
    const missingOrigin = await h.fetch(`${PORTAL}/api/v1/auth/logout`, { method: "POST", headers: { cookie } });
    expect(missingOrigin.status).toBe(403);
    const siblingOrigin = await h.fetch(`${PORTAL}/api/v1/auth/logout`, {
      method: "POST", headers: { cookie, origin: "https://g-abcdefgh12345678.bigsmart.cc" },
    });
    expect(siblingOrigin.status).toBe(403);
    const logoutResp = await h.fetch(`${PORTAL}/api/v1/auth/logout`, {
      method: "POST",
      headers: { cookie, origin: PORTAL },
    });
    expect(logoutResp.status).toBe(200);
    const meAfterLogout = await h.fetch(`${PORTAL}/api/v1/auth/me`, {
      headers: { cookie: cookiePairFromSetCookie(sessionSetCookie!) },
    });
    const meAfterJson = (await meAfterLogout.json()) as CloudApiSuccess<{ authenticated: boolean }>;
    expect(meAfterJson.data.authenticated).toBe(false);

    // 4. Desktop GitHub OAuth + PKCE S256 wrong verifier & replay rejection
    const verifier = "pkce_verifier_secret_value_0123456789_ABCDEFGHIJKLMN";
    const challenge = await computePkceS256Challenge(verifier);
    const desktopState = "desktop_state_github_9876543210";

    const ghDesktopStart = await h.fetch(
      `${PORTAL}/api/v1/auth/github/start?intent=desktop&state=${desktopState}&code_challenge=${challenge}&code_challenge_method=S256&callback_port=45678`,
    );
    expect(ghDesktopStart.status).toBe(302);
    const ghDesktopState = new URL(ghDesktopStart.headers.get("location")!).searchParams.get("state")!;
    const ghDesktopCookie = cookiePairFromSetCookie(extractSetCookies(ghDesktopStart)[0]!);

    const ghDesktopCb = await h.fetch(
      `${PORTAL}/api/v1/auth/github/callback?code=gh-code-alice&state=${encodeURIComponent(ghDesktopState)}`,
      { headers: { cookie: ghDesktopCookie } },
    );
    expect(ghDesktopCb.status).toBe(302);
    const loopbackLoc = new URL(ghDesktopCb.headers.get("location")!);
    expect(loopbackLoc.origin).toBe("http://127.0.0.1:45678");
    expect(loopbackLoc.pathname).toBe("/auth/callback");
    expect(loopbackLoc.searchParams.get("state")).toBe(desktopState);
    const authCode = loopbackLoc.searchParams.get("code")!;

    // Wrong PKCE verifier rejected
    const badVerifierResp = await h.fetch(`${PORTAL}/api/v1/auth/desktop/exchange`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        code: authCode,
        codeVerifier: "wrong_verifier_abcdefghijklmnopqrstuvwxyz_0123456789",
      }),
    });
    expect(badVerifierResp.status).toBe(400);
    expect(((await badVerifierResp.json()) as CloudApiFailure).error.code).toBe("AUTH_CODE_INVALID");

    // Valid PKCE verifier succeeds once
    const exchange = () => h.fetch(`${PORTAL}/api/v1/auth/desktop/exchange`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ code: authCode, codeVerifier: verifier }),
    });
    const exchanges = await Promise.all([exchange(), exchange()]);
    expect(exchanges.map((r) => r.status).sort()).toEqual([200, 409]);
    const goodExchange = exchanges.find((r) => r.status === 200)!;
    expect(goodExchange.status).toBe(200);
    const goodData = (await goodExchange.json()) as CloudApiSuccess<CloudDesktopExchangeResponse>;
    expect(goodData.data.tokenType).toBe("Bearer");

    // Replay of consumed authorization code rejected with 409 AUTH_CODE_CONSUMED
    const replayExchange = await h.fetch(`${PORTAL}/api/v1/auth/desktop/exchange`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ code: authCode, codeVerifier: verifier }),
    });
    expect(replayExchange.status).toBe(409);
    expect(((await replayExchange.json()) as CloudApiFailure).error.code).toBe("AUTH_CODE_CONSUMED");
  });

  it("enforces Email 6-digit OTP Turnstile check, cooldown, max attempts lockout, expiry, and /auth/desktop page", async () => {
    const h = makeHarness();

    // /auth/desktop renders valid page with noindex & strict CSP
    const verifier = "desktop_email_verifier_0123456789_ABCDEFGHIJKLMNOP";
    const challenge = await computePkceS256Challenge(verifier);
    const desktopPage = await h.fetch(
      `${PORTAL}/auth/desktop?state=state_token_1234567890&code_challenge=${challenge}&callback_port=43210`,
    );
    expect(desktopPage.status).toBe(200);
    expect(desktopPage.headers.get("x-robots-tag")).toBe("noindex, nofollow");
    expect(desktopPage.headers.get("content-security-policy")).toContain("script-src 'self'");
    const desktopHtml = await desktopPage.text();
    expect(desktopHtml).toContain("Continue with GitHub");
    expect(desktopHtml).toContain("Send 6-Digit Code");

    // Turnstile failure rejected
    const badTurnstile = await h.fetch(`${PORTAL}/api/v1/auth/email/request-otp`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        email: "creator@example.com",
        turnstileToken: "invalid-turnstile-token",
        intent: "web",
      }),
    });
    expect(badTurnstile.status).toBe(403);
    expect(((await badTurnstile.json()) as CloudApiFailure).error.code).toBe("TURNSTILE_FAILED");

    // Valid OTP request succeeds, immediate resend triggers cooldown
    const requestOtp = () => h.fetch(`${PORTAL}/api/v1/auth/email/request-otp`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        email: "creator@example.com",
        turnstileToken: "valid-turnstile-token",
        intent: "web",
      }),
    });
    const requests = await Promise.all([requestOtp(), requestOtp()]);
    expect(requests.map((r) => r.status).sort()).toEqual([200, 429]);
    expect(h.sentEmails).toHaveLength(1);
    const cooldownResp = requests.find((r) => r.status === 429)!;
    expect(cooldownResp.status).toBe(429);
    expect(((await cooldownResp.json()) as CloudApiFailure).error.code).toBe("OTP_COOLDOWN");

    // 5 wrong attempts lock out the OTP
    const wrongCode = h.sentEmails[0]?.extractedOtp === "000001" ? "000002" : "000001";
    for (let i = 0; i < 4; i += 1) {
      const wrong = await h.fetch(`${PORTAL}/api/v1/auth/email/verify-otp`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ email: "creator@example.com", code: wrongCode, intent: "web" }),
      });
      expect(wrong.status).toBe(400);
      expect(((await wrong.json()) as CloudApiFailure).error.code).toBe("OTP_INVALID");
    }
    const fifthWrong = await h.fetch(`${PORTAL}/api/v1/auth/email/verify-otp`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ email: "creator@example.com", code: wrongCode, intent: "web" }),
    });
    expect(fifthWrong.status).toBe(429);
    expect(((await fifthWrong.json()) as CloudApiFailure).error.code).toBe("OTP_TOO_MANY_ATTEMPTS");

    // Advance past cooldown -> request new OTP -> advance past 10m TTL -> OTP_EXPIRED
    h.clock.advanceSeconds(65);
    const req2 = await h.fetch(`${PORTAL}/api/v1/auth/email/request-otp`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        email: "creator@example.com",
        turnstileToken: "valid-turnstile-token",
        intent: "web",
      }),
    });
    expect(req2.status).toBe(200);
    const expiredCode = h.sentEmails[h.sentEmails.length - 1]!.extractedOtp!;

    h.clock.advanceSeconds(601);
    const expiredVerify = await h.fetch(`${PORTAL}/api/v1/auth/email/verify-otp`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ email: "creator@example.com", code: expiredCode, intent: "web" }),
    });
    expect(expiredVerify.status).toBe(410);
    expect(((await expiredVerify.json()) as CloudApiFailure).error.code).toBe("OTP_EXPIRED");
  });

  it("requires production Turnstile configuration and a verification bound to the portal", async () => {
    const h = makeHarness();
    const verification = vi.fn(async () => Response.json({ success: true, hostname: "other.example" }));
    const params = {
      env: h.env, token: "test-turnstile-token", portalOrigin: PORTAL, remoteIp: "192.0.2.1",
      deps: resolveDefaultRuntimeDeps({ fetchImpl: verification }),
    };
    const { TURNSTILE_SECRET_KEY: _unused, ...withoutSecret } = h.env;
    expect(await verifyTurnstileServerSide({ ...params, env: withoutSecret })).toMatchObject({ ok: false, code: "SERVICE_UNAVAILABLE" });
    expect(verification).not.toHaveBeenCalled();
    expect(await verifyTurnstileServerSide(params)).toMatchObject({ ok: false, code: "TURNSTILE_FAILED" });
    verification.mockResolvedValueOnce(Response.json({ success: true, hostname: "play.bigsmart.cc" }));
    expect(await verifyTurnstileServerSide(params)).toEqual({ ok: true });
  });

  it("blocks unsupported engines/profiles, SHA-256 tampering, secret leaks, SVG covers, and enforces immutable sandbox CSP & edge cache", async () => {
    const h = makeHarness();
    const { accessToken } = await signInDesktopViaEmailOtp(h, "builder@example.com");

    // 1. Rejects godot-4 & cross-origin-isolated
    const dummySha = await sha256Hex("hello");
    const godotResp = await h.fetch(`${PORTAL}/api/v1/publish/sessions`, {
      method: "POST",
      headers: { authorization: `Bearer ${accessToken}`, "content-type": "application/json" },
      body: JSON.stringify({
        manifest: {
          schemaVersion: 1,
          engineId: "godot-4",
          servingProfile: "standard-static",
          entry: "index.html",
          artifactDigestHex: dummySha,
          files: [{ path: "index.html", bytes: 5, sha256Hex: dummySha, contentType: "text/html" }],
          totalBytes: 5,
        },
        metadata: { title: "Godot Game", description: "", tags: [], visibility: "unlisted" },
      }),
    });
    expect(godotResp.status).toBe(400);
    expect(((await godotResp.json()) as CloudApiFailure).error.code).toBe("UNSUPPORTED_ENGINE");

    const coiResp = await h.fetch(`${PORTAL}/api/v1/publish/sessions`, {
      method: "POST",
      headers: { authorization: `Bearer ${accessToken}`, "content-type": "application/json" },
      body: JSON.stringify({
        manifest: {
          schemaVersion: 1,
          engineId: "phaser-2d",
          servingProfile: "cross-origin-isolated",
          entry: "index.html",
          artifactDigestHex: dummySha,
          files: [{ path: "index.html", bytes: 5, sha256Hex: dummySha, contentType: "text/html" }],
          totalBytes: 5,
        },
        metadata: { title: "COI Game", description: "", tags: [], visibility: "unlisted" },
      }),
    });
    expect(coiResp.status).toBe(400);
    expect(((await coiResp.json()) as CloudApiFailure).error.code).toBe("UNSUPPORTED_SERVING_PROFILE");

    // 2. Test SHA-256 tamper rejection, secret content scan blocking, and SVG cover blocking
    const indexBytes = new TextEncoder().encode("<!doctype html><html><body>ok</body></html>");
    const leakedJsBytes = new TextEncoder().encode(
      `const key = "sk-proj-1234567890abcdefghijklmnop"; console.log(key);`,
    );
    const svgCoverBytes = new TextEncoder().encode(
      `<svg xmlns="http://www.w3.org/2000/svg" width="320" height="180"><script>alert(1)</script></svg>`,
    );

    const indexSha = await sha256Hex(indexBytes);
    const leakedSha = await sha256Hex(leakedJsBytes);
    const svgSha = await sha256Hex(svgCoverBytes);
    const digest = await sha256Hex(`${indexSha}:${leakedSha}`);

    const sessResp = await h.fetch(`${PORTAL}/api/v1/publish/sessions`, {
      method: "POST",
      headers: { authorization: `Bearer ${accessToken}`, "content-type": "application/json" },
      body: JSON.stringify({
        manifest: {
          schemaVersion: 1,
          engineId: "phaser-2d",
          servingProfile: "standard-static",
          entry: "index.html",
          artifactDigestHex: digest,
          files: [
            { path: "index.html", bytes: indexBytes.byteLength, sha256Hex: indexSha, contentType: "text/html" },
            { path: "main.js", bytes: leakedJsBytes.byteLength, sha256Hex: leakedSha, contentType: "text/javascript" },
          ],
          totalBytes: indexBytes.byteLength + leakedJsBytes.byteLength,
        },
        metadata: { title: "Security Check", description: "", tags: [], visibility: "unlisted" },
        cover: { bytes: svgCoverBytes.byteLength, sha256Hex: svgSha, contentType: "image/png" },
      }),
    });
    expect(sessResp.status).toBe(201);
    const sess = ((await sessResp.json()) as CloudApiSuccess<CloudCreatePublishSessionResponse>).data;

    // Tampered content (same byte length, wrong SHA-256) rejected
    const tamperedIndex = new TextEncoder().encode("<!doctype html><html><body>NO</body></html>");
    expect(tamperedIndex.byteLength).toBe(indexBytes.byteLength);
    const tamperPut = await h.fetch(sess.uploadFiles[0]!.uploadUrl, {
      method: "PUT",
      headers: { authorization: `Bearer ${accessToken}`, "content-type": "text/html" },
      body: tamperedIndex,
    });
    expect(tamperPut.status).toBe(400);
    expect(((await tamperPut.json()) as CloudApiFailure).error.code).toBe("SHA256_MISMATCH");

    // Secret-bearing JS rejected with SECRET_CONTENT_BLOCKED & ZERO bytes stored in R2
    const secretPut = await h.fetch(sess.uploadFiles[1]!.uploadUrl, {
      method: "PUT",
      headers: { authorization: `Bearer ${accessToken}`, "content-type": "text/javascript" },
      body: leakedJsBytes,
    });
    expect(secretPut.status).toBe(400);
    const secretErr = (await secretPut.json()) as CloudApiFailure;
    expect(secretErr.error.code).toBe("SECRET_CONTENT_BLOCKED");
    expect(JSON.stringify(secretErr)).not.toContain("sk-proj-1234567890abcdefghijklmnop");

    // SVG masquerading as image/png rejected with COVER_INVALID
    const svgPut = await h.fetch(sess.coverUpload!.uploadUrl, {
      method: "PUT",
      headers: { authorization: `Bearer ${accessToken}`, "content-type": "image/png" },
      body: svgCoverBytes,
    });
    expect(svgPut.status).toBe(400);
    expect(((await svgPut.json()) as CloudApiFailure).error.code).toBe("COVER_INVALID");
    expect(h.bucket.objects.size).toBe(0);

    // Commit before uploading all files returns STAGING_INCOMPLETE
    const incompleteCommit = await h.fetch(sess.commitUrl, {
      method: "POST",
      headers: { authorization: `Bearer ${accessToken}` },
    });
    expect(incompleteCommit.status).toBe(400);
    expect(((await incompleteCommit.json()) as CloudApiFailure).error.code).toBe("STAGING_INCOMPLETE");

    // Abort cleans up session & frees quota
    const abortResp = await h.fetch(sess.abortUrl, {
      method: "DELETE",
      headers: { authorization: `Bearer ${accessToken}` },
    });
    expect(abortResp.status).toBe(200);

    // 3. Publish valid Phaser 2D (no wasm-unsafe-eval) and Three 3D (with wasm-unsafe-eval) + cover
    const game2d = await publishSimpleGame(h, {
      accessToken,
      engineId: "phaser-2d",
      visibility: "public",
      title: "Neon Runner 2D",
      withCover: true,
    });
    const game3d = await publishSimpleGame(h, {
      accessToken,
      engineId: "three-3d",
      visibility: "public",
      title: "Voxel Drift 3D",
    });

    // Staging keys were deleted after commit
    const stagingKeysLeft = Array.from(h.bucket.objects.keys()).filter((k) => k.startsWith("staging/"));
    expect(stagingKeysLeft).toHaveLength(0);

    // Sandbox headers for 2D: NO wasm-unsafe-eval; strict frame-ancestors + noindex + Edge Cache hit on 2nd fetch
    const r2GetsBefore = h.bucket.getCalls;
    const sb2dFirst = await h.fetch(`${game2d.sandboxOrigin}/`);
    expect(sb2dFirst.status).toBe(200);
    expect(sb2dFirst.headers.get("x-pm-cache")).toBe("MISS");
    const csp2d = sb2dFirst.headers.get("content-security-policy")!;
    expect(csp2d).toContain("default-src 'none'");
    expect(csp2d).toContain("script-src 'self'");
    expect(csp2d).not.toContain("wasm-unsafe-eval");
    expect(csp2d).toContain("worker-src 'none'");
    expect(csp2d).toContain(`frame-ancestors ${PORTAL}`);
    expect(sb2dFirst.headers.get("x-robots-tag")).toBe("noindex, nofollow, noarchive");
    expect(sb2dFirst.headers.get("cache-control")).toBe("no-store");
    expect(csp2d).toContain("sandbox allow-scripts allow-same-origin");
    expect(h.bucket.getCalls).toBe(r2GetsBefore + 1);

    // An entry cached by a previous deployment serves the same bytes under the current policy.
    const oldCache = (await h.cache.match(`${game2d.sandboxOrigin}/`))!;
    const oldHeaders = new Headers(oldCache.headers);
    oldHeaders.set("content-security-policy", `frame-ancestors ${PORTAL}`);
    await h.cache.put(`${game2d.sandboxOrigin}/`, new Response(oldCache.body, { headers: oldHeaders }));
    const sb2dSecond = await h.fetch(`${game2d.sandboxOrigin}/?assetVersion=2`);
    expect(sb2dSecond.status).toBe(200);
    expect(sb2dSecond.headers.get("x-pm-cache")).toBe("HIT");
    expect(sb2dSecond.headers.get("content-security-policy")).toContain(`frame-ancestors ${PORTAL} pressmake:`);
    expect(h.bucket.getCalls).toBe(r2GetsBefore + 1);

    // Sandbox headers for 3D: includes wasm-unsafe-eval
    const sb3d = await h.fetch(`${game3d.sandboxOrigin}/`);
    expect(sb3d.status).toBe(200);
    expect(sb3d.headers.get("content-security-policy")).toContain("script-src 'self' 'wasm-unsafe-eval'");

    // Cover image proxy serves validated PNG
    expect(game2d.coverUrl).toBeTruthy();
    const coverGet = await h.fetch(game2d.coverUrl!);
    expect(coverGet.status).toBe(200);
    expect(coverGet.headers.get("content-type")).toBe("image/png");

    // Attempt to mutate immutable artifact fields via PATCH returns 409 RELEASE_IMMUTABLE
    const mutateArtifact = await h.fetch(`${PORTAL}/api/v1/releases/${game2d.releaseId}`, {
      method: "PATCH",
      headers: { authorization: `Bearer ${accessToken}`, "content-type": "application/json" },
      body: JSON.stringify({ files: [] }),
    });
    expect(mutateArtifact.status).toBe(409);
    expect(((await mutateArtifact.json()) as CloudApiFailure).error.code).toBe("RELEASE_IMMUTABLE");
  });

  it("isolates unlisted releases with noindex, escapes HTML XSS, and serves static snapshot + indexed D1 cursor feed", async () => {
    const h = makeHarness();
    const { accessToken } = await signInDesktopViaEmailOtp(h, "square@example.com");

    // Publish unlisted game with XSS payload in title & description
    const unlisted = await publishSimpleGame(h, {
      accessToken,
      visibility: "unlisted",
      title: `<script>alert("xss")</script> Secret Demo`,
      description: `<img src=x onerror=alert(1)>`,
      tags: ["stealth"],
    });

    // Publish 3 public games with distinct timestamps for deterministic keyset cursor order
    h.clock.advanceSeconds(5);
    const pub1 = await publishSimpleGame(h, {
      accessToken,
      engineId: "phaser-2d",
      visibility: "public",
      title: "Alpha Pixel Quest",
      tags: ["arcade", "retro"],
    });
    h.clock.advanceSeconds(5);
    const pub2 = await publishSimpleGame(h, {
      accessToken,
      engineId: "three-3d",
      visibility: "public",
      title: "Beta Orbital Racer",
      tags: ["racing", "3d"],
    });
    h.clock.advanceSeconds(5);
    const pub3 = await publishSimpleGame(h, {
      accessToken,
      engineId: "phaser-2d",
      visibility: "public",
      title: "Gamma Rocket Arena",
      tags: ["arcade", "action"],
    });

    // Unlisted play shell has noindex header + meta tag + strict iframe sandbox + XSS escaped
    const playPage = await h.fetch(`${PORTAL}/g/${unlisted.releaseId}`);
    expect(playPage.status).toBe(200);
    expect(playPage.headers.get("x-robots-tag")).toBe("noindex, nofollow");
    const playHtml = await playPage.text();
    expect(playHtml).toContain('<meta name="robots" content="noindex, nofollow" />');
    expect(playHtml).toContain('sandbox="allow-scripts allow-same-origin"');
    expect(playHtml).toContain('referrerpolicy="no-referrer"');
    expect(playHtml).toContain("&lt;script&gt;alert(&quot;xss&quot;)&lt;/script&gt;");
    expect(playHtml).not.toContain('<script>alert("xss")</script>');
    expect(playHtml).toContain("data-open-report");

    // Default /api/v1/feed serves from prebuilt static R2 snapshot & excludes unlisted release
    const defaultFeed = await h.fetch(`${PORTAL}/api/v1/feed`);
    expect(defaultFeed.status).toBe(200);
    const defaultJson = (await defaultFeed.json()) as CloudApiSuccess<CloudFeedResponse>;
    expect(defaultJson.data.source).toBe("snapshot");
    const ids = defaultJson.data.items.map((i) => i.releaseId);
    expect(ids).toEqual([pub3.releaseId, pub2.releaseId, pub1.releaseId]);
    expect(ids).not.toContain(unlisted.releaseId);

    // Direct static snapshot CDN endpoint matches
    const snapResp = await h.fetch(`${PORTAL}/cdn/feed/snapshot.json`);
    expect(snapResp.status).toBe(200);
    const snapJson = (await snapResp.json()) as CloudCommunityFeedSnapshot;
    expect(snapJson.schemaVersion).toBe(1);
    expect(snapJson.items.map((i) => i.releaseId)).toEqual([pub3.releaseId, pub2.releaseId, pub1.releaseId]);

    // Indexed D1 keyset cursor pagination (`limit=2` -> page 1 + page 2)
    const page1Resp = await h.fetch(`${PORTAL}/api/v1/feed?limit=2`);
    const page1 = (await page1Resp.json()) as CloudApiSuccess<CloudFeedResponse>;
    expect(page1.data.source).toBe("d1");
    expect(page1.data.items.map((i) => i.releaseId)).toEqual([pub3.releaseId, pub2.releaseId]);
    expect(page1.data.nextCursor).toBeTruthy();

    const page2Resp = await h.fetch(
      `${PORTAL}/api/v1/feed?limit=2&cursor=${encodeURIComponent(page1.data.nextCursor!)}`,
    );
    const page2 = (await page2Resp.json()) as CloudApiSuccess<CloudFeedResponse>;
    expect(page2.data.source).toBe("d1");
    expect(page2.data.items.map((i) => i.releaseId)).toEqual([pub1.releaseId]);
    expect(page2.data.nextCursor).toBeNull();

    // Engine, tag, and search filters run on indexed D1
    const threeOnly = (
      (await (await h.fetch(`${PORTAL}/api/v1/feed?engine=three-3d`)).json()) as CloudApiSuccess<CloudFeedResponse>
    ).data;
    expect(threeOnly.items.map((i) => i.releaseId)).toEqual([pub2.releaseId]);

    const tagOnly = (
      (await (await h.fetch(`${PORTAL}/api/v1/feed?tag=arcade`)).json()) as CloudApiSuccess<CloudFeedResponse>
    ).data;
    expect(tagOnly.items.map((i) => i.releaseId)).toEqual([pub3.releaseId, pub1.releaseId]);

    const searchOnly = (
      (await (await h.fetch(`${PORTAL}/api/v1/feed?q=Rocket`)).json()) as CloudApiSuccess<CloudFeedResponse>
    ).data;
    expect(searchOnly.items.map((i) => i.releaseId)).toEqual([pub3.releaseId]);

    // Portal homepage SSR renders public games cleanly
    const homeResp = await h.fetch(`${PORTAL}/`);
    expect(homeResp.status).toBe(200);
    const homeHtml = await homeResp.text();
    expect(homeHtml).toContain("Gamma Rocket Arena");
    expect(homeHtml).not.toContain("Secret Demo");

    const snapshotUrl = `${PORTAL}/cdn/feed/snapshot.json`;
    const otherEdgeSnapshot = (await h.cache.match(snapshotUrl))!;
    const patched = await h.fetch(`${PORTAL}/api/v1/releases/${pub3.releaseId}`, {
      method: "PATCH",
      headers: { authorization: `Bearer ${accessToken}` },
      body: JSON.stringify({ visibility: "unlisted" }),
    });
    expect(patched.status).toBe(200);
    await h.cache.put(snapshotUrl, otherEdgeSnapshot);
    const refreshed = await h.fetch(snapshotUrl);
    expect(refreshed.headers.get("cache-control")).toBe("no-store");
    expect((await refreshed.json() as CloudCommunityFeedSnapshot).items.map((i) => i.releaseId))
      .not.toContain(pub3.releaseId);
    expect((await h.fetch(`${PORTAL}/g/${pub3.releaseId}`)).headers.get("x-robots-tag")).toBe("noindex, nofollow");
  });

  it("handles abuse reports on unlisted/public games, deduplication, auto-hide, admin takedown with cache/R2 purge & audit logs, restore, and author unpublish", async () => {
    const h = makeHarness();
    const author = await signInDesktopViaEmailOtp(h, "author@example.com");

    const unlisted = await publishSimpleGame(h, {
      accessToken: author.accessToken,
      visibility: "unlisted",
      title: "Private Test Build",
    });
    const publicGame = await publishSimpleGame(h, {
      accessToken: author.accessToken,
      visibility: "public",
      title: "Community Arcade Hit",
      withCover: true,
    });
    const authorDelGame = await publishSimpleGame(h, {
      accessToken: author.accessToken,
      visibility: "public",
      title: "Soon Unpublished",
    });

    // Warm edge cache for publicGame sandbox & cover
    expect((await h.fetch(`${publicGame.sandboxOrigin}/`)).status).toBe(200);
    expect((await h.fetch(`${publicGame.sandboxOrigin}/`)).headers.get("x-pm-cache")).toBe("HIT");
    expect((await h.fetch(publicGame.coverUrl!)).status).toBe(200);
    const otherEdgeAsset = (await h.cache.match(`${publicGame.sandboxOrigin}/`))!;
    const otherEdgeCover = (await h.cache.match(publicGame.coverUrl!))!;

    // 1. Report an UNLISTED release with normal category -> accepted, duplicate blocked
    const rpt1 = await h.fetch(`${PORTAL}/api/v1/releases/${unlisted.releaseId}/reports`, {
      method: "POST",
      headers: { "content-type": "application/json", "cf-connecting-ip": "203.0.113.1" },
      body: JSON.stringify({
        reason: "spam_or_broken",
        details: "Game hangs on load",
        turnstileToken: "valid-turnstile-token",
      }),
    });
    expect(rpt1.status).toBe(201);
    expect(((await rpt1.json()) as CloudApiSuccess<{ autoHidden: boolean }>).data.autoHidden).toBe(false);

    const dupRpt = await h.fetch(`${PORTAL}/api/v1/releases/${unlisted.releaseId}/reports`, {
      method: "POST",
      headers: { "content-type": "application/json", "cf-connecting-ip": "203.0.113.1" },
      body: JSON.stringify({
        reason: "spam_or_broken",
        details: "Duplicate attempt",
        turnstileToken: "valid-turnstile-token",
      }),
    });
    expect(dupRpt.status).toBe(409);
    expect(((await dupRpt.json()) as CloudApiFailure).error.code).toBe("REPORT_DUPLICATE");

    // 2. High-confidence report on publicGame immediately triggers auto-hide + cache purge + snapshot rebuild
    const highConfRpt = await h.fetch(`${PORTAL}/api/v1/releases/${publicGame.releaseId}/reports`, {
      method: "POST",
      headers: { "content-type": "application/json", "cf-connecting-ip": "203.0.113.2" },
      body: JSON.stringify({
        reason: "malware_or_phishing",
        details: "Attempts credential harvesting",
        turnstileToken: "valid-turnstile-token",
      }),
    });
    expect(highConfRpt.status).toBe(201);
    expect(((await highConfRpt.json()) as CloudApiSuccess<{ autoHidden: boolean }>).data.autoHidden).toBe(true);

    // Previously edge-cached sandbox immediately returns 423 Locked + Cache-Control: no-store
    await h.cache.put(`${publicGame.sandboxOrigin}/`, otherEdgeAsset);
    await h.cache.put(publicGame.coverUrl!, otherEdgeCover);
    const hiddenSandbox = await h.fetch(`${publicGame.sandboxOrigin}/`);
    expect(hiddenSandbox.status).toBe(423);
    expect(hiddenSandbox.headers.get("cache-control")).toBe("no-store");
    expect((await h.fetch(publicGame.coverUrl!)).status).toBe(423);

    const hiddenPlay = await h.fetch(`${PORTAL}/g/${publicGame.releaseId}`);
    expect(hiddenPlay.status).toBe(423);

    const feedWhileHidden = (
      (await (await h.fetch(`${PORTAL}/api/v1/feed`)).json()) as CloudApiSuccess<CloudFeedResponse>
    ).data;
    expect(feedWhileHidden.items.map((i) => i.releaseId)).not.toContain(publicGame.releaseId);

    // 3. Admin restore brings hidden game back to active & back into snapshot
    const adminHeaders = {
      authorization: `Bearer ${h.env.ADMIN_TOKEN}`,
      "content-type": "application/json",
    };
    const restoreResp = await h.fetch(
      `${PORTAL}/api/v1/admin/releases/${publicGame.releaseId}/restore`,
      {
        method: "POST",
        headers: adminHeaders,
        body: JSON.stringify({ reason: "Verified false positive after manual inspection" }),
      },
    );
    expect(restoreResp.status).toBe(200);
    expect((await h.fetch(`${publicGame.sandboxOrigin}/`)).status).toBe(200);
    // Warm cache again before takedown
    expect((await h.fetch(`${publicGame.sandboxOrigin}/`)).headers.get("x-pm-cache")).toBe("HIT");

    // 4. Author unpublishes their own game -> deletes R2 & purges cache
    const unpubResp = await h.fetch(`${PORTAL}/api/v1/releases/${authorDelGame.releaseId}`, {
      method: "DELETE",
      headers: { authorization: `Bearer ${author.accessToken}` },
    });
    expect(unpubResp.status).toBe(200);
    expect((await h.fetch(`${authorDelGame.sandboxOrigin}/`)).status).toBe(404);
    expect(
      Array.from(h.bucket.objects.keys()).filter((k) => k.startsWith(`releases/${authorDelGame.releaseId}/`)),
    ).toHaveLength(0);

    // 5. Admin one-click takedown: purges R2 assets, purges Edge Cache, suspends author, records immutable audit logs
    const takedownResp = await h.fetch(
      `${PORTAL}/api/v1/admin/releases/${publicGame.releaseId}/takedown`,
      {
        method: "POST",
        headers: adminHeaders,
        body: JSON.stringify({
          reason: "Confirmed malicious payload",
          purgeAssets: true,
          suspendAuthor: true,
        }),
      },
    );
    expect(takedownResp.status).toBe(200);
    const takedownJson = (await takedownResp.json()) as CloudApiSuccess<{
      status: string;
      assetsPurged: boolean;
      cachePurged: boolean;
      authorSuspended: boolean;
      auditLogId: string;
    }>;
    expect(takedownJson.data.status).toBe("taken_down");
    expect(takedownJson.data.assetsPurged).toBe(true);
    expect(takedownJson.data.cachePurged).toBe(true);
    expect(takedownJson.data.authorSuspended).toBe(true);

    // R2 objects deleted & cached sandbox URL immediately returns 451 + no-store
    expect(
      Array.from(h.bucket.objects.keys()).filter((k) => k.startsWith(`releases/${publicGame.releaseId}/`)),
    ).toHaveLength(0);
    const takenDownSandbox = await h.fetch(`${publicGame.sandboxOrigin}/`);
    expect(takenDownSandbox.status).toBe(451);
    expect(takenDownSandbox.headers.get("cache-control")).toBe("no-store");
    expect((await h.fetch(`${PORTAL}/g/${publicGame.releaseId}`)).status).toBe(451);

    // Cannot restore after assets were purged
    const restoreAfterPurge = await h.fetch(
      `${PORTAL}/api/v1/admin/releases/${publicGame.releaseId}/restore`,
      {
        method: "POST",
        headers: adminHeaders,
        body: JSON.stringify({ reason: "Attempting restore after purge" }),
      },
    );
    expect(restoreAfterPurge.status).toBe(409);

    // Suspended author's revoked session is rejected
    const authorAfterSuspend = await h.fetch(`${PORTAL}/api/v1/me/releases`, {
      headers: { authorization: `Bearer ${author.accessToken}` },
    });
    expect([401, 403]).toContain(authorAfterSuspend.status);

    // Immutable audit log records auto_hide, admin_restore, author_unpublish, account_suspend, admin_takedown
    const logsResp = await h.fetch(`${PORTAL}/api/v1/admin/audit-logs`, {
      headers: { authorization: `Bearer ${h.env.ADMIN_TOKEN}` },
    });
    expect(logsResp.status).toBe(200);
    const logsJson = (await logsResp.json()) as CloudApiSuccess<{ items: Array<{ action: string }> }>;
    const actions = logsJson.data.items.map((l) => l.action);
    expect(actions).toContain("auto_hide");
    expect(actions).toContain("admin_restore");
    expect(actions).toContain("author_unpublish");
    expect(actions).toContain("account_suspend");
    expect(actions).toContain("admin_takedown");
  });

  it("enforces account/IP quotas, global circuit breaker, and scheduled cron cleanup of expired staging uploads", async () => {
    // 1. Account daily quota + global circuit breaker
    const h = makeHarness({
      envOverrides: {
        QUOTA_DAILY_PUBLISHES_PER_ACCOUNT: "2",
        QUOTA_DAILY_PUBLISHES_PER_IP: "10",
        QUOTA_GLOBAL_DAILY_PUBLISHES: "3",
      },
    });
    const user1 = await signInDesktopViaEmailOtp(h, "u1@example.com", "198.51.100.1");
    const user2 = await signInDesktopViaEmailOtp(h, "u2@example.com", "198.51.100.2");

    await publishSimpleGame(h, { accessToken: user1.accessToken, title: "G1", ip: "198.51.100.1" });
    await publishSimpleGame(h, { accessToken: user1.accessToken, title: "G2", ip: "198.51.100.1" });

    // 3rd publish by user1 hits ACCOUNT_QUOTA_EXCEEDED (429)
    const html = new TextEncoder().encode("<html></html>");
    const sha = await sha256Hex(html);
    const quotaReqBody = JSON.stringify({
      manifest: {
        schemaVersion: 1,
        engineId: "phaser-2d",
        servingProfile: "standard-static",
        entry: "index.html",
        artifactDigestHex: sha,
        files: [{ path: "index.html", bytes: html.byteLength, sha256Hex: sha, contentType: "text/html" }],
        totalBytes: html.byteLength,
      },
      metadata: { title: "Overflow", description: "", tags: [], visibility: "unlisted" },
    });

    const acctQuotaResp = await h.fetch(`${PORTAL}/api/v1/publish/sessions`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${user1.accessToken}`,
        "content-type": "application/json",
        "cf-connecting-ip": "198.51.100.1",
      },
      body: quotaReqBody,
    });
    expect(acctQuotaResp.status).toBe(429);
    expect(((await acctQuotaResp.json()) as CloudApiFailure).error.code).toBe("ACCOUNT_QUOTA_EXCEEDED");

    // user2 uses 3rd global publish slot (staging only) -> 4th global attempt hits GLOBAL_CIRCUIT_OPEN (503)
    const reserveLastSlot = () => h.fetch(`${PORTAL}/api/v1/publish/sessions`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${user2.accessToken}`,
        "content-type": "application/json",
        "cf-connecting-ip": "198.51.100.2",
      },
      body: quotaReqBody,
    });
    const reservations = await Promise.all([reserveLastSlot(), reserveLastSlot(), reserveLastSlot()]);
    expect(reservations.map((r) => r.status).sort()).toEqual([201, 503, 503]);
    const u2SessResp = reservations.find((r) => r.status === 201)!;
    expect(u2SessResp.status).toBe(201);
    const u2Sess = ((await u2SessResp.json()) as CloudApiSuccess<CloudCreatePublishSessionResponse>).data;

    // Upload a staging file to R2 without committing
    const putStage = await h.fetch(u2Sess.uploadFiles[0]!.uploadUrl, {
      method: "PUT",
      headers: { authorization: `Bearer ${user2.accessToken}`, "content-type": "text/html" },
      body: html,
    });
    expect(putStage.status).toBe(200);
    expect(
      Array.from(h.bucket.objects.keys()).some((k) => k.startsWith(`staging/${u2Sess.sessionId}/`)),
    ).toBe(true);

    // Next publish attempt hits global circuit breaker (3/3 global publishes used)
    const circuitResp = await h.fetch(`${PORTAL}/api/v1/publish/sessions`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${user2.accessToken}`,
        "content-type": "application/json",
        "cf-connecting-ip": "198.51.100.2",
      },
      body: quotaReqBody,
    });
    expect(circuitResp.status).toBe(503);
    expect(((await circuitResp.json()) as CloudApiFailure).error.code).toBe("GLOBAL_CIRCUIT_OPEN");

    // Advance clock past staging TTL (1800s) and trigger scheduled cron cleanup
    h.clock.advanceSeconds(1850);
    await h.runScheduled();

    // Storage is reclaimed. Upload work already admitted still counts against the daily circuit breaker.
    expect(
      Array.from(h.bucket.objects.keys()).some((k) => k.startsWith(`staging/${u2Sess.sessionId}/`)),
    ).toBe(false);

    expect((await reserveLastSlot()).status).toBe(503);
    h.clock.advanceSeconds(86_400);
    const retryAfterCleanup = await h.fetch(`${PORTAL}/api/v1/publish/sessions`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${user2.accessToken}`,
        "content-type": "application/json",
        "cf-connecting-ip": "198.51.100.2",
      },
      body: quotaReqBody,
    });
    expect(retryAfterCleanup.status).toBe(201);
    const unusedSession = (await retryAfterCleanup.json() as CloudApiSuccess<CloudCreatePublishSessionResponse>).data;
    await Promise.all([1, 2].map(() => h.fetch(unusedSession.abortUrl, {
      method: "DELETE", headers: { authorization: `Bearer ${user2.accessToken}` },
    })));
    expect(h.db.sqlite.prepare("SELECT value FROM quota_counters WHERE scope_key = 'global' AND metric = 'publishes' ORDER BY window_key DESC LIMIT 1").get()?.value).toBe(0);
  });

  it("gives one commit exclusive ownership of staging and immutable release objects", async () => {
    const h = makeHarness();
    const { accessToken } = await signInDesktopViaEmailOtp(h, "commit-owner@example.com");
    const headers = { authorization: `Bearer ${accessToken}` };
    const started = Promise.withResolvers<CloudCreatePublishSessionResponse>();
    const resume = Promise.withResolvers<void>();
    const put = h.bucket.put.bind(h.bucket);
    const publishing = publishSimpleGame(h, {
      accessToken,
      beforeCommit(session) {
        vi.spyOn(h.bucket, "put").mockImplementationOnce(async (key, value, options) => {
          started.resolve(session);
          await resume.promise;
          return put(key, value, options);
        });
      },
    });
    const session = await Promise.race([started.promise, publishing.then(() => { throw new Error("Commit did not pause"); })]);
    try {
      const [commit, abort] = await Promise.all([
        h.fetch(session.commitUrl, { method: "POST", headers }),
        h.fetch(session.abortUrl, { method: "DELETE", headers }),
      ]);
      expect(commit.status).toBe(409);
      expect(await commit.json()).toMatchObject({
        ok: false, error: { code: "PUBLISH_COMMIT_IN_PROGRESS", retryable: true },
      });
      expect(abort.status).toBe(409);
      expect(await h.bucket.head(`staging/${session.sessionId}/files/index.html`)).not.toBeNull();
    } finally {
      resume.resolve();
    }
    const release = await publishing;
    expect((await h.fetch(`${release.sandboxOrigin}/`)).status).toBe(200);
    expect(await h.bucket.head(`staging/${session.sessionId}/files/index.html`)).toBeNull();
  });

  it("records a takedown before storage deletion and retries failed purges from cron", async () => {
    const h = makeHarness();
    const author = await signInDesktopViaEmailOtp(h, "purge-owner@example.com");
    const release = await publishSimpleGame(h, { accessToken: author.accessToken });
    const key = `releases/${release.releaseId}/files/index.html`;
    const snapshotUrl = `${PORTAL}/cdn/feed/snapshot.json`;
    await h.fetch(snapshotUrl);
    await h.fetch(`${release.sandboxOrigin}/`);

    vi.spyOn(h.bucket, "delete").mockRejectedValueOnce(new Error("Storage temporarily unavailable"));
    const takedown = await h.fetch(`${PORTAL}/api/v1/admin/releases/${release.releaseId}/takedown`, {
      method: "POST",
      headers: { authorization: `Bearer ${h.env.ADMIN_TOKEN}` },
      body: JSON.stringify({ reason: "Moderation decision", purgeAssets: true }),
    });
    expect(takedown.status).toBe(500);
    expect((await h.fetch(`${release.sandboxOrigin}/`)).status).toBe(451);
    expect(await h.bucket.head(key)).not.toBeNull();
    expect((await (await h.fetch(snapshotUrl)).json() as CloudCommunityFeedSnapshot).items).toHaveLength(0);
    expect(h.db.sqlite.prepare("SELECT action FROM moderation_audit_logs WHERE target_release_id = ?").get(release.releaseId)?.action).toBe("admin_takedown");
    expect(() => h.db.sqlite.prepare("UPDATE moderation_audit_logs SET reason = ?").run("changed")).toThrow(/append-only/);

    await h.runScheduled();
    expect(await h.bucket.head(key)).toBeNull();
    expect(h.db.sqlite.prepare("SELECT assets_purge_pending_at FROM releases WHERE release_id = ?").get(release.releaseId)?.assets_purge_pending_at).toBeNull();
  });

  it("catches secrets split across streaming chunks, blocks traversal/oversize streams, and serves nested assets with 304/HEAD", async () => {
    const h = makeHarness();
    const { accessToken } = await signInDesktopViaEmailOtp(h, "stream@example.com");

    // 1. Streaming secret split across two ReadableStream chunks is blocked before R2 write
    const indexBytes = new TextEncoder().encode("<!doctype html><html><body>Hi</body></html>");
    const chunkA = new TextEncoder().encode(`const token = "sk-proj-1234567890`);
    const chunkB = new TextEncoder().encode(`abcdefghijklmnop9999"; console.log(token);`);
    const combinedJs = new Uint8Array(chunkA.byteLength + chunkB.byteLength);
    combinedJs.set(chunkA, 0);
    combinedJs.set(chunkB, chunkA.byteLength);

    const indexSha = await sha256Hex(indexBytes);
    const jsSha = await sha256Hex(combinedJs);
    const digest = await sha256Hex(`${indexSha}:${jsSha}`);

    const createResp = await h.fetch(`${PORTAL}/api/v1/publish/sessions`, {
      method: "POST",
      headers: { authorization: `Bearer ${accessToken}`, "content-type": "application/json" },
      body: JSON.stringify({
        manifest: {
          schemaVersion: 1,
          engineId: "phaser-2d",
          servingProfile: "standard-static",
          entry: "index.html",
          artifactDigestHex: digest,
          files: [
            { path: "index.html", bytes: indexBytes.byteLength, sha256Hex: indexSha, contentType: "text/html" },
            { path: "assets/scripts/boot.js", bytes: combinedJs.byteLength, sha256Hex: jsSha, contentType: "text/javascript" },
          ],
          totalBytes: indexBytes.byteLength + combinedJs.byteLength,
        },
        metadata: { title: "Stream Scan", description: "", tags: [], visibility: "unlisted" },
      }),
    });
    expect(createResp.status).toBe(201);
    const sess = ((await createResp.json()) as CloudApiSuccess<CloudCreatePublishSessionResponse>).data;

    // Encoded traversal path on upload route rejected with PATH_UNSAFE
    const travResp = await h.fetch(
      `${PORTAL}/api/v1/publish/sessions/${sess.sessionId}/files/..%2F.env`,
      {
        method: "PUT",
        headers: { authorization: `Bearer ${accessToken}`, "content-type": "text/plain" },
        body: "SECRET=1",
      },
    );
    expect(travResp.status).toBe(400);
    expect(((await travResp.json()) as CloudApiFailure).error.code).toBe("PATH_UNSAFE");

    // Oversize stream rejected with SIZE_MISMATCH
    const oversized = new Uint8Array(indexBytes.byteLength + 10);
    const oversizeResp = await h.fetch(sess.uploadFiles[0]!.uploadUrl, {
      method: "PUT",
      headers: { authorization: `Bearer ${accessToken}`, "content-type": "text/html" },
      body: oversized,
    });
    expect(oversizeResp.status).toBe(400);
    expect(((await oversizeResp.json()) as CloudApiFailure).error.code).toBe("SIZE_MISMATCH");

    // Chunked stream with API key split right across chunk boundary is caught & never written to R2
    const splitStream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(chunkA);
        controller.enqueue(chunkB);
        controller.close();
      },
    });
    const splitResp = await h.fetch(sess.uploadFiles[1]!.uploadUrl, {
      method: "PUT",
      headers: { authorization: `Bearer ${accessToken}`, "content-type": "text/javascript" },
      body: splitStream,
      duplex: "half",
    } as RequestInit);
    expect(splitResp.status).toBe(400);
    expect(((await splitResp.json()) as CloudApiFailure).error.code).toBe("SECRET_CONTENT_BLOCKED");
    expect(h.bucket.objects.size).toBe(0);

    // 2. Valid nested assets publish + ETag 304 + HEAD support
    const game = await publishSimpleGame(h, {
      accessToken,
      visibility: "public",
      title: "Nested Assets Game",
      extraFiles: {
        "assets/levels/level1.json": {
          content: JSON.stringify({ waves: 3 }),
          contentType: "application/json",
        },
      },
    });
    const assetResp = await h.fetch(`${game.sandboxOrigin}/assets/levels/level1.json`);
    expect(assetResp.status).toBe(200);
    expect(assetResp.headers.get("content-type")).toBe("application/json; charset=utf-8");
    const etag = assetResp.headers.get("etag")!;
    expect(etag).toMatch(/^"sha256-[0-9a-f]{64}"$/);

    const notMod = await h.fetch(`${game.sandboxOrigin}/assets/levels/level1.json`, {
      headers: { "if-none-match": etag },
    });
    expect(notMod.status).toBe(304);

    const headResp = await h.fetch(`${game.sandboxOrigin}/assets/levels/level1.json`, {
      method: "HEAD",
    });
    expect(headResp.status).toBe(200);
    expect((await headResp.text()).length).toBe(0);
  });

  it("supports unlisted<->public metadata PATCH snapshot sync, version lineage guard, and /me/releases pagination", async () => {
    const h = makeHarness();
    const alice = await signInDesktopViaEmailOtp(h, "alice-v@example.com", "198.51.100.31");
    const bob = await signInDesktopViaEmailOtp(h, "bob-v@example.com", "198.51.100.32");

    // Publish v1 as unlisted under projectKey
    const html = new TextEncoder().encode("<!doctype html><html><body>v1</body></html>");
    const sha = await sha256Hex(html);
    const makeCreateBody = (opts: {
      title: string;
      visibility: "unlisted" | "public";
      parentReleaseId?: string;
      projectKey: string;
      revisionNumber: number;
    }) =>
      JSON.stringify({
        manifest: {
          schemaVersion: 1,
          engineId: "phaser-2d",
          servingProfile: "standard-static",
          entry: "index.html",
          artifactDigestHex: sha,
          files: [{ path: "index.html", bytes: html.byteLength, sha256Hex: sha, contentType: "text/html" }],
          totalBytes: html.byteLength,
        },
        metadata: {
          title: opts.title,
          description: "Versioned build",
          tags: ["puzzle"],
          visibility: opts.visibility,
          ...(opts.parentReleaseId ? { parentReleaseId: opts.parentReleaseId } : {}),
          projectKey: opts.projectKey,
          revisionNumber: opts.revisionNumber,
        },
      });

    const createAndCommit = async (token: string, body: string): Promise<CloudPublishedRelease> => {
      const c = await h.fetch(`${PORTAL}/api/v1/publish/sessions`, {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body,
      });
      expect(c.status).toBe(201);
      const s = ((await c.json()) as CloudApiSuccess<CloudCreatePublishSessionResponse>).data;
      const u = await h.fetch(s.uploadFiles[0]!.uploadUrl, {
        method: "PUT",
        headers: { authorization: `Bearer ${token}`, "content-type": "text/html" },
        body: html,
      });
      expect(u.status).toBe(200);
      const cm = await h.fetch(s.commitUrl, {
        method: "POST",
        headers: { authorization: `Bearer ${token}` },
      });
      expect(cm.status).toBe(201);
      return ((await cm.json()) as CloudApiSuccess<CloudPublishedRelease>).data;
    };

    const v1 = await createAndCommit(
      alice.accessToken,
      makeCreateBody({ title: "Puzzle V1", visibility: "unlisted", projectKey: "proj_puzzle", revisionNumber: 1 }),
    );
    h.clock.advanceSeconds(3);
    const v2 = await createAndCommit(
      alice.accessToken,
      makeCreateBody({
        title: "Puzzle V2",
        visibility: "unlisted",
        parentReleaseId: v1.releaseId,
        projectKey: "proj_puzzle",
        revisionNumber: 2,
      }),
    );
    expect(v2.parentReleaseId).toBe(v1.releaseId);

    // Bob cannot publish a child referencing Alice's release
    const crossAuthorParent = await h.fetch(`${PORTAL}/api/v1/publish/sessions`, {
      method: "POST",
      headers: { authorization: `Bearer ${bob.accessToken}`, "content-type": "application/json" },
      body: makeCreateBody({
        title: "Hijack",
        visibility: "unlisted",
        parentReleaseId: v1.releaseId,
        projectKey: "proj_puzzle",
        revisionNumber: 3,
      }),
    });
    expect(crossAuthorParent.status).toBe(403);

    // PATCH v2 from unlisted -> public adds it to snapshot and clears noindex; toggling back restores noindex
    const toPublic = await h.fetch(`${PORTAL}/api/v1/releases/${v2.releaseId}`, {
      method: "PATCH",
      headers: { authorization: `Bearer ${alice.accessToken}`, "content-type": "application/json" },
      body: JSON.stringify({ visibility: "public", title: "Puzzle V2 Public" }),
    });
    expect(toPublic.status).toBe(200);
    const feedPublic = (
      (await (await h.fetch(`${PORTAL}/api/v1/feed`)).json()) as CloudApiSuccess<CloudFeedResponse>
    ).data;
    expect(feedPublic.items.map((i) => i.releaseId)).toContain(v2.releaseId);
    expect((await h.fetch(`${PORTAL}/g/${v2.releaseId}`)).headers.get("x-robots-tag")).toBeNull();

    const backUnlisted = await h.fetch(`${PORTAL}/api/v1/releases/${v2.releaseId}`, {
      method: "PATCH",
      headers: { authorization: `Bearer ${alice.accessToken}`, "content-type": "application/json" },
      body: JSON.stringify({ visibility: "unlisted" }),
    });
    expect(backUnlisted.status).toBe(200);
    const feedAfterUnlist = (
      (await (await h.fetch(`${PORTAL}/api/v1/feed`)).json()) as CloudApiSuccess<CloudFeedResponse>
    ).data;
    expect(feedAfterUnlist.items.map((i) => i.releaseId)).not.toContain(v2.releaseId);
    expect((await h.fetch(`${PORTAL}/g/${v2.releaseId}`)).headers.get("x-robots-tag")).toBe("noindex, nofollow");

    // /api/v1/me/releases?projectKey=proj_puzzle&limit=1 paginates cleanly
    const mine1 = (
      (await (
        await h.fetch(`${PORTAL}/api/v1/me/releases?projectKey=proj_puzzle&limit=1`, {
          headers: { authorization: `Bearer ${alice.accessToken}` },
        })
      ).json()) as CloudApiSuccess<{ items: CloudPublishedRelease[]; nextCursor: string | null }>
    ).data;
    expect(mine1.items.map((i) => i.releaseId)).toEqual([v2.releaseId]);
    expect(mine1.nextCursor).toBeTruthy();

    const mine2 = (
      (await (
        await h.fetch(
          `${PORTAL}/api/v1/me/releases?projectKey=proj_puzzle&limit=1&cursor=${encodeURIComponent(mine1.nextCursor!)}`,
          { headers: { authorization: `Bearer ${alice.accessToken}` } },
        )
      ).json()) as CloudApiSuccess<{ items: CloudPublishedRelease[]; nextCursor: string | null }>
    ).data;
    expect(mine2.items.map((i) => i.releaseId)).toEqual([v1.releaseId]);
    expect(mine2.nextCursor).toBeNull();
  });

  it("enforces 3-report auto-hide threshold, admin RBAC, expired PKCE code, GitHub manual code page, IP quota, kill switch, and localhost dev topology", async () => {
    const h = makeHarness({
      envOverrides: {
        QUOTA_DAILY_PUBLISHES_PER_IP: "2",
      },
    });
    const author = await signInDesktopViaEmailOtp(h, "multi@example.com", "198.51.100.50");
    const unlistedWithCover = await publishSimpleGame(h, {
      accessToken: author.accessToken,
      visibility: "unlisted",
      title: "Unlisted Threshold Target",
      withCover: true,
      ip: "198.51.100.50",
    });

    // Warm cover cache & sandbox cache
    expect((await h.fetch(unlistedWithCover.coverUrl!)).status).toBe(200);
    expect((await h.fetch(`${unlistedWithCover.sandboxOrigin}/`)).status).toBe(200);

    // 3 distinct reporters submit normal reports -> 3rd triggers auto-hide on UNLISTED release + purges cover & sandbox cache
    for (const [idx, ip] of ["203.0.113.11", "203.0.113.12", "203.0.113.13"].entries()) {
      const r = await h.fetch(`${PORTAL}/api/v1/releases/${unlistedWithCover.releaseId}/reports`, {
        method: "POST",
        headers: { "content-type": "application/json", "cf-connecting-ip": ip },
        body: JSON.stringify({
          reason: "spam_or_broken",
          details: `Report #${idx + 1}`,
          turnstileToken: "valid-turnstile-token",
        }),
      });
      expect(r.status).toBe(201);
      const body = (await r.json()) as CloudApiSuccess<{ autoHidden: boolean }>;
      expect(body.data.autoHidden).toBe(idx === 2);
    }

    expect((await h.fetch(`${unlistedWithCover.sandboxOrigin}/`)).status).toBe(423);
    expect((await h.fetch(unlistedWithCover.coverUrl!)).status).toBe(423);

    // Non-admin cannot access /api/v1/admin/reports (403 ADMIN_REQUIRED); admin succeeds
    const nonAdmin = await h.fetch(`${PORTAL}/api/v1/admin/reports`, {
      headers: { authorization: `Bearer ${author.accessToken}` },
    });
    expect(nonAdmin.status).toBe(403);
    expect(((await nonAdmin.json()) as CloudApiFailure).error.code).toBe("ADMIN_REQUIRED");

    const adminReports = await h.fetch(
      `${PORTAL}/api/v1/admin/reports?status=open&releaseId=${unlistedWithCover.releaseId}`,
      { headers: { authorization: `Bearer ${h.env.ADMIN_TOKEN}` } },
    );
    expect(adminReports.status).toBe(200);
    expect(
      ((await adminReports.json()) as CloudApiSuccess<{ items: unknown[] }>).data.items.length,
    ).toBe(3);

    // GitHub Desktop OAuth without callback_port returns manual one-time code HTML page & expired code fails 410
    const verifier = "manual_code_verifier_0123456789_ABCDEFGHIJKLMNOPQRS";
    const challenge = await computePkceS256Challenge(verifier);
    const startNoPort = await h.fetch(
      `${PORTAL}/api/v1/auth/github/start?intent=desktop&state=manual_state_1234567890&code_challenge=${challenge}`,
    );
    expect(startNoPort.status).toBe(302);
    const st = new URL(startNoPort.headers.get("location")!).searchParams.get("state")!;
    const stCookie = cookiePairFromSetCookie(extractSetCookies(startNoPort)[0]!);

    const manualCb = await h.fetch(
      `${PORTAL}/api/v1/auth/github/callback?code=gh-code-bob&state=${encodeURIComponent(st)}`,
      { headers: { cookie: stCookie } },
    );
    expect(manualCb.status).toBe(200);
    expect(manualCb.headers.get("content-type")).toContain("text/html");
    const manualHtml = await manualCb.text();
    const extractedCode = /id="pm-desktop-code"[^>]*>([^<]+)</.exec(manualHtml)?.[1];
    expect(extractedCode).toBeTruthy();

    // Advance past 120s TTL -> 410 AUTH_CODE_EXPIRED
    h.clock.advanceSeconds(125);
    const expiredEx = await h.fetch(`${PORTAL}/api/v1/auth/desktop/exchange`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ code: extractedCode, codeVerifier: verifier }),
    });
    expect(expiredEx.status).toBe(410);
    expect(((await expiredEx.json()) as CloudApiFailure).error.code).toBe("AUTH_CODE_EXPIRED");

    // IP_QUOTA_EXCEEDED across distinct accounts sharing the same IP (limit = 2)
    const otherUser = await signInDesktopViaEmailOtp(h, "shared-ip@example.com", "198.51.100.50");
    await publishSimpleGame(h, { accessToken: otherUser.accessToken, title: "IP #2", ip: "198.51.100.50" });
    const html = new TextEncoder().encode("<html></html>");
    const sha = await sha256Hex(html);
    const ipOverflow = await h.fetch(`${PORTAL}/api/v1/publish/sessions`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${otherUser.accessToken}`,
        "content-type": "application/json",
        "cf-connecting-ip": "198.51.100.50",
      },
      body: JSON.stringify({
        manifest: {
          schemaVersion: 1,
          engineId: "phaser-2d",
          servingProfile: "standard-static",
          entry: "index.html",
          artifactDigestHex: sha,
          files: [{ path: "index.html", bytes: html.byteLength, sha256Hex: sha, contentType: "text/html" }],
          totalBytes: html.byteLength,
        },
        metadata: { title: "IP #3", description: "", tags: [], visibility: "unlisted" },
      }),
    });
    expect(ipOverflow.status).toBe(429);
    expect(((await ipOverflow.json()) as CloudApiFailure).error.code).toBe("IP_QUOTA_EXCEEDED");

    // Emergency kill switch GLOBAL_PUBLISH_DISABLED -> 503 GLOBAL_CIRCUIT_OPEN
    const hKilled = makeHarness({ envOverrides: { GLOBAL_PUBLISH_DISABLED: "true" } });
    const uKill = await signInDesktopViaEmailOtp(hKilled, "kill@example.com");
    const killResp = await hKilled.fetch(`${PORTAL}/api/v1/publish/sessions`, {
      method: "POST",
      headers: { authorization: `Bearer ${uKill.accessToken}`, "content-type": "application/json" },
      body: JSON.stringify({
        manifest: {
          schemaVersion: 1,
          engineId: "phaser-2d",
          servingProfile: "standard-static",
          entry: "index.html",
          artifactDigestHex: sha,
          files: [{ path: "index.html", bytes: html.byteLength, sha256Hex: sha, contentType: "text/html" }],
          totalBytes: html.byteLength,
        },
        metadata: { title: "Paused", description: "", tags: [], visibility: "unlisted" },
      }),
    });
    expect(killResp.status).toBe(503);
    expect(((await killResp.json()) as CloudApiFailure).error.code).toBe("GLOBAL_CIRCUIT_OPEN");

    // Localhost HTTP dev topology (`http://play.localhost:8787` + `g-{releaseId}.localhost:8787`)
    const hLocal = makeHarness({
      envOverrides: {
        PORTAL_ORIGIN: "http://play.localhost:8787",
        SANDBOX_HOST_PATTERN: "g-{releaseId}.localhost:8787",
        ALLOW_LOCALHOST_HTTP: "true",
      },
    });
    const localHealth = await hLocal.fetch("http://play.localhost:8787/api/v1/health");
    expect(localHealth.status).toBe(200);
    const localHealthJson = (await localHealth.json()) as CloudApiSuccess<{
      portalOrigin: string;
      sandboxHostPattern: string;
    }>;
    expect(localHealthJson.data.portalOrigin).toBe("http://play.localhost:8787");
    expect(localHealthJson.data.sandboxHostPattern).toBe("g-{releaseId}.localhost:8787");
  });

  it("applies migration 0003 with indexed queries, supports views/likes/latest sorting, week/month ranges, creator search, and mine=1 isolation", async () => {
    const h = makeHarness({ initialTimeIso: "2026-06-01T12:00:00.000Z" });

    // 1. Migration 0003 automatically applied + composite indexes verified (zero full-table scan)
    expect(h.db.appliedMigrations).toContain("0003_community_engagement.sql");
    const indexRows = h.db.sqlite
      .prepare("SELECT name FROM sqlite_master WHERE type = 'index'")
      .all() as Array<{ name: string }>;
    const indexNames = new Set(indexRows.map((r) => r.name));
    expect(indexNames.has("idx_releases_public_views")).toBe(true);
    expect(indexNames.has("idx_releases_public_likes")).toBe(true);
    expect(indexNames.has("idx_releases_public_engine_views")).toBe(true);
    expect(indexNames.has("idx_releases_public_engine_likes")).toBe(true);
    expect(indexNames.has("idx_release_likes_user")).toBe(true);
    expect(indexNames.has("idx_release_view_dedupe_bucket")).toBe(true);

    const viewsPlan = h.db.sqlite
      .prepare(
        `EXPLAIN QUERY PLAN
         SELECT r.release_id FROM releases r
         WHERE r.status = 'active' AND r.visibility = 'public'
         ORDER BY r.view_count DESC, r.published_at DESC, r.release_id DESC
         LIMIT 25`,
      )
      .all() as Array<{ detail: string }>;
    expect(viewsPlan.some((p) => p.detail.includes("idx_releases_public_views"))).toBe(true);

    const likesPlan = h.db.sqlite
      .prepare(
        `EXPLAIN QUERY PLAN
         SELECT r.release_id FROM releases r
         WHERE r.status = 'active' AND r.visibility = 'public'
         ORDER BY r.like_count DESC, r.published_at DESC, r.release_id DESC
         LIMIT 25`,
      )
      .all() as Array<{ detail: string }>;
    expect(likesPlan.some((p) => p.detail.includes("idx_releases_public_likes"))).toBe(true);

    // 2. Sign in Alice (GitHub with avatarUrl) and Bob (GitHub without avatarUrl)
    const signInGithubDesktop = async (code: string, state: string, verifier: string) => {
      const challenge = await computePkceS256Challenge(verifier);
      const start = await h.fetch(
        `${PORTAL}/api/v1/auth/github/start?intent=desktop&state=${state}&code_challenge=${challenge}&code_challenge_method=S256&callback_port=45999`,
      );
      expect(start.status).toBe(302);
      const oauthState = new URL(start.headers.get("location")!).searchParams.get("state")!;
      const oauthCookie = cookiePairFromSetCookie(extractSetCookies(start)[0]!);
      const cb = await h.fetch(
        `${PORTAL}/api/v1/auth/github/callback?code=${code}&state=${encodeURIComponent(oauthState)}`,
        { headers: { cookie: oauthCookie } },
      );
      expect(cb.status).toBe(302);
      const authCode = new URL(cb.headers.get("location")!).searchParams.get("code")!;
      const webCookie = extractSetCookies(cb)
        .find((c) => c.startsWith(`${CLOUD_COOKIE_NAMES.session}=`))
        ?.split(";")[0]!;
      const ex = await h.fetch(`${PORTAL}/api/v1/auth/desktop/exchange`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ code: authCode, codeVerifier: verifier }),
      });
      expect(ex.status).toBe(200);
      const exJson = (await ex.json()) as CloudApiSuccess<CloudDesktopExchangeResponse>;
      return {
        accessToken: exJson.data.accessToken,
        userId: exJson.data.user.id,
        webCookie,
      };
    };

    const alice = await signInGithubDesktop(
      "gh-code-alice",
      "state_alice_phase15_0001",
      "verifier_alice_phase15_0123456789_ABCDEFGHIJKLMN",
    );
    const bob = await signInGithubDesktop(
      "gh-code-bob",
      "state_bob_phase15_0002",
      "verifier_bob_phase15_0123456789_ABCDEFGHIJKLMNOP",
    );

    // Publish 4 releases across time buckets:
    // - oldGame: 40 days ago (Alice, public) -> 3 views, 1 like
    // - midGame: 15 days ago (Bob, public) -> 1 view, 2 likes
    // - newGame: 1 day ago (Alice, public) -> 2 views, 0 likes
    // - secretGame: 1 day ago (Alice, unlisted) -> MUST NEVER leak to public feeds
    h.clock.set(new Date("2026-04-22T12:00:00.000Z"));
    const oldGame = await publishSimpleGame(h, {
      accessToken: alice.accessToken,
      visibility: "public",
      title: "Ancient Ruin Explorer",
      description: "Classic 40-day-old dungeon crawler",
      engineId: "phaser-2d",
      tags: ["dungeon"],
      withCover: true,
    });

    h.clock.set(new Date("2026-05-17T12:00:00.000Z"));
    const midGame = await publishSimpleGame(h, {
      accessToken: bob.accessToken,
      visibility: "public",
      title: "Orbital Drift 3D",
      description: "Published 15 days ago by Bob",
      engineId: "three-3d",
      tags: ["racing"],
      withCover: true,
    });

    h.clock.set(new Date("2026-05-31T12:00:00.000Z"));
    const newGame = await publishSimpleGame(h, {
      accessToken: alice.accessToken,
      visibility: "public",
      title: "Neon Sky Dash",
      description: "Brand new arcade sprint <script>alert(1)</script>",
      engineId: "phaser-2d",
      tags: ["arcade"],
      withCover: true,
    });

    h.clock.set(new Date("2026-05-31T13:00:00.000Z"));
    const secretGame = await publishSimpleGame(h, {
      accessToken: alice.accessToken,
      visibility: "unlisted",
      title: "Alice Private Prototype",
      description: "Unlisted work in progress",
      engineId: "phaser-2d",
      tags: ["wip"],
    });

    // Advance "now" to 2026-06-01T12:00:00.000Z
    h.clock.set(new Date("2026-06-01T12:00:00.000Z"));

    // Record views: oldGame=3, newGame=2, midGame=1
    for (const ip of ["203.0.113.1", "203.0.113.2", "203.0.113.3"]) {
      const r = await h.fetch(`${PORTAL}/api/v1/releases/${oldGame.releaseId}/view`, {
        method: "POST",
        headers: { "content-type": "application/json", "cf-connecting-ip": ip },
        body: JSON.stringify({ source: "portal" }),
      });
      expect(r.status).toBe(200);
    }
    for (const ip of ["203.0.113.4", "203.0.113.5"]) {
      const r = await h.fetch(`${PORTAL}/api/v1/releases/${newGame.releaseId}/view`, {
        method: "POST",
        headers: { "content-type": "application/json", "cf-connecting-ip": ip },
        body: JSON.stringify({ source: "desktop_embed" }),
      });
      expect(r.status).toBe(200);
    }
    expect(
      (
        await h.fetch(`${PORTAL}/api/v1/releases/${midGame.releaseId}/view`, {
          method: "POST",
          headers: { "content-type": "application/json", "cf-connecting-ip": "203.0.113.6" },
          body: JSON.stringify({ source: "desktop_gallery" }),
        })
      ).status,
    ).toBe(200);

    // Record likes: midGame=2 (alice+bob), oldGame=1 (bob), newGame=0
    for (const token of [alice.accessToken, bob.accessToken]) {
      expect(
        (
          await h.fetch(`${PORTAL}/api/v1/releases/${midGame.releaseId}/like`, {
            method: "POST",
            headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
            body: "{}",
          })
        ).status,
      ).toBe(200);
    }
    expect(
      (
        await h.fetch(`${PORTAL}/api/v1/releases/${oldGame.releaseId}/like`, {
          method: "POST",
          headers: { authorization: `Bearer ${bob.accessToken}` },
        })
      ).status,
    ).toBe(200);

    // 3. Verify sort=latest, sort=views, sort=likes + cursor pagination + cross-sort cursor rejection
    const latestFeed = (
      (await (await h.fetch(`${PORTAL}/api/v1/feed?sort=latest`)).json()) as CloudApiSuccess<CloudFeedResponse>
    ).data;
    expect(latestFeed.items.map((i) => i.releaseId)).toEqual([
      newGame.releaseId,
      midGame.releaseId,
      oldGame.releaseId,
    ]);
    expect(latestFeed.items.map((i) => i.releaseId)).not.toContain(secretGame.releaseId);
    expect(latestFeed.items[0]?.authorAvatarUrl).toBe("https://avatars.githubusercontent.com/u/10001");
    expect(latestFeed.items[0]?.viewCount).toBe(2);
    expect(latestFeed.items[0]?.likeCount).toBe(0);

    // Authenticated default feed (hitting R2 snapshot on 2nd read) still overlays viewerHasLiked!
    const snapshotWithAuth = (
      (await (
        await h.fetch(`${PORTAL}/api/v1/feed`, {
          headers: { authorization: `Bearer ${alice.accessToken}` },
        })
      ).json()) as CloudApiSuccess<CloudFeedResponse>
    ).data;
    expect(snapshotWithAuth.source).toBe("snapshot");
    const aliceLikedMap = new Map(
      snapshotWithAuth.items.map((item) => [item.releaseId, item.viewerHasLiked]),
    );
    expect(aliceLikedMap.get(midGame.releaseId)).toBe(true);
    expect(aliceLikedMap.get(oldGame.releaseId)).toBe(false);
    expect(aliceLikedMap.get(newGame.releaseId)).toBe(false);

    // sort=views with cursor pagination (`limit=2`)
    const viewsP1 = (
      (await (await h.fetch(`${PORTAL}/api/v1/feed?sort=views&limit=2`)).json()) as CloudApiSuccess<CloudFeedResponse>
    ).data;
    expect(viewsP1.items.map((i) => i.releaseId)).toEqual([oldGame.releaseId, newGame.releaseId]);
    expect(viewsP1.nextCursor).toBeTruthy();

    const viewsP2 = (
      (await (
        await h.fetch(`${PORTAL}/api/v1/feed?sort=views&limit=2&cursor=${encodeURIComponent(viewsP1.nextCursor!)}`)
      ).json()) as CloudApiSuccess<CloudFeedResponse>
    ).data;
    expect(viewsP2.items.map((i) => i.releaseId)).toEqual([midGame.releaseId]);
    expect(viewsP2.nextCursor).toBeNull();

    // Cross-sort cursor (views cursor passed to sort=likes or sort=latest) rejected with 400
    const badCursorLikes = await h.fetch(
      `${PORTAL}/api/v1/feed?sort=likes&cursor=${encodeURIComponent(viewsP1.nextCursor!)}`,
    );
    expect(badCursorLikes.status).toBe(400);
    expect(((await badCursorLikes.json()) as CloudApiFailure).error.code).toBe("INVALID_REQUEST");

    // sort=likes order: midGame(2), oldGame(1), newGame(0)
    const likesFeed = (
      (await (await h.fetch(`${PORTAL}/api/v1/feed?sort=likes`)).json()) as CloudApiSuccess<CloudFeedResponse>
    ).data;
    expect(likesFeed.items.map((i) => i.releaseId)).toEqual([
      midGame.releaseId,
      oldGame.releaseId,
      newGame.releaseId,
    ]);

    // 4. Time range filtering (`range=week`, `range=month`, `range=all`)
    const weekFeed = (
      (await (await h.fetch(`${PORTAL}/api/v1/feed?range=week`)).json()) as CloudApiSuccess<CloudFeedResponse>
    ).data;
    expect(weekFeed.items.map((i) => i.releaseId)).toEqual([newGame.releaseId]);

    const monthFeed = (
      (await (await h.fetch(`${PORTAL}/api/v1/feed?range=month`)).json()) as CloudApiSuccess<CloudFeedResponse>
    ).data;
    expect(monthFeed.items.map((i) => i.releaseId)).toEqual([newGame.releaseId, midGame.releaseId]);

    const monthPage = await h.fetch(`${PORTAL}/api/v1/feed?range=month&limit=1`);
    const monthCursor = (await monthPage.json() as CloudApiSuccess<CloudFeedResponse>).data.nextCursor;
    expect(monthCursor).toBeTruthy();
    const monthNext = await h.fetch(`${PORTAL}/api/v1/feed?range=month&limit=1&cursor=${monthCursor}`);
    expect((await monthNext.json() as CloudApiSuccess<CloudFeedResponse>).data.items[0]?.releaseId).toBe(midGame.releaseId);
    for (const range of ["week", "all"]) {
      expect((await h.fetch(`${PORTAL}/api/v1/feed?range=${range}&cursor=${monthCursor}`)).status).toBe(400);
    }

    const allFeed = (
      (await (await h.fetch(`${PORTAL}/api/v1/feed?range=all`)).json()) as CloudApiSuccess<CloudFeedResponse>
    ).data;
    expect(allFeed.items.map((i) => i.releaseId)).toEqual([
      newGame.releaseId,
      midGame.releaseId,
      oldGame.releaseId,
    ]);

    // 5. Search `q` matches creator displayName and handle (while never leaking unlisted games)
    const byCreatorName = (
      (await (await h.fetch(`${PORTAL}/api/v1/feed?q=${encodeURIComponent("Bob Maker")}`)).json()) as CloudApiSuccess<CloudFeedResponse>
    ).data;
    expect(byCreatorName.items.map((i) => i.releaseId)).toEqual([midGame.releaseId]);

    const byCreatorHandle = (
      (await (await h.fetch(`${PORTAL}/api/v1/feed?q=alice-dev`)).json()) as CloudApiSuccess<CloudFeedResponse>
    ).data;
    expect(byCreatorHandle.items.map((i) => i.releaseId)).toEqual([newGame.releaseId, oldGame.releaseId]);
    expect(byCreatorHandle.items.map((i) => i.releaseId)).not.toContain(secretGame.releaseId);
    for (const q of ["%", "_", "\\"]) {
      const response = await h.fetch(`${PORTAL}/api/v1/feed?q=${encodeURIComponent(q)}&mine=false`);
      expect((await response.json() as CloudApiSuccess<CloudFeedResponse>).data.items).toEqual([]);
    }

    // 6. `mine=1` requires auth (401 UNAUTHORIZED), and when authenticated returns caller's public + unlisted active games only
    const mineAnon = await h.fetch(`${PORTAL}/api/v1/feed?mine=1`);
    expect(mineAnon.status).toBe(401);
    expect(((await mineAnon.json()) as CloudApiFailure).error.code).toBe("UNAUTHORIZED");

    const mineAlice = (
      (await (
        await h.fetch(`${PORTAL}/api/v1/feed?mine=1&sort=latest`, {
          headers: { authorization: `Bearer ${alice.accessToken}` },
        })
      ).json()) as CloudApiSuccess<CloudFeedResponse>
    ).data;
    expect(mineAlice.items.map((i) => i.releaseId)).toEqual([
      secretGame.releaseId,
      newGame.releaseId,
      oldGame.releaseId,
    ]);
    expect(mineAlice.items.map((i) => i.releaseId)).not.toContain(midGame.releaseId);

    // 7. Release detail `/api/v1/releases/:id` includes viewCount, likeCount, viewerHasLiked, authorAvatarUrl
    const detailResp = await h.fetch(`${PORTAL}/api/v1/releases/${oldGame.releaseId}`, {
      headers: { authorization: `Bearer ${bob.accessToken}` },
    });
    expect(detailResp.status).toBe(200);
    const detailJson = (await detailResp.json()) as CloudApiSuccess<CloudReleasePlayResponse>;
    expect(detailJson.data.available).toBe(true);
    if (detailJson.data.available) {
      expect(detailJson.data.release.viewCount).toBe(3);
      expect(detailJson.data.release.likeCount).toBe(1);
      expect(detailJson.data.release.viewerHasLiked).toBe(true);
      expect(detailJson.data.release.authorAvatarUrl).toBe(
        "https://avatars.githubusercontent.com/u/10001",
      );
    }

    // 8. Portal dark 4-column gallery HTML + XSS escaping + `/?mine=1` auth prompt vs signed-in cookie
    const galleryResp = await h.fetch(`${PORTAL}/?sort=views&range=month`);
    expect(galleryResp.status).toBe(200);
    expect(galleryResp.headers.get("x-frame-options")).toBe("DENY");
    expect(galleryResp.headers.get("content-security-policy")).toContain("frame-ancestors 'none'");
    expect(galleryResp.headers.get("content-security-policy")).toContain(
      "https://avatars.githubusercontent.com",
    );
    const galleryHtml = await galleryResp.text();
    expect(galleryHtml).toContain("最新");
    expect(galleryHtml).toContain("最多浏览");
    expect(galleryHtml).toContain("最多点赞");
    expect(galleryHtml).toContain("全部时间");
    expect(galleryHtml).toContain("本周");
    expect(galleryHtml).toContain("本月");
    expect(galleryHtml).toContain("全部类型");
    expect(galleryHtml).toContain("搜索作品或创作者");
    expect(galleryHtml).toContain("登录");
    expect(galleryHtml).toContain("grid-template-columns:repeat(4,minmax(0,1fr))");
    expect(galleryHtml).toContain("--c-bg:#0B0C0F");
    expect(galleryHtml).toContain("pm-art-hover");
    expect(galleryHtml).toContain("pm-play-glass");
    expect(galleryHtml).not.toContain("pm-engine-badge");
    expect(galleryHtml).not.toContain("pm-filter-bar");
    expect(galleryHtml).not.toContain("#7c3aed");
    expect(galleryHtml).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
    expect(galleryHtml).not.toContain("<script>alert(1)</script>");
    expect(galleryHtml).not.toContain("Alice Private Prototype");
    // Zero inline scripts
    expect(galleryHtml.match(/<script\b(?![^>]*\bsrc=)/gi)).toBeNull();

    const mineWebAnon = await h.fetch(`${PORTAL}/?mine=1`);
    expect(mineWebAnon.status).toBe(200);
    const mineWebAnonHtml = await mineWebAnon.text();
    expect(mineWebAnonHtml).toContain('data-mine-auth-prompt="true"');
    expect(mineWebAnonHtml).not.toContain("Alice Private Prototype");

    const mineWebAuthed = await h.fetch(`${PORTAL}/?mine=1`, {
      headers: { cookie: alice.webCookie },
    });
    expect(mineWebAuthed.status).toBe(200);
    const mineWebAuthedHtml = await mineWebAuthed.text();
    expect(mineWebAuthedHtml).toContain("Alice Private Prototype");
    expect(mineWebAuthedHtml).toContain("Neon Sky Dash");
    expect(mineWebAuthedHtml).not.toContain("Orbital Drift 3D");
    expect(mineWebAuthedHtml).toContain('id="pm-acct-pop"');
    expect(mineWebAuthedHtml).toContain("我的发布");
    expect(mineWebAuthedHtml).toContain("全部社区作品");
    expect(mineWebAuthedHtml).toContain("退出登录");
    expect(mineWebAuthedHtml).toContain("仅看我的发布");
    expect(mineWebAuthedHtml).not.toContain("#7c3aed");
  });

  it("enforces atomic idempotent like/unlike, 30-min anti-spam view deduplication, salted hashes, and engagement rate limits", async () => {
    const h = makeHarness({
      envOverrides: {
        QUOTA_LIKE_ACTIONS_PER_ACCOUNT_PER_HOUR: "4",
        QUOTA_LIKE_ACTIONS_PER_IP_PER_HOUR: "10",
        QUOTA_VIEW_RECORDS_PER_IP_PER_HOUR: "3",
        QUOTA_VIEW_RECORDS_PER_ACCOUNT_PER_HOUR: "10",
      },
    });
    const author = await signInDesktopViaEmailOtp(h, "engage-author@example.com", "198.51.100.70");
    const player = await signInDesktopViaEmailOtp(h, "engage-player@example.com", "198.51.100.71");
    const game = await publishSimpleGame(h, {
      accessToken: author.accessToken,
      visibility: "public",
      title: "Engagement Arena",
      ip: "198.51.100.70",
    });

    // 1. Unauthenticated like rejected with 401 UNAUTHORIZED
    const anonLike = await h.fetch(`${PORTAL}/api/v1/releases/${game.releaseId}/like`, {
      method: "POST",
    });
    expect(anonLike.status).toBe(401);
    expect(((await anonLike.json()) as CloudApiFailure).error.code).toBe("UNAUTHORIZED");

    // 2. Concurrent POST /like is strictly atomic & idempotent (never double-increments)
    const doLike = () =>
      h.fetch(`${PORTAL}/api/v1/releases/${game.releaseId}/like`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${player.accessToken}`,
          "content-type": "application/json",
          "cf-connecting-ip": "198.51.100.71",
        },
        body: "{}",
      });
    const likeResps = await Promise.all([doLike(), doLike()]);
    expect(likeResps.map((r) => r.status)).toEqual([200, 200]);
    const likePayloads = (await Promise.all(
      likeResps.map((r) => r.json()),
    )) as CloudApiSuccess<CloudToggleLikeResponse>[];
    expect(likePayloads.map((p) => p.data.changed).sort()).toEqual([false, true]);
    expect(likePayloads.every((p) => p.data.liked && p.data.viewerHasLiked && p.data.likeCount === 1)).toBe(true);

    // 3. Concurrent DELETE /like is strictly atomic & never drops below 0
    const doUnlike = () =>
      h.fetch(`${PORTAL}/api/v1/releases/${game.releaseId}/like`, {
        method: "DELETE",
        headers: {
          authorization: `Bearer ${player.accessToken}`,
          "cf-connecting-ip": "198.51.100.71",
        },
      });
    const unlikeResps = await Promise.all([doUnlike(), doUnlike()]);
    expect(unlikeResps.map((r) => r.status)).toEqual([200, 200]);
    const unlikePayloads = (await Promise.all(
      unlikeResps.map((r) => r.json()),
    )) as CloudApiSuccess<CloudToggleLikeResponse>[];
    expect(unlikePayloads.map((p) => p.data.changed).sort()).toEqual([false, true]);
    expect(unlikePayloads.every((p) => !p.data.liked && !p.data.viewerHasLiked && p.data.likeCount === 0)).toBe(true);

    // 4. 5th like action in same hour exceeds QUOTA_LIKE_ACTIONS_PER_ACCOUNT_PER_HOUR (4) -> 429 LIKE_RATE_LIMITED
    const rateLimitedLike = await doLike();
    expect(rateLimitedLike.status).toBe(429);
    expect(((await rateLimitedLike.json()) as CloudApiFailure).error.code).toBe("LIKE_RATE_LIMITED");

    // 5. Cookie-authenticated writes require the exact portal Origin.
    for (const [action, method] of [["like", "POST"], ["like", "DELETE"], ["view", "POST"]]) {
      for (const origin of [undefined, "null", `https://g-${game.releaseId}.bigsmart.cc`]) {
        const response = await h.fetch(`${PORTAL}/api/v1/releases/${game.releaseId}/${action}`, {
          method,
          headers: { cookie: player.sessionCookie, ...(origin !== undefined ? { origin } : {}) },
        });
        expect(response.status).toBe(403);
      }
    }

    // 6. Concurrent anonymous POST /view deduplicates within 30-min window & never stores plaintext IP
    const viewerIp = "203.0.113.88";
    const sendView = (nonce: string) =>
      h.fetch(`${PORTAL}/api/v1/releases/${game.releaseId}/view`, {
        method: "POST",
        headers: { "content-type": "application/json", "cf-connecting-ip": viewerIp },
        body: JSON.stringify({ source: "portal", sessionNonce: nonce }),
      });
    const viewResps = await Promise.all([sendView("sess_nonce_aaaa1111"), sendView("sess_nonce_bbbb2222")]);
    expect(viewResps.map((r) => r.status)).toEqual([200, 200]);
    const viewPayloads = (await Promise.all(
      viewResps.map((r) => r.json()),
    )) as CloudApiSuccess<CloudRecordViewResponse>[];
    expect(viewPayloads.map((p) => p.data.counted).sort()).toEqual([false, true]);
    expect(viewPayloads.every((p) => p.data.viewCount === 1 && p.data.dedupeWindowSeconds === 1800)).toBe(true);

    const dedupeRows = h.db.sqlite
      .prepare("SELECT viewer_hash FROM release_view_dedupe WHERE release_id = ?")
      .all(game.releaseId) as Array<{ viewer_hash: string }>;
    expect(dedupeRows).toHaveLength(1);
    expect(dedupeRows[0]!.viewer_hash).toMatch(/^[0-9a-f]{64}$/);
    expect(dedupeRows[0]!.viewer_hash).not.toContain(viewerIp);

    // 7. Advancing past the 30-minute window allows the same viewer to count again (3rd request within hour)
    h.clock.advanceSeconds(1801);
    const nextWindowView = await sendView("sess_nonce_cccc3333");
    expect(nextWindowView.status).toBe(200);
    const nextWindowJson = (await nextWindowView.json()) as CloudApiSuccess<CloudRecordViewResponse>;
    expect(nextWindowJson.data.counted).toBe(true);
    expect(nextWindowJson.data.viewCount).toBe(2);

    // 8. 4th view request from same IP in same hour hits QUOTA_VIEW_RECORDS_PER_IP_PER_HOUR (3) -> 429 VIEW_RATE_LIMITED
    const viewRateLimited = await sendView("sess_nonce_dddd4444");
    expect(viewRateLimited.status).toBe(429);
    expect(((await viewRateLimited.json()) as CloudApiFailure).error.code).toBe("VIEW_RATE_LIMITED");

    // 9. Authenticated view deduplicates by user id across different IPs
    const authedView1 = await h.fetch(`${PORTAL}/api/v1/releases/${game.releaseId}/view`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${author.accessToken}`,
        "content-type": "application/json",
        "cf-connecting-ip": "203.0.113.90",
      },
      body: JSON.stringify({ source: "desktop_embed" }),
    });
    expect(((await authedView1.json()) as CloudApiSuccess<CloudRecordViewResponse>).data).toMatchObject({
      counted: true,
      viewCount: 3,
    });
    const authedView2 = await h.fetch(`${PORTAL}/api/v1/releases/${game.releaseId}/view`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${author.accessToken}`,
        "content-type": "application/json",
        "cf-connecting-ip": "203.0.113.91",
      },
      body: JSON.stringify({ source: "desktop_embed" }),
    });
    expect(((await authedView2.json()) as CloudApiSuccess<CloudRecordViewResponse>).data).toMatchObject({
      counted: false,
      viewCount: 3,
    });

    // 10. Inactive releases return 404/423/451 on like and view
    const missingLike = await h.fetch(`${PORTAL}/api/v1/releases/aaaaaaaaaaaa1234/like`, {
      method: "POST",
      headers: { authorization: `Bearer ${author.accessToken}` },
    });
    expect(missingLike.status).toBe(404);
    expect(((await missingLike.json()) as CloudApiFailure).error.code).toBe("RELEASE_NOT_FOUND");

    const hideRpt = await h.fetch(`${PORTAL}/api/v1/releases/${game.releaseId}/reports`, {
      method: "POST",
      headers: { "content-type": "application/json", "cf-connecting-ip": "203.0.113.99" },
      body: JSON.stringify({
        reason: "malware_or_phishing",
        details: "Trigger hidden state for engagement check",
        turnstileToken: "valid-turnstile-token",
      }),
    });
    expect(hideRpt.status).toBe(201);
    const hiddenLike = await h.fetch(`${PORTAL}/api/v1/releases/${game.releaseId}/like`, {
      method: "POST",
      headers: { authorization: `Bearer ${author.accessToken}`, "cf-connecting-ip": "198.51.100.70" },
    });
    expect(hiddenLike.status).toBe(423);
    expect(((await hiddenLike.json()) as CloudApiFailure).error.code).toBe("RELEASE_HIDDEN");
    const hiddenView = await h.fetch(`${PORTAL}/api/v1/releases/${game.releaseId}/view`, {
      method: "POST",
      headers: { "content-type": "application/json", "cf-connecting-ip": "203.0.113.92" },
      body: JSON.stringify({ source: "portal" }),
    });
    expect(hiddenView.status).toBe(423);
    expect(((await hiddenView.json()) as CloudApiFailure).error.code).toBe("RELEASE_HIDDEN");

    const takedown = await h.fetch(`${PORTAL}/api/v1/admin/releases/${game.releaseId}/takedown`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${h.env.ADMIN_TOKEN}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ reason: "Test takedown engagement rejection", purgeAssets: false, suspendAuthor: false }),
    });
    expect(takedown.status).toBe(200);
    const takenDownLike = await h.fetch(`${PORTAL}/api/v1/releases/${game.releaseId}/like`, {
      method: "POST",
      headers: { authorization: `Bearer ${author.accessToken}`, "cf-connecting-ip": "198.51.100.70" },
    });
    expect(takenDownLike.status).toBe(451);
    expect(((await takenDownLike.json()) as CloudApiFailure).error.code).toBe("RELEASE_TAKEN_DOWN");
    const takenDownView = await h.fetch(`${PORTAL}/api/v1/releases/${game.releaseId}/view`, {
      method: "POST",
      headers: { "content-type": "application/json", "cf-connecting-ip": "203.0.113.93" },
      body: JSON.stringify({ source: "portal" }),
    });
    expect(takenDownView.status).toBe(451);
    expect(((await takenDownView.json()) as CloudApiFailure).error.code).toBe("RELEASE_TAKEN_DOWN");

    // 11. Scheduled cleanup purges stale view dedupe rows older than 24h
    h.clock.advanceSeconds(90_000);
    await h.runScheduled();
    const dedupeAfterCleanup = h.db.sqlite
      .prepare("SELECT COUNT(*) AS cnt FROM release_view_dedupe")
      .get() as { cnt: number };
    expect(dedupeAfterCleanup.cnt).toBe(0);
    const staleCounters = h.db.sqlite
      .prepare("SELECT COUNT(*) AS cnt FROM quota_counters WHERE metric IN ('like_actions', 'view_records')")
      .get() as { cnt: number };
    expect(staleCounters.cnt).toBe(0);
  });

  it("enforces all 3 desktop embed cloud security header policies (/cdn/covers, /g/:id?embed=1, /g/:id, g-{id})", async () => {
    const h = makeHarness();
    const author = await signInDesktopViaEmailOtp(h, "embed-sec@example.com");
    const pubGame = await publishSimpleGame(h, {
      accessToken: author.accessToken,
      visibility: "public",
      title: "Embed Policy Game",
      withCover: true,
    });
    const unlistedGame = await publishSimpleGame(h, {
      accessToken: author.accessToken,
      visibility: "unlisted",
      title: "Unlisted Embed Target",
      withCover: true,
    });

    // 1. `/cdn/covers/{id}.png` uses CORP: cross-origin (both MISS and HIT) + noindex for unlisted
    const coverMiss = await h.fetch(pubGame.coverUrl!);
    expect(coverMiss.status).toBe(200);
    expect(coverMiss.headers.get("cross-origin-resource-policy")).toBe("cross-origin");
    expect(coverMiss.headers.get("x-content-type-options")).toBe("nosniff");
    expect(coverMiss.headers.get("x-robots-tag")).toBeNull();

    const coverHit = await h.fetch(pubGame.coverUrl!);
    expect(coverHit.status).toBe(200);
    expect(coverHit.headers.get("cross-origin-resource-policy")).toBe("cross-origin");
    expect(coverHit.headers.get("x-content-type-options")).toBe("nosniff");

    const unlistedCover = await h.fetch(unlistedGame.coverUrl!);
    expect(unlistedCover.status).toBe(200);
    expect(unlistedCover.headers.get("cross-origin-resource-policy")).toBe("cross-origin");
    expect(unlistedCover.headers.get("x-robots-tag")).toBe("noindex, nofollow");

    // 2. `/g/:id?embed=1` renders chromeless embed shell with `frame-ancestors pressmake:`, NO X-Frame-Options, and noindex
    const embedResp = await h.fetch(`${PORTAL}/g/${pubGame.releaseId}?embed=1`);
    expect(embedResp.status).toBe(200);
    expect(embedResp.headers.get("x-frame-options")).toBeNull();
    expect(embedResp.headers.get("x-robots-tag")).toBe("noindex, nofollow");
    const embedCsp = embedResp.headers.get("content-security-policy")!;
    expect(embedCsp).toContain("frame-ancestors pressmake:");
    expect(embedCsp).toContain("connect-src 'none'");
    expect(embedCsp).toContain("form-action 'none'");
    expect(embedCsp).toContain(`frame-src ${pubGame.sandboxOrigin}`);
    expect(embedCsp).not.toContain("challenges.cloudflare.com");
    const embedHtml = await embedResp.text();
    expect(embedHtml).toContain('id="pm-embed-iframe"');
    expect(embedHtml).toContain(`src="${pubGame.sandboxOrigin}/index.html"`);
    expect(embedHtml).toContain('sandbox="allow-scripts allow-same-origin"');
    expect(embedHtml).not.toContain("pm-nav");
    expect(embedHtml.match(/<script\b/gi)).toBeNull();

    const playPath = `/g/${pubGame.releaseId}`;
    const signedInPlay = await h.fetch(`${PORTAL}${playPath}`, {
      headers: { cookie: author.sessionCookie },
    });
    const signedInHtml = await signedInPlay.text();
    expect(signedInHtml).toContain('data-popover-toggle="pm-acct-pop"');
    expect(signedInHtml).toContain('href="/?mine=1"');
    expect(signedInHtml).toContain('data-logout-btn="true"');

    // 3. Normal `/g/:id` (and `/g/:id?embed=2`) strictly keeps `X-Frame-Options: DENY` + `frame-ancestors 'none'`
    for (const search of ["", "?embed=2", "?embed=1&embed=0", "?embed=1&extra=1", "?embed=%31"]) {
      const playUrl = `${PORTAL}/g/${pubGame.releaseId}${search}`;
      const normalPlay = await h.fetch(playUrl);
      expect(normalPlay.status).toBe(200);
      expect(normalPlay.headers.get("x-frame-options")).toBe("DENY");
      const playCsp = normalPlay.headers.get("content-security-policy")!;
      expect(playCsp).toContain("frame-ancestors 'none'");
      expect(playCsp).toContain(`frame-src ${pubGame.sandboxOrigin}`);
      expect(playCsp).toContain("https://challenges.cloudflare.com");
      const playHtml = await normalPlay.text();
      expect(playHtml).toContain(`data-play-release-id="${pubGame.releaseId}"`);
      expect(playHtml).toContain(`data-like-release-id="${pubGame.releaseId}"`);
      expect(playHtml).toContain("data-play-view-count");
      expect(playHtml).toContain("data-open-report");
      expect(playHtml).toContain("pm-play-nav");
      expect(playHtml).toContain("pm-cinema-stage");
      expect(playHtml).toContain('id="pm-report-modal"');
      expect(playHtml).toContain('data-popover-toggle="pm-login-pop"');
      expect(playHtml).toContain(`return_to=${encodeURIComponent(playPath)}`);
      expect(playHtml).toContain('src="/assets/portal-client.js?v=3"');
      expect(playHtml).not.toContain('src="https://challenges.cloudflare.com/turnstile/');
      expect(playHtml).toContain('data-report-turnstile data-sitekey="test-turnstile-site-key"');
      expect(playHtml.match(/<script\b(?![^>]*\bsrc=)/gi)).toBeNull();
      expect(playHtml.match(/\son[a-z]+\s*=/gi)).toBeNull();
    }

    // 4. Sandbox `g-{id}` maintains `frame-ancestors PORTAL pressmake:` + `CORP: same-origin`
    const sandboxResp = await h.fetch(`${pubGame.sandboxOrigin}/`);
    expect(sandboxResp.status).toBe(200);
    expect(sandboxResp.headers.get("cross-origin-resource-policy")).toBe("same-origin");
    expect(sandboxResp.headers.get("x-robots-tag")).toBe("noindex, nofollow, noarchive");
    expect(sandboxResp.headers.get("content-security-policy")).toContain(
      `frame-ancestors ${PORTAL} pressmake:`,
    );

    // 5. Portal client script parses as valid JS and contains like, view, and #report auto-open wiring
    const clientJs = await (await h.fetch(`${PORTAL}/assets/portal-client.js?v=3`)).text();
    expect(() => new Function(clientJs)).not.toThrow();
    expect(clientJs).toContain("/like");
    expect(clientJs).toContain("/view");
    expect(clientJs).toContain("#report");

    // 6. Untrusted author avatar URLs in DB are never rendered as <img src> on portal SSR
    h.db.sqlite
      .prepare("UPDATE users SET display_name = ? WHERE id = ?")
      .run('Creator "<Name>" & Friends', author.userId);
    const setAvatar = h.db.sqlite.prepare("UPDATE users SET avatar_url = ? WHERE id = ?");
    for (const avatarUrl of ["https://evil.example/pixel.png", "javascript:invalid-avatar"]) {
      setAvatar.run(avatarUrl, author.userId);
      const homeWithBadAvatar = await (await h.fetch(`${PORTAL}/?sort=views`)).text();
      expect(homeWithBadAvatar).not.toContain(avatarUrl);
      expect(homeWithBadAvatar).toContain("pm-avatar-fallback");
      expect(homeWithBadAvatar).toContain("Creator &quot;&lt;Name&gt;&quot; &amp; Friends");
    }
    const search = new URLSearchParams({ q: '"<search>&' });
    const searchHtml = await (await h.fetch(`${PORTAL}/?${search}`)).text();
    expect(searchHtml).toContain('value="&quot;&lt;search&gt;&amp;"');
  });
});

describe("external portal client", () => {
  it("serializes likes by release, prompts on unauthorized, and keeps failed logout retryable", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>();
    const navigate = vi.fn();
    const toast = { textContent: "", hidden: true, dataset: {} };
    const makeLikeButton = () => {
      const attrs = new Map([["data-like-release-id", "release0000001"]]);
      return {
        attrs,
        getAttribute: (name: string) => attrs.get(name),
        setAttribute: (name: string, value: string) => attrs.set(name, value),
        removeAttribute: (name: string) => attrs.delete(name),
        querySelector: () => null,
        classList: { add: vi.fn(), remove: vi.fn() },
      };
    };
    const likeA = makeLikeButton();
    const likeB = makeLikeButton();
    const click = startPortalClient({
      fetch,
      window: { location: { assign: navigate } },
      ids: { "pm-toast": toast },
      groups: { "[data-like-release-id]": [likeA, likeB] },
    });

    fetch.mockResolvedValueOnce(new Response("Sign in", { status: 401 }));
    click("[data-like-release-id]", likeA);
    click("[data-like-release-id]", likeB);
    expect(fetch).toHaveBeenCalledTimes(1);
    await vi.waitFor(() => expect(likeA.attrs.has("data-pending")).toBe(false));
    expect(toast.textContent).toContain("请先登录");

    fetch.mockResolvedValueOnce(Response.json({ ok: true, data: { liked: true, likeCount: 3 } }));
    click("[data-like-release-id]", likeB);
    await vi.waitFor(() => expect(likeB.attrs.has("data-pending")).toBe(false));
    for (const button of [likeA, likeB]) {
      expect(button.attrs.get("aria-pressed")).toBe("true");
      expect(button.attrs.get("data-like-count")).toBe("3");
    }

    const logout = { disabled: false };
    fetch.mockResolvedValueOnce(new Response(null, { status: 503 }));
    click("[data-logout-btn]", logout);
    click("[data-logout-btn]", logout);
    expect(fetch).toHaveBeenCalledTimes(3);
    await vi.waitFor(() => expect(logout.disabled).toBe(false));
    expect(navigate).not.toHaveBeenCalled();
    expect(toast.textContent).toContain("退出登录失败");
    fetch.mockResolvedValueOnce(new Response(null, { status: 204 }));
    click("[data-logout-btn]", logout);
    await vi.waitFor(() => expect(navigate).toHaveBeenCalledWith("/"));
  });

  it("mounts report verification on demand and renews the token after submitting", async () => {
    const endpoint = "/api/v1/releases/release0000001/reports";
    const token = { value: "" };
    const widget = { clientWidth: 360, getAttribute: () => "report-site-key" };
    const submit = { disabled: false };
    const status = { textContent: "", hidden: true, dataset: {} };
    const modal = Object.assign(new EventTarget(), { hidden: true });
    const open = Object.assign(new EventTarget(), { focus: vi.fn() });
    const close = Object.assign(new EventTarget(), { focus: vi.fn() });
    const background = { inert: false };
    const fields: Record<string, object> = {
      "[data-report-turnstile]": widget,
      "button[type='submit']": submit,
      "[name='cf-turnstile-response']": token,
    };
    const form = Object.assign(new EventTarget(), {
      getAttribute: () => endpoint,
      querySelector: (sel: string) => fields[sel] ?? null,
      reset: vi.fn(),
    });
    const readyCallbacks: Array<() => void> = [];
    const turnstile = {
      ready: (f: () => void) => readyCallbacks.push(f),
      render: vi.fn(() => "report-widget-1"),
      reset: vi.fn(() => { token.value = ""; }),
      remove: vi.fn(),
    };
    const window = Object.assign(new EventTarget(), {
      location: { hash: "" }, turnstile: undefined as typeof turnstile | undefined,
    });
    const script = Object.assign(new EventTarget(), { src: "" });
    const appendChild = vi.fn();
    const fetch = vi.fn<typeof globalThis.fetch>();
    startPortalClient({
      fetch, window,
      document: { createElement: () => script, head: { appendChild } },
      ids: { "pm-report-modal": modal, "pm-report-form": form, "pm-report-status": status },
      selectors: { "[data-open-report]": open, "[data-close-report]": close },
      groups: { ".pm-play-nav, .pm-play-main": [background] },
    });
    expect(readyCallbacks).toHaveLength(0);
    expect(appendChild).not.toHaveBeenCalled();
    open.dispatchEvent(new Event("click"));
    expect(appendChild).toHaveBeenCalledWith(script);
    expect(script.src).toBe("https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit");
    close.dispatchEvent(new Event("click"));
    window.turnstile = turnstile;
    script.dispatchEvent(new Event("load"));
    expect(readyCallbacks).toHaveLength(0);

    open.dispatchEvent(new Event("click"));
    close.dispatchEvent(new Event("click"));
    readyCallbacks.shift()!();
    expect(turnstile.render).not.toHaveBeenCalled();

    window.location.hash = "#report";
    window.dispatchEvent(new Event("hashchange"));
    expect(modal.hidden).toBe(false);
    expect(background.inert).toBe(true);
    expect(close.focus).toHaveBeenCalled();
    readyCallbacks.shift()!();
    expect(turnstile.render).toHaveBeenCalledWith(widget, { sitekey: "report-site-key", size: "normal" });
    form.dispatchEvent(new Event("submit"));
    expect(fetch).not.toHaveBeenCalled();

    const errorText = '<b>Report could not be accepted & retried</b>';
    token.value = "report-token";
    fetch.mockResolvedValueOnce(Response.json({ ok: false, error: { message: errorText } }, { status: 400 }));
    form.dispatchEvent(new Event("submit"));
    form.dispatchEvent(new Event("submit"));
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(fetch).toHaveBeenCalledWith(endpoint, expect.objectContaining({
      body: JSON.stringify({ reason: "other", details: "", turnstileToken: "report-token" }),
    }));
    await vi.waitFor(() => expect(turnstile.reset).toHaveBeenCalledWith("report-widget-1"));
    expect(submit.disabled).toBe(false);
    expect(status.textContent).toBe(errorText);
    expect(token.value).toBe("");

    token.value = "renewed-report-token";
    fetch.mockResolvedValueOnce(Response.json({ ok: true }));
    form.dispatchEvent(new Event("submit"));
    await vi.waitFor(() => expect(turnstile.reset).toHaveBeenCalledTimes(2));
    expect(form.reset).toHaveBeenCalledOnce();
    close.dispatchEvent(new Event("click"));
    expect(turnstile.remove).toHaveBeenCalledWith("report-widget-1");
    expect(background.inert).toBe(false);
    expect(open.focus).toHaveBeenCalled();
  });

  it("falls back to same-iframe in-page expanded fullscreen when Fullscreen API is absent or rejected, restores scroll and focus, and tracks native fullscreen", async () => {
    const makeClassList = () => {
      const classes = new Set<string>();
      return {
        classes,
        add: (name: string) => classes.add(name),
        remove: (name: string) => classes.delete(name),
        toggle: (name: string, force: boolean) => force ? classes.add(name) : classes.delete(name),
        contains: (name: string) => classes.has(name),
      };
    };
    const makeAttrs = (initial: readonly [string, string][] = []) => {
      const map = new Map<string, string>(initial);
      return {
        map,
        getAttribute: (k: string) => map.get(k) ?? null,
        setAttribute: (k: string, v: string) => { map.set(k, v); },
        removeAttribute: (k: string) => { map.delete(k); },
      };
    };

    const docRoot = { classList: makeClassList() };
    const docBody = { classList: makeClassList() };
    const navBg = { inert: false };
    const metaBg = { inert: false };
    const stageClassList = makeClassList();
    const stageAttrs = makeAttrs([
      ["data-play-release-id", "release0000001"],
      ["data-fullscreen-state", "idle"],
    ]);
    const stage = Object.assign(new EventTarget(), stageAttrs, { classList: stageClassList });
    const fsLabel = { textContent: "全屏" };
    const fsBtnAttrs = makeAttrs([
      ["data-fullscreen-target", "pm-game-iframe"],
      ["aria-pressed", "false"],
    ]);
    const fsBtn = Object.assign(new EventTarget(), fsBtnAttrs, {
      focus: vi.fn(),
      querySelector: (sel: string) => (sel === "[data-fullscreen-label]" ? fsLabel : null),
    });
    const exitBar = { hidden: true };
    const exitBtn = Object.assign(new EventTarget(), { focus: vi.fn() });
    const iframe = Object.assign(new EventTarget(), {
      src: "https://g-release0000001.bigsmart.cc/index.html",
      requestFullscreen: undefined as (() => Promise<void>) | undefined,
      webkitRequestFullscreen: undefined as (() => void) | undefined,
    });
    const reportModal = Object.assign(new EventTarget(), { hidden: true });
    const openReportBtn = Object.assign(new EventTarget(), { focus: vi.fn() });
    const closeReportBtn = Object.assign(new EventTarget(), { focus: vi.fn() });

    const scrollTo = vi.fn();
    const mockWin = Object.assign(new EventTarget(), {
      location: { hash: "" },
      matchMedia: () => ({ matches: false }),
      scrollX: 0,
      scrollY: 140,
      scrollTo: (x: number, y: number) => {
        scrollTo(x, y);
        mockWin.scrollX = x;
        mockWin.scrollY = y;
      },
      sessionStorage: { getItem: () => "web_unit_nonce_1234", setItem: () => {} },
    });

    const mockDoc = Object.assign(new EventTarget(), {
      documentElement: docRoot,
      body: docBody,
      activeElement: fsBtn as object | null,
      fullscreenEnabled: false as boolean | undefined,
      fullscreenElement: null as object | null,
      webkitFullscreenElement: null as object | null,
      exitFullscreen: vi.fn(async () => {
        mockDoc.fullscreenElement = null;
        mockDoc.dispatchEvent(new Event("fullscreenchange"));
      }),
      webkitExitFullscreen: vi.fn(() => {
        mockDoc.webkitFullscreenElement = null;
        mockDoc.dispatchEvent(new Event("webkitfullscreenchange"));
      }),
      getElementById: (id: string) =>
        ({
          "pm-play-stage": stage,
          "pm-game-iframe": iframe,
          "pm-report-modal": reportModal,
        })[id] ?? null,
      querySelector: (sel: string) =>
        ({
          "[data-play-release-id]": stage,
          "[data-fullscreen-target]": fsBtn,
          "[data-expanded-bar]": exitBar,
          "[data-exit-expanded]": exitBtn,
          "[data-open-report]": openReportBtn,
          "[data-close-report]": closeReportBtn,
        })[sel] ?? null,
      querySelectorAll: (sel: string) => {
        if (sel === ".pm-play-nav, .pm-cinema-meta") return [navBg, metaBg];
        if (sel === ".pm-play-nav, .pm-play-main") return [navBg];
        return [];
      },
    });

    const fetchMock = vi.fn<typeof globalThis.fetch>().mockResolvedValue(
      Response.json({ ok: true, data: { viewCount: 1 } }),
    );

    runInNewContext(PORTAL_CLIENT_JS, {
      document: mockDoc,
      window: mockWin,
      fetch: fetchMock,
      setTimeout: () => 1,
      clearTimeout: () => {},
    });

    // 1. iPhone Safari case: requestFullscreen absent + fullscreenEnabled=false -> immediate expanded fallback
    mockDoc.activeElement = iframe;
    metaBg.inert = true;
    fsBtn.dispatchEvent(new Event("click"));
    expect(stageClassList.contains("is-expanded")).toBe(true);
    expect(stageAttrs.map.get("data-fullscreen-state")).toBe("expanded");
    expect(fsBtnAttrs.map.get("aria-pressed")).toBe("true");
    expect(fsLabel.textContent).toBe("退出全屏");
    expect(exitBar.hidden).toBe(false);
    expect(docRoot.classList.contains("pm-fs-open")).toBe(true);
    expect(docBody.classList.contains("pm-fs-open")).toBe(true);
    expect(navBg.inert).toBe(true);
    expect(metaBg.inert).toBe(true);
    expect(exitBtn.focus).toHaveBeenCalledTimes(1);
    expect(iframe.src).toBe("https://g-release0000001.bigsmart.cc/index.html");

    // Exit button restores layout, scroll, inert flags, and focus
    mockWin.scrollY = 0;
    exitBtn.dispatchEvent(new Event("click"));
    expect(stageClassList.contains("is-expanded")).toBe(false);
    expect(stageAttrs.map.get("data-fullscreen-state")).toBe("idle");
    expect(fsBtnAttrs.map.get("aria-pressed")).toBe("false");
    expect(fsLabel.textContent).toBe("全屏");
    expect(exitBar.hidden).toBe(true);
    expect(docRoot.classList.contains("pm-fs-open")).toBe(false);
    expect(docBody.classList.contains("pm-fs-open")).toBe(false);
    expect(navBg.inert).toBe(false);
    expect(metaBg.inert).toBe(true);
    metaBg.inert = false;
    expect(scrollTo).toHaveBeenCalledWith(0, 140);
    expect(fsBtn.focus).toHaveBeenCalledWith({ preventScroll: true });

    // 2. Rejected requestFullscreen() Promise -> fallback to expanded + Escape key exits cleanly
    mockDoc.fullscreenEnabled = true;
    iframe.requestFullscreen = vi.fn(() => Promise.reject(new Error("NotAllowedError")));
    mockWin.scrollY = 88;
    fsBtn.dispatchEvent(new Event("click"));
    await vi.waitFor(() => expect(stageClassList.contains("is-expanded")).toBe(true));
    expect(stageAttrs.map.get("data-fullscreen-state")).toBe("expanded");

    const escEv = Object.assign(new Event("keydown", { cancelable: true }), { key: "Escape" });
    mockDoc.dispatchEvent(escEv);
    expect(stageClassList.contains("is-expanded")).toBe(false);
    expect(stageAttrs.map.get("data-fullscreen-state")).toBe("idle");
    expect(scrollTo).toHaveBeenLastCalledWith(0, 88);
    mockDoc.dispatchEvent(new Event("fullscreenerror"));
    expect(stageAttrs.map.get("data-fullscreen-state")).toBe("idle");

    // A second tap and the report modal must not race a pending native request.
    let rejectFullscreen!: (error: Error) => void;
    iframe.requestFullscreen = vi.fn(() => new Promise<void>((_resolve, reject) => {
      rejectFullscreen = reject;
    }));
    fsBtn.dispatchEvent(new Event("click"));
    fsBtn.dispatchEvent(new Event("click"));
    expect(iframe.requestFullscreen).toHaveBeenCalledTimes(1);
    openReportBtn.dispatchEvent(new Event("click"));
    expect(reportModal.hidden).toBe(false);
    rejectFullscreen(new Error("NotAllowedError"));
    await Promise.resolve();
    expect(stageAttrs.map.get("data-fullscreen-state")).toBe("idle");
    expect(docRoot.classList.contains("pm-fs-open")).toBe(false);
    closeReportBtn.dispatchEvent(new Event("click"));

    // 3. Native requestFullscreen() succeeds -> stays in native mode (no expanded bar) and tracks exit
    iframe.requestFullscreen = vi.fn(async () => {
      mockDoc.fullscreenElement = iframe;
      mockDoc.dispatchEvent(new Event("fullscreenchange"));
    });
    fsBtn.dispatchEvent(new Event("click"));
    await vi.waitFor(() => expect(stageAttrs.map.get("data-fullscreen-state")).toBe("native"));
    expect(stageClassList.contains("is-expanded")).toBe(false);
    expect(exitBar.hidden).toBe(true);
    expect(fsBtnAttrs.map.get("aria-pressed")).toBe("true");

    // Clicking fullscreen button while in native fullscreen calls document.exitFullscreen()
    fsBtn.dispatchEvent(new Event("click"));
    expect(mockDoc.exitFullscreen).toHaveBeenCalledTimes(1);
    await vi.waitFor(() => expect(stageAttrs.map.get("data-fullscreen-state")).toBe("idle"));
    expect(fsBtnAttrs.map.get("aria-pressed")).toBe("false");

    mockDoc.fullscreenEnabled = false;
    iframe.webkitRequestFullscreen = () => {
      mockDoc.webkitFullscreenElement = iframe;
      mockDoc.dispatchEvent(new Event("webkitfullscreenchange"));
    };
    fsBtn.dispatchEvent(new Event("click"));
    expect(stageAttrs.map.get("data-fullscreen-state")).toBe("native");
    fsBtn.dispatchEvent(new Event("click"));
    expect(mockDoc.webkitExitFullscreen).toHaveBeenCalledTimes(1);
    expect(stageAttrs.map.get("data-fullscreen-state")).toBe("idle");

    // 4. Opening report modal while expanded exits expanded mode first without leaving inert stuck
    iframe.requestFullscreen = undefined;
    iframe.webkitRequestFullscreen = undefined;
    fsBtn.dispatchEvent(new Event("click"));
    expect(stageClassList.contains("is-expanded")).toBe(true);
    openReportBtn.dispatchEvent(new Event("click"));
    expect(stageClassList.contains("is-expanded")).toBe(false);
    expect(reportModal.hidden).toBe(false);
    expect(metaBg.inert).toBe(false);
  });
});

describe("PressMake Cloud Phase 2 (Worker 3A): stable projects, fail-closed, SSR OG 16:9 & opt-in Remix", () => {
  const harnesses: TestCloudHarness[] = [];

  function makeHarness(
    opts?: Parameters<typeof createTestCloudHarness>[0],
  ): TestCloudHarness {
    const h = createTestCloudHarness(opts);
    harnesses.push(h);
    return h;
  }

  afterEach(() => {
    while (harnesses.length > 0) {
      harnesses.pop()!.close();
    }
  });

  it("upgrades a populated Phase 1.5 database without renumbering releases or breaking existing games", async () => {
    const h = makeHarness({ throughMigration: "0003_community_engagement.sql" });
    const author = await signInDesktopViaEmailOtp(h, "legacy-creator@example.com");
    const html = "<!doctype html><p>Legacy game</p>";
    const digest = await sha256Hex(html);
    const insertRelease = h.db.sqlite.prepare(`INSERT INTO releases (
      release_id, author_id, title, title_lower, description, description_lower, tags_json,
      engine_id, serving_profile, visibility, status, entry, total_bytes, file_count,
      artifact_digest_hex, project_key, revision_number, view_count, like_count, published_at, updated_at
    ) VALUES (?, ?, ?, LOWER(?), '', '', '[]', 'phaser-2d', 'standard-static', 'public',
      'active', 'index.html', ?, 1, ?, ?, ?, ?, ?, ?, ?)`);
    const files = h.db.sqlite.prepare(`INSERT INTO release_files (release_id, rel_path, bytes, sha256_hex, content_type)
      VALUES (?, 'index.html', ?, ?, 'text/html; charset=utf-8')`);
    const releases = [
      { id: "legacy00000001", title: "Original Game", key: "legacy-game", revision: 2, views: 4, likes: 1 },
      { id: "legacy00000002", title: "Second Release", key: "legacy-game", revision: 2, views: 7, likes: 2 },
      { id: "legacy00000003", title: "Standalone Game", key: null, revision: null, views: 9, likes: 3 },
    ];
    for (const [index, release] of releases.entries()) {
      const at = `2026-05-0${index + 1}T12:00:00.000Z`;
      insertRelease.run(release.id, author.userId, release.title, release.title, html.length, digest,
        release.key, release.revision, release.views, release.likes, at, at);
      files.run(release.id, html.length, digest);
      await h.bucket.put(`releases/${release.id}/files/index.html`, html);
    }

    const phase2 = readFileSync(new URL("../migrations/0004_stable_projects_and_remix.sql", import.meta.url), "utf8");
    const publishPrecondition = readFileSync(new URL("../migrations/0005_publish_project_precondition.sql", import.meta.url), "utf8");
    h.db.sqlite.exec(`BEGIN IMMEDIATE; ${phase2} ${publishPrecondition} COMMIT;`);
    expect(h.db.sqlite.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
    expect(h.db.sqlite.prepare("SELECT revision_number FROM releases ORDER BY release_id").all())
      .toEqual([{ revision_number: 2 }, { revision_number: 2 }, { revision_number: null }]);
    for (const { id } of releases) {
      expect((await h.fetch(`${PORTAL}/g/${id}`)).status).toBe(200);
      expect(await (await h.fetch(`https://g-${id}.bigsmart.cc/index.html`)).text()).toBe(html);
    }

    const slug = "project-legacy00000002";
    const resolved = await h.fetch(`${PORTAL}/api/v1/projects/${slug}`);
    expect(resolved.status).toBe(200);
    expect(await resolved.json()).toMatchObject({ data: { available: true, project: {
      slug, latestReleaseId: "legacy00000002", latestRevisionNumber: 2,
      releaseCount: 2, totalViewCount: 11, totalLikeCount: 3,
    } } });
    const feed = (await (await h.fetch(`${PORTAL}/api/v1/feed`)).json()) as CloudApiSuccess<CloudFeedResponse>;
    expect(feed.data.items.map(({ releaseId }) => releaseId)).toEqual(["legacy00000003", "legacy00000002"]);

    const updated = await publishSimpleGame(h, {
      accessToken: author.accessToken,
      projectKey: "legacy-game",
      expectedLatestReleaseId: "legacy00000002",
    });
    expect(updated).toMatchObject({ projectSlug: slug, revisionNumber: 3, previousReleaseId: "legacy00000002" });
  });

  it("cleans partial R2 promotion after an ambiguous write and releases the claim for retry", async () => {
    const h = makeHarness();
    const author = await signInDesktopViaEmailOtp(h, "r2-retry@example.com");
    const staged = await stageSimpleGame(h, {
      accessToken: author.accessToken, projectKey: "r2-retry", projectSlug: "r2-retry",
    });
    const releasePrefix = `releases/${staged.releaseId}/`;
    const originalPut = h.bucket.put.bind(h.bucket);
    let failed = false;
    const put = vi.spyOn(h.bucket, "put").mockImplementation(async (key, value, options) => {
      const written = await originalPut(key, value, options);
      if (!failed && key.startsWith(releasePrefix)) {
        failed = true;
        throw new Error("Simulated lost storage acknowledgement");
      }
      return written;
    });
    const commit = () => h.fetch(staged.commitUrl, {
      method: "POST", headers: { authorization: `Bearer ${author.accessToken}` },
    });
    expect((await commit()).status).toBe(500);
    put.mockRestore();
    expect((await h.bucket.list({ prefix: releasePrefix })).objects).toHaveLength(0);
    expect((await h.fetch(`${PORTAL}/p/r2-retry`)).status).toBe(404);
    expect((await commit()).status).toBe(201);
    expect((await h.fetch(`${PORTAL}/p/r2-retry`)).status).toBe(200);
  });

  it("checks source opt-in at commit and rolls back staged Remix promotion after revocation", async () => {
    const h = makeHarness();
    const author = await signInDesktopViaEmailOtp(h, "source-creator@example.com");
    const remixer = await signInDesktopViaEmailOtp(h, "remix-creator@example.com");
    const source = await publishSimpleGame(h, { accessToken: author.accessToken, allowRemix: true });
    const staged = await stageSimpleGame(h, { accessToken: remixer.accessToken, remixedFromReleaseId: source.releaseId });
    const revoke = await h.fetch(`${PORTAL}/api/v1/releases/${source.releaseId}`, {
      method: "PATCH",
      headers: { authorization: `Bearer ${author.accessToken}`, "content-type": "application/json" },
      body: JSON.stringify({ allowRemix: false }),
    });
    expect(revoke.status).toBe(200);

    const committed = await h.fetch(staged.commitUrl, {
      method: "POST", headers: { authorization: `Bearer ${remixer.accessToken}` },
    });
    expect(await committed.json()).toMatchObject({ ok: false, error: { code: "REMIX_NOT_ALLOWED" } });
    expect((await h.bucket.list({ prefix: `releases/${staged.releaseId}/` })).objects).toHaveLength(0);
    expect((await h.fetch(`${PORTAL}/g/${staged.releaseId}`)).status).toBe(404);
  });

  it("applies migration 0004 with indexed deduped feed, switches /p/:slug atomically v1->v2, handles concurrency/idempotency/slug conflicts, and tracks dual engagement totals", async () => {
    const h = makeHarness({ initialTimeIso: "2026-06-10T10:00:00.000Z" });

    // 1. Migration 0004 applied + composite deduped indexes verified with EXPLAIN QUERY PLAN
    expect(h.db.appliedMigrations).toContain("0004_stable_projects_and_remix.sql");
    const newestDedupPlan = h.db.sqlite
      .prepare(
        `EXPLAIN QUERY PLAN
         SELECT r.release_id FROM releases r
         WHERE r.status = 'active' AND r.visibility = 'public' AND r.is_project_latest = 1
         ORDER BY r.published_at DESC, r.release_id DESC
         LIMIT 25`,
      )
      .all() as Array<{ detail: string }>;
    expect(newestDedupPlan.some((p) => p.detail.includes("idx_releases_public_latest_newest"))).toBe(true);

    const viewsDedupPlan = h.db.sqlite
      .prepare(
        `EXPLAIN QUERY PLAN
         SELECT r.release_id FROM releases r
         WHERE r.status = 'active' AND r.visibility = 'public' AND r.is_project_latest = 1
         ORDER BY r.view_count DESC, r.published_at DESC, r.release_id DESC
         LIMIT 25`,
      )
      .all() as Array<{ detail: string }>;
    expect(viewsDedupPlan.some((p) => p.detail.includes("idx_releases_public_latest_views"))).toBe(true);

    const likesDedupPlan = h.db.sqlite
      .prepare(
        `EXPLAIN QUERY PLAN
         SELECT r.release_id FROM releases r
         WHERE r.status = 'active' AND r.visibility = 'public' AND r.is_project_latest = 1
         ORDER BY r.like_count DESC, r.published_at DESC, r.release_id DESC
         LIMIT 25`,
      )
      .all() as Array<{ detail: string }>;
    expect(likesDedupPlan.some((p) => p.detail.includes("idx_releases_public_latest_likes"))).toBe(true);

    // Health advertises Phase 2 capabilities
    const healthJson = (await (await h.fetch(`${PORTAL}/api/v1/health`)).json()) as CloudApiSuccess<CloudHealthResponse>;
    expect(healthJson.data.features.stableProjectLinks).toBe(true);
    expect(healthJson.data.features.remixBundles).toBe(true);
    expect(healthJson.data.features.socialOpenGraph).toBe(true);

    const alice = await signInDesktopViaEmailOtp(h, "alice-p2@example.com", "198.51.100.71");
    const bob = await signInDesktopViaEmailOtp(h, "bob-p2@example.com", "198.51.100.72");

    // 2. Publish v1 with custom projectSlug + cover
    const v1 = await publishSimpleGame(h, {
      accessToken: alice.accessToken,
      visibility: "public",
      title: "Nebula Runner",
      description: "First stable release",
      projectKey: "proj_nebula_runner",
      projectSlug: "nebula-runner",
      withCover: true,
      coverSize: { width: 1280, height: 720 },
      ip: "198.51.100.71",
    });
    expect(v1.projectSlug).toBe("nebula-runner");
    expect(v1.projectUrl).toBe(`${PORTAL}/p/nebula-runner`);
    expect(v1.revisionNumber).toBe(1);
    expect(v1.isLatestRelease).toBe(true);
    expect(v1.coverWidth).toBe(1280);
    expect(v1.coverHeight).toBe(720);

    // Record 1 view + 1 like on v1 from Bob
    expect(
      (
        await h.fetch(`${PORTAL}/api/v1/releases/${v1.releaseId}/view`, {
          method: "POST",
          headers: { authorization: `Bearer ${bob.accessToken}`, "content-type": "application/json" },
          body: JSON.stringify({ source: "portal" }),
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await h.fetch(`${PORTAL}/api/v1/releases/${v1.releaseId}/like`, {
          method: "POST",
          headers: { authorization: `Bearer ${bob.accessToken}`, "content-type": "application/json" },
          body: "{}",
        })
      ).status,
    ).toBe(200);

    // 3. Publish v2 on the same projectKey (with expectedLatestReleaseId = v1) -> /p/nebula-runner switches atomically to v2
    h.clock.advanceSeconds(10);
    const v2 = await publishSimpleGame(h, {
      accessToken: alice.accessToken,
      visibility: "public",
      title: "Nebula Runner Turbo",
      description: "Second stable release",
      projectKey: "proj_nebula_runner",
      expectedLatestReleaseId: v1.releaseId,
      withCover: true,
      coverSize: { width: 1280, height: 720 },
      ip: "198.51.100.71",
    });
    expect(v2.releaseId).not.toBe(v1.releaseId);
    expect(v2.projectSlug).toBe("nebula-runner");
    expect(v2.projectUrl).toBe(`${PORTAL}/p/nebula-runner`);
    expect(v2.previousReleaseId).toBe(v1.releaseId);
    expect(v2.revisionNumber).toBe(2);
    expect(v2.isLatestRelease).toBe(true);
    expect(v2.projectTotalViewCount).toBe(1);
    expect(v2.projectTotalLikeCount).toBe(1);

    // /api/v1/projects/nebula-runner resolves to v2 with dual-count semantics
    const projRes = await h.fetch(`${PORTAL}/api/v1/projects/nebula-runner`, {
      headers: { authorization: `Bearer ${bob.accessToken}` },
    });
    expect(projRes.status).toBe(200);
    const projJson = (await projRes.json()) as CloudApiSuccess<CloudProjectResolveResponse>;
    expect(projJson.data.available).toBe(true);
    if (projJson.data.available) {
      expect(projJson.data.project.slug).toBe("nebula-runner");
      expect(projJson.data.project.latestReleaseId).toBe(v2.releaseId);
      expect(projJson.data.project.latestRevisionNumber).toBe(2);
      expect(projJson.data.project.previousReleaseId).toBe(v1.releaseId);
      expect(projJson.data.project.releaseCount).toBe(2);
      expect(projJson.data.project.totalViewCount).toBe(1);
      expect(projJson.data.project.totalLikeCount).toBe(1);
      expect(projJson.data.release.releaseId).toBe(v2.releaseId);
      // Release-scoped engagement for v2 starts at 0 and viewerHasLiked is false (Bob liked v1, not v2)
      expect(projJson.data.release.viewCount).toBe(0);
      expect(projJson.data.release.likeCount).toBe(0);
      expect(projJson.data.release.viewerHasLiked).toBe(false);
      expect(projJson.data.release.projectTotalViewCount).toBe(1);
      expect(projJson.data.release.projectTotalLikeCount).toBe(1);
      expect(projJson.data.recentRevisions?.map((r) => r.releaseId)).toEqual([v2.releaseId, v1.releaseId]);
    }

    // Bob views & likes v2 -> v2 gets 1/1 and project totals accumulate to 2/2; unlike drops projectTotalLikeCount to 1
    expect(
      (
        await h.fetch(`${PORTAL}/api/v1/releases/${v2.releaseId}/view`, {
          method: "POST",
          headers: { authorization: `Bearer ${bob.accessToken}`, "content-type": "application/json" },
          body: JSON.stringify({ source: "portal" }),
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await h.fetch(`${PORTAL}/api/v1/releases/${v2.releaseId}/like`, {
          method: "POST",
          headers: { authorization: `Bearer ${bob.accessToken}`, "content-type": "application/json" },
          body: "{}",
        })
      ).status,
    ).toBe(200);
    const projAfterV2Engage = (await (
      await h.fetch(`${PORTAL}/api/v1/projects/nebula-runner`, {
        headers: { authorization: `Bearer ${bob.accessToken}` },
      })
    ).json()) as CloudApiSuccess<CloudProjectResolveResponse>;
    if (projAfterV2Engage.data.available) {
      expect(projAfterV2Engage.data.release.viewCount).toBe(1);
      expect(projAfterV2Engage.data.release.likeCount).toBe(1);
      expect(projAfterV2Engage.data.release.viewerHasLiked).toBe(true);
      expect(projAfterV2Engage.data.project.totalViewCount).toBe(2);
      expect(projAfterV2Engage.data.project.totalLikeCount).toBe(2);
    }
    expect(
      (
        await h.fetch(`${PORTAL}/api/v1/releases/${v2.releaseId}/like`, {
          method: "DELETE",
          headers: { authorization: `Bearer ${bob.accessToken}`, "content-type": "application/json" },
          body: "{}",
        })
      ).status,
    ).toBe(200);
    const projAfterUnlike = (await (
      await h.fetch(`${PORTAL}/api/v1/projects/nebula-runner`)
    ).json()) as CloudApiSuccess<CloudProjectResolveResponse>;
    if (projAfterUnlike.data.available) {
      expect(projAfterUnlike.data.release.likeCount).toBe(0);
      expect(projAfterUnlike.data.project.totalLikeCount).toBe(1);
    }

    // /p/nebula-runner serves v2, while immutable /g/<v1> and g-<v1>.bigsmart.cc remain playable
    const projectHtml = await (await h.fetch(`${PORTAL}/p/nebula-runner`)).text();
    expect(projectHtml).toContain(`https://g-${v2.releaseId}.bigsmart.cc/index.html`);
    expect(projectHtml).toContain("Nebula Runner Turbo");
    expect(projectHtml).toContain('data-copy-project-url="true"');
    expect(projectHtml).toContain(`data-copy-text="${PORTAL}/p/nebula-runner"`);
    expect(projectHtml).toContain('data-release-revision="v2"');

    const immutableV1Html = await (await h.fetch(`${PORTAL}/g/${v1.releaseId}`)).text();
    expect(immutableV1Html).toContain(`https://g-${v1.releaseId}.bigsmart.cc/index.html`);
    expect(immutableV1Html).toContain("Nebula Runner");
    const v1Sandbox = await h.fetch(`https://g-${v1.releaseId}.bigsmart.cc/index.html`);
    expect(v1Sandbox.status).toBe(200);
    expect(await v1Sandbox.text()).toContain("Nebula Runner");

    // 4. Public community square deduplicates to ONLY v2; mine=1 shows all history [v2, v1]; mine=1&dedupeProjects=1 shows [v2]
    const publicFeed = (await (await h.fetch(`${PORTAL}/api/v1/feed`)).json()) as CloudApiSuccess<CloudFeedResponse>;
    expect(publicFeed.data.items.map((i) => i.releaseId)).toEqual([v2.releaseId]);
    expect(publicFeed.data.items[0]!.projectSlug).toBe("nebula-runner");
    expect(publicFeed.data.items[0]!.projectUrl).toBe(`${PORTAL}/p/nebula-runner`);
    expect(publicFeed.data.items[0]!.revisionNumber).toBe(2);

    const publicUndeduped = (await (
      await h.fetch(`${PORTAL}/api/v1/feed?dedupeProjects=0`)
    ).json()) as CloudApiSuccess<CloudFeedResponse>;
    expect(publicUndeduped.data.source).toBe("d1");
    expect(publicUndeduped.data.items.map((i) => i.releaseId)).toEqual([v2.releaseId, v1.releaseId]);

    const mineAll = (await (
      await h.fetch(`${PORTAL}/api/v1/feed?mine=1`, {
        headers: { authorization: `Bearer ${alice.accessToken}` },
      })
    ).json()) as CloudApiSuccess<CloudFeedResponse>;
    expect(mineAll.data.items.map((i) => i.releaseId)).toEqual([v2.releaseId, v1.releaseId]);

    const mineDeduped = (await (
      await h.fetch(`${PORTAL}/api/v1/feed?mine=1&dedupeProjects=1`, {
        headers: { authorization: `Bearer ${alice.accessToken}` },
      })
    ).json()) as CloudApiSuccess<CloudFeedResponse>;
    expect(mineDeduped.data.items.map((i) => i.releaseId)).toEqual([v2.releaseId]);

    // 5. Concurrent expectedLatestReleaseId conflict returns 409 REVISION_CONFLICT (retryable) AND rolls back R2
    const htmlBytes = new TextEncoder().encode("<!doctype html><html><body>v3 race</body></html>");
    const htmlSha = await sha256Hex(htmlBytes);
    const makeRaceSession = async (title: string) => {
      const resp = await h.fetch(`${PORTAL}/api/v1/publish/sessions`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${alice.accessToken}`,
          "content-type": "application/json",
          "cf-connecting-ip": "198.51.100.71",
        },
        body: JSON.stringify({
          manifest: {
            schemaVersion: 1,
            engineId: "phaser-2d",
            servingProfile: "standard-static",
            entry: "index.html",
            artifactDigestHex: htmlSha,
            files: [{ path: "index.html", bytes: htmlBytes.byteLength, sha256Hex: htmlSha, contentType: "text/html" }],
            totalBytes: htmlBytes.byteLength,
          },
          metadata: {
            title,
            description: "Race candidate",
            tags: ["arcade"],
            visibility: "public",
            projectKey: "proj_nebula_runner",
            expectedLatestReleaseId: v2.releaseId,
          },
        }),
      });
      expect(resp.status).toBe(201);
      const sess = ((await resp.json()) as CloudApiSuccess<CloudCreatePublishSessionResponse>).data;
      const putResp = await h.fetch(sess.uploadFiles[0]!.uploadUrl, {
        method: "PUT",
        headers: {
          authorization: `Bearer ${alice.accessToken}`,
          "content-type": "text/html; charset=utf-8",
          [CLOUD_UPLOAD_HEADERS.sha256]: htmlSha,
          "cf-connecting-ip": "198.51.100.71",
        },
        body: htmlBytes,
      });
      expect(putResp.status).toBe(200);
      return sess;
    };

    const raceA = await makeRaceSession("Nebula Runner V3 Winner");
    const raceB = await makeRaceSession("Nebula Runner V3 Loser");

    const commitA = await h.fetch(raceA.commitUrl, {
      method: "POST",
      headers: { authorization: `Bearer ${alice.accessToken}`, "cf-connecting-ip": "198.51.100.71" },
    });
    expect(commitA.status).toBe(201);

    const commitB = await h.fetch(raceB.commitUrl, {
      method: "POST",
      headers: { authorization: `Bearer ${alice.accessToken}`, "cf-connecting-ip": "198.51.100.71" },
    });
    expect(commitB.status).toBe(409);
    const conflictJson = (await commitB.json()) as CloudApiFailure;
    expect(conflictJson.error.code).toBe("REVISION_CONFLICT");
    expect(conflictJson.error.retryable).toBe(true);
    // Verify R2 rollback deleted any promoted release objects for raceB
    const leftoverB = await h.bucket.list({ prefix: `releases/${raceB.releaseId}/` });
    expect(leftoverB.objects).toHaveLength(0);

    // 6. idempotencyKey reuses open sessions and recovers matching committed receipts
    const idemKey = "idem_op_star_hopper_0001";
    const idemCreateBody = JSON.stringify({
      manifest: {
        schemaVersion: 1,
        engineId: "phaser-2d",
        servingProfile: "standard-static",
        entry: "index.html",
        artifactDigestHex: htmlSha,
        files: [{ path: "index.html", bytes: htmlBytes.byteLength, sha256Hex: htmlSha, contentType: "text/html" }],
        totalBytes: htmlBytes.byteLength,
      },
      metadata: {
        title: "Idempotent Quest",
        description: "Retry-safe publish",
        tags: ["quest"],
        visibility: "public",
        projectKey: "proj_idem_quest",
        idempotencyKey: idemKey,
      },
    });
    const createIdempotentSession = (body: string) => h.fetch(`${PORTAL}/api/v1/publish/sessions`, {
      method: "POST",
      headers: { authorization: `Bearer ${bob.accessToken}`, "content-type": "application/json" },
      body,
    });
    const [idem1, idem2] = await Promise.all([createIdempotentSession(idemCreateBody), createIdempotentSession(idemCreateBody)]);
    expect([idem1.status, idem2.status].sort()).toEqual([200, 201]);
    const idemSess1 = ((await idem1.json()) as CloudApiSuccess<CloudCreatePublishSessionResponse>).data;
    const idemSess2 = ((await idem2.json()) as CloudApiSuccess<CloudCreatePublishSessionResponse>).data;
    expect(idemSess2.sessionId).toBe(idemSess1.sessionId);
    expect(idemSess2.releaseId).toBe(idemSess1.releaseId);

    const changedPayload = JSON.parse(idemCreateBody);
    changedPayload.metadata.visibility = "unlisted";
    const changed = await createIdempotentSession(JSON.stringify(changedPayload));
    expect(changed.status).toBe(409);
    expect(await changed.json()).toMatchObject({ ok: false, error: { code: "CONFLICT" } });

    // Upload + commit the idempotent session
    expect(
      (
        await h.fetch(idemSess1.uploadFiles[0]!.uploadUrl, {
          method: "PUT",
          headers: { authorization: `Bearer ${bob.accessToken}`, "content-type": "text/html; charset=utf-8" },
          body: htmlBytes,
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await h.fetch(idemSess1.commitUrl, {
          method: "POST",
          headers: { authorization: `Bearer ${bob.accessToken}` },
        })
      ).status,
    ).toBe(201);

    // Retrying with same author + same idempotencyKey + same digest/metadata after commit
    // returns the confirmed committed receipt idempotently (ZERO duplicate releases!)
    const idem3 = await h.fetch(`${PORTAL}/api/v1/publish/sessions`, {
      method: "POST",
      headers: { authorization: `Bearer ${bob.accessToken}`, "content-type": "application/json" },
      body: idemCreateBody,
    });
    expect(idem3.status).toBe(200);
    const idem3Json = (await idem3.json()) as CloudApiSuccess<
      CloudCreatePublishSessionResponse & { alreadyCommitted?: boolean; release?: CloudPublishedRelease }
    >;
    expect(idem3Json.data.alreadyCommitted).toBe(true);
    expect(idem3Json.data.uploadFiles).toEqual([]);
    expect(idem3Json.data.release?.releaseId).toBe(idemSess1.releaseId);

    // Replaying the same idempotencyKey after commit with a different payload still returns 409 CONFLICT
    const idem3Changed = await createIdempotentSession(JSON.stringify(changedPayload));
    expect(idem3Changed.status).toBe(409);
    expect(((await idem3Changed.json()) as CloudApiFailure).error.code).toBe("CONFLICT");

    // 7. Slug conflicts: taken by another author, attempting to rebind existing projectKey, reserved slug
    const takenSlugResp = await h.fetch(`${PORTAL}/api/v1/publish/sessions`, {
      method: "POST",
      headers: { authorization: `Bearer ${bob.accessToken}`, "content-type": "application/json" },
      body: JSON.stringify({
        manifest: {
          schemaVersion: 1,
          engineId: "phaser-2d",
          servingProfile: "standard-static",
          entry: "index.html",
          artifactDigestHex: htmlSha,
          files: [{ path: "index.html", bytes: htmlBytes.byteLength, sha256Hex: htmlSha, contentType: "text/html" }],
          totalBytes: htmlBytes.byteLength,
        },
        metadata: {
          title: "Hijack Slug",
          description: "Duplicate slug",
          tags: ["arcade"],
          visibility: "public",
          projectKey: "proj_bob_hijack",
          projectSlug: "nebula-runner",
        },
      }),
    });
    expect(takenSlugResp.status).toBe(409);
    expect(((await takenSlugResp.json()) as CloudApiFailure).error.code).toBe("PROJECT_SLUG_CONFLICT");

    const rebindSlugResp = await h.fetch(`${PORTAL}/api/v1/publish/sessions`, {
      method: "POST",
      headers: { authorization: `Bearer ${alice.accessToken}`, "content-type": "application/json" },
      body: JSON.stringify({
        manifest: {
          schemaVersion: 1,
          engineId: "phaser-2d",
          servingProfile: "standard-static",
          entry: "index.html",
          artifactDigestHex: htmlSha,
          files: [{ path: "index.html", bytes: htmlBytes.byteLength, sha256Hex: htmlSha, contentType: "text/html" }],
          totalBytes: htmlBytes.byteLength,
        },
        metadata: {
          title: "Attempt Rebind",
          description: "Changed slug",
          tags: ["arcade"],
          visibility: "public",
          projectKey: "proj_nebula_runner",
          projectSlug: "nebula-runner-v4",
        },
      }),
    });
    expect(rebindSlugResp.status).toBe(409);
    expect(((await rebindSlugResp.json()) as CloudApiFailure).error.code).toBe("PROJECT_SLUG_CONFLICT");

    const reservedSlugApi = await h.fetch(`${PORTAL}/api/v1/projects/api`);
    expect(reservedSlugApi.status).toBe(400);
    expect(((await reservedSlugApi.json()) as CloudApiFailure).error.code).toBe("PROJECT_SLUG_INVALID");
    expect((await h.fetch(`${PORTAL}/api/v1/projects/missing-slug-404`)).status).toBe(404);
  });

  it("enforces fail-closed blocking on /p/:slug & /api/v1/projects/:slug for hide (423), takedown (451), author unpublish (404) with zero rollback or metadata leak, and isolates unlisted updates", async () => {
    const h = makeHarness();
    const author = await signInDesktopViaEmailOtp(h, "failclosed@example.com", "198.51.100.81");

    // Project A: v1 public -> v2 public -> test auto-hide (423), restore (200), takedown (451)
    const aV1 = await publishSimpleGame(h, {
      accessToken: author.accessToken,
      visibility: "public",
      title: "Vault Secret V1 Title",
      description: "Vault Secret V1 Desc",
      projectKey: "proj_vault_a",
      projectSlug: "vault-project-a",
      withCover: true,
    });
    h.clock.advanceSeconds(5);
    const aV2 = await publishSimpleGame(h, {
      accessToken: author.accessToken,
      visibility: "public",
      title: "Vault Secret V2 Title",
      description: "Vault Secret V2 Desc",
      projectKey: "proj_vault_a",
      withCover: true,
    });

    // High-confidence report auto-hides aV2 -> 423 RELEASE_HIDDEN (NO rollback to aV1, NO title/cover/OG leak)
    const reportResp = await h.fetch(`${PORTAL}/api/v1/releases/${aV2.releaseId}/reports`, {
      method: "POST",
      headers: { "content-type": "application/json", "cf-connecting-ip": "203.0.113.44" },
      body: JSON.stringify({
        reason: "malware_or_phishing",
        details: "Malicious redirect",
        turnstileToken: "valid-turnstile-token",
      }),
    });
    expect(reportResp.status).toBe(201);

    const hiddenApi = await h.fetch(`${PORTAL}/api/v1/projects/vault-project-a`);
    expect(hiddenApi.status).toBe(423);
    expect(hiddenApi.headers.get("x-robots-tag")).toBe("noindex, nofollow");
    const hiddenApiBody = await hiddenApi.text();
    expect(JSON.parse(hiddenApiBody).error.code).toBe("RELEASE_HIDDEN");
    expect(hiddenApiBody).not.toContain("Vault Secret");
    expect(hiddenApiBody).not.toContain(aV1.releaseId);
    expect(hiddenApiBody).not.toContain("/cdn/covers/");

    const hiddenPage = await h.fetch(`${PORTAL}/p/vault-project-a`);
    expect(hiddenPage.status).toBe(423);
    expect(hiddenPage.headers.get("x-robots-tag")).toBe("noindex, nofollow");
    const hiddenHtml = await hiddenPage.text();
    expect(hiddenHtml).not.toContain("Vault Secret");
    expect(hiddenHtml).not.toContain("og:title");
    expect(hiddenHtml).not.toContain("og:image");
    expect(hiddenHtml).not.toContain(aV1.releaseId);

    const hiddenEmbed = await h.fetch(`${PORTAL}/p/vault-project-a?embed=1`);
    expect(hiddenEmbed.status).toBe(423);
    expect(hiddenEmbed.headers.get("content-security-policy")).toContain("frame-ancestors pressmake:");

    // Public feed does NOT fall back to aV1
    const feedWhileHidden = (await (await h.fetch(`${PORTAL}/api/v1/feed`)).json()) as CloudApiSuccess<CloudFeedResponse>;
    expect(feedWhileHidden.data.items.map((i) => i.releaseId)).not.toContain(aV1.releaseId);
    expect(feedWhileHidden.data.items.map((i) => i.releaseId)).not.toContain(aV2.releaseId);

    // Admin restore recovers /p/vault-project-a to 200 pointing to aV2
    const restoreResp = await h.fetch(`${PORTAL}/api/v1/admin/releases/${aV2.releaseId}/restore`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${h.env.ADMIN_TOKEN}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ reason: "False positive verified" }),
    });
    expect(restoreResp.status).toBe(200);
    expect((await h.fetch(`${PORTAL}/api/v1/projects/vault-project-a`)).status).toBe(200);
    expect((await h.fetch(`${PORTAL}/p/vault-project-a`)).status).toBe(200);

    // Admin takedown on aV2 -> 451 RELEASE_TAKEN_DOWN (NO rollback, NO leak)
    const takedownResp = await h.fetch(`${PORTAL}/api/v1/admin/releases/${aV2.releaseId}/takedown`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${h.env.ADMIN_TOKEN}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ reason: "Policy violation confirmed", purgeAssets: true, suspendAuthor: false }),
    });
    expect(takedownResp.status).toBe(200);

    const takenDownApi = await h.fetch(`${PORTAL}/api/v1/projects/vault-project-a`);
    expect(takenDownApi.status).toBe(451);
    expect(takenDownApi.headers.get("x-robots-tag")).toBe("noindex, nofollow");
    const takenDownApiText = await takenDownApi.text();
    expect(JSON.parse(takenDownApiText).error.code).toBe("RELEASE_TAKEN_DOWN");
    expect(takenDownApiText).not.toContain("Vault Secret");
    expect(takenDownApiText).not.toContain(aV1.releaseId);

    const takenDownPage = await h.fetch(`${PORTAL}/p/vault-project-a`);
    expect(takenDownPage.status).toBe(451);
    expect(takenDownPage.headers.get("x-robots-tag")).toBe("noindex, nofollow");
    const takenDownHtml = await takenDownPage.text();
    expect(takenDownHtml).not.toContain("Vault Secret");
    expect(takenDownHtml).not.toContain("og:title");
    expect(takenDownHtml).not.toContain("og:image");
    expect(takenDownHtml).not.toContain(aV1.releaseId);

    // Project B: v1 public -> v2 public -> Author unpublish v2 -> 404 (no rollback) -> publish v3 -> recovers to 200 v3!
    const bV1 = await publishSimpleGame(h, {
      accessToken: author.accessToken,
      visibility: "public",
      title: "Phoenix V1",
      projectKey: "proj_phoenix",
      projectSlug: "phoenix-quest",
    });
    h.clock.advanceSeconds(5);
    const bV2 = await publishSimpleGame(h, {
      accessToken: author.accessToken,
      visibility: "public",
      title: "Phoenix V2",
      projectKey: "proj_phoenix",
    });
    const unpubResp = await h.fetch(`${PORTAL}/api/v1/releases/${bV2.releaseId}`, {
      method: "DELETE",
      headers: { authorization: `Bearer ${author.accessToken}` },
    });
    expect(unpubResp.status).toBe(200);

    const unpubApi = await h.fetch(`${PORTAL}/api/v1/projects/phoenix-quest`);
    expect(unpubApi.status).toBe(404);
    expect(unpubApi.headers.get("x-robots-tag")).toBe("noindex, nofollow");
    expect(((await unpubApi.json()) as CloudApiFailure).error.code).toBe("RELEASE_NOT_FOUND");
    const unpubPage = await h.fetch(`${PORTAL}/p/phoenix-quest`);
    expect(unpubPage.status).toBe(404);
    const unpubHtml = await unpubPage.text();
    expect(unpubHtml).not.toContain("Phoenix V1");
    expect(unpubHtml).not.toContain("Phoenix V2");
    expect(unpubHtml).not.toContain("og:title");

    // Author publishes v3 -> pointer recovers to active v3
    h.clock.advanceSeconds(5);
    const bV3 = await publishSimpleGame(h, {
      accessToken: author.accessToken,
      visibility: "public",
      title: "Phoenix V3 Reborn",
      projectKey: "proj_phoenix",
    });
    expect(bV3.revisionNumber).toBe(3);
    const recovered = (await (
      await h.fetch(`${PORTAL}/api/v1/projects/phoenix-quest`)
    ).json()) as CloudApiSuccess<CloudProjectResolveResponse>;
    expect(recovered.data.available).toBe(true);
    if (recovered.data.available) {
      expect(recovered.data.project.latestReleaseId).toBe(bV3.releaseId);
      expect(recovered.data.project.latestRevisionNumber).toBe(3);
      expect(recovered.data.project.status).toBe("active");
    }

    // Project C: v1 public -> v2 unlisted -> /p/:slug has X-Robots-Tag noindex + ZERO OG tags + v1 does NOT leak to feed!
    const cV1 = await publishSimpleGame(h, {
      accessToken: author.accessToken,
      visibility: "public",
      title: "Shadow Public V1",
      projectKey: "proj_shadow",
      projectSlug: "shadow-shift",
      withCover: true,
    });
    await (await h.fetch(`${PORTAL}/api/v1/feed`)).json();
    let finishCacheRead!: () => void;
    const cacheReadPaused = new Promise<void>((resolve) => { finishCacheRead = resolve; });
    let cacheReadStarted!: () => void;
    const cacheReadReady = new Promise<void>((resolve) => { cacheReadStarted = resolve; });
    const readCache = h.cache.match.bind(h.cache);
    const pauseCachedRead = vi.spyOn(h.cache, "match").mockImplementationOnce(async (request) => {
      const cached = await readCache(request);
      cacheReadStarted();
      await cacheReadPaused;
      return cached;
    });
    const inFlightFeed = h.fetch(`${PORTAL}/api/v1/feed`);
    await cacheReadReady;
    h.clock.advanceSeconds(5);
    const cV2 = await publishSimpleGame(h, {
      accessToken: author.accessToken,
      visibility: "unlisted",
      title: "Shadow Private V2",
      projectKey: "proj_shadow",
      withCover: true,
    });
    finishCacheRead();
    const concurrentFeed = (await (await inFlightFeed).json()) as CloudApiSuccess<CloudFeedResponse>;
    expect(concurrentFeed.data.items.map(({ releaseId }) => releaseId)).not.toContain(cV1.releaseId);
    pauseCachedRead.mockRestore();

    const unlistedProjPage = await h.fetch(`${PORTAL}/p/shadow-shift`);
    expect(unlistedProjPage.status).toBe(200);
    expect(unlistedProjPage.headers.get("x-robots-tag")).toBe("noindex, nofollow");
    const unlistedProjHtml = await unlistedProjPage.text();
    expect(unlistedProjHtml).toContain('<meta name="robots" content="noindex, nofollow" />');
    expect(unlistedProjHtml).toContain(`https://g-${cV2.releaseId}.bigsmart.cc/index.html`);
    expect(unlistedProjHtml).not.toContain('property="og:');
    expect(unlistedProjHtml).not.toContain('name="twitter:');

    const feedAfterUnlistedV2 = (await (
      await h.fetch(`${PORTAL}/api/v1/feed`)
    ).json()) as CloudApiSuccess<CloudFeedResponse>;
    expect(feedAfterUnlistedV2.data.items.map((i) => i.releaseId)).not.toContain(cV1.releaseId);
    expect(feedAfterUnlistedV2.data.items.map((i) => i.releaseId)).not.toContain(cV2.releaseId);
    const history = (await (await h.fetch(`${PORTAL}/api/v1/feed?dedupeProjects=0`)).json()) as CloudApiSuccess<CloudFeedResponse>;
    const historicalCard = history.data.items.find(({ releaseId }) => releaseId === cV1.releaseId);
    expect(historicalCard?.playUrl).toBe(cV1.playUrl);
    expect(historicalCard?.projectUrl).toBeUndefined();
    expect(history.data.items.map(({ releaseId }) => releaseId)).not.toContain(cV2.releaseId);
    expect(bV1.releaseId).not.toBe(bV3.releaseId);
  });

  it("renders SSR Open Graph 16:9 social cards on active public /g/:id and /p/:slug, falls back to summary without cover, and escapes malicious quotes/angle brackets", async () => {
    const h = makeHarness();
    const author = await signInDesktopViaEmailOtp(h, "og-creator@example.com", "198.51.100.85");

    const maliciousTitle = `Star "Quote" <script>alert(1)</script> 'Single'`;
    const maliciousDesc = `Desc " onmouseover="alert(2)" <img src=x onerror=alert(3)>`;

    const withCover = await publishSimpleGame(h, {
      accessToken: author.accessToken,
      visibility: "public",
      title: maliciousTitle,
      description: maliciousDesc,
      projectKey: "proj_og_cover",
      projectSlug: "og-cover-game",
      withCover: true,
      coverSize: { width: 1280, height: 720 },
    });

    const withoutCover = await publishSimpleGame(h, {
      accessToken: author.accessToken,
      visibility: "public",
      title: "Text Only Arcade",
      description: "Clean summary fallback",
      projectKey: "proj_og_nocover",
      projectSlug: "og-nocover-game",
      withCover: false,
    });

    // 1. Active public /p/:slug with 1280x720 cover -> summary_large_image + og:image + exact dimensions + escaped attributes
    const projOgResp = await h.fetch(`${PORTAL}/p/og-cover-game`);
    expect(projOgResp.status).toBe(200);
    expect(projOgResp.headers.get("x-robots-tag")).toBeNull();
    const projOgHtml = await projOgResp.text();
    expect(projOgHtml).toContain('<meta property="og:type" content="website" />');
    expect(projOgHtml).toContain(`<meta property="og:url" content="${PORTAL}/p/og-cover-game" />`);
    expect(projOgHtml).toContain(
      `<meta property="og:image" content="${PORTAL}/cdn/covers/${withCover.releaseId}.png" />`,
    );
    expect(projOgHtml).toContain('<meta property="og:image:width" content="1280" />');
    expect(projOgHtml).toContain('<meta property="og:image:height" content="720" />');
    expect(projOgHtml).toContain('<meta name="twitter:card" content="summary_large_image" />');
    expect(projOgHtml).toContain(
      `<meta name="twitter:image" content="${PORTAL}/cdn/covers/${withCover.releaseId}.png" />`,
    );
    // Strict HTML attribute escaping (no quote breakout or raw script tag)
    expect(projOgHtml).toContain(
      `content="Star &quot;Quote&quot; &lt;script&gt;alert(1)&lt;/script&gt; &#39;Single&#39;"`,
    );
    expect(projOgHtml).not.toContain("<script>alert(1)</script>");
    expect(projOgHtml).not.toContain('onmouseover="alert(2)"');
    expect(projOgHtml).not.toContain("#7c3aed");
    expect(projOgHtml.match(/<script\b(?![^>]*\bsrc=)/gi)).toBeNull();

    // 2. Active public /g/:id with cover uses canonical /g/:id in og:url
    const releaseOgHtml = await (await h.fetch(`${PORTAL}/g/${withCover.releaseId}`)).text();
    expect(releaseOgHtml).toContain(
      `<meta property="og:url" content="${PORTAL}/g/${withCover.releaseId}" />`,
    );
    expect(releaseOgHtml).toContain('<meta name="twitter:card" content="summary_large_image" />');

    // 3. Active public without cover degrades cleanly to twitter:card=summary and omits og:image/twitter:image
    const noCoverHtml = await (await h.fetch(`${PORTAL}/p/og-nocover-game`)).text();
    expect(noCoverHtml).toContain('<meta property="og:title" content="Text Only Arcade" />');
    expect(noCoverHtml).toContain('<meta name="twitter:card" content="summary" />');
    expect(noCoverHtml).not.toContain('property="og:image"');
    expect(noCoverHtml).not.toContain('name="twitter:image"');
    expect(withoutCover.coverUrl).toBeUndefined();
  });

  it("enforces opt-in whitelist Remix (403 default, non-whitelist omittedPaths, %2e%2e traversal block, attachment/nosniff/noindex/no-store headers, 429 rate limits, authoritative attribution)", async () => {
    const h = makeHarness({
      envOverrides: {
        QUOTA_REMIX_BUNDLES_PER_IP_PER_HOUR: "2",
        QUOTA_REMIX_FILES_PER_IP_PER_HOUR: "2",
      },
    });
    const alice = await signInDesktopViaEmailOtp(h, "alice-remix@example.com", "198.51.100.91");
    const bob = await signInDesktopViaEmailOtp(h, "bob-remix@example.com", "198.51.100.92");

    // 1. Default allowRemix is false -> 403 REMIX_NOT_ALLOWED on bundle, file, and remix publish
    const lockedGame = await publishSimpleGame(h, {
      accessToken: alice.accessToken,
      visibility: "public",
      title: "Closed Source Arcade",
      ip: "198.51.100.91",
    });
    expect(lockedGame.allowRemix).toBe(false);

    const lockedDetail = (await (
      await h.fetch(`${PORTAL}/api/v1/releases/${lockedGame.releaseId}`)
    ).json()) as CloudApiSuccess<CloudReleasePlayResponse>;
    if (lockedDetail.data.available) {
      expect(lockedDetail.data.remixEndpoint).toBeUndefined();
    }

    const lockedBundle = await h.fetch(`${PORTAL}/api/v1/releases/${lockedGame.releaseId}/remix-bundle`);
    expect(lockedBundle.status).toBe(403);
    expect(((await lockedBundle.json()) as CloudApiFailure).error.code).toBe("REMIX_NOT_ALLOWED");

    const lockedFile = await h.fetch(
      `${PORTAL}/api/v1/releases/${lockedGame.releaseId}/remix-bundle/files/index.html`,
    );
    expect(lockedFile.status).toBe(403);
    expect(((await lockedFile.json()) as CloudApiFailure).error.code).toBe("REMIX_NOT_ALLOWED");

    // Unlisted release even with allowRemix: true still blocks Remix with 403
    const unlistedRemix = await publishSimpleGame(h, {
      accessToken: alice.accessToken,
      visibility: "unlisted",
      title: "Unlisted Remixable",
      allowRemix: true,
      ip: "198.51.100.91",
    });
    expect(
      (await h.fetch(`${PORTAL}/api/v1/releases/${unlistedRemix.releaseId}/remix-bundle`)).status,
    ).toBe(403);

    // 2. Public opt-in allowRemix=true 3D game with whitelisted + non-whitelisted files (.wasm, .hdr, .bin)
    const glbBytes = new Uint8Array([0x67, 0x6c, 0x54, 0x46, 0x02, 0x00, 0x00, 0x00]);
    const wasmBytes = new Uint8Array([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]);
    const hdrBytes = new TextEncoder().encode("#?RADIANCE\n");
    const binBytes = new Uint8Array([1, 2, 3, 4]);

    const openGame = await publishSimpleGame(h, {
      accessToken: alice.accessToken,
      engineId: "three-3d",
      visibility: "public",
      title: `Alice's <3D> Sandbox`,
      description: "Remix-enabled 3D playground",
      projectKey: "proj_alice_open3d",
      projectSlug: "alice-open-3d",
      allowRemix: true,
      withCover: true,
      extraFiles: {
        "assets/mesh.glb": { content: glbBytes, contentType: "model/gltf-binary" },
        "assets/meshopt.wasm": { content: wasmBytes, contentType: "application/wasm" },
        "assets/env.hdr": { content: hdrBytes, contentType: "application/octet-stream" },
        "assets/raw.bin": { content: binBytes, contentType: "application/octet-stream" },
      },
      ip: "198.51.100.91",
    });
    expect(openGame.allowRemix).toBe(true);

    // Play detail & project detail expose remixEndpoint
    const openPlayDetail = (await (
      await h.fetch(`${PORTAL}/api/v1/releases/${openGame.releaseId}`)
    ).json()) as CloudApiSuccess<CloudReleasePlayResponse>;
    if (openPlayDetail.data.available) {
      expect(openPlayDetail.data.remixEndpoint).toBe(
        `/api/v1/releases/${openGame.releaseId}/remix-bundle`,
      );
    }

    // Play page shows Apple Craft Remix opt-in badge
    const openPlayHtml = await (await h.fetch(`${PORTAL}/p/alice-open-3d`)).text();
    expect(openPlayHtml).toContain('data-allow-remix="true"');
    expect(openPlayHtml).toContain("可改编 · Remix");

    // 3. GET /remix-bundle filters out .wasm/.hdr/.bin into omittedPaths and passes contract validator
    const bundleResp = await h.fetch(`${PORTAL}/api/v1/releases/${openGame.releaseId}/remix-bundle`, {
      headers: { "cf-connecting-ip": "203.0.113.55" },
    });
    expect(bundleResp.status).toBe(200);
    expect(bundleResp.headers.get("cache-control")).toBe("no-store");
    expect(bundleResp.headers.get("x-robots-tag")).toBe("noindex, nofollow");
    const bundleJson = (await bundleResp.json()) as CloudApiSuccess<CloudRemixBundleManifest>;
    const manifestCheck = validateRemixBundleManifest(bundleJson.data);
    expect(manifestCheck.ok).toBe(true);
    expect(bundleJson.data.files.map((f) => f.path)).toEqual([
      "assets/mesh.glb",
      "index.html",
      "main.js",
    ]);
    expect(bundleJson.data.omittedPaths).toEqual([
      "assets/env.hdr",
      "assets/meshopt.wasm",
      "assets/raw.bin",
    ]);

    // 4. GET /remix-bundle/files/<rawPath>: blocks %2e%2e traversal, dotfiles, build configs & disallowed extensions; serves allowed file with strict headers
    const encodedTraversalResp = await h.fetch(
      `${PORTAL}/api/v1/releases/${openGame.releaseId}/remix-bundle/files/%2e%2e%2findex.html`,
      { headers: { "cf-connecting-ip": "203.0.113.55" } },
    );
    expect(encodedTraversalResp.status).toBe(400);
    expect(((await encodedTraversalResp.json()) as CloudApiFailure).error.code).toBe("PATH_UNSAFE");

    const collapsedTraversalResp = await h.fetch(
      `${PORTAL}/api/v1/releases/${openGame.releaseId}/remix-bundle/files/%2e%2e/index.html`,
      { headers: { "cf-connecting-ip": "203.0.113.55" } },
    );
    expect([400, 404]).toContain(collapsedTraversalResp.status);

    const dotfileResp = await h.fetch(
      `${PORTAL}/api/v1/releases/${openGame.releaseId}/remix-bundle/files/.env`,
      { headers: { "cf-connecting-ip": "203.0.113.55" } },
    );
    expect(dotfileResp.status).toBe(400);
    expect(((await dotfileResp.json()) as CloudApiFailure).error.code).toBe("SECRET_FILE_BLOCKED");

    const buildConfigResp = await h.fetch(
      `${PORTAL}/api/v1/releases/${openGame.releaseId}/remix-bundle/files/package.json`,
      { headers: { "cf-connecting-ip": "203.0.113.55" } },
    );
    expect(buildConfigResp.status).toBe(400);
    expect(((await buildConfigResp.json()) as CloudApiFailure).error.code).toBe("PATH_UNSAFE");

    const blockedWasmResp = await h.fetch(
      `${PORTAL}/api/v1/releases/${openGame.releaseId}/remix-bundle/files/assets/meshopt.wasm`,
      { headers: { "cf-connecting-ip": "203.0.113.55" } },
    );
    expect(blockedWasmResp.status).toBe(400);
    expect(((await blockedWasmResp.json()) as CloudApiFailure).error.code).toBe("EXTENSION_NOT_ALLOWED");

    const meshFileResp = await h.fetch(
      `${PORTAL}/api/v1/releases/${openGame.releaseId}/remix-bundle/files/assets/mesh.glb`,
      { headers: { "cf-connecting-ip": "203.0.113.55" } },
    );
    expect(meshFileResp.status).toBe(200);
    expect(meshFileResp.headers.get("content-disposition")).toBe('attachment; filename="mesh.glb"');
    expect(meshFileResp.headers.get("x-content-type-options")).toBe("nosniff");
    expect(meshFileResp.headers.get("x-robots-tag")).toBe("noindex, nofollow");
    expect(meshFileResp.headers.get("cache-control")).toBe("no-store");
    expect(meshFileResp.headers.get(CLOUD_UPLOAD_HEADERS.sha256)).toBe(await sha256Hex(glbBytes));
    expect(new Uint8Array(await meshFileResp.arrayBuffer())).toEqual(glbBytes);

    // 5. Rate limits on bundle & file downloads return 429 REMIX_RATE_LIMITED (retryable)
    expect(
      (
        await h.fetch(`${PORTAL}/api/v1/releases/${openGame.releaseId}/remix-bundle`, {
          headers: { "cf-connecting-ip": "203.0.113.55" },
        })
      ).status,
    ).toBe(200);
    const bundleRateLimited = await h.fetch(
      `${PORTAL}/api/v1/releases/${openGame.releaseId}/remix-bundle`,
      { headers: { "cf-connecting-ip": "203.0.113.55" } },
    );
    expect(bundleRateLimited.status).toBe(429);
    const bundleRlJson = (await bundleRateLimited.json()) as CloudApiFailure;
    expect(bundleRlJson.error.code).toBe("REMIX_RATE_LIMITED");
    expect(bundleRlJson.error.retryable).toBe(true);

    expect(
      (
        await h.fetch(`${PORTAL}/api/v1/releases/${openGame.releaseId}/remix-bundle/files/index.html`, {
          headers: { "cf-connecting-ip": "203.0.113.55" },
        })
      ).status,
    ).toBe(200);
    const fileRateLimited = await h.fetch(
      `${PORTAL}/api/v1/releases/${openGame.releaseId}/remix-bundle/files/main.js`,
      { headers: { "cf-connecting-ip": "203.0.113.55" } },
    );
    expect(fileRateLimited.status).toBe(429);
    expect(((await fileRateLimited.json()) as CloudApiFailure).error.code).toBe("REMIX_RATE_LIMITED");

    // 6. Bob publishes a Remix referencing openGame while attempting to forge remixedFromTitle / remixedFromAuthorHandle
    const bobRemix = await publishSimpleGame(h, {
      accessToken: bob.accessToken,
      engineId: "three-3d",
      visibility: "public",
      title: "Bob's Turbo Remix",
      projectKey: "proj_bob_remix",
      projectSlug: "bob-turbo-remix",
      remixedFromReleaseId: openGame.releaseId,
      extraMetadata: {
        remixedFromTitle: "FORGED FAKE TITLE",
        remixedFromAuthorHandle: "forged-hacker",
      },
      ip: "198.51.100.92",
    });

    // Server MUST ignore client-forged attribution and copy authoritative D1 source metadata
    expect(bobRemix.remixedFromReleaseId).toBe(openGame.releaseId);
    expect(bobRemix.remixedFromTitle).toBe(`Alice's <3D> Sandbox`);
    expect(bobRemix.remixedFromAuthorHandle).toBe(openGame.author.handle);

    // Source release remixCount incremented to 1
    const sourceAfterRemix = (await (
      await h.fetch(`${PORTAL}/api/v1/releases/${openGame.releaseId}`)
    ).json()) as CloudApiSuccess<CloudReleasePlayResponse>;
    if (sourceAfterRemix.data.available) {
      expect(sourceAfterRemix.data.release.remixCount).toBe(1);
    }

    // Bob's play page displays escaped attribution bar "改编自 @handle · 原作名"
    const bobPlayHtml = await (await h.fetch(`${PORTAL}/p/bob-turbo-remix`)).text();
    expect(bobPlayHtml).toContain('data-remix-attribution="true"');
    expect(bobPlayHtml).toContain(
      `改编自 @${openGame.author.handle} · Alice&#39;s &lt;3D&gt; Sandbox`,
    );
    expect(bobPlayHtml).not.toContain("FORGED FAKE TITLE");
    expect(bobPlayHtml).not.toContain("forged-hacker");

    // PATCH allowRemix toggle on lockedGame immediately enables and disables Remix
    const enableRemix = await h.fetch(`${PORTAL}/api/v1/releases/${lockedGame.releaseId}`, {
      method: "PATCH",
      headers: {
        authorization: `Bearer ${alice.accessToken}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ allowRemix: true }),
    });
    expect(enableRemix.status).toBe(200);
    expect(
      (
        await h.fetch(`${PORTAL}/api/v1/releases/${lockedGame.releaseId}/remix-bundle`, {
          headers: { "cf-connecting-ip": "203.0.113.66" },
        })
      ).status,
    ).toBe(200);
    const disableRemix = await h.fetch(`${PORTAL}/api/v1/releases/${lockedGame.releaseId}`, {
      method: "PATCH",
      headers: {
        authorization: `Bearer ${alice.accessToken}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ allowRemix: false }),
    });
    expect(disableRemix.status).toBe(200);
    expect(
      (
        await h.fetch(`${PORTAL}/api/v1/releases/${lockedGame.releaseId}/remix-bundle`, {
          headers: { "cf-connecting-ip": "203.0.113.66" },
        })
      ).status,
    ).toBe(403);
  });

  it("Red-Team #2: disconnect-after-commit idempotent replay returns committed receipt without duplicates while rejecting mismatched digest/metadata or stale pointers with 409", async () => {
    const h = makeHarness({ initialTimeIso: "2026-06-11T10:00:00.000Z" });
    const alice = await signInDesktopViaEmailOtp(h, "idem-alice@example.com", "198.51.100.81");
    const bob = await signInDesktopViaEmailOtp(h, "idem-bob@example.com", "198.51.100.82");

    const htmlV1 = new TextEncoder().encode("<!doctype html><html><body>Idem Replay V1</body></html>");
    const htmlV1Sha = await sha256Hex(htmlV1);
    const htmlV2 = new TextEncoder().encode("<!doctype html><html><body>Idem Replay V2 Different</body></html>");
    const htmlV2Sha = await sha256Hex(htmlV2);

    const idemKey = "pmpub-disconnect-replay-0001";
    const createBodyV1 = {
      manifest: {
        schemaVersion: 1,
        engineId: "phaser-2d",
        servingProfile: "standard-static",
        entry: "index.html",
        artifactDigestHex: htmlV1Sha,
        files: [{ path: "index.html", bytes: htmlV1.byteLength, sha256Hex: htmlV1Sha, contentType: "text/html" }],
        totalBytes: htmlV1.byteLength,
      },
      metadata: {
        title: "Disconnect Recovery Game",
        description: "First publish with expectedProjectAbsent",
        tags: ["arcade"],
        visibility: "public",
        projectKey: "proj_disconnect_recovery",
        projectSlug: "disconnect-recovery",
        idempotencyKey: idemKey,
      },
      expectedProjectAbsent: true,
    };

    // 1. First publish creates session, uploads, and commits (simulate client disconnecting before reading response)
    const createRes1 = await h.fetch(`${PORTAL}/api/v1/publish/sessions`, {
      method: "POST",
      headers: { authorization: `Bearer ${alice.accessToken}`, "content-type": "application/json" },
      body: JSON.stringify(createBodyV1),
    });
    expect(createRes1.status).toBe(201);
    const sess1 = ((await createRes1.json()) as CloudApiSuccess<CloudCreatePublishSessionResponse>).data;

    expect(
      (
        await h.fetch(sess1.uploadFiles[0]!.uploadUrl, {
          method: "PUT",
          headers: { authorization: `Bearer ${alice.accessToken}`, "content-type": "text/html; charset=utf-8" },
          body: htmlV1,
        })
      ).status,
    ).toBe(200);

    const secondFirst = await h.fetch(`${PORTAL}/api/v1/publish/sessions`, {
      method: "POST",
      headers: { authorization: `Bearer ${alice.accessToken}`, "content-type": "application/json" },
      body: JSON.stringify({
        ...createBodyV1,
        metadata: { ...createBodyV1.metadata, idempotencyKey: "pmpub-parallel-first-0002" },
      }),
    });
    expect(secondFirst.status).toBe(201);
    const second = ((await secondFirst.json()) as CloudApiSuccess<CloudCreatePublishSessionResponse>).data;
    expect((await h.fetch(second.uploadFiles[0]!.uploadUrl, {
      method: "PUT",
      headers: { authorization: `Bearer ${alice.accessToken}`, "content-type": "text/html; charset=utf-8" },
      body: htmlV1,
    })).status).toBe(200);

    const commitHeaders = { authorization: `Bearer ${alice.accessToken}`, "content-type": "application/json" };
    // The commit body is empty. The first-publish condition is part of the saved session.
    const commitRes1 = await h.fetch(sess1.commitUrl, { method: "POST", headers: commitHeaders });
    expect(commitRes1.status).toBe(201);
    const committed1 = ((await commitRes1.json()) as CloudApiSuccess<CloudPublishedRelease>).data;
    const lostRace = await h.fetch(second.commitUrl, { method: "POST", headers: commitHeaders });
    expect(lostRace.status).toBe(409);
    expect(await lostRace.json()).toMatchObject({ ok: false, error: { code: "REVISION_CONFLICT" } });
    expect((await h.bucket.list({ prefix: `releases/${second.releaseId}/` })).objects).toHaveLength(0);

    const commitReplay = await h.fetch(sess1.commitUrl, { method: "POST", headers: commitHeaders });
    expect(commitReplay.status).toBe(409);
    expect(await commitReplay.json()).toMatchObject({ ok: false, error: { code: "RELEASE_IMMUTABLE" } });

    // 2b. Replay create-session endpoint with EXACT same (author, idempotencyKey, digest, metadata)
    // -> 200 OK with alreadyCommitted=true and exact committed release (ZERO duplicate releases!)
    const createReplay = await h.fetch(`${PORTAL}/api/v1/publish/sessions`, {
      method: "POST",
      headers: { authorization: `Bearer ${alice.accessToken}`, "content-type": "application/json" },
      body: JSON.stringify(createBodyV1),
    });
    expect(createReplay.status).toBe(200);
    const replayPayload = (
      (await createReplay.json()) as CloudApiSuccess<
        CloudCreatePublishSessionResponse & { alreadyCommitted?: boolean; release?: CloudPublishedRelease }
      >
    ).data;
    expect(replayPayload.alreadyCommitted).toBe(true);
    expect(replayPayload.uploadFiles).toEqual([]);
    expect(replayPayload.release?.releaseId).toBe(committed1.releaseId);
    expect(replayPayload.release?.projectUrl).toBe(committed1.projectUrl);

    // Verify ZERO duplicate releases were created in D1
    const myReleasesRes = await h.fetch(
      `${PORTAL}/api/v1/me/releases?projectKey=proj_disconnect_recovery`,
      { headers: { authorization: `Bearer ${alice.accessToken}` } },
    );
    const myReleases = ((await myReleasesRes.json()) as CloudApiSuccess<CloudMyReleasesResponse>).data;
    expect(myReleases.items).toHaveLength(1);
    expect(myReleases.items[0]?.releaseId).toBe(committed1.releaseId);
    expect(myReleases.projectLatestRelease?.releaseId).toBe(committed1.releaseId);

    // 3. Replaying same idempotencyKey with a DIFFERENT artifact digest MUST reject with 409 CONFLICT
    const diffDigestRes = await h.fetch(`${PORTAL}/api/v1/publish/sessions`, {
      method: "POST",
      headers: { authorization: `Bearer ${alice.accessToken}`, "content-type": "application/json" },
      body: JSON.stringify({
        ...createBodyV1,
        manifest: {
          ...createBodyV1.manifest,
          artifactDigestHex: htmlV2Sha,
          files: [{ path: "index.html", bytes: htmlV2.byteLength, sha256Hex: htmlV2Sha, contentType: "text/html" }],
          totalBytes: htmlV2.byteLength,
        },
      }),
    });
    expect(diffDigestRes.status).toBe(409);
    expect(((await diffDigestRes.json()) as CloudApiFailure).error.code).toBe("CONFLICT");

    // 4. Replaying same idempotencyKey with DIFFERENT metadata MUST reject with 409 CONFLICT
    const diffMetaRes = await h.fetch(`${PORTAL}/api/v1/publish/sessions`, {
      method: "POST",
      headers: { authorization: `Bearer ${alice.accessToken}`, "content-type": "application/json" },
      body: JSON.stringify({
        ...createBodyV1,
        metadata: { ...createBodyV1.metadata, title: "Tampered Title" },
      }),
    });
    expect(diffMetaRes.status).toBe(409);
    expect(((await diffMetaRes.json()) as CloudApiFailure).error.code).toBe("CONFLICT");

    const wrongProject = await h.fetch(`${PORTAL}/api/v1/publish/sessions`, {
      method: "POST",
      headers: commitHeaders,
      body: JSON.stringify({
        ...createBodyV1,
        metadata: { ...createBodyV1.metadata, projectKey: "another-project" },
      }),
    });
    expect(wrongProject.status).toBe(409);
    expect(await wrongProject.json()).toMatchObject({ ok: false, error: { code: "CONFLICT" } });

    // 5. Fresh publish with expectedProjectAbsent: true when project ALREADY exists MUST reject with 409 REVISION_CONFLICT
    const absentConflict = await h.fetch(`${PORTAL}/api/v1/publish/sessions`, {
      method: "POST",
      headers: { authorization: `Bearer ${alice.accessToken}`, "content-type": "application/json" },
      body: JSON.stringify({
        ...createBodyV1,
        metadata: { ...createBodyV1.metadata, idempotencyKey: "pmpub-fresh-absent-0002" },
        expectedProjectAbsent: true,
      }),
    });
    expect(absentConflict.status).toBe(409);
    expect(((await absentConflict.json()) as CloudApiFailure).error.code).toBe("REVISION_CONFLICT");

    // 6. Fresh update with stale expectedLatestReleaseId MUST reject with 409 REVISION_CONFLICT
    const stalePointer = await h.fetch(`${PORTAL}/api/v1/publish/sessions`, {
      method: "POST",
      headers: { authorization: `Bearer ${alice.accessToken}`, "content-type": "application/json" },
      body: JSON.stringify({
        manifest: createBodyV1.manifest,
        metadata: {
          title: "Stale Pointer Update",
          description: "Should fail 409",
          tags: ["arcade"],
          visibility: "public",
          projectKey: "proj_disconnect_recovery",
          expectedLatestReleaseId: "relstale00000001",
          idempotencyKey: "pmpub-stale-ptr-0003",
        },
      }),
    });
    expect(stalePointer.status).toBe(409);
    expect(((await stalePointer.json()) as CloudApiFailure).error.code).toBe("REVISION_CONFLICT");

    // 7. Another author cannot recover Alice's committed session via her commitUrl
    const crossAuthorCommit = await h.fetch(sess1.commitUrl, {
      method: "POST",
      headers: { authorization: `Bearer ${bob.accessToken}` },
    });
    expect(crossAuthorCommit.status).toBe(403);
    const otherAuthorReplay = await h.fetch(`${PORTAL}/api/v1/publish/sessions`, {
      method: "POST",
      headers: { authorization: `Bearer ${bob.accessToken}`, "content-type": "application/json" },
      body: JSON.stringify(createBodyV1),
    });
    expect(otherAuthorReplay.status).toBe(409);
    expect(await otherAuthorReplay.json()).toMatchObject({
      ok: false, error: { code: "PROJECT_SLUG_CONFLICT" },
    });
  });

  it("renders R6-C mobile play shell, dynamic viewport & safe-area rules, expanded exit bar, and preserves embed/gallery/fail-closed isolation", async () => {
    const h = makeHarness();
    const alice = await signInDesktopViaEmailOtp(h, "r6c-ssr@example.com");

    const pub = await publishSimpleGame(h, {
      accessToken: alice.accessToken,
      engineId: "phaser-2d",
      visibility: "public",
      title: "Mobile Shell <Test> & Co",
      description: "Responsive mobile portrait stage test",
      tags: ["mobile", "2d"],
      projectKey: "proj_r6c_mobile_ssr",
      projectSlug: "r6c-mobile-ssr",
      revisionNumber: 1,
      allowRemix: true,
    });
    const unlisted = await publishSimpleGame(h, {
      accessToken: alice.accessToken,
      engineId: "three-3d",
      visibility: "unlisted",
      title: "Unlisted Mobile 3D",
      projectKey: "proj_r6c_unlisted",
      revisionNumber: 1,
    });

    // Both fixed /g/:releaseId and stable /p/:slug share the R6-C mobile play shell
    for (const playPath of [`/g/${pub.releaseId}`, `/p/r6c-mobile-ssr`, `/g/${unlisted.releaseId}`]) {
      const res = await h.fetch(`${PORTAL}${playPath}`);
      expect(res.status).toBe(200);
      expect(res.headers.get("x-frame-options")).toBe("DENY");
      const html = await res.text();
      expect(html).toContain('content="width=device-width, initial-scale=1, viewport-fit=cover"');
      expect(html).toContain('<body class="pm-page-play">');
      expect(html).toContain('id="pm-play-stage"');
      expect(html).toContain('data-fullscreen-state="idle"');
      expect(html).toContain('data-expanded-bar="true" hidden');
      expect(html).toContain('data-exit-expanded="true"');
      expect(html).toContain('loading="eager"');
      expect(html).toContain('sandbox="allow-scripts allow-same-origin"');
      expect(html).toContain('referrerpolicy="no-referrer"');
      expect(html).toContain("100dvh");
      expect(html).toContain("100svh");
      expect(html).toContain("env(safe-area-inset-top)");
      expect(html).toContain("env(safe-area-inset-bottom)");
      expect(html).toContain("min-height:44px");
      // Strict zero inline scripts, zero inline event handlers, zero external stylesheet/script links
      expect(html.match(/<script\b(?![^>]*\bsrc=)/gi)).toBeNull();
      expect(html.match(/\son[a-z]+\s*=/gi)).toBeNull();
      const scriptSrcs = Array.from(html.matchAll(/<script\b[^>]*\bsrc="([^"]+)"/gi), (m) => m[1]);
      expect(scriptSrcs).toEqual(["/assets/portal-client.js?v=3"]);
    }

    // Gallery `/` and `/auth/desktop` do NOT receive mobile play shell body class or viewport-fit=cover
    const galleryHtml = await (await h.fetch(`${PORTAL}/`)).text();
    expect(galleryHtml).not.toContain('class="pm-page-play"');
    expect(galleryHtml).not.toContain("viewport-fit=cover");

    // Embed shell `/g/:id?embed=1` and `/p/:slug?embed=1` remain chromeless desktop embeds
    for (const embedPath of [`/g/${pub.releaseId}?embed=1`, `/p/r6c-mobile-ssr?embed=1`]) {
      const embedRes = await h.fetch(`${PORTAL}${embedPath}`);
      expect(embedRes.status).toBe(200);
      expect(embedRes.headers.get("x-frame-options")).toBeNull();
      expect(embedRes.headers.get("content-security-policy")).toContain("frame-ancestors pressmake:");
      expect(embedRes.headers.get("content-security-policy")).toContain("connect-src 'none'");
      const embedHtml = await embedRes.text();
      expect(embedHtml).toContain('id="pm-embed-iframe"');
      expect(embedHtml).not.toContain("pm-page-play");
      expect(embedHtml).not.toContain("pm-stage-fs-bar");
      expect(embedHtml).not.toContain("portal-client.js");
    }

    // Admin takedown fails closed on both /g/:id and /p/:slug without leaking title or iframe
    const takedownRes = await h.fetch(`${PORTAL}/api/v1/admin/releases/${pub.releaseId}/takedown`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${h.env.ADMIN_TOKEN}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ reason: "policy_check", purgeAssets: true }),
    });
    expect(takedownRes.status).toBe(200);
    for (const blockedPath of [`/g/${pub.releaseId}`, `/p/r6c-mobile-ssr`]) {
      const blocked = await h.fetch(`${PORTAL}${blockedPath}`);
      expect(blocked.status).toBe(451);
      const blockedHtml = await blocked.text();
      expect(blockedHtml).not.toContain("pm-game-iframe");
      expect(blockedHtml).not.toContain("Mobile Shell");
    }
  });
});
