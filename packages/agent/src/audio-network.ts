import http from "node:http";
import https from "node:https";
import { isIP } from "node:net";
import { Readable } from "node:stream";
import type tls from "node:tls";
import { tagAudioProviderError } from "./audio-intent-policy.js";
import { redactMediaProviderText } from "./media-network.js";
import {
  BUILTIN_AUDIO_PROVIDER_HOSTS,
  ProviderDnsError,
  createGuardedProviderLookup,
  isPublicIpAddress,
  normalizeProviderHostname,
  type ProviderDnsOptions,
} from "./provider-dns.js";
import { isLoopbackBaseUrl } from "./provider-registry.js";

export const MAX_EXTERNAL_AUDIO_BYTES = 32 * 1024 * 1024;
export const MAX_AUDIO_ERROR_BODY_BYTES = 64 * 1024;

/** A generation request was rejected before any provider work could start. */
export class AudioProviderPreExecutionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AudioProviderPreExecutionError";
  }
}

/** A transport error confirmed to occur before connecting or transmitting HTTP bytes. */
export class AudioNetworkPreConnectError extends Error {
  readonly preConnect = true;
  constructor(message: string) {
    super(message);
    this.name = "AudioNetworkPreConnectError";
  }
}

export function isAudioRequestTimeout(signal: AbortSignal, err: unknown): boolean {
  return signal.aborted || (err instanceof Error && (err.name === "AbortError" || err.name === "TimeoutError"));
}

/** Error codes on an opaque fetch error do not establish whether a request was sent. */
export function isAudioPreConnectError(err: unknown): boolean {
  return err instanceof AudioNetworkPreConnectError || err instanceof ProviderDnsError;
}

export function makeRedactedAudioError(message: string, apiKey?: string, cause?: unknown): Error {
  const err = new Error(redactMediaProviderText(message, apiKey ? [apiKey] : []));
  if (cause instanceof Error && (cause.name === "AbortError" || cause.name === "TimeoutError")) {
    err.name = cause.name;
  }
  return err;
}

export function makeAudioPreExecutionError(message: string, apiKey?: string): AudioProviderPreExecutionError {
  return new AudioProviderPreExecutionError(redactMediaProviderText(message, apiKey ? [apiKey] : []));
}

export function classifyAudioRequestFailure(label: string, signal: AbortSignal, err: unknown, canConfirm = true): Error {
  const timedOut = isAudioRequestTimeout(signal, err);
  if (canConfirm && !timedOut && isAudioPreConnectError(err)) {
    return tagAudioProviderError(new AudioProviderPreExecutionError(`${label} request failed before sending`), {
      reasonCode: "network_error", confirmedNotExecuted: true,
    });
  }
  return tagAudioProviderError(makeRedactedAudioError(`${label} request ${timedOut ? "timed out" : "failed"}`, undefined, err), {
    reasonCode: timedOut ? "timeout" : "network_error", confirmedNotExecuted: false,
  });
}

export function validateAudioUrl(url: URL, loopbackOrigin?: string): void {
  if (url.username || url.password) {
    throw new AudioNetworkPreConnectError("Audio URL must not contain embedded credentials");
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    throw new AudioNetworkPreConnectError("Unsupported audio URL protocol");
  }
  if (isLoopbackBaseUrl(url.href)) {
    if (url.origin !== loopbackOrigin) {
      throw new AudioNetworkPreConnectError("Audio request can only use the configured loopback origin");
    }
    return;
  }
  const hostname = normalizeProviderHostname(url.hostname);
  const family = isIP(hostname);
  if (
    url.protocol !== "https:" || hostname === "localhost" || hostname.endsWith(".localhost") ||
    (family !== 0 && !isPublicIpAddress(hostname, family))
  ) {
    throw new AudioNetworkPreConnectError("Audio URL must use a public HTTPS address");
  }
}

export function normalizeAudioBaseUrl(rawUrl: string, label: string, apiKey?: string): string {
  let url: URL;
  try {
    url = new URL(rawUrl.trim());
  } catch {
    throw makeAudioPreExecutionError(`${label} base URL is invalid`, apiKey);
  }
  if (url.username || url.password || url.search || url.hash) {
    throw makeAudioPreExecutionError(
      `${label} base URL must contain no credentials, query or fragment`,
      apiKey,
    );
  }
  try {
    validateAudioUrl(url, isLoopbackBaseUrl(url.href) ? url.origin : undefined);
  } catch (error) {
    throw makeAudioPreExecutionError(`${label} base URL: ${(error as Error).message}`, apiKey);
  }
  return url.href.replace(/\/+$/, "");
}

export function configuredAudioLoopbackOrigin(baseUrl: string): string | undefined {
  return isLoopbackBaseUrl(baseUrl) ? new URL(baseUrl).origin : undefined;
}

type ProviderHttpInit = {
  method: "GET" | "POST";
  signal: AbortSignal;
  headers?: Record<string, string>;
  body?: string;
};

type ProviderHttpOptions = {
  loopbackOrigin?: string | undefined;
  fetchImpl?: typeof fetch | undefined;
  dnsOptions?: ProviderDnsOptions | undefined;
  allowedFakeIpHosts?: ReadonlySet<string>;
};

export function requestAudioHttp(url: URL, init: ProviderHttpInit, options: ProviderHttpOptions = {}): Promise<Response> {
  return requestProviderHttp(url, init, {
    ...options,
    label: "Audio",
    allowedFakeIpHosts: options.allowedFakeIpHosts ?? BUILTIN_AUDIO_PROVIDER_HOSTS,
  });
}

/** The socket uses the checked addresses directly and keeps the original TLS identity. */
export async function requestProviderHttp(
  url: URL,
  init: ProviderHttpInit,
  options: ProviderHttpOptions & { label: string; allowedFakeIpHosts: ReadonlySet<string> },
): Promise<Response> {
  const { loopbackOrigin, fetchImpl, dnsOptions, label, allowedFakeIpHosts } = options;
  validateAudioUrl(url, loopbackOrigin);
  init.signal.throwIfAborted();
  // Trusted in-process test transport. Desktop requests use the pinned socket below.
  if (fetchImpl && fetchImpl !== globalThis.fetch) {
    return fetchImpl(url.href, { ...init, redirect: "manual" });
  }

  const isHttps = url.protocol === "https:";
  const send = isHttps ? https.request : http.request;
  const loopback = url.origin === loopbackOrigin && isLoopbackBaseUrl(url.href);
  const normalizedHost = normalizeProviderHostname(url.hostname);
  const sniServername = isHttps && isIP(normalizedHost) === 0 ? normalizedHost : undefined;
  const lookup = createGuardedProviderLookup({
    url,
    loopback,
    allowedFakeIpHosts,
    signal: init.signal,
    errorLabel: `${label} host`,
    ...(dnsOptions ? { dnsOptions } : {}),
  });

  return new Promise((resolve, reject) => {
    let requestStarted = false;

    const requestOptions: https.RequestOptions = {
      method: init.method,
      agent: false,
      signal: init.signal,
      ...(isHttps ? { rejectUnauthorized: true } : {}),
      ...(sniServername ? { servername: sniServername } : {}),
      headers: {
        "Accept-Encoding": "identity",
        ...init.headers,
        ...(init.body !== undefined ? { "Content-Length": Buffer.byteLength(init.body) } : {}),
      },
      lookup,
    };

    const request = send(
      url,
      requestOptions,
      (incoming) => {
        try {
          const status = incoming.statusCode ?? 502;
          const headers = new Headers();
          for (const [name, value] of Object.entries(incoming.headers)) {
            if (value !== undefined) headers.set(name, Array.isArray(value) ? value.join(", ") : value);
          }
          if (headers.has("content-encoding") && headers.get("content-encoding") !== "identity") {
            throw new Error(`${label} server returned an unsupported HTTP content encoding`);
          }
          const body =
            status === 204 || status === 205 || status === 304
              ? null
              : (Readable.toWeb(incoming) as ReadableStream<Uint8Array>);
          if (!body) incoming.resume();
          resolve(new Response(body, { status, headers }));
        } catch (err) {
          incoming.destroy();
          reject(err);
        }
      },
    );
    request.once("socket", (socket) => {
      const startRequest = () => {
        if (request.destroyed || socket.destroyed || init.signal.aborted) return;
        requestStarted = true;
        request.end(init.body);
      };
      // Until TCP connects or TLS verifies the peer, leave the HTTP headers and body unwritten.
      if (isHttps ? (socket as tls.TLSSocket).authorized : !socket.connecting) {
        startRequest();
      } else {
        socket.once(isHttps ? "secureConnect" : "connect", startRequest);
      }
    });
    request.once("error", (err) => {
      if (!requestStarted && !isAudioRequestTimeout(init.signal, err)) {
        reject(err instanceof ProviderDnsError ? err : new AudioNetworkPreConnectError(`${label} connection failed before sending`));
      } else {
        reject(makeRedactedAudioError(`${label} connection failed`, undefined, err));
      }
    });
    request.once("close", () => reject(new Error(`${label} connection closed before receiving a response`)));
  });
}

export function cancelAudioBody(response: Response): void {
  void response.body?.cancel().catch(() => {});
}

class AudioResponseSizeError extends Error {}

/** Apply the binary cap during streaming. A JSON envelope may need room for hex or base64. */
export async function readBoundedAudioBody(
  response: Response,
  options: { maxBytes: number; maxJsonBytes?: number; signal: AbortSignal; label: string },
): Promise<Buffer> {
  const { signal, label, maxBytes, maxJsonBytes = maxBytes } = options;
  const sizeError = (limit: number) => new AudioResponseSizeError(`${label} exceeds maximum allowed limit (${limit}B)`);
  if (Number(response.headers.get("content-length")) > maxJsonBytes) {
    cancelAudioBody(response);
    throw sizeError(maxJsonBytes);
  }
  const reader = response.body?.getReader();
  if (!reader) {
    if (signal.aborted) throw makeRedactedAudioError(`${label} aborted or timed out`, undefined, signal.reason);
    return Buffer.alloc(0);
  }
  const onAbort = () => { void reader.cancel().catch(() => {}); };
  const blocks: Buffer[] = [];
  let block = Buffer.alloc(0);
  let filled = 0;
  let total = 0;
  let limit = maxBytes;
  let detectJson = maxJsonBytes > maxBytes;
  signal.addEventListener("abort", onAbort, { once: true });
  try {
    while (true) {
      signal.throwIfAborted();
      const { done, value } = await reader.read();
      signal.throwIfAborted();
      if (done) break;
      if (detectJson) {
        for (const byte of value) {
          if (byte === 0x20 || byte === 0x0a || byte === 0x0d || byte === 0x09) continue;
          if (byte === 0x7b) limit = maxJsonBytes;
          detectJson = false;
          break;
        }
      }
      total += value.byteLength;
      if (total > limit) throw sizeError(limit);
      // Coalesce tiny chunks so stream fragmentation cannot create millions of retained objects.
      for (let offset = 0; offset < value.length;) {
        if (filled === block.length) {
          if (filled > 0) blocks.push(block);
          block = Buffer.allocUnsafe(64 * 1024);
          filled = 0;
        }
        const size = Math.min(value.length - offset, block.length - filled);
        block.set(value.subarray(offset, offset + size), filled);
        filled += size;
        offset += size;
      }
    }
  } catch (error) {
    onAbort();
    if (error instanceof AudioResponseSizeError) throw error;
    const timedOut = isAudioRequestTimeout(signal, error);
    const message = timedOut ? `${label} aborted or timed out` : `${label} response could not be read`;
    throw tagAudioProviderError(makeRedactedAudioError(message, undefined, error), {
      reasonCode: timedOut ? "timeout" : "network_error", confirmedNotExecuted: false,
    });
  } finally {
    signal.removeEventListener("abort", onAbort);
    reader.releaseLock();
  }
  if (blocks.length === 0) return block.subarray(0, filled);
  blocks.push(block.subarray(0, filled));
  return Buffer.concat(blocks, total);
}
