/**
 * Browser-safe pure encoding, canonical JSON, DNS label, and URL-path safety helpers.
 * Zero `node:*` imports so `apps/web` and Electron renderers can bundle `@pressmake/protocol` cleanly.
 */

const BASE32_ALPHABET = "abcdefghijklmnopqrstuvwxyz234567";
const BASE32_LOOKUP = new Map<string, number>(
  [...BASE32_ALPHABET].map((ch, idx) => [ch, idx]),
);

const SHA256_HEX_RE = /^[0-9a-f]{64}$/;
const SHA256_BASE32_RE = /^[a-z2-7]{52}$/;
const DNS_DOMAIN_RE = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;
const SAFE_SEGMENT_RE = /^[A-Za-z0-9._@-]+$/;
/** Windows DOS reserved device names (case-insensitive, with or without extension). */
const WINDOWS_RESERVED_DEVICE_RE = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i;
const LONE_SURROGATE_RE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

export const MAX_DNS_HOSTNAME_LENGTH = 253;

export function encodeBase32Lower(bytes: Uint8Array): string {
  let out = "";
  let bits = 0;
  let value = 0;
  for (const byte of bytes) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      out += BASE32_ALPHABET[(value >>> bits) & 0x1f]!;
    }
  }
  if (bits > 0) {
    out += BASE32_ALPHABET[(value << (5 - bits)) & 0x1f]!;
  }
  return out;
}

/**
 * Decodes an RFC 4648 lowercase unpadded 52-char Base32 SHA-256 label back to 32 bytes.
 * Rejects non-canonical trailing pad bits so label <-> digest is strictly bijective.
 */
export function decodeBase32Sha256(label: string): Uint8Array {
  if (!SHA256_BASE32_RE.test(label)) {
    throw new Error(`Invalid 52-char lowercase Base32 SHA-256 label: ${label}`);
  }
  const out = new Uint8Array(32);
  let bits = 0;
  let value = 0;
  let offset = 0;
  for (const ch of label) {
    const idx = BASE32_LOOKUP.get(ch);
    if (idx === undefined) {
      throw new Error(`Invalid Base32 character: ${ch}`);
    }
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      bits -= 8;
      if (offset < 32) {
        out[offset++] = (value >>> bits) & 0xff;
      }
    }
  }
  const trailingMask = (1 << bits) - 1;
  if (offset !== 32 || (value & trailingMask) !== 0) {
    throw new Error(`Non-canonical Base32 SHA-256 label padding: ${label}`);
  }
  return out;
}

export function hexToBytes(hex: string): Uint8Array {
  if (!SHA256_HEX_RE.test(hex)) {
    throw new Error(`Invalid 64-char lowercase SHA-256 hex digest: ${hex}`);
  }
  const out = new Uint8Array(32);
  for (let i = 0; i < 32; i++) {
    out[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

export function bytesToHex(bytes: Uint8Array): string {
  let out = "";
  for (const b of bytes) {
    out += b.toString(16).padStart(2, "0");
  }
  return out;
}

export function hexToBase32Digest(hex: string): string {
  return encodeBase32Lower(hexToBytes(hex));
}

export function base32DigestToHex(label: string): string {
  return bytesToHex(decodeBase32Sha256(label));
}

export function isValidSha256Hex(value: string): boolean {
  return SHA256_HEX_RE.test(value);
}

export function isValidBase32Digest(value: string): boolean {
  if (!SHA256_BASE32_RE.test(value)) return false;
  try {
    decodeBase32Sha256(value);
    return true;
  } catch {
    return false;
  }
}

/**
 * Strict RFC 8785-aligned canonical JSON serializer for pure JSON values:
 * - Normalizes `-0` to `0`, rejects NaN/Infinity
 * - Rejects lone UTF-16 surrogates in strings and keys
 * - Rejects sparse arrays, Date/Map/Set/RegExp/class instances, functions, symbols, bigints
 * - Sorts object keys in UTF-16 code-unit order
 */
export function canonicalJson(value: unknown): string {
  if (value === null) return "null";
  if (typeof value === "boolean") return value ? "true" : "false";
  if (typeof value === "number") {
    if (!Number.isFinite(value)) {
      throw new Error(`Cannot canonicalize non-finite number: ${String(value)}`);
    }
    return Object.is(value, -0) ? "0" : JSON.stringify(value);
  }
  if (typeof value === "string") {
    if (LONE_SURROGATE_RE.test(value)) {
      throw new Error("Cannot canonicalize string containing lone UTF-16 surrogate");
    }
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    const parts: string[] = [];
    for (let i = 0; i < value.length; i++) {
      if (!Object.prototype.hasOwnProperty.call(value, i)) {
        throw new Error(`Cannot canonicalize sparse array at index ${i}`);
      }
      parts.push(canonicalJson(value[i]));
    }
    return `[${parts.join(",")}]`;
  }
  if (typeof value === "object") {
    const proto = Object.getPrototypeOf(value);
    if (proto !== Object.prototype && proto !== null) {
      const ctorName = (value as { constructor?: { name?: string } }).constructor?.name ?? "Object";
      throw new Error(`Cannot canonicalize non-plain JSON object (${ctorName})`);
    }
    const record = value as Record<string, unknown>;
    const keys = Object.keys(record).sort();
    for (const k of keys) {
      if (record[k] === undefined) {
        throw new Error(
          `Cannot canonicalize object property "${k}" with undefined value (omit optional fields explicitly)`,
        );
      }
      if (LONE_SURROGATE_RE.test(k)) {
        throw new Error("Cannot canonicalize object key containing lone UTF-16 surrogate");
      }
    }
    return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(record[k])}`).join(",")}}`;
  }
  throw new Error(`Unsupported canonical JSON value type: ${typeof value}`);
}

/**
 * Validates a canonical relative POSIX artifact path AND guarantees 1:1 WHATWG URL route identity.
 * Blocks absolute paths, backslashes, null/control chars, `%` percent-encoding (e.g. `%2e%2e`),
 * query/hash delimiters, `.` / `..`, empty segments, and URL normalization collisions.
 */
export function assertSafeRelativePosixPath(relPath: string): string {
  if (!relPath || relPath.includes("\0") || relPath.includes("\\")) {
    throw new Error(`Unsafe artifact path: ${JSON.stringify(relPath)}`);
  }
  if (relPath.startsWith("/") || relPath.endsWith("/")) {
    throw new Error(`Artifact path must be relative without leading/trailing slash: ${relPath}`);
  }
  if (relPath.includes("%") || relPath.includes("?") || relPath.includes("#")) {
    throw new Error(`Percent-encoding, query, or fragment characters are forbidden in artifact path: ${relPath}`);
  }
  const segments = relPath.split("/");
  for (const seg of segments) {
    if (!seg || seg === "." || seg === ".." || !SAFE_SEGMENT_RE.test(seg)) {
      throw new Error(`Invalid or unsafe segment "${seg}" in artifact path: ${relPath}`);
    }
    if (seg.endsWith(".") || seg.endsWith(" ")) {
      throw new Error(`Trailing dot or space forbidden in cross-platform path segment "${seg}": ${relPath}`);
    }
    if (WINDOWS_RESERVED_DEVICE_RE.test(seg)) {
      throw new Error(`Windows reserved device name forbidden in path segment "${seg}": ${relPath}`);
    }
  }
  const resolved = new URL(relPath, "https://artifact.invalid/");
  if (resolved.pathname !== `/${relPath}` || resolved.search !== "" || resolved.hash !== "") {
    throw new Error(`Artifact path changes under WHATWG URL normalization: ${relPath}`);
  }
  return relPath;
}

const GENERATED_SOURCE_ROOT_ENTRIES = new Set(["node_modules", "dist", "build", "out", ".godot"]);
const OS_METADATA_IGNORED_ENTRIES = new Set([".ds_store", "thumbs.db", "desktop.ini"]);

/** Offline art is tracked in source snapshots and excluded from runtime packaging. */
export function isOfflineArtSourceEntry(segment: string): boolean {
  return segment.replace(/[. ]+$/, "").toLowerCase() === "art-source";
}

export function isOfflineArtSourcePath(relativePath: string): boolean {
  return relativePath.split(/[/\\]/).slice(0, -1).some(isOfflineArtSourceEntry);
}

/** Source tree exclusions. Godot's .godot cache is reserved only at the project root. */
export function isIgnoredSourceEntry(segment: string, depth: number): boolean {
  const name = segment.replace(/[. ]+$/, "").toLowerCase();
  return name === ".pressmake" || name === ".git" ||
    OS_METADATA_IGNORED_ENTRIES.has(name) ||
    (depth === 0 && GENERATED_SOURCE_ROOT_ENTRIES.has(name));
}

export function assertTrackedSourcePath(relPath: string): string {
  const safe = assertSafeRelativePosixPath(relPath);
  if (safe.split("/").some(isIgnoredSourceEntry)) {
    throw new Error(`Ignored path cannot be restored as tracked source: ${safe}`);
  }
  return safe;
}

/**
 * Returns the canonical served URL route for an artifact path (verified 1:1 with WHATWG URL).
 */
export function canonicalArtifactRoute(relPath: string): string {
  const safe = assertSafeRelativePosixPath(relPath);
  return `/${safe}`;
}

/**
 * Builds the immutable public play URL on an independently registered play domain
 * (1st-level wildcard `*.<playDomain>` for Universal SSL & strict cross-site cookie isolation).
 * Enforces RFC 1035 label <= 63 bytes AND full FQDN <= 253 bytes.
 */
export function buildPlayOriginUrl(playDomain: string, digestLabel: string): string {
  const domain = playDomain.trim().toLowerCase();
  if (!DNS_DOMAIN_RE.test(domain)) {
    throw new Error(`Invalid play domain: ${playDomain}`);
  }
  if (!isValidBase32Digest(digestLabel)) {
    throw new Error(`Invalid Base32 artifact digest label: ${digestLabel}`);
  }
  const fqdn = `${digestLabel}.${domain}`;
  if (fqdn.length > MAX_DNS_HOSTNAME_LENGTH) {
    throw new Error(`Play origin hostname exceeds ${MAX_DNS_HOSTNAME_LENGTH} bytes: ${fqdn.length}`);
  }
  return `https://${fqdn}`;
}

/**
 * Validates strict Base64 format and computes exact decoded byte size without Node Buffer.
 */
export function decodedBase64ByteLength(b64: string): number {
  const cleaned = b64.trim();
  if (cleaned.length === 0 || cleaned.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(cleaned)) {
    throw new Error("Invalid Base64 string");
  }
  const padding = cleaned.endsWith("==") ? 2 : cleaned.endsWith("=") ? 1 : 0;
  return (cleaned.length / 4) * 3 - padding;
}
