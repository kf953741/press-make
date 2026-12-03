import { scrubCredentialPatterns, type SessionSnapshot } from "@pressmake/protocol";

function collectSecretVariants(secrets: readonly (string | null | undefined)[]): string[] {
  const variants = new Set<string>();
  for (const raw of secrets) {
    const s = raw?.trim();
    if (!s || s.length < 4) continue;
    variants.add(s);
    try {
      const enc = encodeURIComponent(s);
      if (enc !== s) variants.add(enc);
    } catch {
      // ignore
    }
    const b64 = Buffer.from(s, "utf8").toString("base64");
    if (b64.length >= 8) variants.add(b64);
  }
  return [...variants].sort((a, b) => b.length - a.length);
}

function redactWithVariants(text: string, variants: readonly string[]): string {
  let out = scrubCredentialPatterns(text);
  for (const secret of variants) {
    out = out.replaceAll(secret, "[REDACTED_SECRET]");
  }
  return out;
}

/** Redact known credential variants and common API key patterns. */
export function redactSecrets(
  text: string,
  secrets: readonly (string | null | undefined)[] = [],
): string {
  return text ? redactWithVariants(text, collectSecretVariants(secrets)) : text;
}

function redactSnapshotJson(json: string, variants: readonly string[]): string {
  const redact = (text: string) => redactWithVariants(text, variants);
  let serialized: string;
  try {
    serialized = JSON.stringify(JSON.parse(json, (_key, value: unknown) => {
      if (typeof value === "string") return redact(value);
      if (value && typeof value === "object" && !Array.isArray(value)) {
        return Object.fromEntries(Object.entries(value).map(([key, child]) => [redact(key), child]));
      }
      return value;
    }));
  } catch {
    return redact(json);
  }

  const redacted = redact(serialized);
  if (redacted === serialized) return serialized;
  try {
    JSON.parse(redacted);
    return redacted;
  } catch {
    // A literal credential can coincide with JSON syntax, such as an unquoted null.
    return serialized;
  }
}

export function redactSessionSnapshot(
  snapshot: SessionSnapshot,
  secrets: readonly (string | null | undefined)[] = [],
): SessionSnapshot {
  const variants = collectSecretVariants(secrets);
  if (snapshot.adapterKind === "pi-sdk" || snapshot.adapterKind === "mock") {
    return {
      ...snapshot,
      headerJson: redactSnapshotJson(snapshot.headerJson, variants),
      entriesJson: redactSnapshotJson(snapshot.entriesJson, variants),
    };
  }
  return {
    ...snapshot,
    payloadJson: redactSnapshotJson(snapshot.payloadJson, variants),
  };
}

const CREDENTIAL_LINE_START = /\b(?:(?:https?|socks[45][ah]?):\/\/|(?:proxy-authorization|authorization|x-api-key|api[_-]?key|access[_-]?token|client[_-]?secret)["']?[ \t]*[:=]|key[ \t]*=|bearer\b|sk-|AIza)/i;

const CREDENTIAL_LITERAL_PREFIXES = [
  "http://",
  "https://",
  "socks4://",
  "socks4a://",
  "socks5://",
  "socks5h://",
  "proxy-authorization",
  "authorization",
  "x-api-key",
  "api_key",
  "api-key",
  "apikey",
  "access_token",
  "access-token",
  "accesstoken",
  "client_secret",
  "client-secret",
  "clientsecret",
  "key",
  "bearer",
  "sk-",
  "aiza",
] as const;

const HEADER_KEY_WAITING_FOR_SEP_RE =
  /^(?:(?:proxy-authorization|authorization|x-api-key|api[_-]?key|access[_-]?token|client[_-]?secret)["']?[ \t]*|key[ \t]*)$/i;

const MAX_CREDENTIAL_PREFIX_SCAN = 48;

function isWordChar(ch: string | undefined): boolean {
  return Boolean(ch && /[A-Za-z0-9_]/.test(ch));
}

function findCredentialTriggerHoldbackIndex(text: string): number {
  const len = text.length;
  if (len === 0) return 0;
  // Trailing spaces/tabs only matter after a header/key keyword waiting for `:` or `=`.
  let trimEnd = len;
  while (trimEnd > 0 && (text[trimEnd - 1] === " " || text[trimEnd - 1] === "\t")) {
    trimEnd -= 1;
  }
  const lastNewline = text.lastIndexOf("\n");
  const scanStart = Math.max(lastNewline + 1, trimEnd - MAX_CREDENTIAL_PREFIX_SCAN);
  for (let pos = scanStart; pos < len; pos += 1) {
    if (pos > 0 && isWordChar(text[pos - 1])) continue;
    const suffix = text.slice(pos);
    const lower = suffix.toLowerCase();
    if (CREDENTIAL_LITERAL_PREFIXES.some((kw) => kw.length > lower.length && kw.startsWith(lower))) {
      return pos;
    }
    if (HEADER_KEY_WAITING_FOR_SEP_RE.test(lower)) {
      return pos;
    }
  }
  return len;
}

/**
 * Holds back ONLY suffixes that can actually complete into a known secret variant or
 * generic credential pattern, so ordinary prose streams out immediately with zero lag
 * while split secrets remain 100% redacted across arbitrary chunk boundaries.
 */
export class StreamingSecretRedactor {
  private readonly variants: string[];
  private readonly variantFirstChars: Set<string>;
  private readonly maxVariantLen: number;
  private readonly holdbackLen: number;
  private pending = "";
  private suppressUntilNewline = false;

  constructor(secrets: readonly (string | null | undefined)[] = []) {
    this.variants = collectSecretVariants(secrets);
    this.variantFirstChars = new Set(this.variants.map((v) => v[0]!).filter(Boolean));
    this.maxVariantLen = this.variants[0]?.length ?? 0;
    this.holdbackLen = Math.max(96, this.maxVariantLen);
  }

  private findVariantPrefixHoldbackIndex(text: string): number {
    const len = text.length;
    if (len === 0 || this.maxVariantLen <= 1) return len;
    const scanStart = Math.max(0, len - (this.maxVariantLen - 1));
    for (let pos = scanStart; pos < len; pos += 1) {
      if (!this.variantFirstChars.has(text[pos]!)) continue;
      const suffix = text.slice(pos);
      for (const secret of this.variants) {
        if (secret.length <= suffix.length) break; // variants sorted longest-first
        if (secret.startsWith(suffix)) {
          return pos;
        }
      }
    }
    return len;
  }

  private findNestedCompleteVariantTailIndex(text: string): number {
    // If a shorter stored secret appears at the very end of `text` AND is a strict prefix
    // of a longer stored secret (e.g. `token1` vs `token123`), hold it before redaction so
    // the longer secret cannot leak its suffix on the next chunk.
    const len = text.length;
    if (len === 0 || this.variants.length < 2) return len;
    let holdAt = len;
    for (let i = 1; i < this.variants.length; i += 1) {
      const shorter = this.variants[i]!;
      if (shorter.length > len || !text.endsWith(shorter)) continue;
      for (let j = 0; j < i; j += 1) {
        const longer = this.variants[j]!;
        if (longer.length > shorter.length && longer.startsWith(shorter)) {
          holdAt = Math.min(holdAt, len - shorter.length);
          break;
        }
      }
    }
    return holdAt;
  }

  push(chunk: string): string {
    if (!chunk) return "";
    if (this.suppressUntilNewline) {
      const newline = chunk.indexOf("\n");
      if (newline === -1) return "";
      chunk = chunk.slice(newline);
      this.suppressUntilNewline = false;
    }

    const buffered = this.pending + chunk;
    const lineStart = buffered.lastIndexOf("\n") + 1;
    const marker = buffered.slice(lineStart).search(CREDENTIAL_LINE_START);
    const holdFrom = marker < 0 ? buffered.length : lineStart + marker;
    const headRaw = buffered.slice(0, holdFrom);
    const unfinished = buffered.slice(holdFrom);
    if (unfinished.length > Math.max(16_384, this.holdbackLen * 2)) {
      this.suppressUntilNewline = true;
      this.pending = "";
      return `${redactWithVariants(headRaw, this.variants)}[REDACTED_SECRET]`;
    }

    const nestedHoldAt = this.findNestedCompleteVariantTailIndex(headRaw);
    const redactable = headRaw.slice(0, nestedHoldAt);
    const nestedTail = headRaw.slice(nestedHoldAt);
    const redacted = redactWithVariants(redactable, this.variants);

    const splitAt = Math.min(
      this.findVariantPrefixHoldbackIndex(redacted),
      findCredentialTriggerHoldbackIndex(redacted),
    );
    this.pending = redacted.slice(splitAt) + nestedTail + unfinished;
    return redacted.slice(0, splitAt);
  }

  flush(): string {
    const out = redactWithVariants(this.pending, this.variants);
    this.pending = "";
    this.suppressUntilNewline = false;
    return out;
  }
}
