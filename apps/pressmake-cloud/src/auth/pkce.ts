/**
 * Web-Crypto PKCE S256 verification, cryptographic token/OTP generation,
 * salted SHA-256 hashing, constant-time equality, and cookie header parsing.
 * Pure Web Standards (zero `node:*` imports).
 */

const TEXT_ENCODER = new TextEncoder();

export function bytesToHex(bytes: Uint8Array): string {
  let out = "";
  for (const byte of bytes) {
    out += byte.toString(16).padStart(2, "0");
  }
  return out;
}

export function bytesToBase64Url(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) {
    binary += String.fromCharCode(byte);
  }
  return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

export async function sha256Bytes(input: Uint8Array | string): Promise<Uint8Array> {
  const data = typeof input === "string" ? TEXT_ENCODER.encode(input) : input;
  const copy = new Uint8Array(data.byteLength);
  copy.set(data);
  const digest = await crypto.subtle.digest("SHA-256", copy);
  return new Uint8Array(digest);
}

export async function sha256Hex(input: Uint8Array | string): Promise<string> {
  return bytesToHex(await sha256Bytes(input));
}

export async function hashWithPepper(
  pepper: string,
  domain: string,
  value: string,
): Promise<string> {
  return sha256Hex(`${pepper}\0${domain}\0${value}`);
}

export async function computePkceS256Challenge(codeVerifier: string): Promise<string> {
  return bytesToBase64Url(await sha256Bytes(codeVerifier));
}

export function timingSafeEqualText(a: string, b: string): boolean {
  const bytesA = TEXT_ENCODER.encode(a);
  const bytesB = TEXT_ENCODER.encode(b);
  const maxLen = Math.max(bytesA.byteLength, bytesB.byteLength);
  let diff = bytesA.byteLength ^ bytesB.byteLength;
  for (let i = 0; i < maxLen; i += 1) {
    diff |= (bytesA[i] ?? 0) ^ (bytesB[i] ?? 0);
  }
  return diff === 0;
}

export async function verifyPkceS256(
  codeVerifier: string,
  expectedChallenge: string,
): Promise<boolean> {
  const computed = await computePkceS256Challenge(codeVerifier);
  return timingSafeEqualText(computed, expectedChallenge);
}

export function generateRandomToken(byteLength = 32): string {
  const bytes = new Uint8Array(byteLength);
  crypto.getRandomValues(bytes);
  return bytesToBase64Url(bytes);
}

export function generateOpaqueId(prefix: string): string {
  const bytes = new Uint8Array(12);
  crypto.getRandomValues(bytes);
  return `${prefix}_${bytesToBase64Url(bytes)}`;
}

/**
 * Generates a cryptographically unbiased 6-digit numeric OTP ("000000".."999999")
 * using rejection sampling over uint32 random values.
 */
export function generateSixDigitOtp(): string {
  const limit = 4_294_000_000; // largest multiple of 1_000_000 below 2^32
  const buf = new Uint32Array(1);
  for (;;) {
    crypto.getRandomValues(buf);
    const val = buf[0]!;
    if (val < limit) {
      return String(val % 1_000_000).padStart(6, "0");
    }
  }
}

export function parseCookieHeader(cookieHeader: string | null): Map<string, string> {
  const map = new Map<string, string>();
  if (!cookieHeader) return map;
  for (const part of cookieHeader.split(";")) {
    const eq = part.indexOf("=");
    if (eq <= 0) continue;
    const name = part.slice(0, eq).trim();
    const value = part.slice(eq + 1).trim();
    if (name) {
      map.set(name, value);
    }
  }
  return map;
}
