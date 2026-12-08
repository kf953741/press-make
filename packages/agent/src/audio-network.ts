import http from "node:http";
import https from "node:https";
import { isIP } from "node:net";
import { Readable } from "node:stream";
import type tls from "node:tls";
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

const PRE_CONNECT_ERROR_CODES = new Set([
  "ENOTFOUND",
  "EAI_AGAIN",
  "EAI_NONAME",
  "EAI_FAIL",
  "ENODATA",
  "ECONNREFUSED",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "EADDRNOTAVAIL",
  "CERT_HAS_EXPIRED",
  "DEPTH_ZERO_SELF_SIGNED_CERT",
  "SELF_SIGNED_CERT_IN_CHAIN",
  "UNABLE_TO_VERIFY_LEAF_SIGNATURE",
  "ERR_TLS_CERT_ALTNAME_INVALID",
]);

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
  readonly code?: string;

  constructor(message: string, opts?: { code?: string; cause?: unknown }) {
    super(message, opts?.cause !== undefined ? { cause: opts.cause } : undefined);
    this.name = "AudioNetworkPreConnectError";
    if (opts?.code) this.code = opts.code;
  }
}

function isAbortOrTimeoutNode(err: unknown): boolean {
  return err instanceof Error && (err.name === "AbortError" || err.name === "TimeoutError");
}

function readErrorCode(err: unknown): string | undefined {
  if (!err || typeof err !== "object") return undefined;
  const code = (err as { code?: unknown }).code;
  return typeof code === "string" && code.length > 0 ? code : undefined;
}

function inspectPreConnectError(err: unknown, depth: number, seen: Set<unknown>): boolean {
  if (!err || typeof err !== "object" || depth > 4 || seen.has(err)) return false;
  seen.add(err);
  if (isAbortOrTimeoutNode(err)) return false;
  const flag = (err as { preConnect?: unknown }).preConnect;
  if (flag === false) return false;
  if (
    err instanceof AudioNetworkPreConnectError ||
    err instanceof ProviderDnsError ||
    flag === true
  ) {
    return true;
  }
  const code = readErrorCode(err);
  if (code && PRE_CONNECT_ERROR_CODES.has(code)) {
    return true;
  }
  if (err instanceof AggregateError && err.errors.length > 0) {
    if (err.errors.every((sub) => inspectPreConnectError(sub, depth + 1, seen))) {
      return true;
    }
  }
  const cause = (err as { cause?: unknown }).cause;
  if (cause !== undefined) {
    return inspectPreConnectError(cause, depth + 1, seen);
  }
  return false;
}

/**
 * Returns true ONLY when the transport error is confirmed to have failed before
 * establishing a connection / writing HTTP bytes (SSRF block, DNS failure,
 * connection refused, or pre-handshake TLS rejection). Timeouts, aborts, and
 * post-connect resets always return false.
 */
export function isAudioPreConnectError(err: unknown): boolean {
  // Walk cause chain first to guarantee AbortError / TimeoutError never classifies as pre-connect.
  let cur: unknown = err;
  const visited = new Set<unknown>();
  for (let i = 0; i <= 4 && cur && typeof cur === "object" && !visited.has(cur); i++) {
    visited.add(cur);
    if (isAbortOrTimeoutNode(cur)) return false;
    cur = (cur as { cause?: unknown }).cause;
  }
  return inspectPreConnectError(err, 0, new Set<unknown>());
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

/** The socket uses this lookup result directly, including when the system returns multiple addresses. */
export async function requestAudioHttp(
  url: URL,
  init: { method: "GET" | "POST"; signal: AbortSignal; headers?: Record<string, string>; body?: string },
  loopbackOrigin: string | undefined,
  fetchImpl?: typeof fetch,
  dnsOptions?: ProviderDnsOptions,
): Promise<Response> {
  validateAudioUrl(url, loopbackOrigin);
  init.signal.throwIfAborted();
  if (fetchImpl && fetchImpl !== globalThis.fetch) {
    return fetchImpl(url.href, { ...init, redirect: "manual" });
  }

  const isHttps = url.protocol === "https:";
  const send = isHttps ? https.request : http.request;
  const loopback = url.origin === loopbackOrigin;
  const normalizedHost = normalizeProviderHostname(url.hostname);
  const sniServername = isHttps && isIP(normalizedHost) === 0 ? normalizedHost : undefined;
  const lookup = createGuardedProviderLookup({
    url,
    loopback,
    allowedFakeIpHosts: BUILTIN_AUDIO_PROVIDER_HOSTS,
    signal: init.signal,
    errorLabel: "Audio host",
    ...(dnsOptions ? { dnsOptions } : {}),
  });

  return new Promise((resolve, reject) => {
    let connected = false;
    let settled = false;
    const settleResolve = (response: Response) => {
      if (settled) return;
      settled = true;
      resolve(response);
    };
    const settleReject = (err: unknown) => {
      if (settled) return;
      settled = true;
      reject(err);
    };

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
        connected = true;
        try {
          const status = incoming.statusCode ?? 502;
          const headers = new Headers();
          for (const [name, value] of Object.entries(incoming.headers)) {
            if (value !== undefined) headers.set(name, Array.isArray(value) ? value.join(", ") : value);
          }
          if (headers.has("content-encoding") && headers.get("content-encoding") !== "identity") {
            throw new Error("Audio server returned an unsupported HTTP content encoding");
          }
          const body =
            status === 204 || status === 205 || status === 304
              ? null
              : (Readable.toWeb(incoming) as ReadableStream<Uint8Array>);
          if (!body) incoming.resume();
          settleResolve(new Response(body, { status, headers }));
        } catch (err) {
          incoming.destroy();
          settleReject(err);
        }
      },
    );
    request.once("socket", (socket) => {
      const connectEvent = isHttps ? "secureConnect" : "connect";
      if (isHttps ? (socket as tls.TLSSocket).authorized : !socket.connecting) {
        connected = true;
      } else {
        socket.once(connectEvent, () => {
          connected = true;
        });
      }
    });
    request.once("error", (err) => {
      if (connected) {
        if (err instanceof Error && !isAbortOrTimeoutNode(err)) {
          const postConnectErr = new Error(err.message);
          (postConnectErr as Error & { preConnect?: boolean }).preConnect = false;
          settleReject(postConnectErr);
          return;
        }
        settleReject(err);
        return;
      }
      if (!init.signal.aborted && !isAbortOrTimeoutNode(err)) {
        if (err instanceof AudioNetworkPreConnectError || err instanceof ProviderDnsError) {
          settleReject(err);
          return;
        }
        if (isAudioPreConnectError(err)) {
          const code = readErrorCode(err);
          settleReject(
            new AudioNetworkPreConnectError(err instanceof Error ? err.message : String(err), {
              ...(code ? { code } : {}),
              cause: err,
            }),
          );
          return;
        }
      }
      settleReject(err);
    });
    request.once("close", () => settleReject(new Error("Audio connection closed before receiving a response")));
    request.end(init.body);
  });
}

export function cancelAudioBody(response: Response): void {
  void response.body?.cancel().catch(() => {});
}

/** Apply the binary cap during streaming. A JSON envelope may need room for hex or base64. */
export async function readBoundedAudioBody(
  response: Response,
  options: { maxBytes: number; maxJsonBytes?: number; signal: AbortSignal; label: string },
): Promise<Buffer> {
  const { signal, label, maxBytes, maxJsonBytes = maxBytes } = options;
  const sizeError = (limit: number) => new Error(`${label} exceeds maximum allowed limit (${limit}B)`);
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
    // Cancellation reasons and transport errors can carry private URLs or caller data.
    if (signal.aborted) {
      const reason = signal.reason;
      throw makeRedactedAudioError(`${label} aborted or timed out`, undefined, reason);
    }
    if (error instanceof Error && error.message.startsWith(`${label} exceeds maximum allowed limit`)) throw error;
    throw new Error(`${label} response could not be read`);
  } finally {
    signal.removeEventListener("abort", onAbort);
    reader.releaseLock();
  }
  if (blocks.length === 0) return block.subarray(0, filled);
  blocks.push(block.subarray(0, filled));
  return Buffer.concat(blocks, total);
}
