import dns, { type LookupAddress, type LookupAllOptions } from "node:dns";
import type https from "node:https";
import { BlockList, isIP } from "node:net";

export const DOH_TIMEOUT_MS = 4_000;
export const DOH_CACHE_TTL_MS = 60_000;
export const DOH_CACHE_MAX_ENTRIES = 64;
const MAX_DOH_RESPONSE_BYTES = 16 * 1024;
const MAX_DOH_CNAME_HOPS = 8;

const BUILTIN_PROVIDER_API_HOSTS: Readonly<Record<
  "elevenlabs" | "openai" | "google" | "minimax" | "fal" | "openrouter", ReadonlySet<string>
>> = {
  elevenlabs: new Set(["api.elevenlabs.io"]),
  openai: new Set(["api.openai.com"]),
  google: new Set(["generativelanguage.googleapis.com"]),
  minimax: new Set(["api.minimax.io", "api.minimaxi.chat"]),
  fal: new Set(["queue.fal.run", "fal.run", "rest.alpha.fal.ai"]),
  openrouter: new Set(["openrouter.ai"]),
};
const NO_FAKE_IP_HOSTS: ReadonlySet<string> = new Set();

export function builtinProviderApiHosts(
  provider: keyof typeof BUILTIN_PROVIDER_API_HOSTS,
  configuredProviderId?: string,
): ReadonlySet<string> {
  const configured = configuredProviderId?.trim();
  return configured && configured !== provider ? NO_FAKE_IP_HOSTS : BUILTIN_PROVIDER_API_HOSTS[provider];
}

/**
 * Exact built-in HTTPS audio provider API and asset download hosts eligible for
 * TUN Fake-IP split-DNS recovery. Never includes wildcards or custom user hosts.
 */
export const BUILTIN_AUDIO_PROVIDER_HOSTS: ReadonlySet<string> = new Set([
  ...BUILTIN_PROVIDER_API_HOSTS.elevenlabs,
  ...BUILTIN_PROVIDER_API_HOSTS.openai,
  ...BUILTIN_PROVIDER_API_HOSTS.google,
  ...BUILTIN_PROVIDER_API_HOSTS.minimax,
  ...BUILTIN_PROVIDER_API_HOSTS.fal,
  "fal.media",
  "v3.fal.media",
  "v3b.fal.media",
  "storage.googleapis.com",
]);

/**
 * Exact built-in HTTPS image provider API and asset download hosts eligible for
 * TUN Fake-IP split-DNS recovery. Never includes wildcards or custom user hosts.
 */
export const BUILTIN_IMAGE_PROVIDER_HOSTS: ReadonlySet<string> = new Set([
  ...BUILTIN_PROVIDER_API_HOSTS.openai,
  ...BUILTIN_PROVIDER_API_HOSTS.google,
  ...BUILTIN_PROVIDER_API_HOSTS.openrouter,
  "oaidalleapiprodscus.blob.core.windows.net",
  "fal.media",
  "v3.fal.media",
  "v3b.fal.media",
  "storage.googleapis.com",
  "cdn.voxa3d.ai",
  "voxa3d.ai",
]);

/** Union of all built-in HTTPS provider hosts eligible for Fake-IP split-DNS recovery. */
export const BUILTIN_PROVIDER_DNS_HOSTS: ReadonlySet<string> = new Set([
  ...BUILTIN_AUDIO_PROVIDER_HOSTS,
  ...BUILTIN_IMAGE_PROVIDER_HOSTS,
]);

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

/**
 * Standard TUN Fake-IP pools ONLY (Clash/Mihomo/Surge/Sing-box):
 * - RFC 5737 TEST-NET-1: 192.0.2.0/24
 * - RFC 2544 benchmarking: 198.18.0.0/15
 * Loopback, RFC1918 LAN, link-local/cloud metadata, CGNAT, multicast, ULA, and
 * IPv4-mapped IPv6 are NEVER included here and remain unconditionally hard-blocked.
 */
const TUN_FAKE_IP_V4 = new BlockList();
TUN_FAKE_IP_V4.addSubnet("192.0.2.0", 24, "ipv4");
TUN_FAKE_IP_V4.addSubnet("198.18.0.0", 15, "ipv4");

const LOOPBACK_V4 = new BlockList();
LOOPBACK_V4.addSubnet("127.0.0.0", 8, "ipv4");

const LOOPBACK_V6 = new BlockList();
LOOPBACK_V6.addSubnet("::1", 128, "ipv6");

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

const DOH_ENDPOINTS: readonly ((host: string) => string)[] = [
  (host) => `https://cloudflare-dns.com/dns-query?name=${encodeURIComponent(host)}&type=A`,
  (host) => `https://dns.google/resolve?name=${encodeURIComponent(host)}&type=A`,
];

export type ProviderDnsFailureReason = "host_blocked" | "doh_rejected" | "lookup_failed";

/** Raised when DNS resolution or SSRF host validation fails before any socket connects. */
export class ProviderDnsError extends Error {
  readonly preConnect = true;
  readonly reason: ProviderDnsFailureReason;

  constructor(message: string, reason: ProviderDnsFailureReason = "host_blocked") {
    super(message);
    this.name = "ProviderDnsError";
    this.reason = reason;
  }
}

export function normalizeProviderHostname(hostname: string): string {
  return hostname.trim().replace(/^\[|\]$/g, "").toLowerCase().replace(/\.$/, "");
}

export function isPublicIpAddress(address: string, family: number): boolean {
  if (family === 4) {
    return isIP(address) === 4 && !NON_PUBLIC_V4.check(address, "ipv4");
  }
  if (family === 6) {
    return !address.includes("%") && isIP(address) === 6 &&
      GLOBAL_V6.check(address, "ipv6") && !SPECIAL_V6.check(address, "ipv6");
  }
  return false;
}

export function isTunFakeIpAddress(address: string, family: number): boolean {
  return family === 4 && isIP(address) === 4 && TUN_FAKE_IP_V4.check(address, "ipv4");
}

export function isLoopbackIpAddress(address: string, family: number): boolean {
  if (family === 4) {
    return isIP(address) === 4 && LOOPBACK_V4.check(address, "ipv4");
  }
  if (family === 6) {
    return isIP(address) === 6 && LOOPBACK_V6.check(address, "ipv6");
  }
  return false;
}

export function isAllowlistedBuiltinProviderHost(
  hostname: string,
  allowlist: ReadonlySet<string> = BUILTIN_PROVIDER_DNS_HOSTS,
): boolean {
  const normalized = normalizeProviderHostname(hostname);
  return normalized.length > 0 && isIP(normalized) === 0 && allowlist.has(normalized);
}

interface DohCacheEntry {
  readonly addresses: readonly LookupAddress[];
  readonly expiresAt: number;
}

const defaultDohCache = new Map<string, DohCacheEntry>();

export function clearProviderDnsCache(): void {
  defaultDohCache.clear();
}

function readDohCache(
  cache: Map<string, DohCacheEntry>,
  host: string,
  nowMs: number,
): LookupAddress[] | null {
  const entry = cache.get(host);
  if (!entry) return null;
  if (nowMs >= entry.expiresAt) {
    cache.delete(host);
    return null;
  }
  // Refresh LRU recency.
  cache.delete(host);
  cache.set(host, entry);
  return entry.addresses.map((item) => ({ ...item }));
}

function writeDohCache(
  cache: Map<string, DohCacheEntry>,
  host: string,
  addresses: readonly LookupAddress[],
  nowMs: number,
  ttlMs: number,
): void {
  if (!Number.isFinite(ttlMs) || ttlMs <= 0 || addresses.length === 0) return;
  for (const [key, entry] of cache) {
    if (nowMs >= entry.expiresAt) {
      cache.delete(key);
    }
  }
  if (cache.has(host)) {
    cache.delete(host);
  } else {
    while (cache.size >= DOH_CACHE_MAX_ENTRIES) {
      const oldestKey = cache.keys().next().value;
      if (oldestKey === undefined) break;
      cache.delete(oldestKey);
    }
  }
  cache.set(host, {
    addresses: addresses.map((item) => ({ ...item })),
    expiresAt: nowMs + ttlMs,
  });
}

async function readBoundedDohBytes(
  response: Response,
  signal: AbortSignal,
): Promise<Buffer | null> {
  if (signal.aborted || Number(response.headers.get("content-length")) > MAX_DOH_RESPONSE_BYTES) {
    void response.body?.cancel().catch(() => {});
    signal.throwIfAborted();
    return null;
  }
  const reader = response.body?.getReader();
  if (!reader) return null;

  const cancel = () => { void reader.cancel().catch(() => {}); };
  signal.addEventListener("abort", cancel, { once: true });
  const bytes = Buffer.allocUnsafe(MAX_DOH_RESPONSE_BYTES);
  let offset = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      signal.throwIfAborted();
      if (done) return bytes.subarray(0, offset);
      if (offset + value.byteLength > MAX_DOH_RESPONSE_BYTES) {
        cancel();
        return null;
      }
      bytes.set(value, offset);
      offset += value.byteLength;
    }
  } finally {
    signal.removeEventListener("abort", cancel);
    reader.releaseLock();
  }
}

type DohQueryOutcome =
  | { readonly status: "resolved"; readonly addresses: LookupAddress[]; readonly ttlMs: number }
  | { readonly status: "rejected" }
  | { readonly status: "unreachable" };

interface DohAnswerRecord {
  readonly name?: unknown;
  readonly type?: unknown;
  readonly data?: unknown;
  readonly TTL?: unknown;
}

function parseDohName(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const name = value.toLowerCase().replace(/\.$/, "");
  if (name.length > 253 || !name.split(".").every((label) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label))) {
    return undefined;
  }
  return name;
}

function dohRecordTtlMs(ttl: unknown): number {
  return typeof ttl === "number" && Number.isSafeInteger(ttl) && ttl >= 0
    ? Math.min(ttl * 1_000, DOH_CACHE_TTL_MS)
    : ttl === undefined ? DOH_CACHE_TTL_MS : 0;
}

function parseDohResponse(normalizedHost: string, rawText: string): DohQueryOutcome {
  let decoded: unknown;
  try {
    decoded = JSON.parse(rawText);
  } catch {
    return { status: "rejected" };
  }
  if (!decoded || typeof decoded !== "object" || Array.isArray(decoded)) {
    return { status: "rejected" };
  }
  const { Status, TC, Answer = [], Authority = [], Additional = [] } = decoded as Record<string, unknown>;
  if (typeof Status !== "number" || (TC !== undefined && TC !== false) ||
      !Array.isArray(Answer) || !Array.isArray(Authority) || !Array.isArray(Additional)) {
    return { status: "rejected" };
  }

  const aliases = new Map<string, { target: string; ttlMs: number }>();
  const addressRecords = new Map<string, { addresses: Map<string, LookupAddress>; ttlMs: number }>();
  for (const section of [Answer, Authority, Additional]) {
    for (const value of section) {
      if (!value || typeof value !== "object" || Array.isArray(value)) return { status: "rejected" };
      const record = value as DohAnswerRecord;
      if (typeof record.type !== "number" || !Number.isInteger(record.type)) return { status: "rejected" };
      if (record.type !== 1 && record.type !== 28 && record.type !== 5) continue;

      const owner = parseDohName(record.name);
      if (!owner || typeof record.data !== "string") return { status: "rejected" };
      const ttlMs = dohRecordTtlMs(record.TTL);
      if (record.type === 5) {
        const target = parseDohName(record.data);
        if (!target || isIP(target) !== 0) return { status: "rejected" };
        if (section !== Answer) continue;
        const existing = aliases.get(owner);
        if (existing && existing.target !== target) return { status: "rejected" };
        aliases.set(owner, { target, ttlMs: Math.min(existing?.ttlMs ?? ttlMs, ttlMs) });
        continue;
      }

      const address = record.data;
      const family = record.type === 1 ? 4 : 6;
      if (!isPublicIpAddress(address, family)) {
        // Check every A/AAAA record before considering which owner may be used.
        return { status: "rejected" };
      }
      if (section !== Answer) continue;
      let entry = addressRecords.get(owner);
      if (!entry) {
        entry = { addresses: new Map(), ttlMs };
        addressRecords.set(owner, entry);
      }
      entry.addresses.set(address, { address, family });
      entry.ttlMs = Math.min(entry.ttlMs, ttlMs);
    }
  }

  // An authoritative negative or malformed answer cannot enable transport fallback.
  if (Status !== 0) {
    return { status: Status === 2 && Answer.length === 0 ? "unreachable" : "rejected" };
  }

  let owner = normalizedHost;
  let ttlMs = DOH_CACHE_TTL_MS;
  const visited = new Set<string>();
  for (let alias = aliases.get(owner); alias; alias = aliases.get(owner)) {
    if (visited.size >= MAX_DOH_CNAME_HOPS || visited.has(owner) || addressRecords.has(owner)) {
      return { status: "rejected" };
    }
    visited.add(owner);
    ttlMs = Math.min(ttlMs, alias.ttlMs);
    owner = alias.target;
  }
  const endpoint = addressRecords.get(owner);
  if (!endpoint) return { status: "rejected" };
  return {
    status: "resolved",
    addresses: [...endpoint.addresses.values()],
    ttlMs: Math.min(ttlMs, endpoint.ttlMs),
  };
}

async function fetchDohEndpoint(
  url: string,
  hostname: string,
  fetchFn: typeof fetch,
  signal: AbortSignal,
): Promise<DohQueryOutcome> {
  const response = await fetchFn(url, {
    method: "GET",
    headers: { Accept: "application/dns-json" },
    credentials: "omit",
    redirect: "manual",
    signal,
  });
  if (signal.aborted || !response.ok || response.redirected) {
    void response.body?.cancel().catch(() => {});
    signal.throwIfAborted();
    return { status: !response.redirected && response.status >= 500 ? "unreachable" : "rejected" };
  }
  const bytes = await readBoundedDohBytes(response, signal);
  return bytes ? parseDohResponse(hostname, bytes.toString("utf8")) : { status: "rejected" };
}

async function queryBuiltinHostViaDoh(params: {
  normalizedHost: string;
  signal?: AbortSignal;
  dohFetchImpl?: typeof fetch;
  dohTimeoutMs?: number;
  dohCacheTtlMs?: number;
  now?: () => number;
  bypassCache?: boolean;
}): Promise<DohQueryOutcome> {
  const {
    normalizedHost,
    signal,
    dohFetchImpl,
    dohTimeoutMs = DOH_TIMEOUT_MS,
    dohCacheTtlMs = DOH_CACHE_TTL_MS,
    now = () => performance.now(),
    bypassCache = false,
  } = params;

  if (!bypassCache) {
    const cached = readDohCache(defaultDohCache, normalizedHost, now());
    if (cached) {
      return { status: "resolved", addresses: cached, ttlMs: 0 };
    }
  }

  const fetchFn = dohFetchImpl ?? globalThis.fetch;
  const timeoutMs = Number.isFinite(dohTimeoutMs)
    ? Math.min(DOH_TIMEOUT_MS, Math.max(1, Math.trunc(dohTimeoutMs)))
    : DOH_TIMEOUT_MS;
  for (const buildUrl of DOH_ENDPOINTS) {
    signal?.throwIfAborted();
    const timeout = AbortSignal.timeout(timeoutMs);
    const dohSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
    let abort: () => void = () => {};
    const timedOut = new Promise<never>((_resolve, reject) => {
      abort = () => reject(dohSignal.reason);
      dohSignal.addEventListener("abort", abort, { once: true });
    });
    let outcome: DohQueryOutcome;
    try {
      outcome = await Promise.race([
        fetchDohEndpoint(buildUrl(normalizedHost), normalizedHost, fetchFn, dohSignal),
        timedOut,
      ]);
    } catch {
      signal?.throwIfAborted();
      continue;
    } finally {
      dohSignal.removeEventListener("abort", abort);
    }

    signal?.throwIfAborted();
    if (outcome.status === "unreachable") continue;
    if (outcome.status === "resolved" && !bypassCache) {
      writeDohCache(defaultDohCache, normalizedHost, outcome.addresses, now(), Math.min(dohCacheTtlMs, outcome.ttlMs));
    }
    return outcome;
  }

  return { status: "unreachable" };
}

export async function queryPublicDohAddresses(
  hostname: string,
  signal?: AbortSignal,
): Promise<LookupAddress[]> {
  const normalizedHost = normalizeProviderHostname(hostname);
  if (!normalizedHost || isIP(normalizedHost) !== 0) return [];
  const outcome = await queryBuiltinHostViaDoh({
    normalizedHost,
    ...(signal ? { signal } : {}),
  });
  if (outcome.status !== "resolved") return [];
  return outcome.addresses.filter((entry) => isPublicIpAddress(entry.address, entry.family));
}

export type ProviderOsLookupFn = (
  hostname: string,
  options: LookupAllOptions,
  callback: (err: NodeJS.ErrnoException | null, addresses: LookupAddress[]) => void,
) => void;

export interface ProviderDnsOptions {
  readonly dohFetchImpl?: typeof fetch;
  readonly dohTimeoutMs?: number;
  readonly dohCacheTtlMs?: number;
  readonly lookupImpl?: ProviderOsLookupFn;
  readonly now?: () => number;
  readonly bypassCache?: boolean;
}

export interface ResolveProviderHostOptions extends ProviderDnsOptions {
  readonly url: URL;
  readonly hostname?: string;
  readonly loopback: boolean;
  readonly allowedFakeIpHosts?: ReadonlySet<string>;
  readonly signal?: AbortSignal;
  readonly lookupOptions?: LookupAllOptions;
  readonly errorLabel?: string;
}

export interface ResolvedProviderHostResult {
  readonly addresses: LookupAddress[];
  readonly source: "loopback" | "os_public" | "doh_public" | "fake_ip_tls_fallback";
}

function runOsLookupAll(
  hostname: string,
  signal: AbortSignal | undefined,
  lookupImpl: ProviderOsLookupFn,
): Promise<LookupAddress[]> {
  signal?.throwIfAborted();
  return new Promise<LookupAddress[]>((resolve, reject) => {
    let settled = false;
    const onAbort = () => {
      if (settled) return;
      settled = true;
      reject(signal?.reason ?? new DOMException("DNS lookup aborted", "AbortError"));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    try {
      // Socket hints and family selection must not hide DNS answers from validation.
      lookupImpl(hostname, { all: true }, (err, addresses) => {
        signal?.removeEventListener("abort", onAbort);
        if (settled) return;
        settled = true;
        if (err) {
          reject(err);
          return;
        }
        resolve(Array.isArray(addresses) ? addresses : []);
      });
    } catch (err) {
      signal?.removeEventListener("abort", onAbort);
      if (!settled) {
        settled = true;
        reject(err);
      }
    }
  });
}

function filterByRequestedFamily(
  addresses: readonly LookupAddress[],
  family: number | string | undefined,
): LookupAddress[] {
  if (family === 4 || family === "IPv4") {
    return addresses.filter((entry) => entry.family === 4);
  }
  if (family === 6 || family === "IPv6") {
    return addresses.filter((entry) => entry.family === 6);
  }
  return addresses.map((entry) => ({ ...entry }));
}

/**
 * Resolves a provider URL hostname with strict SSRF protection and built-in HTTPS
 * Fake-IP TUN split-DNS recovery:
 * - Step A: OS `dns.lookup(..., { all: true })`
 * - Step B: Reject hard-blocked addresses and use any verified public IPs
 * - Step C: If zero public IPs, verify exact built-in HTTPS allowlist + default port 443 +
 *   100% TUN Fake-IP (`192.0.2.0/24` or `198.18.0.0/15`, zero private/loopback/metadata IPs)
 * - Step D: Query DoH (Cloudflare -> Google, 4s timeout, 60s/64-entry cache) and strictly verify
 *   all returned IPs are public (rejecting tampered/private DoH responses outright)
 * - Step E: Only if DoH is unreachable (never when tampered), allow the verified Fake-IP under
 *   strict HTTPS TLS verification (`rejectUnauthorized: true`, SNI `servername: hostname`).
 */
export async function resolveProviderHostAddresses(
  options: ResolveProviderHostOptions,
): Promise<ResolvedProviderHostResult> {
  const {
    url,
    loopback,
    allowedFakeIpHosts = BUILTIN_PROVIDER_DNS_HOSTS,
    signal,
    lookupOptions = { all: true },
    errorLabel = "Provider host",
    lookupImpl = dns.lookup as unknown as ProviderOsLookupFn,
    dohFetchImpl,
    dohTimeoutMs,
    dohCacheTtlMs,
    now,
    bypassCache,
  } = options;

  const rawHostname = options.hostname ?? url.hostname;
  const normalizedHost = normalizeProviderHostname(rawHostname);
  const urlHost = normalizeProviderHostname(url.hostname);
  const requestedFamily = lookupOptions.family;

  if (normalizedHost !== urlHost) {
    throw new ProviderDnsError(`${errorLabel} did not match the request hostname`);
  }
  const osAddresses = await runOsLookupAll(rawHostname, signal, lookupImpl).catch(() => {
    signal?.throwIfAborted();
    throw new ProviderDnsError(`${errorLabel} lookup failed`, "lookup_failed");
  });

  if (loopback) {
    const allowedLoopback = filterByRequestedFamily(
      osAddresses.filter((entry) => isLoopbackIpAddress(entry.address, entry.family)),
      requestedFamily,
    );
    if (allowedLoopback.length === 0) {
      throw new ProviderDnsError(`${errorLabel} did not resolve to an allowed address`, "host_blocked");
    }
    return { addresses: allowedLoopback, source: "loopback" };
  }

  if (osAddresses.some(({ address, family }) =>
    !isPublicIpAddress(address, family) && !isTunFakeIpAddress(address, family))) {
    throw new ProviderDnsError(`${errorLabel} did not resolve to an allowed address`);
  }

  // Step B: Verified public IPs from OS DNS require no extra lookups.
  const publicOs = osAddresses.filter((entry) => isPublicIpAddress(entry.address, entry.family));
  if (publicOs.length > 0) {
    const filtered = filterByRequestedFamily(publicOs, requestedFamily);
    if (filtered.length === 0) {
      throw new ProviderDnsError(`${errorLabel} did not resolve to an allowed address`, "host_blocked");
    }
    return { addresses: filtered, source: "os_public" };
  }

  // Step C: Strict 3-gate eligibility check for TUN Fake-IP recovery.
  const isStrictHttpsDefaultPort = url.protocol === "https:" && (!url.port || url.port === "443");
  const isExactAllowlistedHost = isAllowlistedBuiltinProviderHost(normalizedHost, allowedFakeIpHosts);
  const allOsAddressesAreFakeIp =
    osAddresses.length > 0 && osAddresses.every((entry) => isTunFakeIpAddress(entry.address, entry.family));

  if (
    !isStrictHttpsDefaultPort ||
    !isExactAllowlistedHost ||
    !allOsAddressesAreFakeIp ||
    requestedFamily === 6 ||
    requestedFamily === "IPv6"
  ) {
    throw new ProviderDnsError(`${errorLabel} did not resolve to an allowed address`, "host_blocked");
  }

  // Step D: Primary DoH recovery with strict public-IP verification.
  const dohOutcome = await queryBuiltinHostViaDoh({
    normalizedHost,
    ...(signal ? { signal } : {}),
    ...(dohFetchImpl ? { dohFetchImpl } : {}),
    ...(dohTimeoutMs !== undefined ? { dohTimeoutMs } : {}),
    ...(dohCacheTtlMs !== undefined ? { dohCacheTtlMs } : {}),
    ...(now ? { now } : {}),
    ...(bypassCache !== undefined ? { bypassCache } : {}),
  });

  if (dohOutcome.status === "resolved") {
    const verifiedDoh = filterByRequestedFamily(
      dohOutcome.addresses.filter((entry) => isPublicIpAddress(entry.address, entry.family)),
      requestedFamily,
    );
    if (verifiedDoh.length === 0) {
      throw new ProviderDnsError(`${errorLabel} did not resolve to an allowed address`, "doh_rejected");
    }
    return { addresses: verifiedDoh, source: "doh_public" };
  }

  if (dohOutcome.status === "rejected") {
    throw new ProviderDnsError(
      `${errorLabel} did not resolve to an allowed address (DoH response failed validation)`,
      "doh_rejected",
    );
  }

  // Step E: DoH unreachable — safe secondary Fake-IP fallback ONLY because all Step C gates passed
  // and the caller enforces strict HTTPS TLS verification (`rejectUnauthorized: true`, SNI `servername`).
  signal?.throwIfAborted();
  const fakeIpFallback = filterByRequestedFamily(osAddresses, requestedFamily);
  if (fakeIpFallback.length === 0) {
    throw new ProviderDnsError(`${errorLabel} did not resolve to an allowed address`, "host_blocked");
  }
  return { addresses: fakeIpFallback, source: "fake_ip_tls_fallback" };
}

/**
 * Builds a Node.js `http`/`https` `lookup` callback enforcing SSRF blocking and
 * built-in HTTPS Fake-IP split-DNS recovery.
 */
export function createGuardedProviderLookup(params: {
  readonly url: URL;
  readonly loopback: boolean;
  readonly allowedFakeIpHosts: ReadonlySet<string>;
  readonly signal?: AbortSignal;
  readonly errorLabel: string;
  readonly dnsOptions?: ProviderDnsOptions;
}): NonNullable<https.RequestOptions["lookup"]> {
  const { url, loopback, allowedFakeIpHosts, signal, errorLabel, dnsOptions } = params;
  return (hostname, options, callback) => {
    const normalizedOpts: LookupAllOptions =
      typeof options === "number"
        ? { family: options, all: true }
        : { ...options, all: true };
    const wantAll = typeof options === "object" && options !== null && options.all === true;
    const fail = (error: NodeJS.ErrnoException) => {
      if (wantAll) callback(error, []);
      else callback(error, "", 0);
    };

    void resolveProviderHostAddresses({
      url,
      hostname,
      loopback,
      allowedFakeIpHosts,
      ...(signal ? { signal } : {}),
      lookupOptions: normalizedOpts,
      errorLabel,
      ...dnsOptions,
    }).then(
      (result) => {
        if (wantAll) {
          callback(null, result.addresses);
        } else {
          const { address, family } = result.addresses[0]!;
          callback(null, address, family);
        }
      },
      (err: unknown) => {
        fail(err instanceof Error ? err : new ProviderDnsError(`${errorLabel} lookup failed`, "lookup_failed"));
      },
    );
  };
}
