import type { SessionSnapshot } from "@pressmake/protocol";

const GENERIC_SECRET_PATTERNS: readonly RegExp[] = [
  /\bBearer\s+[A-Za-z0-9._~+/=-]{12,}/gi,
  /\bsk-(?:proj-|ant-|or-v1-|live-|test-)?[A-Za-z0-9_-]{12,}\b/g,
  /\bAIza[0-9A-Za-z_-]{20,}\b/g,
  /(x-api-key|api[_-]?key|authorization)\s*[:=]\s*["']?[A-Za-z0-9._~+/=-]{12,}["']?/gi,
];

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
  let out = text;
  for (const secret of variants) {
    out = out.replaceAll(secret, "[REDACTED_SECRET]");
  }
  for (const pat of GENERIC_SECRET_PATTERNS) {
    out = out.replace(pat, (match) => {
      const idx = match.search(/[:=\s]/);
      if (idx > 0 && /^(?:bearer|x-api-key|api[_-]?key|authorization)/i.test(match)) {
        return `${match.slice(0, idx + 1)}[REDACTED_SECRET]`;
      }
      return "[REDACTED_SECRET]";
    });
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

/**
 * Sliding-window streaming secret redactor: holds back a tail window across chunks so even
 * secrets split across arbitrary 1-char `assistant_delta` boundaries can NEVER leak!
 */
export class StreamingSecretRedactor {
  private readonly variants: string[];
  private readonly holdbackLen: number;
  private pending = "";

  constructor(secrets: readonly (string | null | undefined)[] = []) {
    this.variants = collectSecretVariants(secrets);
    this.holdbackLen = Math.max(96, this.variants[0]?.length ?? 0);
  }

  push(chunk: string): string {
    if (!chunk) return "";
    const redacted = redactWithVariants(this.pending + chunk, this.variants);
    if (redacted.length <= this.holdbackLen) {
      this.pending = redacted;
      return "";
    }
    const splitAt = redacted.length - this.holdbackLen;
    const emit = redacted.slice(0, splitAt);
    this.pending = redacted.slice(splitAt);
    return emit;
  }

  flush(): string {
    if (!this.pending) return "";
    const out = redactWithVariants(this.pending, this.variants);
    this.pending = "";
    return out;
  }
}
