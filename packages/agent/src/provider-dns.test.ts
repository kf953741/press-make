import dns, { type LookupAddress, type LookupAllOptions } from "node:dns";
import { EventEmitter } from "node:events";
import type { ClientRequest, IncomingMessage } from "node:http";
import https from "node:https";
import { Readable } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  AudioNetworkPreConnectError,
  isAudioPreConnectError,
  requestAudioHttp,
} from "./audio-network.js";
import {
  BUILTIN_AUDIO_PROVIDER_HOSTS,
  BUILTIN_IMAGE_PROVIDER_HOSTS,
  DOH_CACHE_MAX_ENTRIES,
  ProviderDnsError,
  clearProviderDnsCache,
  isAllowlistedBuiltinProviderHost,
  isLoopbackIpAddress,
  isPublicIpAddress,
  isTunFakeIpAddress,
  resolveProviderHostAddresses,
  type ProviderOsLookupFn,
} from "./provider-dns.js";

function makeLookupMock(
  resolver: (hostname: string) => LookupAddress[] | Error,
): ProviderOsLookupFn {
  return (hostname, _options, callback) => {
    const out = resolver(hostname);
    if (out instanceof Error) {
      callback(out as NodeJS.ErrnoException, []);
    } else {
      callback(null, out);
    }
  };
}

function makeDohJsonResponse(
  answers: Array<{ name: string; type: number; data: string; TTL?: number }>,
  status = 0,
): Response {
  return new Response(JSON.stringify({ Status: status, Answer: answers }), {
    status: 200,
    headers: { "content-type": "application/dns-json" },
  });
}

afterEach(() => {
  clearProviderDnsCache();
  vi.restoreAllMocks();
});

describe("Shared Built-In Provider Fake-IP Split-DNS Resolver (provider-dns.ts)", () => {
  it("classifies public IPs, TUN Fake-IP pools, loopback, and hard-blocked private/special ranges accurately", () => {
    // Public IPv4 & IPv6
    expect(isPublicIpAddress("34.8.184.191", 4)).toBe(true);
    expect(isPublicIpAddress("104.18.6.192", 4)).toBe(true);
    expect(isPublicIpAddress("198.20.0.1", 4)).toBe(true);
    expect(isPublicIpAddress("2606:4700::1", 6)).toBe(true);

    // TUN Fake-IP pools ONLY: 192.0.2.0/24 and 198.18.0.0/15
    for (const fakeIp of ["192.0.2.1", "192.0.2.253", "198.18.0.1", "198.18.0.15", "198.19.255.254"]) {
      expect(isPublicIpAddress(fakeIp, 4)).toBe(false);
      expect(isTunFakeIpAddress(fakeIp, 4)).toBe(true);
    }

    // Hard-blocked non-public IPv4 ranges must NEVER be classified as public OR TUN Fake-IP
    for (const blockedV4 of [
      "0.0.0.0",
      "0.1.2.3",
      "10.0.0.1",
      "100.64.0.1",
      "127.0.0.1",
      "127.255.255.254",
      "169.254.169.254",
      "172.16.0.1",
      "172.31.255.254",
      "192.0.0.1",
      "192.168.1.5",
      "198.51.100.1",
      "203.0.113.1",
      "224.0.0.1",
      "240.0.0.1",
    ]) {
      expect(isPublicIpAddress(blockedV4, 4)).toBe(false);
      expect(isTunFakeIpAddress(blockedV4, 4)).toBe(false);
    }

    // Hard-blocked IPv6 & IPv4-mapped IPv6 ranges
    for (const blockedV6 of [
      "::",
      "::1",
      "fc00::1",
      "fd12:3456::1",
      "fe80::1",
      "ff02::1",
      "2001:db8::1",
      "::ffff:127.0.0.1",
      "::ffff:169.254.169.254",
      "::ffff:192.0.2.253",
      "::ffff:198.18.0.15",
    ]) {
      expect(isPublicIpAddress(blockedV6, 6)).toBe(false);
      expect(isTunFakeIpAddress(blockedV6, 6)).toBe(false);
      expect(isTunFakeIpAddress(blockedV6, 4)).toBe(false);
    }

    expect(isLoopbackIpAddress("127.0.0.1", 4)).toBe(true);
    expect(isLoopbackIpAddress("::1", 6)).toBe(true);
    expect(isLoopbackIpAddress("0:0:0:0:0:0:0:1", 6)).toBe(true);
    expect(isLoopbackIpAddress("192.0.2.1", 4)).toBe(false);

    // Exact allowlist matching (case-insensitive, trailing dot stripped, NO subdomain/suffix wildcards)
    expect(isAllowlistedBuiltinProviderHost("API.ELEVENLABS.IO.", BUILTIN_AUDIO_PROVIDER_HOSTS)).toBe(true);
    expect(isAllowlistedBuiltinProviderHost("api.openai.com", BUILTIN_IMAGE_PROVIDER_HOSTS)).toBe(true);
    expect(isAllowlistedBuiltinProviderHost("generativelanguage.googleapis.com", BUILTIN_IMAGE_PROVIDER_HOSTS)).toBe(true);
    expect(isAllowlistedBuiltinProviderHost("sub.api.elevenlabs.io", BUILTIN_AUDIO_PROVIDER_HOSTS)).toBe(false);
    expect(isAllowlistedBuiltinProviderHost("api.elevenlabs.io.evil.com", BUILTIN_AUDIO_PROVIDER_HOSTS)).toBe(false);
    expect(isAllowlistedBuiltinProviderHost("192.0.2.253", BUILTIN_AUDIO_PROVIDER_HOSTS)).toBe(false);
  });

  it("Test 1: recovers built-in api.elevenlabs.io on 192.0.2.253 and 198.18.0.15 via DoH (including CNAME chain & Google fallback)", async () => {
    for (const fakeIp of ["192.0.2.253", "198.18.0.15"]) {
      clearProviderDnsCache();
      const dohCalls: Array<{ url: string; accept: string | null; redirect: RequestInit["redirect"] }> = [];
      const dohFetchImpl = vi.fn<typeof fetch>(async (input, init) => {
        dohCalls.push({
          url: String(input),
          accept: new Headers(init?.headers).get("accept"),
          redirect: init?.redirect,
        });
        return makeDohJsonResponse([
          { name: "api.elevenlabs.io.", type: 5, data: "api.elevenlabs.io.cdn.cloudflare.net." },
          { name: "api.elevenlabs.io.cdn.cloudflare.net.", type: 1, data: "34.8.184.191" },
        ]);
      });

      const resolved = await resolveProviderHostAddresses({
        url: new URL("https://api.elevenlabs.io/v1/sound-generation"),
        loopback: false,
        allowedFakeIpHosts: BUILTIN_AUDIO_PROVIDER_HOSTS,
        lookupImpl: makeLookupMock(() => [{ address: fakeIp, family: 4 }]),
        dohFetchImpl,
      });

      expect(resolved).toEqual({
        addresses: [{ address: "34.8.184.191", family: 4 }],
        source: "doh_public",
      });
      expect(dohCalls).toEqual([
        {
          url: "https://cloudflare-dns.com/dns-query?name=api.elevenlabs.io&type=A",
          accept: "application/dns-json",
          redirect: "error",
        },
      ]);
    }

    // Cloudflare failure falls back cleanly to Google DoH
    clearProviderDnsCache();
    const seenUrls: string[] = [];
    const fallbackDoh = vi.fn<typeof fetch>(async (input) => {
      const url = String(input);
      seenUrls.push(url);
      if (url.startsWith("https://cloudflare-dns.com/")) {
        throw new Error("Cloudflare DoH unreachable");
      }
      return makeDohJsonResponse([{ name: "api.elevenlabs.io.", type: 1, data: "34.8.184.191" }]);
    });

    const viaGoogle = await resolveProviderHostAddresses({
      url: new URL("https://api.elevenlabs.io/v1/music"),
      loopback: false,
      allowedFakeIpHosts: BUILTIN_AUDIO_PROVIDER_HOSTS,
      lookupImpl: makeLookupMock(() => [{ address: "192.0.2.253", family: 4 }]),
      dohFetchImpl: fallbackDoh,
    });
    expect(viaGoogle).toEqual({
      addresses: [{ address: "34.8.184.191", family: 4 }],
      source: "doh_public",
    });
    expect(seenUrls).toEqual([
      "https://cloudflare-dns.com/dns-query?name=api.elevenlabs.io&type=A",
      "https://dns.google/resolve?name=api.elevenlabs.io&type=A",
    ]);
  });

  it("Test 1b: pins DoH-recovered public IP on requestAudioHttp with strict HTTPS TLS verification & SNI", async () => {
    const dohFetchImpl = vi.fn<typeof fetch>(async () =>
      makeDohJsonResponse([{ name: "api.elevenlabs.io.", type: 1, data: "34.8.184.191" }]),
    );
    const lookupImpl = makeLookupMock(() => [{ address: "192.0.2.253", family: 4 }]);
    let pinnedAddresses: LookupAddress[] | undefined;
    let capturedOptions: https.RequestOptions | undefined;

    vi.spyOn(https, "request").mockImplementation(((
      url: URL,
      options: https.RequestOptions,
      onResponse: (incoming: IncomingMessage) => void,
    ) => {
      capturedOptions = options;
      const req = Object.assign(new EventEmitter(), { end: vi.fn() });
      queueMicrotask(() => {
        options.lookup!(url.hostname, { all: true }, (err, addresses) => {
          if (err) {
            req.emit("error", err);
            return;
          }
          pinnedAddresses = addresses as LookupAddress[];
          const incoming = Object.assign(Readable.from([Buffer.from("ok")]), {
            statusCode: 200,
            headers: { "content-type": "audio/mpeg" },
          });
          onResponse(incoming as unknown as IncomingMessage);
        });
      });
      return req as unknown as ClientRequest;
    }) as typeof https.request);

    const ac = new AbortController();
    const res = await requestAudioHttp(
      new URL("https://api.elevenlabs.io/v1/sound-generation"),
      { method: "POST", signal: ac.signal, body: "{}" },
      undefined,
      undefined,
      { lookupImpl, dohFetchImpl },
    );

    expect(res.status).toBe(200);
    expect(pinnedAddresses).toEqual([{ address: "34.8.184.191", family: 4 }]);
    expect(capturedOptions?.rejectUnauthorized).toBe(true);
    expect(capturedOptions?.servername).toBe("api.elevenlabs.io");
    expect(dohFetchImpl).toHaveBeenCalledTimes(1);
  });

  it("Test 2: recovers built-in api.openai.com and generativelanguage.googleapis.com Fake-IPs via DoH and caches for 60s (bounded to 64 entries)", async () => {
    let clock = 1_000_000;
    const dohFetchImpl = vi.fn<typeof fetch>(async (input) => {
      const host = new URL(String(input)).searchParams.get("name") ?? "";
      const ip = host === "api.openai.com" ? "104.18.6.192" : "142.250.190.42";
      return makeDohJsonResponse([{ name: `${host}.`, type: 1, data: ip }]);
    });

    for (const [host, fakeIp, expectedIp] of [
      ["api.openai.com", "192.0.2.4", "104.18.6.192"],
      ["generativelanguage.googleapis.com", "192.0.2.96", "142.250.190.42"],
    ] as const) {
      const first = await resolveProviderHostAddresses({
        url: new URL(`https://${host}/v1/files/img.png`),
        loopback: false,
        allowedFakeIpHosts: BUILTIN_IMAGE_PROVIDER_HOSTS,
        lookupImpl: makeLookupMock(() => [{ address: fakeIp, family: 4 }]),
        dohFetchImpl,
        now: () => clock,
      });
      expect(first).toEqual({ addresses: [{ address: expectedIp, family: 4 }], source: "doh_public" });
    }
    expect(dohFetchImpl).toHaveBeenCalledTimes(2);

    // Within 60s TTL -> cache hit (0 extra DoH calls)
    clock += 30_000;
    const cached = await resolveProviderHostAddresses({
      url: new URL("https://api.openai.com/v1/files/img.png"),
      loopback: false,
      allowedFakeIpHosts: BUILTIN_IMAGE_PROVIDER_HOSTS,
      lookupImpl: makeLookupMock(() => [{ address: "192.0.2.4", family: 4 }]),
      dohFetchImpl,
      now: () => clock,
    });
    expect(cached).toEqual({ addresses: [{ address: "104.18.6.192", family: 4 }], source: "doh_public" });
    expect(dohFetchImpl).toHaveBeenCalledTimes(2);

    // Past 60s TTL -> refreshes via DoH
    clock += 31_000;
    await resolveProviderHostAddresses({
      url: new URL("https://api.openai.com/v1/files/img.png"),
      loopback: false,
      allowedFakeIpHosts: BUILTIN_IMAGE_PROVIDER_HOSTS,
      lookupImpl: makeLookupMock(() => [{ address: "192.0.2.4", family: 4 }]),
      dohFetchImpl,
      now: () => clock,
    });
    expect(dohFetchImpl).toHaveBeenCalledTimes(3);

    // Cache eviction bound: filling 65 distinct hosts evicts the oldest entry (host-0)
    clearProviderDnsCache();
    const syntheticHosts = new Set(Array.from({ length: DOH_CACHE_MAX_ENTRIES + 1 }, (_, i) => `host-${i}.test`));
    const boundDoh = vi.fn<typeof fetch>(async (input) => {
      const host = new URL(String(input)).searchParams.get("name") ?? "";
      return makeDohJsonResponse([{ name: host, type: 1, data: "93.184.216.34" }]);
    });
    for (const host of syntheticHosts) {
      await resolveProviderHostAddresses({
        url: new URL(`https://${host}/a`),
        loopback: false,
        allowedFakeIpHosts: syntheticHosts,
        lookupImpl: makeLookupMock(() => [{ address: "192.0.2.10", family: 4 }]),
        dohFetchImpl: boundDoh,
        now: () => clock,
      });
    }
    expect(boundDoh).toHaveBeenCalledTimes(DOH_CACHE_MAX_ENTRIES + 1);
    // Re-querying host-0 must miss cache because it was evicted at capacity 64
    await resolveProviderHostAddresses({
      url: new URL("https://host-0.test/a"),
      loopback: false,
      allowedFakeIpHosts: syntheticHosts,
      lookupImpl: makeLookupMock(() => [{ address: "192.0.2.10", family: 4 }]),
      dohFetchImpl: boundDoh,
      now: () => clock,
    });
    expect(boundDoh).toHaveBeenCalledTimes(DOH_CACHE_MAX_ENTRIES + 2);
  });

  it("Test 3: allows Fake-IP fallback ONLY when DoH is unreachable on exact built-in HTTPS host, and HARD BLOCKS non-HTTPS / custom port", async () => {
    const unreachableDoh = vi.fn<typeof fetch>(async () => {
      throw new Error("ECONNREFUSED DoH offline");
    });

    // Built-in HTTPS host resolving exclusively to 192.0.2.253 -> succeeds with fake_ip_tls_fallback
    const fallback = await resolveProviderHostAddresses({
      url: new URL("https://api.elevenlabs.io/v1/sound-generation"),
      loopback: false,
      allowedFakeIpHosts: BUILTIN_AUDIO_PROVIDER_HOSTS,
      lookupImpl: makeLookupMock(() => [{ address: "192.0.2.253", family: 4 }]),
      dohFetchImpl: unreachableDoh,
    });
    expect(fallback).toEqual({
      addresses: [{ address: "192.0.2.253", family: 4 }],
      source: "fake_ip_tls_fallback",
    });

    // Non-HTTPS http://api.elevenlabs.io -> HARD BLOCKED (both directly in resolver and in requestAudioHttp)
    const noDoh = vi.fn<typeof fetch>();
    await expect(
      resolveProviderHostAddresses({
        url: new URL("http://api.elevenlabs.io/v1/sound-generation"),
        loopback: false,
        allowedFakeIpHosts: BUILTIN_AUDIO_PROVIDER_HOSTS,
        lookupImpl: makeLookupMock(() => [{ address: "192.0.2.253", family: 4 }]),
        dohFetchImpl: noDoh,
      }),
    ).rejects.toBeInstanceOf(ProviderDnsError);
    expect(noDoh).not.toHaveBeenCalled();

    await expect(
      requestAudioHttp(
        new URL("http://api.elevenlabs.io/v1/sound-generation"),
        { method: "POST", signal: new AbortController().signal, body: "{}" },
        undefined,
      ),
    ).rejects.toSatisfy((err: unknown) => {
      expect(err).toBeInstanceOf(AudioNetworkPreConnectError);
      expect(isAudioPreConnectError(err)).toBe(true);
      expect((err as Error).message).toMatch(/public HTTPS/i);
      return true;
    });

    // Non-standard HTTPS port on built-in host -> HARD BLOCKED from Fake-IP recovery
    await expect(
      resolveProviderHostAddresses({
        url: new URL("https://api.elevenlabs.io:8443/v1/sound-generation"),
        loopback: false,
        allowedFakeIpHosts: BUILTIN_AUDIO_PROVIDER_HOSTS,
        lookupImpl: makeLookupMock(() => [{ address: "192.0.2.253", family: 4 }]),
        dohFetchImpl: noDoh,
      }),
    ).rejects.toBeInstanceOf(ProviderDnsError);
    expect(noDoh).not.toHaveBeenCalled();
  });

  it("Test 4: HARD BLOCKS arbitrary/custom/lookalike hosts resolving to Fake-IP (192.0.2.253 or 198.18.0.1) without calling DoH", async () => {
    const dohFetchImpl = vi.fn<typeof fetch>();
    for (const host of [
      "evil.example.com",
      "custom-proxy.internal",
      "api.elevenlabs.io.evil.com",
      "sub.api.elevenlabs.io",
      "fake-api.openai.com",
    ]) {
      for (const fakeIp of ["192.0.2.253", "198.18.0.1"]) {
        await expect(
          resolveProviderHostAddresses({
            url: new URL(`https://${host}/v1/audio`),
            loopback: false,
            allowedFakeIpHosts: BUILTIN_AUDIO_PROVIDER_HOSTS,
            lookupImpl: makeLookupMock(() => [{ address: fakeIp, family: 4 }]),
            dohFetchImpl,
          }),
        ).rejects.toSatisfy((err: unknown) => {
          expect(err).toBeInstanceOf(ProviderDnsError);
          expect((err as ProviderDnsError).preConnect).toBe(true);
          expect((err as ProviderDnsError).reason).toBe("host_blocked");
          return true;
        });
      }
    }
    expect(dohFetchImpl).not.toHaveBeenCalled();
  });

  it("Test 5: HARD BLOCKS built-in hosts resolving to loopback, metadata, LAN, CGNAT, ULA, IPv4-mapped IPv6, or mixed Fake-IP + private IP", async () => {
    const dohFetchImpl = vi.fn<typeof fetch>();
    const forbiddenCases: LookupAddress[][] = [
      [{ address: "127.0.0.1", family: 4 }],
      [{ address: "::1", family: 6 }],
      [{ address: "169.254.169.254", family: 4 }],
      [{ address: "10.0.0.1", family: 4 }],
      [{ address: "192.168.1.5", family: 4 }],
      [{ address: "172.16.0.1", family: 4 }],
      [{ address: "100.64.0.1", family: 4 }],
      [{ address: "0.0.0.0", family: 4 }],
      [{ address: "224.0.0.1", family: 4 }],
      [{ address: "fe80::1", family: 6 }],
      [{ address: "fc00::1", family: 6 }],
      [{ address: "::ffff:127.0.0.1", family: 6 }],
      [{ address: "::ffff:192.0.2.253", family: 6 }],
      // Mixed Fake-IP + loopback/metadata/LAN -> MUST hard-fail, NEVER invoke DoH or fallback!
      [
        { address: "192.0.2.1", family: 4 },
        { address: "127.0.0.1", family: 4 },
      ],
      [
        { address: "198.18.0.10", family: 4 },
        { address: "169.254.169.254", family: 4 },
      ],
      [
        { address: "192.0.2.253", family: 4 },
        { address: "10.0.0.1", family: 4 },
      ],
    ];

    for (const addresses of forbiddenCases) {
      await expect(
        resolveProviderHostAddresses({
          url: new URL("https://api.elevenlabs.io/v1/sound-generation"),
          loopback: false,
          allowedFakeIpHosts: BUILTIN_AUDIO_PROVIDER_HOSTS,
          lookupImpl: makeLookupMock(() => addresses),
          dohFetchImpl,
        }),
      ).rejects.toSatisfy((err: unknown) => {
        expect(err).toBeInstanceOf(ProviderDnsError);
        expect((err as ProviderDnsError).reason).toBe("host_blocked");
        return true;
      });
    }
    expect(dohFetchImpl).not.toHaveBeenCalled();
  });

  it("Test 6: REJECTS malicious/tampered DoH returning loopback, metadata, LAN, or Fake-IP (never falls back to Step E)", async () => {
    const maliciousAnswers = [
      [{ name: "api.elevenlabs.io.", type: 1, data: "127.0.0.1" }],
      [{ name: "api.elevenlabs.io.", type: 1, data: "169.254.169.254" }],
      [{ name: "api.elevenlabs.io.", type: 1, data: "192.0.2.99" }],
      [{ name: "api.elevenlabs.io.", type: 1, data: "198.18.0.5" }],
      [{ name: "api.elevenlabs.io.", type: 1, data: "10.0.0.8" }],
      [{ name: "api.elevenlabs.io.", type: 28, data: "::1" }],
      // Mixed public + private in same DoH answer -> rejected!
      [
        { name: "api.elevenlabs.io.", type: 1, data: "34.8.184.191" },
        { name: "api.elevenlabs.io.", type: 1, data: "127.0.0.1" },
      ],
      // CNAME chain resolving to metadata IP -> rejected!
      [
        { name: "api.elevenlabs.io.", type: 5, data: "internal.metadata.local." },
        { name: "internal.metadata.local.", type: 1, data: "169.254.169.254" },
      ],
    ];

    for (const answer of maliciousAnswers) {
      clearProviderDnsCache();
      const tamperedDoh = vi.fn<typeof fetch>(async () => makeDohJsonResponse(answer));
      await expect(
        resolveProviderHostAddresses({
          url: new URL("https://api.elevenlabs.io/v1/sound-generation"),
          loopback: false,
          allowedFakeIpHosts: BUILTIN_AUDIO_PROVIDER_HOSTS,
          lookupImpl: makeLookupMock(() => [{ address: "192.0.2.253", family: 4 }]),
          dohFetchImpl: tamperedDoh,
        }),
      ).rejects.toSatisfy((err: unknown) => {
        expect(err).toBeInstanceOf(ProviderDnsError);
        expect((err as ProviderDnsError).preConnect).toBe(true);
        expect((err as ProviderDnsError).reason).toBe("doh_rejected");
        return true;
      });
    }
  });

  it("uses verified public OS IPs immediately with zero DoH calls on normal networks", async () => {
    const dohFetchImpl = vi.fn<typeof fetch>();
    const res = await resolveProviderHostAddresses({
      url: new URL("https://api.elevenlabs.io/v1/sound-generation"),
      loopback: false,
      allowedFakeIpHosts: BUILTIN_AUDIO_PROVIDER_HOSTS,
      lookupImpl: makeLookupMock(() => [
        { address: "127.0.0.1", family: 4 },
        { address: "34.8.184.191", family: 4 },
      ]),
      dohFetchImpl,
    });
    expect(res).toEqual({
      addresses: [{ address: "34.8.184.191", family: 4 }],
      source: "os_public",
    });
    expect(dohFetchImpl).not.toHaveBeenCalled();
  });

  it("marks pre-connect socket errors (ENOTFOUND/ECONNREFUSED/DNS block) as preConnect while keeping post-connect ECONNRESET and TimeoutError non-preConnect", async () => {
    // 1. Pre-connect DNS failure via dns.lookup on requestAudioHttp -> preConnect === true
    vi.spyOn(dns, "lookup").mockImplementation(((
      _host: string,
      _options: LookupAllOptions,
      callback: (err: NodeJS.ErrnoException | null, addresses: LookupAddress[]) => void,
    ) => {
      const err = Object.assign(new Error("getaddrinfo ENOTFOUND api.elevenlabs.io"), { code: "ENOTFOUND" });
      callback(err, []);
    }) as typeof dns.lookup);

    await expect(
      requestAudioHttp(
        new URL("https://api.elevenlabs.io/v1/sound-generation"),
        { method: "POST", signal: new AbortController().signal, body: "{}" },
        undefined,
      ),
    ).rejects.toSatisfy((err: unknown) => {
      expect(isAudioPreConnectError(err)).toBe(true);
      return true;
    });

    // 2. Post-connect ECONNRESET is NEVER pre-connect
    const resetErr = Object.assign(new Error("socket hang up"), { code: "ECONNRESET" });
    expect(isAudioPreConnectError(resetErr)).toBe(false);

    // 3. TimeoutError / AbortError is NEVER pre-connect even if cause has a code
    const timeoutErr = new Error("The operation timed out");
    timeoutErr.name = "TimeoutError";
    expect(isAudioPreConnectError(timeoutErr)).toBe(false);

    const abortErr = new DOMException("aborted", "AbortError");
    expect(isAudioPreConnectError(abortErr)).toBe(false);

    // 4. Undici fetch-style cause with ECONNREFUSED & Node Happy Eyeballs AggregateError -> pre-connect
    const refusedCause = new TypeError("fetch failed", {
      cause: Object.assign(new Error("connect ECONNREFUSED 1.2.3.4:443"), { code: "ECONNREFUSED" }),
    });
    expect(isAudioPreConnectError(refusedCause)).toBe(true);

    const aggRefused = new AggregateError([
      Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" }),
      Object.assign(new Error("connect ENETUNREACH"), { code: "ENETUNREACH" }),
    ]);
    expect(isAudioPreConnectError(aggRefused)).toBe(true);

    const aggMixed = new AggregateError([
      Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" }),
      Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" }),
    ]);
    expect(isAudioPreConnectError(aggMixed)).toBe(false);
  });
});
