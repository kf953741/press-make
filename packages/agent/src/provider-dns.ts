import dns, { type LookupAddress, type LookupAllOptions } from "node:dns";
import type https from "node:https";
import { BlockList, isIP } from "node:net";

export const DOH_TIMEOUT_MS = 4_000;
export const DOH_CACHE_TTL_MS = 60_000;
export const DOH_CACHE_MAX_ENTRIES = 64;
const MAX_DOH_RESPONSE_BYTES = 16 * 1024;
const MAX_DOH_CNAME_HOPS = 8;
const MAX_DOH_CNAME_NAMES = 64;

/**
 * Exact built-in HTTPS audio provider API and asset download hosts eligible for
 * TUN Fake-IP split-DNS recovery. Never includes wildcards or custom user hosts.
 */
export const BUILTIN_AUDIO_PROVIDER_HOSTS: ReadonlySet<string> = new Set([
  "api.elevenlabs.io",
  "api.openai.com",
  "generativelanguage.googleapis.com",
  "api.minimax.io",
  "api.minimaxi.chat",
  "queue.fal.run",
  "fal.run",
  "rest.alpha.fal.ai",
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
  "api.openai.com",
  "generativelanguage.googleapis.com",
  "openrouter.ai",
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
    return isIP(address) === 6 && GLOBAL_V6.check(address, "ipv6") && !SPECIAL_V6.check(address, "ipv6");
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
  if (ttlMs <= 0 || addresses.length === 0) return;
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

function combineAbortSignal(signal: AbortSignal | undefined, timeoutMs: number): AbortSignal {
  const timeoutSignal = AbortSignal.timeout(Math.max(1, Math.trunc(timeoutMs)));
  return signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;
}

async function readBoundedDohBytes(
  response: Response,
  maxBytes: number,
  signal?: AbortSignal,
): Promise<Buffer | null> {
  signal?.throwIfAborted();
  const lenHeader = response.headers.get("content-length");
  if (lenHeader) {
    const parsed = Number.parseInt(lenHeader, 10);
    if (Number.isFinite(parsed) && parsed > maxBytes) {
      await response.body?.cancel().catch(() => {});
      return null;
    }
  }
  if (response.body && typeof response.body.getReader === "function") {
    const reader = response.body.getReader();
    const onAbort = () => {
      void reader.cancel().catch(() => {});
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    const chunks: Buffer[] = [];
    let total = 0;
    try {
      while (true) {
        signal?.throwIfAborted();
        const { done, value } = await reader.read();
        signal?.throwIfAborted();
        if (done) break;
        if (!value || value.byteLength === 0) continue;
        total += value.byteLength;
        if (total > maxBytes) {
          await reader.cancel().catch(() => {});
          return null;
        }
        chunks.push(Buffer.from(value.buffer, value.byteOffset, value.byteLength));
      }
    } finally {
      signal?.removeEventListener("abort", onAbort);
      reader.releaseLock();
    }
    return Buffer.concat(chunks, total);
  }
  const arr = await response.arrayBuffer();
  signal?.throwIfAborted();
  if (arr.byteLength > maxBytes) return null;
  return Buffer.from(arr);
}

type DohQueryOutcome =
  | { readonly status: "resolved"; readonly addresses: LookupAddress[] }
  | { readonly status: "rejected" }
  | { readonly status: "unreachable" };

interface DohAnswerRecord {
  readonly name?: unknown;
  readonly type?: unknown;
  readonly data?: unknown;
}

function parseDohResponse(normalizedHost: string, rawText: string): DohQueryOutcome {
  let payload: { Status?: unknown; Answer?: unknown };
  try {
    payload = JSON.parse(rawText) as { Status?: unknown; Answer?: unknown };
  } catch {
    return { status: "unreachable" };
  }
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    return { status: "unreachable" };
  }
  if (typeof payload.Status === "number" && payload.Status !== 0) {
    return { status: "unreachable" };
  }
  if (!Array.isArray(payload.Answer)) {
    return { status: "unreachable" };
  }

  const answers = payload.Answer as DohAnswerRecord[];
  const validNames = new Set<string>([normalizedHost]);
  for (let hop = 0; hop < MAX_DOH_CNAME_HOPS; hop++) {
    let grew = false;
    for (const answer of answers) {
      if (
        answer &&
        answer.type === 5 &&
        typeof answer.name === "string" &&
        typeof answer.data === "string"
      ) {
        const owner = normalizeProviderHostname(answer.name);
        const target = normalizeProviderHostname(answer.data);
        if (owner && target && validNames.has(owner) && !validNames.has(target)) {
          validNames.add(target);
          grew = true;
          if (validNames.size >= MAX_DOH_CNAME_NAMES) break;
        }
      }
    }
    if (!grew || validNames.size >= MAX_DOH_CNAME_NAMES) break;
  }

  const seen = new Set<string>();
  const resolved: LookupAddress[] = [];
  for (const answer of answers) {
    if (!answer || typeof answer.name !== "string" || typeof answer.data !== "string") continue;
    const owner = normalizeProviderHostname(answer.name);
    if (!validNames.has(owner)) continue;

    if (answer.type === 1) {
      const ip = answer.data.trim();
      if (!isPublicIpAddress(ip, 4)) {
        // Reject any private, loopback, metadata, or Fake-IP returned by a tampered DoH responder.
        return { status: "rejected" };
      }
      if (!seen.has(ip)) {
        seen.add(ip);
        resolved.push({ address: ip, family: 4 });
      }
    } else if (answer.type === 28) {
      const ip = answer.data.trim();
      if (!isPublicIpAddress(ip, 6)) {
        return { status: "rejected" };
      }
    }
  }

  if (resolved.length === 0) {
    return { status: "unreachable" };
  }
  return { status: "resolved", addresses: resolved };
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
    now = Date.now,
    bypassCache = false,
  } = params;

  if (!bypassCache) {
    const cached = readDohCache(defaultDohCache, normalizedHost, now());
    if (cached && cached.length > 0 && cached.every((entry) => isPublicIpAddress(entry.address, entry.family))) {
      return { status: "resolved", addresses: cached };
    }
  }

  const fetchFn = dohFetchImpl ?? globalThis.fetch;
  for (const buildUrl of DOH_ENDPOINTS) {
    signal?.throwIfAborted();
    const endpointUrl = buildUrl(normalizedHost);
    const dohSignal = combineAbortSignal(signal, dohTimeoutMs);
    let response: Response;
    try {
      response = await fetchFn(endpointUrl, {
        method: "GET",
        headers: { Accept: "application/dns-json" },
        redirect: "error",
        signal: dohSignal,
      });
    } catch (err) {
      if (signal?.aborted) throw signal.reason ?? err;
      continue;
    }

    if (!response.ok || response.redirected) {
      await response.body?.cancel().catch(() => {});
      continue;
    }

    let bytes: Buffer | null;
    try {
      bytes = await readBoundedDohBytes(response, MAX_DOH_RESPONSE_BYTES, dohSignal);
    } catch (err) {
      if (signal?.aborted) throw signal.reason ?? err;
      continue;
    }
    if (!bytes) continue;

    const outcome = parseDohResponse(normalizedHost, bytes.toString("utf8"));
    if (outcome.status === "rejected") {
      // Fail closed immediately on detected DNS tampering (private/Fake-IP DoH answer).
      return outcome;
    }
    if (outcome.status === "resolved") {
      if (!bypassCache) {
        writeDohCache(defaultDohCache, normalizedHost, outcome.addresses, now(), dohCacheTtlMs);
      }
      return outcome;
    }
  }

  return { status: "unreachable" };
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
  lookupOptions: LookupAllOptions,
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
      lookupImpl(hostname, { ...lookupOptions, all: true }, (err, addresses) => {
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
 * - Step B: Use verified public IPs immediately (0ms overhead on normal networks)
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

  const osAddresses = await runOsLookupAll(rawHostname, lookupOptions, signal, lookupImpl);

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

  // Step B: Verified public IPs from OS DNS (zero overhead on normal networks).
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
  const isExactAllowlistedHost =
    normalizedHost === urlHost && isAllowlistedBuiltinProviderHost(normalizedHost, allowedFakeIpHosts);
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
      `${errorLabel} did not resolve to an allowed address (DoH returned a disallowed IP)`,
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
        const first = result.addresses[0];
        if (!first) {
          callback(
            new ProviderDnsError(`${errorLabel} did not resolve to an allowed address`, "host_blocked"),
            "",
            0,
          );
          return;
        }
        if (wantAll) {
          callback(null, result.addresses);
        } else {
          callback(null, first.address, first.family);
        }
      },
      (err: unknown) => {
        const error = err instanceof Error ? err : new Error(String(err));
        callback(error as NodeJS.ErrnoException, "", 0);
      },
    );
  };
}
