import dns from "node:dns";
import http from "node:http";
import https from "node:https";
import { BlockList, isIP } from "node:net";
import { Readable } from "node:stream";
import { redactMediaProviderText } from "./media-network.js";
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

const NON_PUBLIC_V4 = new BlockList();
const LOOPBACK_V4 = new BlockList();
LOOPBACK_V4.addSubnet("127.0.0.0", 8, "ipv4");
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

function isPublicAddress(address: string, family: number): boolean {
  if (family === 4) return !NON_PUBLIC_V4.check(address, "ipv4");
  return family === 6 && GLOBAL_V6.check(address, "ipv6") && !SPECIAL_V6.check(address, "ipv6");
}

export function validateAudioUrl(url: URL, loopbackOrigin?: string): void {
  if (url.username || url.password) throw new Error("Audio URL must not contain embedded credentials");
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    throw new Error("Unsupported audio URL protocol");
  }
  if (isLoopbackBaseUrl(url.href)) {
    if (url.origin !== loopbackOrigin) throw new Error("Audio request can only use the configured loopback origin");
    return;
  }
  const hostname = url.hostname.replace(/^\[|\]$/g, "").toLowerCase().replace(/\.$/, "");
  const family = isIP(hostname);
  if (
    url.protocol !== "https:" || hostname === "localhost" || hostname.endsWith(".localhost") ||
    (family !== 0 && !isPublicAddress(hostname, family))
  ) {
    throw new Error("Audio URL must use a public HTTPS address");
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
export function requestAudioHttp(
  url: URL,
  init: { method: "GET" | "POST"; signal: AbortSignal; headers?: Record<string, string>; body?: string },
  loopbackOrigin: string | undefined,
  fetchImpl?: typeof fetch,
): Promise<Response> {
  validateAudioUrl(url, loopbackOrigin);
  init.signal.throwIfAborted();
  if (fetchImpl && fetchImpl !== globalThis.fetch) {
    return fetchImpl(url.href, { ...init, redirect: "manual" });
  }

  const send = url.protocol === "https:" ? https.request : http.request;
  const loopback = url.origin === loopbackOrigin;
  return new Promise((resolve, reject) => {
    const request = send(
      url,
      {
        method: init.method,
        agent: false,
        signal: init.signal,
        headers: {
          "Accept-Encoding": "identity",
          ...init.headers,
          ...(init.body !== undefined ? { "Content-Length": Buffer.byteLength(init.body) } : {}),
        },
        lookup: (hostname, options, callback) => {
          dns.lookup(hostname, { ...options, all: true }, (err, addresses) => {
            if (err) return callback(err, "", 0);
            const allowed = addresses.filter(({ address, family }) =>
              loopback
                ? (family === 4 && LOOPBACK_V4.check(address, "ipv4")) || address === "::1"
                : isPublicAddress(address, family),
            );
            const first = allowed[0];
            if (!first) return callback(new Error("Audio host did not resolve to an allowed address"), "", 0);
            if (options.all) callback(null, allowed);
            else callback(null, first.address, first.family);
          });
        },
      },
      (incoming) => {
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
          resolve(new Response(body, { status, headers }));
        } catch (err) {
          incoming.destroy();
          reject(err);
        }
      },
    );
    request.once("error", reject);
    request.once("close", () => reject(new Error("Audio connection closed before receiving a response")));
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
