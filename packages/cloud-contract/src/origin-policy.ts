/**
 * Origin, hostname, routing, cookie, iframe sandbox, and CSP security policy builders
 * for PressMake Cloud Phase 1.
 *
 * Defaults to `https://play.bigsmart.cc` + `g-{releaseId}.bigsmart.cc` (1st-level wildcard
 * compatible with Cloudflare Free Universal SSL `*.bigsmart.cc`), while allowing a 1-line
 * environment switch to any independent dual-domain topology.
 */

import {
  CLOUD_ENV_VARS,
  CLOUD_LIMITS,
  DEFAULT_PORTAL_ORIGIN,
  DEFAULT_SANDBOX_HOST_PATTERN,
  type CloudVisibility,
} from "./constants.js";

const RELEASE_ID_RE = /^[a-z0-9]{12,32}$/;
const DNS_LABEL_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const DNS_DOMAIN_RE = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;
const LABEL_FRAGMENT_RE = /^[a-z0-9-]*$/;
const COOKIE_NAME_RE = /^__Host-[A-Za-z0-9._-]{1,64}$/;
const COOKIE_VALUE_RE = /^[!#$%&'()*+\-./0-9:<=>?@A-Za-z[\]^_`{|}~]{1,4096}$/;
const MAX_DNS_HOSTNAME_LENGTH = 253;
const MAX_DNS_LABEL_LENGTH = 63;

export const RELEASE_ID_PLACEHOLDER = "{releaseId}" as const;
export const RELEASE_ID_ALPHABET = "0123456789abcdefghjkmnpqrstvwxyz" as const; // 32 chars (5 bits/char, no i/l/o/u)

export const GAME_IFRAME_SANDBOX_TOKENS = ["allow-scripts", "allow-same-origin"] as const;
export const GAME_IFRAME_SANDBOX_VALUE = GAME_IFRAME_SANDBOX_TOKENS.join(" ");
export const GAME_IFRAME_ALLOW_VALUE = "fullscreen; autoplay; gamepad" as const;

/**
 * Custom desktop protocol scheme permitted alongside `PORTAL_ORIGIN` in sandbox/embed
 * `frame-ancestors` policies so PressMake Desktop (`pressmake://workbench`) can host
 * in-app sandboxed game playback without ever opening framing to public third-party sites.
 */
export const DESKTOP_EMBED_ANCESTOR_SCHEME = "pressmake:" as const;
export const GITHUB_AVATAR_ORIGIN = "https://avatars.githubusercontent.com" as const;

export interface CloudOriginConfigInput {
  readonly portalOrigin?: string;
  readonly sandboxHostPattern?: string;
  /** Strictly for local `wrangler dev` / test harnesses; MUST remain false in production. */
  readonly allowLocalhostHttp?: boolean;
}

export interface NormalizedCloudOriginConfig {
  readonly portalOrigin: string;
  readonly portalHostname: string;
  readonly portalPort: string;
  readonly portalProtocol: "https:" | "http:";
  readonly sandboxHostPattern: string;
  readonly sandboxLabelPrefix: string;
  readonly sandboxLabelSuffix: string;
  readonly sandboxParentDomain: string;
  readonly sandboxPort: string;
  readonly sandboxProtocol: "https:" | "http:";
  readonly allowLocalhostHttp: boolean;
}

export type CloudHostClassification =
  | { readonly kind: "portal" }
  | { readonly kind: "sandbox"; readonly releaseId: string }
  | { readonly kind: "unknown" };

export interface CloudflareWorkerRouteTopology {
  readonly portalRoute: string;
  readonly sandboxRoute: string;
  readonly universalSslPattern: string;
}

export interface HostOnlyCookieOptions {
  readonly name: string;
  readonly value: string;
  readonly maxAgeSeconds?: number;
  readonly sameSite?: "Lax" | "Strict";
}

export interface GameIframeAttributes {
  readonly src: string;
  readonly sandbox: string;
  readonly allow: string;
  readonly referrerpolicy: "no-referrer";
  readonly title: string;
  readonly loading: "eager" | "lazy";
}

export interface SandboxResponseHeaderOptions {
  readonly config?: CloudOriginConfigInput | NormalizedCloudOriginConfig;
  readonly contentType: string;
  readonly allowWasmEval: boolean;
  /**
   * Permits the desktop custom protocol (`pressmake:`) in `frame-ancestors` alongside
   * `PORTAL_ORIGIN` so PressMake Desktop can embed `/g/<id>?embed=1` or the sandbox directly.
   * Defaults to `true`; NEVER opens `*` or third-party web origins.
   */
  readonly allowDesktopEmbed?: boolean;
  readonly cacheMode?: "immutable" | "no-store";
  readonly contentLength?: number;
  readonly etag?: string;
}

export interface PortalResponseHeaderOptions {
  readonly sandboxOrigin?: string;
  readonly allowTurnstile?: boolean;
  /**
   * Opt-in strictly for the chromeless desktop embed shell (`GET /g/<releaseId>?embed=1`).
   * Sets `frame-ancestors pressmake:` and omits `X-Frame-Options: DENY` while keeping public web
   * framing completely blocked. MUST stay false/omitted for `/`, `/g/<id>`, and `/auth/desktop`.
   */
  readonly allowDesktopEmbed?: boolean;
  /** Narrowly allows `https://avatars.githubusercontent.com` in `img-src` for GitHub OAuth avatars. */
  readonly allowGithubAvatars?: boolean;
  readonly noindex?: boolean;
  readonly contentType?: string;
  readonly cacheControl?: string;
}

export interface PortalCoverResponseHeaderOptions {
  readonly contentType: "image/png" | "image/jpeg" | "image/webp";
  readonly contentLength?: number;
  readonly noindex?: boolean;
  readonly cacheControl?: string;
}

export interface DesktopWorkbenchCloudCspSources {
  readonly imgSrc: readonly string[];
  readonly frameSrc: readonly string[];
}

function isLocalhostDomain(hostname: string): boolean {
  return hostname === "localhost" || hostname === "127.0.0.1" || hostname.endsWith(".localhost");
}

function isNormalizedConfig(
  input: CloudOriginConfigInput | NormalizedCloudOriginConfig | undefined,
): input is NormalizedCloudOriginConfig {
  return Boolean(
    input &&
      typeof input === "object" &&
      "sandboxLabelPrefix" in input &&
      "sandboxParentDomain" in input &&
      "portalHostname" in input,
  );
}

function ensureNormalizedConfig(
  input?: CloudOriginConfigInput | NormalizedCloudOriginConfig,
): NormalizedCloudOriginConfig {
  if (isNormalizedConfig(input)) return input;
  return normalizeCloudOriginConfig(input);
}

export function isValidReleaseId(value: string): boolean {
  return RELEASE_ID_RE.test(value);
}

export function assertValidReleaseId(value: string): string {
  const trimmed = value.trim();
  if (!isValidReleaseId(trimmed)) {
    throw new Error(
      `Invalid releaseId "${value}": expected ${CLOUD_LIMITS.minReleaseIdLength}-${CLOUD_LIMITS.maxReleaseIdLength} lowercase alphanumeric characters`,
    );
  }
  return trimmed;
}

/**
 * Deterministically encodes cryptographically random bytes (e.g. `crypto.getRandomValues(new Uint8Array(10))`)
 * into a uniform, bias-free opaque releaseId (10 bytes -> 16 lowercase Crockford base32 chars = 80 bits entropy).
 */
export function formatReleaseIdFromBytes(randomBytes: Uint8Array): string {
  if (!(randomBytes instanceof Uint8Array) || randomBytes.byteLength < 8 || randomBytes.byteLength > 20) {
    throw new Error("formatReleaseIdFromBytes requires 8..20 random bytes");
  }
  let out = "";
  let bits = 0;
  let value = 0;
  for (const byte of randomBytes) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      out += RELEASE_ID_ALPHABET[(value >>> bits) & 0x1f]!;
    }
  }
  if (bits > 0) {
    out += RELEASE_ID_ALPHABET[(value << (5 - bits)) & 0x1f]!;
  }
  return assertValidReleaseId(out);
}

function validateOriginUrl(rawOrigin: string, allowLocalhostHttp: boolean): URL {
  const trimmed = rawOrigin.trim();
  if (!trimmed || /[\r\n\t\0]/.test(trimmed)) {
    throw new Error("PORTAL_ORIGIN must be a valid origin without control characters");
  }
  if (trimmed.endsWith("/")) {
    throw new Error(`PORTAL_ORIGIN must not have a trailing slash: "${trimmed}"`);
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch (err) {
    throw new Error(`Invalid PORTAL_ORIGIN "${trimmed}"`, { cause: err });
  }
  if (parsed.username || parsed.password) {
    throw new Error("PORTAL_ORIGIN must not include credentials");
  }
  if (parsed.pathname !== "/" || parsed.search !== "" || parsed.hash !== "") {
    throw new Error(`PORTAL_ORIGIN must be a bare origin (no path, query, or hash): "${trimmed}"`);
  }
  if (parsed.protocol === "https:") {
    if (!DNS_DOMAIN_RE.test(parsed.hostname) && !(allowLocalhostHttp && isLocalhostDomain(parsed.hostname))) {
      throw new Error(`PORTAL_ORIGIN hostname must be a valid public DNS domain: "${parsed.hostname}"`);
    }
    return parsed;
  }
  if (parsed.protocol === "http:" && allowLocalhostHttp && isLocalhostDomain(parsed.hostname)) {
    return parsed;
  }
  throw new Error(
    `PORTAL_ORIGIN must use https:// (received "${parsed.protocol}" for "${parsed.hostname}")`,
  );
}

/**
 * Normalizes and strictly validates `PORTAL_ORIGIN` + `SANDBOX_HOST_PATTERN`.
 * Guarantees:
 * - `{releaseId}` appears exactly once in the leftmost DNS label (1st-level wildcard friendly)
 * - No nested `*.*` wildcards or sandbox hosted as a subdomain under `portalHostname`
 * - No possible hostname collision between `portalHostname` and any valid `releaseId`
 * - RFC 1035 label <= 63 bytes and FQDN <= 253 bytes at maximum `releaseId` length
 */
export function normalizeCloudOriginConfig(
  input: CloudOriginConfigInput = {},
): NormalizedCloudOriginConfig {
  const allowLocalhostHttp = input.allowLocalhostHttp === true;
  const rawPortal = input.portalOrigin?.trim() || DEFAULT_PORTAL_ORIGIN;
  const rawPattern = (input.sandboxHostPattern?.trim() || DEFAULT_SANDBOX_HOST_PATTERN).toLowerCase();

  const portalUrl = validateOriginUrl(rawPortal, allowLocalhostHttp);
  const portalProtocol = portalUrl.protocol as "https:" | "http:";
  const portalHostname = portalUrl.hostname.toLowerCase();
  const portalPort = portalUrl.port;
  const portalOrigin = portalUrl.origin;

  if (!rawPattern || /[\r\n\t\0/\s?*#@]/.test(rawPattern) || rawPattern.includes("://")) {
    throw new Error(
      `SANDBOX_HOST_PATTERN must be a bare host pattern (e.g. "${DEFAULT_SANDBOX_HOST_PATTERN}"): "${rawPattern}"`,
    );
  }

  let hostPatternNoPort = rawPattern;
  let sandboxPort = "";
  const colonIdx = rawPattern.lastIndexOf(":");
  if (colonIdx >= 0) {
    if (!allowLocalhostHttp) {
      throw new Error(`SANDBOX_HOST_PATTERN must not include a port in production: "${rawPattern}"`);
    }
    hostPatternNoPort = rawPattern.slice(0, colonIdx);
    sandboxPort = rawPattern.slice(colonIdx + 1);
    if (!/^\d{1,5}$/.test(sandboxPort) || Number(sandboxPort) < 1 || Number(sandboxPort) > 65535) {
      throw new Error(`Invalid port in SANDBOX_HOST_PATTERN: "${rawPattern}"`);
    }
  }

  const placeholderLower = RELEASE_ID_PLACEHOLDER.toLowerCase();
  const firstIdx = hostPatternNoPort.indexOf(placeholderLower);
  if (firstIdx < 0 || hostPatternNoPort.indexOf(placeholderLower, firstIdx + 1) >= 0) {
    throw new Error(
      `SANDBOX_HOST_PATTERN must contain "${RELEASE_ID_PLACEHOLDER}" exactly once: "${rawPattern}"`,
    );
  }

  const firstDot = hostPatternNoPort.indexOf(".");
  if (firstDot <= 0 || firstIdx >= firstDot) {
    throw new Error(
      `SANDBOX_HOST_PATTERN must place "${RELEASE_ID_PLACEHOLDER}" inside the leftmost DNS label only: "${rawPattern}"`,
    );
  }

  const leftmostLabelPattern = hostPatternNoPort.slice(0, firstDot);
  const sandboxParentDomain = hostPatternNoPort.slice(firstDot + 1);

  if (
    !DNS_DOMAIN_RE.test(sandboxParentDomain) &&
    !(allowLocalhostHttp && isLocalhostDomain(sandboxParentDomain))
  ) {
    throw new Error(`Invalid parent domain in SANDBOX_HOST_PATTERN: "${sandboxParentDomain}"`);
  }

  const sandboxLabelPrefix = leftmostLabelPattern.slice(0, firstIdx);
  const sandboxLabelSuffix = leftmostLabelPattern.slice(firstIdx + placeholderLower.length);

  if (!LABEL_FRAGMENT_RE.test(sandboxLabelPrefix) || !LABEL_FRAGMENT_RE.test(sandboxLabelSuffix)) {
    throw new Error(
      `SANDBOX_HOST_PATTERN leftmost label contains invalid DNS characters: "${leftmostLabelPattern}"`,
    );
  }
  if (sandboxLabelPrefix.startsWith("-") || sandboxLabelSuffix.endsWith("-")) {
    throw new Error(
      `SANDBOX_HOST_PATTERN leftmost label cannot start or end with a hyphen: "${leftmostLabelPattern}"`,
    );
  }

  const maxLabelLength =
    sandboxLabelPrefix.length + CLOUD_LIMITS.maxReleaseIdLength + sandboxLabelSuffix.length;
  if (maxLabelLength > MAX_DNS_LABEL_LENGTH) {
    throw new Error(
      `SANDBOX_HOST_PATTERN leftmost label can exceed ${MAX_DNS_LABEL_LENGTH} bytes (${maxLabelLength})`,
    );
  }
  const maxFqdnLength = maxLabelLength + 1 + sandboxParentDomain.length;
  if (maxFqdnLength > MAX_DNS_HOSTNAME_LENGTH) {
    throw new Error(
      `SANDBOX_HOST_PATTERN hostname can exceed ${MAX_DNS_HOSTNAME_LENGTH} bytes (${maxFqdnLength})`,
    );
  }

  // Never nest sandbox hosts under the portal host (e.g. `g-{releaseId}.play.bigsmart.cc`)
  // because that breaks both 1st-level Cloudflare Universal SSL and sibling isolation.
  // Allow `http://localhost:<port>` + `g-{releaseId}.localhost:<port>` strictly under `allowLocalhostHttp`.
  const isAllowedLocalhostDevPair =
    allowLocalhostHttp && portalHostname === "localhost" && sandboxParentDomain === "localhost";
  if (
    !isAllowedLocalhostDevPair &&
    (sandboxParentDomain === portalHostname || sandboxParentDomain.endsWith(`.${portalHostname}`))
  ) {
    throw new Error(
      `SANDBOX_HOST_PATTERN parent domain "${sandboxParentDomain}" must not be nested under PORTAL_ORIGIN host "${portalHostname}"`,
    );
  }

  // Ensure no valid releaseId can ever produce `portalHostname`.
  if (portalHostname.endsWith(`.${sandboxParentDomain}`)) {
    const portalFirstLabel = portalHostname.slice(0, portalHostname.length - sandboxParentDomain.length - 1);
    if (!portalFirstLabel.includes(".") &&
      portalFirstLabel.startsWith(sandboxLabelPrefix) &&
      portalFirstLabel.endsWith(sandboxLabelSuffix)
    ) {
      const middle = portalFirstLabel.slice(
        sandboxLabelPrefix.length,
        portalFirstLabel.length - sandboxLabelSuffix.length,
      );
      if (isValidReleaseId(middle)) {
        throw new Error(
          `SANDBOX_HOST_PATTERN "${rawPattern}" can collide with PORTAL_ORIGIN host "${portalHostname}"`,
        );
      }
    }
  }

  // Reserve a recognizable label prefix or suffix for sandbox hosts on a shared parent domain.
  if (
    portalHostname.endsWith(`.${sandboxParentDomain}`) &&
    !portalHostname.slice(0, portalHostname.length - sandboxParentDomain.length - 1).includes(".") &&
    sandboxLabelPrefix.length === 0 &&
    sandboxLabelSuffix.length === 0
  ) {
    throw new Error(
      `SANDBOX_HOST_PATTERN sharing parent domain "${sandboxParentDomain}" with PORTAL_ORIGIN must include a label prefix or suffix (e.g. "g-${RELEASE_ID_PLACEHOLDER}.${sandboxParentDomain}")`,
    );
  }

  const sandboxProtocol: "https:" | "http:" =
    allowLocalhostHttp && isLocalhostDomain(sandboxParentDomain) ? portalProtocol : "https:";
  if (sandboxPort) {
    sandboxPort = String(Number(sandboxPort));
    if (sandboxPort === (sandboxProtocol === "https:" ? "443" : "80")) sandboxPort = "";
  }

  return {
    portalOrigin,
    portalHostname,
    portalPort,
    portalProtocol,
    sandboxHostPattern: `${sandboxLabelPrefix}${RELEASE_ID_PLACEHOLDER}${sandboxLabelSuffix}.${sandboxParentDomain}${sandboxPort ? `:${sandboxPort}` : ""}`,
    sandboxLabelPrefix,
    sandboxLabelSuffix,
    sandboxParentDomain,
    sandboxPort,
    sandboxProtocol,
    allowLocalhostHttp,
  };
}

export function resolveCloudOriginConfigFromEnv(
  env: Readonly<Record<string, string | undefined>>,
  opts?: { readonly allowLocalhostHttp?: boolean },
): NormalizedCloudOriginConfig {
  const portalOrigin =
    env[CLOUD_ENV_VARS.portalOrigin] ?? env[CLOUD_ENV_VARS.desktopPortalOriginOverride];
  const sandboxHostPattern = env[CLOUD_ENV_VARS.sandboxHostPattern];
  return normalizeCloudOriginConfig({
    ...(portalOrigin !== undefined ? { portalOrigin } : {}),
    ...(sandboxHostPattern !== undefined ? { sandboxHostPattern } : {}),
    ...(opts?.allowLocalhostHttp !== undefined ? { allowLocalhostHttp: opts.allowLocalhostHttp } : {}),
  });
}

/**
 * Resolves the cloud origin configuration for PressMake Desktop Main process.
 * Automatically enables `allowLocalhostHttp` ONLY when the configured portal override points
 * to a loopback/localhost hostname (`localhost`, `127.0.0.1`, `*.localhost`), while strictly
 * requiring `https://` for every non-localhost portal origin.
 */
export function resolveDesktopCloudOriginConfigFromEnv(
  env: Readonly<Record<string, string | undefined>>,
): NormalizedCloudOriginConfig {
  const rawPortal =
    env[CLOUD_ENV_VARS.desktopPortalOriginOverride]?.trim() ||
    env[CLOUD_ENV_VARS.portalOrigin]?.trim();
  const rawSandbox = env[CLOUD_ENV_VARS.sandboxHostPattern]?.trim();

  let allowLocalhostHttp = false;
  if (rawPortal) {
    try {
      allowLocalhostHttp = isLocalhostDomain(new URL(rawPortal).hostname.toLowerCase());
    } catch {
      allowLocalhostHttp = false;
    }
  }

  return normalizeCloudOriginConfig({
    ...(rawPortal !== undefined ? { portalOrigin: rawPortal } : {}),
    ...(rawSandbox !== undefined ? { sandboxHostPattern: rawSandbox } : {}),
    allowLocalhostHttp,
  });
}

export function deriveCloudflareWorkerRoutes(
  config?: CloudOriginConfigInput | NormalizedCloudOriginConfig,
): CloudflareWorkerRouteTopology {
  const cfg = ensureNormalizedConfig(config);
  return {
    portalRoute: `${cfg.portalHostname}/*`,
    sandboxRoute: `*.${cfg.sandboxParentDomain}/*`,
    universalSslPattern: `*.${cfg.sandboxParentDomain}`,
  };
}

export function buildSandboxHostname(
  releaseId: string,
  config?: CloudOriginConfigInput | NormalizedCloudOriginConfig,
): string {
  const cfg = ensureNormalizedConfig(config);
  const id = assertValidReleaseId(releaseId);
  const label = `${cfg.sandboxLabelPrefix}${id}${cfg.sandboxLabelSuffix}`;
  if (!DNS_LABEL_RE.test(label)) {
    throw new Error(`Generated invalid sandbox DNS label: "${label}"`);
  }
  return `${label}.${cfg.sandboxParentDomain}`;
}

export function buildSandboxOrigin(
  releaseId: string,
  config?: CloudOriginConfigInput | NormalizedCloudOriginConfig,
): string {
  const cfg = ensureNormalizedConfig(config);
  const hostname = buildSandboxHostname(releaseId, cfg);
  const portSuffix = cfg.sandboxPort ? `:${cfg.sandboxPort}` : "";
  return `${cfg.sandboxProtocol}//${hostname}${portSuffix}`;
}

export function buildSandboxAssetUrl(
  releaseId: string,
  relativePath = "index.html",
  config?: CloudOriginConfigInput | NormalizedCloudOriginConfig,
): string {
  const origin = buildSandboxOrigin(releaseId, config);
  const cleanRel = relativePath.replace(/^\/+/, "");
  return `${origin}/${cleanRel}`;
}

export function buildPortalPlayUrl(
  releaseId: string,
  config?: CloudOriginConfigInput | NormalizedCloudOriginConfig,
): string {
  const cfg = ensureNormalizedConfig(config);
  const id = assertValidReleaseId(releaseId);
  return `${cfg.portalOrigin}/g/${id}`;
}

export function buildPortalEmbedPlayUrl(
  releaseId: string,
  config?: CloudOriginConfigInput | NormalizedCloudOriginConfig,
): string {
  return `${buildPortalPlayUrl(releaseId, config)}?embed=1`;
}

export function isPortalEmbedQuery(search: string): boolean {
  return search === "?embed=1";
}

export function buildSandboxCspWildcardOrigin(
  config?: CloudOriginConfigInput | NormalizedCloudOriginConfig,
): string {
  const cfg = ensureNormalizedConfig(config);
  const portSuffix = cfg.sandboxPort ? `:${cfg.sandboxPort}` : "";
  return `${cfg.sandboxProtocol}//*.${cfg.sandboxParentDomain}${portSuffix}`;
}

export function buildPortalCoverUrl(
  releaseId: string,
  extension: "png" | "jpg" | "webp",
  config?: CloudOriginConfigInput | NormalizedCloudOriginConfig,
): string {
  const cfg = ensureNormalizedConfig(config);
  const id = assertValidReleaseId(releaseId);
  return `${cfg.portalOrigin}/cdn/covers/${id}.${extension}`;
}

export function parseReleaseIdFromSandboxHost(
  hostHeader: string,
  config?: CloudOriginConfigInput | NormalizedCloudOriginConfig,
): string | null {
  const cfg = ensureNormalizedConfig(config);
  const raw = hostHeader.trim().toLowerCase();
  if (!raw || /[\s/\\]/.test(raw)) return null;

  let hostname = raw;
  let port = "";
  const colonIdx = raw.lastIndexOf(":");
  if (colonIdx >= 0) {
    hostname = raw.slice(0, colonIdx);
    port = raw.slice(colonIdx + 1);
    if (!port) return null;
  }
  if (cfg.sandboxPort) {
    if (port !== cfg.sandboxPort) return null;
  } else if (port && port !== (cfg.sandboxProtocol === "https:" ? "443" : "80")) {
    return null;
  }

  const domainSuffix = `.${cfg.sandboxParentDomain}`;
  if (!hostname.endsWith(domainSuffix)) return null;
  const firstLabel = hostname.slice(0, hostname.length - domainSuffix.length);
  if (!firstLabel || firstLabel.includes(".")) return null;
  if (
    firstLabel.length < cfg.sandboxLabelPrefix.length + cfg.sandboxLabelSuffix.length ||
    !firstLabel.startsWith(cfg.sandboxLabelPrefix) ||
    !firstLabel.endsWith(cfg.sandboxLabelSuffix)
  ) {
    return null;
  }
  const candidate = firstLabel.slice(
    cfg.sandboxLabelPrefix.length,
    firstLabel.length - cfg.sandboxLabelSuffix.length,
  );
  return isValidReleaseId(candidate) ? candidate : null;
}

export function classifyCloudRequestHost(
  hostHeader: string,
  config?: CloudOriginConfigInput | NormalizedCloudOriginConfig,
): CloudHostClassification {
  const cfg = ensureNormalizedConfig(config);
  const raw = hostHeader.trim().toLowerCase();
  if (!raw || /[\s/\\]/.test(raw)) return { kind: "unknown" };

  const colonIdx = raw.lastIndexOf(":");
  const hostname = colonIdx >= 0 ? raw.slice(0, colonIdx) : raw;
  const port = colonIdx >= 0 ? raw.slice(colonIdx + 1) : "";
  if (colonIdx >= 0 && !port) return { kind: "unknown" };

  const expectedPortalPort = cfg.portalPort;
  const portalPortMatches = expectedPortalPort
    ? port === expectedPortalPort
    : port === "" || port === (cfg.portalProtocol === "https:" ? "443" : "80");

  if (hostname === cfg.portalHostname && portalPortMatches) {
    return { kind: "portal" };
  }

  const releaseId = parseReleaseIdFromSandboxHost(raw, cfg);
  if (releaseId) {
    return { kind: "sandbox", releaseId };
  }
  return { kind: "unknown" };
}

/**
 * Builds a strict `__Host-` Set-Cookie header (`Path=/; HttpOnly; Secure; SameSite=Lax`,
 * strictly prohibiting `Domain=`) to prevent cross-subdomain Cookie Tossing.
 */
export function buildHostOnlyCookieHeader(options: HostOnlyCookieOptions): string {
  if (!COOKIE_NAME_RE.test(options.name)) {
    throw new Error(
      `Auth cookie name "${options.name}" must start with "__Host-" and use safe cookie token characters`,
    );
  }
  if (!COOKIE_VALUE_RE.test(options.value)) {
    throw new Error("Cookie value contains forbidden characters or is empty");
  }
  const sameSite = options.sameSite ?? "Lax";
  const parts = [`${options.name}=${options.value}`, "Path=/", "HttpOnly", "Secure", `SameSite=${sameSite}`];
  if (options.maxAgeSeconds !== undefined) {
    if (!Number.isInteger(options.maxAgeSeconds) || options.maxAgeSeconds < 0) {
      throw new Error(`Cookie maxAgeSeconds must be a non-negative integer: ${String(options.maxAgeSeconds)}`);
    }
    parts.push(`Max-Age=${options.maxAgeSeconds}`);
  }
  return parts.join("; ");
}

export function buildClearHostOnlyCookieHeader(
  name: string,
  sameSite: "Lax" | "Strict" = "Lax",
): string {
  if (!COOKIE_NAME_RE.test(name)) {
    throw new Error(`Auth cookie name "${name}" must start with "__Host-"`);
  }
  return `${name}=; Path=/; HttpOnly; Secure; SameSite=${sameSite}; Max-Age=0`;
}

export function buildGameIframeAttributes(params: {
  readonly releaseId: string;
  readonly title: string;
  readonly entryPath?: string;
  readonly config?: CloudOriginConfigInput | NormalizedCloudOriginConfig;
  readonly loading?: "eager" | "lazy";
}): GameIframeAttributes {
  return {
    src: buildSandboxAssetUrl(params.releaseId, params.entryPath ?? "index.html", params.config),
    sandbox: GAME_IFRAME_SANDBOX_VALUE,
    allow: GAME_IFRAME_ALLOW_VALUE,
    referrerpolicy: "no-referrer",
    title: params.title,
    loading: params.loading ?? "eager",
  };
}

export function buildPortalEmbedIframeAttributes(params: {
  readonly releaseId: string;
  readonly title: string;
  readonly config?: CloudOriginConfigInput | NormalizedCloudOriginConfig;
  readonly loading?: "eager" | "lazy";
}): GameIframeAttributes {
  return {
    src: buildPortalEmbedPlayUrl(params.releaseId, params.config),
    sandbox: GAME_IFRAME_SANDBOX_VALUE,
    allow: GAME_IFRAME_ALLOW_VALUE,
    referrerpolicy: "no-referrer",
    title: params.title,
    loading: params.loading ?? "eager",
  };
}

/**
 * Builds the strict Content-Security-Policy header for game sandbox origins (`g-{releaseId}.*`).
 * - Blocks all external network egress (`default-src 'none'`, `connect-src 'self' data: blob:`)
 * - Blocks Service Workers / nested workers (`worker-src 'none'`, `child-src 'none'`)
 * - Blocks plugins, `<base>` hijacking, and form submissions
 * - Locks framing strictly to `PORTAL_ORIGIN` and (by default) the `pressmake:` desktop scheme
 *   via `frame-ancestors`, blocking every third-party website on the public internet
 * - Grants `'wasm-unsafe-eval'` ONLY when needed (Three.js Meshopt decoder or explicit `.wasm` file)
 */
export function buildSandboxCsp(options: {
  readonly config?: CloudOriginConfigInput | NormalizedCloudOriginConfig;
  readonly allowWasmEval: boolean;
  readonly allowDesktopEmbed?: boolean;
}): string {
  const cfg = ensureNormalizedConfig(options.config);
  const scriptSrc = options.allowWasmEval
    ? "script-src 'self' 'wasm-unsafe-eval'"
    : "script-src 'self'";
  const frameAncestors =
    options.allowDesktopEmbed === false
      ? `frame-ancestors ${cfg.portalOrigin}`
      : `frame-ancestors ${cfg.portalOrigin} ${DESKTOP_EMBED_ANCESTOR_SCHEME}`;
  return [
    "default-src 'none'",
    scriptSrc,
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: blob:",
    "media-src 'self' data: blob:",
    "font-src 'self' data:",
    "connect-src 'self' data: blob:",
    "worker-src 'none'",
    "child-src 'none'",
    "object-src 'none'",
    "base-uri 'none'",
    "form-action 'none'",
    `sandbox ${GAME_IFRAME_SANDBOX_VALUE}`,
    frameAncestors,
  ].join("; ");
}

export function buildSandboxResponseHeaders(
  options: SandboxResponseHeaderOptions,
): Readonly<Record<string, string>> {
  const cacheMode = options.cacheMode ?? "immutable";
  const headers: Record<string, string> = {
    "content-type": options.contentType,
    "content-security-policy": buildSandboxCsp({
      ...(options.config !== undefined ? { config: options.config } : {}),
      allowWasmEval: options.allowWasmEval,
      ...(options.allowDesktopEmbed !== undefined
        ? { allowDesktopEmbed: options.allowDesktopEmbed }
        : {}),
    }),
    "x-content-type-options": "nosniff",
    "referrer-policy": "no-referrer",
    "cross-origin-resource-policy": "same-origin",
    "permissions-policy": "camera=(), microphone=(), geolocation=(), payment=(), usb=()",
    "x-robots-tag": "noindex, nofollow, noarchive",
    "cache-control":
      cacheMode === "immutable"
        ? `public, max-age=${CLOUD_LIMITS.immutableAssetCacheMaxAgeSeconds}, immutable`
        : "no-store",
  };
  if (options.contentLength !== undefined) {
    headers["content-length"] = String(options.contentLength);
  }
  if (options.etag) {
    headers["etag"] = options.etag;
  }
  return headers;
}

export function buildPortalCsp(options: {
  readonly sandboxOrigin?: string;
  readonly allowTurnstile?: boolean;
  readonly allowDesktopEmbed?: boolean;
  readonly allowGithubAvatars?: boolean;
} = {}): string {
  const turnstileOrigin = "https://challenges.cloudflare.com";
  const scriptParts = ["'self'"];
  const imgParts = ["'self'", "data:", "blob:"];
  const connectParts = ["'self'"];
  const frameParts: string[] = [];

  if (options.sandboxOrigin) {
    frameParts.push(options.sandboxOrigin);
  }
  if (options.allowTurnstile) {
    scriptParts.push(turnstileOrigin);
    connectParts.push(turnstileOrigin);
    frameParts.push(turnstileOrigin);
  }
  if (options.allowGithubAvatars) {
    imgParts.push(GITHUB_AVATAR_ORIGIN);
  }

  const frameAncestors = options.allowDesktopEmbed
    ? `frame-ancestors ${DESKTOP_EMBED_ANCESTOR_SCHEME}`
    : "frame-ancestors 'none'";

  return [
    "default-src 'self'",
    `script-src ${scriptParts.join(" ")}`,
    "style-src 'self' 'unsafe-inline'",
    `img-src ${imgParts.join(" ")}`,
    "font-src 'self' data:",
    `connect-src ${options.allowDesktopEmbed ? "'none'" : connectParts.join(" ")}`,
    `frame-src ${frameParts.length > 0 ? frameParts.join(" ") : "'none'"}`,
    "object-src 'none'",
    "base-uri 'none'",
    `form-action ${options.allowDesktopEmbed ? "'none'" : "'self'"}`,
    frameAncestors,
  ].join("; ");
}

export function buildPortalResponseHeaders(
  options: PortalResponseHeaderOptions = {},
): Readonly<Record<string, string>> {
  const headers: Record<string, string> = {
    "content-type": options.contentType ?? "text/html; charset=utf-8",
    "content-security-policy": buildPortalCsp({
      ...(options.sandboxOrigin !== undefined ? { sandboxOrigin: options.sandboxOrigin } : {}),
      ...(options.allowTurnstile !== undefined ? { allowTurnstile: options.allowTurnstile } : {}),
      ...(options.allowDesktopEmbed !== undefined
        ? { allowDesktopEmbed: options.allowDesktopEmbed }
        : {}),
      ...(options.allowGithubAvatars !== undefined
        ? { allowGithubAvatars: options.allowGithubAvatars }
        : {}),
    }),
    ...(options.allowDesktopEmbed ? {} : { "x-frame-options": "DENY" }),
    "x-content-type-options": "nosniff",
    "referrer-policy": "strict-origin-when-cross-origin",
    "permissions-policy": "camera=(), microphone=(), geolocation=(), payment=(), usb=()",
    "cache-control": options.cacheControl ?? "no-store",
  };
  if (options.noindex) {
    headers["x-robots-tag"] = "noindex, nofollow";
  }
  return headers;
}

/**
 * Builds response headers for `/cdn/covers/{releaseId}.{png|jpg|webp}`.
 * Uses `Cross-Origin-Resource-Policy: cross-origin` so the desktop gallery (`pressmake://workbench`)
 * can render 16:9 cover thumbnails without triggering Chromium CORP blocks, while keeping game
 * sandbox assets locked to `same-origin`.
 */
export function buildPortalCoverResponseHeaders(
  options: PortalCoverResponseHeaderOptions,
): Readonly<Record<string, string>> {
  const headers: Record<string, string> = {
    "content-type": options.contentType,
    "x-content-type-options": "nosniff",
    "cross-origin-resource-policy": "cross-origin",
    "cache-control":
      options.cacheControl ??
      `public, max-age=${CLOUD_LIMITS.immutableAssetCacheMaxAgeSeconds}, immutable`,
  };
  if (options.contentLength !== undefined) {
    headers["content-length"] = String(options.contentLength);
  }
  if (options.noindex) {
    headers["x-robots-tag"] = "noindex, nofollow";
  }
  return headers;
}

/**
 * Returns the narrow CSP source additions needed by PressMake Desktop (`pressmake://workbench`)
 * to load 16:9 community covers (`img-src`) and embed `/g/<id>?embed=1` + sandbox games (`frame-src`).
 * Note: Desktop Workbench MUST keep `connect-src 'none'` — all API traffic stays in Main IPC.
 */
export function buildDesktopWorkbenchCloudCspSources(
  config?: CloudOriginConfigInput | NormalizedCloudOriginConfig,
): DesktopWorkbenchCloudCspSources {
  const cfg = ensureNormalizedConfig(config);
  return {
    imgSrc: [`${cfg.portalOrigin}/cdn/covers/`],
    frameSrc: [`${cfg.portalOrigin}/g/`, buildSandboxCspWildcardOrigin(cfg)],
  };
}

const PORTAL_COVER_PATH_RE = /^\/cdn\/covers\/([a-z0-9]{12,32})\.(png|jpg|webp)$/;
const PORTAL_PLAY_PATH_RE = /^\/g\/([a-z0-9]{12,32})$/;

function parseSafeHttpUrl(rawUrl: string): URL | null {
  if (!rawUrl || /[\r\n\t\0]/.test(rawUrl)) return null;
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return null;
    if (parsed.username || parsed.password) return null;
    return parsed;
  } catch {
    return null;
  }
}

function isSandboxUrlAllowed(parsed: URL, cfg: NormalizedCloudOriginConfig): boolean {
  if (parsed.protocol !== cfg.sandboxProtocol) return false;
  const hostClass = classifyCloudRequestHost(parsed.host, cfg);
  if (hostClass.kind !== "sandbox") return false;
  try {
    const pathname = decodeURIComponent(parsed.pathname);
    return pathname !== "/api/v1" && !pathname.startsWith("/api/v1/");
  } catch {
    return false;
  }
}

/** Checks a canonical public play link before copying, opening, or generating a QR code. */
export function isAllowedCloudPlayUrl(
  rawUrl: string,
  config?: CloudOriginConfigInput | NormalizedCloudOriginConfig,
  releaseId?: string,
): boolean {
  const cfg = ensureNormalizedConfig(config);
  const parsed = parseSafeHttpUrl(rawUrl);
  if (!parsed || parsed.origin !== cfg.portalOrigin || parsed.search || parsed.hash) return false;
  const match = PORTAL_PLAY_PATH_RE.exec(parsed.pathname);
  return Boolean(match && (releaseId === undefined || match[1] === releaseId));
}

/**
 * Strict allowlist for `<img src>` cover loads inside PressMake Desktop's locked Workbench session.
 */
export function isAllowedDesktopCloudCoverUrl(
  rawUrl: string,
  config?: CloudOriginConfigInput | NormalizedCloudOriginConfig,
): boolean {
  const cfg = ensureNormalizedConfig(config);
  const parsed = parseSafeHttpUrl(rawUrl);
  if (!parsed) return false;
  if (parsed.origin !== cfg.portalOrigin) return false;
  return PORTAL_COVER_PATH_RE.test(parsed.pathname);
}

/**
 * Strict allowlist for Electron `will-frame-navigate` and `subFrame` requests when playing a
 * PressMake Cloud game inside `pressmake://workbench`.
 * Permits ONLY:
 * 1) `${portalOrigin}/g/<validReleaseId>?embed=1`
 * 2) Exact sandbox release hosts (`g-{releaseId}.<sandboxParentDomain>/*`, excluding `/api/v1/*`)
 */
export function isAllowedDesktopCloudFrameUrl(
  rawUrl: string,
  config?: CloudOriginConfigInput | NormalizedCloudOriginConfig,
): boolean {
  const cfg = ensureNormalizedConfig(config);
  const parsed = parseSafeHttpUrl(rawUrl);
  if (!parsed) return false;
  if (parsed.origin === cfg.portalOrigin) {
    return PORTAL_PLAY_PATH_RE.test(parsed.pathname) && isPortalEmbedQuery(parsed.search);
  }
  return isSandboxUrlAllowed(parsed, cfg);
}

/**
 * Strict allowlist for Electron `session.webRequest.onBeforeRequest` inside PressMake Desktop's
 * locked Workbench session. Keeps every non-cloud external domain, non-sandbox `*.bigsmart.cc`
 * host, and direct renderer `/api/v1/*` request strictly blocked.
 */
export function isAllowedDesktopCloudSubresourceUrl(
  rawUrl: string,
  resourceType: string,
  config?: CloudOriginConfigInput | NormalizedCloudOriginConfig,
): boolean {
  if (resourceType === "mainFrame") return false;
  const cfg = ensureNormalizedConfig(config);
  const parsed = parseSafeHttpUrl(rawUrl);
  if (!parsed) return false;

  if (resourceType === "subFrame") {
    return isAllowedDesktopCloudFrameUrl(rawUrl, cfg);
  }
  if (resourceType === "image") {
    if (isAllowedDesktopCloudCoverUrl(rawUrl, cfg)) return true;
    return isSandboxUrlAllowed(parsed, cfg);
  }
  return isSandboxUrlAllowed(parsed, cfg);
}

/** Identifies cloud documents even when their current path is not an allowed asset. */
export function isDesktopCloudDocumentOrigin(
  rawOrigin: string | undefined,
  config?: CloudOriginConfigInput | NormalizedCloudOriginConfig,
): boolean {
  if (!rawOrigin) return false;
  const cfg = ensureNormalizedConfig(config);
  const parsed = parseSafeHttpUrl(rawOrigin);
  return Boolean(parsed && (
    parsed.origin === cfg.portalOrigin ||
    (parsed.protocol === cfg.sandboxProtocol && classifyCloudRequestHost(parsed.host, cfg).kind === "sandbox")
  ));
}

/** Restricts cloud requests to the Workbench, its embed shell, and each sandbox's own assets. */
export function isAllowedDesktopCloudRequest(params: {
  readonly url: string;
  readonly resourceType: string;
  readonly method: string;
  readonly initiatorOrigin?: string | undefined;
  readonly workbenchOrigin: string;
  readonly config?: NormalizedCloudOriginConfig;
}): boolean {
  const cfg = ensureNormalizedConfig(params.config);
  if (params.method !== "GET" && params.method !== "HEAD") return false;
  if (!isAllowedDesktopCloudSubresourceUrl(params.url, params.resourceType, cfg)) return false;

  const { origin } = new URL(params.url);
  if (params.initiatorOrigin === params.workbenchOrigin) return true;
  if (origin === cfg.portalOrigin) return false;
  if (params.initiatorOrigin === origin) return true;
  return params.initiatorOrigin === cfg.portalOrigin && params.resourceType === "subFrame";
}

/**
 * Validates whether an author avatar URL is safe to render without opening arbitrary third-party
 * image origins (strictly GitHub OAuth avatars or same-origin portal `/cdn/*` paths).
 */
export function isSafeCloudAvatarUrl(
  rawUrl: string,
  config?: CloudOriginConfigInput | NormalizedCloudOriginConfig,
): boolean {
  const cfg = ensureNormalizedConfig(config);
  const parsed = parseSafeHttpUrl(rawUrl);
  if (!parsed) return false;
  if (parsed.origin === GITHUB_AVATAR_ORIGIN && parsed.protocol === "https:") {
    return true;
  }
  if (parsed.origin === cfg.portalOrigin && parsed.pathname.startsWith("/cdn/")) {
    return true;
  }
  return false;
}

export function shouldNoIndexPortalRelease(visibility: CloudVisibility): boolean {
  return visibility === "unlisted";
}

export function escapeHtmlText(raw: string): string {
  return raw
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}
