import { randomUUID } from "node:crypto";
import dns, { type LookupAddress } from "node:dns";
import { constants as fsConstants } from "node:fs";
import { lstat, mkdir, open, realpath, unlink } from "node:fs/promises";
import { BlockList, isIP } from "node:net";
import os from "node:os";
import path from "node:path";
import { inflateRawSync } from "node:zlib";
import {
  AMBIENTCG_ASSET_ID_RE,
  AMBIENTCG_DEFAULT_LIMIT,
  AMBIENTCG_DEFAULT_MAX_TEXTURE_DIMENSION,
  AMBIENTCG_MAX_LIMIT,
  AmbientCgAssetIdSchema,
  AmbientCgMaterialManifestSchema,
  AssetsManifestSchema,
  FetchPbrMaterialInputSchema,
  SearchPbrMaterialsInputSchema,
  assertSafeAmbientCgOutputDir,
  assertSafeRelativePosixPath,
  type AmbientCgAssetType,
  type AmbientCgFormat,
  type AmbientCgMapRole,
  type AmbientCgMaterialManifest,
  type AmbientCgResolution,
  type AmbientCgSortMode,
  type AssetProvenance,
  type AssetsManifest,
} from "@pressmake/protocol";
import { sha256Hex } from "@pressmake/protocol/node";
import { upsertCreditsMarkdown } from "./asset-library.js";
import { probeImageBytes } from "./image-probe.js";
import {
  assertLocalNonNetworkRoot,
  assertNoSymlinkPath,
  createRestrictedWorkspaceOps,
  isOutsideRoot,
  readRegularFileBounded,
  renameWithWindowsRetry,
  type RestrictedWorkspaceOps,
} from "./sandbox.js";

export const AMBIENTCG_API_BASE_URL = "https://ambientcg.com/api/v3/assets";
export const AMBIENTCG_DEFAULT_DOWNLOAD_MAX_BYTES = 64 * 1024 * 1024; // 64 MiB
export const AMBIENTCG_MAX_DOWNLOAD_CEILING_BYTES = 96 * 1024 * 1024; // 96 MiB hard ceiling
export const AMBIENTCG_DEFAULT_MAX_ZIP_ENTRIES = 64;
export const AMBIENTCG_DEFAULT_MAX_TOTAL_EXTRACTED_BYTES = 64 * 1024 * 1024; // 64 MiB
export const AMBIENTCG_DEFAULT_MAX_SINGLE_ENTRY_BYTES = 32 * 1024 * 1024; // 32 MiB
export const AMBIENTCG_DEFAULT_API_TIMEOUT_MS = 15_000;
export const AMBIENTCG_DEFAULT_DOWNLOAD_TIMEOUT_MS = 60_000;

const MAX_API_RESPONSE_BYTES = 4 * 1024 * 1024; // 4 MiB JSON response ceiling
const MAX_MANIFEST_FILE_BYTES = 256 * 1024;
const MAX_CREDITS_BYTES = 1024 * 1024;
const MAX_REDIRECT_HOPS = 5;
const O_NOFOLLOW = fsConstants.O_NOFOLLOW ?? 0;
const USER_AGENT = "PressMake/0.1 (+https://github.com/kf953741/press-make)";
const ASSET_MANIFEST_REL_PATH = "src/assets.manifest.json";
const CREDITS_REL_PATH = "CREDITS.md";
const MATERIAL_MANIFEST_FILENAME = "material.json";

const STRUFFEL_CDN_HOST_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.struffelproductions\.com$/;

const NON_PUBLIC_V4 = new BlockList();
for (const [address, prefix] of [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.0.2.0", 24],
  ["192.88.99.0", 24],
  ["192.168.0.0", 16],
  ["198.18.0.0", 15],
  ["198.51.100.0", 24],
  ["203.0.113.0", 24],
  ["224.0.0.0", 3],
] as const) {
  NON_PUBLIC_V4.addSubnet(address, prefix, "ipv4");
}

/** Standard TUN Fake-IP pools (Clash/Mihomo/Surge/Sing-box) for exact HTTPS allowlisted hosts only. */
const TUN_FAKE_IP_V4 = new BlockList();
TUN_FAKE_IP_V4.addSubnet("192.0.2.0", 24, "ipv4");
TUN_FAKE_IP_V4.addSubnet("198.18.0.0", 15, "ipv4");

const GLOBAL_V6 = new BlockList();
GLOBAL_V6.addSubnet("2000::", 3, "ipv6");

const SPECIAL_V6 = new BlockList();
for (const [address, prefix] of [
  ["2001::", 23],
  ["2001:db8::", 32],
  ["2002::", 16],
  ["3fff::", 20],
] as const) {
  SPECIAL_V6.addSubnet(address, prefix, "ipv6");
}

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c >>> 0;
  }
  return table;
})();

function computeCrc32(buf: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c = CRC32_TABLE[(c ^ buf[i]!) & 0xff]! ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

export class AmbientCgSecurityError extends Error {
  readonly code = "AMBIENTCG_SECURITY_VIOLATION" as const;
  constructor(message: string) {
    super(message);
    this.name = "AmbientCgSecurityError";
  }
}

export class AmbientCgApiError extends Error {
  readonly code = "AMBIENTCG_API_ERROR" as const;
  readonly httpStatus?: number;
  constructor(message: string, httpStatus?: number) {
    super(message);
    this.name = "AmbientCgApiError";
    if (httpStatus !== undefined) this.httpStatus = httpStatus;
  }
}

export type AmbientCgDnsLookupFn = (hostname: string) => Promise<readonly LookupAddress[]>;

export interface AmbientCgDownloadOption {
  readonly attributes: string;
  readonly resolution: string;
  readonly format: string;
  readonly extension: string;
  readonly sizeBytes: number;
  readonly url: string;
}

export interface AmbientCgAssetSummary {
  readonly id: string;
  readonly title: string;
  readonly type: string;
  readonly tags: readonly string[];
  readonly maps: readonly string[];
  readonly downloads: readonly AmbientCgDownloadOption[];
  readonly downloadsByResolution: Readonly<Record<string, readonly AmbientCgDownloadOption[]>>;
  readonly license: "CC0-1.0";
  readonly sourceUrl: string;
  readonly shortDescription?: string;
}

export interface SearchAmbientCgAssetsOptions {
  readonly query?: string;
  readonly ids?: readonly string[];
  readonly type?: AmbientCgAssetType | readonly AmbientCgAssetType[];
  readonly sort?: AmbientCgSortMode;
  readonly limit?: number;
  readonly offset?: number;
  readonly signal?: AbortSignal;
  readonly timeoutMs?: number;
  readonly fetchImpl?: typeof fetch;
  readonly dnsLookup?: AmbientCgDnsLookupFn;
}

export interface AmbientCgSearchResult {
  readonly totalResults: number;
  readonly limit: number;
  readonly offset: number;
  readonly assets: readonly AmbientCgAssetSummary[];
}

export interface ExtractedAmbientCgMap {
  readonly role: AmbientCgMapRole;
  readonly filename: string;
  readonly bytes: Buffer;
  readonly sha256: string;
  readonly width: number;
  readonly height: number;
}

export interface ExtractAmbientCgZipOptions {
  readonly maxEntries?: number;
  readonly maxTotalExtractedBytes?: number;
  readonly maxSingleEntryBytes?: number;
  readonly maxTextureDimension?: number;
  readonly preferredHdriFormat?: "EXR" | "HDR";
}

export interface FetchAmbientCgAssetOptions {
  readonly assetId: string;
  readonly resolution?: AmbientCgResolution;
  readonly format?: AmbientCgFormat;
  readonly cacheDir?: string;
  readonly workspaceDir?: string;
  readonly ops?: RestrictedWorkspaceOps;
  readonly outputDir?: string;
  readonly updateManifest?: boolean;
  readonly writeCredits?: boolean;
  readonly slotPrefix?: string;
  readonly maxDownloadBytes?: number;
  readonly maxTotalExtractedBytes?: number;
  readonly maxZipEntries?: number;
  readonly maxTextureDimension?: number;
  readonly signal?: AbortSignal;
  readonly timeoutMs?: number;
  readonly fetchImpl?: typeof fetch;
  readonly dnsLookup?: AmbientCgDnsLookupFn;
}

export interface AmbientCgRegisteredSlotReceipt {
  readonly slotId: string;
  readonly role: AmbientCgMapRole;
  readonly adoptedPath: string;
  readonly adoptedHash: string;
}

export interface FetchAmbientCgAssetResult {
  readonly assetId: string;
  readonly title: string;
  readonly type: string;
  readonly resolution: AmbientCgResolution;
  readonly format: AmbientCgFormat;
  readonly normalConvention: "OpenGL";
  readonly cacheHit: boolean;
  readonly license: "CC0-1.0";
  readonly sourceUrl: string;
  readonly maps: Readonly<Partial<Record<AmbientCgMapRole, string>>>;
  readonly sha256s: Readonly<Partial<Record<AmbientCgMapRole, string>>>;
  readonly dimensions: Readonly<Partial<Record<AmbientCgMapRole, { readonly width: number; readonly height: number }>>>;
  readonly bytes: Readonly<Partial<Record<AmbientCgMapRole, number>>>;
  readonly manifest: AmbientCgMaterialManifest;
  readonly outputDir?: string;
  readonly materialJsonPath?: string;
  readonly workspaceMaps?: Readonly<Partial<Record<AmbientCgMapRole, string>>>;
  readonly manifestUpdated?: boolean;
  readonly registeredSlots?: readonly AmbientCgRegisteredSlotReceipt[];
  readonly creditsUpdated?: boolean;
}

function normalizeHostname(hostname: string): string {
  return hostname.trim().replace(/^\[|\]$/g, "").toLowerCase().replace(/\.$/, "");
}

function isPublicIpAddress(address: string, family: number): boolean {
  if (family === 4) {
    return isIP(address) === 4 && !NON_PUBLIC_V4.check(address, "ipv4");
  }
  if (family === 6) {
    return (
      !address.includes("%") &&
      isIP(address) === 6 &&
      GLOBAL_V6.check(address, "ipv6") &&
      !SPECIAL_V6.check(address, "ipv6")
    );
  }
  return false;
}

function isTunFakeIpAddress(address: string, family: number): boolean {
  return family === 4 && isIP(address) === 4 && TUN_FAKE_IP_V4.check(address, "ipv4");
}

export function isAllowedAmbientCgHost(hostname: string, purpose: "api" | "download"): boolean {
  const normalized = normalizeHostname(hostname);
  if (!normalized || isIP(normalized) !== 0) return false;
  if (purpose === "api") {
    return normalized === "ambientcg.com";
  }
  return (
    normalized === "ambientcg.com" ||
    normalized === "acg-download.struffelproductions.com" ||
    normalized === "f003.backblazeb2.com" ||
    STRUFFEL_CDN_HOST_RE.test(normalized)
  );
}

/**
 * Strictly validates an ambientCG HTTPS URL before any network connection or redirect hop.
 * Rejects non-HTTPS protocols, credentials, non-443 ports, IP literals, and off-domain hosts.
 */
export function validateAmbientCgUrl(rawUrl: string, purpose: "api" | "download"): URL {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    throw new AmbientCgSecurityError(`Invalid ambientCG URL`);
  }
  if (url.protocol !== "https:") {
    throw new AmbientCgSecurityError(`Blocked non-HTTPS ambientCG URL (protocol "${url.protocol}" forbidden)`);
  }
  if (url.username || url.password) {
    throw new AmbientCgSecurityError("Blocked ambientCG URL containing embedded credentials");
  }
  if (url.port && url.port !== "443") {
    throw new AmbientCgSecurityError(`Blocked ambientCG URL with non-default port "${url.port}"`);
  }
  const normalizedHost = normalizeHostname(url.hostname);
  if (isIP(normalizedHost) !== 0) {
    throw new AmbientCgSecurityError(`Blocked ambientCG IP-literal URL (${normalizedHost})`);
  }
  if (!isAllowedAmbientCgHost(normalizedHost, purpose)) {
    throw new AmbientCgSecurityError(
      `Blocked disallowed ambientCG ${purpose} host "${normalizedHost}"`,
    );
  }
  if (purpose === "api" && !url.pathname.startsWith("/api/v3/")) {
    throw new AmbientCgSecurityError("Blocked ambientCG API request outside /api/v3/");
  }
  return url;
}

async function defaultOsDnsLookup(hostname: string): Promise<readonly LookupAddress[]> {
  return dns.promises.lookup(hostname, { all: true });
}

export async function assertAmbientCgDnsSafe(
  hostname: string,
  purpose: "api" | "download",
  dnsLookup: AmbientCgDnsLookupFn = defaultOsDnsLookup,
): Promise<void> {
  const normalized = normalizeHostname(hostname);
  if (!isAllowedAmbientCgHost(normalized, purpose)) {
    throw new AmbientCgSecurityError(`Blocked disallowed ambientCG host "${normalized}"`);
  }
  let addresses: readonly LookupAddress[];
  try {
    addresses = await dnsLookup(normalized);
  } catch (err) {
    if (err instanceof AmbientCgSecurityError) throw err;
    throw new AmbientCgApiError(`DNS lookup failed for "${normalized}"`);
  }
  if (!Array.isArray(addresses) || addresses.length === 0) {
    throw new AmbientCgSecurityError(`DNS returned no addresses for "${normalized}"`);
  }
  const allPublic = addresses.every((entry) => isPublicIpAddress(entry.address, entry.family));
  const allFakeIp = addresses.every((entry) => isTunFakeIpAddress(entry.address, entry.family));
  if (!allPublic && !allFakeIp) {
    throw new AmbientCgSecurityError(
      `Blocked SSRF target: "${normalized}" resolved to non-public IP address`,
    );
  }
}

async function readBoundedResponseBytes(
  response: Response,
  maxBytes: number,
  signal?: AbortSignal,
): Promise<Buffer> {
  const rawLength = response.headers.get("content-length");
  if (rawLength !== null && rawLength.trim() !== "") {
    const declared = Number(rawLength.trim());
    if (Number.isFinite(declared) && declared > maxBytes) {
      void response.body?.cancel().catch(() => {});
      throw new AmbientCgSecurityError(
        `ambientCG download size (${declared} bytes) exceeds limit (${maxBytes} bytes)`,
      );
    }
  }

  if (!response.body) {
    const ab = await response.arrayBuffer();
    if (ab.byteLength > maxBytes) {
      throw new AmbientCgSecurityError(
        `ambientCG response (${ab.byteLength} bytes) exceeds limit (${maxBytes} bytes)`,
      );
    }
    return Buffer.from(ab);
  }

  const reader = response.body.getReader();
  const chunks: Buffer[] = [];
  let total = 0;
  const onAbort = () => {
    void reader.cancel().catch(() => {});
  };
  signal?.addEventListener("abort", onAbort, { once: true });
  try {
    while (true) {
      signal?.throwIfAborted();
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        void reader.cancel().catch(() => {});
        throw new AmbientCgSecurityError(
          `ambientCG download exceeded maximum byte limit (${maxBytes} bytes)`,
        );
      }
      chunks.push(Buffer.from(value));
    }
  } finally {
    signal?.removeEventListener("abort", onAbort);
    reader.releaseLock();
  }
  return Buffer.concat(chunks, total);
}

async function fetchAmbientCgBounded(
  initialUrl: string,
  options: {
    readonly purpose: "api" | "download";
    readonly maxBytes: number;
    readonly timeoutMs: number;
    readonly accept: string;
    readonly signal?: AbortSignal;
    readonly fetchImpl?: typeof fetch;
    readonly dnsLookup?: AmbientCgDnsLookupFn;
  },
): Promise<{ readonly bytes: Buffer; readonly finalUrl: string; readonly contentType: string }> {
  const fetchFn = options.fetchImpl ?? globalThis.fetch;
  const shouldCheckDns = Boolean(options.dnsLookup) || !options.fetchImpl;
  const timeoutSignal = AbortSignal.timeout(Math.max(1_000, options.timeoutMs));
  const combinedSignal = options.signal
    ? AbortSignal.any([options.signal, timeoutSignal])
    : timeoutSignal;

  let currentUrl = validateAmbientCgUrl(initialUrl, options.purpose).toString();
  for (let hop = 0; hop <= MAX_REDIRECT_HOPS; hop += 1) {
    combinedSignal.throwIfAborted();
    const parsedUrl = validateAmbientCgUrl(currentUrl, options.purpose);
    if (shouldCheckDns) {
      await assertAmbientCgDnsSafe(parsedUrl.hostname, options.purpose, options.dnsLookup);
    }

    let response: Response;
    try {
      response = await fetchFn(parsedUrl.toString(), {
        method: "GET",
        headers: {
          Accept: options.accept,
          "User-Agent": USER_AGENT,
        },
        credentials: "omit",
        redirect: "manual",
        signal: combinedSignal,
      });
    } catch (err) {
      if (options.signal?.aborted) throw options.signal.reason ?? err;
      if (err instanceof AmbientCgSecurityError || err instanceof AmbientCgApiError) throw err;
      throw new AmbientCgApiError(
        `ambientCG request failed: ${err instanceof Error ? err.message : String(err)}`,
      );
    }

    if (
      response.status === 301 ||
      response.status === 302 ||
      response.status === 303 ||
      response.status === 307 ||
      response.status === 308
    ) {
      void response.body?.cancel().catch(() => {});
      const location = response.headers.get("location");
      if (!location) {
        throw new AmbientCgApiError(`ambientCG returned HTTP ${response.status} without Location header`, response.status);
      }
      if (hop === MAX_REDIRECT_HOPS) {
        throw new AmbientCgSecurityError(`ambientCG exceeded maximum redirect hops (${MAX_REDIRECT_HOPS})`);
      }
      let nextUrl: string;
      try {
        nextUrl = new URL(location, parsedUrl).toString();
      } catch {
        throw new AmbientCgSecurityError("ambientCG returned malformed redirect Location URL");
      }
      // Strictly validate every hop (blocks cross-protocol downgrades and off-domain SSRF)
      currentUrl = validateAmbientCgUrl(nextUrl, options.purpose).toString();
      continue;
    }

    if (!response.ok) {
      void response.body?.cancel().catch(() => {});
      throw new AmbientCgApiError(
        `ambientCG returned HTTP ${response.status} ${response.statusText || ""}`.trim(),
        response.status,
      );
    }

    const bytes = await readBoundedResponseBytes(response, options.maxBytes, combinedSignal);
    return {
      bytes,
      finalUrl: parsedUrl.toString(),
      contentType: (response.headers.get("content-type") ?? "").toLowerCase(),
    };
  }

  throw new AmbientCgSecurityError(`ambientCG exceeded maximum redirect hops (${MAX_REDIRECT_HOPS})`);
}

/**
 * Constructs a validated `https://ambientcg.com/api/v3/assets` query URL.
 */
export function buildAmbientCgSearchUrl(options: SearchAmbientCgAssetsOptions = {}): string {
  const url = new URL(AMBIENTCG_API_BASE_URL);

  const ids = options.ids
    ?.map((item) => item.trim())
    .filter(Boolean)
    .map((id) => AmbientCgAssetIdSchema.parse(id));
  if (ids && ids.length > 0) {
    if (ids.length > AMBIENTCG_MAX_LIMIT) {
      throw new AmbientCgApiError(`ids cannot exceed ${AMBIENTCG_MAX_LIMIT} items`);
    }
    url.searchParams.set("id", ids.join(","));
  }

  const query = options.query?.trim();
  if (query) {
    if (query.length > 160) {
      throw new AmbientCgApiError("query exceeds maximum length of 160 characters");
    }
    url.searchParams.set("q", query);
  }

  if (options.type !== undefined) {
    const types = Array.isArray(options.type) ? options.type : [options.type];
    const cleanTypes = types.map((t) => String(t).trim().toLowerCase()).filter(Boolean);
    if (cleanTypes.length > 0) {
      url.searchParams.set("type", cleanTypes.join(","));
    }
  } else if (!ids || ids.length === 0) {
    url.searchParams.set("type", "material");
  }

  const sort = options.sort ?? "popular";
  url.searchParams.set("sort", sort);

  const limit = Math.max(
    1,
    Math.min(AMBIENTCG_MAX_LIMIT, Math.trunc(options.limit ?? AMBIENTCG_DEFAULT_LIMIT)),
  );
  url.searchParams.set("limit", String(limit));

  const offset = Math.max(0, Math.trunc(options.offset ?? 0));
  if (offset > 0) {
    url.searchParams.set("offset", String(offset));
  }

  url.searchParams.set("include", "type,title,url,tags,maps,downloads,shortDescription");
  return validateAmbientCgUrl(url.toString(), "api").toString();
}

function parseDownloadOption(raw: unknown, assetType: string): AmbientCgDownloadOption | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const rec = raw as Record<string, unknown>;
  const attributes = typeof rec.attributes === "string" ? rec.attributes.trim() : "";
  const extension = typeof rec.extension === "string" ? rec.extension.trim().toLowerCase() : "";
  const rawUrl = typeof rec.url === "string" ? rec.url.trim() : "";
  const size = typeof rec.size === "number" && Number.isFinite(rec.size) && rec.size >= 0 ? Math.trunc(rec.size) : 0;
  if (!attributes || !rawUrl) return null;

  let safeUrl: string;
  try {
    safeUrl = validateAmbientCgUrl(rawUrl, "download").toString();
  } catch {
    return null;
  }

  const attrMatch = /^(\d+K)(?:-([A-Za-z0-9]+))?(?:-[A-Za-z0-9-]+)?$/i.exec(attributes);
  const resolution = attrMatch ? attrMatch[1]!.toUpperCase() : attributes.toUpperCase();
  let format = attrMatch?.[2] ? attrMatch[2].toUpperCase() : "";
  if (!format) {
    if (extension === "exr" || extension === "hdr" || extension === "jpg" || extension === "png") {
      format = extension.toUpperCase();
    } else if (assetType === "hdri" && extension === "zip") {
      format = "EXR";
    } else {
      format = extension ? extension.toUpperCase() : "ZIP";
    }
  }

  return {
    attributes,
    resolution,
    format,
    extension: extension || "zip",
    sizeBytes: size,
    url: safeUrl,
  };
}

function parseAmbientCgAssetEntry(raw: unknown, fallbackType: string): AmbientCgAssetSummary | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const rec = raw as Record<string, unknown>;
  const id = typeof rec.id === "string" ? rec.id.trim() : "";
  if (!id || !AMBIENTCG_ASSET_ID_RE.test(id)) return null;

  const type = typeof rec.type === "string" && rec.type.trim()
    ? rec.type.trim().toLowerCase()
    : fallbackType;
  const title = typeof rec.title === "string" && rec.title.trim() ? rec.title.trim() : id;
  const rawSourceUrl = typeof rec.url === "string" ? rec.url.trim() : "";
  let sourceUrl = `https://ambientcg.com/a/${encodeURIComponent(id)}`;
  if (rawSourceUrl) {
    try {
      const parsed = new URL(rawSourceUrl);
      if (parsed.protocol === "https:" && normalizeHostname(parsed.hostname) === "ambientcg.com" && !parsed.username && !parsed.password) {
        sourceUrl = parsed.toString();
      }
    } catch {
      // Keep canonical fallback sourceUrl
    }
  }

  const tags = Array.isArray(rec.tags)
    ? rec.tags
        .filter((t): t is string => typeof t === "string" && t.trim().length > 0)
        .map((t) => t.trim().toLowerCase())
        .slice(0, 64)
    : [];
  const maps = Array.isArray(rec.maps)
    ? rec.maps
        .filter((m): m is string => typeof m === "string" && m.trim().length > 0)
        .map((m) => m.trim().toLowerCase())
        .slice(0, 32)
    : [];

  const downloads: AmbientCgDownloadOption[] = [];
  const downloadsByResolution: Record<string, AmbientCgDownloadOption[]> = {};
  if (Array.isArray(rec.downloads)) {
    for (const item of rec.downloads) {
      const parsed = parseDownloadOption(item, type);
      if (!parsed) continue;
      downloads.push(parsed);
      const bucket = downloadsByResolution[parsed.resolution] ?? [];
      bucket.push(parsed);
      downloadsByResolution[parsed.resolution] = bucket;
    }
  }

  const shortDescription =
    typeof rec.shortDescription === "string" && rec.shortDescription.trim()
      ? rec.shortDescription.trim().slice(0, 300)
      : undefined;

  return {
    id,
    title,
    type,
    tags,
    maps,
    downloads,
    downloadsByResolution,
    license: "CC0-1.0",
    sourceUrl,
    ...(shortDescription ? { shortDescription } : {}),
  };
}

/**
 * Searches free CC0-1.0 PBR materials, HDRIs, decals, and terrains via ambientCG v3 API.
 */
export async function searchAmbientCgAssets(
  options: SearchAmbientCgAssetsOptions = {},
): Promise<AmbientCgSearchResult> {
  if (options.type !== undefined && !Array.isArray(options.type)) {
    SearchPbrMaterialsInputSchema.parse({
      ...(options.query !== undefined ? { query: options.query } : {}),
      ...(options.ids !== undefined ? { ids: [...options.ids] } : {}),
      type: options.type,
      ...(options.sort !== undefined ? { sort: options.sort } : {}),
      ...(options.limit !== undefined ? { limit: options.limit } : {}),
      ...(options.offset !== undefined ? { offset: options.offset } : {}),
    });
  }

  const limit = Math.max(
    1,
    Math.min(AMBIENTCG_MAX_LIMIT, Math.trunc(options.limit ?? AMBIENTCG_DEFAULT_LIMIT)),
  );
  const offset = Math.max(0, Math.trunc(options.offset ?? 0));
  const searchUrl = buildAmbientCgSearchUrl({ ...options, limit, offset });

  const response = await fetchAmbientCgBounded(searchUrl, {
    purpose: "api",
    maxBytes: MAX_API_RESPONSE_BYTES,
    timeoutMs: options.timeoutMs ?? AMBIENTCG_DEFAULT_API_TIMEOUT_MS,
    accept: "application/json",
    ...(options.signal ? { signal: options.signal } : {}),
    ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
    ...(options.dnsLookup ? { dnsLookup: options.dnsLookup } : {}),
  });

  let decoded: unknown;
  try {
    decoded = JSON.parse(response.bytes.toString("utf8"));
  } catch {
    throw new AmbientCgApiError("ambientCG API returned invalid JSON");
  }
  if (!decoded || typeof decoded !== "object" || Array.isArray(decoded)) {
    throw new AmbientCgApiError("ambientCG API returned unexpected payload shape");
  }
  const body = decoded as Record<string, unknown>;
  const rawAssets = Array.isArray(body.assets) ? body.assets : [];
  const fallbackType =
    typeof options.type === "string"
      ? options.type
      : Array.isArray(options.type) && options.type.length === 1
        ? options.type[0]!
        : "material";

  const assets: AmbientCgAssetSummary[] = [];
  for (const item of rawAssets.slice(0, limit)) {
    const parsed = parseAmbientCgAssetEntry(item, fallbackType);
    if (parsed) assets.push(parsed);
  }

  const totalResults =
    typeof body.totalResults === "number" && Number.isFinite(body.totalResults) && body.totalResults >= 0
      ? Math.trunc(body.totalResults)
      : assets.length;

  return {
    totalResults,
    limit,
    offset,
    assets,
  };
}

/**
 * Classifies an ambientCG texture or HDRI filename into a canonical PBR/HDRI role.
 * Explicitly prioritizes `NormalGL` (+Y up for Three.js/glTF/Godot) and ignores `NormalDX`,
 * `.blend`, `.usdc`, `.mtlx`, `.tres`, tonemapped previews, and root preview thumbnails.
 */
export function classifyAmbientCgMapFilename(filename: string): AmbientCgMapRole | null {
  const base = path.posix.basename(filename);
  if (!base || base.startsWith(".")) return null;
  if (/_NormalDX\.(?:jpg|jpeg|png|webp)$/i.test(base)) return null;
  if (/_TONEMAPPED\.(?:jpg|jpeg|png|webp)$/i.test(base)) return null;
  if (/_Color\.(?:jpg|jpeg|png|webp)$/i.test(base)) return "color";
  if (/_NormalGL\.(?:jpg|jpeg|png|webp)$/i.test(base)) return "normalGL";
  if (/_Roughness\.(?:jpg|jpeg|png|webp)$/i.test(base)) return "roughness";
  if (/_Metalness\.(?:jpg|jpeg|png|webp)$/i.test(base)) return "metalness";
  if (/_AmbientOcclusion\.(?:jpg|jpeg|png|webp)$/i.test(base)) return "ambientOcclusion";
  if (/_Displacement\.(?:jpg|jpeg|png|webp)$/i.test(base)) return "displacement";
  if (/_Opacity\.(?:jpg|jpeg|png|webp)$/i.test(base)) return "opacity";
  if (/_Emission\.(?:jpg|jpeg|png|webp)$/i.test(base)) return "emission";
  if (/\.exr$/i.test(base)) return "environment";
  if (/\.hdr$/i.test(base)) return "environment";
  return null;
}

function probeOpenExrDimensions(
  bytes: Uint8Array,
  maxDimension: number,
): { readonly width: number; readonly height: number } {
  if (bytes.byteLength < 32) {
    throw new AmbientCgSecurityError("Truncated OpenEXR file");
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (view.getUint32(0, true) !== 0x01312f76) {
    throw new AmbientCgSecurityError("Invalid OpenEXR magic header");
  }
  let pos = 8;
  const headerLimit = Math.min(bytes.byteLength, 65_536);
  let width = 0;
  let height = 0;
  for (let attrs = 0; attrs < 256 && pos < headerLimit; attrs += 1) {
    if (bytes[pos] === 0) break;
    let nameEnd = pos;
    while (nameEnd < headerLimit && bytes[nameEnd] !== 0) nameEnd += 1;
    if (nameEnd >= headerLimit) throw new AmbientCgSecurityError("Corrupted OpenEXR attribute name");
    const attrName = Buffer.from(bytes.subarray(pos, nameEnd)).toString("ascii");

    let typeEnd = nameEnd + 1;
    while (typeEnd < headerLimit && bytes[typeEnd] !== 0) typeEnd += 1;
    if (typeEnd + 5 > headerLimit) throw new AmbientCgSecurityError("Corrupted OpenEXR attribute type");
    const attrType = Buffer.from(bytes.subarray(nameEnd + 1, typeEnd)).toString("ascii");
    const size = view.getInt32(typeEnd + 1, true);
    const valStart = typeEnd + 5;
    if (size < 0 || valStart + size > bytes.byteLength) {
      throw new AmbientCgSecurityError("Corrupted OpenEXR attribute bounds");
    }
    if (attrName === "dataWindow" && attrType === "box2i" && size === 16) {
      const xMin = view.getInt32(valStart, true);
      const yMin = view.getInt32(valStart + 4, true);
      const xMax = view.getInt32(valStart + 8, true);
      const yMax = view.getInt32(valStart + 12, true);
      width = xMax - xMin + 1;
      height = yMax - yMin + 1;
    }
    pos = valStart + size;
  }
  if (!Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0) {
    throw new AmbientCgSecurityError("OpenEXR missing valid dataWindow dimensions");
  }
  if (width > maxDimension || height > maxDimension) {
    throw new AmbientCgSecurityError(
      `EXR texture dimensions (${width}x${height}) exceed PressMake texture budget (max ${maxDimension}px)`,
    );
  }
  return { width, height };
}

function probeRadianceHdrDimensions(
  bytes: Uint8Array,
  maxDimension: number,
): { readonly width: number; readonly height: number } {
  if (bytes.byteLength < 24) {
    throw new AmbientCgSecurityError("Truncated Radiance HDR file");
  }
  const headerSlice = Buffer.from(bytes.subarray(0, Math.min(bytes.byteLength, 4096))).toString("latin1");
  if (!headerSlice.startsWith("#?RADIANCE") && !headerSlice.startsWith("#?RGBE")) {
    throw new AmbientCgSecurityError("Invalid Radiance HDR magic header");
  }
  const sepMatch = /\r?\n\r?\n/.exec(headerSlice);
  if (!sepMatch) {
    throw new AmbientCgSecurityError("Malformed Radiance HDR header (missing resolution separator)");
  }
  const afterSep = headerSlice.slice(sepMatch.index + sepMatch[0].length);
  const resLine = afterSep.split(/\r?\n/, 1)[0]?.trim() ?? "";
  const match = /^([+-][XY])\s+(\d+)\s+([+-][XY])\s+(\d+)$/.exec(resLine);
  if (!match) {
    throw new AmbientCgSecurityError("Malformed Radiance HDR resolution line");
  }
  const axis1 = match[1]![1];
  const val1 = Number(match[2]);
  const axis2 = match[3]![1];
  const val2 = Number(match[4]);
  if (axis1 === axis2) {
    throw new AmbientCgSecurityError("Invalid Radiance HDR axis declaration");
  }
  const width = axis1 === "X" ? val1 : val2;
  const height = axis1 === "Y" ? val1 : val2;
  if (!Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0) {
    throw new AmbientCgSecurityError("Invalid Radiance HDR dimensions");
  }
  if (width > maxDimension || height > maxDimension) {
    throw new AmbientCgSecurityError(
      `HDR texture dimensions (${width}x${height}) exceed PressMake texture budget (max ${maxDimension}px)`,
    );
  }
  return { width, height };
}

/**
 * Validates texture/HDRI binary format and enforces the maximum texture edge budget.
 */
export function probeAmbientCgTextureBytes(
  filename: string,
  bytes: Uint8Array,
  maxTextureDimension = AMBIENTCG_DEFAULT_MAX_TEXTURE_DIMENSION,
): { readonly width: number; readonly height: number } {
  const ext = path.posix.extname(filename).toLowerCase();
  if (ext === ".exr") {
    return probeOpenExrDimensions(bytes, maxTextureDimension);
  }
  if (ext === ".hdr") {
    return probeRadianceHdrDimensions(bytes, maxTextureDimension);
  }
  try {
    const probed = probeImageBytes(bytes, {
      maxDimension: maxTextureDimension,
      stillOnly: true,
    });
    return { width: probed.width, height: probed.height };
  } catch (err) {
    throw new AmbientCgSecurityError(
      `Texture validation failed for "${path.posix.basename(filename)}": ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

function assertSafeZipEntryPath(rawEntryName: string): { readonly isDirectory: boolean; readonly safePath: string } {
  if (!rawEntryName || rawEntryName.includes("\0") || /[\x00-\x1f]/.test(rawEntryName)) {
    throw new AmbientCgSecurityError("ZIP archive contains forbidden control characters in entry name");
  }
  if (rawEntryName.includes("\\") || rawEntryName.startsWith("/") || /^[A-Za-z]:/.test(rawEntryName)) {
    throw new AmbientCgSecurityError("ZIP archive contains forbidden absolute or backslash path (Zip Slip)");
  }
  const isDirectory = rawEntryName.endsWith("/");
  const trimmed = isDirectory ? rawEntryName.replace(/\/+$/, "") : rawEntryName;
  if (!trimmed) {
    throw new AmbientCgSecurityError("ZIP archive contains empty entry name");
  }
  const segments = trimmed.split("/");
  if (segments.some((seg) => seg === "" || seg === "." || seg === "..")) {
    throw new AmbientCgSecurityError("ZIP archive contains path traversal segment (Zip Slip)");
  }
  let safePath: string;
  try {
    safePath = assertSafeRelativePosixPath(trimmed);
  } catch {
    throw new AmbientCgSecurityError("ZIP archive contains unsafe relative path (Zip Slip)");
  }
  return { isDirectory, safePath };
}

/**
 * Pure TypeScript + `node:zlib` bounded ZIP extractor for ambientCG archives.
 * Enforces Zip Slip rejection, UNIX symlink/special-file rejection, Zip Bomb bounds,
 * CRC-32 verification, `NormalGL` prioritization (`NormalDX` ignored), and texture dimension caps.
 */
export function extractAmbientCgZip(
  zipBuf: Buffer,
  options: ExtractAmbientCgZipOptions = {},
): ExtractedAmbientCgMap[] {
  const maxEntries = Math.max(1, options.maxEntries ?? AMBIENTCG_DEFAULT_MAX_ZIP_ENTRIES);
  const maxTotalExtractedBytes = Math.max(
    1024,
    options.maxTotalExtractedBytes ?? AMBIENTCG_DEFAULT_MAX_TOTAL_EXTRACTED_BYTES,
  );
  const maxSingleEntryBytes = Math.max(
    1024,
    Math.min(maxTotalExtractedBytes, options.maxSingleEntryBytes ?? AMBIENTCG_DEFAULT_MAX_SINGLE_ENTRY_BYTES),
  );
  const maxTextureDimension = Math.max(
    64,
    options.maxTextureDimension ?? AMBIENTCG_DEFAULT_MAX_TEXTURE_DIMENSION,
  );

  if (zipBuf.byteLength < 22) {
    throw new AmbientCgSecurityError("Invalid ZIP archive: shorter than EOCD minimum (22 bytes)");
  }

  const minEocdOffset = Math.max(0, zipBuf.byteLength - 65_557);
  let eocdPos = -1;
  for (let p = zipBuf.byteLength - 22; p >= minEocdOffset; p -= 1) {
    if (zipBuf.readUInt32LE(p) === 0x06054b50) {
      const commentLen = zipBuf.readUInt16LE(p + 20);
      if (p + 22 + commentLen === zipBuf.byteLength) {
        eocdPos = p;
        break;
      }
    }
  }
  if (eocdPos < 0) {
    throw new AmbientCgSecurityError("Invalid ZIP archive: missing End of Central Directory (EOCD)");
  }

  const diskNum = zipBuf.readUInt16LE(eocdPos + 4);
  const cdStartDisk = zipBuf.readUInt16LE(eocdPos + 6);
  const diskEntries = zipBuf.readUInt16LE(eocdPos + 8);
  const totalEntries = zipBuf.readUInt16LE(eocdPos + 10);
  const cdSize = zipBuf.readUInt32LE(eocdPos + 12);
  const cdOffset = zipBuf.readUInt32LE(eocdPos + 16);

  if (diskNum !== 0 || cdStartDisk !== 0 || diskEntries !== totalEntries) {
    throw new AmbientCgSecurityError("Unsupported multi-disk ZIP archive");
  }
  if (totalEntries === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) {
    throw new AmbientCgSecurityError("Unsupported ZIP64 archive");
  }
  if (totalEntries > maxEntries) {
    throw new AmbientCgSecurityError(
      `ZIP archive entry count (${totalEntries}) exceeds safety limit (${maxEntries})`,
    );
  }
  if (cdOffset + cdSize !== eocdPos) {
    throw new AmbientCgSecurityError("Corrupted ZIP Central Directory bounds");
  }

  const extractedByRole = new Map<AmbientCgMapRole, ExtractedAmbientCgMap>();
  const seenNames = new Set<string>();
  const seenBasenames = new Set<string>();
  let cdPos = cdOffset;
  let parsedEntries = 0;
  let totalDeclaredUncompressed = 0;
  let totalActualExtracted = 0;

  while (cdPos < cdOffset + cdSize) {
    if (parsedEntries >= maxEntries) {
      throw new AmbientCgSecurityError(`ZIP archive entry count exceeds safety limit (${maxEntries})`);
    }
    if (cdPos + 46 > cdOffset + cdSize) {
      throw new AmbientCgSecurityError("Truncated ZIP Central Directory entry");
    }
    if (zipBuf.readUInt32LE(cdPos) !== 0x02014b50) {
      throw new AmbientCgSecurityError("Invalid ZIP Central Directory signature");
    }

    const versionMadeByHost = zipBuf.readUInt16LE(cdPos + 4) >> 8;
    const cdFlags = zipBuf.readUInt16LE(cdPos + 8);
    const cdMethod = zipBuf.readUInt16LE(cdPos + 10);
    const cdCrc = zipBuf.readUInt32LE(cdPos + 16);
    const cdCompSize = zipBuf.readUInt32LE(cdPos + 20);
    const cdUncompSize = zipBuf.readUInt32LE(cdPos + 24);
    const cdNameLen = zipBuf.readUInt16LE(cdPos + 28);
    const cdExtraLen = zipBuf.readUInt16LE(cdPos + 30);
    const cdCommentLen = zipBuf.readUInt16LE(cdPos + 32);
    const extAttr = zipBuf.readUInt32LE(cdPos + 38);
    const localOffset = zipBuf.readUInt32LE(cdPos + 42);

    const cdNameStart = cdPos + 46;
    const cdNext = cdNameStart + cdNameLen + cdExtraLen + cdCommentLen;
    if (cdNext > cdOffset + cdSize) {
      throw new AmbientCgSecurityError("Truncated ZIP Central Directory entry fields");
    }
    const rawName = zipBuf.subarray(cdNameStart, cdNameStart + cdNameLen).toString("utf8");

    // 1. Zip Slip & path safety check across ALL entries (including non-extracted entries)
    const { isDirectory, safePath } = assertSafeZipEntryPath(rawName);
    const dedupeKey = safePath.toLowerCase();
    if (seenNames.has(dedupeKey)) {
      throw new AmbientCgSecurityError(`Duplicate ZIP entry "${safePath}"`);
    }
    seenNames.add(dedupeKey);

    // 2. Symlink & special file rejection across ALL entries
    const unixFileType = (extAttr >>> 16) & 0o170000;
    if (unixFileType === 0o120000) {
      throw new AmbientCgSecurityError("ZIP archive contains forbidden symbolic link entry");
    }
    if (
      versionMadeByHost === 3 &&
      unixFileType !== 0 &&
      unixFileType !== 0o100000 &&
      unixFileType !== 0o040000
    ) {
      throw new AmbientCgSecurityError("ZIP archive contains forbidden non-regular file entry");
    }

    // 3. Encryption & flag validation
    if ((cdFlags & 0x0001) !== 0) {
      throw new AmbientCgSecurityError("Encrypted ZIP entries are forbidden");
    }
    if ((cdFlags & ~0x080e) !== 0) {
      throw new AmbientCgSecurityError(`Unsupported ZIP general purpose bit flags 0x${cdFlags.toString(16)}`);
    }
    if (cdMethod !== 0 && cdMethod !== 8) {
      throw new AmbientCgSecurityError(`Unsupported ZIP compression method ${cdMethod}`);
    }

    // 4. Local file header verification
    if (localOffset + 30 > cdOffset) {
      throw new AmbientCgSecurityError("ZIP local file header offset out of bounds");
    }
    if (zipBuf.readUInt32LE(localOffset) !== 0x04034b50) {
      throw new AmbientCgSecurityError("Invalid ZIP Local File Header signature");
    }
    const lhMethod = zipBuf.readUInt16LE(localOffset + 8);
    const lhCrc = zipBuf.readUInt32LE(localOffset + 14);
    const lhCompSize = zipBuf.readUInt32LE(localOffset + 18);
    const lhUncompSize = zipBuf.readUInt32LE(localOffset + 22);
    const lhNameLen = zipBuf.readUInt16LE(localOffset + 26);
    const lhExtraLen = zipBuf.readUInt16LE(localOffset + 28);
    const lhNameStart = localOffset + 30;
    const dataStart = lhNameStart + lhNameLen + lhExtraLen;
    const dataEnd = dataStart + cdCompSize;
    if (dataEnd > cdOffset) {
      throw new AmbientCgSecurityError("Truncated ZIP entry payload");
    }
    const lhName = zipBuf.subarray(lhNameStart, lhNameStart + lhNameLen).toString("utf8");
    const hasDataDescriptor = (cdFlags & 0x0008) !== 0;
    if (
      lhName !== rawName ||
      lhMethod !== cdMethod ||
      (!hasDataDescriptor && (lhCrc !== cdCrc || lhCompSize !== cdCompSize || lhUncompSize !== cdUncompSize))
    ) {
      throw new AmbientCgSecurityError("ZIP Local vs Central Directory header mismatch");
    }

    // 5. Zip Bomb declared uncompressed bounds across ALL entries
    totalDeclaredUncompressed += cdUncompSize;
    if (cdUncompSize > maxSingleEntryBytes || totalDeclaredUncompressed > maxTotalExtractedBytes) {
      throw new AmbientCgSecurityError(
        `ZIP uncompressed size exceeds safety budget (${maxTotalExtractedBytes} bytes)`,
      );
    }

    parsedEntries += 1;
    cdPos = cdNext;

    if (isDirectory) continue;

    // 6. Selective extraction of supported PBR maps & HDRIs (ignores NormalDX, .blend, .usdc, etc.)
    const basename = path.posix.basename(safePath);
    const role = classifyAmbientCgMapFilename(basename);
    if (!role) continue;

    // If an HDRI zip somehow carries both .hdr and .exr, keep the preferred format deterministically
    const existingRole = extractedByRole.get(role);
    if (existingRole) {
      if (role === "environment") {
        const preferredExt = options.preferredHdriFormat === "HDR" ? ".hdr" : ".exr";
        const nextMatches = basename.toLowerCase().endsWith(preferredExt);
        const existingMatches = existingRole.filename.toLowerCase().endsWith(preferredExt);
        if (!nextMatches || existingMatches) continue;
        seenBasenames.delete(existingRole.filename.toLowerCase());
      } else {
        continue;
      }
    }

    const rawCompressed = zipBuf.subarray(dataStart, dataEnd);
    let data: Buffer;
    if (cdMethod === 0) {
      if (cdCompSize !== cdUncompSize) {
        throw new AmbientCgSecurityError("ZIP stored entry size mismatch");
      }
      data = Buffer.from(rawCompressed);
    } else {
      const remainingBudget = Math.max(0, maxTotalExtractedBytes - totalActualExtracted);
      const inflateLimit = Math.min(maxSingleEntryBytes, remainingBudget, Math.max(1, cdUncompSize));
      try {
        data = inflateRawSync(rawCompressed, { maxOutputLength: inflateLimit });
      } catch (err) {
        const code = (err as NodeJS.ErrnoException | null)?.code;
        if (code === "ERR_BUFFER_TOO_LARGE") {
          throw new AmbientCgSecurityError("ZIP entry exceeded uncompressed safety limit (possible Zip Bomb)");
        }
        throw new AmbientCgSecurityError(
          `Failed to inflate ZIP entry "${basename}": ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }

    if (data.byteLength !== cdUncompSize) {
      throw new AmbientCgSecurityError(`ZIP uncompressed length mismatch for "${basename}"`);
    }
    if (computeCrc32(data) !== cdCrc) {
      throw new AmbientCgSecurityError(`ZIP CRC-32 mismatch for "${basename}"`);
    }
    totalActualExtracted += data.byteLength;
    if (totalActualExtracted > maxTotalExtractedBytes) {
      throw new AmbientCgSecurityError("ZIP extracted payload exceeded total safety limit");
    }

    const probed = probeAmbientCgTextureBytes(basename, data, maxTextureDimension);
    const lowerBase = basename.toLowerCase();
    if (seenBasenames.has(lowerBase)) {
      throw new AmbientCgSecurityError(`Duplicate extracted texture filename "${basename}"`);
    }
    seenBasenames.add(lowerBase);

    extractedByRole.set(role, {
      role,
      filename: basename,
      bytes: data,
      sha256: sha256Hex(data),
      width: probed.width,
      height: probed.height,
    });
  }

  if (parsedEntries !== totalEntries) {
    throw new AmbientCgSecurityError("ZIP Central Directory entry count mismatch");
  }

  const orderedRoles: readonly AmbientCgMapRole[] = [
    "color",
    "normalGL",
    "roughness",
    "metalness",
    "ambientOcclusion",
    "displacement",
    "opacity",
    "emission",
    "environment",
  ];
  const results: ExtractedAmbientCgMap[] = [];
  for (const role of orderedRoles) {
    const item = extractedByRole.get(role);
    if (item) results.push(item);
  }
  if (results.length === 0) {
    throw new AmbientCgApiError(
      "ZIP archive contained no supported PBR texture maps (Color/NormalGL/Roughness/etc.) or HDRI files (.exr/.hdr)",
    );
  }
  return results;
}

export function resolveDefaultAmbientCgCacheDir(): string {
  const fromEnv = process.env.PRESSMAKE_AMBIENTCG_CACHE_DIR?.trim();
  if (fromEnv) return path.resolve(fromEnv);
  return path.join(os.homedir(), ".pressmake", "cache", "ambientcg");
}

function selectAmbientCgDownload(
  asset: AmbientCgAssetSummary,
  resolution: AmbientCgResolution,
  requestedFormat?: AmbientCgFormat,
): AmbientCgDownloadOption {
  const candidates = asset.downloads.filter(
    (d) =>
      d.resolution === resolution &&
      !d.attributes.toUpperCase().includes("ANIMATED") &&
      (d.extension === "zip" || d.extension === "exr" || d.extension === "hdr"),
  );
  if (candidates.length === 0) {
    throw new AmbientCgApiError(
      `ambientCG asset "${asset.id}" has no supported ${resolution} download option`,
    );
  }

  if (asset.type === "hdri") {
    if (requestedFormat === "EXR" || requestedFormat === "HDR") {
      const exact = candidates.find(
        (d) => d.format === requestedFormat || d.extension === requestedFormat.toLowerCase(),
      );
      if (exact) return exact;
      // Standard ambientCG v3 HDRI downloads use attributes="1K" / "2K", extension="zip" containing _HDR.exr
      const genericZip = candidates.find((d) => d.extension === "zip");
      if (genericZip) return genericZip;
      throw new AmbientCgApiError(
        `ambientCG HDRI "${asset.id}" has no ${resolution}-${requestedFormat} download option`,
      );
    }
    return (
      candidates.find((d) => d.extension === "zip") ??
      candidates.find((d) => d.format === "EXR") ??
      candidates.find((d) => d.format === "HDR") ??
      candidates[0]!
    );
  }

  if (requestedFormat) {
    const exact = candidates.find(
      (d) => d.format === requestedFormat || d.extension === requestedFormat.toLowerCase(),
    );
    if (!exact) {
      throw new AmbientCgApiError(
        `ambientCG asset "${asset.id}" has no ${resolution}-${requestedFormat} download option`,
      );
    }
    return exact;
  }

  // Default preference: JPG (compact) -> PNG -> EXR -> HDR
  return (
    candidates.find((d) => d.format === "JPG") ??
    candidates.find((d) => d.format === "PNG") ??
    candidates.find((d) => d.format === "EXR") ??
    candidates.find((d) => d.format === "HDR") ??
    candidates[0]!
  );
}

function inferActualFormat(
  assetType: string,
  download: AmbientCgDownloadOption,
  maps: readonly ExtractedAmbientCgMap[],
): AmbientCgFormat {
  const env = maps.find((m) => m.role === "environment");
  if (env) {
    return env.filename.toLowerCase().endsWith(".hdr") ? "HDR" : "EXR";
  }
  const firstImg = maps[0];
  if (firstImg) {
    const ext = path.posix.extname(firstImg.filename).toLowerCase();
    if (ext === ".png") return "PNG";
    if (ext === ".jpg" || ext === ".jpeg") return "JPG";
    if (ext === ".exr") return "EXR";
    if (ext === ".hdr") return "HDR";
  }
  if (download.format === "JPG" || download.format === "PNG" || download.format === "EXR" || download.format === "HDR") {
    return download.format;
  }
  return assetType === "hdri" ? "EXR" : "JPG";
}

function candidateCacheBuckets(
  assetId: string,
  resolution: AmbientCgResolution,
  requestedFormat?: AmbientCgFormat,
): string[] {
  if (requestedFormat) {
    return [`${resolution}-${requestedFormat}`];
  }
  const looksLikeHdri = /hdri/i.test(assetId);
  const formats: readonly AmbientCgFormat[] = looksLikeHdri
    ? ["EXR", "HDR", "JPG", "PNG"]
    : ["JPG", "EXR", "HDR", "PNG"];
  return formats.map((fmt) => `${resolution}-${fmt}`);
}

async function tryLoadVerifiedCacheBucket(
  cacheRoot: string,
  assetId: string,
  bucketName: string,
  opts: {
    readonly resolution: AmbientCgResolution;
    readonly requestedFormat?: AmbientCgFormat;
    readonly maxSingleEntryBytes: number;
    readonly maxTextureDimension: number;
    readonly signal?: AbortSignal;
  },
): Promise<{ readonly manifest: AmbientCgMaterialManifest; readonly maps: ExtractedAmbientCgMap[] } | null> {
  const bucketDir = path.join(cacheRoot, assetId, bucketName);
  const manifestPath = path.join(bucketDir, MATERIAL_MANIFEST_FILENAME);

  try {
    await assertNoSymlinkPath(bucketDir, { leaf: "directory" });
  } catch {
    return null;
  }

  let canonicalRoot: string;
  let canonicalBucket: string;
  try {
    canonicalRoot = await realpath(cacheRoot);
    canonicalBucket = await realpath(bucketDir);
  } catch {
    return null;
  }
  if (isOutsideRoot(path.relative(canonicalRoot, canonicalBucket))) {
    return null;
  }

  let manifestRaw: Buffer;
  try {
    manifestRaw = await readRegularFileBounded(manifestPath, MAX_MANIFEST_FILE_BYTES, opts.signal);
  } catch {
    return null;
  }

  let manifest: AmbientCgMaterialManifest;
  try {
    manifest = AmbientCgMaterialManifestSchema.parse(JSON.parse(manifestRaw.toString("utf8")));
  } catch {
    return null;
  }

  if (manifest.assetId.toLowerCase() !== assetId.toLowerCase() || manifest.resolution !== opts.resolution) {
    return null;
  }
  if (opts.requestedFormat && manifest.format !== opts.requestedFormat) {
    return null;
  }

  const maps: ExtractedAmbientCgMap[] = [];
  for (const [role, filename] of Object.entries(manifest.maps) as Array<[AmbientCgMapRole, string]>) {
    if (!filename) continue;
    const expectedHash = manifest.sha256s[role];
    if (!expectedHash) return null;

    const filePath = path.join(canonicalBucket, filename);
    if (isOutsideRoot(path.relative(canonicalBucket, path.resolve(filePath)))) {
      return null;
    }

    let bytes: Buffer;
    try {
      bytes = await readRegularFileBounded(filePath, opts.maxSingleEntryBytes, opts.signal);
    } catch {
      return null;
    }
    if (sha256Hex(bytes) !== expectedHash) {
      return null;
    }
    let probed: { readonly width: number; readonly height: number };
    try {
      probed = probeAmbientCgTextureBytes(filename, bytes, opts.maxTextureDimension);
    } catch {
      return null;
    }
    maps.push({
      role,
      filename,
      bytes,
      sha256: expectedHash,
      width: probed.width,
      height: probed.height,
    });
  }

  if (maps.length === 0) return null;
  return { manifest, maps };
}

async function writeFileAtomicallyNoFollow(
  destDir: string,
  filename: string,
  bytes: Uint8Array,
  signal?: AbortSignal,
): Promise<void> {
  const destPath = path.join(destDir, filename);
  try {
    const existing = await lstat(destPath);
    if (existing.isSymbolicLink() || existing.isDirectory()) {
      throw new AmbientCgSecurityError(`Refusing to overwrite non-regular cache entry "${filename}"`);
    }
  } catch (err) {
    if (err instanceof AmbientCgSecurityError) throw err;
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
  }

  const tmpPath = path.join(destDir, `.pm-acg-${randomUUID()}.tmp`);
  const flags = fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | O_NOFOLLOW;
  const fh = await open(tmpPath, flags, 0o644);
  try {
    await fh.writeFile(bytes, signal ? { signal } : undefined);
    await fh.sync();
  } catch (err) {
    await fh.close().catch(() => {});
    await unlink(tmpPath).catch(() => {});
    throw err;
  }
  await fh.close();

  try {
    await renameWithWindowsRetry(tmpPath, destPath, signal);
  } catch (err) {
    await unlink(tmpPath).catch(() => {});
    throw err;
  }
}

async function writeVerifiedCacheBucket(
  cacheRoot: string,
  manifest: AmbientCgMaterialManifest,
  maps: readonly ExtractedAmbientCgMap[],
  signal?: AbortSignal,
): Promise<void> {
  assertLocalNonNetworkRoot(cacheRoot);
  await assertNoSymlinkPath(cacheRoot, { leaf: "directory", allowMissing: true });
  await mkdir(cacheRoot, { recursive: true });
  const canonicalRoot = await realpath(cacheRoot);

  const assetDir = path.join(canonicalRoot, manifest.assetId);
  await assertNoSymlinkPath(assetDir, { leaf: "directory", allowMissing: true });
  await mkdir(assetDir, { recursive: true });

  const bucketName = `${manifest.resolution}-${manifest.format}`;
  const bucketDir = path.join(assetDir, bucketName);
  await assertNoSymlinkPath(bucketDir, { leaf: "directory", allowMissing: true });
  await mkdir(bucketDir, { recursive: true });

  const canonicalBucket = await realpath(bucketDir);
  if (isOutsideRoot(path.relative(canonicalRoot, canonicalBucket))) {
    throw new AmbientCgSecurityError("Cache directory escaped cache root");
  }

  // Write map files first, then commit material.json last so cache hits are always complete
  for (const map of maps) {
    signal?.throwIfAborted();
    await writeFileAtomicallyNoFollow(canonicalBucket, map.filename, map.bytes, signal);
  }
  const manifestBytes = Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`, "utf8");
  await writeFileAtomicallyNoFollow(canonicalBucket, MATERIAL_MANIFEST_FILENAME, manifestBytes, signal);
}

async function materializeAmbientCgToWorkspace(params: {
  readonly ops: RestrictedWorkspaceOps;
  readonly manifest: AmbientCgMaterialManifest;
  readonly maps: readonly ExtractedAmbientCgMap[];
  readonly outputDir: string;
  readonly updateManifest: boolean;
  readonly writeCredits: boolean;
  readonly slotPrefix: string;
  readonly maxSingleEntryBytes: number;
  readonly signal?: AbortSignal;
}): Promise<{
  readonly outputDir: string;
  readonly materialJsonPath: string;
  readonly workspaceMaps: Readonly<Partial<Record<AmbientCgMapRole, string>>>;
  readonly manifestUpdated: boolean;
  readonly registeredSlots: readonly AmbientCgRegisteredSlotReceipt[];
  readonly creditsUpdated: boolean;
}> {
  const safeOutputDir = assertSafeAmbientCgOutputDir(params.outputDir);
  const materialJsonPath = assertSafeRelativePosixPath(`${safeOutputDir}/${MATERIAL_MANIFEST_FILENAME}`);
  const workspaceMaps: Partial<Record<AmbientCgMapRole, string>> = {};
  const writePaths: string[] = [materialJsonPath];

  for (const map of params.maps) {
    const rel = assertSafeRelativePosixPath(`${safeOutputDir}/${map.filename}`);
    workspaceMaps[map.role] = rel;
    writePaths.push(rel);
  }
  if (params.updateManifest) writePaths.push(ASSET_MANIFEST_REL_PATH);
  if (params.writeCredits) writePaths.push(CREDITS_REL_PATH);

  const manifestBytes = Buffer.from(`${JSON.stringify(params.manifest, null, 2)}\n`, "utf8");
  const registeredSlots: AmbientCgRegisteredSlotReceipt[] = [];
  let manifestUpdated = false;
  let creditsUpdated = false;

  const runWrites = async (
    fileOps: Pick<RestrictedWorkspaceOps, "readBytes" | "writeBytes" | "deleteFile">,
  ): Promise<void> => {
    for (const map of params.maps) {
      params.signal?.throwIfAborted();
      const targetRel = workspaceMaps[map.role]!;
      await fileOps.writeBytes(targetRel, map.bytes, {
        maxFileBytes: params.maxSingleEntryBytes,
        ...(params.signal ? { signal: params.signal } : {}),
      });
    }
    params.signal?.throwIfAborted();
    await fileOps.writeBytes(materialJsonPath, manifestBytes, {
      maxFileBytes: MAX_MANIFEST_FILE_BYTES,
      ...(params.signal ? { signal: params.signal } : {}),
    });

    if (params.updateManifest) {
      params.signal?.throwIfAborted();
      let prevManifestRaw: Buffer | null = null;
      try {
        prevManifestRaw = await fileOps.readBytes(ASSET_MANIFEST_REL_PATH, {
          maxFileBytes: 4 * 1024 * 1024,
          ...(params.signal ? { signal: params.signal } : {}),
        });
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
      }

      const currentManifest: AssetsManifest = AssetsManifestSchema.parse(
        prevManifestRaw ? JSON.parse(prevManifestRaw.toString("utf8")) : { schemaVersion: 1, slots: [] },
      );
      const nextSlots = [...currentManifest.slots];

      for (const map of params.maps) {
        const adoptedPath = workspaceMaps[map.role]!;
        const slotId = `${params.slotPrefix}-${map.role.toLowerCase()}`;
        const provenance: AssetProvenance = {
          source: "library-cc0",
          license: "CC0-1.0",
          provider: "ambientcg",
          sourceUrl: params.manifest.sourceUrl,
          referenceHash: map.sha256,
        };
        const slotEntry = {
          slotId,
          kind: "background" as const,
          label: `${params.manifest.title} (${map.role}, ${params.manifest.resolution})`,
          adoptedHash: map.sha256,
          adoptedPath,
          expectedWidth: map.width,
          expectedHeight: map.height,
          maxAspectDelta: 0.5,
          provenance,
        };
        const existingIdx = nextSlots.findIndex((s) => s.slotId === slotId);
        if (existingIdx >= 0) {
          nextSlots[existingIdx] = slotEntry;
        } else {
          nextSlots.push(slotEntry);
        }
        registeredSlots.push({
          slotId,
          role: map.role,
          adoptedPath,
          adoptedHash: map.sha256,
        });
      }

      const nextManifest = AssetsManifestSchema.parse({
        schemaVersion: 1,
        slots: nextSlots,
      });
      const nextManifestBytes = Buffer.from(`${JSON.stringify(nextManifest, null, 2)}\n`, "utf8");
      if (!prevManifestRaw || !prevManifestRaw.equals(nextManifestBytes)) {
        await fileOps.writeBytes(ASSET_MANIFEST_REL_PATH, nextManifestBytes, {
          maxFileBytes: 4 * 1024 * 1024,
          expectedBaseHash: prevManifestRaw ? sha256Hex(prevManifestRaw) : null,
          ...(params.signal ? { signal: params.signal } : {}),
        });
        manifestUpdated = true;
      }
    }

    if (params.writeCredits) {
      params.signal?.throwIfAborted();
      let prevCredits: string | null = null;
      try {
        const raw = await fileOps.readBytes(CREDITS_REL_PATH, {
          maxFileBytes: MAX_CREDITS_BYTES,
          ...(params.signal ? { signal: params.signal } : {}),
        });
        prevCredits = raw.toString("utf8");
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
      }
      const nextCredits = upsertCreditsMarkdown(prevCredits, {
        targetPath: materialJsonPath,
        sourceId: `ambientcg:${params.manifest.assetId}`,
        attribution: {
          license: "CC0-1.0",
          author: "ambientCG",
          title: `${params.manifest.title} (${params.manifest.resolution} ${params.manifest.format})`,
          sourceUrl: params.manifest.sourceUrl,
        },
      });
      if (nextCredits !== prevCredits) {
        await fileOps.writeBytes(CREDITS_REL_PATH, Buffer.from(nextCredits, "utf8"), {
          maxFileBytes: MAX_CREDITS_BYTES,
          ...(params.signal ? { signal: params.signal } : {}),
        });
        creditsUpdated = true;
      }
    }
  };

  if (params.ops.withWriteLocks) {
    await params.ops.withWriteLocks(writePaths, runWrites);
  } else {
    await runWrites(params.ops);
  }

  return {
    outputDir: safeOutputDir,
    materialJsonPath,
    workspaceMaps,
    manifestUpdated,
    registeredSlots,
    creditsUpdated,
  };
}

/**
 * Fetches, verifies, caches locally, and optionally materializes a CC0-1.0 ambientCG
 * PBR texture set or HDRI into a PressMake workspace (including `material.json`,
 * `src/assets.manifest.json`, and `CREDITS.md`).
 *
 * - Default resolution `1K` (`1K` or `2K` max; texture edge strictly bounded to `<= 2048px`)
 * - Prioritizes OpenGL normal maps (`NormalGL`) and ignores `NormalDX`
 * - Local cache hit performs 0 network requests once SHA-256 integrity is verified
 */
export async function fetchAmbientCgAsset(
  options: FetchAmbientCgAssetOptions,
): Promise<FetchAmbientCgAssetResult> {
  const parsedInput = FetchPbrMaterialInputSchema.parse({
    assetId: options.assetId,
    ...(options.resolution !== undefined ? { resolution: options.resolution } : {}),
    ...(options.format !== undefined ? { format: options.format } : {}),
    ...(options.outputDir !== undefined ? { outputDir: options.outputDir } : {}),
    ...(options.updateManifest !== undefined ? { updateManifest: options.updateManifest } : {}),
    ...(options.writeCredits !== undefined ? { writeCredits: options.writeCredits } : {}),
    ...(options.slotPrefix !== undefined ? { slotPrefix: options.slotPrefix } : {}),
  });

  const assetId = parsedInput.assetId;
  const resolution: AmbientCgResolution = parsedInput.resolution ?? "1K";
  const requestedFormat = parsedInput.format;
  const maxDownloadBytes = Math.max(
    1024,
    Math.min(AMBIENTCG_MAX_DOWNLOAD_CEILING_BYTES, options.maxDownloadBytes ?? AMBIENTCG_DEFAULT_DOWNLOAD_MAX_BYTES),
  );
  const maxTotalExtractedBytes = Math.max(
    1024,
    Math.min(AMBIENTCG_MAX_DOWNLOAD_CEILING_BYTES, options.maxTotalExtractedBytes ?? AMBIENTCG_DEFAULT_MAX_TOTAL_EXTRACTED_BYTES),
  );
  const maxSingleEntryBytes = Math.min(maxTotalExtractedBytes, AMBIENTCG_DEFAULT_MAX_SINGLE_ENTRY_BYTES);
  const maxZipEntries = Math.max(1, options.maxZipEntries ?? AMBIENTCG_DEFAULT_MAX_ZIP_ENTRIES);
  const maxTextureDimension = Math.max(
    64,
    Math.min(4096, options.maxTextureDimension ?? AMBIENTCG_DEFAULT_MAX_TEXTURE_DIMENSION),
  );

  const cacheRoot = path.resolve(options.cacheDir ?? resolveDefaultAmbientCgCacheDir());
  assertLocalNonNetworkRoot(cacheRoot);

  // Step 1: Check local verified cache first (0 network calls on hit!)
  let manifest: AmbientCgMaterialManifest | null = null;
  let maps: ExtractedAmbientCgMap[] = [];
  let cacheHit = false;

  for (const bucketName of candidateCacheBuckets(assetId, resolution, requestedFormat)) {
    options.signal?.throwIfAborted();
    const cached = await tryLoadVerifiedCacheBucket(cacheRoot, assetId, bucketName, {
      resolution,
      ...(requestedFormat ? { requestedFormat } : {}),
      maxSingleEntryBytes,
      maxTextureDimension,
      ...(options.signal ? { signal: options.signal } : {}),
    });
    if (cached) {
      manifest = cached.manifest;
      maps = cached.maps;
      cacheHit = true;
      break;
    }
  }

  // Step 2: Cache miss -> query v3 API metadata, safely download & extract, verify & cache
  if (!manifest) {
    const searchRes = await searchAmbientCgAssets({
      ids: [assetId],
      limit: 1,
      ...(options.signal ? { signal: options.signal } : {}),
      ...(options.timeoutMs !== undefined ? { timeoutMs: Math.min(options.timeoutMs, AMBIENTCG_DEFAULT_API_TIMEOUT_MS) } : {}),
      ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
      ...(options.dnsLookup ? { dnsLookup: options.dnsLookup } : {}),
    });
    const asset = searchRes.assets.find((item) => item.id.toLowerCase() === assetId.toLowerCase());
    if (!asset) {
      throw new AmbientCgApiError(`ambientCG asset "${assetId}" was not found`);
    }

    const download = selectAmbientCgDownload(asset, resolution, requestedFormat);
    if (download.sizeBytes > maxDownloadBytes) {
      throw new AmbientCgSecurityError(
        `ambientCG download "${asset.id}" (${download.attributes}, ${download.sizeBytes} bytes) exceeds limit (${maxDownloadBytes} bytes)`,
      );
    }

    const downloaded = await fetchAmbientCgBounded(download.url, {
      purpose: "download",
      maxBytes: maxDownloadBytes,
      timeoutMs: options.timeoutMs ?? AMBIENTCG_DEFAULT_DOWNLOAD_TIMEOUT_MS,
      accept: "application/zip, application/octet-stream, */*",
      ...(options.signal ? { signal: options.signal } : {}),
      ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
      ...(options.dnsLookup ? { dnsLookup: options.dnsLookup } : {}),
    });

    if (download.extension === "exr" || download.extension === "hdr") {
      const filename = `${asset.id}_${resolution}.${download.extension}`;
      const probed = probeAmbientCgTextureBytes(filename, downloaded.bytes, maxTextureDimension);
      maps = [
        {
          role: "environment",
          filename,
          bytes: downloaded.bytes,
          sha256: sha256Hex(downloaded.bytes),
          width: probed.width,
          height: probed.height,
        },
      ];
    } else {
      maps = extractAmbientCgZip(downloaded.bytes, {
        maxEntries: maxZipEntries,
        maxTotalExtractedBytes,
        maxSingleEntryBytes,
        maxTextureDimension,
        ...(requestedFormat === "HDR" || requestedFormat === "EXR"
          ? { preferredHdriFormat: requestedFormat }
          : {}),
      });
    }

    const actualFormat = inferActualFormat(asset.type, download, maps);
    const mapRecord: Partial<Record<AmbientCgMapRole, string>> = {};
    const shaRecord: Partial<Record<AmbientCgMapRole, string>> = {};
    const dimRecord: Partial<Record<AmbientCgMapRole, { readonly width: number; readonly height: number }>> = {};
    const bytesRecord: Partial<Record<AmbientCgMapRole, number>> = {};

    for (const item of maps) {
      mapRecord[item.role] = item.filename;
      shaRecord[item.role] = item.sha256;
      dimRecord[item.role] = { width: item.width, height: item.height };
      bytesRecord[item.role] = item.bytes.byteLength;
    }

    manifest = AmbientCgMaterialManifestSchema.parse({
      schemaVersion: 1,
      provider: "ambientcg",
      assetId: asset.id,
      title: asset.title,
      type: asset.type,
      resolution,
      format: actualFormat,
      normalConvention: "OpenGL",
      maps: mapRecord,
      sha256s: shaRecord,
      dimensions: dimRecord,
      bytes: bytesRecord,
      ...(asset.tags.length > 0 ? { tags: [...asset.tags] } : {}),
      license: "CC0-1.0",
      sourceUrl: asset.sourceUrl,
      fetchedAt: new Date().toISOString(),
    });

    await writeVerifiedCacheBucket(cacheRoot, manifest, maps, options.signal);
  }

  // Step 3: Optional safe workspace materialization + src/assets.manifest.json + CREDITS.md
  const workspaceOps =
    options.ops ??
    (options.workspaceDir
      ? createRestrictedWorkspaceOps(options.workspaceDir, { maxFileBytes: maxSingleEntryBytes })
      : undefined);

  let workspaceResult:
    | {
        readonly outputDir: string;
        readonly materialJsonPath: string;
        readonly workspaceMaps: Readonly<Partial<Record<AmbientCgMapRole, string>>>;
        readonly manifestUpdated: boolean;
        readonly registeredSlots: readonly AmbientCgRegisteredSlotReceipt[];
        readonly creditsUpdated: boolean;
      }
    | undefined;

  if (workspaceOps) {
    const defaultOutputDir =
      manifest.type === "hdri"
        ? `assets/hdri/ambientcg/${manifest.assetId}`
        : `assets/textures/ambientcg/${manifest.assetId}`;
    const targetOutputDir = parsedInput.outputDir ?? defaultOutputDir;
    const slotPrefix = parsedInput.slotPrefix ?? `ambientcg-${manifest.assetId.toLowerCase()}`;

    workspaceResult = await materializeAmbientCgToWorkspace({
      ops: workspaceOps,
      manifest,
      maps,
      outputDir: targetOutputDir,
      updateManifest: parsedInput.updateManifest !== false,
      writeCredits: parsedInput.writeCredits !== false,
      slotPrefix,
      maxSingleEntryBytes,
      ...(options.signal ? { signal: options.signal } : {}),
    });
  }

  const dimensions: Partial<Record<AmbientCgMapRole, { readonly width: number; readonly height: number }>> = {};
  const bytesByRole: Partial<Record<AmbientCgMapRole, number>> = {};
  for (const item of maps) {
    dimensions[item.role] = { width: item.width, height: item.height };
    bytesByRole[item.role] = item.bytes.byteLength;
  }

  return {
    assetId: manifest.assetId,
    title: manifest.title,
    type: manifest.type,
    resolution: manifest.resolution,
    format: manifest.format,
    normalConvention: manifest.normalConvention,
    cacheHit,
    license: manifest.license,
    sourceUrl: manifest.sourceUrl,
    maps: manifest.maps,
    sha256s: manifest.sha256s,
    dimensions,
    bytes: bytesByRole,
    manifest,
    ...(workspaceResult
      ? {
          outputDir: workspaceResult.outputDir,
          materialJsonPath: workspaceResult.materialJsonPath,
          workspaceMaps: workspaceResult.workspaceMaps,
          manifestUpdated: workspaceResult.manifestUpdated,
          registeredSlots: workspaceResult.registeredSlots,
          creditsUpdated: workspaceResult.creditsUpdated,
        }
      : {}),
  };
}
