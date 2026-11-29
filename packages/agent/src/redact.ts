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

/** Holds back known credential variants and unfinished lines containing a possible credential. */
export class StreamingSecretRedactor {
  private readonly variants: string[];
  private readonly holdbackLen: number;
  private pending = "";
  private suppressUntilNewline = false;

  constructor(secrets: readonly (string | null | undefined)[] = []) {
    this.variants = collectSecretVariants(secrets);
    this.holdbackLen = Math.max(96, this.variants[0]?.length ?? 0);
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
    const redacted = redactWithVariants(buffered.slice(0, holdFrom), this.variants);
    const unfinished = buffered.slice(holdFrom);
    if (unfinished.length > Math.max(16_384, this.holdbackLen * 2)) {
      this.suppressUntilNewline = true;
      this.pending = "";
      return `${redacted}[REDACTED_SECRET]`;
    }
    const splitAt = Math.max(0, redacted.length - this.holdbackLen);
    this.pending = redacted.slice(splitAt) + unfinished;
    return redacted.slice(0, splitAt);
  }

  flush(): string {
    const out = redactWithVariants(this.pending, this.variants);
    this.pending = "";
    this.suppressUntilNewline = false;
    return out;
  }
}
