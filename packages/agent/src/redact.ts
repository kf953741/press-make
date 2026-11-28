import type { SessionSnapshot } from "@pressmake/protocol";

const GENERIC_SECRET_PATTERNS: readonly RegExp[] = [
  /\bBearer\s+[A-Za-z0-9._~+/=-]{12,}/gi,
  /\bsk-(?:proj-|ant-|or-v1-|live-|test-)?[A-Za-z0-9_-]{12,}\b/g,
  /\bAIza[0-9A-Za-z_-]{20,}\b/g,
  /(x-api-key|api[_-]?key|authorization)\s*[:=]\s*["']?[A-Za-z0-9._~+/=-]{12,}["']?/gi,
];

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Redacts explicit secret values (raw, URL-encoded, base64-encoded) AND common API key patterns
 * so provider errors, stream deltas, or persisted session snapshots can NEVER leak BYOK secrets
 * over IPC, into UtilityProcess, or into SQLite `attempts.error_message`.
 */
export function redactSecrets(
  text: string,
  secrets: readonly (string | null | undefined)[] = [],
): string {
  if (!text) return text;
  let out = text;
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
  const ordered = [...variants].sort((a, b) => b.length - a.length);
  for (const secret of ordered) {
    out = out.replace(new RegExp(escapeRegExp(secret), "g"), "[REDACTED_SECRET]");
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

export function redactSessionSnapshot(
  snapshot: SessionSnapshot,
  secrets: readonly (string | null | undefined)[] = [],
): SessionSnapshot {
  if (snapshot.adapterKind === "pi-sdk" || snapshot.adapterKind === "mock") {
    return {
      ...snapshot,
      headerJson: redactSecrets(snapshot.headerJson, secrets),
      entriesJson: redactSecrets(snapshot.entriesJson, secrets),
    };
  }
  return {
    ...snapshot,
    payloadJson: redactSecrets(snapshot.payloadJson, secrets),
  };
}

/**
 * Sliding-window streaming secret redactor: holds back a tail window across chunks so even
 * secrets split across arbitrary 1-char `assistant_delta` boundaries can NEVER leak!
 */
export class StreamingSecretRedactor {
  private readonly secrets: string[];
  private readonly holdbackLen: number;
  private pending = "";

  constructor(secrets: readonly (string | null | undefined)[] = []) {
    this.secrets = secrets
      .map((s) => s?.trim() ?? "")
      .filter((s) => s.length >= 4);
    let maxLen = 96;
    for (const s of this.secrets) {
      maxLen = Math.max(maxLen, s.length * 3 + 16);
    }
    this.holdbackLen = Math.min(2048, maxLen);
  }

  push(chunk: string): string {
    if (!chunk) return "";
    const redacted = redactSecrets(this.pending + chunk, this.secrets);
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
    const out = redactSecrets(this.pending, this.secrets);
    this.pending = "";
    return out;
  }
}
