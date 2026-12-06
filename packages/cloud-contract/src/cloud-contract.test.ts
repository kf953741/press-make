import { describe, expect, it } from "vitest";
import {
  CLOUD_API_ROUTES,
  CLOUD_CONTRACT_VERSION,
  CLOUD_COOKIE_NAMES,
  CLOUD_ERROR_CODES,
  CLOUD_IPC_CHANNELS,
  CLOUD_LIMITS,
  DEFAULT_PORTAL_ORIGIN,
  DEFAULT_SANDBOX_HOST_PATTERN,
  GAME_IFRAME_SANDBOX_VALUE,
  assertValidReleaseId,
  buildClearHostOnlyCookieHeader,
  buildGameIframeAttributes,
  buildHostOnlyCookieHeader,
  buildPortalCoverUrl,
  buildPortalCsp,
  buildPortalPlayUrl,
  buildPortalResponseHeaders,
  buildSandboxAssetUrl,
  buildSandboxCsp,
  buildSandboxHostname,
  buildSandboxOrigin,
  buildSandboxResponseHeaders,
  classifyCloudRequestHost,
  cloudFail,
  cloudOk,
  createCloudError,
  deriveCloudflareWorkerRoutes,
  detectBlockedSecretFilePath,
  escapeHtmlText,
  formatReleaseIdFromBytes,
  getHttpStatusForCloudError,
  inferAllowedCloudContentType,
  isAllowedContentTypeForPath,
  isCloudErrorPayload,
  isScannableTextPath,
  isValidReleaseId,
  manifestRequiresWasmEval,
  normalizeCloudOriginConfig,
  parseReleaseIdFromSandboxHost,
  resolveCloudOriginConfigFromEnv,
  scanTextForSecrets,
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
  validatePublishManifest,
  validateReleaseMetadataInput,
  validateSafeRelativeArtifactPath,
  validateUpdateReleaseRequest,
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
