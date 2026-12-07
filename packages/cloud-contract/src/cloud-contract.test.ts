import { describe, expect, it } from "vitest";
import {
  CLOUD_API_ROUTES,
  CLOUD_CLEAN_COVER_BRIDGE_EVENTS,
  CLOUD_CONTRACT_PHASE,
  CLOUD_CONTRACT_VERSION,
  CLOUD_COOKIE_NAMES,
  CLOUD_COVER_CAPTURE_SPEC,
  CLOUD_DEFAULT_QUOTAS,
  CLOUD_ERROR_CODES,
  CLOUD_FEED_PRIMARY_SORT_VALUES,
  CLOUD_FEED_SORT_VALUES,
  CLOUD_FEED_TIME_RANGE_VALUES,
  CLOUD_IPC_CHANNELS,
  CLOUD_LIMITS,
  CLOUD_PROJECT_UNAVAILABLE_POLICY,
  CLOUD_REMIX_ALLOWED_EXTENSIONS,
  CLOUD_REMIX_LIMITS,
  CLOUD_RESERVED_PROJECT_SLUGS,
  CLOUD_VIEW_SOURCES,
  DEFAULT_PORTAL_ORIGIN,
  DEFAULT_SANDBOX_HOST_PATTERN,
  DESKTOP_EMBED_ANCESTOR_SCHEME,
  GAME_IFRAME_SANDBOX_VALUE,
  GITHUB_AVATAR_ORIGIN,
  assertValidProjectSlug,
  assertValidReleaseId,
  assessCoverForCloudPublish,
  buildClearHostOnlyCookieHeader,
  buildDesktopWorkbenchCloudCspSources,
  buildGameIframeAttributes,
  buildHostOnlyCookieHeader,
  buildPortalCoverResponseHeaders,
  buildPortalCoverUrl,
  buildPortalCsp,
  buildPortalEmbedIframeAttributes,
  buildPortalEmbedPlayUrl,
  buildPortalOpenGraphMetadata,
  buildPortalPlayUrl,
  buildPortalProjectEmbedUrl,
  buildPortalProjectUrl,
  buildPortalResponseHeaders,
  buildRemixAttributionRecord,
  buildSandboxAssetUrl,
  buildSandboxCsp,
  buildSandboxCspWildcardOrigin,
  buildSandboxHostname,
  buildSandboxOrigin,
  buildSandboxResponseHeaders,
  canReleaseBeRemixed,
  classifyCloudRequestHost,
  cloudFail,
  cloudOk,
  computeNextMonotonicRevisionNumber,
  createCloudError,
  deriveCloudflareWorkerRoutes,
  detectBlockedSecretFilePath,
  escapeHtmlText,
  formatProjectSlugCandidate,
  formatReleaseIdFromBytes,
  getCloudFeedTimeRangeCutoffIso,
  getHttpStatusForCloudError,
  inferAllowedCloudContentType,
  inferAllowedRemixContentType,
  isAllowedCloudProjectUrl,
  isAllowedCloudShareUrl,
  isAllowedContentTypeForPath,
  isAllowedDesktopCloudCoverUrl,
  isAllowedDesktopCloudFrameUrl,
  isAllowedDesktopCloudSubresourceUrl,
  isAllowedRemixFileExtension,
  isCloudErrorPayload,
  isSafeCloudAvatarUrl,
  isScannableTextPath,
  isValidProjectSlug,
  isValidReleaseId,
  manifestRequiresWasmEval,
  normalizeCloudFeedSort,
  normalizeCloudOriginConfig,
  parseReleaseIdFromSandboxHost,
  renderPortalOpenGraphHtml,
  resolveCloudOriginConfigFromEnv,
  resolveDesktopCloudOriginConfigFromEnv,
  resolveRemixImportPathSegments,
  resolveStableProjectAccess,
  scanTextForSecrets,
  shouldDedupeFeedProjects,
  shouldNoIndexPortalRelease,
  validateAdminRestoreRequest,
  validateAdminTakedownRequest,
  validateCommitPublishSessionRequest,
  validateCoverImageBytes,
  validateCreatePublishSessionRequest,
  validateCreateReportRequest,
  validateDesktopExchangeRequest,
  validateEmailOtpRequest,
  validateEmailOtpVerifyRequest,
  validateFeedQuery,
  validateProjectSlugParam,
  validatePublishManifest,
  validateRecordViewRequest,
  validateReleaseIdParam,
  validateReleaseLikeBody,
  validateReleaseMetadataInput,
  validateRemixAttributionRecord,
  validateRemixBundleManifest,
  validateRemixFileRoutePath,
  validateSafeRelativeArtifactPath,
  validateSafeRemixRelativePath,
  validateUpdateReleaseRequest,
  type CloudCommunityReleaseCard,
  type CloudPublishedRelease,
  type PressMakeCloudDesktopBridgeComplete,
  type PressMakeCloudDesktopBridgePhase2Complete,
} from "./index.js";

const SAMPLE_SHA = "a".repeat(64);
const SAMPLE_SHA_B = "b".repeat(64);
const SAMPLE_RELEASE_ID = "k9m4p2x7q3n8v5r1";
const SAMPLE_PKCE_VERIFIER = "a".repeat(64);
const SAMPLE_PKCE_CHALLENGE = "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM";

function makeMinimalPng(width: number, height: number): Uint8Array {
  const buf = new Uint8Array(33);
  buf.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
  const view = new DataView(buf.buffer);
  view.setUint32(8, 13, false); // IHDR length
  buf.set([0x49, 0x48, 0x44, 0x52], 12); // "IHDR"
  view.setUint32(16, width, false);
  view.setUint32(20, height, false);
  buf[24] = 8; // bit depth
  buf[25] = 6; // RGBA
  return buf;
}

function makeMinimalJpeg(width: number, height: number): Uint8Array {
  const buf = new Uint8Array(18);
  buf.set([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x04, 0x00, 0x00], 0); // SOI + tiny APP0
  buf.set([0xff, 0xc0, 0x00, 0x08, 0x08], 8); // SOF0
  const view = new DataView(buf.buffer);
  view.setUint16(13, height, false);
  view.setUint16(15, width, false);
  buf[17] = 3;
  return buf;
}

function makeMinimalWebpVp8x(width: number, height: number): Uint8Array {
  const buf = new Uint8Array(30);
  // "RIFF" + size + "WEBP" + "VP8X"
  buf.set([0x52, 0x49, 0x46, 0x46, 0x16, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50], 0);
  buf.set([0x56, 0x50, 0x38, 0x58, 0x0a, 0x00, 0x00, 0x00], 12);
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

function makeMinimalWebpVp8l(width: number, height: number): Uint8Array {
  const buf = new Uint8Array(30);
  buf.set([0x52, 0x49, 0x46, 0x46, 0x16, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50], 0);
  buf.set([0x56, 0x50, 0x38, 0x4c, 0x0a, 0x00, 0x00, 0x00], 12);
  buf[20] = 0x2f; // VP8L signature byte
  const w = width - 1;
  const h = height - 1;
  buf[21] = w & 0xff;
  buf[22] = ((w >> 8) & 0x3f) | ((h & 0x03) << 6);
  buf[23] = (h >> 2) & 0xff;
  buf[24] = (h >> 10) & 0x0f;
  return buf;
}

function makeMinimalWebpVp8Lossy(width: number, height: number): Uint8Array {
  const buf = new Uint8Array(30);
  buf.set([0x52, 0x49, 0x46, 0x46, 0x16, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50], 0);
  buf.set([0x56, 0x50, 0x38, 0x20, 0x0a, 0x00, 0x00, 0x00], 12);
  buf[23] = 0x9d;
  buf[24] = 0x01;
  buf[25] = 0x2a;
  buf[26] = width & 0xff;
  buf[27] = (width >> 8) & 0x3f;
  buf[28] = height & 0xff;
  buf[29] = (height >> 8) & 0x3f;
  return buf;
}

function makeValidManifest(overrides: Record<string, unknown> = {}) {
  return {
    schemaVersion: 1,
    engineId: "three-3d",
    servingProfile: "standard-static",
    entry: "index.html",
    artifactDigestHex: SAMPLE_SHA,
    files: [
      {
        path: "index.html",
        bytes: 1024,
        sha256Hex: SAMPLE_SHA,
        contentType: "text/html; charset=utf-8",
      },
      {
        path: "assets/main.js",
        bytes: 4096,
        sha256Hex: SAMPLE_SHA_B,
        contentType: "text/javascript; charset=utf-8",
      },
      {
        path: "assets/models/hero.glb",
        bytes: 8192,
        sha256Hex: SAMPLE_SHA,
        contentType: "model/gltf-binary",
      },
      {
        path: "assets/hdri/sky.hdr",
        bytes: 2048,
        sha256Hex: SAMPLE_SHA_B,
        contentType: "application/octet-stream",
      },
    ],
    totalBytes: 1024 + 4096 + 8192 + 2048,
    ...overrides,
  };
}

describe("@pressmake/cloud-contract errors & constants", () => {
  it("maps every CloudErrorCode to a valid HTTP 4xx/5xx status and builds typed envelopes", () => {
    expect(CLOUD_CONTRACT_VERSION).toBe(1);
    expect(CLOUD_IPC_CHANNELS.publishRevision).toBe("pressmake:cloud:publishRevision");
    for (const code of CLOUD_ERROR_CODES) {
      const status = getHttpStatusForCloudError(code);
      expect(status).toBeGreaterThanOrEqual(400);
      expect(status).toBeLessThan(600);
      const err = createCloudError(code, `err:${code}`);
      expect(isCloudErrorPayload(err)).toBe(true);
    }
    expect(cloudOk({ id: 1 })).toEqual({ ok: true, data: { id: 1 } });
    const fail = cloudFail("RATE_LIMITED", "slow down", { retryAfterSeconds: 30 });
    expect(fail.ok).toBe(false);
    expect(fail.error.retryable).toBe(true);
    expect(isCloudErrorPayload({ code: "NOPE", message: "x", retryable: false })).toBe(false);
  });
});

describe("@pressmake/cloud-contract origin, routing, cookie, iframe & CSP policy", () => {
  it("defaults to play.bigsmart.cc + g-{releaseId}.bigsmart.cc (1st-level Universal SSL)", () => {
    const cfg = normalizeCloudOriginConfig();
    expect(cfg.portalOrigin).toBe(DEFAULT_PORTAL_ORIGIN);
    expect(cfg.sandboxHostPattern).toBe(DEFAULT_SANDBOX_HOST_PATTERN);
    expect(deriveCloudflareWorkerRoutes(cfg)).toEqual({
      portalRoute: "play.bigsmart.cc/*",
      sandboxRoute: "*.bigsmart.cc/*",
      universalSslPattern: "*.bigsmart.cc",
    });

    expect(buildPortalPlayUrl(SAMPLE_RELEASE_ID, cfg)).toBe(
      `https://play.bigsmart.cc/g/${SAMPLE_RELEASE_ID}`,
    );
    expect(buildPortalCoverUrl(SAMPLE_RELEASE_ID, "webp", cfg)).toBe(
      `https://play.bigsmart.cc/cdn/covers/${SAMPLE_RELEASE_ID}.webp`,
    );
    expect(buildSandboxHostname(SAMPLE_RELEASE_ID, cfg)).toBe(
      `g-${SAMPLE_RELEASE_ID}.bigsmart.cc`,
    );
    expect(buildSandboxOrigin(SAMPLE_RELEASE_ID, cfg)).toBe(
      `https://g-${SAMPLE_RELEASE_ID}.bigsmart.cc`,
    );
    expect(buildSandboxAssetUrl(SAMPLE_RELEASE_ID, "assets/main.js", cfg)).toBe(
      `https://g-${SAMPLE_RELEASE_ID}.bigsmart.cc/assets/main.js`,
    );
  });

  it("supports seamless 1-line switch to independent dual domains via env vars", () => {
    const cfg = resolveCloudOriginConfigFromEnv({
      PORTAL_ORIGIN: "https://play.pressmake.io",
      SANDBOX_HOST_PATTERN: "{releaseId}.pressmakeplay.com",
    });
    expect(cfg.portalOrigin).toBe("https://play.pressmake.io");
    expect(buildSandboxOrigin(SAMPLE_RELEASE_ID, cfg)).toBe(
      `https://${SAMPLE_RELEASE_ID}.pressmakeplay.com`,
    );
    expect(deriveCloudflareWorkerRoutes(cfg)).toEqual({
      portalRoute: "play.pressmake.io/*",
      sandboxRoute: "*.pressmakeplay.com/*",
      universalSslPattern: "*.pressmakeplay.com",
    });
    expect(classifyCloudRequestHost("play.pressmake.io", cfg)).toEqual({ kind: "portal" });
    expect(classifyCloudRequestHost(`${SAMPLE_RELEASE_ID}.pressmakeplay.com`, cfg)).toEqual({
      kind: "sandbox",
      releaseId: SAMPLE_RELEASE_ID,
    });
  });

  it("rejects multi-level wildcards, nested portal subdomains, collisions, and insecure HTTP", () => {
    expect(() =>
      normalizeCloudOriginConfig({
        portalOrigin: "https://play.bigsmart.cc",
        sandboxHostPattern: "g-{releaseId}.play.bigsmart.cc",
      }),
    ).toThrow(/must not be nested under PORTAL_ORIGIN/);

    expect(() =>
      normalizeCloudOriginConfig({
        portalOrigin: "https://play.bigsmart.cc",
        sandboxHostPattern: "{releaseId}.bigsmart.cc",
      }),
    ).toThrow(/must include a label prefix or suffix/);

    expect(() =>
      normalizeCloudOriginConfig({
        portalOrigin: "https://play.bigsmart.cc",
        sandboxHostPattern: "assets.{releaseId}.bigsmart.cc",
      }),
    ).toThrow(/leftmost DNS label only/);

    expect(() =>
      normalizeCloudOriginConfig({
        portalOrigin: "https://play.bigsmart.cc",
        sandboxHostPattern: "g-*.bigsmart.cc",
      }),
    ).toThrow(/bare host pattern/);

    expect(() =>
      normalizeCloudOriginConfig({
        portalOrigin: "http://play.bigsmart.cc",
        sandboxHostPattern: "g-{releaseId}.bigsmart.cc",
      }),
    ).toThrow(/must use https/);

    // Localhost HTTP allowed strictly when explicitly opted in for dev/test
    const devCfg = normalizeCloudOriginConfig({
      portalOrigin: "http://localhost:8787",
      sandboxHostPattern: "g-{releaseId}.localhost:8787",
      allowLocalhostHttp: true,
    });
    expect(buildSandboxOrigin(SAMPLE_RELEASE_ID, devCfg)).toBe(
      `http://g-${SAMPLE_RELEASE_ID}.localhost:8787`,
    );
    expect(classifyCloudRequestHost(`g-${SAMPLE_RELEASE_ID}.localhost:8787`, devCfg)).toEqual({
      kind: "sandbox",
      releaseId: SAMPLE_RELEASE_ID,
    });
    expect(classifyCloudRequestHost("localhost:8787", devCfg)).toEqual({ kind: "portal" });

    // Sibling play.localhost dev config works, while nesting under play.localhost is still blocked
    const siblingDev = normalizeCloudOriginConfig({
      portalOrigin: "http://play.localhost:8787",
      sandboxHostPattern: "g-{releaseId}.localhost:8787",
      allowLocalhostHttp: true,
    });
    expect(classifyCloudRequestHost("play.localhost:8787", siblingDev)).toEqual({ kind: "portal" });
    expect(() =>
      normalizeCloudOriginConfig({
        portalOrigin: "http://play.localhost:8787",
        sandboxHostPattern: "g-{releaseId}.play.localhost:8787",
        allowLocalhostHttp: true,
      }),
    ).toThrow(/must not be nested under PORTAL_ORIGIN/);

    // Bias-free opaque releaseId encoding
    const encodedId = formatReleaseIdFromBytes(new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]));
    expect(isValidReleaseId(encodedId)).toBe(true);
    expect(encodedId).toHaveLength(16);
    expect(() => formatReleaseIdFromBytes(new Uint8Array(4))).toThrow();
  });

  it("classifies Host headers safely and rejects spoofed or malformed sandbox hosts", () => {
    expect(classifyCloudRequestHost("play.bigsmart.cc")).toEqual({ kind: "portal" });
    expect(classifyCloudRequestHost(`g-${SAMPLE_RELEASE_ID}.bigsmart.cc`)).toEqual({
      kind: "sandbox",
      releaseId: SAMPLE_RELEASE_ID,
    });
    expect(parseReleaseIdFromSandboxHost(`g-${SAMPLE_RELEASE_ID}.bigsmart.cc:443`)).toBe(
      SAMPLE_RELEASE_ID,
    );
    expect(parseReleaseIdFromSandboxHost("g-short.bigsmart.cc")).toBeNull();
    expect(parseReleaseIdFromSandboxHost(`a.g-${SAMPLE_RELEASE_ID}.bigsmart.cc`)).toBeNull();
    expect(classifyCloudRequestHost("evil.com")).toEqual({ kind: "unknown" });
    expect(isValidReleaseId(SAMPLE_RELEASE_ID)).toBe(true);
    expect(isValidReleaseId("bad_id_with_underscore")).toBe(false);
    expect(() => assertValidReleaseId("short")).toThrow();
  });

  it("enforces __Host- cookies without Domain= to block subdomain Cookie Tossing", () => {
    const cookie = buildHostOnlyCookieHeader({
      name: CLOUD_COOKIE_NAMES.session,
      value: "sess_token_value_1234567890",
      maxAgeSeconds: 3600,
    });
    expect(cookie).toBe(
      "__Host-pm_session=sess_token_value_1234567890; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=3600",
    );
    expect(cookie).not.toMatch(/Domain=/i);

    const cleared = buildClearHostOnlyCookieHeader(CLOUD_COOKIE_NAMES.session);
    expect(cleared).toContain("Max-Age=0");
    expect(cleared).not.toMatch(/Domain=/i);

    expect(() =>
      buildHostOnlyCookieHeader({ name: "pm_session", value: "abc123" }),
    ).toThrow(/__Host-/);
    expect(() =>
      buildHostOnlyCookieHeader({ name: "__Host-pm_session", value: "bad; Domain=bigsmart.cc" }),
    ).toThrow(/forbidden characters/);
  });

  it("generates locked iframe sandbox attributes and strict sandbox/portal CSP headers", () => {
    const iframe = buildGameIframeAttributes({
      releaseId: SAMPLE_RELEASE_ID,
      title: "Sunlit Cove",
    });
    expect(iframe.sandbox).toBe(GAME_IFRAME_SANDBOX_VALUE);
    expect(iframe.sandbox).toBe("allow-scripts allow-same-origin");
    expect(iframe.sandbox).not.toContain("allow-top-navigation");
    expect(iframe.sandbox).not.toContain("allow-popups");
    expect(iframe.sandbox).not.toContain("allow-forms");
    expect(iframe.referrerpolicy).toBe("no-referrer");
    expect(iframe.src).toBe(`https://g-${SAMPLE_RELEASE_ID}.bigsmart.cc/index.html`);

    const phaserCsp = buildSandboxCsp({ allowWasmEval: false });
    expect(phaserCsp).toContain("default-src 'none'");
    expect(phaserCsp).toContain("script-src 'self';");
    expect(phaserCsp).not.toContain("'wasm-unsafe-eval'");
    expect(phaserCsp).toContain("worker-src 'none'");
    expect(phaserCsp).toContain("form-action 'none'");
    expect(phaserCsp).toContain("frame-ancestors https://play.bigsmart.cc");

    const threeCsp = buildSandboxCsp({ allowWasmEval: true });
    expect(threeCsp).toContain("script-src 'self' 'wasm-unsafe-eval'");

    const sandboxHeaders = buildSandboxResponseHeaders({
      contentType: "text/javascript; charset=utf-8",
      allowWasmEval: true,
      contentLength: 4096,
    });
    expect(sandboxHeaders["x-content-type-options"]).toBe("nosniff");
    expect(sandboxHeaders["x-robots-tag"]).toBe("noindex, nofollow, noarchive");
    expect(sandboxHeaders["cache-control"]).toBe("public, max-age=31536000, immutable");
    expect(sandboxHeaders["cross-origin-resource-policy"]).toBe("same-origin");

    const unlistedPortalHeaders = buildPortalResponseHeaders({
      sandboxOrigin: buildSandboxOrigin(SAMPLE_RELEASE_ID),
      allowTurnstile: true,
      noindex: shouldNoIndexPortalRelease("unlisted"),
    });
    expect(unlistedPortalHeaders["x-robots-tag"]).toBe("noindex, nofollow");
    expect(unlistedPortalHeaders["x-frame-options"]).toBe("DENY");
    expect(unlistedPortalHeaders["content-security-policy"]).toContain(
      `frame-src https://g-${SAMPLE_RELEASE_ID}.bigsmart.cc https://challenges.cloudflare.com`,
    );

    expect(buildPortalCsp()).toContain("frame-src 'none'");
    expect(escapeHtmlText(`<script>alert("x&'y")</script>`)).toBe(
      "&lt;script&gt;alert(&quot;x&amp;&#39;y&quot;)&lt;/script&gt;",
    );
  });
});

describe("@pressmake/cloud-contract manifest, path, MIME, secret scan & cover validation", () => {
  it("validates standard-static Phaser 2D and Three 3D manifests and computes WASM CSP need", () => {
    const three = validatePublishManifest(makeValidManifest());
    expect(three.ok).toBe(true);
    if (three.ok) {
      expect(manifestRequiresWasmEval(three.value)).toBe(true);
    }

    const phaser = validatePublishManifest(
      makeValidManifest({
        engineId: "phaser-2d",
        files: [
          {
            path: "index.html",
            bytes: 512,
            sha256Hex: SAMPLE_SHA,
            contentType: "text/html; charset=utf-8",
          },
          {
            path: "assets/main.js",
            bytes: 2048,
            sha256Hex: SAMPLE_SHA_B,
            contentType: "application/javascript", // legacy alias accepted & canonicalized
          },
        ],
        totalBytes: 2560,
      }),
    );
    expect(phaser.ok).toBe(true);
    if (phaser.ok) {
      expect(phaser.value.files[1]?.contentType).toBe("text/javascript; charset=utf-8");
      expect(manifestRequiresWasmEval(phaser.value)).toBe(false);
    }
  });

  it("rejects Godot, cross-origin-isolated, unsafe paths, secret files, bad MIMEs & quota breaches", () => {
    const godot = validatePublishManifest(makeValidManifest({ engineId: "godot-4" }));
    expect(godot.ok).toBe(false);
    if (!godot.ok) expect(godot.error.code).toBe("UNSUPPORTED_ENGINE");

    const coi = validatePublishManifest(
      makeValidManifest({ servingProfile: "cross-origin-isolated" }),
    );
    expect(coi.ok).toBe(false);
    if (!coi.ok) expect(coi.error.code).toBe("UNSUPPORTED_SERVING_PROFILE");

    expect(validateSafeRelativeArtifactPath("../secret.txt")).toMatchObject({
      ok: false,
      error: { code: "PATH_UNSAFE" },
    });
    expect(validateSafeRelativeArtifactPath("assets/CON.png")).toMatchObject({
      ok: false,
      error: { code: "PATH_UNSAFE" },
    });
    expect(validateSafeRelativeArtifactPath(".env.local")).toMatchObject({
      ok: false,
      error: { code: "SECRET_FILE_BLOCKED" },
    });
    expect(validateSafeRelativeArtifactPath("assets/main.js.map")).toMatchObject({
      ok: false,
      error: { code: "SECRET_FILE_BLOCKED" },
    });
    expect(detectBlockedSecretFilePath("keys/id_rsa").blocked).toBe(true);
    expect(detectBlockedSecretFilePath("assets/credentials.enc.json").blocked).toBe(true);
    expect(inferAllowedCloudContentType("assets/payload.exe")).toMatchObject({
      ok: false,
      error: { code: "EXTENSION_NOT_ALLOWED" },
    });
    expect(isAllowedContentTypeForPath("assets/hero.png", "text/html")).toBe(false);

    // Too many files (>64)
    const manyFiles = Array.from({ length: CLOUD_LIMITS.maxFilesPerRelease + 1 }, (_, i) => ({
      path: i === 0 ? "index.html" : `assets/f${i}.png`,
      bytes: 100,
      sha256Hex: SAMPLE_SHA,
      contentType: i === 0 ? "text/html; charset=utf-8" : "image/png",
    }));
    const tooMany = validatePublishManifest(
      makeValidManifest({ files: manyFiles, totalBytes: manyFiles.length * 100 }),
    );
    expect(tooMany).toMatchObject({ ok: false, error: { code: "TOO_MANY_FILES" } });

    // Oversized bundle (>30 MiB)
    const bigFiles = [
      { path: "index.html", bytes: 100, sha256Hex: SAMPLE_SHA, contentType: "text/html; charset=utf-8" },
      { path: "assets/a.glb", bytes: 15 * 1024 * 1024, sha256Hex: SAMPLE_SHA, contentType: "model/gltf-binary" },
      { path: "assets/b.glb", bytes: 15 * 1024 * 1024, sha256Hex: SAMPLE_SHA_B, contentType: "model/gltf-binary" },
      { path: "assets/c.glb", bytes: 1024, sha256Hex: SAMPLE_SHA, contentType: "model/gltf-binary" },
    ];
    const tooBig = validatePublishManifest(
      makeValidManifest({
        files: bigFiles,
        totalBytes: bigFiles.reduce((acc, f) => acc + f.bytes, 0),
      }),
    );
    expect(tooBig).toMatchObject({ ok: false, error: { code: "BUNDLE_TOO_LARGE" } });

    // Case-insensitive route collision
    const collision = validatePublishManifest(
      makeValidManifest({
        files: [
          { path: "index.html", bytes: 100, sha256Hex: SAMPLE_SHA, contentType: "text/html; charset=utf-8" },
          { path: "assets/Hero.png", bytes: 100, sha256Hex: SAMPLE_SHA, contentType: "image/png" },
          { path: "assets/hero.png", bytes: 100, sha256Hex: SAMPLE_SHA_B, contentType: "image/png" },
        ],
        totalBytes: 300,
      }),
    );
    expect(collision).toMatchObject({ ok: false, error: { code: "MANIFEST_INVALID" } });
  });

  it("scans text artifacts for leaked credentials while redacting snippets and avoiding false positives", () => {
    expect(isScannableTextPath("assets/main.js")).toBe(true);
    expect(isScannableTextPath("assets/hero.glb")).toBe(false);

    const fakeGithub = `ghp_${"A1b2C3d4E5f6".repeat(3)}`;
    const fakeGoogle = `AIza${"XyZ9_12345".repeat(3)}abcde`;
    const leakCode = `
      const k1 = "${fakeGithub}";
      const k2 = "${fakeGoogle}";
      const key = "-----BEGIN PRIVATE KEY-----";
    `;
    const findings = scanTextForSecrets(leakCode, "assets/main.js");
    expect(findings.map((f) => f.ruleId)).toEqual(
      expect.arrayContaining(["private_key_block", "github_token", "google_api_key"]),
    );
    for (const finding of findings) {
      expect(finding.snippetRedacted).not.toContain(fakeGithub);
      expect(finding.snippetRedacted).not.toContain(fakeGoogle);
    }

    const cleanGameJs = `
      export function re_render_scene_frame(state) {
        const meshoptUrl = "./assets/hero.glb";
        return state.score + meshoptUrl.length;
      }
    `;
    expect(scanTextForSecrets(cleanGameJs, "assets/main.js")).toEqual([]);
  });

  it("validates PNG, JPEG, and WebP raster covers by magic bytes & dimensions and blocks SVG/HTML", () => {
    expect(validateCoverImageBytes(makeMinimalPng(640, 360))).toMatchObject({
      ok: true,
      value: { mimeType: "image/png", extension: "png", width: 640, height: 360 },
    });
    expect(validateCoverImageBytes(makeMinimalJpeg(1280, 720))).toMatchObject({
      ok: true,
      value: { mimeType: "image/jpeg", extension: "jpg", width: 1280, height: 720 },
    });
    expect(validateCoverImageBytes(makeMinimalWebpVp8x(800, 450))).toMatchObject({
      ok: true,
      value: { mimeType: "image/webp", extension: "webp", width: 800, height: 450 },
    });
    expect(validateCoverImageBytes(makeMinimalWebpVp8l(512, 512))).toMatchObject({
      ok: true,
      value: { mimeType: "image/webp", extension: "webp", width: 512, height: 512 },
    });
    expect(validateCoverImageBytes(makeMinimalWebpVp8Lossy(960, 540))).toMatchObject({
      ok: true,
      value: { mimeType: "image/webp", extension: "webp", width: 960, height: 540 },
    });

    const svgBytes = new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>');
    expect(validateCoverImageBytes(svgBytes)).toMatchObject({
      ok: false,
      error: { code: "COVER_INVALID" },
    });
    expect(validateCoverImageBytes(makeMinimalPng(32, 32))).toMatchObject({
      ok: false,
      error: { code: "COVER_INVALID" },
    });
    expect(validateCoverImageBytes(makeMinimalPng(4096, 4096))).toMatchObject({
      ok: false,
      error: { code: "COVER_INVALID" },
    });
  });
});

describe("@pressmake/cloud-contract API validators", () => {
  it("validates email OTP, desktop PKCE auth exchange, publish sessions, metadata, feed, reports & moderation", () => {
    expect(CLOUD_API_ROUTES.publishSessionFile("sess-1", "assets/main.js")).toBe(
      "/api/v1/publish/sessions/sess-1/files/assets/main.js",
    );

    const otpReq = validateEmailOtpRequest({
      email: "Creator@Example.com",
      turnstileToken: "cf-turnstile-token-123456",
      intent: "desktop",
      desktopState: "state_opaque_token_123456",
      codeChallenge: SAMPLE_PKCE_CHALLENGE,
      desktopCallbackPort: 45123,
    });
    expect(otpReq.ok).toBe(true);
    if (otpReq.ok) {
      expect(otpReq.value.email).toBe("creator@example.com");
      expect(otpReq.value.desktopCallbackPort).toBe(45123);
    }

    expect(
      validateEmailOtpRequest({ email: "a@b.com", turnstileToken: "" }),
    ).toMatchObject({ ok: false, error: { code: "TURNSTILE_REQUIRED" } });

    expect(
      validateEmailOtpVerifyRequest({ email: "a@b.com", code: "123456" }),
    ).toMatchObject({ ok: true, value: { email: "a@b.com", code: "123456", intent: "web" } });

    expect(
      validateEmailOtpVerifyRequest({ email: "a@b.com", code: "12ab56" }),
    ).toMatchObject({ ok: false, error: { code: "OTP_INVALID" } });

    expect(
      validateDesktopExchangeRequest({
        code: "desktop_auth_code_123456",
        codeVerifier: SAMPLE_PKCE_VERIFIER,
      }),
    ).toMatchObject({ ok: true });

    const pubSession = validateCreatePublishSessionRequest({
      manifest: makeValidManifest(),
      metadata: {
        title: "方块防御 3D",
        description: "守卫中央星核的轻爽 3D 塔防",
        tags: ["3D", "塔防", "3d", "Action"],
        visibility: "public",
      },
      cover: {
        bytes: 40960,
        sha256Hex: SAMPLE_SHA,
        contentType: "image/webp",
      },
    });
    expect(pubSession.ok).toBe(true);
    if (pubSession.ok) {
      expect(pubSession.value.metadata.tags).toEqual(["3D", "塔防", "Action"]);
    }

    expect(validateCommitPublishSessionRequest({})).toMatchObject({ ok: true });

    // Metadata updates allowed; artifact mutation strictly blocked as RELEASE_IMMUTABLE
    expect(
      validateUpdateReleaseRequest({ visibility: "unlisted", title: "新标题" }),
    ).toMatchObject({ ok: true, value: { visibility: "unlisted", title: "新标题" } });
    expect(
      validateUpdateReleaseRequest({ files: [] }),
    ).toMatchObject({ ok: false, error: { code: "RELEASE_IMMUTABLE" } });

    expect(
      validateReleaseMetadataInput({ title: "x", visibility: "private" }),
    ).toMatchObject({ ok: false, error: { code: "INVALID_REQUEST" } });
    const secretMetadata = { title: "Game", description: 'CLOUDFLARE_API_TOKEN="syntheticTestSecret012345"' };
    expect(validateReleaseMetadataInput(secretMetadata)).toMatchObject({ ok: false, error: { code: "SECRET_CONTENT_BLOCKED" } });
    expect(validateUpdateReleaseRequest(secretMetadata)).toMatchObject({ ok: false, error: { code: "SECRET_CONTENT_BLOCKED" } });
    expect(validateSafeRelativeArtifactPath("api/v1/game.html")).toMatchObject({ ok: false, error: { code: "PATH_UNSAFE" } });

    const feedQ = validateFeedQuery({ limit: "20", engine: "three-3d", sort: "newest", q: "racing" });
    expect(feedQ).toMatchObject({
      ok: true,
      value: { limit: 20, engineId: "three-3d", sort: "newest", q: "racing" },
    });
    expect(validateFeedQuery({ engine: "godot-4" })).toMatchObject({
      ok: false,
      error: { code: "UNSUPPORTED_ENGINE" },
    });

    expect(
      validateCreateReportRequest({
        reason: "malware_or_phishing",
        details: "Fake login overlay inside game canvas",
        turnstileToken: "cf-turnstile-token-99999",
      }),
    ).toMatchObject({ ok: true });
    expect(
      validateCreateReportRequest({ reason: "spam_or_broken", turnstileToken: "" }),
    ).toMatchObject({ ok: false, error: { code: "TURNSTILE_REQUIRED" } });

    expect(
      validateAdminTakedownRequest({ reason: "Confirmed phishing attempt", suspendAuthor: true }),
    ).toMatchObject({
      ok: true,
      value: { reason: "Confirmed phishing attempt", purgeAssets: true, suspendAuthor: true },
    });
    expect(validateAdminRestoreRequest({ reason: "Reviewed and cleared" })).toMatchObject({
      ok: true,
    });
  });
});

describe("@pressmake/cloud-contract Phase 1.5 gallery, engagement & desktop embed policy", () => {
  it("supports Phase 1.5 feed sort/range/mine filters while preserving Phase 1 legacy compatibility", () => {
    expect(CLOUD_FEED_PRIMARY_SORT_VALUES).toEqual(["latest", "views", "likes"]);
    expect(CLOUD_FEED_SORT_VALUES).toEqual(["latest", "views", "likes", "newest", "featured"]);
    expect(CLOUD_FEED_TIME_RANGE_VALUES).toEqual(["all", "week", "month"]);
    expect(CLOUD_VIEW_SOURCES).toEqual(["portal", "desktop_embed", "desktop_gallery"]);

    // Default query normalizes to Phase 1.5 canonical defaults (`sort: "latest"`, `range: "all"`)
    expect(validateFeedQuery({})).toEqual({
      ok: true,
      value: {
        limit: CLOUD_LIMITS.defaultFeedPageSize,
        sort: "latest",
        range: "all",
      },
    });

    expect(
      validateFeedQuery({
        sort: "likes",
        range: "week",
        q: "Cove",
        mine: "1",
        tag: "3D",
        engineId: "three-3d",
        cursor: "opaque_cursor_abc",
        limit: 16,
      }),
    ).toEqual({
      ok: true,
      value: {
        limit: 16,
        sort: "likes",
        range: "week",
        mine: true,
        cursor: "opaque_cursor_abc",
        engineId: "three-3d",
        tag: "3D",
        q: "Cove",
      },
    });

    expect(validateFeedQuery({ sort: "views", range: "month", mine: true })).toMatchObject({
      ok: true,
      value: { sort: "views", range: "month", mine: true },
    });
    expect(validateFeedQuery({ mine: "false" })).toEqual({
      ok: true,
      value: { limit: CLOUD_LIMITS.defaultFeedPageSize, sort: "latest", range: "all" },
    });
    expect(validateFeedQuery({ range: "year" })).toMatchObject({
      ok: false,
      error: { code: "INVALID_REQUEST" },
    });
    expect(validateFeedQuery({ mine: "maybe" })).toMatchObject({
      ok: false,
      error: { code: "INVALID_REQUEST" },
    });
    expect(validateFeedQuery({ sort: "trending" })).toMatchObject({
      ok: false,
      error: { code: "INVALID_REQUEST" },
    });

    expect(normalizeCloudFeedSort("newest")).toBe("latest");
    expect(normalizeCloudFeedSort("latest")).toBe("latest");
    expect(normalizeCloudFeedSort("views")).toBe("views");
    expect(normalizeCloudFeedSort("likes")).toBe("likes");
    expect(normalizeCloudFeedSort("featured")).toBe("featured");

    const anchor = new Date("2026-12-06T12:00:00.000Z");
    expect(getCloudFeedTimeRangeCutoffIso("all", anchor)).toBeNull();
    expect(getCloudFeedTimeRangeCutoffIso("week", anchor)).toBe("2026-11-29T12:00:00.000Z");
    expect(getCloudFeedTimeRangeCutoffIso("month", anchor)).toBe("2026-11-06T12:00:00.000Z");
  });

  it("defines like/unlike and anti-spam view routes, validators, quotas, error codes, and IPC bridge channels", () => {
    expect(CLOUD_API_ROUTES.releaseLike(SAMPLE_RELEASE_ID)).toBe(
      `/api/v1/releases/${SAMPLE_RELEASE_ID}/like`,
    );
    expect(CLOUD_API_ROUTES.releaseView(SAMPLE_RELEASE_ID)).toBe(
      `/api/v1/releases/${SAMPLE_RELEASE_ID}/view`,
    );
    expect(CLOUD_API_ROUTES.portalPlayEmbed(SAMPLE_RELEASE_ID)).toBe(
      `/g/${SAMPLE_RELEASE_ID}?embed=1`,
    );

    expect(getHttpStatusForCloudError("LIKE_RATE_LIMITED")).toBe(429);
    expect(getHttpStatusForCloudError("VIEW_RATE_LIMITED")).toBe(429);
    expect(createCloudError("LIKE_RATE_LIMITED", "too many likes").retryable).toBe(true);
    expect(createCloudError("VIEW_RATE_LIMITED", "too many views").retryable).toBe(true);

    expect(CLOUD_LIMITS.viewDedupeWindowSeconds).toBe(1800);
    expect(CLOUD_DEFAULT_QUOTAS.likeActionsPerAccountPerHour).toBeGreaterThan(0);
    expect(CLOUD_DEFAULT_QUOTAS.viewRecordsPerIpPerHour).toBeGreaterThan(0);

    expect(validateReleaseIdParam(SAMPLE_RELEASE_ID)).toEqual({ ok: true, value: SAMPLE_RELEASE_ID });
    expect(validateReleaseIdParam("bad_id")).toMatchObject({
      ok: false,
      error: { code: "INVALID_REQUEST" },
    });
    expect(validateReleaseLikeBody(undefined)).toEqual({ ok: true, value: {} });
    expect(validateReleaseLikeBody({})).toEqual({ ok: true, value: {} });
    expect(validateReleaseLikeBody("invalid")).toMatchObject({
      ok: false,
      error: { code: "INVALID_REQUEST" },
    });

    expect(validateRecordViewRequest(undefined)).toEqual({ ok: true, value: { source: "portal" } });
    expect(
      validateRecordViewRequest({
        source: "desktop_embed",
        sessionNonce: "play_sess_2026_abcd1234",
      }),
    ).toEqual({
      ok: true,
      value: { source: "desktop_embed", sessionNonce: "play_sess_2026_abcd1234" },
    });
    expect(validateRecordViewRequest({ source: "third_party" })).toMatchObject({
      ok: false,
      error: { code: "INVALID_REQUEST" },
    });
    expect(validateRecordViewRequest({ sessionNonce: "short" })).toMatchObject({
      ok: false,
      error: { code: "INVALID_REQUEST" },
    });
    expect(validateRecordViewRequest({ sessionNonce: "bad space token!" })).toMatchObject({
      ok: false,
      error: { code: "INVALID_REQUEST" },
    });
    expect(validateRecordViewRequest(["not-an-object"])).toMatchObject({
      ok: false,
      error: { code: "INVALID_REQUEST" },
    });

    // IPC channels for Phase 1.5 desktop community gallery & engagement
    expect(CLOUD_IPC_CHANNELS.fetchFeed).toBe("pressmake:cloud:fetchFeed");
    expect(CLOUD_IPC_CHANNELS.toggleLike).toBe("pressmake:cloud:toggleLike");
    expect(CLOUD_IPC_CHANNELS.recordView).toBe("pressmake:cloud:recordView");
    expect(CLOUD_IPC_CHANNELS.getPortalOrigin).toBe("pressmake:cloud:getPortalOrigin");

    // Type-level check: extended metrics on cards & published releases remain backward-compatible
    const cardWithMetrics: CloudCommunityReleaseCard = {
      releaseId: SAMPLE_RELEASE_ID,
      title: "Neon Survivor",
      description: "Fast 2D arena survivor",
      tags: ["2D", "Action"],
      engineId: "phaser-2d",
      playUrl: buildPortalPlayUrl(SAMPLE_RELEASE_ID),
      coverUrl: buildPortalCoverUrl(SAMPLE_RELEASE_ID, "webp"),
      totalBytes: 123456,
      author: {
        id: "usr_1",
        handle: "pressmake",
        displayName: "PressMake Official",
        avatarUrl: `${GITHUB_AVATAR_ORIGIN}/u/1?v=4`,
      },
      authorAvatarUrl: `${GITHUB_AVATAR_ORIGIN}/u/1?v=4`,
      viewCount: 1204,
      likeCount: 89,
      viewerHasLiked: true,
      publishedAt: "2026-12-06T00:00:00.000Z",
    };
    expect(cardWithMetrics.viewCount).toBe(1204);
    expect(cardWithMetrics.likeCount).toBe(89);
    expect(cardWithMetrics.viewerHasLiked).toBe(true);

    const legacyReleaseWithoutMetrics: CloudPublishedRelease = {
      releaseId: SAMPLE_RELEASE_ID,
      title: "Legacy Release",
      description: "",
      tags: [],
      engineId: "phaser-2d",
      servingProfile: "standard-static",
      visibility: "public",
      status: "active",
      entry: "index.html",
      totalBytes: 1024,
      fileCount: 1,
      artifactDigestHex: SAMPLE_SHA,
      requiresWasmEval: false,
      playUrl: buildPortalPlayUrl(SAMPLE_RELEASE_ID),
      sandboxOrigin: buildSandboxOrigin(SAMPLE_RELEASE_ID),
      author: { id: "usr_1", handle: "legacy", displayName: "Legacy" },
      publishedAt: "2026-12-01T00:00:00.000Z",
      updatedAt: "2026-12-01T00:00:00.000Z",
    };
    expect(legacyReleaseWithoutMetrics.viewCount).toBeUndefined();

    // Ensure complete bridge type requires all Phase 1.5 methods
    type AssertCompleteBridgeHasPhase15 = PressMakeCloudDesktopBridgeComplete["cloudFetchFeed"] extends (
      ...args: never[]
    ) => unknown
      ? true
      : never;
    const bridgeCheck: AssertCompleteBridgeHasPhase15 = true;
    expect(bridgeCheck).toBe(true);
  });

  it("enforces strict desktop embed CSP / frame-ancestors / CORP without opening wildcard framing", () => {
    // 1. Sandbox CSP allows PORTAL_ORIGIN + pressmake: ONLY (never `*`)
    const sandboxCsp = buildSandboxCsp({ allowWasmEval: false });
    expect(sandboxCsp).toContain(`frame-ancestors ${DEFAULT_PORTAL_ORIGIN} ${DESKTOP_EMBED_ANCESTOR_SCHEME}`);
    expect(sandboxCsp).not.toContain("frame-ancestors *");

    const portalOnlySandboxCsp = buildSandboxCsp({ allowWasmEval: false, allowDesktopEmbed: false });
    expect(portalOnlySandboxCsp).toContain(`frame-ancestors ${DEFAULT_PORTAL_ORIGIN}`);
    expect(portalOnlySandboxCsp).not.toContain(DESKTOP_EMBED_ANCESTOR_SCHEME);

    // 2. Portal default pages remain locked to frame-ancestors 'none' + X-Frame-Options: DENY
    const defaultPortalHeaders = buildPortalResponseHeaders();
    expect(defaultPortalHeaders["x-frame-options"]).toBe("DENY");
    expect(defaultPortalHeaders["content-security-policy"]).toContain("frame-ancestors 'none'");
    expect(defaultPortalHeaders["content-security-policy"]).toContain("img-src 'self' data: blob:;");

    // 3. Portal `/g/<id>?embed=1` allows framing strictly from `pressmake:` only and omits XFO
    const sandboxOrigin = buildSandboxOrigin(SAMPLE_RELEASE_ID);
    const embedPortalHeaders = buildPortalResponseHeaders({
      sandboxOrigin,
      allowDesktopEmbed: true,
      allowTurnstile: false,
      noindex: true,
    });
    expect(embedPortalHeaders["x-frame-options"]).toBeUndefined();
    expect(embedPortalHeaders["content-security-policy"]).toContain(
      `frame-ancestors ${DESKTOP_EMBED_ANCESTOR_SCHEME}`,
    );
    expect(embedPortalHeaders["content-security-policy"]).toContain(`frame-src ${sandboxOrigin}`);
    expect(embedPortalHeaders["content-security-policy"]).not.toContain("frame-ancestors *");
    expect(embedPortalHeaders["x-robots-tag"]).toBe("noindex, nofollow");

    // 4. Narrow GitHub avatar opt-in for portal SSR pages
    const portalWithAvatars = buildPortalCsp({ allowGithubAvatars: true });
    expect(portalWithAvatars).toContain(`img-src 'self' data: blob: ${GITHUB_AVATAR_ORIGIN};`);

    // 5. Cover images allow cross-origin <img> loading into pressmake://workbench
    const coverHeaders = buildPortalCoverResponseHeaders({
      contentType: "image/webp",
      contentLength: 12345,
      noindex: true,
    });
    expect(coverHeaders["cross-origin-resource-policy"]).toBe("cross-origin");
    expect(coverHeaders["x-content-type-options"]).toBe("nosniff");
    expect(coverHeaders["x-robots-tag"]).toBe("noindex, nofollow");

    // 6. Embed iframe attributes stay locked to strict sandbox tokens
    expect(buildPortalEmbedPlayUrl(SAMPLE_RELEASE_ID)).toBe(
      `https://play.bigsmart.cc/g/${SAMPLE_RELEASE_ID}?embed=1`,
    );
    const embedIframe = buildPortalEmbedIframeAttributes({
      releaseId: SAMPLE_RELEASE_ID,
      title: "Sunlit Cove",
    });
    expect(embedIframe.src).toBe(`https://play.bigsmart.cc/g/${SAMPLE_RELEASE_ID}?embed=1`);
    expect(embedIframe.sandbox).toBe(GAME_IFRAME_SANDBOX_VALUE);
    expect(embedIframe.referrerpolicy).toBe("no-referrer");

    // 7. Desktop Workbench CSP sources & Electron URL guards
    expect(buildSandboxCspWildcardOrigin()).toBe("https://*.bigsmart.cc");
    expect(buildDesktopWorkbenchCloudCspSources()).toEqual({
      imgSrc: ["https://play.bigsmart.cc/cdn/covers/"],
      frameSrc: ["https://play.bigsmart.cc/g/", "https://*.bigsmart.cc"],
    });

    const devDesktopCfg = resolveDesktopCloudOriginConfigFromEnv({
      PRESSMAKE_CLOUD_PORTAL_ORIGIN: "http://play.localhost:8787",
      SANDBOX_HOST_PATTERN: "g-{releaseId}.localhost:8787",
    });
    expect(devDesktopCfg.portalOrigin).toBe("http://play.localhost:8787");
    expect(devDesktopCfg.allowLocalhostHttp).toBe(true);
    expect(buildDesktopWorkbenchCloudCspSources(devDesktopCfg)).toEqual({
      imgSrc: ["http://play.localhost:8787/cdn/covers/"],
      frameSrc: ["http://play.localhost:8787/g/", "http://*.localhost:8787"],
    });
    expect(() =>
      resolveDesktopCloudOriginConfigFromEnv({
        PRESSMAKE_CLOUD_PORTAL_ORIGIN: "http://play.bigsmart.cc",
      }),
    ).toThrow(/must use https/);

    // Frame navigation allowlist
    expect(isAllowedDesktopCloudFrameUrl(`https://play.bigsmart.cc/g/${SAMPLE_RELEASE_ID}?embed=1`)).toBe(true);
    expect(isAllowedDesktopCloudFrameUrl(`https://g-${SAMPLE_RELEASE_ID}.bigsmart.cc/index.html`)).toBe(true);
    expect(isAllowedDesktopCloudFrameUrl(`https://play.bigsmart.cc/g/${SAMPLE_RELEASE_ID}`)).toBe(false);
    expect(isAllowedDesktopCloudFrameUrl("https://play.bigsmart.cc/")).toBe(false);
    expect(isAllowedDesktopCloudFrameUrl("https://play.bigsmart.cc/auth/desktop")).toBe(false);
    expect(isAllowedDesktopCloudFrameUrl(`https://g-${SAMPLE_RELEASE_ID}.bigsmart.cc/api/v1/feed`)).toBe(false);
    expect(isAllowedDesktopCloudFrameUrl("https://evil.bigsmart.cc/index.html")).toBe(false);
    expect(isAllowedDesktopCloudFrameUrl("https://evil.com/phish")).toBe(false);

    // Cover & subresource allowlist
    expect(
      isAllowedDesktopCloudCoverUrl(`https://play.bigsmart.cc/cdn/covers/${SAMPLE_RELEASE_ID}.webp`),
    ).toBe(true);
    expect(
      isAllowedDesktopCloudCoverUrl(`https://play.bigsmart.cc/cdn/covers/${SAMPLE_RELEASE_ID}.svg`),
    ).toBe(false);
    expect(
      isAllowedDesktopCloudSubresourceUrl(
        `https://play.bigsmart.cc/cdn/covers/${SAMPLE_RELEASE_ID}.png`,
        "image",
      ),
    ).toBe(true);
    expect(
      isAllowedDesktopCloudSubresourceUrl(
        `https://play.bigsmart.cc/g/${SAMPLE_RELEASE_ID}?embed=1`,
        "subFrame",
      ),
    ).toBe(true);
    expect(
      isAllowedDesktopCloudSubresourceUrl(
        `https://g-${SAMPLE_RELEASE_ID}.bigsmart.cc/assets/main.js`,
        "script",
      ),
    ).toBe(true);
    expect(
      isAllowedDesktopCloudSubresourceUrl("https://play.bigsmart.cc/api/v1/feed", "xhr"),
    ).toBe(false);
    expect(
      isAllowedDesktopCloudSubresourceUrl("https://evil.com/tracker.png", "image"),
    ).toBe(false);
    expect(
      isAllowedDesktopCloudSubresourceUrl(
        `https://play.bigsmart.cc/g/${SAMPLE_RELEASE_ID}?embed=1`,
        "mainFrame",
      ),
    ).toBe(false);

    // Safe avatar check
    expect(isSafeCloudAvatarUrl("https://avatars.githubusercontent.com/u/12345?v=4")).toBe(true);
    expect(isSafeCloudAvatarUrl("https://play.bigsmart.cc/cdn/avatars/u1.png")).toBe(true);
    expect(isSafeCloudAvatarUrl("https://evil.com/avatar.png")).toBe(false);
    expect(isSafeCloudAvatarUrl("javascript:alert(1)")).toBe(false);
  });
});

describe("@pressmake/cloud-contract Phase 2 stable project links, SSR OG, HD covers & opt-in Remix", () => {
  it("validates stable /p/:slug links, monotonic revisions, feed deduplication & fail-closed unavailable policy", () => {
    expect(CLOUD_CONTRACT_PHASE).toBe("phase-2");
    expect(CLOUD_PROJECT_UNAVAILABLE_POLICY).toBe("fail_closed_no_rollback");
    expect(CLOUD_RESERVED_PROJECT_SLUGS).toContain("api");
    expect(CLOUD_RESERVED_PROJECT_SLUGS).toContain("admin");

    expect(isValidProjectSlug("sunlit-cove")).toBe(true);
    expect(isValidProjectSlug("a1b")).toBe(true);
    expect(isValidProjectSlug("ab")).toBe(false); // too short
    expect(isValidProjectSlug("sunlit--cove")).toBe(false); // consecutive hyphens
    expect(isValidProjectSlug("-sunlit")).toBe(false);
    expect(isValidProjectSlug("sunlit-")).toBe(false);
    expect(isValidProjectSlug("Sunlit-Cove")).toBe(false); // uppercase rejected by isValidProjectSlug
    expect(isValidProjectSlug("admin")).toBe(false); // reserved
    expect(isValidProjectSlug("api")).toBe(false); // reserved
    expect(assertValidProjectSlug("  Sunlit-Cove  ")).toBe("sunlit-cove");

    // Deterministic slug candidate derivation (ASCII, diacritics, CJK, reserved, long)
    expect(formatProjectSlugCandidate("Sunlit Cove 3D!")).toBe("sunlit-cove-3d");
    expect(formatProjectSlugCandidate("Café Racer", "k9m4")).toBe("cafe-racer-k9m4");
    expect(formatProjectSlugCandidate("方块防御 3D", "x7q2")).toBe("3d-x7q2");
    expect(formatProjectSlugCandidate("星海漂流", "p9r1")).toBe("game-p9r1");
    expect(formatProjectSlugCandidate("admin")).toBe("game-admin");
    expect(formatProjectSlugCandidate("a".repeat(80), "k9m4").length).toBeLessThanOrEqual(
      CLOUD_LIMITS.maxProjectSlugLength,
    );
    expect(isValidProjectSlug(formatProjectSlugCandidate("a".repeat(80), "k9m4"))).toBe(true);

    // Routes & canonical URL guards
    expect(CLOUD_API_ROUTES.projectDetail("sunlit-cove")).toBe("/api/v1/projects/sunlit-cove");
    expect(CLOUD_API_ROUTES.portalProject("sunlit-cove")).toBe("/p/sunlit-cove");
    expect(CLOUD_API_ROUTES.portalProjectEmbed("sunlit-cove")).toBe("/p/sunlit-cove?embed=1");
    expect(buildPortalProjectUrl("sunlit-cove")).toBe("https://play.bigsmart.cc/p/sunlit-cove");
    expect(buildPortalProjectEmbedUrl("sunlit-cove")).toBe(
      "https://play.bigsmart.cc/p/sunlit-cove?embed=1",
    );
    expect(isAllowedCloudProjectUrl("https://play.bigsmart.cc/p/sunlit-cove")).toBe(true);
    expect(isAllowedCloudProjectUrl("https://play.bigsmart.cc/p/sunlit-cove", undefined, "other")).toBe(
      false,
    );
    expect(isAllowedCloudProjectUrl("https://play.bigsmart.cc/p/admin")).toBe(false);
    expect(isAllowedCloudProjectUrl("https://evil.com/p/sunlit-cove")).toBe(false);
    expect(isAllowedCloudShareUrl(`https://play.bigsmart.cc/g/${SAMPLE_RELEASE_ID}`)).toBe(true);
    expect(isAllowedCloudShareUrl("https://play.bigsmart.cc/p/sunlit-cove")).toBe(true);
    expect(isAllowedCloudShareUrl("https://play.bigsmart.cc/p/sunlit-cove?foo=1")).toBe(false);

    // Fail-closed stable project access policy (NEVER silently falls back on takedown/hide/unpublish)
    expect(
      resolveStableProjectAccess({ latestReleaseStatus: "active", latestReleaseVisibility: "public" }),
    ).toEqual({
      available: true,
      httpStatus: 200,
      noindex: false,
      allowOpenGraph: true,
      exposeInPublicFeed: true,
    });
    expect(
      resolveStableProjectAccess({ latestReleaseStatus: "active", latestReleaseVisibility: "unlisted" }),
    ).toEqual({
      available: true,
      httpStatus: 200,
      noindex: true,
      allowOpenGraph: false,
      exposeInPublicFeed: false,
    });
    expect(
      resolveStableProjectAccess({
        latestReleaseStatus: "taken_down",
        latestReleaseVisibility: "public",
      }),
    ).toEqual({
      available: false,
      httpStatus: 451,
      errorCode: "RELEASE_TAKEN_DOWN",
      status: "taken_down",
      noindex: true,
      allowOpenGraph: false,
      exposeInPublicFeed: false,
    });
    expect(
      resolveStableProjectAccess({
        latestReleaseStatus: "hidden_under_review",
        latestReleaseVisibility: "public",
      }),
    ).toEqual({
      available: false,
      httpStatus: 423,
      errorCode: "RELEASE_HIDDEN",
      status: "hidden_under_review",
      noindex: true,
      allowOpenGraph: false,
      exposeInPublicFeed: false,
    });
    expect(
      resolveStableProjectAccess({
        latestReleaseStatus: "unpublished_by_author",
        latestReleaseVisibility: "public",
      }),
    ).toEqual({
      available: false,
      httpStatus: 404,
      errorCode: "RELEASE_NOT_FOUND",
      status: "unpublished_by_author",
      noindex: true,
      allowOpenGraph: false,
      exposeInPublicFeed: false,
    });

    // Strict monotonic revision numbering
    expect(computeNextMonotonicRevisionNumber({})).toBe(1);
    expect(computeNextMonotonicRevisionNumber({ requestedRevisionNumber: 3 })).toBe(3);
    expect(
      computeNextMonotonicRevisionNumber({
        currentLatestRevisionNumber: 3,
        requestedRevisionNumber: 3,
      }),
    ).toBe(4);
    expect(
      computeNextMonotonicRevisionNumber({
        currentLatestRevisionNumber: 3,
        requestedRevisionNumber: 1,
      }),
    ).toBe(4);
    expect(
      computeNextMonotonicRevisionNumber({
        currentLatestRevisionNumber: 3,
        requestedRevisionNumber: 6,
      }),
    ).toBe(6);

    // Feed deduplication semantics & query validation
    expect(shouldDedupeFeedProjects({})).toBe(true);
    expect(shouldDedupeFeedProjects({ mine: true })).toBe(false);
    expect(shouldDedupeFeedProjects({ mine: true, dedupeProjects: true })).toBe(true);
    expect(shouldDedupeFeedProjects({ dedupeProjects: false })).toBe(false);
    expect(validateFeedQuery({ dedupeProjects: "0" })).toMatchObject({
      ok: true,
      value: { dedupeProjects: false },
    });
    expect(validateFeedQuery({ dedupeProjects: "1" })).toMatchObject({
      ok: true,
      value: { dedupeProjects: true },
    });
    expect(validateFeedQuery({ dedupeProjects: "invalid" })).toMatchObject({
      ok: false,
      error: { code: "INVALID_REQUEST" },
    });

    // Slug param & Phase 2 metadata / update validators
    expect(validateProjectSlugParam("Sunlit-Cove")).toEqual({ ok: true, value: "sunlit-cove" });
    expect(validateProjectSlugParam("admin")).toMatchObject({
      ok: false,
      error: { code: "PROJECT_SLUG_INVALID" },
    });

    const p2Meta = validateReleaseMetadataInput({
      title: "Sunlit Cove v2",
      description: "In-place update with Remix enabled",
      tags: ["3D"],
      visibility: "public",
      projectKey: "proj_sunlit_cove",
      projectSlug: "Sunlit-Cove",
      expectedLatestReleaseId: SAMPLE_RELEASE_ID,
      idempotencyKey: "pmpub-20261207-abcdef1234",
      allowRemix: true,
      remixedFromReleaseId: SAMPLE_RELEASE_ID,
    });
    expect(p2Meta).toMatchObject({
      ok: true,
      value: {
        projectSlug: "sunlit-cove",
        expectedLatestReleaseId: SAMPLE_RELEASE_ID,
        idempotencyKey: "pmpub-20261207-abcdef1234",
        allowRemix: true,
        remixedFromReleaseId: SAMPLE_RELEASE_ID,
      },
    });
    expect(
      validateReleaseMetadataInput({ title: "Bad Slug", visibility: "public", projectSlug: "api" }),
    ).toMatchObject({ ok: false, error: { code: "PROJECT_SLUG_INVALID" } });
    expect(
      validateReleaseMetadataInput({ title: "Bad Remix", visibility: "public", allowRemix: "yes" }),
    ).toMatchObject({ ok: false, error: { code: "INVALID_REQUEST" } });
    expect(
      validateReleaseMetadataInput({
        title: "Bad Idem",
        visibility: "public",
        idempotencyKey: "short",
      }),
    ).toMatchObject({ ok: false, error: { code: "INVALID_REQUEST" } });

    expect(validateUpdateReleaseRequest({ allowRemix: true })).toEqual({
      ok: true,
      value: { allowRemix: true },
    });
    expect(validateUpdateReleaseRequest({ remixedFromReleaseId: SAMPLE_RELEASE_ID })).toMatchObject({
      ok: false,
      error: { code: "RELEASE_IMMUTABLE" },
    });
    expect(validateUpdateReleaseRequest({ projectSlug: "hijack-slug" })).toMatchObject({
      ok: false,
      error: { code: "RELEASE_IMMUTABLE" },
    });
  });

  it("renders SSR Open Graph / Twitter 16:9 tags strictly for public active releases and blocks leaks/XSS", () => {
    const coverUrl = buildPortalCoverUrl(SAMPLE_RELEASE_ID, "webp");

    // 1. Public active with verified same-origin cover -> summary_large_image + og:image
    const publicOg = buildPortalOpenGraphMetadata({
      status: "active",
      visibility: "public",
      releaseId: SAMPLE_RELEASE_ID,
      title: 'Sunlit "Cove" <3D>',
      description: "Sail & explore a bright cove with 1-click Remix!",
      authorDisplayName: "Ada",
      projectSlug: "sunlit-cove",
      coverUrl,
      coverWidth: 1280,
      coverHeight: 720,
    });
    expect(publicOg.enabled).toBe(true);
    expect(publicOg.noindex).toBe(false);
    expect(publicOg.hasCoverImage).toBe(true);
    expect(publicOg.twitterCard).toBe("summary_large_image");
    expect(publicOg.canonicalUrl).toBe("https://play.bigsmart.cc/p/sunlit-cove");
    expect(publicOg.html).toContain('property="og:image"');
    expect(publicOg.html).toContain(coverUrl);
    expect(publicOg.html).toContain('property="og:image:width" content="1280"');
    expect(publicOg.html).toContain('property="og:image:height" content="720"');
    expect(publicOg.html).toContain('name="twitter:card" content="summary_large_image"');
    expect(publicOg.html).toContain(
      'property="og:title" content="Sunlit &quot;Cove&quot; &lt;3D&gt;"',
    );
    expect(publicOg.html).not.toContain("<3D>");

    // 2. Public active WITHOUT cover (or with untrusted third-party cover) -> summary without og:image
    const noCoverOg = buildPortalOpenGraphMetadata({
      status: "active",
      visibility: "public",
      releaseId: SAMPLE_RELEASE_ID,
      title: "Text Adventure",
      coverUrl: "https://evil.com/spoofed.png",
    });
    expect(noCoverOg.enabled).toBe(true);
    expect(noCoverOg.hasCoverImage).toBe(false);
    expect(noCoverOg.twitterCard).toBe("summary");
    expect(noCoverOg.canonicalUrl).toBe(`https://play.bigsmart.cc/g/${SAMPLE_RELEASE_ID}`);
    expect(noCoverOg.html).not.toContain("og:image");
    expect(noCoverOg.html).not.toContain("evil.com");

    // 3. Unlisted -> ZERO OG/Twitter tags & noindex preserved
    const unlistedOg = buildPortalOpenGraphMetadata({
      status: "active",
      visibility: "unlisted",
      releaseId: SAMPLE_RELEASE_ID,
      title: "Secret Prototype",
      description: "Private internal playtest",
      coverUrl,
    });
    expect(unlistedOg.enabled).toBe(false);
    expect(unlistedOg.reason).toBe("unlisted_release");
    expect(unlistedOg.noindex).toBe(true);
    expect(unlistedOg.tags).toEqual([]);
    expect(unlistedOg.html).toBe("");

    // 4. Taken down / hidden / unpublished -> ZERO OG tags & zero title/cover leakage
    for (const badStatus of ["taken_down", "hidden_under_review", "unpublished_by_author"] as const) {
      const html = renderPortalOpenGraphHtml({
        status: badStatus,
        visibility: "public",
        releaseId: SAMPLE_RELEASE_ID,
        title: "Leaked Title",
        description: "Leaked Desc",
        coverUrl,
      });
      expect(html).toBe("");
    }

    // 5. Attribute injection attack in title/description is fully escaped
    const injected = renderPortalOpenGraphHtml({
      status: "active",
      visibility: "public",
      releaseId: SAMPLE_RELEASE_ID,
      title: '" /><script>alert(1)</script>',
      description: "x' onclick='alert(2)",
    });
    expect(injected).not.toContain("<script>");
    expect(injected).toContain("&quot; /&gt;&lt;script&gt;alert(1)&lt;/script&gt;");
    expect(injected).toContain("x&#39; onclick=&#39;alert(2)");
  });

  it("assesses HD 16:9 covers without breaking Phase 1 cover validation compatibility", () => {
    expect(CLOUD_COVER_CAPTURE_SPEC.targetWidth).toBe(1280);
    expect(CLOUD_COVER_CAPTURE_SPEC.targetHeight).toBe(720);
    expect(CLOUD_COVER_CAPTURE_SPEC.cleanCaptureEventName).toBe("pressmake:capture-clean-cover");
    expect(CLOUD_CLEAN_COVER_BRIDGE_EVENTS.requestHideHud).toBe("pressmake:capture-clean-cover");

    const hdWebp = validateCoverImageBytes(makeMinimalWebpVp8x(1280, 720));
    expect(hdWebp.ok).toBe(true);
    if (hdWebp.ok) {
      expect(assessCoverForCloudPublish(hdWebp.value)).toMatchObject({
        isWidescreen16x9: true,
        isHdSocialReady: true,
        meetsOgRecommendedSize: true,
        isPreferredFormat: true,
        warnings: [],
      });
    }

    // Legacy 480x480 JPEG still validates cleanly, with advisory quality warnings only
    const legacyJpeg = validateCoverImageBytes(makeMinimalJpeg(480, 480));
    expect(legacyJpeg.ok).toBe(true);
    if (legacyJpeg.ok) {
      const assessment = assessCoverForCloudPublish(legacyJpeg.value);
      expect(assessment.isWidescreen16x9).toBe(false);
      expect(assessment.isHdSocialReady).toBe(false);
      expect(assessment.warnings.length).toBeGreaterThan(0);
    }
  });

  it("enforces strict opt-in Remix gate, extension allowlist, traversal/build-trap blocking & SSRF-proof manifests", () => {
    expect(CLOUD_REMIX_ALLOWED_EXTENSIONS).toEqual([
      ".html",
      ".js",
      ".mjs",
      ".css",
      ".json",
      ".svg",
      ".png",
      ".jpg",
      ".jpeg",
      ".webp",
      ".wav",
      ".ogg",
      ".mp3",
      ".flac",
      ".m4a",
      ".glb",
      ".gltf",
      ".txt",
      ".md",
    ]);

    for (const [ext, contentType] of [[".ogg", "audio/ogg"], [".flac", "audio/flac"], [".m4a", "audio/mp4"]]) {
      const path = "assets/audio/theme" + ext;
      expect(inferAllowedCloudContentType(path)).toMatchObject({ ok: true, value: { extension: ext, contentType } });
      expect(inferAllowedRemixContentType(path)).toMatchObject({ ok: true, value: { extension: ext, contentType } });
    }

    // 1. Strict opt-in gate (default false!)
    expect(
      canReleaseBeRemixed({ status: "active", visibility: "public", allowRemix: true }),
    ).toEqual({ ok: true, value: true });
    expect(canReleaseBeRemixed({ status: "active", visibility: "public" })).toMatchObject({
      ok: false,
      error: { code: "REMIX_NOT_ALLOWED" },
    });
    expect(
      canReleaseBeRemixed({ status: "active", visibility: "public", allowRemix: false }),
    ).toMatchObject({ ok: false, error: { code: "REMIX_NOT_ALLOWED" } });
    expect(
      canReleaseBeRemixed({ status: "active", visibility: "unlisted", allowRemix: true }),
    ).toMatchObject({ ok: false, error: { code: "REMIX_NOT_ALLOWED" } });
    expect(
      canReleaseBeRemixed({ status: "taken_down", visibility: "public", allowRemix: true }),
    ).toMatchObject({ ok: false, error: { code: "RELEASE_TAKEN_DOWN" } });
    expect(
      canReleaseBeRemixed({ status: "hidden_under_review", visibility: "public", allowRemix: true }),
    ).toMatchObject({ ok: false, error: { code: "RELEASE_HIDDEN" } });

    // 2. Strict path & extension allowlist
    expect(isAllowedRemixFileExtension("README.md")).toBe(true);
    expect(isAllowedRemixFileExtension("assets/hero.glb")).toBe(true);
    expect(isAllowedRemixFileExtension("assets/decoder.wasm")).toBe(false);
    expect(isAllowedRemixFileExtension("scripts/run.sh")).toBe(false);
    expect(inferAllowedRemixContentType("notes/README.md")).toMatchObject({
      ok: true,
      value: { extension: ".md", contentType: "text/markdown; charset=utf-8" },
    });
    expect(resolveRemixImportPathSegments("assets/models/hero.glb")).toEqual({
      ok: true,
      value: ["assets", "models", "hero.glb"],
    });
    expect(validateRemixFileRoutePath("src/game.mjs")).toEqual({ ok: true, value: "src/game.mjs" });

    // Path traversal, hidden/dotfile, node_modules, build-hook traps, dangerous binaries
    for (const badPath of [
      "../escape.js",
      "assets/../../escape.js",
      "/etc/passwd",
      "assets\\evil.js",
      "index.html\0.png",
      "%2e%2e/index.html",
      "assets/CON.txt",
      "node_modules/evil/index.js",
      "package.json",
      "sub/vite.config.js",
      "api/v1/fake.json",
    ]) {
      expect(validateSafeRemixRelativePath(badPath)).toMatchObject({
        ok: false,
        error: { code: "PATH_UNSAFE" },
      });
    }
    for (const secretPath of [".env", ".pressmake/project.json", ".git/config", "keys/id_rsa"]) {
      expect(validateSafeRemixRelativePath(secretPath)).toMatchObject({
        ok: false,
        error: { code: "SECRET_FILE_BLOCKED" },
      });
    }
    for (const badExtPath of [
      "bin/payload.exe",
      "run.sh",
      "install.bat",
      "mod.wasm",
      "data.bin",
      "archive.zip",
      "game.pck",
    ]) {
      expect(validateSafeRemixRelativePath(badExtPath)).toMatchObject({
        ok: false,
        error: { code: "EXTENSION_NOT_ALLOWED" },
      });
    }

    // 3. Full Remix bundle manifest validation & SSRF defense
    const makeValidRemixManifest = (overrides: Record<string, unknown> = {}) => ({
      schemaVersion: 1,
      sourceReleaseId: SAMPLE_RELEASE_ID,
      sourceTitle: "Sunlit Cove",
      sourceDescription: "Remixable starter",
      sourceTags: ["3D", "Cozy"],
      sourceEngineId: "three-3d",
      sourceServingProfile: "standard-static",
      sourceAuthor: { id: "usr_1", handle: "ada", displayName: "Ada" },
      sourcePlayUrl: buildPortalProjectUrl("sunlit-cove"),
      sourceProjectSlug: "sunlit-cove",
      sourceProjectUrl: buildPortalProjectUrl("sunlit-cove"),
      sourceCoverUrl: buildPortalCoverUrl(SAMPLE_RELEASE_ID, "webp"),
      sourcePublishedAt: "2026-12-07T00:00:00.000Z",
      entry: "index.html",
      artifactDigestHex: SAMPLE_SHA,
      fileCount: 3,
      totalBytes: 512 + 2048 + 256,
      files: [
        {
          path: "index.html",
          bytes: 512,
          sha256Hex: SAMPLE_SHA,
          contentType: "text/html; charset=utf-8",
          downloadUrl: CLOUD_API_ROUTES.releaseRemixFile(SAMPLE_RELEASE_ID, "index.html"),
        },
        {
          path: "assets/main.js",
          bytes: 2048,
          sha256Hex: SAMPLE_SHA_B,
          contentType: "text/javascript; charset=utf-8",
          downloadUrl: `${DEFAULT_PORTAL_ORIGIN}${CLOUD_API_ROUTES.releaseRemixFile(SAMPLE_RELEASE_ID, "assets/main.js")}`,
        },
        {
          path: "README.md",
          bytes: 256,
          sha256Hex: SAMPLE_SHA,
          contentType: "text/markdown; charset=utf-8",
          downloadUrl: CLOUD_API_ROUTES.releaseRemixFile(SAMPLE_RELEASE_ID, "README.md"),
        },
      ],
      omittedPaths: ["assets/meshopt.wasm"],
      ...overrides,
    });

    const validBundle = validateRemixBundleManifest(makeValidRemixManifest());
    expect(validBundle.ok).toBe(true);
    if (validBundle.ok) {
      const attr = buildRemixAttributionRecord(validBundle.value, "2026-12-07T02:00:00.000Z");
      expect(validateRemixAttributionRecord(attr)).toEqual({ ok: true, value: attr });
    }

    const manifest = makeValidRemixManifest();
    expect(validateRemixBundleManifest(makeValidRemixManifest({
      files: [
        ...manifest.files.slice(0, 2),
        { ...manifest.files[2], path: "Assets/README.md", downloadUrl: CLOUD_API_ROUTES.releaseRemixFile(SAMPLE_RELEASE_ID, "Assets/README.md") },
      ],
    }))).toMatchObject({ ok: false, error: { code: "REMIX_BUNDLE_INVALID" } });

    // SSRF downloadUrl to attacker origin blocked
    const ssrfBundle = validateRemixBundleManifest(
      makeValidRemixManifest({
        files: [
          {
            path: "index.html",
            bytes: 512,
            sha256Hex: SAMPLE_SHA,
            contentType: "text/html; charset=utf-8",
            downloadUrl: `https://evil.com/api/v1/releases/${SAMPLE_RELEASE_ID}/remix-bundle/files/index.html`,
          },
        ],
        fileCount: 1,
        totalBytes: 512,
      }),
    );
    expect(ssrfBundle).toMatchObject({ ok: false, error: { code: "REMIX_BUNDLE_INVALID" } });

    // Oversized file & oversized total blocked
    const hugeSingle = validateRemixBundleManifest(
      makeValidRemixManifest({
        files: [
          {
            path: "index.html",
            bytes: 512,
            sha256Hex: SAMPLE_SHA,
            contentType: "text/html; charset=utf-8",
            downloadUrl: CLOUD_API_ROUTES.releaseRemixFile(SAMPLE_RELEASE_ID, "index.html"),
          },
          {
            path: "assets/huge.glb",
            bytes: CLOUD_REMIX_LIMITS.maxSingleFileBytes + 1,
            sha256Hex: SAMPLE_SHA_B,
            contentType: "model/gltf-binary",
            downloadUrl: CLOUD_API_ROUTES.releaseRemixFile(SAMPLE_RELEASE_ID, "assets/huge.glb"),
          },
        ],
        fileCount: 2,
        totalBytes: 512 + CLOUD_REMIX_LIMITS.maxSingleFileBytes + 1,
      }),
    );
    expect(hugeSingle).toMatchObject({ ok: false, error: { code: "FILE_TOO_LARGE" } });

    // 4. Phase 2 error codes, quotas, IPC channels & strict bridge backward compatibility
    expect(CLOUD_API_ROUTES.releaseRemixBundle(SAMPLE_RELEASE_ID)).toBe(
      `/api/v1/releases/${SAMPLE_RELEASE_ID}/remix-bundle`,
    );
    expect(getHttpStatusForCloudError("PROJECT_NOT_FOUND")).toBe(404);
    expect(getHttpStatusForCloudError("PROJECT_SLUG_INVALID")).toBe(400);
    expect(getHttpStatusForCloudError("PROJECT_SLUG_CONFLICT")).toBe(409);
    expect(getHttpStatusForCloudError("REVISION_CONFLICT")).toBe(409);
    expect(getHttpStatusForCloudError("REMIX_NOT_ALLOWED")).toBe(403);
    expect(getHttpStatusForCloudError("REMIX_RATE_LIMITED")).toBe(429);
    expect(getHttpStatusForCloudError("REMIX_BUNDLE_INVALID")).toBe(400);
    expect(createCloudError("REVISION_CONFLICT", "race").retryable).toBe(true);
    expect(createCloudError("REMIX_RATE_LIMITED", "slow").retryable).toBe(true);
    expect(createCloudError("REMIX_NOT_ALLOWED", "disabled").retryable).toBe(false);

    expect(CLOUD_DEFAULT_QUOTAS.remixBundlesPerIpPerHour).toBeGreaterThan(0);
    expect(CLOUD_DEFAULT_QUOTAS.remixFilesPerIpPerHour).toBeGreaterThan(
      CLOUD_DEFAULT_QUOTAS.remixBundlesPerIpPerHour,
    );

    expect(CLOUD_IPC_CHANNELS.resolveProject).toBe("pressmake:cloud:resolveProject");
    expect(CLOUD_IPC_CHANNELS.saveCloudCover).toBe("pressmake:cloud:saveCloudCover");
    expect(CLOUD_IPC_CHANNELS.fetchRemixBundle).toBe("pressmake:cloud:fetchRemixBundle");
    expect(CLOUD_IPC_CHANNELS.importRemixProject).toBe("pressmake:cloud:importRemixProject");
    expect(CLOUD_IPC_CHANNELS.cancelRemixImport).toBe("pressmake:cloud:cancelRemixImport");
    expect(CLOUD_IPC_CHANNELS.remixProgressPush).toBe("pressmake:cloud:remixProgress");

    type AssertPhase2CompleteHasRemix =
      PressMakeCloudDesktopBridgePhase2Complete["cloudImportRemixProject"] extends (
        ...args: never[]
      ) => unknown
        ? true
        : never;
    const phase2BridgeCheck: AssertPhase2CompleteHasRemix = true;
    expect(phase2BridgeCheck).toBe(true);
  });
});
